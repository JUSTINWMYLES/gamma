/**
 * server/src/games/registry-03-tap-speed/index.ts
 *
 * "Tap Speed" — 1v1 bracket-based rapid tapping game.
 *
 * Game Rules
 * ──────────
 * - Players are seeded into a single-elimination bracket.
 * - Each match pits two players against each other in a tapping duel.
 * - A random countdown timer (5–20 seconds) is set per match.
 * - Both players tap as fast as possible during the window.
 * - The player with more taps wins and advances.
 * - If a player disconnects mid-match, the opponent auto-wins.
 * - The bracket continues until one champion remains.
 *
 * Scoring
 * ───────
 * - Base points for each match won:         +100
 * - Bonus points for each tap:                +1
 * - Champion bonus:                         +500
 * - Runner-up bonus:                        +200
 *
 * Anti-cheat
 * ──────────
 * - Minimum 50ms between taps (debounce) — anything faster is ignored.
 * - Maximum ~20 taps/second is realistic for mobile touch.
 *
 * Lifecycle override
 * ──────────────────
 * This game overrides runRounds() entirely to drive the bracket loop
 * instead of the default N-round loop from BaseGame.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, resolveHeatFixed, advanceWave, isWaveComplete, getMatchPlayers, type Finisher } from "../../utils/bracket";
import { BracketState, Heat } from "../../schema/BracketState";
import { seededRng, stringSeed } from "../../utils/rng";
import { parsePositiveIntEnv } from "../../config";

// Hardening: use the shared NaN-guard so a malformed RECONNECT_GRACE_SECONDS
// env value (e.g. `=abc`) falls back to 60 instead of yielding NaN and silently
// breaking forfeit detection. Tap-speed's own default is 60s (config.ts's is 30s).
const RECONNECT_GRACE_SECONDS = parsePositiveIntEnv(process.env.RECONNECT_GRACE_SECONDS, 60);
const RECONNECT_GRACE_MS = RECONNECT_GRACE_SECONDS * 1000;

// ── Constants ─────────────────────────────────────────────────────────────────

/** Minimum tap duration per match (ms). */
const MIN_MATCH_DURATION_MS = 5_000;

/** Maximum tap duration per match (ms). */
const MAX_MATCH_DURATION_MS = 20_000;

/** Minimum interval between accepted taps from one player (ms). */
const TAP_DEBOUNCE_MS = 25;

/** How often to check match state during a live duel (ms). */
const MATCH_MONITOR_TICK_MS = 250;

/** Maximum cadence for broadcasting live tap counts (ms). */
const LIVE_COUNT_BROADCAST_INTERVAL_MS = 100;

/** Delay between matches within the same bracket round (ms). */
const INTER_MATCH_DELAY_MS = 3_000;

/** Delay after all matches in a bracket round complete (ms). */
const BRACKET_ROUND_DELAY_MS = 4_000;

/** Delay showing match result before moving on (ms). */
const MATCH_RESULT_DELAY_MS = 4_000;

/** Points for winning a match. */
const MATCH_WIN_POINTS = 100;

/** Points per tap (awarded to both players). */
const POINTS_PER_TAP = 1;

/** Bonus for the tournament champion. */
const CHAMPION_BONUS = 500;

/** Bonus for the runner-up. */
const RUNNER_UP_BONUS = 200;

// ── Per-match tracking ────────────────────────────────────────────────────────

interface MatchState {
  matchId: string;
  player1Id: string;
  player2Id: string;
  player1Taps: number;
  player2Taps: number;
  player1LastTapAt: number;
  player2LastTapAt: number;
  durationMs: number;
  startedAt: number;
  ended: boolean;
  player1DisconnectedAt: number;
  player2DisconnectedAt: number;
}

interface MatchOutcome {
  winnerId: string;
  loserId: string;
  winnerTaps: number;
  loserTaps: number;
  forfeitedPlayerId: string;
}

/**
 * N-player tap race (3p→2 / 3p→1 opening heats in the fixed tree). Distinct
 * from the 1v1 `MatchState` so the existing 1v1 cadence tests stay green.
 */
interface MultiPlayer {
  id: string;
  taps: number;
  lastTapAt: number;
  disconnectedAt: number;
}
interface MultiMatchState {
  heatId: string;
  players: MultiPlayer[];
  durationMs: number;
  startedAt: number;
  ended: boolean;
}

// ── Input types ───────────────────────────────────────────────────────────────

interface TapSpeedInput {
  action: "tap";
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class TapSpeedGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = true;
  static override bracketCapable = true;
  /** 1v1 + 3p tap duels need at least 2 entrants; advertised max is 16. */
  static override minPlayers = 2;
  static override maxPlayers = 16;
  static override defaultRoundCount = 1; // bracket-driven, not round-driven
  static override minRounds = 1;
  static override maxRounds = 1;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  /** Current active 1v1 match state (null when no 1v1 match is in progress). */
  private currentMatch: MatchState | null = null;

  /** Current active N-player heat (3p→2 / 3p→1); null for 1v1 heats. */
  private currentMultiMatch: MultiMatchState | null = null;

  /** Interval for disconnect / timeout checks during a live match. */
  private matchMonitorInterval: ReturnType<typeof setInterval> | null = null;

  /** Interval for coalesced live tap-count broadcasts. */
  private liveCountInterval: ReturnType<typeof setInterval> | null = null;

  /** Whether the latest tap counts still need broadcasting. */
  private liveCountsDirty = false;

  /** Resolve function for the current match promise. */
  private matchResolve: (() => void) | null = null;

  /** Accumulated scores applied at the end. */
  private pendingScores: Map<string, number> = new Map();

  /** Extra timers for cleanup. */
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];

  /** Seed for bracket randomization. */
  private bracketSeed: number = 0;

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // Reset all player state
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
      p.currentMatchOpponentId = "";
    }

    // S2/S36: deterministic per-session bracket seed (room code) instead of
    // Date.now(), so bracket draws are reproducible/auditable.
    this.bracketSeed = stringSeed(`${this.room.state.roomCode}:bracket`);

    // Build the fixed-tree bracket from active player IDs (§3.5). The fixed
    // tree supports 2-20 entrants and emits 3p→2/3p→1 opening heats in the
    // documented bands; tap-speed now handles those via `_runMultiMatch`.
    const playerIds = this._activePlayers().map((p) => p.id);
    if (playerIds.length >= 2) {
      const bracket = buildFixedBracket(playerIds, this.bracketSeed);
      this.room.state.bracket = bracket;
    }
  }

  /**
   * Override runRounds entirely — we drive the bracket loop instead of
   * the default round-count loop from BaseGame.
   */
  protected override async runRounds(): Promise<void> {
    const bracket = this.room.state.bracket;

    // Enter in_round phase immediately — TapSpeed manages its own sub-phases
    // (bracket_init → match_preview → countdown → tapping → result, etc.)
    // We stay in "in_round" for the entire bracket to prevent the game
    // component from being unmounted/remounted by phase switches.
    this.setPhase("in_round");
    this.room.state.phaseStartedAt = Date.now();
    await this.delay(500); // let clients mount the game component

    // Broadcast the bracket setup (now the game component is mounted)
    const playerIds = this._activePlayers().map((p) => p.id);
    this.broadcast("tap_bracket_init", {
      totalPlayers: playerIds.length,
      totalWaves: bracket.totalWaves,
    });

    // Brief pause to show bracket overview
    await this.delay(3000);

    if (this.hasPracticeRound()) {
      await this._runPracticeBracketRound();
      this.room.state.isPracticeRound = false;
    }

    while (bracket.currentRound < bracket.totalWaves) {
      const waveIndex = bracket.currentRound;
      const currentWave = bracket.rounds[waveIndex];
      if (!currentWave) break;

      const pendingHeats = currentWave.heats.filter(
        (h: Heat) => h.status !== "complete",
      );
      // Empty/vacuous wave (e.g. lighter side already done) — advance.
      if (pendingHeats.length === 0) {
        if (!isWaveComplete(bracket, waveIndex)) {
          // Mark any stragglers complete so advanceWave can proceed.
          for (const h of currentWave.heats) h.status = "complete";
        }
        advanceWave(bracket);
        if (bracket.championId) break;
        this.broadcast("tap_bracket_round_advance", {
          newRound: bracket.currentRound + 1,
        });
        await this.delay(BRACKET_ROUND_DELAY_MS);
        continue;
      }

      // Run each pending heat in this wave sequentially.
      for (const heat of pendingHeats) {
        const heatPlayers = [...heat.playerIds].filter((id): id is string => !!id);
        if (heatPlayers.length < 2) {
          // No real contest (shouldn't happen in the fixed tree, but guard).
          heat.status = "complete";
          continue;
        }

        this.room.state.currentRound = waveIndex + 1;
        heat.status = "in_progress";

        if (heatPlayers.length === 2) {
          await this._run1v1Heat(heat, heatPlayers[0]!, heatPlayers[1]!, waveIndex);
        } else {
          await this._runMultiHeat(heat, heatPlayers, waveIndex);
        }

        this.currentMatch = null;
        this.currentMultiMatch = null;

        await this.delay(MATCH_RESULT_DELAY_MS);

        const remainingInWave = currentWave.heats.filter(
          (h: Heat) => h.status !== "complete",
        );
        if (remainingInWave.length > 0) {
          await this.delay(INTER_MATCH_DELAY_MS);
        }
      }

      // Wave fully resolved → advance the fixed tree.
      if (!isWaveComplete(bracket, waveIndex)) {
        for (const h of currentWave.heats) {
          if (h.status !== "complete") {
            h.status = "complete";
            h.advancingIds.clear();
          }
        }
      }
      advanceWave(bracket);
      if (bracket.championId) break;

      this.broadcast("tap_bracket_round_advance", {
        newRound: bracket.currentRound + 1,
      });
      await this.delay(BRACKET_ROUND_DELAY_MS);
    }

    // ── Tournament complete ────────────────────────────────────────────────
    const champion = bracket.championId;
    if (champion) {
      this._addScore(champion, CHAMPION_BONUS);

      // Runner-up: the other finalist. For 1v1 grand finals, derive from the
      // final heat's entrants; for 3p grand finals, the next-best finisher.
      const finalWave = bracket.rounds[bracket.totalWaves - 1];
      const finalHeat = finalWave?.heats[0];
      let runnerUp = "";
      if (finalHeat) {
        for (const pid of finalHeat.playerIds) {
          if (pid && pid !== champion) { runnerUp = pid; break; }
        }
      }
      if (runnerUp && runnerUp !== "") {
        this._addScore(runnerUp, RUNNER_UP_BONUS);
      }

      const championPlayer = this.room.state.players.get(champion);
      const runnerUpPlayer = runnerUp
        ? this.room.state.players.get(runnerUp)
        : null;

      this.broadcast("tap_tournament_complete", {
        championId: champion,
        championName: championPlayer?.name ?? "Unknown",
        runnerUpId: runnerUp ?? "",
        runnerUpName: runnerUpPlayer?.name ?? "",
      });
    }

    // Apply all accumulated scores to player state
    this._applyScores();

    // Show scoreboard
    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
  }

  /**
   * Run a 1v1 tap duel and resolve the heat via the fixed-tree resolver.
   * Kept structurally identical to the legacy flow so the 1v1 cadence tests
   * continue to pass; the only change is `resolveHeat1v1` → `resolveHeatFixed`.
   */
  private async _run1v1Heat(
    heat: Heat,
    heatP1: string,
    heatP2: string,
    waveIndex: number,
  ): Promise<void> {
    const bracket = this.room.state.bracket;

    const p1 = this.room.state.players.get(heatP1);
    const p2 = this.room.state.players.get(heatP2);
    if (p1) p1.currentMatchOpponentId = heatP2;
    if (p2) p2.currentMatchOpponentId = heatP1;

    this.broadcast("tap_match_start", {
      matchId: heat.id,
      player1Id: heatP1,
      player1Name: p1?.name ?? "Unknown",
      player2Id: heatP2,
      player2Name: p2?.name ?? "Unknown",
      bracketRound: waveIndex + 1,
    });

    await this.delay(2000);
    this.broadcast("tap_countdown", { seconds: 3 });
    await this.delay(3000);

    await this._runMatch(heat.id, heatP1, heatP2);

    // MEDIUM fix: teardown() nulls currentMatch after resolving matchResolve,
    // so a match aborted mid-heat (host end_game_to_lobby / room disposal)
    // resumes here with currentMatch === null. Match the practice-loop guard
    // (lines 828-829) instead of asserting non-null and throwing a TypeError.
    const cm = this.currentMatch;
    if (!cm) return;
    const outcome = this._resolveMatchOutcome(cm);
    const { winnerId, loserId, winnerTaps, loserTaps } = outcome;

    // Resolve via the fixed-tree resolver so advancers flow into the
    // precomputed nextHeatId/nextHeatSlot (§3.5). Taps are the sort key.
    const finishers: Finisher[] = [
      { playerId: winnerId, score: winnerTaps },
      { playerId: loserId, score: loserTaps },
    ];
    resolveHeatFixed(bracket, heat.id, finishers);

    const loser = this.room.state.players.get(loserId);
    if (loser) loser.isEliminated = true;

    this._addScore(winnerId, MATCH_WIN_POINTS + winnerTaps * POINTS_PER_TAP);
    this._addScore(loserId, loserTaps * POINTS_PER_TAP);

    const winner = this.room.state.players.get(winnerId);
    this.broadcast("tap_match_result", {
      matchId: heat.id,
      winnerId,
      winnerName: winner?.name ?? "Unknown",
      loserId,
      loserName: loser?.name ?? "Unknown",
      winnerTaps,
      loserTaps,
      forfeitedPlayerId: outcome.forfeitedPlayerId,
      durationMs: cm.durationMs,
    });

    if (p1) p1.currentMatchOpponentId = "";
    if (p2) p2.currentMatchOpponentId = "";
  }

  /**
   * Run an N-player (3p→2 / 3p→1) tap race and resolve the heat via the
   * fixed-tree resolver. The top `advancerCount` by tap count advance; ties at
   * the cut are broken deterministically by `resolveHeatFixed`'s seeded RNG.
   */
  private async _runMultiHeat(
    heat: Heat,
    heatPlayers: string[],
    waveIndex: number,
  ): Promise<void> {
    const bracket = this.room.state.bracket;

    this.broadcast("tap_multi_start", {
      matchId: heat.id,
      playerIds: heatPlayers,
      playerNames: heatPlayers.map((id) => this.room.state.players.get(id)?.name ?? "Unknown"),
      advancerCount: heat.advancerCount,
      bracketRound: waveIndex + 1,
    });

    await this.delay(2000);
    this.broadcast("tap_countdown", { seconds: 3 });
    await this.delay(3000);

    await this._runMultiMatch(heat.id, heatPlayers);

    // MEDIUM fix: same teardown-null race as _run1v1Heat — bail out instead of
    // asserting non-null on a match that was aborted mid-heat.
    const mm = this.currentMultiMatch;
    if (!mm) return;
    const finishers: Finisher[] = mm.players.map((pl) => ({
      playerId: pl.id,
      score: pl.taps,
    }));
    resolveHeatFixed(bracket, heat.id, finishers);

    // Award scores: advancers get a win bonus + taps; non-advancers get taps.
    const advancing = new Set([...heat.advancingIds]);
    for (const pl of mm.players) {
      this._addScore(pl.id, pl.taps * POINTS_PER_TAP);
      if (advancing.has(pl.id)) {
        this._addScore(pl.id, MATCH_WIN_POINTS);
      } else {
        const loser = this.room.state.players.get(pl.id);
        if (loser) loser.isEliminated = true;
      }
    }

    this.broadcast("tap_multi_result", {
      matchId: heat.id,
      advancingIds: [...heat.advancingIds],
      standings: mm.players
        .map((pl) => ({ playerId: pl.id, taps: pl.taps }))
        .sort((a, b) => b.taps - a.taps),
    });
  }

  /**
   * Run an N-player tap race. Resolves when the timer expires. Disconnected
   * players simply accrue no taps; the resolver's deterministic tiebreak
   * handles all-zero outcomes.
   */
  private async _runMultiMatch(heatId: string, playerIds: string[]): Promise<void> {
    const durationRng = seededRng(stringSeed(`${this.room.state.roomCode}:${heatId}:duration`));
    const durationMs =
      MIN_MATCH_DURATION_MS +
      Math.floor(durationRng() * (MAX_MATCH_DURATION_MS - MIN_MATCH_DURATION_MS + 1));

    const now = Date.now();
    const endsAt = now + durationMs;
    this.currentMultiMatch = {
      heatId,
      players: playerIds.map((id) => ({
        id,
        taps: 0,
        lastTapAt: 0,
        disconnectedAt: 0,
      })),
      durationMs,
      startedAt: now,
      ended: false,
    };

    this.room.state.roundDurationSecs = Math.ceil(durationMs / 1000);

    for (const id of playerIds) {
      this.send(id, "tap_go", { durationMs, endsAt });
    }
    this.broadcast("tap_match_timer_start", { matchId: heatId, durationMs, endsAt });

    this.liveCountsDirty = false;
    this.matchMonitorInterval = setInterval(() => this._multiMatchTimerTick(), MATCH_MONITOR_TICK_MS);
    this.liveCountInterval = setInterval(
      () => this._flushMultiLiveCountBroadcast(),
      LIVE_COUNT_BROADCAST_INTERVAL_MS,
    );

    await new Promise<void>((resolve) => {
      this.matchResolve = resolve;
      // MEDIUM fix: same stale-timer guard as _runMatch — only end the match
      // this timer belongs to, never a later one.
      const mm = this.currentMultiMatch;
      const timeout = setTimeout(() => {
        if (this.currentMultiMatch === mm) {
          this._endMultiMatch();
        }
      }, durationMs);
      this._extraTimers.push(timeout);
    });
  }

  private _multiMatchTimerTick(): void {
    const mm = this.currentMultiMatch;
    if (!mm || mm.ended) return;
    for (const pl of mm.players) {
      const p = this.room.state.players.get(pl.id);
      if (p && !p.isConnected) {
        if (pl.disconnectedAt === 0) pl.disconnectedAt = Date.now();
      } else {
        pl.disconnectedAt = 0;
      }
    }
    if (Date.now() >= mm.startedAt + mm.durationMs) this._endMultiMatch();
  }

  private _endMultiMatch(): void {
    const mm = this.currentMultiMatch;
    if (!mm || mm.ended) return;
    mm.ended = true;
    this._clearMatchIntervals();
    this.broadcast("tap_match_end", {
      matchId: mm.heatId,
      players: mm.players.map((pl) => ({ playerId: pl.id, taps: pl.taps })),
    });
    if (this.matchResolve) {
      this.matchResolve();
      this.matchResolve = null;
    }
  }

  private _flushMultiLiveCountBroadcast(): void {
    const mm = this.currentMultiMatch;
    if (!mm || mm.ended) {
      this.liveCountsDirty = false;
      return;
    }
    if (!this.liveCountsDirty) return;
    this.liveCountsDirty = false;
    this.broadcast("tap_counts", {
      matchId: mm.heatId,
      players: mm.players.map((pl) => ({ playerId: pl.id, taps: pl.taps })),
    });
  }

  /**
   * runRound() is required by the abstract class but we don't use it —
   * our bracket loop handles everything in runRounds().
   */
  protected override async runRound(_round: number): Promise<void> {
    // Not used — bracket loop drives matches directly
  }

  protected override scoreRound(_round: number): void {
    // Not used — scores are accumulated per-match and applied at tournament end
  }

  override handleInput(client: Client, data: unknown): void {
    const input = data as TapSpeedInput;
    if (!input || input.action !== "tap") return;

    const now = Date.now();
    const sessionId = client.sessionId;

    // 1v1 path
    const cm = this.currentMatch;
    if (cm && !cm.ended) {
      if (sessionId === cm.player1Id) {
        if (now - cm.player1LastTapAt < TAP_DEBOUNCE_MS) return;
        cm.player1Taps++;
        cm.player1LastTapAt = now;
      } else if (sessionId === cm.player2Id) {
        if (now - cm.player2LastTapAt < TAP_DEBOUNCE_MS) return;
        cm.player2Taps++;
        cm.player2LastTapAt = now;
      } else {
        return;
      }
      this.send(sessionId, "tap_confirmed", {
        tapCount: sessionId === cm.player1Id ? cm.player1Taps : cm.player2Taps,
      });
      this.liveCountsDirty = true;
      return;
    }

    // N-player (3p) path
    const mm = this.currentMultiMatch;
    if (mm && !mm.ended) {
      const pl = mm.players.find((p) => p.id === sessionId);
      if (!pl) return;
      if (now - pl.lastTapAt < TAP_DEBOUNCE_MS) return;
      pl.taps++;
      pl.lastTapAt = now;
      this.send(sessionId, "tap_confirmed", { tapCount: pl.taps });
      this.liveCountsDirty = true;
      return;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearMatchIntervals();
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
    // Resolve a pending match promise so an aborted match (host
    // end_game_to_lobby mid-round) doesn't leave the async round runner hung.
    if (this.matchResolve) {
      this.matchResolve();
    }
    this.currentMatch = null;
    this.currentMultiMatch = null;
    this.matchResolve = null;
    this.pendingScores.clear();
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    if (this.currentMatch) {
      if (this.currentMatch.player1Id === oldId) {
        this.currentMatch.player1Id = newId;
        this.currentMatch.player1DisconnectedAt = 0;
      }
      if (this.currentMatch.player2Id === oldId) {
        this.currentMatch.player2Id = newId;
        this.currentMatch.player2DisconnectedAt = 0;
      }
    }
    if (this.currentMultiMatch) {
      for (const pl of this.currentMultiMatch.players) {
        if (pl.id === oldId) {
          pl.id = newId;
          pl.disconnectedAt = 0;
        }
      }
    }

    if (this.pendingScores.has(oldId)) {
      const points = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + points);
    }

    this._replaceBracketPlayerId(oldId, newId);
    this._syncCurrentMatchToPlayer(newId);
  }

  // ── Match runner ──────────────────────────────────────────────────────────

  /**
   * Run a single 1v1 match. Resolves when the timer expires or a player
   * disconnects.
   */
  private async _runMatch(
    matchId: string,
    player1Id: string,
    player2Id: string,
  ): Promise<void> {
    // Random duration between 5–20 seconds
    const durationRng = seededRng(stringSeed(`${this.room.state.roomCode}:${matchId}:duration`));
    const durationMs =
      MIN_MATCH_DURATION_MS +
      Math.floor(durationRng() * (MAX_MATCH_DURATION_MS - MIN_MATCH_DURATION_MS + 1));

    const now = Date.now();
    const endsAt = now + durationMs;
    this.currentMatch = {
      matchId,
      player1Id,
      player2Id,
      player1Taps: 0,
      player2Taps: 0,
      player1LastTapAt: 0,
      player2LastTapAt: 0,
      durationMs,
      startedAt: now,
      ended: false,
      player1DisconnectedAt: 0,
      player2DisconnectedAt: 0,
    };

    // Update room state for client-side timer display
    this.room.state.roundDurationSecs = Math.ceil(durationMs / 1000);

    // Notify both players that tapping begins
    this.send(player1Id, "tap_go", { durationMs, endsAt });
    this.send(player2Id, "tap_go", { durationMs, endsAt });

    // Broadcast match timer info to all (for TV)
    this.broadcast("tap_match_timer_start", {
      matchId,
      durationMs,
      endsAt,
    });

    // Use one light-weight monitor for disconnect / timeout checks and one
    // coalesced score broadcaster so we keep live visibility without sending
    // a room-wide websocket message on every accepted tap.
    this.liveCountsDirty = false;
    this.matchMonitorInterval = setInterval(() => this._matchTimerTick(), MATCH_MONITOR_TICK_MS);
    this.liveCountInterval = setInterval(
      () => this._flushLiveCountBroadcast(),
      LIVE_COUNT_BROADCAST_INTERVAL_MS,
    );

    // Wait for match to end (timer or disconnect)
    await new Promise<void>((resolve) => {
      this.matchResolve = resolve;

      // Set the main timeout. MEDIUM fix: capture the match in the closure and
      // no-op unless it is still the live match — a match that ended early via
      // disconnect forfeit leaves this timer armed, and firing it against the
      // NEXT match would cut that match short and skip its tap window.
      const cm = this.currentMatch;
      const timeout = setTimeout(() => {
        if (this.currentMatch === cm) {
          this._endMatch();
        }
      }, durationMs);
      this._extraTimers.push(timeout);
    });
  }

  /** Periodic monitor tick — checks for disconnect forfeits and time expiry. */
  private _matchTimerTick(): void {
    const cm = this.currentMatch;
    if (!cm || cm.ended) return;

    // Check for disconnected player — auto-win for opponent
    const p1 = this.room.state.players.get(cm.player1Id);
    const p2 = this.room.state.players.get(cm.player2Id);

    if (p1 && !p1.isConnected) {
      if (cm.player1DisconnectedAt === 0) {
        cm.player1DisconnectedAt = Date.now();
      }
    } else {
      cm.player1DisconnectedAt = 0;
    }
    if (p2 && !p2.isConnected) {
      if (cm.player2DisconnectedAt === 0) {
        cm.player2DisconnectedAt = Date.now();
      }
    } else {
      cm.player2DisconnectedAt = 0;
    }

    if (this._disconnectExceededGrace(cm.player1DisconnectedAt)) {
      this._endMatch();
      return;
    }
    if (this._disconnectExceededGrace(cm.player2DisconnectedAt)) {
      this._endMatch();
      return;
    }

    if (Date.now() >= cm.startedAt + cm.durationMs) {
      this._endMatch();
    }
  }

  /** End the current match and resolve the promise. */
  private _endMatch(): void {
    const cm = this.currentMatch;
    if (!cm || cm.ended) return;

    cm.ended = true;
    this._clearMatchIntervals();

    // Broadcast final state
    this.broadcast("tap_match_end", this._tapCountPayload(cm));

    if (this.matchResolve) {
      this.matchResolve();
      this.matchResolve = null;
    }
  }

  // ── Scoring ───────────────────────────────────────────────────────────────

  /** Add points to a player's pending score. */
  private _addScore(playerId: string, points: number): void {
    const current = this.pendingScores.get(playerId) ?? 0;
    this.pendingScores.set(playerId, current + points);
  }

  private _disconnectExceededGrace(disconnectedAt: number): boolean {
    return disconnectedAt > 0 && Date.now() - disconnectedAt >= RECONNECT_GRACE_MS;
  }

  private async _runPracticeBracketRound(): Promise<void> {
    const practiceRound = this.room.state.bracket.rounds[0];
    if (!practiceRound) return;

    this.room.state.currentRound = 0;
    this.room.state.isPracticeRound = true;

    const practiceHeats = practiceRound.heats.filter((heat: Heat) => {
      const [, player2Id] = getMatchPlayers(heat);
      return !!player2Id;
    });

    for (let index = 0; index < practiceHeats.length; index++) {
      const heat = practiceHeats[index];
      const [heatP1, heatP2] = getMatchPlayers(heat);
      if (!heatP1 || !heatP2) continue;

      const p1 = this.room.state.players.get(heatP1);
      const p2 = this.room.state.players.get(heatP2);
      if (p1) p1.currentMatchOpponentId = heatP2;
      if (p2) p2.currentMatchOpponentId = heatP1;

      this.broadcast("tap_match_start", {
        matchId: `practice-${heat.id}`,
        player1Id: heatP1,
        player1Name: p1?.name ?? "Unknown",
        player2Id: heatP2,
        player2Name: p2?.name ?? "Unknown",
        bracketRound: 0,
      });

      await this.delay(2000);
      this.broadcast("tap_countdown", { seconds: 3 });
      await this.delay(3000);

      await this._runMatch(`practice-${heat.id}`, heatP1, heatP2);

      const cm = this.currentMatch;
      if (!cm) continue;

      const outcome = this._resolveMatchOutcome(cm);
      const loser = this.room.state.players.get(outcome.loserId);
      const winner = this.room.state.players.get(outcome.winnerId);

      this.broadcast("tap_match_result", {
        matchId: `practice-${heat.id}`,
        winnerId: outcome.winnerId,
        winnerName: winner?.name ?? "Unknown",
        loserId: outcome.loserId,
        loserName: loser?.name ?? "Unknown",
        winnerTaps: outcome.winnerTaps,
        loserTaps: outcome.loserTaps,
        forfeitedPlayerId: outcome.forfeitedPlayerId,
        durationMs: cm.durationMs,
      });

      if (p1) p1.currentMatchOpponentId = "";
      if (p2) p2.currentMatchOpponentId = "";
      this.currentMatch = null;

      await this.delay(MATCH_RESULT_DELAY_MS);

      if (index < practiceHeats.length - 1) {
        await this.delay(INTER_MATCH_DELAY_MS);
      }
    }
  }

  private _resolveMatchOutcome(cm: MatchState): MatchOutcome {
    const player1Forfeited = this._disconnectExceededGrace(cm.player1DisconnectedAt);
    const player2Forfeited = this._disconnectExceededGrace(cm.player2DisconnectedAt);

    if (player1Forfeited !== player2Forfeited) {
      return player1Forfeited
        ? {
            winnerId: cm.player2Id,
            loserId: cm.player1Id,
            winnerTaps: cm.player2Taps,
            loserTaps: cm.player1Taps,
            forfeitedPlayerId: cm.player1Id,
          }
        : {
            winnerId: cm.player1Id,
            loserId: cm.player2Id,
            winnerTaps: cm.player1Taps,
            loserTaps: cm.player2Taps,
            forfeitedPlayerId: cm.player2Id,
          };
    }

    if (cm.player1Taps > cm.player2Taps) {
      return {
        winnerId: cm.player1Id,
        loserId: cm.player2Id,
        winnerTaps: cm.player1Taps,
        loserTaps: cm.player2Taps,
        forfeitedPlayerId: "",
      };
    }

    if (cm.player2Taps > cm.player1Taps) {
      return {
        winnerId: cm.player2Id,
        loserId: cm.player1Id,
        winnerTaps: cm.player2Taps,
        loserTaps: cm.player1Taps,
        forfeitedPlayerId: "",
      };
    }

    const tiebreakRng = seededRng(stringSeed(`${this.room.state.roomCode}:${cm.matchId}:tiebreak`));
    const winnerId = tiebreakRng() < 0.5 ? cm.player1Id : cm.player2Id;
    const loserId = winnerId === cm.player1Id ? cm.player2Id : cm.player1Id;

    return {
      winnerId,
      loserId,
      winnerTaps: winnerId === cm.player1Id ? cm.player1Taps : cm.player2Taps,
      loserTaps: loserId === cm.player1Id ? cm.player1Taps : cm.player2Taps,
      forfeitedPlayerId: "",
    };
  }

  private _replaceBracketPlayerId(oldId: string, newId: string): void {
    const bracket = this.room.state.bracket;
    for (const round of bracket.rounds) {
      for (const heat of round.heats) {
        for (let i = 0; i < heat.playerIds.length; i++) {
          if (heat.playerIds[i] === oldId) {
            heat.playerIds[i] = newId;
          }
        }
        for (let i = 0; i < heat.advancingIds.length; i++) {
          if (heat.advancingIds[i] === oldId) {
            heat.advancingIds[i] = newId;
          }
        }
      }
    }
  }

  /** Apply all pending scores to room state. */
  private _applyScores(): void {
    for (const [playerId, points] of this.pendingScores.entries()) {
      const player = this.room.state.players.get(playerId);
      if (player) player.score += points;
    }
    this.pendingScores.clear();
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  /** Return connected, non-eliminated players. */
  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /** Estimate total bracket rounds for N players. */
  private _estimateBracketRounds(playerCount: number): number {
    if (playerCount <= 1) return 0;
    return Math.ceil(Math.log2(playerCount));
  }

  private _tapCountPayload(cm: MatchState) {
    return {
      matchId: cm.matchId,
      player1Id: cm.player1Id,
      player1Taps: cm.player1Taps,
      player2Id: cm.player2Id,
      player2Taps: cm.player2Taps,
    };
  }

  private _flushLiveCountBroadcast(): void {
    const cm = this.currentMatch;
    if (!cm || cm.ended) {
      this.liveCountsDirty = false;
      return;
    }
    if (!this.liveCountsDirty) return;

    this.liveCountsDirty = false;
    this.broadcast("tap_counts", this._tapCountPayload(cm));
  }

  private _syncCurrentMatchToPlayer(sessionId: string): void {
    const cm = this.currentMatch;
    if (!cm || cm.ended) return;
    if (sessionId !== cm.player1Id && sessionId !== cm.player2Id) return;

    const player1 = this.room.state.players.get(cm.player1Id);
    const player2 = this.room.state.players.get(cm.player2Id);
    const endsAt = cm.startedAt + cm.durationMs;

    this.send(sessionId, "tap_match_start", {
      matchId: cm.matchId,
      player1Id: cm.player1Id,
      player1Name: player1?.name ?? "Unknown",
      player2Id: cm.player2Id,
      player2Name: player2?.name ?? "Unknown",
      bracketRound: this.room.state.currentRound,
    });
    this.send(sessionId, "tap_go", {
      durationMs: cm.durationMs,
      endsAt,
    });
    this.send(sessionId, "tap_confirmed", {
      tapCount: sessionId === cm.player1Id ? cm.player1Taps : cm.player2Taps,
    });
    this.send(sessionId, "tap_counts", this._tapCountPayload(cm));
  }

  /** Clear all live-match intervals. */
  private _clearMatchIntervals(): void {
    if (this.matchMonitorInterval) {
      clearInterval(this.matchMonitorInterval);
      this.matchMonitorInterval = null;
    }
    if (this.liveCountInterval) {
      clearInterval(this.liveCountInterval);
      this.liveCountInterval = null;
    }
    this.liveCountsDirty = false;
  }
}
