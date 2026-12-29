/**
 * client/app/src/lib/deviceLockdown.ts
 *
 * System-wide mobile UX utilities:
 *
 * 1. **Zoom prevention** — blocks pinch-to-zoom while a game is being played
 *    (CLI-19: menus, lobbies and the TV stay zoomable for accessibility —
 *    App.svelte toggles this with `setZoomLock`).
 * 2. **Pull-to-refresh prevention** — blocks downward overscroll at the top of
 *    the page so mobile browsers do not refresh during gameplay.
 * 3. **Shake-to-undo suppression** — prevents the iOS "Undo Typing" popup
 *    and similar browser shake-triggered dialogs by intercepting devicemotion
 *    events during gameplay.
 * 4. **Screen wake lock** — keeps the display awake while the app is visible.
 *    On native (Capacitor) this uses `@capacitor-community/keep-awake`
 *    (`UIApplication.isIdleTimerDisabled` / `FLAG_KEEP_SCREEN_ON`); in browsers
 *    it falls back to the Screen Wake Lock API when available.
 *
 * Call `installDeviceLockdown()` once at app startup (e.g. in main.ts).
 * Call `teardownDeviceLockdown()` on app teardown (rarely needed — SPA stays alive).
 */

import { Capacitor } from "@capacitor/core";
import { KeepAwake } from "@capacitor-community/keep-awake";

/** State for tracking active listeners so they can be removed. */
let installed = false;
/** Whether pinch/gesture zoom is currently blocked (see `setZoomLock`). */
let zoomLocked = true;

/**
 * CLI-19: block pinch-zoom only during active gameplay, where a stray
 * two-finger touch would wreck a tap/drag game. Everywhere else zoom stays
 * available (WCAG 1.4.4).
 */
export function setZoomLock(locked: boolean): void {
  zoomLocked = locked;
}
let lastSingleTouchY: number | null = null;
let touchStartX: number | null = null;
let touchStartY: number | null = null;
let startedEdge: "left" | "right" | null = null;
let wakeLockSentinel: ScreenWakeLockSentinelLike | null = null;
let wakeLockRequestInFlight: Promise<void> | null = null;
/** True while the native keep-awake plugin is holding the screen on. */
let nativeWakeLockHeld = false;

/** Width of the screen-edge zone (px) guarded against browser back/forward swipes. */
export const EDGE_SWIPE_GUARD_PX = 32;

/**
 * Minimum acceleration magnitude (m/s²) that triggers shake-to-undo
 * suppression. Above normal gravity (~9.81) but below a hard shake.
 */
const SHAKE_SUPPRESS_THRESHOLD = 15;

type ScreenWakeLockSentinelLike = EventTarget & {
  readonly released: boolean;
  release(): Promise<void>;
};

type NavigatorWakeLockLike = Navigator & {
  wakeLock?: {
    request(type: "screen"): Promise<ScreenWakeLockSentinelLike>;
  };
};

// ── Zoom prevention ──────────────────────────────────────────────────────────

/**
 * Track the starting position for single-touch gestures so pull-to-refresh
 * and edge-swipe browser navigation can be suppressed.
 */
function onTouchStart(e: TouchEvent): void {
  if (e.touches.length !== 1) {
    lastSingleTouchY = null;
    touchStartX = null;
    touchStartY = null;
    startedEdge = null;
    return;
  }
  const touch = e.touches[0];
  const x = typeof touch?.clientX === "number" ? touch.clientX : null;
  const y = typeof touch?.clientY === "number" ? touch.clientY : null;
  lastSingleTouchY = y;
  touchStartX = x;
  touchStartY = y;
  if (x === null) {
    startedEdge = null;
  } else if (x <= EDGE_SWIPE_GUARD_PX) {
    startedEdge = "left";
  } else if (window.innerWidth > 0 && x >= window.innerWidth - EDGE_SWIPE_GUARD_PX) {
    startedEdge = "right";
  } else {
    startedEdge = null;
  }
}

function allowsPinchTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-allow-pinch]") !== null;
}

/**
 * Prevent multi-touch gestures (pinch-to-zoom), edge-swipe browser
 * back/forward gestures, and downward top-edge pulls (pull-to-refresh).
 */
function onTouchMovePreventZoom(e: TouchEvent): void {
  if (e.touches.length > 1) {
    if (zoomLocked && !allowsPinchTarget(e.target)) e.preventDefault();
    return;
  }

  if (e.touches.length !== 1) {
    return;
  }

  const touch = e.touches[0];
  const currentTouchX = touch?.clientX;
  const currentTouchY = touch?.clientY;
  if (typeof currentTouchY !== "number") {
    return;
  }

  if (
    startedEdge !== null &&
    touchStartX !== null &&
    touchStartY !== null &&
    typeof currentTouchX === "number" &&
    !allowsPinchTarget(e.target) &&
    !findHorizontallyScrollableAncestor(e.target)
  ) {
    const dx = currentTouchX - touchStartX;
    const dy = currentTouchY - touchStartY;
    const swipingInward =
      (startedEdge === "left" && dx > 4) ||
      (startedEdge === "right" && dx < -4);
    if (swipingInward && Math.abs(dx) >= Math.abs(dy)) {
      e.preventDefault();
      return;
    }
  }

  const previousTouchY = lastSingleTouchY;
  lastSingleTouchY = currentTouchY;

  const isHorizontalDrag =
    touchStartX !== null &&
    touchStartY !== null &&
    typeof currentTouchX === "number" &&
    Math.abs(currentTouchX - touchStartX) > Math.abs(currentTouchY - touchStartY);

  if (
    previousTouchY !== null &&
    currentTouchY > previousTouchY &&
    !isHorizontalDrag &&
    !allowsPinchTarget(e.target) &&
    shouldPreventPullToRefresh(e.target)
  ) {
    e.preventDefault();
  }
}

function onTouchEnd(): void {
  lastSingleTouchY = null;
  touchStartX = null;
  touchStartY = null;
  startedEdge = null;
}

function shouldPreventPullToRefresh(target: EventTarget | null): boolean {
  const scrollableAncestor = findScrollableAncestor(target);
  if (scrollableAncestor) {
    return scrollableAncestor.scrollTop <= 0;
  }

  const scrollingElement = document.scrollingElement ?? document.documentElement;
  return scrollingElement.scrollTop <= 0;
}

function findScrollableAncestor(target: EventTarget | null): HTMLElement | null {
  let current = target instanceof Element ? target : null;

  while (current) {
    if (current instanceof HTMLElement && isVerticallyScrollable(current)) {
      return current;
    }
    current = current.parentElement;
  }

  return null;
}

function isVerticallyScrollable(element: HTMLElement): boolean {
  const { overflowY } = window.getComputedStyle(element);
  return ["auto", "scroll", "overlay"].includes(overflowY) && element.scrollHeight > element.clientHeight;
}

function findHorizontallyScrollableAncestor(target: EventTarget | null): HTMLElement | null {
  let current = target instanceof Element ? target : null;

  while (current) {
    if (current instanceof HTMLElement && isHorizontallyScrollable(current)) {
      return current;
    }
    current = current.parentElement;
  }

  return null;
}

function isHorizontallyScrollable(element: HTMLElement): boolean {
  const { overflowX } = window.getComputedStyle(element);
  return ["auto", "scroll", "overlay"].includes(overflowX) && element.scrollWidth > element.clientWidth;
}

/**
 * Safari-specific `gesturestart` (pinch/rotate) prevention.
 */
function onGestureStart(e: Event): void {
  if (zoomLocked && !allowsPinchTarget(e.target)) e.preventDefault();
}

// ── Shake-to-undo suppression ────────────────────────────────────────────────

/**
 * On iOS Safari, vigorous shaking triggers the "Undo Typing" dialog.
 * Some browsers also show a "Report a Problem" sheet on shake.
 *
 * We suppress this by calling `preventDefault()` on `devicemotion`
 * events with large acceleration magnitudes. This does NOT break
 * game shake detection — games listen for `devicemotion` separately
 * and our handler fires first (capture phase) only to cancel the
 * browser's default behavior.
 *
 * Note: this only suppresses the *browser default* — game-level
 * devicemotion listeners still fire and can read the event data.
 */
function onDeviceMotionCapture(e: DeviceMotionEvent): void {
  // Only suppress the default when there is meaningful acceleration
  // (i.e. the device is actually being shaken).
  const a = e.accelerationIncludingGravity;
  if (!a) return;
  const mag = Math.sqrt((a.x ?? 0) ** 2 + (a.y ?? 0) ** 2 + (a.z ?? 0) ** 2);
  if (mag > SHAKE_SUPPRESS_THRESHOLD) {
    e.preventDefault();
  }
}

// ── Screen wake lock ─────────────────────────────────────────────────────────

function getWakeLock(): NavigatorWakeLockLike["wakeLock"] | undefined {
  return (navigator as NavigatorWakeLockLike).wakeLock;
}

function detachWakeLockSentinel(): ScreenWakeLockSentinelLike | null {
  const sentinel = wakeLockSentinel;
  if (!sentinel) {
    return null;
  }

  sentinel.removeEventListener("release", onWakeLockRelease);
  wakeLockSentinel = null;
  return sentinel;
}

async function requestScreenWakeLock(): Promise<void> {
  if (!installed || document.visibilityState !== "visible") {
    return;
  }

  // Native: the keep-awake plugin maps to the reliable OS primitives
  // (UIApplication.isIdleTimerDisabled / FLAG_KEEP_SCREEN_ON). WKWebView does
  // not hold the web Screen Wake Lock, so this is the only path that works.
  if (Capacitor.isNativePlatform()) {
    if (nativeWakeLockHeld) {
      return;
    }
    try {
      await KeepAwake.keepAwake();
      nativeWakeLockHeld = true;
    } catch {
      // Gracefully degrade when the plugin is unavailable.
    }
    return;
  }

  if (wakeLockSentinel?.released) {
    detachWakeLockSentinel();
  }

  if (wakeLockSentinel) {
    return;
  }

  const wakeLock = getWakeLock();
  if (!wakeLock) {
    return;
  }

  if (wakeLockRequestInFlight) {
    return wakeLockRequestInFlight;
  }

  wakeLockRequestInFlight = (async () => {
    try {
      const sentinel = await wakeLock.request("screen");

      if (!installed || document.visibilityState !== "visible") {
        try {
          await sentinel.release();
        } catch {
          // Ignore release failures when cleaning up after a late request.
        }
        return;
      }

      detachWakeLockSentinel();
      wakeLockSentinel = sentinel;
      wakeLockSentinel.addEventListener("release", onWakeLockRelease);
    } catch {
      // Gracefully degrade when unsupported, denied, or temporarily unavailable.
    } finally {
      wakeLockRequestInFlight = null;
    }
  })();

  return wakeLockRequestInFlight;
}

async function releaseScreenWakeLock(): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    if (!nativeWakeLockHeld) {
      return;
    }
    try {
      await KeepAwake.allowSleep();
    } catch {
      // Ignore release failures during teardown/backgrounding.
    } finally {
      nativeWakeLockHeld = false;
    }
    return;
  }

  const sentinel = detachWakeLockSentinel();
  if (!sentinel || sentinel.released) {
    return;
  }

  try {
    await sentinel.release();
  } catch {
    // Ignore release failures during teardown/backgrounding.
  }
}

function onWakeLockRelease(): void {
  detachWakeLockSentinel();
}

function onVisibilityChange(): void {
  if (document.visibilityState === "visible") {
    void requestScreenWakeLock();
    return;
  }

  void releaseScreenWakeLock();
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Install system-wide mobile UX lockdown:
 * - Blocks pinch-to-zoom
 * - Blocks pull-to-refresh at the top edge
 * - Suppresses shake-to-undo / browser shake dialogs
 * - Requests a screen wake lock while the page is visible (native keep-awake
 *   plugin on Capacitor, Screen Wake Lock API in browsers)
 *
 * Safe to call multiple times — only installs once.
 */
export function installDeviceLockdown(): void {
  if (installed) return;
  installed = true;
  lastSingleTouchY = null;
  touchStartX = null;
  touchStartY = null;
  startedEdge = null;

  // Zoom prevention
  document.addEventListener("touchstart", onTouchStart, {
    passive: true,
  });
  document.addEventListener("touchmove", onTouchMovePreventZoom, {
    passive: false,
  });
  document.addEventListener("touchend", onTouchEnd, {
    passive: true,
  });
  document.addEventListener("touchcancel", onTouchEnd, {
    passive: true,
  });
  document.addEventListener("gesturestart", onGestureStart, {
    passive: false,
  });
  document.addEventListener("visibilitychange", onVisibilityChange);

  // Shake-to-undo suppression (capture phase so it fires before game handlers)
  window.addEventListener("devicemotion", onDeviceMotionCapture, {
    capture: true,
    passive: false,
  });

  void requestScreenWakeLock();
}

/**
 * Remove all listeners installed by `installDeviceLockdown()`.
 */
export function teardownDeviceLockdown(): void {
  if (!installed) return;
  installed = false;
  lastSingleTouchY = null;
  touchStartX = null;
  touchStartY = null;
  startedEdge = null;

  document.removeEventListener("touchstart", onTouchStart);
  document.removeEventListener("touchmove", onTouchMovePreventZoom);
  document.removeEventListener("touchend", onTouchEnd);
  document.removeEventListener("touchcancel", onTouchEnd);
  document.removeEventListener("gesturestart", onGestureStart);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("devicemotion", onDeviceMotionCapture, {
    capture: true,
  });

  void releaseScreenWakeLock();
}
