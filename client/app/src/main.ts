/**
 * client/app/src/main.ts — Unified app entry point
 */
import "./global.css";
import { installDeviceLockdown, teardownDeviceLockdown } from "./lib/deviceLockdown";
import { getAppCheckToken, hideSplash, installNativeShell, isNativeApp } from "./lib/native";
import { setAppCheckTokenProvider } from "../../shared/colyseusClient";
import { tapHaptic } from "./lib/haptics";
import App from "./App.svelte";

// System-wide mobile UX: block pinch-to-zoom and suppress shake-to-undo dialogs
installDeviceLockdown();
// Native shell (no-op on the web): Android back button, platform classes.
installNativeShell();
// Native Firebase App Check attestation provider (no-op on web / unconfigured builds).
setAppCheckTokenProvider(getAppCheckToken);

/**
 * Native: a light Taptic tick on every button press, so the app's controls
 * feel physical. Games opt out of the app-wide tick with `data-no-haptic` (or
 * drive their own feedback); anything can opt in with `data-haptic`.
 */
function onPressHaptic(event: PointerEvent): void {
  const target = event.target instanceof Element ? event.target : null;
  const control = target?.closest(".btn, .icon-btn, .tile-btn, [data-haptic]");
  if (!control || control.closest("[data-no-haptic]")) return;
  if (control.matches(":disabled, [aria-disabled='true']")) return;
  tapHaptic();
}
if (isNativeApp) {
  document.addEventListener("pointerdown", onPressHaptic, { capture: true, passive: true });
}

const app = new App({ target: document.getElementById("app")! });
export default app;

// The first screen is in the DOM — swap the launch splash for it.
requestAnimationFrame(() => hideSplash());

// Hot Module Replacement cleanup — prevents listener duplication on dev reloads.
if (import.meta.hot) {
  import.meta.hot.accept(() => {
    teardownDeviceLockdown();
    installDeviceLockdown();
  });
  import.meta.hot.dispose(() => {
    app.$destroy();
    teardownDeviceLockdown();
    document.removeEventListener("pointerdown", onPressHaptic, { capture: true });
  });
}
