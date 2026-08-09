/**
 * Haptics polyfill (mobile-app-design §8.4).
 *
 * `navigator.vibrate` is unimplemented in WebKit (all iOS browsers and
 * WKWebView), so HotPotato gives iPhone players zero tactile feedback.
 *
 * On native (Capacitor) we route through `@capacitor/haptics`; on web we
 * fall back to `navigator.vibrate`. The plugin's web implementation is a
 * no-op, so the native check must come first.
 */

import { Capacitor } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";

export async function vibrate(pattern: number | number[]): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    const [ms] = Array.isArray(pattern) ? pattern : [pattern];
    // Haptics.vibrate takes a single duration; ignore the multi-pulse
    // nuance (Haptics.impact() is available for sharp bursts if needed).
    await Haptics.vibrate({ duration: Math.max(ms ?? 0, 30) });
  } else if (navigator.vibrate) {
    navigator.vibrate(pattern);
  }
}
