# CLIENT APP SRC

## OVERVIEW
Single Svelte SPA for both phone controller and TV display. Role + phase state in `App.svelte` drives all screen mounting — no external router.

## ROUTING PATTERN
`App.svelte` uses reactive `if/else` blocks on three variables:
- `role`: `"none"` | `"player"` | `"viewer"` — set from `RoleSelectScreen`
- `playerView`: `"landing"` | `"join"` | `"host"` | `"room"`
- `viewerView`: `"join_code"` | `"room"`
- Within `"room"`: `state.phase` selects which screen mounts (Lobby / Instructions / Countdown / Game / RoundEnd / Scoreboard / GameOver)

Session persistence: `App.svelte` saves the session (incl. the Colyseus reconnection token) once the first real state arrives, and on an unexpected drop retries for 25 s with backoff — reconnection token first, then name + device reclaim key. Kicks (4010) and "opened elsewhere" (4008) clear the session. `?join=CODE` opens the player join form pre-filled (TV QR code).

## PLAYER vs VIEWER
| | Player (phone) | Viewer (TV/display) |
|---|---|---|
| Join via | `createRoom` / `joinRoom` | `joinAsViewer` |
| Role field | `"player"` | `"view_screen"` |
| Screens | `screens/player/` | `screens/viewer/` |
| Game UI | `games/player/*.svelte` — input widgets | `games/viewer/*TV.svelte` — big-screen visuals |
| Sends | `room.send("game_input", {...})` | read-only display |

## GAME SCREEN ROUTING
- `screens/player/GameScreen.svelte` — lazy-loads the game component from `games/player/registry.ts` based on `state.selectedGame`; also hosts Don't Get Caught's joystick/tilt input loop
- `screens/viewer/GameScreen.svelte` — lazy-loads `games/viewer/*TV.svelte` from `games/viewer/registry.ts`; Don't Get Caught renders its canvas inline
- TV components never send messages: when a display joins mid-round the server pushes the round snapshot (`sendRoundStateSync`). Phones may call `requestRoundState(room)` from `games/roundStateSync.ts`.

## SENDING MESSAGES (pattern)
```svelte
<script>
  export let room;   // Colyseus Room passed down from App.svelte
  function onTap() {
    room.send("game_input", { action: "my_action", value: 42 });
  }
</script>
```

## LIB UTILITIES
| File | Purpose |
|------|---------|
| `lib/permissions.ts` | Mic stream caching for games (`cacheMicStream`, `getCachedMicStream`, `releaseMicStream`) + iOS motion permission tracking. The lobby consent only obtains the permission and stops its stream. |
| `lib/deviceLockdown.ts` | Installed at startup via `main.ts`; blocks pinch-zoom only during gameplay (`setZoomLock`), pull-to-refresh and shake-to-undo; keeps the screen awake |
| `lib/roomConnector.ts` | Join/host/reconnect wiring, `waitForFirstState`, close-code handling |
| `lib/joinUrl.ts` | TV join link / QR (`?join=CODE`) |
| `lib/gameCardThemes.ts` | Per-game card + detail theme colours |
| `lib/countdown.ts` | Clock-skew-tolerant countdowns |
| `stores/theme.ts` | Svelte writable store for light/dark theme; persists to `localStorage` |

## STATE MANAGEMENT
- No Redux / Zustand.
- **Authoritative state**: Colyseus `room.state` (typed `RoomState`) — `App.svelte` wires `room.onStateChange` and passes `state` prop down to all screens.
- **Local UI state**: Svelte component `let` + `$:` reactivity.
- **Persistence**: `sessionStorage` (reconnect), `localStorage` (theme, saved profile, per-device reclaim key), in-component caching for permissions. Always wrap storage access in try/catch.

## DESIGN SYSTEM (2026 refresh)
Use the component classes in `global.css` before hand-rolling styles: `.btn` +
`.btn-primary|secondary|ghost|danger|success|warning` (`.btn-sm|lg|block`),
`.icon-btn` (44 px; `.icon-btn-sm` keeps a 44 px hit area), `.panel`, `.field`,
`.field-label`, `.form-error`, `.chip`, `.eyebrow`, `.spinner`, `.wordmark`.
Shared building blocks: `components/Modal.svelte` (accessible dialog — use it
for every overlay/confirm), `StatusPanel.svelte`, `ToastHost.svelte` +
`stores/toast.ts`, `StandingsList.svelte` (phone), `TvStandings.svelte` (TV).
TV screens size type/spacing in `vh`/`clamp()` so they fit 1280×720.
Interactive targets are ≥ 44 px; text meets WCAG AA in both themes.

## THEMING / COLORS (C12)
- All neutral surfaces/text/borders MUST use the semantic `*-app-*` utilities from `global.css` (`bg-app-surface`, `text-app-muted`, `border-app`, …) — never hardcoded Tailwind gray/slate/zinc shades. Light mode is correct by construction this way.
- The `.light` override list in `global.css` covers ONLY accent color families, on-art scrims (`bg-black/NN`), instruction-slide gradients, and `western-standoff-theme`. Do not add neutral overrides back.
- Each game root sets `--game-accent` / `--game-accent-strong`; use the `*-game-accent` utilities for the game's theme accent instead of generic indigo.
- Games with an intrinsically dark art direction put `theme-dark` on their root (e.g. `WantedAdTV`) to stay dark in light mode.

## ANTI-PATTERNS
- Never implement authoritative game logic in client components — send inputs and react to server state.
- Do not split player and viewer into separate Vite apps — they share the same build.
- Never call `room.send` from viewer components — viewer is display-only.
- `verbatimModuleSyntax` must NOT be set in tsconfig (see root AGENTS.md).
