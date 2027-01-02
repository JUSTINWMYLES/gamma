# Gamma — Architecture & Design Reference

---

## Stack

| Layer | Technology | Purpose |
|---|---|---|
| Game server | Colyseus 0.15 + Express (Node.js 22, TypeScript) | Authoritative room state, phase management, matchmaking, launch guards |
| Unified client SPA | Svelte 4 + Vite + Tailwind CSS (+ Three.js, MapLibre GL / Mapillary, Web Audio) | Single build serving both the TV view screen and phone controller |
| Mobile shell | Capacitor 8 (iOS + Android) | Wraps `client/app/dist` with native haptics, keep-awake, deep links, system bars |
| Realtime transport | Colyseus WebSocket rooms | Bidirectional state sync and private messaging |
| Multi-pod / Infra | Redis + Go Kubernetes operator (`GammaInstance` CRD) + OpenTelemetry | Multi-pod room directory & hand-off (ADR-009), declarative cluster provisioning |

The client is one Vite build (`client/app/`) — there is no separate TV app and
no Phaser anywhere in the stack. Games that need 3D use Three.js; map/street-view
games use MapLibre GL + Mapillary; gameplay SFX are synthesized via Web Audio
(`webAudioFx.ts`); everything else is plain Svelte/Tailwind UI.

---

## Client Types

Two distinct client types connect to the same Colyseus room (`"gamma_room"`) and are assigned a role at join time via an `options.role` flag. Both roles are served by a single unified SPA (`client/app/`) that adapts its UI based on the assigned role.

### View Screen (`role: "view_screen"`)
- Runs in a browser on a laptop, TV, or projector
- Renders shared game state, big-screen animations, and background music (`lib/musicManager.ts`) for the whole room
- Does **not** participate as a player and **never becomes host** — viewer components are strictly display-only and never call `room.send()`
- Some games require a view screen to function; they declare `requiresTV: true` in their plugin and `GAME_REGISTRY`, and the server enforces it at game start
- When a display joins or reconnects mid-round, the server pushes a full round snapshot (`game.requestRoundStateSync(tv)`)

### Phone Controller (`role: "player"`)
- Mobile-first UI loaded on each player's phone browser or native Capacitor app
- The **first player to create the room is the host** (`hostSessionId`) and controls the 4-step setup wizard, game selection/playlist, game config, and game start
- Sends player intents via `room.send("game_input", ...)` and never trusts its own state as authoritative
- Can receive private messages from the server (secret roles, private prompts, personal scores)
- Requests microphone and motion sensor consent in the **lobby** (`LobbyScreen.svelte`) and warms the mic stream on user gesture (`Ready` / `Start` / `Got it!`)

---

## Landing Page & Session Entry Flow

```
┌─────────────────────────────────────────────────────────────┐
│                   gammagames.xyz (root URL)                 │
│                                                             │
│   ┌───────────────────────┐   ┌─────────────────────────┐  │
│   │   I'm playing         │   │   Big screen            │  │
│   │   [Create] / [Join]   │   │   [Enter Room Code]     │  │
│   └──────────┬────────────┘   └────────────┬────────────┘  │
│              │                             │                │
│     Creates or joins room          Joins existing room      │
│     role = "player"                role = "view_screen"     │
└─────────────────────────────────────────────────────────────┘
```

### Host (Phone) Path
1. First player opens `gammagames.xyz` (or the native app), taps **"I'm playing"** → **"Create a room"**, and enters their display name
2. Server creates a new `"gamma_room"` and claims a 4-character room code; this player becomes host (`hostSessionId`)
3. Host walks through the **4-step lobby setup wizard** (location mode, activity level, secondary display, color-blind filter)
4. Host picks a game (or builds a playlist via `gameQueue`), configures options (round count, time limit, match mode, game mode, practice round, relaxed timers), and presses **"Start Game"**

### Joining Player Path
1. Player scans the TV's QR code (`https://gammagames.xyz/?join=CODE`, or opens the native app via App/Universal Links) or taps **"I'm playing"** → **"Join a room"**
2. Enters the room code (pre-filled from `?join=CODE`) and display name; client resolves the room via `GET /api/rooms/:code` and joins as `role: "player"`
3. Customizes icon/profile, grants optional mic/motion consent in the lobby, and taps **"Ready"**

### View Screen (TV) Path
1. Open `gammagames.xyz` on a TV or laptop browser and choose **"Big screen"**
2. Enter the 4-character room code shown on the host's phone; connects as `role: "view_screen"`
3. Displays the join QR code, room code, player list, game preview, and full big-screen game visuals

### Room Code
- 4 uppercase characters from a 26-character unambiguous alphabet (`ABCDEFGHJKLMNPQRTUVWXY3469`, generated via `crypto.randomBytes`, with a 6-character fallback on collision)
- Uniqueness claimed atomically via Colyseus presence; expires when the room closes
- New players may join in `lobby` and `game_over` (results screen); fresh joins mid-game are rejected with `4004`, while disconnected players can reclaim or return from parking and displays can connect at any time

---

## Room Setup & Replicated State

### Core Schemas (`server/src/schema/`, mirrored in `client/shared/types.ts`)

```typescript
RoomState {
  phase: "lobby" | "game_loading" | "instructions" | "countdown"
       | "in_round" | "round_end" | "scoreboard" | "game_over"
  roomCode: string
  serverVersion: string
  hostSessionId: string              // phone player only (TV is never host)
  viewScreenConnected: boolean
  selectedGame: string               // registry ID ("" when none selected)
  currentRound: number
  isPracticeRound: boolean
  phaseStartedAt: number
  roundDurationSecs: number
  resolvedGameMode: string
  gameConfig: GameConfig
  players: MapSchema<PlayerState>
  bracket: BracketState
  gameQueue: ArraySchema<string>     // optional multi-game playlist
  queueIndex: number
  // 4-step lobby setup wizard (setupStep 0..5)
  locationMode: "same_room" | "remote" | ""
  activityLevel: "none" | "some" | "full" | ""
  hasSecondaryDisplay: boolean
  colorBlindFilter: boolean
  setupStep: number
  // Game-specific schemas (Don't Get Caught)
  guards: ArraySchema<GuardState>
  dgcPlayers: MapSchema<DontGetCaughtPlayerState>
  mapTiles: ArraySchema<number>
  mapWidth: number
  mapHeight: number
}

GameConfig {
  roundCount: number                 // host-configurable, clamped per game/mode
  practiceRoundEnabled: boolean
  timeLimitSecs: number              // host-configurable, clamped per game
  matchMode: "ffa" | "1v1_bracket"
  gameMode: string
  relaxedTimers: boolean             // 1.5x multiplier on submission/creative/voting timers
}

PlayerState {
  id: string
  name: string
  score: number
  isReady: boolean
  isConnected: boolean
  disconnectedAt: number
  isEliminated: boolean
  sittingOut: boolean                // true when returned mid-game from a parked slot
  bracketSeed: number
  currentMatchOpponentId: string
  teamName: string
  iconEmoji: string
  iconText: string
  iconBgColor: string
  iconDesign: string                 // compact JSON PlayerIconDesign
  micPermission: "unknown" | "granted" | "denied"
  motionPermission: "unknown" | "granted" | "denied"
}
```

### Tournament Brackets (`BracketState`)

Games supporting elimination brackets declare `supportsBracket = true`. Most bracket games (`Tap Speed`, `Don't Get Caught`, `Camp Fire`, `Shave The Yak`, `Hot Dog Shop`) also set `bracketCapable = true` and use the **fixed-tree bracket** (`server/src/utils/bracket.ts` `buildFixedBracket` + `BaseGame.runBracketWaves`; see `docs/tournament-bracket-design.md`):

- Players are placed into a fixed left/right tree (supporting 2–16 players in live rooms) with 2-player and occasional 3-player heats so there are no awkward byes
- Heats are grouped into waves (`waveIndex` / `totalWaves`) and resolved deterministically (`resolveHeatFixed`)
- `Tap Speed` and `Hot Dog Shop` render the full left/right tree (`TapSpeedBracketTree.svelte`), while `Don't Get Caught`, `Camp Fire`, and `Shave The Yak` display the active wave sidebar (`BracketTV.svelte`)
- `Western Standoff` (`supportsBracket = true`, `bracketCapable = false`) uses the simpler round-by-round 1v1 bracket helper (`buildBracket` / `advanceBracket`)

```typescript
BracketState {
  rounds: BracketRound[]
  currentRound: number
  totalWaves: number
  championId: string
}

BracketRound {
  heats: Heat[]
}

Heat {
  id: string
  playerIds: string[]
  advancingIds: string[]
  side: "left" | "right" | "final"
  level: number
  slot: number
  nextHeatId: string
  nextHeatSlot: number
  advancerCount: number
  waveIndex: number
  status: "pending" | "in_progress" | "complete"
}
```

### TV-Gated Games (`requiresTV`)

Games that require a shared display (e.g. `Don't Get Caught`, `Escape Maze`, `Grid Tap Colors`, `Bird Flight`, `Paint Match`, `Western Standoff`, `News Broadcast`, `Street Match`, `Dream Pitch`) declare `requiresTV = true`:

- If `requiresTV` is true and no view screen is connected when the host presses Start, `GammaRoom._startGame` blocks launch with an error
- Anything hidden from phones (or specific to one player) is sent via private `client.send()` / `sendToViewScreens()` messages — Colyseus Schema replicates to **all** clients, so Schema state is never phone-secret

---

## Game Execution

### Phase Machine

Every game runs through `BaseGame`'s shared phase pipeline:

```
lobby
  └─► game_loading       (plugin loaded, client chunks prefetched)
        └─► instructions (optional — slides on TV; streamlined on phone when TV connected)
              └─► countdown
                    └─► in_round
                          └─► round_end
                                ├─► in_round     (next round, if rounds remain)
                                └─► scoreboard
                                      └─► game_over
```

**Phase responsibilities:**

| Phase | View Screen (TV) | Phone |
|---|---|---|
| `lobby` | Room code, QR link, player list, selected game preview | 4-step setup wizard, game picker/config (host), profile & sensor consent, Ready |
| `game_loading` | Loading panel, prefetches game chunk | Loading panel, prefetches game chunk |
| `instructions` | Full-screen animated instruction slides (`*.instructions.json`) | When TV connected: "Eyes on the TV" + "Got it!" (with "Read rules on phone" toggle); without TV: full slides |
| `countdown` | 3-2-1 countdown overlay | 3-2-1 countdown overlay |
| `in_round` | Shared game state, scores, timers, music & SFX | Player-specific input UI; collapses passive reveals/spectate views when `viewScreenConnected` is true |
| `round_end` | Round recap, score deltas | Round result card |
| `scoreboard` | Full leaderboard (`TvStandings`) | Rank & score card ("Full standings on the TV" when TV connected) |
| `game_over` | Final winner reveal, confetti, full standings | Final rank, collapsible standings when TV connected, Play Again (host) |

### Instructions Phase

- Games with `hasInstructionsPhase = true` show slide decks from `client/app/src/games/player/<Game>.instructions.json` (loaded via `client/shared/instructionSlides.ts`)
- Players tap **"Got it!"** (which also warms mic streams for mic games) and the server advances once active players confirm or the timeout expires
- `instructionsDelivery` supports `"broadcast"` (default), `"staggered"`, or `"private"` (e.g. `Odd One Out`)

### Multi-Round Games

Games with `roundCount > 1` cycle through `in_round → round_end` repeatedly (with an optional unscored practice round first when `practiceRoundEnabled` is enabled). Player scores accumulate across rounds and are awarded through `BaseGame.awardPoints()` so parked/returned players keep credit. When `gameConfig.relaxedTimers` is enabled, creative, submission, and voting timers scale by `1.5×` via `BaseGame.scaleTimerMs` / `scaleTimerSecs`.

---

## State Management, Reconnection & Resilience

- **Colyseus Schema** — replicated public state: phase, players, scores, bracket, config
- **Server-side private state** — unrevealed answers, secret roles, pending votes, per-device `reclaimKey`s, parked player records
- **Client local state** — ephemeral UI state, unsent form/drawing drafts (`lib/drafts.ts`), sequenced input outbox (`lib/inputOutbox.ts`)

Disconnect and recovery guarantees (RES-01…RES-10, documented in `docs/resilience-audit.md`):
- On unexpected disconnect, `GammaRoom` holds the player's slot for `RECONNECT_GRACE_SECONDS` (30 s) and attempts Colyseus `reconnectionToken` first, then name + per-device `reclaimKey` reclaim (taking over half-open sockets with close code `4008`)
- When grace expires mid-game, the slot is removed from `state.players` and **parked** server-side (score, icon, permissions, key kept up to 1 h); returning with the same name + key restores the player with `sittingOut = true` until the next round/wave
- If every client disconnects mid-game, the room stays alive for `ROOM_EMPTY_KEEPALIVE_SECONDS` (300 s)
- Heartbeat `"hb"` every 4 s + client watchdog (`~12 s`) and WebSocket ping (`6 s × 3`) detect dead mobile connections rapidly
- Sequenced `game_input` outbox (`_seq` / `input_resume` / `input_ack`) replays unapplied inputs across drops without duplicating actions

---

## Platform Subsystems

- **Multi-pod scaling & room hand-off (ADR-009):** With Redis (`STATE_BACKEND=redis` + `REDIS_URL`), pods share room codes and per-pod routing (`/ws/p/<n>`). On SIGTERM, `drain.ts` hands rooms to healthy pods at the next `lobby`/`game_over` boundary (broadcasting `room_moved` / close `4012`) before exiting.
- **In-server TTS (ADR-010):** `server/src/tts/` synthesizes News Broadcast speech directly via Azure AI Speech or Google Cloud TTS (with optional S3/R2 clip storage and captions-only fallback).
- **Optional object storage:** Audio Overlay recordings and TTS clips can use SeaweedFS (local Docker Compose / in-cluster) or Cloudflare R2 (`objectStore.external`); without a bucket, Audio Overlay falls back to inline base64 and TTS synthesizes in memory.
- **Launch guards (`matchmakeGuards.ts`):** Minimum app version (`4013`), per-address room-creation rate limits (`4014`), per-process room caps (`4015`), and optional Cloudflare Turnstile (`4016`), backed by trusted-proxy IP resolution (`clientAddress.ts`).
- **Observability:** OpenTelemetry traces and metrics (`server/src/telemetry.ts`) with no PII (never room codes or player names) in metric attributes.

---

## Input Methods

| Input | Reliability | Notes |
|---|---|---|
| Touch / buttons / drawing | High | Used across all games; `deviceLockdown.ts` blocks pinch-zoom/edge-swipe interference during play (with `[data-allow-pinch]` opt-out for maps) |
| Text input | High | Core party-game mechanic; protected by `lib/drafts.ts` across reconnects |
| Gyroscope / Accelerometer | Medium | iOS requires lobby permission prompt (`update_permissions`); stick to threshold/binary or throttled (~10–20 Hz) signals |
| Microphone | Medium | Warmed on gesture (`lib/permissions.ts`, `lib/mediaResume.ts`); recorded via `lib/recorder.ts` (`audio/webm` + iOS `audio/mp4`) |
| Haptics | Output only | Native Capacitor haptics + web Vibration API (`lib/haptics.ts`) |

---

## Key Design Rules

- Don't put data in Schema state until it should be visible to all clients
- Host is always a phone player (`hostSessionId`); view screens are strictly display-only and never call `room.send()`
- Design games for disconnects and returning players (`isPlayerActive`, `isPlayerBlockingWait`, `awardPoints`, `sendRoundStateSync`, `onPlayerReconnected`/`onPlayerDropped`/`onPlayerReturned`)
- 3D game scenes use Three.js; map/street-view games use MapLibre GL + Mapillary; pure UI screens use Svelte + Tailwind semantic `*-app-*` tokens
- Games that require a TV declare `requiresTV = true`; games supporting brackets declare `supportsBracket = true` (and `bracketCapable = true` for fixed-tree brackets)
- Sensor permission consent is requested in the **lobby**, and mic streams are warmed on user gestures (`Ready` / `Start` / `Got it!`) rather than mid-round
