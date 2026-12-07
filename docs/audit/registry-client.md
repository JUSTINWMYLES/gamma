# Audit Registry — Client Shell (2026-12-06)

Part of the [2026-12-06 audit registry](./README.md). Severity: 🔴 critical · 🟠 high · 🟡 medium · 🔵 low.
Status: ☐ open · ✅ fixed · ⏭ deferred (reason given).

Scope: `client/app/src` outside the per-game components (App shell, screens, shared components, lib, stores), `client/shared`, Vite/Tailwind/TS config, nginx image.

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| CLI-01 | 🟠 | Host session never saved & saved drawings never applied: the join promise resolves before the first state patch, so `r.state.roomCode`/`phase` are `undefined` → host refresh lands on role select, host drop can't auto-rejoin, every player joins iconless. | `App.svelte:146-149,269,299-304` | ✅ |
| CLI-02 | 🟠 | Server Settings overlay can never be closed: App passes `on:onClose` (event) but the screen declares an `onClose` prop and never dispatches → full-screen dead end (reachable from the error overlay's "Change Server"). | `App.svelte:810`; `ServerSettingsScreen.svelte:28` | ✅ |
| CLI-03 | 🟠 | Auto-reconnect is a single immediate same-name rejoin; fails with 4002 while the server still sees the half-open socket (~48 s) → user bounced to role select. `reconnectionToken` never used. | `App.svelte:355-391`; `colyseusClient.ts:357-370` | ✅ |
| CLI-04 | 🟡 | In-flight joins can't be cancelled: Back/Leave during connect/reconnect leaves a live room + saved session on the role-select screen; JoinScreen Back + failure → unhandled rejection. | `App.svelte:228-234,540,694` | ✅ |
| CLI-05 | 🟡 | Join timeout (8 s race) leaves the underlying `joinById` running → late success = ghost player holding the name. | `colyseusClient.ts:288-303` | ✅ |
| CLI-06 | 🟡 | Icon colors rendered into `style=` unvalidated (`#000;scale:60`) — CSS injection on TV lobby/scoreboard (client half of SRV-20). | `PlayerIcon.svelte:30,64`; `client/shared/playerIconDesign.ts:161-205` | ✅ |
| CLI-07 | 🟡 | nginx: no gzip, no cache policy (assets not immutable, index.html cacheable), SPA fallback swallows missing `/assets/*.js` (stale index → HTML for a JS chunk), no security headers / CSP. | `client/app/Dockerfile:62-72` | ✅ |
| CLI-08 | 🟡 | Phone shows the Don't-Get-Caught joystick HUD while a game chunk loads and keeps it if the import fails (no loading/error state, no prefetch). | `screens/player/GameScreen.svelte:28-51,254` | ✅ |
| CLI-09 | 🟡 | 741 KB main chunk: viewer `GameScreen` statically imports all 18 TV components; `games/viewer/registry.ts` dead + type error. | `screens/viewer/GameScreen.svelte:16-33` | ✅ |
| CLI-10 | 🟠 | Contrast failures: light-mode primary buttons dark-on-violet (2.8:1), Leave on red 3.7:1, `text-red-400` 2.65:1, faint/dim tokens < 3:1 in both modes; `.light .text-white → #111827` override turns every white-on-color label dark. | `global.css`; shell screens | ✅ |
| CLI-11 | 🟡 | Dialogs: backdrop `role=button` keydown handler swallows Enter/Space from inner buttons (Leave / End Game / Select This Game close instead of activating); no Escape, `role=dialog`, `aria-modal`, focus management. Card grid Enter on info button selects the game. | `App.svelte:562-567`; `GameDetailView.svelte:37-39`; `GameCardGrid.svelte:124-153` | ✅ (app dialogs; GameDetail/card grid in UI pass) |
| CLI-12 | 🟡 | CI never type-checks the client — `svelte-check` reports 101 errors (incl. CLI-02, unknown props on viewer screens, THREE possibly null); no `client/app/svelte.config.js`. | `.github/workflows/ci.yml` | ✅ (svelte.config.js, check script, CI gate via INF-34; remaining errors fixed with the game work) |
| CLI-13 | 🟡 | Mic stream acquired at consent and never released (contradicts consent copy); stored "granted" re-sent after reload without a live stream. | `LobbyScreen.svelte:111-121,333-349`; `permissions.ts:55` | ✅ |
| CLI-14 | 🟡 | Lint red: 3 errors (`GridTapColors.svelte:48` base `no-unused-vars`; ServerSettings backdrop a11y ×2) → CI lint step fails. | `.eslintrc.json` | ✅ |
| CLI-15 | 🔵 | Reduced motion: instruction slideshow auto-advance (4 s) has no pause. | `InstructionSlideshow.svelte:82-97` | ✅ |
| CLI-16 | 🔵 | Tap targets < 44 px: Kick (~20 px, no confirm, no label), card info (22 px), slide dots (10 px), config number inputs; color swatches unnamed. | `LobbyScreen.svelte:573,704`; `IconDesignEditor.svelte:286` | ✅ |
| CLI-17 | 🔵 | Countdowns use device clock vs server `phaseStartedAt` with no offset; player countdown doesn't tick immediately. | `CountdownScreen.svelte` (both) | ✅ |
| CLI-18 | 🔵 | Safe area: "Change role" link under the notch; `.safe-area-bottom` unused; `min-h-screen` + padding overflows (use `dvh`). | `App.svelte:757`; `InstructionSlideshow.svelte:189` | ✅ |
| CLI-19 | 🔵 | Zoom disabled everywhere incl. TV/landing (`user-scalable=no` + gesture blocking) — WCAG 1.4.4. | `index.html:5`; `deviceLockdown.ts` | ✅ |
| CLI-20 | 🔵 | Missing CSS: Tailwind content globs skip `*.instructions.json` (`text-gray-200` never generated); `border-3` isn't a Tailwind class (TV instructions spinner invisible). | `tailwind.config.cjs`; `InstructionSlideshow.svelte:240` | ✅ |
| CLI-21 | 🔵 | Stale music resumes on viewer error screen (C13 clear-src path unreachable). | `App.svelte:476-482`; `musicManager.ts` | ✅ |
| CLI-22 | 🔵 | `MedicalStoryBodyModel` no destroyed-guard after `await import("three")` (WebGL context leak / null `appendChild`); geometry not disposed. | `MedicalStoryBodyModel.svelte:207-320` | ✅ |
| CLI-23 | 🔵 | Viewer reconnect bookkeeping: `viewerJoinRoom` swallows errors so a failed rejoin counts as success; transport errors read "Server error undefined: unknown". | `App.svelte:235-238,384`; `roomConnector.ts:202-205` | ✅ |
| CLI-24 | 🔵 | Silent rejoin failures (Join screen with no message); failed room creation bounces to role select; kick doesn't clear session immediately. | `App.svelte:305-326,419-424` | ✅ |
| CLI-25 | 🔵 | Lobby config bounds (rounds 1–5, time 10–120) disagree with server clamps (1–10, 10–300); one-way `value=` binding shows stale values. | `LobbyScreen.svelte:704-728`; `GammaRoom.ts:809-818` | ✅ |
| CLI-26 | 🔵 | Motion-denied help text set then immediately hidden (overlay closes in the same handler). | `LobbyScreen.svelte:106-128` | ✅ |
| CLI-27 | 🔵 | Every server patch reassigns `state` → reactive blocks (incl. `loadGameComponent` dynamic import, 18 card unavailability checks, `music.sync`) re-run at tick rate. | `App.svelte`; `player/GameScreen.svelte:31` | ✅ |
| CLI-28 | 🔵 | Unguarded `localStorage.setItem` (player GameScreen ×3, inline theme script). | `player/GameScreen.svelte:157,163,217`; `index.html` | ✅ |
| CLI-29 | 🔵 | Dead code: `hostRoom`, `games/viewer/registry.ts`, `NewsBroadcast*` shared types, `describeRecorderMimeType`, `loadSavedPlayerName/Drawing`; `DETAIL_THEMES` duplicates `CARD_THEMES`. | various | ✅ |
| CLI-30 | 🔵 | Music shipped at 256–320 kbps MP3 (91 MB in dist/image). | `audio/` | ⏭ the lossy re-encode needs ffmpeg (not available here) and a listening check, so it is not run automatically; `scripts/compress-music.sh` (dry run by default, `--apply` to re-encode to 128 kbps with originals kept) is ready for the release owner |
| CLI-31 | 🔵 | Server URL priority docs disagree with code; a stored "localhost" override silently ignored after reload. | `client/shared/AGENTS.md`; `colyseusClient.ts:146-229` | ✅ |
| CLI-32 | 🔵 | Players can enumerate every live room code via `getAvailableRooms` (client half of SRV-06); O(rooms) per join. | `colyseusClient.ts:329-368` | ✅ |
