# Gamma Mobile App — Implementation Plan (Android + iOS)

**Status:** Phases 0–4 and most of Phase 6 are implemented. The `mobile/` Capacitor 8 workspace (8 plugins, iOS SwiftPM + Android), audio pruning (`VITE_MOBILE_BUILD=1`, 4 phone SFX), icons/splash generator, deep links & `/.well-known/*` runtime config, `4013` minimum app version enforcement (`UpdateRequiredScreen`), `privacy.html`, `mobile-ci.yml`, `mobile-release.yml` (invoked automatically by `release.yml`), and `make ios-build` are all in the repo. Store accounts, release signing in `gamma-deploy`, App Links / Universal Links verification, and real-device QA remain open. See [`mobile/README.md`](mobile/README.md) for the current build/release guide.

**Date:** 2026-08-09 (original plan; kept below for rationale and §14/§15 compliance reference)

> **Key divergences from the original plan text below:**
> - Repo has **22 implemented games** (not 27), workspaces are `["server", "client/app", "mobile"]`, and `audio/` is ~45 MB (pruned to 4 phone SFX under `VITE_MOBILE_BUILD=1`).
> - `mobile/package.json` installs **8 plugins** (adding `@capacitor/app`, `@capacitor/keyboard`, `@capacitor/share`, `@capacitor/splash-screen`, `@capacitor/screen-orientation`, plus Capacitor 8's `SystemBars`).
> - iOS uses **Swift Package Manager** (`App.xcodeproj`, no CocoaPods) and includes `NSAllowsLocalNetworking` + `NSLocalNetworkUsageDescription`; Android uses opt-in `GAMMA_MOBILE_ALLOW_CLEARTEXT=1` for local dev.
> - `release.yml` calls `mobile-release.yml` automatically on every release tag (manual dispatch is only for rebuilds); `ServerSettingsScreen` is reached from "Change server" on connection/version error panels rather than a landing footer button; Klipy GIFs are used by Audio Overlay, News Broadcast, and Dream Pitch (plus MapLibre/Mapillary for Street Match & Dream Pitch); News Broadcast scripts are typed on **phones** (not the TV); `createRoom()` is used (not `hostRoom()`).

---

## 1. Executive Summary

Gamma is a networked party-game platform: phones are controllers, a shared display (TV / laptop / projector) is the view screen, and a Node/Colyseus server brokers rooms over WebSocket. It currently ships as a web app only. This plan turns the phone role into a **native iOS + Android app** by wrapping the existing Svelte SPA in **Capacitor 8** (the current stable major), with a small set of prerequisite fixes and native-bridge plugins.

**The recommendation in one sentence:** add a `mobile/` Capacitor workspace that builds the existing `client/app` bundle into native iOS (`ios/`) and Android (`android/`) projects, point the app at the **centrally-hosted server** (`wss://gammagames.xyz`) by default with a server-address setting for testing/advanced use (a WebView cannot auto-derive the server URL), allowlist the WebView origins on the server, wire four native plugins (haptics, keep-awake, preferences), and fix **one game-breaking iOS bug** (MediaRecorder emits `audio/mp4` on iOS, but the server only parses WebM — Sound Replication and Audio Overlay cannot work on iPhones today).

### Why Capacitor, not alternatives

| Approach | Verdict | Reason |
|---|---|---|
| **Capacitor (recommended)** | ✅ Ship it | Reuses 100% of the Svelte SPA + all game code. Native plugins cover the API gaps (haptics, wake lock, preferences). No rewrite. |
| PWA ("Add to Home Screen") | ❌ Secondary | No App Store/Play presence, haptics unavailable on iOS, screen-wake unreliable, no mic permission-grant control. Good as a stopgap, not the deliverable. |
| Tauri 2 mobile | ⚠️ Risky | WKWebView-based like Capacitor, but mobile support is younger; plugin ecosystem thinner; extra Rust toolchain. No advantage for this stack. |
| Native rewrite (Swift/Kotlin) | ❌ Rejected | Would rewrite 27 implemented games + Colyseus state sync. Years of work. No business justification. |

Capacitor's WebView is the *same* engine the web app already runs in (WKWebView / Android WebView), so anything that works in iOS Safari / Chrome works in the app. The engineering work is concentrated where the research found real gaps — enumerated precisely below.

---

## 2. Goal & Constraints

- **Goal:** installable Android + iPhone apps that let a phone join a Gamma room as a player (and, for tablets/TVs, as a view screen) against the **centrally-hosted server** (`wss://gammagames.xyz`). Local/LAN hosting is a **dev/testing path only** — the store app always points at the hosted server.
- **Constraints:**
  - Reuse the existing Svelte SPA and all game code; do not fork the client.
  - The Colyseus server continues to support the existing web client (no regression).
  - The app connects over `wss://` to the hosted server (uniform across all device types); `ws://` LAN is used only in dev builds for local testing.
  - Must pass Apple App Review and Google Play policy (Guideline 4.2 / minimum functionality, privacy, permissions).
  - The user reviews this plan before any implementation.

---

## 3. Current State Assessment

### 3.1 What ships today

- **Client:** one Vite SPA at `client/app` serving **both** the player and view-screen roles (chosen at runtime). Svelte 4.2, Vite 5.2, Tailwind 3.4, three.js (lazy-loaded), colyseus.js 0.15.
- **Server:** Colyseus 0.15.57 (single `gamma_room` type), Express HTTP surface, TTS proxy, Redis/k8s for hosted mode. `isOriginAllowed()` fail-closed origin policy (D19).
- **Build:** npm workspaces monorepo (`server/`, `client/app/`, `client/shared/`). `client/app/dist` is **93 MB**, of which **91 MB is the bundled `audio/` directory** (23 files, copied by the `extraStaticDir` Vite plugin).

### 3.2 Mobile-relevant network surface

| Surface | Protocol | Mobile role |
|---|---|---|
| Colyseus room join + state sync | WebSocket (`ws://` LAN or `wss://` public) | Core |
| Matchmaking HTTP (`/matchmake/join`) | HTTP, same host, done by colyseus.js before WS | Core |
| TTS audio proxy `/api/tts/audio/:jobId` | HTTP | News Broadcast |
| Audio-overlay clip proxy | HTTP | Audio Overlay |
| Klipy GIFs (News Broadcast) | HTTPS external | Optional |
| `config.js` runtime config | HTTP, injected by Docker entrypoint | **Not present in native app** — server URL baked at build time (`VITE_SERVER_URL`) |

Everything else (audio files, three.js models) is bundled. So the *only* network dependency is the Colyseus server (+ external HTTPS for GIFs). Good news: no API-key distribution in the client.

### 3.3 Device APIs used in the codebase (audited)

| API | Where | Web status |
|---|---|---|
| `navigator.vibrate` | HotPotato (pot shake) | **Android only — silent no-op on iOS** |
| Screen Wake Lock | `deviceLockdown.ts` (all games) | **Unreliable in WKWebView even on iOS 16.4+** |
| DeviceMotion / DeviceOrientation | WesternStandoff (aim), EscapeMaze (shake), FireMatchBlowShake | iOS needs permission + `NSMotionUsageDescription`; Capacitor auto-grants |
| `getUserMedia` + MediaRecorder | SoundReplication, AudioOverlay, FireMatchBlowShake | **iOS emits `audio/mp4` only — server parses WebM → broken** |
| Mic stream caching / consent | `permissions.ts`, LobbyScreen consent overlay | — |
| `localStorage` | `gamma-player-drawing`, `gamma-theme`, `gamma:standoff:debug`, `gamma_control_mode` | Works in WebView but may be wiped on iOS |
| `sessionStorage` | `gamma-session` (reconnect token), `gamma-motion-granted` | Same caveat |

### 3.4 What breaks in a WebView today (verified)

1. **Server URL resolution (breaks 100% of connections).** `client/shared/colyseusClient.ts` resolves the server URL **synchronously at module load** by auto-deriving from `window.location`. In a Capacitor WebView the origin is `capacitor://localhost` (iOS) / `https://localhost` (Android), so auto-derive produces `ws://localhost:2567`/`wss://localhost/ws` — i.e. the phone dials *itself*. There is no settings UI for a server address anywhere in the app.
2. **Origin policy (would reject the WebView).** The server's fail-closed `isOriginAllowed` (D19) rejects any origin not in `ALLOWED_ORIGINS` or not same-host. A WebView connects with `Origin: capacitor://localhost` (iOS) or `https://localhost` (Android) → rejected. **Additionally, the existing WebSocket-side check is dead code:** `GammaRoom.onAuth` reads `client.upgradeReq?.headers?.origin`, but the installed `ws-transport@0.15.3` + `ws@7.5.10` never populate `client.upgradeReq` (the transport passes `req` to `_onJoin(client, req)`, which forwards it to `onAuth(client, options, req)` as the **third argument** — never stored on the client). I verified this in `node_modules/@colyseus/ws-transport/build/WebSocketTransport.js` (`onConnection`), `node_modules/@colyseus/core/build/Room.js` (`_onJoin`), and `node_modules/@colyseus/ws-transport/build/WebSocketClient.js` (no `upgradeReq` field). **Result: the WS origin gate enforces nothing today.** (HTTP `/matchmake/*` is served by Colyseus core and bypasses the Express `cors` middleware entirely, reflecting any origin — see §7.3.)
3. **MediaRecorder codec (breaks 2.5 games on iOS).** `SoundReplication.svelte:152` and `AudioOverlay.svelte:272` pick `audio/webm` only, and `new MediaRecorder(stream, {mimeType})` is called with no fallback and no try/catch. On iOS WKWebView the only supported container is `audio/mp4` → `new MediaRecorder` throws / recording never starts. The server's `registry-06-sound-replication/_extractWebMFrameSizes` (line 728) parses **Matroska/WebM** frame sizes; even if the client recorded mp4, scoring would fail. **This is the single most user-visible bug: Sound Replication, Audio Overlay, and FireMatchBlowShake's mic path are dead on iPhones.**
4. **Haptics.** `navigator.vibrate` is unimplemented in WebKit (all iOS browsers, WKWebView). HotPotato gives iPhone players zero tactile feedback. No Capacitor plugin is wired.
5. **Wake lock.** `deviceLockdown.ts` requests the web Screen Wake Lock, which does not reliably hold inside WKWebView (WebKit requires a host-app private SPI). Screen can sleep mid-round on iOS.
6. **Cleartext WS on Android.** Android 9+ (API 28+) blocks `ws://` by default. **Resolved by the wss-only decision (§11.2):** the release app only uses `wss://` to the hosted server, so no cleartext config is needed; dev builds already permit cleartext.
7. **Local Network permission (iOS 14+).** Any connection to a LAN IP triggers the Local Network consent prompt. **Not a release concern** — the app connects only to the hosted server over `wss://`; LAN joins are dev/testing only (§10.1).
8. **Bundle size.** 93 MB dist (91 MB audio). As a mobile binary this is acceptable-but-large (Play warns over 100 MB; iOS over 200 MB needs extra). Worth pruning (§8.7) but not a blocker.

---

## 4. Approach Selection

**Decision: Capacitor 8** (current stable; requires Node 22+, Xcode 26, Android Studio; Svelte 4 + Vite 5 supported — set `webDir` explicitly).

- Capacitor ships the web build **bundled** into the app; the app works offline-first and only needs the network to reach a game server. This is the correct mode for production. (`server.url` mode — loading the app from a remote URL — is dev/live-reload only and carries an App Store rejection risk; do **not** use it for shipping.)
- Native projects (`ios/`, `android/`) are **committed to git** and are the source of truth for native config (Info.plist, AndroidManifest, icons). This differs from Cordova's throwaway `platforms/` and is the official Capacitor practice.
- The two native folders are generated once via `npx cap add ios` / `npx cap add android` and then hand-edited for permissions, entitlements, and store config.

**Deliberately out of scope:** server-side changes to support "app hosts its own room" (the app is a *client*; hosting stays on a server machine/container). No accounts, no cloud sync.

---

## 5. Target Architecture

### 5.1 Repository layout (additive)

```
gamma/
├── client/                     (existing, unchanged structure)
│   ├── app/                    → Vite SPA (webDir for Capacitor = client/app/dist)
│   └── shared/
├── server/                     (existing + §7 changes)
├── mobile/                     ← NEW npm workspace (Capacitor root)
│   ├── package.json            (cap CLI, plugins, @capacitor/*)
│   ├── capacitor.config.ts     (appId, appName, webDir: "../client/app/dist")
│   ├── ios/                    (committed; generated by npx cap add ios)
│   ├── android/                (committed; generated by npx cap add android)
│   └── scripts/                (bump-mobile-version, build helpers)
├── docs/mobile-app-design.md   (this document)
└── package.json                (add mobile workspace to "workspaces")
```

Capacitor reads `webDir` → the built SPA. The `mobile/` workspace does not duplicate any app code; it only *wraps* `client/app`.

### 5.2 Component diagram

```
┌─────────────────────────── Phone (iOS/Android) ───────────────────────────┐
│  Native shell (ios/App, android/App)                                       │
│    ├─ WKWebView / Android WebView ── loads bundled Svelte SPA (dist)      │
│    ├─ @capacitor/haptics      → vibrate() shim for navigator.vibrate      │
│    ├─ @capacitor-community/keep-awake → screen wake (replaces web API)    │
│    ├─ @capacitor/preferences  → persisted server URL + settings           │
│    └─ (optional) @capacitor/screen-orientation for landscape games        │
└───────────────┬───────────────────────────────────────────────────────────┘
                │ WebSocket ws://<lan> / wss://<public>   (+ /matchmake HTTP)
                ▼
┌──────────────────────────── Colyseus server ──────────────────────────────┐
│  Express + Colyseus 0.15.57                                                │
│  • isOriginAllowed() extended to accept WebView origins (§7.2)             │
│  • onAuth(client, options, req) reads req.headers.origin  ← FIXED dead check│
│  • optional matchMaker.controller.getCorsHeaders override (§7.3)           │
│  • TTS proxy + audio-overlay proxy (unchanged)                              │
└────────────────────────────────────────────────────────────────────────────┘
```

### 5.3 Native origins & CORS model (the heart of the networking design)

| Platform | Page origin in WebView | WS `Origin` header sent |
|---|---|---|
| iOS Capacitor | `capacitor://localhost` | `capacitor://localhost` |
| Android Capacitor (default `https` scheme) | `https://localhost` | `https://localhost` |
| Android with `androidScheme: "http"` (cleartext dev) | `http://localhost` | `http://localhost` |
| Web (browser) | your host | your host |

Facts that shape the design (verified from the WebView/Capacitor research + installed packages):

- Browsers/WebViews **always** send `Origin` on the WebSocket upgrade; a JS WebView **cannot** suppress it. So the server must explicitly allow these origins. (True-native clients — a future Colyseus C SDK — send no Origin, and `isOriginAllowed` already returns `true` for no-Origin, so they remain permitted.)
- `@colyseus/ws-transport` performs **zero** origin validation itself; `ws@7.5.10` only reads Origin for the opt-in `verifyClient` hook. Origin policy is entirely app-layer. Good — we control it.
- `colyseus.js` makes an HTTP `GET /matchmake/<room>` (via `httpie` XHR, `withCredentials: true`) **before** opening the WS. Colyseus core answers that endpoint and reflects *any* Origin (bypasses Express `cors`). For the WebView this call must succeed; it will, out of the box — but it also means `ALLOWED_ORIGINS` alone does **not** fully gate `/matchmake` (§7.3).
- Android's `Origin: http://localhost` vs `Origin: https://localhost` matters only for which entry you allowlist; the scheme is fixed by `capacitor.config.ts` → `server.androidScheme` (default `https`).

---

## 6. Server URL Configuration (default = hosted server; settings for testing)

### 6.1 Why it must change

Today `colyseusClient.ts` auto-derives the server from `window.location` — brilliant for the web (phone opens `http://192.168.1.5:5173`, server resolves to `ws://192.168.1.5:2567`) and **wrong for a native app** (page origin is `capacitor://localhost`, so it derives `ws://localhost:2567` — the phone connects to itself). Also, resolution is **synchronous at module load**, which is incompatible with async native storage (`@capacitor/preferences`).

### 6.2 Settings UX

**Default (all app-store users):** the app connects to the **centrally-hosted server** `wss://gammagames.xyz` — baked in at build time via `VITE_SERVER_URL` (unchanged mechanism). No address entry on first run; the app just works.

**Advanced / testing:** a **Server settings screen** (reachable from the app landing/home screen, visible to both roles) lets a developer or power user point the app at a different server — e.g. a local laptop server for testing:

- **Custom address field.** Accepts three forms:
  - `192.168.1.5:2567` (LAN, dev/testing)
  - `ws://192.168.1.5:2567` / `wss://games.example.com/ws` (explicit protocol)
  - a bare hostname `roomserver.local:2567`
- **Normalization rule:** bare host:port → `ws://host:port` for LAN; if the user types `https://` → `wss://`; if no port → assume `2567` for LAN, `/ws` for a public hostname. Store the **normalized** URL, not the raw text.
- **Test connection button** — attempts a short WebSocket handshake (a real `colyseus.js` `getAvailableRooms` or a raw `ws` ping) and shows green/red with the server's response, without joining a room.
- **"Use default server" reset** — one tap returns to `wss://gammagames.xyz`.
- **Saved presets:** remember the last N successful custom addresses (drop-down).
- **First-run flow:** no server prompt. On first launch the app connects to the default server; the settings screen is tucked under a small "server" link for those who need it. (No iOS Local Network prompt is needed — the app never scans or joins LAN in release.)
- **View role:** same screen (a tablet view screen also uses the default server).

### 6.3 Persistence & resolution order (client change)

Replace the synchronous top-level `resolveServerUrl()` with an **async resolver**:

```
Phase A (native, async):  await Preferences.get("gamma-server-url")
   └─ if set (user override in Settings) → use it
Phase B (default):        VITE_SERVER_URL build define
   └─ wss://gammagames.xyz in release builds (baked in at build time)
Phase C (web fallbacks, unchanged semantics):
   └─ window.__GAMMA_CONFIG__.serverUrl
   └─ __SERVER_URL__ build define
   └─ auto-derive from window.location (web only; no-op in WebView)
```

- Expose `getClient()` / `createRoom` / `joinRoom` as **async lazy initializers** (`await ensureClient()` before connecting) rather than a module-load-time constant. This is a refactor of `colyseusClient.ts`'s public surface — see §8.3.
- Keep `getServerHttpBaseUrl()` derived from the same resolved URL (for the TTS proxy).
- Persist the user's chosen address to `@capacitor/preferences` on the native side only (feature-detect: if `Capacitor` is present use Preferences, else fall back to `localStorage`). Never write to localStorage on web (web keeps its existing behavior).

---

## 7. Server-Side Changes

All changes are additive and preserve web behavior.

### 7.1 FIX — dead D19 WebSocket origin check (critical, affects security posture today)

**Problem (verified):** `server/src/rooms/GammaRoom.ts:248` does `client.upgradeReq?.headers?.origin`, but `client.upgradeReq` is always `undefined` with the installed `ws-transport@0.15.3` + `ws@7.5.10` — so `isOriginAllowed(undefined, …)` returns `true` for *every* WS connection. The documented WebSocket origin policy currently enforces nothing.

**Fix:** read the request from the third `onAuth` argument (this is the supported hook; `Room._onJoin` forwards it):

```ts
import type { IncomingMessage } from "http";

onAuth(client: Client, options: JoinOptions, request?: IncomingMessage): boolean {
  const origin = request?.headers?.origin;
  const host = request?.headers?.host;
  if (!isOriginAllowed(origin, host)) {
    throw new ServerError(4001, "Origin not allowed");
  }
  // …rest unchanged
}
```

### 7.2 Allowlist WebView origins

`isOriginAllowed()` already supports `ALLOWED_ORIGINS`. Add the WebView origins to the default/dev config and document for production:

- `capacitor://localhost` (iOS)
- `https://localhost` (Android default scheme)
- `http://localhost` (Android cleartext/dev scheme)

Options:
- **For the managed k8s deployment (the primary case):** the operator injects `ALLOWED_ORIGINS`; update the default/Helm value to include the WebView origins. E.g. `ALLOWED_ORIGINS=capacitor://localhost,https://localhost,http://localhost,http://localhost:5173`. Document in `docs/security.md` (currently says WebView origins are rejected — this section supersedes it).
- **For a local test server:** same env var — set `ALLOWED_ORIGINS` to include the WebView origins so dev builds can join.

No change to the no-Origin ⇒ allow rule (keeps curl/health probes and any future native SDK working).

### 7.3 Optional hardening — gate `/matchmake/*`

Colyseus core intercepts `/matchmake/*` on the HTTP server **before** Express middleware, and its default handler reflects any Origin with `Access-Control-Allow-Origin: <request origin>`. Your Express `cors` policy never sees these requests. If you want `/matchmake` fail-closed too, override the controller (documented Colyseus recipe):

```ts
import { matchMaker } from "@colyseus/core";
matchMaker.controller.getCorsHeaders = (req) => {
  const origin = req.headers.origin;
  return isOriginAllowed(origin, req.headers.host)
    ? { "Access-Control-Allow-Origin": origin ?? "*", "Access-Control-Allow-Credentials": "true" }
    : {};
};
```

**Recommendation:** do this in the same change as §7.1, so the entire HTTP+WS surface shares one origin policy. Test that the web client still joins (it will — web origins are still allowed).

### 7.4 Background / mobile tolerance (tuning)

- Colyseus ws-transport pings every `pingInterval` (default **3000 ms**) and terminates after `pingMaxRetries` (**2**) misses → a backgrounded iOS app (pongs suspended) is dropped in **~6–9 s**. Your `RECONNECT_GRACE_MS` is 30 s, which covers reconnect, but to be kind to mobile:
  - Raise `pingInterval` to 10–15 s and `pingMaxRetries` to 3–4 on the `WebSocketTransport` (server startup config). Longer silence tolerance = fewer spurious drops on iOS when the screen locks or the app briefly backgrounds.
  - Ensure the client reconnect flow (sessionStorage token → `room.reconnectionToken` / `client.reconnect`) is triggered on app foreground (`AppState` → `document.visibilitychange`). It already persists `gamma-session`; verify it fires on mobile foreground, not just page reload.
- Keep the 30 s grace; it comfortably exceeds any realistic ping budget.

---

## 8. Repo Fixes Required (prerequisite changes)

Ordered by severity. These are the "other fixes/changes" called out per the task.

### 8.1 P0 — MediaRecorder codec fallback (iOS game-breaking)

**Files:** `client/app/src/games/player/SoundReplication.svelte:152`, `AudioOverlay.svelte:272`, and the shared recorder helper if extracted.

**Problem:** hardcoded `audio/webm;codecs=opus` → `audio/webm`; no `audio/mp4` fallback; no try/catch around `new MediaRecorder`. iOS WKWebView supports only `audio/mp4` → recording throws on iPhone.

**Fix (web-safe — also improves desktop Safari!):**

```ts
const MIME_TYPES = [
  "audio/webm;codecs=opus", "audio/webm",
  "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/m4a",
];
function pickMimeType(): string | undefined {
  return MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
}
// …
try {
  const mimeType = pickMimeType();
  mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
} catch (e) {
  // surface a readable "mic recording not supported on this device" state
}
```

Record `mimeType` and **send it to the server** with the audio payload so the server can pick a decoder (§8.2).

### 8.2 P0 — Server: accept non-WebM recordings

**File:** `server/src/games/registry-06-sound-replication/index.ts` (`_extractWebMFrameSizes` at line 728 and `_computeScores`).

**Problem:** scoring assumes a WebM/Matroska container; an iOS mp4 upload would fail the parse (and currently the client can't even record).

**Fix:** branch on container:
- **WebM:** keep the existing `_extractWebMFrameSizes`.
- **mp4/m4a:** implement a lightweight `_extractMp4FrameSizes` — read the `stsz`/`stco` sample tables (or simpler: use the audio samples' byte ranges from `stsz` + `stsc`) to build the same per-frame-size array the energy-profile scoring consumes. Alternatively, extract per-slice **byte lengths** from the mp4's `mdat` via the sample table; the score function only needs a monotonic sequence of frame sizes — both containers can produce it.
- **Fallback:** if the container is unrecognized, fall back to a fixed-window chunking of the raw bytes (still yields a usable energy profile) instead of throwing.
- Same for the audio-overlay path if it reuses this parser (check `AudioOverlay` server handling).

### 8.3 P1 — `colyseusClient.ts`: async lazy resolution (see §6.3)

**File:** `client/shared/colyseusClient.ts`.

**Changes:**
- `const SERVER_URL = resolveServerUrl()` at module load → an `ensureResolved()` that reads `@capacitor/preferences` when `Capacitor.isNativePlatform()` (feature-detect; keep `localStorage` on web).
- `getClient()`, `hostRoom()`, `joinAsViewer()`, `createRoom()`, `joinRoom()`, `getServerHttpBaseUrl()` become async (or keep sync wrappers that throw "not yet resolved" and add async variants). Sweep call sites (`App.svelte`, LobbyScreen, GameScreen, viewer screens) to `await`.
- Add a `setServerUrl(url)` / `getServerUrl()` pair used by the new settings screen; persist via Preferences on native, localStorage on web.
- Force `transports: ["websocket"]` on the Colyseus client (WebView has no Node transport; avoids the CJS `require("ws")` interop path).

### 8.4 P1 — Haptics polyfill

**New file:** `client/app/src/lib/haptics.ts` (shared).

```ts
import { Capacitor } from "@capacitor/core";
import { Haptics } from "@capacitor/haptics";

export async function vibrate(pattern: number | number[]): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    const [ms] = Array.isArray(pattern) ? pattern : [pattern];
    await Haptics.vibrate({ duration: Math.max(ms ?? 0, 30) });
    // ignore the multi-pulse nuance: Haptics.impact() for sharp bursts
  } else if (navigator.vibrate) {
    navigator.vibrate(pattern);
  }
}
```

Replace the three `navigator.vibrate` calls in `HotPotato.svelte` (134, 173, 180) with `void vibrate([...])`. Consider also wiring haptics into WesternStandoff's "gunshot" and other high-stakes moments during the app pass.

### 8.5 P1 — Wake lock → native plugin

**File:** `client/app/src/lib/deviceLockdown.ts` (lines ~152–180 wake lock logic).

**Change:** keep the web Screen Wake Lock path for browsers; when `Capacitor.isNativePlatform()`, use `@capacitor-community/keep-awake` (`KeepAwake.keepAwake()` / `allowSleep()`), which maps to `UIApplication.isIdleTimerDisabled` (iOS) / `FLAG_KEEP_SCREEN_ON` (Android) — the reliable primitives. Keep the graceful-degrade behavior if neither is available.

### 8.6 P1 — Motion/orientation permission on iOS

- Add `NSMotionUsageDescription` to `ios/App/App/Info.plist` (§10.1). Capacitor already implements the `WKUIDelegate` permission hook, so `DeviceOrientationEvent.requestPermission()` (already called from user gestures in the game components) will succeed — but only with the Info.plist key present.
- Keep the existing session-scoped `gamma-motion-granted` flag; note iOS 13–14 requires re-request each launch (already handled by re-requesting on demand).
- Android needs nothing (no motion permission gate).

### 8.7 P1 — Persistence audit for native

**Files:** any `localStorage`/`sessionStorage` consumers.

- **Reconnect token (`gamma-session`):** this is the *most critical* persisted value (auto-rejoin). On iOS, WKWebView storage can be evicted by the OS; if it's evicted mid-session the player simply has to re-enter the room — acceptable, but on mobile prefer `@capacitor/preferences` for this key so it survives (feature-detect native).
- **Cosmetic/settings keys** (`gamma-theme`, `gamma_control_mode`, `gamma-player-drawing`, `gamma:standoff:debug`): fine to leave in localStorage; losing them on iOS is non-destructive. Documented, not changed.

### 8.8 P2 — Bundle size

- 91 MB of `audio/` is copied wholesale into `dist`. For mobile, add an `assetExcludes`/build-time filter so only the ~24 referenced tracks ship, or move audio behind lazy `fetch()` + preload for the specific game. Target ≤ 40 MB. Non-blocking; the 93 MB web bundle already ships.

---

## 9. Native Capability Gap Table (research synthesis)

What the WebView gives you for free vs. what needs a plugin/native config. All items verified against current WebKit/Chromium/Capacitor behavior.

| Capability | Web (desktop/Chrome) | iOS WKWebView | Android WebView | Action |
|---|---|---|---|---|
| **Vibration** | ✅ | ❌ **absent** (WebKit refuses API) | ✅ | `@capacitor/haptics` (§8.4) |
| **Screen wake** | ✅ (Chrome) | ⚠️ partial; lock not held without host SPI | ✅ | `@capacitor-community/keep-awake` (§8.5) |
| **Device motion/orientation** | ✅ (+permission) | ✅ Capacitor auto-grants; needs `NSMotionUsageDescription` | ✅ no gate | Info.plist key only (§8.6) |
| **Mic + MediaRecorder** | ✅ | ✅ 14.3+; **`audio/mp4` only**; needs `NSMicrophoneUsageDescription` | ✅ needs `RECORD_AUDIO` + runtime grant | codec fix (§8.1/8.2) + permissions (§10/§11) |
| **Record + play simultaneously** | ✅ | ⚠️ fragile (separate-process audio session; can mute playback) | ✅ | test; if broken, use iOS 17 `navigator.audioSession.type='play-and-record'` or a native mic plugin |
| **LAN `ws://` WebSocket (dev/testing only)** | ✅ | ⚠️ needs Local Network consent + ATS nuance; `ws://` to raw IP OK (ATS exempts IP literals) | ⚠️ cleartext blocked 9+; dev builds only | release is `wss://` to the hosted server — no LAN config needed (§11.2) |
| **AudioContext** | ✅ | ⚠️ muted when Silent switch on (iOS 16.3+ regression); HTML `<audio>` ignores the switch | ✅ | prefer HTMLAudio for SFX in WebView, or set `navigator.audioSession.type='playback'` (iOS 17+) |
| **CORS origin** | your host | `capacitor://localhost` | `https://localhost` | allowlist server (§7.2) |
| **fetch to `http://` LAN (mixed content)** | blocked in secure context | blocked | allowed w/ cleartext | use `ws://` not `http://` fetch; TTS/overlay proxies go through the same host |
| **Persistence** | localStorage | localStorage works but OS may evict | localStorage | Preferences for reconnect token + server URL (§8.7) |

### Silent game-breakers checklist (from research)

1. Vibration on iOS → zero feedback without Haptics plugin. **Fix: §8.4.**
2. Mic recording → works on iOS 14.3+ but **mp4-only**; server must accept it. **Fix: §8.1/8.2.**
3. LAN `ws://192.168.x.x` → dev/testing only; release uses `wss://` to the hosted server, so no Local Network consent or cleartext config is needed. **Fix: §11.2 (wss-only).**
4. Screen wake → unreliable in WKWebView; use native plugin. **Fix: §8.5.**
5. Motion → needs `NSMotionUsageDescription` + user gesture. **Fix: §8.6.**
6. Silent switch → Web Audio muted on silent; choose HTMLAudio or `audioSession.type`. **Fix: §9.**

---

## 10. iOS Native Configuration

All in `mobile/ios/App/App/Info.plist` (plus Capacitor's generated files). The `ios/` folder is committed and hand-edited.

### 10.1 Required Info.plist keys (usage descriptions)

```xml
<key>NSMicrophoneUsageDescription</key>
<string>Gamma uses the microphone in a few games. In Sound Replication and Audio
  Overlay you record short clips that are sent to the game server and played on
  the shared screen. They are deleted when the game ends, and within 24 hours at
  the latest. Camp Fire listens for you blowing on your phone; that sound stays
  on the phone and is never recorded or sent.</string>
<key>NSMotionUsageDescription</key>
<string>Gamma uses motion sensors for tilt and shake controls in some games.</string>
```

- `NSLocalNetworkUsageDescription` is **not required** — the release app connects only to the hosted server over `wss://` and never joins the LAN. (If you ever test a release build against a local server, add it then.)
- Do **not** add `NSBonjourServices` (no mDNS in v1).
- **App Transport Security:** the release app uses `wss://` to the hosted server — ATS-clean, no exceptions. (Dev builds testing a local server: raw IP literals `ws://192.168.x.x` are ATS-exempt on iOS 10+; local *hostnames* would need `NSAllowsLocalNetworking` — do **not** use `NSAllowsArbitraryLoads`.)
- **Android cleartext has no iOS equivalent beyond ATS** — iOS simply does not block `ws://` to LAN IPs (dev-only anyway).

### 10.2 Privacy manifest (required iOS 17+, App Review 2024+)

- Capacitor ships a `PrivacyInfo.xcprivacy`. Because we use `@capacitor/preferences` (backed by `UserDefaults`), add the approved reason **`CA92.1`** for the UserDefaults API under `NSPrivacyAccessedAPICategoryUserDefaults`. Verify no other required-reason APIs are used (we do not use file timestamps, disk space, or system boot time).
- Keep a copy under `mobile/ios/App/App/PrivacyInfo.xcprivacy` and declare in the project.
- `NSPrivacyCollectedDataTypes` lists what §15.1 declares in App Store Connect: **Audio Data** (recordings) and **Other User Content** (News Broadcast text sent to the speech provider), both not linked to the user, not used for tracking, App Functionality only. Keep the two in step: Xcode's privacy report is built from this file.

### 10.3 Project settings

- Deployment target: Capacitor 8 minimum (iOS 15+; matches Capacitor 8 requirement).
- Status bar / orientation: leave as Capacitor default; per-game orientation handled in web CSS (already works).
- **Local Network capability entitlement** is not required as a separate entitlement for outgoing LAN connections; only the usage string + user consent. (If we later browse/advertise via Bonjour, add the entitlement + `NSBonjourServices`.)

---

## 11. Android Native Configuration

All in `mobile/android/`. Committed, hand-edited.

### 11.1 Manifest permissions (`AndroidManifest.xml`)

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
```

- `INTERNET`: required for all networking (Capacitor adds it by default; keep).
- `RECORD_AUDIO`: runtime "dangerous" permission — **must be requested at runtime in context** (the existing consent overlay in LobbyScreen already does this; ensure the Android path calls `requestPermissions` via Capacitor's permission APIs or the WebView permission callback).
- `MODIFY_AUDIO_SETTINGS`: fixes the "Unable to select communication device!" error on some devices when recording while audio plays.
- **Do NOT declare** `ACCESS_LOCAL_NETWORK` / `NEARBY_WIFI_DEVICES` (see §11.4).

### 11.2 Cleartext traffic — **wss-only release, no cleartext flag**

**Decision (2026-08-09):** the release app connects **only over `wss://`** to the hosted server (`gammagames.xyz`). Android 9+ blocks `ws://` in release builds, but the app never uses `ws://` in release — so **no `android:usesCleartextTraffic` flag and no network security config are needed.** This is the most device-compatible posture: every device type (phones, tablets, TVs, laptops) connects identically over `wss://`, with no per-device cleartext exceptions.

- **Local testing** (laptop server over `ws://192.168.x.x:2567`) happens in **dev builds** — Capacitor's debug mode already permits cleartext (`server.cleartext: true` in `capacitor.config.ts` applies to debug; verify it does not leak into release). The Settings screen's custom address is how a dev build points at the laptop.
- **If you ever need a release build to reach a local server** (e.g. a venue with no internet), add a network security config allowlisting that host then — it is a small, additive change, not a v1 requirement.
- **Do not** use global `android:usesCleartextTraffic="true"` (deprecated for API 38+, sloppy).

### 11.3 Target API level

- Google Play requires **target API 36 (Android 16)** for new apps/updates effective **Aug 31, 2026**. Set `targetSdk = 36`, `compileSdk = 36` in `mobile/android/app/build.gradle` (Capacitor 8 defaults align; verify).
- **Android 16 Local Network Protections (LNP):** irrelevant for the release app — it never connects to LAN IPs (wss-only). Do **not** declare `ACCESS_LOCAL_NETWORK`. If a future release build ever needs LAN (self-hosted fallback), LNP at API 37+ would require the `ACCESS_LOCAL_NETWORK` runtime permission (NEARBY_DEVICES group) or an NsdManager system picker — track as a known future requirement, not a 2026 blocker.

### 11.4 Signing (Android)

- Generate `release.keystore` once (`keytool -genkey -v -keystore release.keystore -alias gamma -keyalg RSA -keysize 2048 -validity 10000`); **store it in the private deploy repo + a password-manager backup — never in the public `gamma` repo.** The public repo builds an *unsigned* AAB; the deploy repo signs post-build with `jarsigner` (§14.1/14.3). Play App Signing uses a dedicated upload key.
- `versionCode` from `git rev-list --count HEAD` (see §14.4).

---

## 12. UI/UX Shell Changes (app-facing)

Minimal, deliberate — the SPA already does the heavy lifting.

1. **Server settings screen** (§6.2) — advanced/testing only. Shows the current server (default `wss://gammagames.xyz`), a custom-address field, test-connection, saved presets, and a "use default server" reset.
2. **First-run onboarding** — "Join a room on your TV" + permission consent (mic + motion) already exists in LobbyScreen; keep the native permission requests in the same flow. No server address entry — the app connects to the default server.
3. **Connection error overlay** — improve the existing error screen to distinguish *"can't reach gammagames.xyz"* (offered "retry" + "change server address" for testing) from room-level errors. This is the app's most important failure state.
4. **View-screen mode on tablets** — the SPA already supports view role; no change beyond ensuring the server-settings screen is reachable. Landscape orientation on tablet is handled by existing CSS.
5. **Safe-area / notch** — Capacitor injects a viewport-fit=cover-capable WebView; add safe-area insets (env(safe-area-inset-*)) to the app's top bars so the player HUD clears the Dynamic Island/notch. Small CSS pass.
6. **Haptics on key moments** — beyond HotPotato, consider subtle haptics for round-start/end and WesternStandoff shots (optional polish).

---

## 13. Testing Strategy

### 13.1 Web regression (unchanged)

- Existing CI (lint / typecheck / unit / Playwright e2e) must stay green. The §8.1 codec change is web-safe and should be covered by a unit test (`pickMimeType` with a mocked `MediaRecorder.isTypeSupported`).
- The §7 server changes must not break web joins: add a server unit test asserting `isOriginAllowed` accepts WebView origins and rejects a foreign origin, and that `/matchmake` still returns CORS headers for allowed origins.

### 13.2 On-device matrix

| Device | iOS version | Key checks |
|---|---|---|
| iPhone 12+ | iOS 18.x | mic recording (mp4) end-to-end; motion; vibration (Haptics); screen wake; `wss://` join to hosted server; background→reconnect; Silent switch audio behavior |
| iPhone (older) | iOS 15/16 | same, plus `navigator.audioSession` absence paths |
| Android Pixel/OnePlus | Android 14–16 | `wss://` join to hosted server; RECORD_AUDIO runtime grant; vibration; wake |
| Tablet (view role) | iOS/Android | join_code view; landscape; server settings |

### 13.3 LAN test harness

- A dev script that starts the Colyseus server on `0.0.0.0:2567` and prints the machine's LAN IP; a dev build's Test-connection button validates reachability. (Release builds always use the hosted server.)
- Automatable end-to-end: Playwright already drives the web client; for the native app, add a **smoke test on CI** that boots the built Android app in an emulator (Capacitor supports `npx cap run android`) against a CI-hosted server and asserts a join. iOS simulator smoke is a **local** follow-up (the Mac's Xcode simulator), since there are no Apple CI runners.
- Manual party test: 2+ phones + 1 TV/laptop, over Wi-Fi, for the full game catalog (at least the mic/motion/vibrate games).

---

## 14. CI/CD & Distribution

### 14.0 Release model (revised — no Apple runners, both stores released from one private repo)

**Decision:** No Apple-hosted runners. **Both platforms are released from a single private `gamma-deploy` repo**; the public `gamma` repo holds the code + tests and never touches the stores — its only mobile output is an **unsigned, uninstallable** build artifact. Android is **built** in GitHub Actions on `ubuntu-latest` (free) as an **unsigned** AAB (§14.1); iOS **must be built on the Mac** (macOS + Xcode are unavoidable) but the resulting signed `.ipa` is handed to the deploy repo, which owns the TestFlight upload via the App Store Connect REST API (§14.2). The deploy repo is the single place that signs and ships to both stores (§14.3). This was changed from the original all-CI design because Apple-hosted runners are cost-prohibitive, and because the public repo should never hold signing secrets.

```
ANDROID BUILD   (gamma repo, public — GitHub Actions, ubuntu-latest, free)
  workflow_dispatch (manual, inputs: ref + version) →
    build web → cap sync android → bundleRelease (UNSIGNED) →
    publish AAB + .sha256 to GitHub Release $version

IOS BUILD       (local, on the Mac — macOS/Xcode unavoidable)
  make ios-build →
    npm ci → build web → cap sync ios → bump version →
    xcodebuild archive → export signed .ipa →
    gh release create $version --repo gamma-deploy (private)
      with App.ipa + App.ipa.sha256

DEPLOY          (gamma-deploy repo, private — the only place that ships to stores)
  deploy-android.yml (manual, input: version + track) →
    download AAB → verify sha256 → jarsigner sign → upload to Play
  deploy-ios.yml (manual, input: version) →
    download .ipa → verify sha256 → upload to TestFlight via ASC REST API
```

### 14.1 Android build pipeline (GitHub Actions, this repo)

**Decision:** the public `gamma` repo **builds but does not sign or deploy.** It produces an **unsigned** AAB + checksum and publishes them as a GitHub Release asset. A separate **private deploy repo** (see §14.3) downloads, verifies, signs, and uploads to Play. This keeps every signing secret out of the public repo's CI entirely.

New, **separate** workflow file `mobile-release.yml` (do NOT bolt onto the existing `release.yml`, which fires on every push and cuts Docker/GitHub releases — you must not build the app on every push).

- **Triggers:** `workflow_dispatch` (manual) with inputs `ref` (the git ref to build, default `main`) and `version` (the release tag to attach to, e.g. `v1.2.3`). Optionally also `push` on `v*` tags. Never `pull_request` / `pull_request_target` (see §14.5 — fork PRs must not reach secrets).
- **Job** on `ubuntu-latest`: checkout `ref` → setup-node + `npm ci` in `client/app` → `npm run build` with `VITE_SERVER_URL=wss://gammagames.xyz` (the default server, §6.2) → `cd mobile && npx cap sync android` → `./gradlew bundleRelease` (JDK 21 + Android SDK 36) → outputs **unsigned** `.aab` + `mapping.txt`.
- **Publish:** compute SHA-256 of the AAB → `gh release upload "$version" app.aab app.aab.sha256 mapping.txt` (create the release if the tag's release doesn't exist). The `version` input tells it which release to attach to — the tag is created by the existing `release.yml` or manually.
- **Env setup:** hand-rolled steps (`actions/setup-node`, `actions/setup-java`, Android SDK via the built-in runner image) — matches the repo's existing explicit CI style; avoids third-party action supply-chain surface.
- `npx cap sync` = copy + update. Run **after** the web build (webDir must exist). Commit `mobile/android/`; the workflow only needs `npm ci → build → cap sync → gradle`.
- **Why unsigned:** an AAB can be signed after build with `jarsigner` (§14.3). Building unsigned means this public repo holds **no keystore at all** — the strongest possible posture for a public repo.

### 14.2 iOS build (local, on the Mac) + TestFlight upload (deploy repo)

iOS **must be built on the Mac** — the public repo has no macOS runner, and signing is baked into the build. The Mac produces the **signed** `.ipa` and hands it to the private deploy repo, which owns the TestFlight upload. A `make ios-build` target (or `mobile/scripts/ios-build.sh`) drives the build:

```bash
# from repo root
npm ci                          # reproducible deps
npm run build --workspace client/app   # produces client/app/dist (webDir)
cd mobile && npx cap sync ios
node scripts/bump-mobile-version.mjs --build "$(git rev-list --count HEAD)"   # §14.4
xcodebuild -workspace App.xcworkspace -scheme App -configuration Release \
  -archivePath build/App.xcarchive archive
xcodebuild -exportArchive -archivePath build/App.xcarchive \
  -exportOptionsPlist ExportOptions.plist -exportPath build/ipa
# hand the signed .ipa to the deploy repo (private) — never the public repo
gh release create "$VERSION" build/ipa/App.ipa build/ipa/App.ipa.sha256 \
  --repo gamma-deploy --title "iOS $VERSION" \
  --notes "Signed .ipa for TestFlight upload"
```

- **Prerequisite (confirmed):** the Mac has only Command Line Tools today — install the full **Xcode** (App Store, ~7 GB) + accept the license + install iOS platform. Then the one-time `xcodebuild -runFirstLaunch` / Xcode → Settings → Components to fetch the iOS simulator/runtime if you want simulator smoke tests (not required for the archive path).
- **Signing:** with local builds, **skip Fastlane match entirely** — use Xcode automatic signing with your Apple Developer account (cert + provisioning profile live in the Mac keychain), or manual Distribution cert. Only a plain `ExportOptions.plist` with `method: app-store-connect` is needed.
- **App Store Connect API key** (Users & Access → Integration): `key_id`, `issuer_id`, `.p8` (content downloadable once; store in your password manager). App Manager role is enough for uploads. The `.p8` is needed by the **deploy repo** for the TestFlight upload (§14.3) — it is a secret there, never in the public repo's CI.
- **No notarization needed** — notary only applies to Developer ID (outside App Store). TestFlight upload via the ASC REST API (§14.3) uses the API key.
- `ExportOptions.plist` uses `app-store-connect` (current value), not the deprecated `app-store`.
- **Why this is safe:** the signed `.ipa` goes only to the **private** deploy repo (or straight to TestFlight) — it is never published to the public repo, where anyone could download and install it. The `.p8` lives in the private deploy repo + password manager, never in the public repo's CI.

**Why the deploy-repo split for iOS (decided 2026-08-09):** the user wants **one place that owns all store releases**, for consistency with Android. The public repo cannot build iOS (needs macOS), so the "build here" leg stays on the Mac — but the **release** (TestFlight upload) is managed from the same private `gamma-deploy` repo as Android. This is not a security necessity like Android (the `.p8` is revocable and the cert lives in the Mac keychain regardless), but it gives a single, consistent release surface: `gamma` = code + tests, `gamma-deploy` = every store release.

**Fallback (if you ever want to skip the deploy repo):** the Mac can upload directly with `xcrun altool --upload-package build/ipa/App.ipa --type ios --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"` — one command, no repo round-trip. Keep this as a documented escape hatch, not the default.

**Never publish a signed `.ipa` to the public repo's release** — unlike the unsigned AAB (harmless/uninstallable), a signed IPA is directly installable by anyone who downloads it. The public-release artifact path is Android-only by design.

### 14.3 Deploy repo (separate, private) — the only place that ships to stores

**Decision:** a small **private** repo (e.g. `gamma-deploy`) is the **single place that signs and uploads to both stores**. It has no app source — just workflows that pull a published artifact and ship it. Android artifacts come from the public `gamma` repo's GitHub Release (unsigned AAB); iOS artifacts come from the Mac (signed `.ipa`), pushed to this repo's own GitHub Release (§14.2).

- **Repo contents:** `.github/workflows/deploy-android.yml` + `.github/workflows/deploy-ios.yml`; nothing else. Secrets on the repo: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (optional if uploading manually), `ASC_KEY_ID`, `ASC_ISSUER_ID`, `APP_STORE_CONNECT_API_KEY_P8`.
- **Workflow `deploy-android.yml`** — trigger: `workflow_dispatch` with input `version` (e.g. `v1.2.3`) and `track` (internal / beta / production):
  1. Download `https://github.com/JUSTINWMYLES/gamma/releases/download/$version/gamma-$version.aab` (public repo → no auth needed) + its `.sha256`.
  2. **Verify the checksum** before doing anything with it.
  3. Decode `ANDROID_KEYSTORE_BASE64` → `jarsigner -keystore upload.keystore -storepass "$ANDROID_KEYSTORE_PASSWORD" gamma-$version.aab "$ANDROID_KEY_ALIAS"` (Play App Signing upload key; an unsigned AAB is signable post-build this way).
  4. Upload: `r0adkll/upload-google-play` action (with `service_account_json`, `aab_file`, `track`) **or** `gplay upload --track-name internal`, **or** skip CI upload and drop the signed AAB into Play Console's web UI.
- **Workflow `deploy-ios.yml`** — trigger: `workflow_dispatch` with input `version`:
  1. Download the signed `.ipa` + `.sha256` from **this repo's own** GitHub Release `$version` (created by the Mac in §14.2).
  2. **Verify the checksum.**
  3. Upload to TestFlight via the **App Store Connect REST API** (`POST /v1/buildUploads`) using `ASC_KEY_ID` / `ASC_ISSUER_ID` / `APP_STORE_CONNECT_API_KEY_P8` — works from `ubuntu-latest`, no Apple runner needed. (Or `fastlane pilot` if you later want it.)
- **Trigger options:**
  - *Manual in deploy repo (recommended):* a human types `v1.2.3` → ship. No cross-repo tokens.
  - *Automatic via `repository_dispatch`:* gamma's `mobile-release.yml` fires a dispatch event at the private repo after publishing; requires a PAT (scoped to the deploy repo) stored as a gamma secret — adds a cross-repo secret to the public repo, so only worth it if shipping often.
- **Google Play service account** with Play Developer API enabled; first-time Play setup (listing, first AAB, Data safety form) is **manual** in Play Console before API uploads work. Upload `mapping.txt` alongside the AAB for crash deobfuscation; `validate_only: true` on the first upload.
- **Keystore backup:** back the keystore up in your password manager — Play requires the same key forever; losing it means you can never update the app.

### 14.4 Versioning

Capacitor does **not** propagate versions to native projects. Add `mobile/scripts/bump-mobile-version.mjs` that, from `--version`/`--build` args, sets:
- Android: `versionName` + `versionCode` in `android/app/build.gradle`
- iOS: `CFBundleShortVersionString` + `CFBundleVersion` in `ios/App/App/Info.plist` (or `MARKETING_VERSION`/`CURRENT_PROJECT_VERSION` in project.pbxproj)
- **Build number = `git rev-list --count HEAD`** (currently **151**) for **both** platforms. This is the single source of truth for a hybrid local-iOS / CI-Android setup: identical everywhere, always strictly increasing, no reliance on `GITHUB_RUN_NUMBER` (which iOS-locally never sees). Both stores require monotonically increasing build numbers.
- Human-readable version (`versionName` / `CFBundleShortVersionString`) stays `1.0.0` → bumped per release, decoupled from the build counter.
- (`capacitor-set-version` npm package also does this — pick one; the repo's own script is more controllable.)
- The `version` passed to `mobile-release.yml` and to the deploy repo's workflows (`deploy-android.yml` / `deploy-ios.yml`) is the **same release tag** (`v1.2.3`), so a given tag maps 1:1 to a downloadable, shipable artifact.

### 14.5 Security: public build repo + private deploy repo

The repo is **public** (`github.com/JUSTINWMYLES/gamma`). The architecture makes that safe by construction:

- **The public repo holds zero signing secrets.** It builds an *unsigned* AAB. Even a fully compromised public CI build cannot leak a keystore/service-account that was never there.
- **Never expose secrets to PRs.** GitHub does not inject secrets into fork-PR runs, and `mobile-release.yml` must **never** use `pull_request` / `pull_request_target` triggers — only `workflow_dispatch` or tag pushes on the default branch.
- **All signing secrets live only in the private deploy repo** — Android keystore + Play service-account, and the iOS `.p8` API key. The iOS distribution cert + provisioning profile necessarily live in the Mac keychain (that's where the build signs), but the `.p8` used for uploads is a deploy-repo secret. The deploy repo should stay private and low-access.
- **Checksum verification** in the deploy workflow guards against a tampered/corrupted AAB download (the artifact is unsigned and public by design).
- **Keystore offline backup is mandatory** (§14.3) — treat it like the app's private key; it cannot be regenerated.
- **Keep release workflows minimal** and only official actions; a compromised third-party action in the public build could only alter the unsigned artifact (caught by checksum) — it cannot read signing secrets.
- Do not commit `mobile/ios/App/App/GoogleService-Info.plist` or any `.p12`/`.p8`/keystore if they ever appear (add to `.gitignore`).

### 14.6 Secrets checklist (private deploy repo + local Mac)

- **iOS (private deploy repo — never in the public repo):** `ASC_KEY_ID`, `ASC_ISSUER_ID`, `APP_STORE_CONNECT_API_KEY_P8` (also backed up in your password manager). Distribution cert + provisioning profile live in the **Mac keychain** (that's where the build signs) — they never enter any CI.
- **Android (private deploy repo only — never in the public repo):** `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` (+ optional `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`).
- **Public repo (`gamma`):** no signing secrets. (Optionally a `repository_dispatch` PAT if auto-deploy is later wanted — §14.3.)
- **Server (unchanged):** `ALLOWED_ORIGINS` extended with WebView origins (§7.2).

### 14.7 App ↔ server version compatibility (central-server model)

With all app-store users pointed at the centrally-hosted server, the app and server must stay compatible. They release on different cadences (app via stores, server via this repo), so:

- **Server reports its version** on join (a `version` field in the room state, or a `/version` HTTP endpoint).
- **The app checks it** at connect: if the server is older than the app's minimum supported version, show a clear "this server is out of date — update the game server" message instead of a confusing join failure.
- **Keep the minimum-version constant in one place** (`client/shared/`), bumped when a breaking protocol change ships.
- In practice the user controls both, so this is a guardrail, not a feature — but it turns a silent protocol mismatch into a readable error.

---

## 15. Store Compliance

### 15.1 Privacy policy + data safety (required on both stores)

- Publish a privacy policy URL. **Content:** mic access and that recordings are transmitted to the game server (gammagames.xyz) and relayed to the shared display for a round, then deleted when the game ends (Audio Overlay clips in the object store within 24 hours at the latest, by its lifecycle rule); text typed for News Broadcast is sent to the game server and, when speech is on, to the speech provider (Microsoft Azure or Google Cloud) to be read aloud — the audio is deleted when the game ends (ADR-010); WebSocket connections to the game server; **no accounts and no persistent server-side user data** (room state is ephemeral). Provide contact info.
- **App Privacy / Data safety forms:**
  - Declare **"Audio Data" / "Voice or sound recordings"** — collected, used for App Functionality (because a recording is transmitted off the phone to the TV/server; safe reading).
  - Declare **User Content** for the typed News Broadcast text, shared with a service provider (Azure or Google speech) for App Functionality only.
  - Declare **Data Not Collected** for everything else (no analytics, no crash reporters, no advertising).
- **Account deletion:** not required — the app creates **no accounts** (room codes are not accounts; the phone-host is just a client). State this in review notes + policy. Avoid silently creating guest accounts.
- **Apple 4.2 (minimum functionality):** the app is *not* a repackaged website because it uses real device sensors (mic, motion, haptics) and real-time gameplay. Call these out explicitly in review notes.

### 15.2 App Review practical mitigations (Apple)

- Reviewers connect to the **real production server** (`wss://gammagames.xyz`) — no LAN needed, no demo-server setup. Mitigations:
  1. Ensure the hosted server is reachable over `wss://` on 443 during review and note the URL in the review notes.
  2. Include a short video demo (mic round + motion game + a room on a shared display) attached to the review.
- Guideline 2.5.5 (IPv6-only networks): the public `wss://` path satisfies this; do not assume LAN-only.

### 15.3 App Store Connect / Play Console artifacts

- App icons (1024px iOS, adaptive Android), splash screens (Capacitor generates defaults; style them).
- Store screenshots (phone playing a game + TV view). Listing copy emphasizing "party game on your TV, your phone is the controller — plays over your Wi-Fi, no accounts."

---

## 16. Phased Implementation Plan (start → finish)

Each phase is independently shippable and reviewable. *(Status: Phases 0–4 and most of Phase 6 are implemented; Phases 5 and 7 — on-device QA, signing/store setup, and submission — remain open. See [`mobile/README.md`](mobile/README.md).)*

### Phase 0 — Prerequisite repo fixes (web-safe, ship to web first)
- P0 §8.1 MediaRecorder codec fallback + container-agnostic recording (SoundReplication, AudioOverlay, FireMatchBlowShake).
- P0 §8.2 Server accepts mp4 / fallback chunking for scoring.
- P1 §8.4 Haptics helper + HotPotato wiring (web: no-op safe; iOS: plugin later).
- P1 §8.3 `colyseusClient.ts` async/lazy resolver with `localStorage` fallback (no Capacitor yet — must not break web).
- Unit tests for §8.1/§8.2/§8.3. CI green. *Exit criteria: web e2e passes; desktop Safari mic round works.*

### Phase 1 — Capacitor scaffold
- Add `mobile/` workspace; `npm i @capacitor/core @capacitor/cli`; `npx cap init` (appId e.g. `com.gamma.party`); `npx cap add ios` + `npx cap add android`; set `webDir` to `../client/app/dist`; add workspace to root `package.json`.
- Install plugins: `@capacitor/haptics`, `@capacitor/preferences`, `@capacitor-community/keep-awake`; `@capacitor/screen-orientation` (optional).
- Commit `mobile/ios/` + `mobile/android/`; verify `npm run build -w client/app && cd mobile && npx cap sync` produces a runnable skeleton.
- Dev loop: `npx cap run ios --live-reload --host 0.0.0.0` (physical iPhone over Wi-Fi) and `npx cap run android` — confirm the SPA boots in the shell.

### Phase 2 — Server + origin changes
- §7.1 fix dead `onAuth` origin check (read `request` third arg).
- §7.2 allowlist WebView origins in `ALLOWED_ORIGINS` default/dev + Helm default.
- §7.3 gate `/matchmake` via `getCorsHeaders` override.
- §7.4 ping tuning + foreground-reconnect hook.
- Server tests for origin policy. *Exit: web + Capacitor dev builds both join the same server.*

### Phase 3 — Server URL settings
- §6 default to `wss://gammagames.xyz` (baked via `VITE_SERVER_URL`); advanced settings screen + async resolver in `colyseusClient.ts`; `setServerUrl`/`getServerUrl` + Preferences persistence (native) / localStorage (web).
- Connection-error overlay distinguishes "can't reach gammagames.xyz."
- Test-connection button (dev builds).

### Phase 4 — Native capability wiring
- §8.5 wake lock → keep-awake plugin (with web fallback).
- §8.6 `NSMotionUsageDescription` + verify motion games on device.
- §10 Info.plist keys (mic, motion), §10.2 privacy manifest (CA92.1). No local-network key (wss-only).
- §11 Android manifest (RECORD_AUDIO, MODIFY_AUDIO_SETTINGS). No cleartext config (wss-only, §11.2).
- §12 safe-area insets + haptics polish.
- On-device QA matrix (§13.2).

### Phase 5 — QA + hardening
- Full LAN party test (multi-device).
- Background/foreground reconnect test (iOS + Android).
- Bundle-size pass (§8.8) if binary too large.

### Phase 6 — CI/CD + distribution
- §14.1 `mobile-release.yml` in `gamma`: build **unsigned** AAB + checksum, publish to a GitHub Release, gated on `workflow_dispatch` (inputs: ref + version).
- §14.3 create the **private `gamma-deploy` repo**: `deploy-android.yml` (download → verify checksum → `jarsigner` sign → upload to Play) + `deploy-ios.yml` (download `.ipa` → verify checksum → upload to TestFlight via ASC REST API); Android keystore + Play service-account + iOS `.p8` stored there.
- §14.2 local `make ios-build` runbook (build + sign `.ipa` on the Mac, push to the deploy repo); §14.4 versioning script (`git rev-list --count HEAD` build number).
- §14.7 app↔server version handshake (server reports version; app checks minimum).
- First TestFlight upload (deploy repo) + Play internal upload (deploy repo).

### Phase 7 — Store submission
- §15 privacy policy URL, data-safety/App-Privacy forms, review notes (production server URL), screenshots, icons.
- Submit to TestFlight → App Review; Play internal → closed → production.

**Total effort estimate:** Phase 0 ~1–2 days (bug fixes + tests); Phases 1–4 ~3–5 days; Phase 5–6 ~2–3 days (CI + signing friction is the unpredictable part); Phase 7 ~1–2 days + store review wait. Realistically **1–2 weeks of focused work** to first TestFlight build, plus store review latency.

---

## 17. Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| iOS MediaRecorder mp4 → server scoring mismatch | Certain (bug) | High | §8.2 fallback chunking + sample-table parser; test on device before Phase 3 |
| App Review 2.1 "can't join your LAN" | Low (resolved) | Medium | Reviewers use the real production server `wss://gammagames.xyz` + video + clear review notes (§15.2) |
| Central server outage = app unusable for store users | Low | High | Hosted server is the only path for store users; monitor + redeploy; the settings screen lets a dev point at a local server as a fallback (§6.2) |
| App/server version mismatch (silent protocol break) | Low | Medium | §14.7 version handshake — server reports version, app checks minimum |
| Backgrounded iOS drops WS (~6–9s) | High | Medium | ping tuning + foreground reconnect (§7.4); 30s grace covers it |
| `onAuth` third-arg change regresses web joins | Low | High | Server unit tests; keep no-Origin ⇒ allow; verify Playwright e2e |
| WKWebView storage eviction loses reconnect token | Medium | Low | Preferences for `gamma-session` (§8.7) |
| Record + playback simultaneous on iOS | Medium | Medium | Test; `navigator.audioSession.type='play-and-record'` or native mic plugin if needed (§9) |
| Bundle >100 MB Play warning | Low | Medium | §8.8 audio pruning |
| API 37 LNP mandatory in future | Later | Medium | Track; add `ACCESS_LOCAL_NETWORK` when forced (§11.3) |
| Android keystore lost (Play cannot update app ever) | Low | **Critical** | Offline backup in password manager + private deploy repo (§14.3) |
| Public repo leaks signing secrets | Very low | Critical | Public repo holds **no signing secrets** (unsigned AAB); all secrets in private deploy repo / Mac (§14.5). Residual: fork PRs must not reach any secret — `workflow_dispatch`/tag triggers only |
| Signed `.ipa` accidentally published to public release | Low | Medium | iOS artifact goes Mac → **private** deploy repo (or straight to TestFlight); never the public release (§14.2) |
| Local iOS build drifts from CI (deps/Xcode mismatch) | Medium | Medium | `make ios-build` does `npm ci` + documents Xcode version; build number from `git rev-list --count` keeps both stores consistent (§14.2/14.4) |
| No Xcode installed on dev Mac (prereq gap) | Certain | Blocking | Install full Xcode (App Store) before Phase 6; documented in §14.2 |
| Human version desync between Android/iOS | Medium | Low | Single `bump-mobile-version.mjs` + shared `--build` from git count (§14.4) |

---

## 18. Open Questions for Review

1. **App identity:** **Decided (placeholder):** appId/bundle-id `com.gamma.party` — **review before first store submission** (it is permanent once submitted). Store name TBD.
2. **Android cleartext policy** (§11.2): **Decided (2026-08-09):** wss-only release, no cleartext flag — the app always connects to the hosted server over `wss://`; local testing uses dev builds.
3. **Demo server for App Review:** **Resolved by the central-server model** — reviewers use the real production server `wss://gammagames.xyz` (§15.2).
4. **Scope of the app:** **Decided:** both roles — player on phones, view-screen on tablets/TVs (the SPA already does both; different device types should be able to play).
5. **mDNS auto-discovery** — **dropped for v1** (central-server model; no LAN discovery needed). Revisit only if a self-hosted fallback is ever added.
6. **Haptics depth** (§8.4): HotPotato only, or a broader haptic pass across games in v1?
7. **TTS in the app:** TTS text is typed on the TV (view screen), not the phone — confirm no phone-side TTS is needed, so the proxy is only for audio playback. (Audit says TTS input is on the TV role.)
8. **Version/CI ownership:** **Decided (2026-08-09):** no Apple runners — iOS builds locally via `make ios-build` (raw `xcodebuild`, no Fastlane needed) and the `.ipa` is released from the private deploy repo; Android builds in GitHub Actions; build number = `git rev-list --count HEAD` for both platforms (§14).
9. **Android build/deploy split:** **Decided:** `gamma` (public) builds an **unsigned** AAB + checksum into a GitHub Release; a separate **private `gamma-deploy` repo** verifies, signs, and uploads to Play — zero signing secrets in the public repo (§14.1/14.3).
10. **iOS deploy-repo split:** **Decided (2026-08-09):** iOS release is **also managed from the private `gamma-deploy` repo**, for consistency with Android. The Mac still builds + signs the `.ipa` (macOS is unavoidable), but the TestFlight upload happens in the deploy repo via the ASC REST API. `gamma` = code + tests only; `gamma-deploy` = every store release (§14.2/14.3).

---

## Appendix A — Key research sources

- Capacitor 8 announcement + workflow docs (capacitorjs.com/docs/basics/workflow, cap sync, cap run, live-reload)
- WebKit: MediaRecorder API (webkit.org/blog/11353), Wake Lock SPI (WebKit commit bf7f0d4d), AudioSession silent-switch behavior (bug #251532)
- Apple: Local Network FAQ (support.apple.com/102229), WWDC20 10110, ATS & local IP addresses (forums thread 66417), third-party SDK privacy manifests
- Google: Network security config, target API 36 requirements, Android 16 LNP (developer.android.com/privacy-and-security/local-network-permission)
- Colyseus: WebSocket transport (verifyClient, pingInterval/pingMaxRetries), custom CORS headers recipe, colyseus.js 0.15 client internals
- Fastlane: GitHub Actions best practices, match, upload_to_play_store / supply, pilot
- Capgo: automatic Capacitor iOS/Android build with GitHub Actions tutorials (current as of 2026-06)
- Repo ground truth verified directly: `node_modules/@colyseus/ws-transport/build/*`, `node_modules/@colyseus/core/build/Room.js`, `node_modules/ws/lib/websocket-server.js` (ws 7.5.10), `client/shared/colyseusClient.ts`, `server/src/config.ts`, `server/src/rooms/GammaRoom.ts`, `client/app/src/games/player/{SoundReplication,AudioOverlay,HotPotato}.svelte`, `client/app/vite.config.ts`.

## Appendix B — Installed versions relevant to this plan (verified)

| Package | Version | Note |
|---|---|---|
| `ws` | 7.5.10 | Does not populate `ws.upgradeReq`; connection callback gets `(ws, req)` |
| `@colyseus/ws-transport` | 0.15.3 | Passes `req` to `_onJoin(client, req)`; never sets `client.upgradeReq` |
| `@colyseus/core` | 0.15.57 | `_onJoin` forwards `req` to `onAuth(client, options, req)` |
| `@colyseus/ws-transport` ping | 3000 ms / 2 retries | ~6–9 s drop window for backgrounded clients |
| `client/app/dist` | 93 MB | 91 MB is bundled `audio/` |
