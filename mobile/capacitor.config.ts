import type { CapacitorConfig } from "@capacitor/cli";
import { KeyboardResize } from "@capacitor/keyboard";

/**
 * Capacitor config (mobile-app-design §5.1).
 *
 * webDir points at the built Svelte SPA. The app is bundled offline-first;
 * it only needs the network to reach a game server (wss://gammagames.xyz by
 * default, configurable in the Server settings screen).
 *
 * appId is a PLACEHOLDER (com.gamma.party) — review before first store
 * submission; it is permanent once submitted.
 */
// INF-44: reaching a LAN server over plain ws:// (e.g. `docker compose up` on
// a laptop, §7.2) is blocked by default on both platforms:
//   - iOS 17+: App Transport Security no longer allows loads to IP addresses
//     by default. Fixed for all builds in ios/App/App/Info.plist with
//     NSAllowsLocalNetworking (local addresses only; the rest of ATS stays on)
//     plus the NSLocalNetworkUsageDescription the local-network prompt needs.
//   - Android: cleartext traffic is disabled since API 28, and the WebView
//     (page origin https://localhost) blocks ws:// as mixed content. Both
//     switches are documented by Capacitor as "not intended for production",
//     so they are OPT-IN for local test builds only:
//       GAMMA_MOBILE_ALLOW_CLEARTEXT=1 npx cap sync android
//     Release builds (mobile-release.yml) never set it and only reach
//     wss:// servers.
const allowLanCleartext = process.env.GAMMA_MOBILE_ALLOW_CLEARTEXT === "1";

/** Brand dark — `--bg-base` in client/app/src/global.css. */
const BRAND_DARK = "#0c0b14";

const config: CapacitorConfig = {
  appId: "com.gamma.party",
  appName: "Gamma Party",
  webDir: "../client/app/dist",
  // WebView background before the first paint (no white flash on launch).
  backgroundColor: BRAND_DARK,
  server: {
    // Bundled mode (default): the SPA ships inside the app. Do NOT set
    // server.url — remote-loading mode carries an App Store rejection risk.
    androidScheme: "https",
    ...(allowLanCleartext ? { cleartext: true } : {}),
  },
  android: {
    allowMixedContent: allowLanCleartext,
  },
  ios: {
    // Edge-to-edge, like Android (Capacitor 8 SystemBars) and the installed
    // PWA: the page uses viewport-fit=cover and pads itself with
    // env(safe-area-inset-*), so the scroll view must not add its own insets
    // ("always" double-pads and makes every full-height screen scroll).
    contentInset: "never",
  },
  plugins: {
    SplashScreen: {
      // The app hides the splash as soon as it has rendered (lib/native.ts);
      // this is only a safety cap if the web bundle is slow to start.
      launchAutoHide: true,
      launchShowDuration: 2500,
      launchFadeOutDuration: 250,
      backgroundColor: BRAND_DARK,
      showSpinner: false,
    },
    SystemBars: {
      // Light status-bar icons on the dark launch background; the app then
      // follows its own light/dark toggle (lib/native.ts → syncSystemBars).
      style: "DARK",
      insetsHandling: "css",
    },
    Keyboard: {
      // iOS. Without the plugin, WKWebView keeps its full height and scrolls
      // the whole page up under the status bar to reveal the focused field.
      // "native" shrinks the web view to the space above the keyboard
      // instead, so full-height screens re-lay out and their bottom controls
      // sit just above it. The plugin also hides the web-style
      // ‹ › Done bar above the keyboard by default.
      // Android needs no setting: SystemBars (insetsHandling "css") already
      // pads the web view by the keyboard height, and the plugin's
      // resizeOnFullScreen workaround is skipped when SystemBars is present.
      resize: KeyboardResize.Native,
      // iOS: while the keyboard slides in and out, paint the strip behind it
      // with the page's background (follows the in-app light/dark toggle)
      // instead of white.
      autoBackdropColor: "dom",
    },
  },
};

export default config;
