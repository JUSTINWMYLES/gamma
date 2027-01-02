/**
 * client/app/src/lib/native.ts
 *
 * Integration with the Capacitor native shell (mobile/). Every export is safe
 * to call on the web, where it is either a no-op or uses the web equivalent,
 * so app code never has to branch on the platform itself.
 *
 *   • Android back button  — a stack of handlers (open dialogs first, then the
 *                            app's own navigation); unhandled → minimise.
 *   • Deep links           — gammaparty://join/ABCD and https://…/?join=ABCD.
 *   • App resume           — native `resume` / web `visibilitychange`.
 *   • System bars          — status-bar icon colour (and the iOS keyboard)
 *                            follows the app theme.
 *   • Splash screen        — hidden as soon as the app has rendered.
 *   • Orientation          — players are kept in portrait (tilt games!).
 *   • Share                — native share sheet / Web Share / clipboard.
 */
import { Capacitor, registerPlugin, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { App } from "@capacitor/app";
import { Keyboard, KeyboardStyle } from "@capacitor/keyboard";
import { Preferences } from "@capacitor/preferences";
import { SplashScreen } from "@capacitor/splash-screen";
import { Share } from "@capacitor/share";
import { ScreenOrientation } from "@capacitor/screen-orientation";
import type { FirebaseAppCheckPlugin } from "@capacitor-firebase/app-check";

export const isNativeApp: boolean = Capacitor.isNativePlatform();
export const nativePlatform = Capacitor.getPlatform() as "ios" | "android" | "web";

/**
 * Native-only proxy to `@capacitor-firebase/app-check`. Registered directly
 * via `registerPlugin` without a web implementation so Vite never bundles the
 * web `firebase` SDK (which is an optional peer dependency).
 */
const FirebaseAppCheck = registerPlugin<FirebaseAppCheckPlugin>("FirebaseAppCheck");

/** UserDefaults / Preferences key written by iOS AppDelegate when GoogleService-Info.plist is present. */
const IOS_FIREBASE_CONFIGURED_KEY = "gamma-ios-firebase-configured";

type Unsubscribe = () => void;

function removeListener(handle: Promise<{ remove: () => Promise<void> }>): Unsubscribe {
  return () => {
    void handle.then((h) => h.remove()).catch(() => {});
  };
}

// ── Hardware back button (Android) ──────────────────────────────────────────

/** Return true when the press was handled (stop), false to let it fall through. */
export type BackHandler = () => boolean;

const backHandlers: BackHandler[] = [];

/**
 * Register a back-button handler. The most recently registered handler runs
 * first (an open dialog closes before the screen behind it navigates back).
 */
export function pushBackHandler(handler: BackHandler): Unsubscribe {
  backHandlers.push(handler);
  return () => {
    const index = backHandlers.lastIndexOf(handler);
    if (index !== -1) backHandlers.splice(index, 1);
  };
}

/** Run the handler stack, newest first. Exported for tests. */
export function dispatchBackButton(): boolean {
  for (let i = backHandlers.length - 1; i >= 0; i--) {
    if (backHandlers[i]()) return true;
  }
  return false;
}

// ── Deep links ──────────────────────────────────────────────────────────────

export const APP_URL_SCHEME = "gammaparty";

/** Room codes are 4–8 letters/digits; anything else is ignored. */
export function sanitizeRoomCode(raw: string | null | undefined): string {
  const code = (raw ?? "").replace(/[^a-z0-9]/gi, "").toUpperCase();
  return code.length >= 4 && code.length <= 8 ? code : "";
}

/**
 * Pull a room code out of a link that opened the app:
 *   gammaparty://join/ABCD · gammaparty://join?code=ABCD · https://host/?join=ABCD
 */
export function extractJoinCode(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const fromQuery = url.searchParams.get("join") ?? url.searchParams.get("code");
    if (fromQuery) return sanitizeRoomCode(fromQuery);
    if (url.protocol === `${APP_URL_SCHEME}:`) {
      const parts = [url.hostname, ...url.pathname.split("/")].filter(Boolean);
      if (parts[0]?.toLowerCase() === "join") return sanitizeRoomCode(parts[1]);
    }
  } catch {
    // Not a URL.
  }
  return "";
}

/**
 * Call `onCode` when the app is opened (cold start or from the background)
 * through a join link. A link is delivered once even if both the launch URL
 * and the `appUrlOpen` event report it.
 */
export function onJoinLink(onCode: (code: string) => void): Unsubscribe {
  if (!isNativeApp) return () => {};
  let last = "";
  let lastAt = 0;
  const deliver = (url: string | undefined) => {
    const code = url ? extractJoinCode(url) : "";
    if (!code) return;
    const now = Date.now();
    if (code === last && now - lastAt < 3000) return;
    last = code;
    lastAt = now;
    onCode(code);
  };
  const handle = App.addListener("appUrlOpen", (event) => deliver(event.url));
  void App.getLaunchUrl()
    .then((launch) => deliver(launch?.url))
    .catch(() => {});
  return removeListener(handle);
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

/** Fires when the app returns to the foreground. */
export function onAppResume(callback: () => void): Unsubscribe {
  if (isNativeApp) {
    return removeListener(App.addListener("resume", callback));
  }
  const onVisibility = () => {
    if (document.visibilityState === "visible") callback();
  };
  document.addEventListener("visibilitychange", onVisibility);
  return () => document.removeEventListener("visibilitychange", onVisibility);
}

/**
 * Install the native shell hooks once at startup. The back button walks the
 * handler stack; when nothing handles it (the start screen) the app is sent
 * to the background like a home press, which keeps a room connection alive
 * for a quick return instead of killing it.
 */
let shellInstalled = false;
export function installNativeShell(): void {
  if (!isNativeApp || shellInstalled) return;
  shellInstalled = true;
  document.documentElement.classList.add("native-app", `native-${nativePlatform}`);
  void App.addListener("backButton", () => {
    if (dispatchBackButton()) return;
    void App.minimizeApp().catch(() => {});
  });
}

/** Hide the launch splash (call once the first screen has rendered). */
export function hideSplash(): void {
  if (!isNativeApp) return;
  void SplashScreen.hide({ fadeOutDuration: 250 }).catch(() => {});
}

/**
 * Status-bar / navigation-bar icons: light on the dark theme, dark on light.
 * On iOS the keyboard follows the app theme too; left alone it follows the
 * device setting, so a phone in light mode shows a white keyboard over the
 * dark app.
 */
export function syncSystemBars(dark: boolean): void {
  if (!isNativeApp) return;
  void SystemBars.setStyle({ style: dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(() => {});
  if (nativePlatform === "ios") {
    void Keyboard.setStyle({ style: dark ? KeyboardStyle.Dark : KeyboardStyle.Light }).catch(() => {});
  }
}

let portraitLocked: boolean | null = null;
/**
 * Keep a phone controller in portrait. Tilt/shake games read the motion
 * sensors directly, so a UI that rotates mid-round would only move the
 * buttons out from under the player's thumbs. Displays (tablets used as the
 * TV) stay free to rotate.
 */
export function setPortraitLock(lock: boolean): void {
  if (!isNativeApp || portraitLocked === lock) return;
  portraitLocked = lock;
  const request = lock ? ScreenOrientation.lock({ orientation: "portrait" }) : ScreenOrientation.unlock();
  void request.catch(() => {
    // iPad multitasking cannot lock orientation; that's fine.
  });
}

/** The app's version string ("1.2.3 (456)"), or "" on the web. */
export async function getAppVersion(): Promise<string> {
  if (!isNativeApp) return "";
  try {
    const info = await App.getInfo();
    return `${info.version} (${info.build})`;
  } catch {
    return "";
  }
}

// ── Sharing ─────────────────────────────────────────────────────────────────

export type ShareResult = "shared" | "copied" | "dismissed" | "failed";

function isCancel(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return (error instanceof DOMException && error.name === "AbortError") || /cancel/i.test(message);
}

/**
 * Share a room invite: the native share sheet in the app, the Web Share API
 * where browsers have it, otherwise copy the link (or, with no link, the
 * text) to the clipboard.
 */
export async function shareInvite(invite: { title: string; text: string; url?: string | null }): Promise<ShareResult> {
  const url = invite.url || undefined;
  try {
    if (isNativeApp) {
      await Share.share({ title: invite.title, text: invite.text, url, dialogTitle: invite.title });
      return "shared";
    }
    if (typeof navigator.share === "function") {
      await navigator.share(url ? { title: invite.title, text: invite.text, url } : { title: invite.title, text: invite.text });
      return "shared";
    }
  } catch (error) {
    if (isCancel(error)) return "dismissed";
    // Fall through to the clipboard.
  }
  try {
    await navigator.clipboard.writeText(url ?? invite.text);
    return "copied";
  } catch {
    return "failed";
  }
}

/**
 * Copy plain text to the clipboard, with a textarea fallback for browsers
 * where `navigator.clipboard` is unavailable (e.g. non-secure LAN HTTP).
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  if (typeof document === "undefined") return false;
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    el.style.pointerEvents = "none";
    document.body.appendChild(el);
    el.select();
    el.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

// ── Firebase App Check (issue #47) ──────────────────────────────────────────

let appCheckInitPromise: Promise<boolean> | null = null;

async function isNativeFirebaseConfigured(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false;
  if (!Capacitor.isPluginAvailable("FirebaseAppCheck")) return false;
  if (Capacitor.getPlatform() === "ios") {
    // On iOS, FirebaseAppCheckPlugin loads even when GoogleService-Info.plist
    // is omitted (local/unsigned dev builds), and calling AppCheck.appCheck()
    // without FirebaseApp.configure() throws an uncatchable ObjC exception.
    // AppDelegate.swift records whether the plist is present in the bundle.
    try {
      const { value } = await Preferences.get({ key: IOS_FIREBASE_CONFIGURED_KEY });
      return value === "true";
    } catch {
      return false;
    }
  }
  return true;
}

async function ensureAppCheckInitialized(): Promise<boolean> {
  if (appCheckInitPromise) return appCheckInitPromise;
  appCheckInitPromise = (async () => {
    if (!(await isNativeFirebaseConfigured())) return false;
    try {
      await FirebaseAppCheck.initialize({ isTokenAutoRefreshEnabled: true });
      return true;
    } catch {
      return false;
    }
  })();
  return appCheckInitPromise;
}

/**
 * Fetch a Firebase App Check attestation token (Apple App Attest on iOS,
 * Google Play Integrity on Android).
 *
 * Returns `null` on the web or whenever Firebase App Check is not configured
 * in this native build (e.g. local/unsigned builds without Firebase config).
 * Note: `@capacitor-firebase/app-check` exposes `getToken({ forceRefresh })`
 * (not `getLimitedUseToken`), so `limitedUse: true` maps to `forceRefresh: true`.
 */
export async function getAppCheckToken(options?: {
  forceRefresh?: boolean;
  limitedUse?: boolean;
}): Promise<string | null> {
  if (!Capacitor.isNativePlatform()) return null;
  if (!(await ensureAppCheckInitialized())) return null;
  try {
    const forceRefresh = options?.forceRefresh === true || options?.limitedUse === true;
    const result = await FirebaseAppCheck.getToken({ forceRefresh });
    const token = typeof result?.token === "string" ? result.token.trim() : "";
    return token || null;
  } catch {
    return null;
  }
}

/** Reset cached App Check init state (unit tests only). */
export function _resetAppCheckForTests(): void {
  appCheckInitPromise = null;
}
