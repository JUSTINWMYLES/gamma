# CLIENT APP SRC

## OVERVIEW
Single Svelte SPA for both phone controller and TV display. Role + phase state in `App.svelte` drives all screen mounting — no external router.

## ROUTING PATTERN
`App.svelte` uses reactive `if/else` blocks on three variables:
- `role`: `"none"` | `"player"` | `"viewer"` — set from `RoleSelectScreen`
- `playerView`: `"landing"` | `"join"` | `"host"` | `"room"`
- `viewerView`: `"join_code"` | `"room"`
- Within `"room"`: `state.phase` selects which screen mounts (`lobby`, `game_loading` → `StatusPanel`, `instructions`, `countdown`, `in_round`, `round_end`, `scoreboard`, `game_over`)

Session persistence: `App.svelte` saves the session (incl. the Colyseus reconnection token) once the first real state arrives, and on an unexpected drop retries with backoff — reconnection token first, then name + device reclaim key — for 3 min on phones and until the room is gone on TVs (RES-09). Offline devices wait for the network; app resume and the `online` event retry at once and extend the window; "room not found" is final only twice in a row. Running out of time shows "Couldn't get back in" (Try again / Leave) and keeps the session — no auto-return. `wireRoom` runs a heartbeat watchdog (`lib/connectionWatchdog.ts`, RES-04): ~12 s without the server's `"hb"` on a visible page = dead socket → leave without consent + reconnect. Only a cancelled join is left with consent; a timed-out one is left as a drop so the server keeps the slot (RES-07). On the web a `localStorage` last-room hint (no token, 3 h) brings back "Back to CODE" after a closed tab (RES-08). A player back from a drop mid-game has `me.sittingOut` and sees a "You're back!" card in `screens/player/GameScreen.svelte` until the next round. `attachRoom` wraps a player's room with `lib/inputOutbox.ts` (RES-10): every `game_input` gets a `_seq`, and on every (re)join the outbox asks `input_resume`, resends what the room never applied (only within the same phase of the same round) and numbers on after the room's last number, so a reloaded page isn't taken for a duplicate — components keep calling `room.send` as usual. See `docs/resilience-audit.md`. Kicks (4010) and "opened elsewhere" (4008) clear the session. When the server drains, a room can move to another server pod: on `room_moved` (or close 4012) the app rejoins by code with the same name and device key, without the reconnection token, behind a "Switching servers…" panel. `?join=CODE` opens the player join form pre-filled (TV QR code). On TVs, top chrome auto-hides after 3 s of inactivity during `in_round` and wakes on pointer/key input.

Launch refusals (codes mirrored in `lib/roomConnector.ts`, all final for the reconnect loop): `4013` → `screens/UpdateRequiredScreen.svelte` ("Please update Gamma": App Store / Google Play button from `GET /api/client-config` in the app, Reload on the web; never on a TV); `4014` → "You've started a lot of rooms — try again in a few minutes"; `4015` → "Servers are busy — try again shortly"; `4016` → "Verification failed — please complete the check and try again." (Turnstile on `HostScreen.svelte`). On start-up `App.svelte` reads `/api/client-config` and shows the update screen when the server's minimum is newer than `CLIENT_VERSION`. After a refused rejoin the session is kept so the updated app can get back in. `screens/ServerSettingsScreen.svelte` is reachable from "Change server" on connection/server-version error panels.

## PLAYER vs VIEWER
| | Player (phone) | Viewer (TV/display) |
|---|---|---|
| Join via | `createRoom` / `joinRoom` | `joinAsViewer` |
| Role field | `"player"` | `"view_screen"` |
| Screens | `screens/player/` | `screens/viewer/` |
| Game UI | `games/player/*.svelte` — input widgets | `games/viewer/*TV.svelte` — big-screen visuals |
| Sends | `room.send("game_input", {...})` | read-only display |

### TV-only phone views (`state.viewScreenConnected`)
When a TV is connected, phones avoid duplicating big-screen content:
- `screens/player/InstructionsScreen.svelte` defaults to an "Eyes on the TV" + "Got it!" card with an opt-in "Read rules on phone" toggle.
- `screens/player/ScoreboardScreen.svelte` shows only the player's rank/score ("Full standings on the TV").
- `screens/player/GameOverScreen.svelte` collapses full standings behind a "Show standings" toggle.
- Player game components branch on `tvConnected = !!state.viewScreenConnected` during passive TV reveal, playback, spectate, and results phases.

## GAME SCREEN ROUTING
- `screens/player/GameScreen.svelte` — lazy-loads the game component from `games/player/registry.ts` based on `state.selectedGame`; a game with no component gets a neutral "Watch the TV" card.
- `screens/viewer/GameScreen.svelte` — lazy-loads `games/viewer/*TV.svelte` from `games/viewer/registry.ts`; also mounts `games/viewer/BracketTV.svelte` alongside `BRACKET_CAPABLE` games (`shave-the-yak`, `fire-match-blow-shake`, `dont-get-caught`) when `state.bracket.totalWaves > 0`; a game with no TV component gets a neutral "Game on!" card.
- Both game registries wrap lazy imports with `lib/chunkReload.ts` to recover from stale deploys / Safari cached dynamic-import failures, and prefetch chunks (`prefetchPlayerGame` / `prefetchViewerGame`) during `game_loading`, `instructions`, and `countdown`.
- TV components never send messages: when a display joins mid-round the server pushes the round snapshot (`sendRoundStateSync`). Phones may call `requestRoundState(room)` from `games/roundStateSync.ts`.

## AUDIO, SFX & MUSIC
- **Background music (`lib/musicManager.ts`):** Viewer-only (TV). Plays 15 MP3 tracks across `instructions`, `countdown`, and `in_round` (based on `GameMeta.musicTrack` in `client/shared/types.ts`), supports per-game `viewerTrackOverride` (Audio Overlay, News Broadcast, Western Standoff), and surfaces the CC BY attribution banner in `App.svelte`.
- **Synthesized Web Audio SFX (`games/shared/webAudioFx.ts`):** `createFxEngine` provides zero-asset synthesized SFX (deterministic LCG noise, no `Math.random()`) with persisted mute state (`gamma.<game>.sound`) and gesture unlock (`resumeAudioContext`). All 22 games have a `<slug>Fx.ts` module in `games/shared/`.
- **TV sound toggle (`games/shared/TvSoundToggle.svelte`):** Local-only corner mute button on TV game screens (never calls `room.send()`).
- **Shared game primitives (`games/shared/`):** Houses shared pure logic (parity-tested with server), `*Fx.ts` modules, `stockClips/`, `audioOverlay/`, and shared components (`StreetMatchMap.svelte`, `StreetMatchViewer.svelte`, `CampfireCanvas.svelte`, `HotDogCounter.svelte`, `WantedPosterFit.svelte`, `TapSpeedBracketTree.svelte`, etc.); `games/tapSpeedRealtime.ts` handles high-rate Tap Speed interpolation.

## SENDING MESSAGES (pattern)
```svelte
<script>
  export let room;   // Colyseus Room passed down from App.svelte
  function onTap() {
    room.send("game_input", { action: "my_action", value: 42 });
  }
</script>
```

## LIB UTILITIES & STORES
| File | Purpose |
|------|---------|
| `lib/permissions.ts` | Mic stream caching (`cacheMicStream`, `getCachedMicStream`, `releaseMicStream`, `gameUsesMic` for the 3 mic games: Sound Replication, Camp Fire, Audio Overlay) + iOS motion permission tracking + session mic refusal. Lobby consent obtains permission and stops its stream; `LobbyScreen` (Ready/Start) and `InstructionsScreen` (Got it!) warm & cache the stream via `ensureMicStream({ cache: true, fromGesture: true })`; `App.svelte` releases it on room leave or return to `lobby`/`game_over`. |
| `lib/mediaResume.ts` | Re-arm after background / lock / a call: `watchMediaResume` (reports ended / muted mic streams and suspended / interrupted AudioContexts; `onHide`), `ensureMicStream` (live → cached → getUserMedia; "needs-gesture" instead of re-prompting a refusal), `resumeAudioContext` (now or on the next tap). Every game that records, analyses audio or reads motion uses it. |
| `lib/recorder.ts` | Cross-platform `MediaRecorder` wrapper (`pickRecorderMimeType`, `createMediaRecorder`) with `audio/webm` + iOS `audio/mp4` fallback. |
| `lib/musicManager.ts` | Viewer-only background music player (15 tracks), per-game phase overrides, and CC BY attribution text. |
| `lib/deviceLockdown.ts` | Installed at startup via `main.ts`; blocks pinch-zoom during gameplay (`setZoomLock`), pull-to-refresh, shake-to-undo, and browser back/forward edge swipes (`EDGE_SWIPE_GUARD_PX = 32`, bypassed inside horizontally scrollable ancestors or `[data-allow-pinch]` containers such as MapLibre/Mapillary); keeps the screen awake. |
| `lib/roomConnector.ts` | Join/host/reconnect wiring, `waitForFirstState`, close-code handling, last-room hint, error mapping (`describeError`, `isFatalJoinError`, `isUpdateRequiredError`; codes `4013–4016`). |
| `lib/inputOutbox.ts` | RES-10 sequenced `game_input` outbox (`_seq`, `input_resume`, `input_ack`) transparently wrapping `room.send`. |
| `lib/chunkReload.ts` | Recovers from stale deploys / Safari failed dynamic-import caches by probing `/index.html` with a cooldown. |
| `lib/turnstile.ts` | Optional Cloudflare Turnstile widget loader (`getTurnstileSiteKey`, `loadTurnstileApi`) for `HostScreen.svelte`; auto-disabled inside native Capacitor WebViews. |
| `lib/clientUpdate.ts` | What the update screen offers: store link per platform (`storeUrlFor`, https/`itms-apps:`/`market:` only), `buildUpdatePrompt`. |
| `lib/connectionWatchdog.ts` | Heartbeat watchdog used by `wireRoom` (armed by the first `"hb"`; ignores hidden time). |
| `lib/joinUrl.ts` | Join link / QR (`?join=CODE`); inside the native app the public URL is derived from the game server, never the WebView's `localhost` origin. |
| `lib/native.ts` | Capacitor shell integration, all no-ops on the web: `isNativeApp`, `nativePlatform`, `installNativeShell`, `APP_URL_SCHEME`, `extractJoinCode`, `sanitizeRoomCode`, `copyText`, Android back-button stack (`pushBackHandler`: newest handler first, return `true` to consume), join deep links (`onJoinLink`), `onAppResume`, `hideSplash`, `syncSystemBars` (status bar + iOS keyboard colour), `setPortraitLock`, `shareInvite`, `getAppVersion`. See `docs/mobile/README.md`. |
| `lib/haptics.ts` | `vibrate(pattern)` for games (full on/off patterns natively) + semantic `tapHaptic` / `successHaptic` / `errorHaptic` / `impactHaptic`. `main.ts` adds a native tap tick to every `.btn`, `.icon-btn`, `.tile-btn`, `[data-haptic]` (opt out with `data-no-haptic`). |
| `lib/icons.ts` | Custom icon set replacing interface emoji: one shared sticker palette, each icon drawn as SVG shapes on a 24-unit grid. Render with `components/Icon.svelte` (`mono` for one colour on a coloured button, `onLight` on a surface that stays light) or `components/IconTile.svelte` (pastel tile). `lib/icons.test.ts` checks every slide icon and game mark. |
| `lib/gameMarks.ts` | `gameMark(gameId)`: each game's icon, `mark-<slug>` in `lib/icons.ts` (start-screen ribbon, first instruction slide). |
| `lib/roomSetupChips.ts` | Icon + label chips for the room-setup answers (phone and TV lobbies). |
| `lib/gameCardThemes.ts` | Per-game card, detail and TV-lobby theme: accent plus two art backdrops, `bg` (dark mode) and `bgLight` (light mode). Set them as `--art-bg` / `--art-bg-light` and switch on `.light`. The animated art itself is `components/GameCardArt.svelte`; follow the rules in its header (keep the ⓘ / Back corners clear, text ≥ 9 units, animate transform/opacity only, pivot on a translated `<g>`). |
| `lib/ranking.ts` | Standard-competition (1-2-2-4) tie ranking helpers (`displayRank`, `rankOf`, `teamWinName`). |
| `lib/playerProfilePreview.ts` | `createProfilePreviewPlayer` built from `DEFAULT_PLAYER_STATE` for lobby profile customization previews. |
| `lib/portal.ts` | `use:portal` Svelte action used by `components/Modal.svelte` to render overlays at document body outside ancestor stacking contexts. |
| `lib/countdown.ts` | Clock-skew-tolerant countdowns. |
| `lib/drafts.ts` | Unsent work kept across a reconnect remount or page reload: `openDrafts(() => owner)` per room code + player name + game + `roundKey(state)`, `load` / `save` / `saveSoon` / `clear` per part. sessionStorage with a memory fallback, size caps, 30 min expiry. Restore from the replayed round state only while the server says the part is open; clear on the accepted ack and when the step moves on. |
| `stores/theme.ts` | Svelte writable store for light/dark theme; persists to `localStorage`. |
| `stores/toast.ts` | Transient toast notifications rendered by `components/ToastHost.svelte`. |

## STATE MANAGEMENT
- No Redux / Zustand.
- **Authoritative state**: Colyseus `room.state` (typed `RoomState`) — `App.svelte` wires `room.onStateChange` and passes `state` prop down to all screens.
- **Local UI state**: Svelte component `let` + `$:` reactivity.
- **Persistence**: `sessionStorage` (reconnect, drafts), `localStorage` (theme, saved profile, per-device reclaim key, last-room hint, per-game SFX mute), Capacitor `Preferences` on native, in-component caching for permissions. Always wrap storage access in try/catch.

## DESIGN SYSTEM (2026 refresh)
Use the component classes in `global.css` before hand-rolling styles: `.btn` +
`.btn-primary|secondary|ghost|danger|success|warning` (`.btn-sm|lg|block`),
`.icon-btn` (44 px; `.icon-btn-sm` keeps a 44 px hit area), `.panel`, `.field`,
`.field-label`, `.form-error`, `.chip`, `.eyebrow`, `.spinner`, `.wordmark`.
2026-12 party refresh additions: solid buttons are tactile (they sit on a
darker `--btn-edge` and sink when pressed); `.panel` draws a gradient hairline
in `::before` (don't reuse `::before` on a panel); `.tile-btn` (+ `.tile-pop`,
`.tile-teal`, `.tile-surface`, with `.tile-icon/.tile-title/.tile-sub/.tile-chevron`)
for big home-screen actions; `.display-title` (Bebas, with a `.pop` gradient
word); `.dots-loader`; `.animate-pop-in`, `.animate-shake`. Party colours are
`--pop-pink|teal|yellow|orange|lime`. White text only goes on the AA-checked
`--tile-pop-gradient` / `--tile-teal-gradient`; `--pop-gradient` is for large
gradient text. Component `<style>` blocks use `var(--font-display)`
(`theme()` only works in `global.css`). On phones `Modal` is a bottom sheet.
Shared building blocks: `components/Modal.svelte` (accessible dialog — use it
for every overlay/confirm), `components/StatusPanel.svelte`,
`components/ToastHost.svelte` + `stores/toast.ts`,
`components/StandingsList.svelte` (phone), `components/TvStandings.svelte` (TV),
`components/Confetti.svelte` (one-shot win burst), `components/GameMarquee.svelte` (start screen).
TV screens size type/spacing in `vh`/`clamp()` so they fit 1280×720.
Interactive targets are ≥ 44 px; text meets WCAG AA in both themes.
Put every hand-written `:hover` rule inside `@media (hover: hover) and (pointer: fine)`
(Tailwind's `hover:` already is, via `future.hoverOnlyWhenSupported`). A tap on a
phone triggers :hover and it stays on, so give touch feedback with `:active`.
Menus, lobby, setup, results and instruction slides use `Icon` / `IconTile`
from `lib/icons.ts`, not emoji; add a new icon there rather than an emoji.
Each slide's `icon` in `*.instructions.json` is an icon name (unknown values
still render as text). In-game screens still use emoji for now.

## THEMING / COLORS
- All neutral surfaces/text/borders MUST use the semantic `*-app-*` utilities from `global.css` (`bg-app-surface`, `text-app-muted`, `border-app`, …) — never hardcoded Tailwind gray/slate/zinc shades. Light mode is correct by construction this way.
- The `.light` override list in `global.css` covers accent color families, on-art scrims (`bg-black/NN`), instruction-slide gradients, `western-standoff-theme`, and a handful of legacy gray utilities — do not add new neutral overrides.
- Each game root sets `--game-accent` / `--game-accent-strong`; use the `*-game-accent` utilities for the game's theme accent instead of generic indigo.
- Games with an intrinsically dark art direction put `theme-dark` on their root (e.g. `WantedAdTV`) to stay dark in light mode.

## TESTING & BUILD
- Client unit tests: `npm run test --workspace=client/app` (Vitest; root `npm test` runs server + client).
- Typecheck: `npm run check --workspace=client/app` (`svelte-check`).
- `client/app/vite.config.ts` splits heavy vendor chunks (`three`, `maplibre`, `mapillary`, `vendor`) and prunes static audio to `MOBILE_ONLY_AUDIO` (4 phone SFX) when `VITE_MOBILE_BUILD=1`.

## ANTI-PATTERNS
- Never implement authoritative game logic in client components — send inputs and react to server state.
- Do not split player and viewer into separate Vite apps — they share the same build.
- Never call `room.send` from viewer components — viewer is display-only.
- `verbatimModuleSyntax` must NOT be set in tsconfig (see root AGENTS.md).
