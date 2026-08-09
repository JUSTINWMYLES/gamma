# Gamma Mobile App — Implementation Plan (Android + iOS)

**Status:** Draft for review — *not yet approved, nothing implemented.*
**Date:** 2026-08-09
**Scope:** Turn the Gamma web client (Svelte 4 + Vite 5 SPA, Colyseus server) into native iOS + Android applications, end to end: architecture, repo changes, native configuration, CI/CD, store submission.
**Prepared by:** Claude Code (research + repo audit; no code changed).

> ⚠️ This document is a **plan only**. Phase 0 lists prerequisite changes to the existing repo (several are genuine bugs). No step in this document has been implemented yet.

---

## 1. Executive Summary

Gamma is a networked party-game platform: phones are controllers, a shared display (TV / laptop / projector) is the view screen, and a Node/Colyseus server brokers rooms over WebSocket. It currently ships as a web app only. This plan turns the phone role into a **native iOS + Android app** by wrapping the existing Svelte SPA in **Capacitor 8** (the current stable major), with a small set of prerequisite fixes and native-bridge plugins.

**The recommendation in one sentence:** add a `mobile/` Capacitor workspace that builds the existing `client/app` bundle into native iOS (`ios/`) and Android (`android/`) projects, persist a **server URL** in a settings screen (the phone must reach the Colyseus server, and a WebView cannot auto-derive it), allowlist the WebView origins on the server, wire four native plugins (haptics, keep-awake, preferences), and fix **one game-breaking iOS bug** (MediaRecorder emits `audio/mp4` on iOS, but the server only parses WebM — Sound Replication and Audio Overlay cannot work on iPhones today).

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

- **Goal:** installable Android + iPhone apps that let a phone join a Gamma room as a player (and, for tablets/TVs, as a view screen) against both a LAN-hosted Colyseus server and a public one.
- **Constraints:**
  - Reuse the existing Svelte SPA and all game code; do not fork the client.
  - The Colyseus server continues to support the existing web client (no regression).
  - The app must work over plain-LAN `ws://` (the primary party-use case) and `wss://` for a public host.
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
| `config.js` runtime config | HTTP, injected by Docker entrypoint | **Not present in native app** |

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
6. **Cleartext WS on Android.** Android 9+ (API 28+) blocks `ws://` by default. Capacitor debug mode adds cleartext; a release build needs a network-security-config domain entry or `wss://`.
7. **Local Network permission (iOS 14+).** Any connection to a LAN IP triggers the Local Network consent prompt; without `NSLocalNetworkUsageDescription` the app is *blocked from the network*, not just prompted.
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

## 6. Server URL Configuration (the key UX problem)

### 6.1 Why it must change

Today `colyseusClient.ts` auto-derives the server from `window.location` — brilliant for the web (phone opens `http://192.168.1.5:5173`, server resolves to `ws://192.168.1.5:2567`) and **wrong for a native app** (page origin is `capacitor://localhost`, so it derives `ws://localhost:2567` — the phone connects to itself). Also, resolution is **synchronous at module load**, which is incompatible with async native storage (`@capacitor/preferences`).

### 6.2 Settings UX

Add a **Server settings screen** reachable from the app landing/home screen (visible to both player and view roles):

- **Primary input:** server address. Accepts three forms:
  - `192.168.1.5:2567` (LAN, most common party use)
  - `ws://192.168.1.5:2567` / `wss://games.example.com/ws` (explicit protocol)
  - a bare hostname `roomserver.local:2567`
- **Normalization rule:** bare host:port → `ws://host:port` for LAN; if the user types `https://` → `wss://`; if no port → assume `2567` for LAN, `/ws` for a public hostname. Store the **normalized** URL, not the raw text.
- **Test connection button** — attempts a short WebSocket handshake (a real `colyseus.js` `getAvailableRooms` or a raw `ws` ping) and shows green/red with the server's response, without joining a room.
- **Saved presets:** remember the last N successful addresses (drop-down). "Public server" preset configurable at build time via `VITE_SERVER_URL` (unchanged mechanism) — useful for the App Review demo server (§15.2).
- **First-run flow:** on first launch with no saved address, show a "Where is your game server?" prompt with a short explainer and the address field (gate the iOS Local Network prompt behind this user action — required by App Review practice).
- **View role:** same screen (a tablet view screen also needs the server address).

### 6.3 Persistence & resolution order (client change)

Replace the synchronous top-level `resolveServerUrl()` with an **async, two-phase** resolver:

```
Phase A (native, async):  await Preferences.get("gamma-server-url")
   └─ if set and reachable → use it
Phase B (web fallbacks, unchanged semantics):
   └─ window.__GAMMA_CONFIG__.serverUrl
   └─ __SERVER_URL__ build define
   └─ import.meta.env.VITE_SERVER_URL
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
- **For self-hosted/LAN (the primary case):** set `ALLOWED_ORIGINS` in the server env to include the WebView origins. E.g. `ALLOWED_ORIGINS=capacitor://localhost,https://localhost,http://localhost,http://localhost:5173`.
- **For the managed k8s deployment:** the operator injects `ALLOWED_ORIGINS`; update the default/Helm value to include the two WebView origins. Document in `docs/security.md` (currently says WebView origins are rejected — this section supersedes it).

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
| **LAN `ws://` WebSocket** | ✅ | ⚠️ needs Local Network consent + ATS nuance; `ws://` to raw IP OK (ATS exempts IP literals) | ⚠️ cleartext blocked 9+; needs network-security-config | permission strings (§10.1) + network config (§11.2) |
| **AudioContext** | ✅ | ⚠️ muted when Silent switch on (iOS 16.3+ regression); HTML `<audio>` ignores the switch | ✅ | prefer HTMLAudio for SFX in WebView, or set `navigator.audioSession.type='playback'` (iOS 17+) |
| **CORS origin** | your host | `capacitor://localhost` | `https://localhost` | allowlist server (§7.2) |
| **fetch to `http://` LAN (mixed content)** | blocked in secure context | blocked | allowed w/ cleartext | use `ws://` not `http://` fetch; TTS/overlay proxies go through the same host |
| **Persistence** | localStorage | localStorage works but OS may evict | localStorage | Preferences for reconnect token + server URL (§8.7) |

### Silent game-breakers checklist (from research)

1. Vibration on iOS → zero feedback without Haptics plugin. **Fix: §8.4.**
2. Mic recording → works on iOS 14.3+ but **mp4-only**; server must accept it. **Fix: §8.1/8.2.**
3. LAN `ws://192.168.x.x` → needs Local Network consent (iOS) + cleartext config (Android). **Fix: §7.2/§10.1/§11.2.**
4. Screen wake → unreliable in WKWebView; use native plugin. **Fix: §8.5.**
5. Motion → needs `NSMotionUsageDescription` + user gesture. **Fix: §8.6.**
6. Silent switch → Web Audio muted on silent; choose HTMLAudio or `audioSession.type`. **Fix: §9.**

---

## 10. iOS Native Configuration

All in `mobile/ios/App/App/Info.plist` (plus Capacitor's generated files). The `ios/` folder is committed and hand-edited.

### 10.1 Required Info.plist keys (usage descriptions)

```xml
<key>NSMicrophoneUsageDescription</key>
<string>Gamma records a short audio clip (only during Sound Replication / Audio
  Overlay rounds) and sends it to the other players on your local network so
  they can imitate it. Recordings are not stored.</string>
<key>NSMotionUsageDescription</key>
<string>Gamma uses motion sensors for tilt and shake controls in some games.</string>
<key>NSLocalNetworkUsageDescription</key>
<string>Gamma connects to a game server on your network so your phone can join a
  party room shown on the TV. Choose the server address in Settings.</string>
```

- `NSLocalNetworkUsageDescription` is **mandatory** for LAN joins; the prompt must be triggered by a user action (our Settings screen / "Join" button). Do **not** silently scan the network.
- Do **not** add `NSBonjourServices` unless we later do mDNS auto-discovery (out of scope; keep prompt minimal).
- **App Transport Security:** no ATS exception needed for raw IP literals (`ws://192.168.x.x` is exempt on iOS 10+). For local *hostnames* (`roomserver.local`) add `NSAllowsLocalNetworking` (do **not** use `NSAllowsArbitraryLoads`). For a public host, require `wss://` (ATS blocks cleartext to public hosts).
- **Android cleartext has no iOS equivalent beyond ATS** — iOS simply does not block `ws://` to LAN IPs.

### 10.2 Privacy manifest (required iOS 17+, App Review 2024+)

- Capacitor ships a `PrivacyInfo.xcprivacy`. Because we use `@capacitor/preferences` (backed by `UserDefaults`), add the approved reason **`CA92.1`** for the UserDefaults API under `NSPrivacyAccessedAPICategoryUserDefaults`. Verify no other required-reason APIs are used (we do not use file timestamps, disk space, or system boot time).
- Keep a copy under `mobile/ios/App/App/PrivacyInfo.xcprivacy` and declare in the project.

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

### 11.2 Cleartext traffic / network security config

Android 9+ blocks `ws://` in release builds. **Do not** use global `android:usesCleartextTraffic="true"` (deprecated for API 38+, sloppy). Use a **network security config** allowlisting only the game-server hosts:

`mobile/android/app/src/main/res/xml/network_security_config.xml`:
```xml
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <!-- LAN party servers the user configures; add your known hosts/IPs -->
    <domain includeSubdomains="false">192.168.1.5</domain>
  </domain-config>
</network-security-config>
```

**Problem:** LAN IPs are dynamic/unknown in advance. Two practical approaches:
1. Ship with a small set of documented LAN ranges allowed (e.g., `192.168.0.0/16`, `10.0.0.0/8`, `172.16.0.0/12` — Android network security config supports CIDR ranges via `<domain>`? **No** — it matches hostnames, not ranges). The reliable options are:
   - **`server.cleartext: true` in `capacitor.config.ts`** — Capacitor sets `android:usesCleartextTraffic="true"` and the `networkSecurityConfig` to permit localhost + cleartext for dev. For a party app whose whole point is arbitrary LAN servers, this is the pragmatic choice; it is exactly what debug builds already do.
   - Prefer `wss://` for any public/server-managed deployment.
2. **Recommendation:** ship release with `server.cleartext: true` **and** document that production deployments should offer `wss://`. Rationale: LAN party play is the core use case and the server host is user-chosen; a global cleartext flag on a game app with no login/private data is acceptable and consistent with the app's purpose. Note in store review notes that all data is LAN-local party-game traffic. (If policy friction appears, narrow via network security config with the operator-injected server host.)

### 11.3 Target API level

- Google Play requires **target API 36 (Android 16)** for new apps/updates effective **Aug 31, 2026**. Set `targetSdk = 36`, `compileSdk = 36` in `mobile/android/app/build.gradle` (Capacitor 8 defaults align; verify).
- **Android 16 Local Network Protections (LNP): opt-in only** at API 36 — no new permission required to connect to LAN IPs today. Do **not** declare `ACCESS_LOCAL_NETWORK` (it's an API 37+ permission). Budget a follow-up: when we must target **API 37**, LNP becomes mandatory and we'll need the `ACCESS_LOCAL_NETWORK` runtime permission (NEARBY_DEVICES group) or an NsdManager system picker. Track this as a known future requirement, not a 2026 blocker.

### 11.4 Signing (Android)

- Generate `release.keystore` once (`keytool -genkey -v -keystore release.keystore -alias gamma -keyalg RSA -keysize 2048 -validity 10000`); base64 it into a CI secret; configure `signingConfigs.release` reading env (`KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`). Never commit the keystore.
- `versionCode` from CI run number (see §14.4).

---

## 12. UI/UX Shell Changes (app-facing)

Minimal, deliberate — the SPA already does the heavy lifting.

1. **Server settings screen** (§6.2) — accessible from the landing/home of both roles. Shows current address, edit field, test-connection, saved presets, and the privacy-relevant copy for mic/local-network.
2. **First-run onboarding** — "Join a room on your TV" + server address field + permission consent (mic + motion) already exists in LobbyScreen; keep the native permission requests in the same flow.
3. **Connection error overlay** — improve the existing error screen to distinguish *"can't reach server at X"* (offered "change server address") from room-level errors. This is the app's most important failure state.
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
| iPhone 12+ | iOS 18.x | mic recording (mp4) end-to-end; motion; vibration (Haptics); screen wake; LAN join; background→reconnect; Silent switch audio behavior |
| iPhone (older) | iOS 15/16 | same, plus `navigator.audioSession` absence paths |
| Android Pixel/OnePlus | Android 14–16 | cleartext `ws://` join; RECORD_AUDIO runtime grant; vibration; wake |
| Tablet (view role) | iOS/Android | join_code view; landscape; server settings |

### 13.3 LAN test harness

- A dev script that starts the Colyseus server on `0.0.0.0:2567` and prints the machine's LAN IP; the app's Test-connection button validates reachability.
- Automatable end-to-end: Playwright already drives the web client; for the native app, add a **smoke test on CI** that boots the built Android app in an emulator (Capacitor supports `npx cap run android`) against a CI-hosted server and asserts a join. iOS simulator smoke is a follow-up (macOS runner).
- Manual party test: 2+ phones + 1 TV/laptop, over Wi-Fi, for the full game catalog (at least the mic/motion/vibrate games).

---

## 14. CI/CD & Distribution

### 14.1 Build pipeline (GitHub Actions)

```
on: push to main / tag → workflow:
  build web        → cd client/app && npm ci && npm run build   (webDir ready)
  cap sync         → cd mobile && npx cap sync android && npx cap sync ios
  android          → ubuntu-latest: JDK 21 + Android SDK 36 → ./gradlew bundleRelease → .aab
  ios              → macos-latest: Xcode 26 → xcodebuild archive + export (or fastlane gym)
  upload           → r0adkll/upload-google-play (internal track) + fastlane pilot (TestFlight)
```

- **Runner split:** Android on `ubuntu-latest` (cheap); iOS on `macos-latest` (required for Xcode). If one job must do both, use macOS for both.
- **Env setup:** either hand-roll (actions/setup-node, setup-java, ruby/setup-ruby) or use `coturiv/setup-ionic@v2` which provisions Capacitor + Android SDK + CocoaPods/SPM with caching. Hand-rolled is most transparent; recommend hand-rolled to match the repo's existing explicit CI style.
- **Fastlane** (`maierj/fastlane-action` or ruby/setup-ruby + gem) for both platforms; it is the de-facto Capacitor standard and makes signing/upload one command.
- `npx cap sync` = copy + update. Run **after** the web build (webDir must exist). Commit `ios/`/`android/`; the workflow only needs `npm ci → build → cap sync → native build`.

### 14.2 iOS signing + TestFlight

- **App Store Connect API key** (Users & Access → Integration): `key_id`, `issuer_id`, `.p8` (content only downloadable once; base64 into secret). App Manager role is enough for uploads.
- **Signing material** — two options:
  - *Fastlane match* (recommended for a team): certs + provisioning profiles in an encrypted private git repo; CI unlocks with `MATCH_PASSWORD`, uses `readonly: true` + temp keychain (`setup_ci`).
  - *Raw secrets* (simpler, single-dev): distribution `.p12` + provisioning profile as base64 secrets, imported into a temp keychain. No match needed.
- **Lane** (`mobile/fastlane/Fastfile`):
  ```ruby
  lane :testflight do
    setup_ci
    app_store_connect_api_key(key_id: ENV["ASC_KEY_ID"], issuer_id: ENV["ASC_ISSUER_ID"], key_content: ENV["ASC_KEY"])
    match(type: "appstore", readonly: true)
    build_app(scheme: "App", export_method: "app-store")
    upload_to_testflight(skip_waiting_for_build_processing: true)
  end
  ```
- **No notarization needed** — notary only applies to Developer ID (outside App Store). TestFlight upload uses the ASC API key (via `pilot`/`altool`).
- `ExportOptions.plist` uses `app-store-connect` (current value), not the deprecated `app-store`.

### 14.3 Android signing + Play internal

- Keystore base64 secret (§11.4); `signingConfigs.release` reads env.
- **Lane:**
  ```ruby
  lane :play_internal do
    gradle(task: "bundleRelease")
    upload_to_play_store(track: "internal",
      json_key_data: ENV["GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"])
  end
  ```
- **Google Play service account** with Play Developer API enabled; first-time Play setup (listing, first AAB, Data safety form) is **manual** in Play Console before API uploads work.
- Upload `mapping.txt` alongside the AAB for crash deobfuscation; use `validate_only: true` for the first upload.

### 14.4 Versioning

Capacitor does **not** propagate versions to native projects. Add `mobile/scripts/bump-mobile-version.mjs` that, from `--version`/`--build` args, sets:
- Android: `versionName` + `versionCode` in `android/app/build.gradle`
- iOS: `CFBundleShortVersionString` + `CFBundleVersion` in `ios/App/App/Info.plist` (or `MARKETING_VERSION`/`CURRENT_PROJECT_VERSION` in project.pbxproj)
- Use `GITHUB_RUN_NUMBER` as the monotonic build number for **both** platforms (both must strictly increase; keeping them identical gives one source of truth).
- (`capacitor-set-version` npm package also does this — pick one; the repo's own script is more controllable.)

### 14.5 Secrets checklist (GitHub Actions / env)

- iOS: `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_API_KEY_P8_BASE64`, `MATCH_PASSWORD` + `MATCH_GIT_URL`/`MATCH_GIT_TOKEN` (or `IOS_CERTIFICATE_P12_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROVISIONING_PROFILE_BASE64`, `APPLE_TEAM_ID`, `IOS_KEYCHAIN_PASSWORD`).
- Android: `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`.
- Server (unchanged): `ALLOWED_ORIGINS` extended with WebView origins (§7.2).

---

## 15. Store Compliance

### 15.1 Privacy policy + data safety (required on both stores)

- Publish a privacy policy URL. **Content:** mic access and that recordings are broadcast on the LAN for a round and **not stored**; TTS text is sent to the game server; WebSocket connections to LAN/public game servers; **no accounts and no persistent server-side user data** (room state is ephemeral). Provide contact info.
- **App Privacy / Data safety forms:**
  - Declare **"Audio Data" / "Voice or sound recordings"** — collected, used for App Functionality (because a recording is transmitted off the phone to the TV/server; safe reading).
  - Declare **User Content** for the typed TTS text.
  - Declare **Data Not Collected** for everything else (no analytics, no crash reporters, no advertising).
- **Account deletion:** not required — the app creates **no accounts** (room codes are not accounts; the phone-host is just a client). State this in review notes + policy. Avoid silently creating guest accounts.
- **Apple 4.2 (minimum functionality):** the app is *not* a repackaged website because it uses real device sensors (mic, motion, haptics) and real-time gameplay. Call these out explicitly in review notes.

### 15.2 App Review practical mitigations (Apple)

- Reviewers **cannot join your LAN** and their test network blocks non-443 traffic. Mitigations:
  1. Provide a **publicly reachable demo server** (wss://) during review and note it in the review notes.
  2. Optionally support **WSS-over-443** for the public path (already the plan for public servers).
  3. Include a short video demo (mic round + motion game + LAN join on a shared display) attached to the review.
- Guideline 2.5.5 (IPv6-only networks): the public `wss://` path satisfies this; do not assume LAN-only.

### 15.3 App Store Connect / Play Console artifacts

- App icons (1024px iOS, adaptive Android), splash screens (Capacitor generates defaults; style them).
- Store screenshots (phone playing a game + TV view). Listing copy emphasizing "party game on your TV, your phone is the controller — plays over your Wi-Fi, no accounts."

---

## 16. Phased Implementation Plan (start → finish)

Each phase is independently shippable and reviewable. **No phase has been implemented.**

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
- §6 settings screen + first-run onboarding; async resolver in `colyseusClient.ts`; `setServerUrl`/`getServerUrl` + Preferences persistence (native) / localStorage (web).
- Connection-error overlay distinguishes "can't reach server."
- Test-connection button.

### Phase 4 — Native capability wiring
- §8.5 wake lock → keep-awake plugin (with web fallback).
- §8.6 `NSMotionUsageDescription` + verify motion games on device.
- §10 Info.plist keys (mic, motion, local network, ATS local networking), §10.2 privacy manifest (CA92.1).
- §11 Android manifest (RECORD_AUDIO, MODIFY_AUDIO_SETTINGS), `server.cleartext` decision, network security config.
- §12 safe-area insets + haptics polish.
- On-device QA matrix (§13.2).

### Phase 5 — QA + hardening
- Full LAN party test (multi-device).
- Background/foreground reconnect test (iOS + Android).
- Bundle-size pass (§8.8) if binary too large.

### Phase 6 — CI/CD + distribution
- §14.1 GitHub Actions workflow (web build → cap sync → android AAB + iOS archive).
- §14.2/14.3 signing secrets + Fastlane lanes; versioning script (§14.4).
- First TestFlight + Play internal build from CI.

### Phase 7 — Store submission
- §15 privacy policy URL, data-safety/App-Privacy forms, review notes, demo server, screenshots, icons.
- Submit to TestFlight → App Review; Play internal → closed → production.

**Total effort estimate:** Phase 0 ~1–2 days (bug fixes + tests); Phases 1–4 ~3–5 days; Phase 5–6 ~2–3 days (CI + signing friction is the unpredictable part); Phase 7 ~1–2 days + store review wait. Realistically **1–2 weeks of focused work** to first TestFlight build, plus store review latency.

---

## 17. Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| iOS MediaRecorder mp4 → server scoring mismatch | Certain (bug) | High | §8.2 fallback chunking + sample-table parser; test on device before Phase 3 |
| App Review 2.1 "can't join your LAN" | High | Medium | Public demo server (wss://) + video + clear review notes (§15.2) |
| Android cleartext policy blocks LAN joins in release | Medium | High | `server.cleartext` for release (party-app rationale) or operator-injected network-security-config domain (§11.2) |
| iOS Local Network consent denied / confusing | Medium | Medium | Settings-screen-gated prompt; clear purpose string; graceful error |
| Backgrounded iOS drops WS (~6–9s) | High | Medium | ping tuning + foreground reconnect (§7.4); 30s grace covers it |
| `onAuth` third-arg change regresses web joins | Low | High | Server unit tests; keep no-Origin ⇒ allow; verify Playwright e2e |
| WKWebView storage eviction loses reconnect token | Medium | Low | Preferences for `gamma-session` (§8.7) |
| Record + playback simultaneous on iOS | Medium | Medium | Test; `navigator.audioSession.type='play-and-record'` or native mic plugin if needed (§9) |
| Bundle >100 MB Play warning | Low | Medium | §8.8 audio pruning |
| API 37 LNP mandatory in future | Later | Medium | Track; add `ACCESS_LOCAL_NETWORK` when forced (§11.3) |

---

## 18. Open Questions for Review

1. **App identity:** confirm appId/bundle-id (`com.gamma.party` placeholder) and the store name.
2. **Android cleartext policy** (§11.2): OK with `server.cleartext: true` in release, or prefer a narrower network-security-config + wss-only posture? (Recommendation: cleartext true for the party use case.)
3. **Demo server for App Review:** is there a publicly reachable `wss://` deployment we can point reviewers at? (Hosted k8s deployment with ingress — likely yes.)
4. **Scope of the app:** player role only, or include view-screen role on tablets? (Recommendation: both — it's free, the SPA already does it.)
5. **mDNS auto-discovery** ("find server on network" button) — nice-to-have later; needs `NSBonjourServices` + `ACCESS_LOCAL_NETWORK` planning. Out of v1?
6. **Haptics depth** (§8.4): HotPotato only, or a broader haptic pass across games in v1?
7. **TTS in the app:** TTS text is typed on the TV (view screen), not the phone — confirm no phone-side TTS is needed, so the proxy is only for audio playback. (Audit says TTS input is on the TV role.)
8. **Version/CI ownership:** confirm Fastlane is acceptable (vs raw xcodebuild/altool) and that match vs raw-cert signing preference.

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
