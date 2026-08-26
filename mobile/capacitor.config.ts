import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Capacitor config (mobile-app-design §5.1).
 *
 * webDir points at the built Svelte SPA. The app is bundled offline-first;
 * it only needs the network to reach a game server. The server URL is baked
 * in at build time via VITE_SERVER_URL (wss://gammagames.xyz in release
 * builds) — there is no in-app Server settings screen.
 *
 * appId is a PLACEHOLDER (com.gamma.party) — review before first store
 * submission; it is permanent once submitted.
 */
const config: CapacitorConfig = {
  appId: "com.gamma.party",
  appName: "Gamma Party",
  webDir: "../client/app/dist",
  server: {
    // Bundled mode (default): the SPA ships inside the app. Do NOT set
    // server.url — remote-loading mode carries an App Store rejection risk.
    androidScheme: "https",
  },
  ios: {
    // WKWebView only supports audio/mp4 recording; the app handles the
    // codec fallback in client/app/src/lib/recorder.ts (§8.1).
    contentInset: "always",
  },
};

export default config;
