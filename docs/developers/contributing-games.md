# Contributing a New Game

This guide walks through adding a new game to Gamma end-to-end — server plugin, client registry entry, and tests.

---

## Overview

Every game is a self-contained **plugin** dropped into `server/src/games/`. No registration step is needed: the loader (`gameLoader.ts`) discovers plugins by directory name at runtime.

The directory name is also the **registry ID** used everywhere (URL slugs, state fields, `GAME_REGISTRY` entries). Keep it stable once shipped.

```
server/src/games/registry-<number>-<kebab-slug>/
└── index.ts
```

---

## Step 1 — Create the server plugin

### 1a. Directory and skeleton

```
server/src/games/registry-99-my-game/
└── index.ts
```

### 1b. Implement the class

```typescript
// server/src/games/registry-99-my-game/index.ts
import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";

export default class MyGame extends BaseGame {
  // ── Required static metadata ─────────────────────────────────────────────

  static override requiresTV = false;        // block start if no TV is connected?
  static override supportsBracket = false;   // enable 1v1 bracket match mode?
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  // "broadcast"  — all players get instructions simultaneously
  // "staggered"  — random delay per player
  // "private"    — each player gets a different message

  // ── Setup criteria & player-count metadata ────────────────────────────────
  // Used by the lobby game-picker to filter/grey-out games that do not match
  // the host's setup answers (location, activity level, display availability)
  // and enforced by GammaRoom at game start.

  /** "none" = seated phone-only; "some" = light movement; "full" = active. */
  static override activityLevel: "none" | "some" | "full" = "none";

  /** Set true if meaningful play requires players to be in the same room. */
  static override requiresSameRoom = false;

  static override minPlayers = 2;
  static override maxPlayers = 16;

  // Optional:
  // static override bracketCapable = false;   // fixed-tree bracket via runBracketWaves
  // static override defaultTimeLimitSecs = 30;

  // ── Lifecycle hooks ───────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // Called once before round 1.
    // Seed initial state: spawn positions, reset scores, set up Schema fields.
    // this.room.state is the live RoomState — writes here are replicated immediately.
  }

  protected override async runRound(round: number): Promise<void> {
    // Called for each round (1-indexed). Must resolve/return when the round ends.
    //
    // Use this.delay(ms) (and this.scaleTimerMs / scaleTimerSecs for creative or
    // voting timers so the lobby's Relaxed Timers toggle scales them by 1.5x).
    await this.delay(this.scaleTimerMs(this.room.state.gameConfig.timeLimitSecs * 1000));
  }

  protected override scoreRound(round: number): void {
    // Called immediately after runRound() resolves.
    // Award points via this.awardPoints(sessionId, points) so parked/returned
    // players are credited safely.
    for (const p of this.room.state.players.values()) {
      if (!p.isEliminated && !p.sittingOut) this.awardPoints(p.id, 100);
    }
  }

  // ── Input handling ────────────────────────────────────────────────────────

  override handleInput(client: Client, data: unknown): void {
    // Called for every "game_input" message from a phone client.
    // The server is authoritative: validate every field (type, range, finite numbers).
    if (this.room.state.phase !== "in_round") return;
    const player = this.room.state.players.get(client.sessionId);
    if (!player || player.isEliminated || player.sittingOut) return;

    // Validate and act on data.
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────

  override teardown(): void {
    super.teardown(); // cancels all this.delay() and trackTimer() handles — always call this
  }
}
```

> Use `server/src/utils/rng.ts` seeded RNG (`stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:...`)`) — never `Math.random()`.

### Inherited helpers (from `BaseGame`)

| Helper | Description |
|--------|-------------|
| `this.delay(ms)` | Awaitable timer registered for automatic cleanup |
| `this.trackTimer(t)` / `this.untrackTimer(t)` | Register custom `setTimeout`/`setInterval` handles for teardown cleanup |
| `this.scaleTimerMs(ms)` / `this.scaleTimerSecs(secs)` / `this.getTimerMultiplier()` | Applies `1.5×` scaling when `gameConfig.relaxedTimers` is enabled |
| `this.broadcast(type, payload)` | Send a message to every connected client |
| `this.send(sessionId, type, payload)` | Send a private message to one client |
| `this.sendToViewScreens(type, payload)` / `this.sendToPlayerClients(type, payload)` / `this.isViewScreenClient(client)` | Route messages to TV displays vs. phone clients |
| `this.waitForAllReady(timeoutMs?)` | Resolve when all active players set `isReady = true` |
| `this.isPlayerActive(player)` / `this.isPlayerBlockingWait(player)` / `this.getWaitBlockingPlayers()` | Rainy-day presence checks (RES-01…RES-03; see `docs/resilience-audit.md`) |
| `this.waitWhileNobodyConnected()` / `this.readmitsReturningPlayers()` | Empty-room pause and returning-player readmission hooks |
| `this.resolvePlayerId(id)` / `this.awardPoints(id, pts)` | Follow parked/returned players and credit points safely |
| `this.onPlayerReconnected` / `this.onPlayerDropped` / `this.onPlayerReturned` | Optional lifecycle hooks for disconnect, drop, and parked return |
| `this.sendRoundStateSync(client)` / `this.requestRoundStateSync(client)` | Safe mid-round resync for reconnecting phones and late-joining TVs |
| `this.runBracketWaves(opts)` | Fixed-tree bracket wave runner for `bracketCapable = true` games |
| `this.isPracticeRoundNow()` / `this.seedPrefix` / `this.roundSeedKey(round)` | Practice-round guard and non-repeating per-run/per-round seeds |
| `this.setPhase(phase)` / `this.room.state` / `this.room.clients` | Room phase transitions, live `RoomState`, and connected clients |
| `super.teardown()` | Cancels all tracked timers — **always call in teardown** |

---

## Step 2 — Add game-specific Schema fields (if needed)

If your game needs state beyond what `RoomState` already provides, add fields there:

```typescript
// server/src/schema/RoomState.ts
@type("number") myGameSpecificField: number = 0;
```

And mirror them in the shared client type:

```typescript
// client/shared/types.ts
export interface RoomState {
  // ...existing fields...
  myGameSpecificField: number;
}
```

`server/tests/client-shared-mirror.types.ts` checks at compile time (`tsc -p server/tsconfig.test.json`) that mirrored fields stay in sync. Keep game-specific fields clearly commented so they can be identified and removed later if the game is retired.

---

## Step 3 — Register the game in the client

1. **Game catalog (`client/shared/types.ts`):** Add a `GameMeta` entry to `GAME_REGISTRY` with matching `id`, `name`, `cardDescription`, `detailDescription`, `estimatedMinutes`, `requiresTV`, `supportsBracket`, `requiresSameRoom`, `requiresColorVision`, `activityLevel`, `minPlayers`, `maxPlayers`, `minRounds`, `defaultRounds`, `maxRounds`, optional `modes`, `musicTrack`, and `tags`. `getGameUnavailableReason()` uses these fields automatically in the lobby picker.
2. **Icon mark (`client/app/src/lib/icons.ts`):** Draw the game's mark as `mark-<slug>` (used on the start-screen ribbon and first instruction slide; `lib/icons.test.ts` fails without it).
3. **Lobby card theme & art:** Add a palette entry to `client/app/src/lib/gameCardThemes.ts` and animated card artwork in `client/app/src/components/GameCardArt.svelte`.
4. **Instruction slides:** Add `client/app/src/games/player/<Game>.instructions.json` (auto-discovered by `client/shared/instructionSlides.ts`). Each slide's `icon` is an icon name from `lib/icons.ts`, with `mark-<slug>` on slide 1.

---

## Step 4 — Phone client component

Create `client/app/src/games/player/<Game>.svelte` and register a lazy loader in `client/app/src/games/player/registry.ts` (`screens/player/GameScreen.svelte` needs no changes).

```svelte
<!-- Only show controls when in a round -->
{#if state.phase === "in_round"}
  <button on:pointerdown={() => room.send("game_input", { action: "tap" })}>
    Tap
  </button>
{/if}
```

Rules:
- **Never trust client-side data as authoritative.** Send intent (e.g. `{ action: "move", dx: 0.5 }`) and let the server compute the result.
- **TV-only phone views:** Check `tvConnected = !!state.viewScreenConnected` and collapse passive playback, reveal, spectate, and results phases to a compact "Watch the TV" card when a TV is present.
- **Unsent drafts:** Use `lib/drafts.ts` (`openDrafts`) for creative text/drawing inputs so reconnects don't lose work.
- TypeScript `as` casts cannot appear inside Svelte template expressions — declare casted variables in the `<script>` block instead.

---

## Step 5 — View screen display & audio

1. Create `client/app/src/games/viewer/<Game>TV.svelte` and register a lazy loader in `client/app/src/games/viewer/registry.ts` (`screens/viewer/GameScreen.svelte` needs no changes unless adding a sidebar bracket game to `BRACKET_CAPABLE`).
2. Viewer components are **display-only** — never call `room.send()` from viewer code.
3. For canvas/3D games, set up and tear down `requestAnimationFrame` loops in `onMount` / `onDestroy`.
4. **Synthesized SFX:** Create `client/app/src/games/shared/<slug>Fx.ts` using `webAudioFx.ts` (`createFxEngine`) and mount `TvSoundToggle.svelte` on the TV view (see `docs/developers/audio.md`).

---

## Step 6 — Write unit tests

- Add `server/tests/registry-99-my-game.test.ts` covering server logic, validation, scoring, and reconnect/drop edge cases.
- Add client unit tests (`client/app/src/games/shared/<slug>.test.ts`) for any mirrored pure logic or client helpers.
- Register the game ID in `ALL_GAMES` in `server/tests/game-loader.test.ts`.

Run the full unit test suite (server + client) and typecheck:

```bash
npm test                                # server + client Vitest suites
make test-unit                          # server Vitest only
npm run test --workspace=client/app     # client Vitest only
npm run check --workspace=client/app    # svelte-check
```

---

## Step 7 — Add a registry design doc

Create `docs/registry/registry-99-my-game.md` from the template at `docs/registry/template.md` and add the game to the Implemented table in `docs/registry.md` and `server/src/games/AGENTS.md`.

---

## Step 8 — Verify end-to-end

```bash
# 1. Full build — must be clean
npm run build

# 2. Lint and unit tests
make lint
npm test

# 3. Manual smoke test
make dev
# Open http://localhost:5173 on a big screen ("Big screen") and on a phone or second tab ("I'm playing")
# Walk through the 4-step lobby setup wizard, select your game, and play a round.

# 4. Play-through: browsers play your game from the lobby to game_over
npm run test:playthrough -- -g "my-game$"
```

For step 4, add a driver in `e2e/playthrough/drivers/` that says how each phone (and any bots) plays, and list it in `drivers/index.ts`. See [e2e/playthrough/README.md](../../e2e/playthrough/README.md); the existing drivers cover taps, drags, tilt, shake, the microphone, maps, and 3D canvases.

---

## Checklist

- [ ] `server/src/games/registry-<n>-<slug>/index.ts` — plugin class with all required statics (`requiresTV`, `supportsBracket`, `minPlayers`, `maxPlayers`, `activityLevel`, `requiresSameRoom`, round bounds)
- [ ] Any new Schema fields added to `RoomState.ts` and mirrored in `client/shared/types.ts`
- [ ] `GameMeta` entry added to `GAME_REGISTRY` in `client/shared/types.ts` (consistent with server statics)
- [ ] Phone component (`client/app/src/games/player/<Game>.svelte`) + lazy loader in `games/player/registry.ts` (with TV-only phone views when `viewScreenConnected` is true)
- [ ] View screen component (`client/app/src/games/viewer/<Game>TV.svelte`) + lazy loader in `games/viewer/registry.ts` (display-only, no `room.send()`)
- [ ] Card theme (`lib/gameCardThemes.ts`), animated card art (`components/GameCardArt.svelte`), and mark (`mark-<slug>` in `lib/icons.ts`)
- [ ] Instruction slides in `client/app/src/games/player/<Game>.instructions.json` (first slide uses `mark-<slug>`)
- [ ] Synthesized Web Audio SFX in `client/app/src/games/shared/<slug>Fx.ts` + `TvSoundToggle.svelte` on TV
- [ ] Unit tests in `server/tests/` (plus `ALL_GAMES` in `server/tests/game-loader.test.ts`) and `client/app/src/`
- [ ] Play-through driver in `e2e/playthrough/drivers/`, registered in `drivers/index.ts`, passing `npm run test:playthrough -- -g "<slug>$"`
- [ ] `docs/registry/registry-<n>-<slug>.md` created and indexed in `docs/registry.md` + `server/src/games/AGENTS.md`
- [ ] `npm run build`, `make lint`, and `npm test` all passing
