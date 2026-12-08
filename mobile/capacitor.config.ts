import type { CapacitorConfig } from "@capacitor/cli";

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

const config: CapacitorConfig = {
  appId: "com.gamma.party",
  appName: "Gamma Party",
  webDir: "../client/app/dist",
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
    // WKWebView only supports audio/mp4 recording; the app handles the
    // codec fallback in client/app/src/lib/recorder.ts (§8.1).
    contentInset: "always",
  },
};

export default config;
