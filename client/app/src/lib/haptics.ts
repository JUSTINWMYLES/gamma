/**
 * Haptics (mobile-app-design §8.4).
 *
 * `navigator.vibrate` is unimplemented in WebKit (all iOS browsers and
 * WKWebView), so on native (Capacitor) everything routes through
 * `@capacitor/haptics`, which drives the Taptic Engine on iPhone and the
 * vibrator on Android. On the web we fall back to `navigator.vibrate`. The
 * plugin's web implementation is a no-op, so the native check comes first.
 *
 * Two layers:
 *   • `vibrate(pattern)` — the Web Vibration API shape games already use
 *     ([on, off, on, …] in ms). Native plays every pulse, not just the first.
 *   • `tapHaptic` / `selectionHaptic` / `successHaptic` / `warningHaptic` /
 *     `errorHaptic` — semantic UI feedback. Native-only for taps (a buzz on
 *     every web button press would feel cheap); the outcome cues also play on
 *     Android browsers via short vibration patterns.
 */

import { Capacitor } from "@capacitor/core";
import { Haptics, ImpactStyle, NotificationType } from "@capacitor/haptics";

const isNative = (): boolean => Capacitor.isNativePlatform();

/** Shortest pulse the Android vibrator reliably renders. */
const MIN_PULSE_MS = 30;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function webVibrate(pattern: number | number[]): void {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(pattern);
    }
  } catch {
    // Some browsers throw when vibration is blocked by a permissions policy.
  }
}

/**
 * Play a vibration pattern: a duration, or alternating on/off durations in
 * milliseconds (the Web Vibration API shape).
 */
export async function vibrate(pattern: number | number[]): Promise<void> {
  if (!isNative()) {
    webVibrate(pattern);
    return;
  }
  const steps = Array.isArray(pattern) ? pattern : [pattern];
  try {
    for (let i = 0; i < steps.length; i++) {
      const ms = Math.max(0, steps[i] ?? 0);
      if (i % 2 === 0) {
        if (ms > 0) await Haptics.vibrate({ duration: Math.max(ms, MIN_PULSE_MS) });
        // Haptics.vibrate returns immediately; wait out the pulse before the gap.
        if (i < steps.length - 1) await sleep(Math.max(ms, MIN_PULSE_MS));
      } else {
        await sleep(ms);
      }
    }
  } catch {
    // Haptics unavailable (simulator, permissions) — silently skip.
  }
}

/** A light tick for button presses (native only). */
export function tapHaptic(): void {
  if (!isNative()) return;
  void Haptics.impact({ style: ImpactStyle.Light }).catch(() => {});
}

/** A crisp tick for picking an option (native only). */
export function selectionHaptic(): void {
  if (!isNative()) return;
  void Haptics.selectionStart()
    .then(() => Haptics.selectionChanged())
    .then(() => Haptics.selectionEnd())
    .catch(() => {});
}

/** A heavier thump for big moments (round start, a hit). */
export function impactHaptic(style: "light" | "medium" | "heavy" = "medium"): void {
  if (!isNative()) {
    webVibrate(style === "heavy" ? 60 : style === "medium" ? 35 : 15);
    return;
  }
  const map = { light: ImpactStyle.Light, medium: ImpactStyle.Medium, heavy: ImpactStyle.Heavy } as const;
  void Haptics.impact({ style: map[style] }).catch(() => {});
}

function notify(type: NotificationType, webPattern: number[]): void {
  if (!isNative()) {
    webVibrate(webPattern);
    return;
  }
  void Haptics.notification({ type }).catch(() => {});
}

/** Joined a room, readied up, won. */
export function successHaptic(): void {
  notify(NotificationType.Success, [20, 50, 30]);
}

/** Something needs attention (countdown ending, time running out). */
export function warningHaptic(): void {
  notify(NotificationType.Warning, [40, 60, 40]);
}

/** Something went wrong (bad room code, connection lost). */
export function errorHaptic(): void {
  notify(NotificationType.Error, [60, 40, 60, 40, 60]);
}
