/**
 * server/src/games/BaseGame.ts
 *
 * Abstract base class that every game plugin must extend.
 *
 * Plugin contract
 * ───────────────
 * Each game lives in its own directory:
 *   server/src/games/<registry-id>/
 *
 * The directory must export a default class that:
 *   • extends BaseGame
 *   • sets static metadata (requiresTV, defaultRoundCount, etc.)
 *   • implements runRound(), scoreRound(), and handleInput()
 *
 * The loader (gameLoader.ts) imports these classes dynamically by registry ID.
 *
 * Lifecycle (called by GammaRoom)
 * ────────────────────────────────
 *   start()           ← kicks off the full session
 *     onLoad()        ← override: preload assets, request sensors
 *     instructions()  ← optional phase before countdown
 *     runRounds()     ← loops through configured round count
 *       runRound(n)   ← override: per-round authoritative logic
 *       scoreRound(n) ← override: award points after round
 *   teardown()        ← override: cleanup timers/intervals
 */

import { Room, Client } from "@colyseus/core";
import { RoomState, Phase } from "../schema/RoomState";
import { PlayerState } from "../schema/PlayerState";
import { BracketState, Heat } from "../schema/BracketState";
import { resolveHeatFixed, advanceWave, isWaveComplete, type Finisher } from "../utils/bracket";
import { meter, tracer } from "../telemetry";
import { RECONNECT_GRACE_MS, ACTIVE_WAIT_TOLERANCE_MS, ROOM_EMPTY_KEEPALIVE_MS } from "../config";

// ── OTEL metrics (shared across all game plugin instances) ────────────────────
/** Games constructed per room, held weakly so it goes away with the room. */
const gamesStartedInRoom = new WeakMap<object, number>();

const phaseTransitions = meter.createCounter("gamma.game.phase_transitions", {
  description: "Count of phase transitions during games",
});
const roundDurationHistogram = meter.createHistogram("gamma.game.round_duration_ms", {
  description: "Duration of each in_round phase in milliseconds",
  unit: "ms",
});
const roundsCompleted = meter.createCounter("gamma.game.rounds_completed", {
  description: "Total rounds completed across all games",
});
const gameProgressGauge = meter.createHistogram("gamma.game.progress_percent", {
  description: "How far through the game the session progressed (0–100)",
  unit: "%",
});

/** Options for {@link BaseGame.runBracketWaves}. */
/** See {@link BaseGame.sendRoundStateSync}. */
export interface RoundStateSyncOptions {
  /** Another push to this display follows; bulky extras can wait for it. */
  moreToCome?: boolean;
}

export interface BracketWaveOptions {
  /**
   * Run every heat in `waveIndex` (the wave's heats are passed as `heats`)
   * and return a map of `heatId → Finisher[]` (ordered best-first is not
   * required — `resolveHeatFixed` ranks via `pickTopN`). The runner has
   * already marked each heat `in_progress` and set the phase to `in_round`
   * before this is called. Return finishers for every heat; the runner
   * resolves them with `resolveHeatFixed(state, heat.id, finishers)`.
   */
  runWave: (waveIndex: number, heats: Heat[]) => Promise<Map<string, Finisher[]>>;
  /** Reveal delay before the countdown starts (ms). Default 2000. */
  revealMs?: number;
  /** Shared countdown duration (ms). Default 3000. */
  countdownMs?: number;
  /** Delay between wave completion and the next wave's reveal (ms). Default 3000. */
  betweenWavesMs?: number;
  /** Champion reveal hold duration (ms). Default 6000. */
  championRevealMs?: number;
  /**
   * Optional game-specific champion broadcast. The runner always emits
   * `bracket_champion` with `{ championId, championName }`; use this for
   * extra game-specific payload (e.g. runner-up, score bonuses).
   */
  onChampion?: (championId: string) => void;
}

export abstract class BaseGame {
  // ── Plugin metadata (set on subclass, not instances) ─────────────────────

  /** If true, the room blocks game start when no TV is connected. */
  static requiresTV: boolean = false;

  /** If true, this game supports the 1v1 bracket match mode. */
  static supportsBracket: boolean = false;

  /**
   * If true, this game is wired onto the fixed-tree bracket runner
   * (`runBracketWaves` + `buildFixedBracket` + `resolveHeatFixed`). Distinct
   * from `supportsBracket` (legacy round-by-round bracket) so the viewer can
   * render the fixed-tree BracketTV component for these games. Design §3.5.
   */
  static bracketCapable: boolean = false;

  /**
   * Minimum number of connected players required to start this game.
   * Enforced by GammaRoom._startGame (S17). 0 means "no game-specific minimum"
   * (the room still requires ≥1 connected player). Plugins that already
   * declare local MIN_PLAYERS constants should mirror them here.
   */
  static minPlayers: number = 0;

  /**
   * Maximum number of players this game supports. Enforced by GammaRoom as a
   * lobby upper bound (S17): once reached, fresh joins are rejected instead of
   * growing state.players unbounded. 0 means "no game-specific cap".
   */
  static maxPlayers: number = 0;

  /** Default round count. Host can override via GameConfig. */
  static defaultRoundCount: number = 1;
  static minRounds: number = 1;
  static maxRounds: number = 10;

  /** Default time limit in seconds. Host can override via GameConfig. */
  static defaultTimeLimitSecs?: number;

  /** Whether to show the instructions phase before the first countdown. */
  static hasInstructionsPhase: boolean = false;

  /**
   * How instructions are delivered:
   *   "broadcast"  — all clients get them simultaneously
   *   "staggered"  — random delays per player
   *   "private"    — each player gets a different message
   */
  static instructionsDelivery: "broadcast" | "staggered" | "private" =
    "broadcast";

  // ── Setup criteria metadata ───────────────────────────────────────────────

  /**
   * Physical activity level required.
   * "none" = seated/phone only; "some" = light physical activity;
   * "full" = active movement required.
   */
  static activityLevel: "none" | "some" | "full" = "none";

  /**
   * If true, this game is designed for players who are physically
   * in the same room (e.g. benefits from shared screen, proximity).
   */
  static requiresSameRoom: boolean = false;

  // ── Instance ─────────────────────────────────────────────────────────────

  protected room: Room<RoomState>;

  /** All active per-round timers/intervals; cleared in teardown(). */
  private _timers: ReturnType<typeof setTimeout>[] = [];

  /** Timestamp when the current in_round phase started (for OTEL duration tracking). */
  private _roundStartMs = 0;

  /** Number of rounds completed so far in this game session (for progress tracking). */
  private _roundsCompleted = 0;

  /** Set during teardown so stale async work stops mutating room state. */
  private _cancelled = false;

  /**
   * GX-03: false from a round's countdown until `runRound` has started (and
   * so has reset its per-round data). Round-state requests arriving in that
   * window used to replay the PREVIOUS round; they are now held and answered
   * once the new round is initialised.
   */
  private _roundStateReady = true;
  private _pendingRoundStateSync = new Set<string>();

  /** 1 for the room's first game, 2 after one Play Again, and so on. */
  protected readonly runIndex: number;

  constructor(room: Room<RoomState>) {
    this.room = room;
    this.runIndex = (gamesStartedInRoom.get(room) ?? 0) + 1;
    gamesStartedInRoom.set(room, this.runIndex);
  }

  /**
   * Start every seed string with this: the room code plus the run index.
   * Play Again keeps both the room code and the players' session ids, so
   * seeds built from the code alone replayed the previous game's roles,
   * prompts, maps and brackets.
   */
  protected get seedPrefix(): string {
    return `${this.room.state.roomCode ?? ""}#${this.runIndex}`;
  }

  /**
   * The round part of a seed string. The practice round runs as round 1, so
   * a seed keyed on the number alone made round 1 repeat the practice round
   * (and, e.g. in Odd One Out, gave away who the odd player would be).
   */
  protected roundSeedKey(round: number): string {
    return this.isPracticeRoundNow() ? "practice" : String(round);
  }

  // ── Public entry point ────────────────────────────────────────────────────

  /**
   * Called once by GammaRoom when the host presses Start.
   * Drives the full session lifecycle.
   */
  async start(): Promise<void> {
    this.setPhase("game_loading");
    await this.onLoad();
    if (this.isCancelled()) return;

    const ctor = this.constructor as typeof BaseGame;
    if (ctor.hasInstructionsPhase) {
      this.setPhase("instructions");
      // Instructions slides auto-advance at ~6.5–11 s per slide across 4–7 slides.
      // A 90 s ceiling gives every room time to read all cards without stalling forever.
      await this.waitForAllReady(Math.max(90_000, ACTIVE_WAIT_TOLERANCE_MS));
      if (this.isCancelled()) return;
    }

    await this.runRounds();
    if (this.isCancelled()) return;
    this.setPhase("game_over");
  }

  /** Multiplier applied to submission/creative/voting timers when relaxedTimers is enabled. */
  protected getTimerMultiplier(): number {
    return this.room.state.gameConfig.relaxedTimers ? 1.5 : 1;
  }

  protected scaleTimerMs(ms: number): number {
    return Math.round(ms * this.getTimerMultiplier());
  }

  protected scaleTimerSecs(secs: number): number {
    return Math.round(secs * this.getTimerMultiplier());
  }

  // ── Overridable hooks ─────────────────────────────────────────────────────

  /** Override to pre-load assets, request sensors, seed state, etc. */
  protected async onLoad(): Promise<void> {}

  /** Override with the per-round authoritative game logic. */
  protected abstract runRound(round: number): Promise<void>;

  /** Override to compute and apply scores after each round. */
  protected abstract scoreRound(round: number): void;

  /** Override to handle player input messages during a round. */
  abstract handleInput(client: Client, data: unknown): void;

  /** Override to clean up intervals/timeouts and release resources. */
  teardown(): void {
    this._cancelled = true;
    for (const t of this._timers) clearTimeout(t);
    this._timers = [];
    this._pendingRoundStateSync.clear();
  }

  /**
   * Called when a player reconnects with a new sessionId (e.g. page refresh).
   * Override in game plugins that maintain internal maps keyed by sessionId
   * (e.g. bracket matchups, per-player timers, input buffers).
   *
   * The GammaRoom has already migrated the PlayerState in the players map
   * and updated currentMatchOpponentId references before this is called.
   *
   * @param oldId  The previous sessionId (now deleted from players map)
   * @param newId  The new sessionId (now the key in players map)
   * @param client The new Colyseus Client instance
   */
  onPlayerReconnected?(oldId: string, newId: string, client: Client): void;

  /**
   * Called when a disconnected player's slot is permanently removed
   * (reconnect grace expired without reclaim). Override in game plugins
   * that maintain internal maps keyed by sessionId to clean up stale data.
   *
   * @param sessionId The sessionId of the dropped player
   */
  onPlayerDropped?(sessionId: string): void;

  /**
   * RES-02: a player whose slot was dropped earlier in this game (the game
   * already ran `onPlayerDropped(previousId)` for them) came back under a new
   * session id. They are in `state.players` again with `sittingOut = true`.
   *
   * The default is to treat them as a newcomer who joins in at the next round
   * (`clearSittingOut`). Override in games that fix teams, groups or bracket
   * places at the start, to put the player back where they were, or in games
   * that kept the player's work under the old id. `resolvePlayerId` and
   * `awardPoints` follow the old id to the new one.
   *
   * @param previousId The session id the game knew them by
   * @param newId      Their new session id (now the key in players map)
   */
  onPlayerReturned?(previousId: string, newId: string): void;

  /**
   * Re-send the current round's state to a client that (re)connected
   * mid-round. Games that derive phone/TV UI from one-shot broadcasts
   * (e.g. `fire_round_start`, `window_start`, `duel_start`) must override
   * this so a refresh doesn't leave the client stuck in a "waiting" state
   * for the rest of the round. GammaRoom routes a `game_input` with
   * `action: "request_round_state"` here (bypassing the input rate limiter).
   *
   * @param client The client requesting a state re-sync (usually the one
   *               that just reconnected; use `this.send` to target only it).
   * @param opts   `moreToCome`: another push to this display follows (the
   *               room pushes a joining TV twice); bulky extras it doesn't
   *               need at once can wait for the last one.
   */
  sendRoundStateSync?(client: Client, opts?: RoundStateSyncOptions): void;

  /**
   * Entry point GammaRoom uses for `request_round_state` (phones) and for
   * the state push to a display that joined mid-round (GX-02). Defers the
   * sync while a new round is being set up (GX-03).
   */
  requestRoundStateSync(client: Client, opts?: RoundStateSyncOptions): void {
    if (!this.sendRoundStateSync || this._cancelled) return;
    if (!this._roundStateReady) {
      // Sent in full once the round is set up.
      this._pendingRoundStateSync.add(client.sessionId);
      return;
    }
    this.sendRoundStateSync(client, opts);
  }

  private _flushPendingRoundStateSync(): void {
    this._roundStateReady = true;
    if (this._pendingRoundStateSync.size === 0 || !this.sendRoundStateSync) {
      this._pendingRoundStateSync.clear();
      return;
    }
    const ids = [...this._pendingRoundStateSync];
    this._pendingRoundStateSync.clear();
    for (const c of this.room.clients as Iterable<Client>) {
      if (!ids.includes(c.sessionId)) continue;
      try {
        this.sendRoundStateSync(c);
      } catch (err) {
        console.error("[BaseGame] sendRoundStateSync failed:", err);
      }
    }
  }

  // ── Round loop ────────────────────────────────────────────────────────────

  protected async runRounds(): Promise<void> {
    const total = this.room.state.gameConfig.roundCount;
    const gameId = this.room.state.selectedGame ?? "unknown";

    if (this.hasPracticeRound()) {
      await this.runPracticeRound();
      if (this.isCancelled()) return;
    }

    for (let r = 1; r <= total; r++) {
      await this.runScoredRound(r);
      if (this.isCancelled()) return;
    }

    // Record game progress (how much of the session was played)
    const progressPercent = total > 0 ? (this._roundsCompleted / total) * 100 : 0;
    gameProgressGauge.record(progressPercent, { gameId });

    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
    if (this.isCancelled()) return;
  }

  protected hasPracticeRound(): boolean {
    return !!this.room.state.gameConfig.practiceRoundEnabled;
  }

  protected async runPracticeRound(effectiveRound: number = 1): Promise<void> {
    await this._runConfiguredRound(0, effectiveRound, false);
  }

  protected async runScoredRound(displayRound: number, effectiveRound: number = displayRound): Promise<void> {
    await this._runConfiguredRound(displayRound, effectiveRound, true);
  }

  private async _runConfiguredRound(
    displayRound: number,
    effectiveRound: number,
    shouldScore: boolean,
  ): Promise<void> {
    const total = this.room.state.gameConfig.roundCount;
    const gameId = this.room.state.selectedGame ?? "unknown";

    // RES-03: if every player has dropped (venue Wi-Fi blip, all phones
    // locked), hold here instead of playing rounds to an empty room. The room
    // keeps itself alive meanwhile; anyone coming back resumes the game.
    await this.waitWhileNobodyConnected();
    if (this.isCancelled()) return;
    // RES-02: players who came back after dropping out join in again now.
    this.clearSittingOut();

    this.room.state.currentRound = displayRound;
    this.room.state.isPracticeRound = !shouldScore;
    this.room.state.roundDurationSecs = this.room.state.gameConfig.timeLimitSecs;
    this._roundStateReady = false; // GX-03: hold syncs until runRound starts

    this.setPhase("countdown");
    await this.delay(3000);
    if (this.isCancelled()) return;

    this.setPhase("in_round");
    this.room.state.phaseStartedAt = Date.now();
    this._roundStartMs = Date.now();

    // Give clients time to detect the phase change, unmount the countdown
    // screen, mount the game-specific component, and register their
    // onMessage() listeners before the game broadcasts initial messages.
    await this.delay(500);
    if (this.isCancelled()) return;

    // `runRound` runs synchronously up to its first await, which is where
    // games reset per-round state and send their opening broadcasts — so
    // held sync requests can be answered right after the call returns.
    const round = this.runRound(effectiveRound);
    this._flushPendingRoundStateSync();
    await round;
    if (this.isCancelled()) return;

    const roundDurationMs = Date.now() - this._roundStartMs;
    roundDurationHistogram.record(roundDurationMs, {
      gameId,
      round: shouldScore ? effectiveRound : 0,
      totalRounds: total,
      practiceRound: !shouldScore,
    });

    if (shouldScore) {
      this.scoreRound(effectiveRound);
      this._roundsCompleted = effectiveRound;
      roundsCompleted.add(1, { gameId });
    }

    this.setPhase("round_end");
    await this.delay(4000);
    if (this.isCancelled()) return;
  }

  // ── Fixed-tree bracket wave runner (§3.3) ─────────────────────────────────
  //
  // Reusable wave lifecycle for bracket-capable games so they don't reimplement
  // it. Flow: reveal active wave's heats → shared countdown → run all heats
  // in the wave → resolve each via `resolveHeatFixed` (writes advancers into
  // precomputed `nextHeatId` slots) → `advanceWave` → reveal next → … →
  // champion reveal. Every `delay`/timer is registered via the tracked-timer
  // pattern (`this.delay`), so `teardown()` clears them (S14/S15/S16).
  //
  // Games override `runRounds` to call `await this.runBracketWaves(opts)` with
  // a `runWave` callback that runs the wave's game mechanic for all heats and
  // returns `Finisher[]` per heat id. The runner handles the phase transitions,
  // broadcasts, wave advancement, and champion reveal.

  /** RES-02: clear `sittingOut` for every player holding a place in `heats`. */
  private _readmitHeatEntrants(heats: Heat[]): void {
    for (const h of heats) {
      for (const pid of h.playerIds) {
        const p = pid ? this.room.state.players.get(pid) : undefined;
        if (p?.sittingOut) p.sittingOut = false;
      }
    }
  }

  /** Options for {@link BaseGame.runBracketWaves}. See {@link BracketWaveOptions}. */


  /**
   * Drive the fixed-tree bracket (`this.room.state.bracket`) wave by wave.
   * Games call this from an overridden `runRounds` instead of reimplementing
   * the wave loop. Uses `this.delay` for every wait so `teardown()` clears all
   * timers (S14/S15/S16). Cancels early if the room tears down mid-bracket.
   */
  protected async runBracketWaves(opts: BracketWaveOptions): Promise<void> {
    const bracket = this.room.state.bracket;
    if (!bracket || bracket.totalWaves <= 0) return;

    const revealMs = opts.revealMs ?? 2000;
    const countdownMs = opts.countdownMs ?? 3000;
    const betweenWavesMs = opts.betweenWavesMs ?? 3000;
    const championRevealMs = opts.championRevealMs ?? 6000;

    this.setPhase("in_round");
    this.room.state.phaseStartedAt = Date.now();
    // Let clients mount the game/bracket component before we broadcast.
    await this.delay(500);
    if (this.isCancelled()) return;

    for (let w = 0; w < bracket.totalWaves; w++) {
      if (this.isCancelled()) return;
      const round = bracket.rounds[w];
      if (!round) break;
      // RES-03: don't play heats out to an empty room.
      await this.waitWhileNobodyConnected();
      if (this.isCancelled()) return;

      const heats = [...round.heats].filter((h): h is Heat => !!h);
      // RES-02: a player who dropped out and came back holds their bracket
      // place again (GammaRoom rewrote it to their new id); let them play it.
      this._readmitHeatEntrants(heats);
      if (heats.length === 0) {
        // Vacuous wave (e.g. lighter side already done) — advance and continue.
        advanceWave(bracket);
        continue;
      }

      // ── Reveal the active wave's heats ────────────────────────────────────
      this.room.state.currentRound = w + 1;
      this.broadcast("bracket_wave_reveal", {
        wave: w,
        totalWaves: bracket.totalWaves,
        heats: heats.map((h) => ({
          id: h.id,
          side: h.side,
          level: h.level,
          slot: h.slot,
          playerIds: [...h.playerIds],
          advancerCount: h.advancerCount,
          status: h.status,
        })),
      });
      await this.delay(revealMs);
      if (this.isCancelled()) return;

      // ── Shared countdown ──────────────────────────────────────────────────
      this.setPhase("countdown");
      this.broadcast("bracket_countdown", { seconds: Math.round(countdownMs / 1000) });
      await this.delay(countdownMs);
      if (this.isCancelled()) return;

      // ── Start all heats in the wave ───────────────────────────────────────
      this.setPhase("in_round");
      this.room.state.phaseStartedAt = Date.now();
      await this.delay(500); // mount/transition grace
      if (this.isCancelled()) return;

      for (const h of heats) h.status = "in_progress";
      // …again now: one who came back during the reveal or countdown got the
      // place while the heat was still pending (from here on it isn't).
      this._readmitHeatEntrants(heats);

      let finishersByHeat: Map<string, Finisher[]>;
      try {
        finishersByHeat = await opts.runWave(w, heats);
      } catch (err) {
        console.error("[BaseGame] runWave threw — aborting bracket:", err);
        return;
      }
      if (this.isCancelled()) return;

      // ── Resolve each heat via the fixed-tree resolver ─────────────────────
      // resolveHeatFixed picks the top `advancerCount` with the deterministic
      // tiebreak and writes them into the precomputed nextHeatId/nextHeatSlot.
      for (const h of heats) {
        const finishers = finishersByHeat.get(h.id) ?? [];
        resolveHeatFixed(bracket, h.id, finishers);
      }

      // Mark non-advancers eliminated for games that read isEliminated.
      const advancing = new Set<string>();
      for (const h of heats) for (const aid of h.advancingIds) if (aid) advancing.add(aid);
      for (const h of heats) {
        for (const pid of h.playerIds) {
          if (pid && !advancing.has(pid)) {
            const p = this.room.state.players.get(pid);
            if (p && !p.isEliminated) p.isEliminated = true;
          }
        }
      }

      // ── Wave complete → advance ───────────────────────────────────────────
      if (!isWaveComplete(bracket, w)) {
        // Defensive: a runWave implementation left a heat unresolved. Mark any
        // unresolved heats complete with no advancers so the bracket can't wedge.
        for (const h of heats) {
          if (h.status !== "complete") {
            h.status = "complete";
            h.advancingIds.clear();
          }
        }
      }
      advanceWave(bracket);

      this.broadcast("bracket_wave_advance", {
        completedWave: w,
        nextWave: w + 1 < bracket.totalWaves ? w + 1 : null,
        championId: bracket.championId || null,
      });

      if (w + 1 < bracket.totalWaves) {
        await this.delay(betweenWavesMs);
        if (this.isCancelled()) return;
      }
    }

    // ── Champion reveal ─────────────────────────────────────────────────────
    const championId = bracket.championId;
    if (championId) {
      const champPlayer = this.room.state.players.get(championId);
      this.broadcast("bracket_champion", {
        championId,
        championName: champPlayer?.name ?? "Unknown",
      });
      opts.onChampion?.(championId);
      await this.delay(championRevealMs);
    }
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  protected setPhase(phase: Phase): void {
    if (this._cancelled) return;
    const gameId = this.room.state.selectedGame ?? "unknown";
    phaseTransitions.add(1, { gameId, phase });
    this.room.state.phase = phase;
    this.room.state.phaseStartedAt = Date.now();
  }

  /**
   * Awaitable delay that also registers the timer for cleanup.
   */
  protected delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        // SRV-27: drop fired timers so long games don't grow the list forever.
        this.untrackTimer(t);
        resolve();
      }, ms);
      this._timers.push(t);
    });
  }

  /**
   * Register a raw timeout/interval so `teardown()` clears it. Pair with
   * `untrackTimer` once it has fired or been cleared, so the list only ever
   * holds live timers.
   */
  protected trackTimer(t: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
    this._timers.push(t as ReturnType<typeof setTimeout>);
  }

  /** Forget a timer registered with `trackTimer` (does not clear it). */
  protected untrackTimer(t: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> | null | undefined): void {
    if (!t) return;
    const i = this._timers.indexOf(t as ReturnType<typeof setTimeout>);
    if (i !== -1) this._timers.splice(i, 1);
  }

  protected isCancelled(): boolean {
    return this._cancelled;
  }

  /**
   * RES-02: the id a player has now, following a drop-and-return during this
   * game (see GammaRoom.resolvePlayerId). Null when they are gone. Rooms
   * without the method (test doubles) answer with the id itself when that
   * player is present.
   */
  protected resolvePlayerId(sessionId: string): string | null {
    const room = this.room as unknown as { resolvePlayerId?: (id: string) => string | null };
    if (room.resolvePlayerId) return room.resolvePlayerId(sessionId);
    return this.room.state.players.has(sessionId) ? sessionId : null;
  }

  /**
   * RES-02: add points to a player by the id the game knew them by. Reaches
   * a player who dropped and came back (new id), and one who dropped and has
   * not come back yet (their parked score, restored when they return).
   * Returns false when nobody matches.
   */
  protected awardPoints(sessionId: string, points: number): boolean {
    const room = this.room as unknown as { creditPoints?: (id: string, pts: number) => boolean };
    if (room.creditPoints) return room.creditPoints(sessionId, points);
    const player = this.room.state.players.get(sessionId);
    if (!player || !Number.isFinite(points)) return false;
    player.score += points;
    return true;
  }

  protected isPlayerActive(player: PlayerState | null | undefined): boolean {
    if (!player || player.isEliminated || player.sittingOut) return false;
    if (player.isConnected) return true;
    return player.disconnectedAt > 0 && Date.now() - player.disconnectedAt < RECONNECT_GRACE_MS;
  }

  /**
   * Returns true if the player can still reclaim their slot
   * (connected or within reconnect grace window).
   * Used for determining who counts toward round participation.
   */
  protected isPlayerReconnectEligible(player: PlayerState | null | undefined): boolean {
    return this.isPlayerActive(player);
  }

  /**
   * Returns true if the room should currently wait for this player
   * (connected or disconnected for less than the wait tolerance).
   * Used by waitForAllReady and similar blocking waits.
   */
  protected isPlayerBlockingWait(player: PlayerState | null | undefined): boolean {
    if (!player || player.isEliminated || player.sittingOut) return false;
    if (player.isConnected) return true;
    return player.disconnectedAt > 0 && Date.now() - player.disconnectedAt < ACTIVE_WAIT_TOLERANCE_MS;
  }

  /**
   * Returns all players who should block a wait (connected or within
   * wait tolerance). Excludes eliminated players.
   */
  protected getWaitBlockingPlayers(): PlayerState[] {
    const result: PlayerState[] = [];
    for (const p of this.room.state.players.values()) {
      if (this.isPlayerBlockingWait(p)) result.push(p);
    }
    return result;
  }

  /**
   * Returns all players who are still eligible to participate
   * in the current round (connected or within reconnect grace).
   */
  protected getReconnectEligiblePlayers(): PlayerState[] {
    const result: PlayerState[] = [];
    for (const p of this.room.state.players.values()) {
      if (this.isPlayerReconnectEligible(p)) result.push(p);
    }
    return result;
  }

  /**
   * RES-02: should a player who comes back after being dropped join in again
   * at the next round? Games that fix their teams or groups once per game
   * (in `onLoad`) return false, so the returner watches until the game ends
   * instead of being "active" without a team.
   */
  protected readmitsReturningPlayers(): boolean {
    return true;
  }

  /**
   * RES-02: a player who dropped out for longer than the reconnect grace
   * (the game ran `onPlayerDropped` for them and GammaRoom parked their
   * slot) comes back under a new session with `sittingOut = true`:
   * `isPlayerActive` / `isPlayerBlockingWait` are false for them and
   * GammaRoom ignores their game input. They join in again when the next
   * round starts, unless `readmitsReturningPlayers()` says otherwise.
   */
  protected clearSittingOut(): void {
    if (!this.readmitsReturningPlayers()) return;
    for (const p of this.room.state.players.values()) {
      if (p.sittingOut) p.sittingOut = false;
    }
  }

  /**
   * RES-03: resolve once at least one player is connected (immediately in
   * the normal case). Used between rounds so a game whose every player has
   * dropped waits for them rather than playing on to an empty room. Bounded
   * by the room's empty keep-alive; teardown cancels it.
   */
  protected async waitWhileNobodyConnected(maxMs: number = ROOM_EMPTY_KEEPALIVE_MS): Promise<void> {
    const deadline = Date.now() + maxMs;
    while (!this.isCancelled() && Date.now() < deadline && this._nobodyConnected()) {
      await this.delay(500);
    }
  }

  private _nobodyConnected(): boolean {
    let any = false;
    for (const p of this.room.state.players.values()) {
      any = true;
      if (p.isConnected) return false;
    }
    if (any) return true;
    // Every slot is gone: "away" only if the room still remembers dropped
    // players who may come back (RES-01). A bare harness has none.
    const room = this.room as unknown as { getParkedPlayerCount?: () => number };
    return (room.getParkedPlayerCount?.() ?? 0) > 0;
  }

  protected hasMicPermission(player: PlayerState | null | undefined): boolean {
    return player?.micPermission === "granted";
  }

  protected hasMotionPermission(player: PlayerState | null | undefined): boolean {
    return player?.motionPermission === "granted";
  }

  /**
   * Resolves when every wait-blocking player has isReady = true.
   * Uses the wait-tolerance window (not the full reconnect grace) so
   * disconnected players stop blocking after ACTIVE_WAIT_TOLERANCE_SECONDS.
   * Includes a timeout to prevent indefinite stalling.
   */
  protected waitForAllReady(timeoutMs: number = Math.max(30_000, ACTIVE_WAIT_TOLERANCE_MS)): Promise<void> {
    return new Promise((resolve) => {
      const check = (): boolean => {
        for (const p of this.room.state.players.values()) {
          if (this.isPlayerBlockingWait(p) && !p.isReady) return false;
        }
        // Ensure at least one wait-blocking player exists
        for (const p of this.room.state.players.values()) {
          if (this.isPlayerBlockingWait(p)) return true;
        }
        return false;
      };

      if (check()) { resolve(); return; }

      // Perf: whichever way the wait ends, stop BOTH timers and drop them
      // from `_timers`. The timeout used to stay armed (and both handles
      // listed) after everyone readied up early — every instructions phase,
      // and every Odd One Out round, left a 15–30 s timer behind.
      const finish = (): void => {
        clearInterval(interval);
        clearTimeout(timeout);
        this.untrackTimer(interval);
        this.untrackTimer(timeout);
        resolve();
      };
      const interval = setInterval(() => {
        if (check()) finish();
      }, 200);
      const timeout = setTimeout(finish, timeoutMs);
      this.trackTimer(interval);
      this.trackTimer(timeout);
    });
  }

  /** Broadcast a message to all connected clients. */
  protected broadcast(type: string, payload: unknown): void {
    if (this._cancelled) return;
    this.room.broadcast(type, payload);
  }

  /** Send a private message to one client. */
  protected send(sessionId: string, type: string, payload: unknown): void {
    if (this._cancelled) return;
    // Perf: scan in place — this used to copy the whole client list on every
    // private send (per tap / per move reply in the real-time games).
    for (const client of this.room.clients as Iterable<Client>) {
      if (client.sessionId === sessionId) {
        client.send(type, payload);
        return;
      }
    }
  }

  /**
   * Session ids of currently-connected view-screen (TV/projector) clients.
   * Used to target TV-only payloads (see `sendToViewScreens`).
   */
  protected viewScreenSessionIds(): Set<string> {
    const room = this.room as unknown as {
      getViewScreenSessionIds?: () => Set<string>;
    };
    return room.getViewScreenSessionIds?.() ?? new Set<string>();
  }

  /**
   * GX-02: true when `client` is a TV/projector display rather than a phone.
   * `sendRoundStateSync` uses this to send displays the shared round
   * snapshot (displays never call `room.send`, so the room pushes the sync
   * to them on a mid-round join via `requestRoundStateSync`).
   */
  protected isViewScreenClient(client: Client | { sessionId: string }): boolean {
    return this.viewScreenSessionIds().has(client.sessionId);
  }

  /**
   * GX-05: true while the current round is the unscored practice round.
   * Per-round bookkeeping (pending scores, eliminations, timers keyed by
   * round number) must not carry from practice into round 1.
   */
  protected isPracticeRoundNow(): boolean {
    return !!this.room.state.isPracticeRound;
  }

  /** Send a message only to view-screen (TV/projector) clients. */
  protected sendToViewScreens(type: string, payload: unknown): void {
    if (this._cancelled) return;
    const viewScreens = this.viewScreenSessionIds();
    for (const client of this.room.clients as Iterable<Client>) {
      if (viewScreens.has(client.sessionId)) client.send(type, payload);
    }
  }

  /** Send a message to every non-view-screen (phone) client. */
  protected sendToPlayerClients(type: string, payload: unknown): void {
    if (this._cancelled) return;
    const viewScreens = this.viewScreenSessionIds();
    for (const client of this.room.clients as Iterable<Client>) {
      if (!viewScreens.has(client.sessionId)) client.send(type, payload);
    }
  }
}
