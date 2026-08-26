/**
 * client/app/src/lib/tapAction.ts
 *
 * A Svelte `use:tap` action that fires a handler on a real tap, reliably on
 * iOS / the Google Search App (GSA) — where WKWebView (since iOS 18.2) can stop
 * synthesizing `click` from a touch tap, so an `on:click` handler never runs
 * even though the button shows its `:active` highlight.
 *
 * Per Apple's regression notes, raw `touchstart`/`touchend` still fire on these
 * browsers even when `click` does not. So this action drives the handler from
 * `touchend` (with a small-movement check so swipes/scrolls don't count), and
 * keeps a `click` fallback for mouse/desktop where `touchend` never fires.
 *
 * A double-fire guard (`suppressClick`) ensures touch devices that *do*
 * synthesize a click after `touchend` don't fire the handler twice. `touchend`
 * is non-passive and calls `preventDefault()` to suppress that synthesized
 * click at the source.
 *
 * Usage (drops in wherever `on:click` was used for a tap action):
 *   <button use:tap={() => selectLocation("same")}>…</button>
 *
 * The global iOS tap shim (`browserEnv.ts`) remains installed as a backstop for
 * any controls still using `on:click`; this action removes the dependency on
 * click synthesis for the controls that adopt it.
 */

import { reportDiag, tapDiagCounters } from "./browserEnv";

/** Max pointer travel (px) between down and up for the touch to count as a tap. */
export const TAP_MOVE_TOLERANCE_PX = 10;

/**
 * Window (ms) after a touchend tap during which a synthesized click is
 * suppressed. Timestamped (not a boolean) so a browser that never synthesizes
 * a click (GSA) can't leave the suppression latched and swallow an unrelated
 * later mouse/keyboard/programmatic click. Matches the global iOS tap shim's
 * ~350ms window (browserEnv.ts).
 */
export const SUPPRESS_CLICK_WINDOW_MS = 400;

/**
 * Pure check: did the pointer stay within `tolerance` between down and up?
 * Factored out so it can be unit-tested in jsdom without real touch events.
 */
export function isTapMovement(
  downX: number,
  downY: number,
  upX: number,
  upY: number,
  tolerance: number = TAP_MOVE_TOLERANCE_PX,
): boolean {
  return Math.hypot(upX - downX, upY - downY) <= tolerance;
}

/**
 * Svelte action. Fires `handler` on a tap (touchend-after-small-move, or click
 * from a mouse). Returns an update/destroy contract so a new handler arrow on
 * re-render is picked up without re-binding listeners.
 */
export function tap(
  node: HTMLElement,
  handler: () => void,
): { update(next: () => void): void; destroy(): void } {
  let current = handler;

  // Expose the handler so the global iOS tap shim (lib/browserEnv.ts) can invoke
  // it directly when it resolves this button via its overlay/offset fallback
  // (elementsFromPoint / the fixed-rect guard) — for fixed buttons whose own
  // touchend never fires because GSA's overlay intercepted the touch. The shim
  // calls `__gammaTapHandler` instead of dispatching a click. We stopPropagation
  // on our own touchend (direct touches) so the shim doesn't double-fire for
  // the same tap; on an overlay intercept our touchend never runs, so the shim
  // is the one that fires the handler — no double-fire either way.
  const setTapHandler = (h: () => void): void => {
    (node as unknown as { __gammaTapHandler?: () => void }).__gammaTapHandler = h;
  };
  setTapHandler(current);

  let downX = 0;
  let downY = 0;
  let armed = false;
  // Timestamp until which a synthesized click is suppressed after a touchend
  // tap. Timestamped (not a boolean) so a browser that never synthesizes a
  // click (GSA) can't leave it latched and swallow an unrelated later
  // mouse/keyboard/programmatic click. Reset on the next pointer down so a
  // later mouse click still works.
  let suppressClickUntil = 0;
  // Set when a touchcancel already fired this tap, so a trailing touchend (or a
  // second cancel) for the same gesture can't double-fire. Reset on the next
  // pointer down.
  let firedByCancel = false;
  // Set when a multi-touch touchstart (a second finger landing) disarmed this
  // node, so the final lift can't fire the handler via the GSA
  // missed-touchstart fallback. Reset on the next single-touch pointer down.
  let sawMultiTouch = false;

  const onTouchStart = (e: TouchEvent): void => {
    if (e.touches.length !== 1) {
      // A second finger landed (pinch, two-finger tap, etc.). Disarm this node
      // and remember the disarm so the final lift can't fire the handler via
      // the GSA missed-touchstart fallback (see fireTap).
      armed = false;
      sawMultiTouch = true;
      return;
    }
    const t = e.touches[0];
    downX = t.clientX;
    downY = t.clientY;
    armed = true;
    sawMultiTouch = false;
    suppressClickUntil = 0;
    firedByCancel = false;
  };

  // Shared fire path for touchend AND touchcancel. The movement check rejects
  // real swipes/scrolls; a still-armed, within-tolerance lift fires the handler.
  const fireTap = (upX: number, upY: number): void => {
    // Normal path: we saw touchstart, so we have a down position and can reject
    // swipes/scrolls by movement. Fallback path: GSA can deliver a touchend
    // whose `changedTouches` is empty, or fire touchend without a preceding
    // touchstart on this node (a spec violation, but it's the exact kind of
    // quirk that makes taps "highlight but never fire" on GSA). In that case we
    // have no down position, so we can't check movement — accept it as a
    // zero-movement tap. The lobby is non-scrolling during setup (GSA always,
    // and Safari after the overflow fix), so the missed-touchstart case can't
    // be confused with a scroll that ended on the button.
    const moved = armed && !isTapMovement(downX, downY, upX, upY);
    armed = false;
    if (moved) return; // swipe/scroll
    // A multi-touch gesture (second finger landed, pinch, two-finger tap)
    // deliberately disarmed this node in onTouchStart. Never fire for it, even
    // on the final lift — the fallback above is only for the GSA
    // missed-touchstart case, which is distinguishable by sawMultiTouch being
    // false (no touchstart was ever observed for this gesture).
    if (sawMultiTouch) return;
    // Suppress the browser's own click synthesis for this tap (avoids a
    // double-fire on devices where click DOES follow touchend). stopPropagation
    // keeps the global iOS tap shim's document-level touchend from also firing
    // this handler for the same direct tap (the shim is only needed for the
    // overlay/offset case, where this listener never runs). Timestamped so a
    // browser that never synthesizes a click (GSA) can't leave the suppression
    // latched and swallow an unrelated later mouse/keyboard/programmatic click.
    suppressClickUntil = performance.now() + SUPPRESS_CLICK_WINDOW_MS;
    reportDiag({ ev: "tap_handler", target: `${node.tagName}:${(node.textContent || "").replace(/\s+/g, " ").trim().slice(0, 16)}`, moved });
    // Diagnostic: count handler invocations BEFORE current() so a throwing
    // handler still proves the touchend fired and reached this far.
    tapDiagCounters.utFires++;
    current();
  };

  const onTouchEnd = (e: TouchEvent): void => {
    // If a touchcancel already fired this tap, ignore the trailing touchend.
    // Still stop propagation so the global iOS tap shim's document-level
    // listener can't re-invoke __gammaTapHandler for the same gesture.
    if (firedByCancel) {
      armed = false;
      try {
        e.preventDefault();
        e.stopPropagation();
      } catch {
        /* non-critical */
      }
      return;
    }
    // A tap is a single finger that has now lifted. If other fingers are still
    // down, this isn't a single tap — ignore it (a multi-touch gesture). Stop
    // propagation for the same reason as above: the trailing touchend must not
    // reach the shim.
    if (e.touches.length > 0) {
      armed = false;
      try {
        e.preventDefault();
        e.stopPropagation();
      } catch {
        /* non-critical */
      }
      return;
    }
    const t = e.changedTouches[0];
    const upX = t ? t.clientX : downX;
    const upY = t ? t.clientY : downY;
    try {
      e.preventDefault();
      e.stopPropagation();
    } catch {
      /* non-critical */
    }
    fireTap(upX, upY);
  };

  const onTouchCancel = (e: TouchEvent): void => {
    // iOS can cancel a touch instead of ending it when the system's scroll
    // gesture recognizer claims the gesture — e.g. a tap inside an
    // `overflow:auto` container (observed on Safari; the wizard taps were
    // swallowed with no touchend ever delivered). For a still-armed,
    // within-tolerance tap that gets cancelled, fire the handler anyway — the
    // movement check above already rejects real swipes/scrolls. A later
    // touchend for the same gesture is ignored via `firedByCancel`.
    if (firedByCancel) {
      armed = false;
      return;
    }
    const t = e.changedTouches[0];
    const upX = t ? t.clientX : downX;
    const upY = t ? t.clientY : downY;
    firedByCancel = true;
    fireTap(upX, upY);
  };

  const onClick = (e: MouseEvent): void => {
    if (suppressClickUntil > performance.now()) {
      // This click was generated by our touchend tap; ignore it.
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    reportDiag({ ev: "tap_click", target: `${node.tagName}:${(node.textContent || "").replace(/\s+/g, " ").trim().slice(0, 16)}` });
    current();
  };

  node.addEventListener("touchstart", onTouchStart, { passive: true });
  // touchend must be non-passive so preventDefault() can suppress click.
  node.addEventListener("touchend", onTouchEnd, { passive: false });
  // touchcancel needs no preventDefault (the touch is already dead), so passive
  // is fine and keeps the scroll recognizer's cancellation non-blocking.
  node.addEventListener("touchcancel", onTouchCancel, { passive: true });
  node.addEventListener("click", onClick, { capture: false });

  return {
    update(next: () => void): void {
      current = next;
      setTapHandler(next);
    },
    destroy(): void {
      node.removeEventListener("touchstart", onTouchStart);
      node.removeEventListener("touchend", onTouchEnd);
      node.removeEventListener("touchcancel", onTouchCancel);
      node.removeEventListener("click", onClick);
      delete (node as unknown as { __gammaTapHandler?: () => void }).__gammaTapHandler;
    },
  };
}