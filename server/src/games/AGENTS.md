# GAME PLUGIN SYSTEM

## OVERVIEW
Convention-based plugin system. `gameLoader.ts` auto-discovers any `registry-*/index.ts` — no central registration needed.

## HOW TO ADD A NEW GAME

### 1. Create server plugin
Directory: `server/src/games/registry-<NN>-<slug>/index.ts`

Export a default class extending `BaseGame`:
```typescript
import { BaseGame } from "../BaseGame";
import { Room } from "@colyseus/core";
import { RoomState } from "../../schema/RoomState";

export default class MyGame extends BaseGame {
  // Required static metadata (gameLoader validates these at load time)
  static requiresTV = false;
  static supportsBracket = false;
  static defaultRoundCount = 3;
  static minRounds = 1;
  static maxRounds = 5;
  static hasInstructionsPhase = false;
  static instructionsDelivery = "broadcast" as const;
  // Optional: static defaultTimeLimitSecs = 30;

  constructor(room: Room<RoomState>) { super(room); }

  protected async onLoad(): Promise<void> { /* init per-round state */ }
  protected async runRound(round: number): Promise<void> { /* game loop */ }
  protected scoreRound(round: number): void { /* update PlayerState scores */ }
  handleInput(client: Client, data: unknown): void { /* handle game_input */ }
  teardown(): void { /* clear timers, reset state */ }
  // Optional:
  // onPlayerReconnected(oldId, newId, client) — migrate every sessionId-keyed map,
  //   cached payload, vote and turn pointer from oldId to newId
  // onPlayerDropped(sessionId) — the reconnect grace expired: stop waiting for them
  // sendRoundStateSync(client) — push the current round snapshot to one client
}
```

### 2. Add client UI (phone + TV)
- Phone: `client/app/src/games/player/MyGame.svelte`
- TV: `client/app/src/games/viewer/MyGameTV.svelte`
- Register lazy loaders in `client/app/src/games/player/registry.ts` and `games/viewer/registry.ts` (the GameScreens need no changes)
- Add a theme to `client/app/src/lib/gameCardThemes.ts` for the lobby card
- Add instruction JSON: `client/app/src/games/player/MyGame.instructions.json`; each slide's `icon` is an icon name from `client/app/src/lib/icons.ts`, and the first slide uses the game's mark
- Draw the game's mark as `mark-<slug>` in `client/app/src/lib/icons.ts` (start-screen ribbon and first slide; `icons.test.ts` fails without it)

### 3. Test
```bash
make test-unit   # add server/tests/my-game.test.ts
make dev         # manual play-through
```

## BASEGAME UTILITIES
All available in game plugin via `this.*`:
| Method | Purpose |
|--------|---------|
| `broadcast(type, payload)` | Send to all clients |
| `send(sessionId, type, payload)` | Send to one client |
| `delay(ms)` | Awaitable timer (auto-cleared on teardown) |
| `waitForAllReady(timeoutMs)` | Wait for all active players ready |
| `isPlayerActive(player)` | Takes a `PlayerState` (not an id): connected, or inside the reconnect grace |
| `getWaitBlockingPlayers()` | Players a "wait for everyone" step should still wait for |
| `isViewScreenClient(client)` / `sendToViewScreens` / `sendToPlayerClients` | Display vs phone routing |
| `isPracticeRoundNow()` | True during the unscored practice round — never bank practice points into round 1 |
| `requestRoundStateSync(client)` | Safe entry point for resyncs: held during countdown/grace and flushed once `runRound()` has set the round up (GX-03) |
| `setPhase(phase)` | Update `room.state.phase` |
| `this.room` | Full Colyseus Room access |
| `this.room.state` | Mutable RoomState (Schema — changes replicate) |

## REGISTERED GAMES
| Registry ID | Class | Notable |
|-------------|-------|---------|
| registry-03-tap-speed | TapSpeedGame | Bracket-driven match loop |
| registry-04-escape-maze | EscapeMazeGame | Maze gen, team-shake mode |
| registry-06-sound-replication | SoundReplicationGame | Server-side audio analysis |
| registry-07-hot-potato | HotPotatoGame | Pass/vote timer flow |
| registry-10-grid-tap-colors | GridTapColorsGame | Speed-tap races (2/4-racer colour lanes, 10 taps, place points + 3 prizes); helper: `gridTapLogic.ts` |
| registry-11-tier-ranking | TierRankingGame | Helper: `tierRankingLogic.ts` |
| registry-14-dont-get-caught | DontGetCaughtGame | Guard AI (patrol/alert/chase) + LOS + static frozen tilemap; seeded coins via `dgc_coins`; round-over beat `dgc_round_over`; client helpers `games/shared/dontGetCaught.ts` |
| registry-17-fire-match-blow-shake | FireMatchBlowShakeGame | Staged mini-game + bracket |
| registry-19-shave-the-yak | ShaveYakGame | Per-player pixel mask; exports `YAK_W`, `YAK_H` |
| registry-20-odd-one-out | OddOneOutGame | Paired prompts, hold-to-peek card, self-report windows; client helper: `client/app/src/games/shared/oddOneOut.ts` |
| registry-25-lowball-marketplace | LowballMarketplaceGame | Large item catalogue; classic (lobby time limit = bidding time, 10–60 s) + Funny Messages (1–3 rounds); results frozen at reveal; client helpers in `client/app/src/games/shared/lowballMarketplace.ts` |
| registry-26-audio-overlay | AudioOverlayGame | Klipy GIF API (optional: built-in stock clips without it); helpers: `audioOverlayLogic.ts`, `stockClips.ts` (client renderer `games/shared/stockClips/`) |
| registry-27-word-build | WordBuildGame | Helper: `wordBuildLogic.ts` |
| registry-28-wanted-ad | WantedAdGame | Outlaws invented once, re-dealt each round (`dealOutlaws`); helper: `wantedAdLogic.ts`; client helpers `games/shared/wantedAd.ts` |
| registry-40-paint-match | PaintMatchGame | Color math; helper: `colorUtils.ts` (mixer mirrored in `client/app/src/games/shared/paintMix.ts`, parity-tested) |
| registry-43-medical-story | MedicalStoryGame | Role vote (double votes per phase), 4 write+vote phases whose winners form one story; helper: `medicalStoryLogic.ts`, client helpers `games/shared/medicalStory.ts` |
| registry-44-western-standoff | WesternStandoffGame | Motion-pose duels, bracket; helper: `westernStandoffLogic.ts` |
| registry-45-news-broadcast | NewsBroadcastGame | Script writing + optional TTS jobs (`tts/`); visuals from Klipy or Audio Overlay's stock clips; helper: `newsBroadcastLogic.ts` |

## ANTI-PATTERNS
- Do not store raw WebSocket client objects across async awaits — use `sessionId` and `room.clients` lookup.
- Always clear timers in `teardown()` — use `this.delay()` / `this._timers` not raw `setTimeout`.
- Implement `onPlayerReconnected(oldId, newId, client)` if you keep any `Map<sessionId, ...>` state.
- Do not call `Math.random()` — use `server/src/utils/rng.ts` seeded RNG.
- Build seed strings from `this.seedPrefix` (room code + how many games the
  room has started) and `this.roundSeedKey(round)` (`"practice"` in the
  practice round), e.g. `stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:roles`)`.
  Never seed from the room code alone: Play Again keeps the code and the
  session ids, and the practice round runs as round 1, so such seeds repeat.
- Do not push round state from `onJoin`/`onPlayerReconnected`: the client has not registered its handlers yet. Implement `sendRoundStateSync`; the room and phones trigger it through `requestRoundStateSync`.
- Validate every `handleInput` field (type, range, finite numbers, enum membership; never use a client string as an object key without an own-property check).
- Declare `minPlayers`/`maxPlayers` when a game needs them — the room enforces them at start.

## REFERENCES
- `BaseGame.ts` — full lifecycle API
- `gameLoader.ts` — REQUIRED_STATIC_FIELDS and REQUIRED_METHODS (fail-fast validation)
- `docs/developers/contributing-games.md` — extended guide
- `docs/onboarding.md` — quickstart
