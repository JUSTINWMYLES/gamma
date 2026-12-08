/**
 * server/src/games/registry-03-tap-speed/index.ts
 *
 * "Tap Speed" — 1v1 bracket-based rapid tapping game.
 *
 * Game Rules
 * ──────────
 * - Players are seeded into a fixed-tree bracket (1v1 heats, plus 3-player
 *   opening heats in some bands).
 * - Each heat pits its players against each other in a tapping duel.
 * - A seeded random timer (5–20 seconds) is set per heat.
 * - Players tap as fast as possible during the window.
 * - The player(s) with the most taps advance.
 * - A player disconnected for DISCONNECT_FORFEIT_MS mid-heat (or whose slot is
 *   dropped) forfeits; a heat whose entrant already left is a walkover.
 * - The bracket continues until one champion remains.
 *
 * Scoring (applied as each heat resolves, so standings are live)
 * ───────
 * - Base points for each heat won:          +100
 * - Bonus points for each tap:                +1
 * - Champion bonus:                         +500
 * - Runner-up bonus:                        +200
 *
 * Anti-cheat
 * ──────────
 * - Minimum 25ms between taps (debounce) — anything faster is ignored.
 *
 * Lifecycle override
 * ──────────────────
 * This game overrides runRounds() entirely to drive the bracket loop
 * instead of the default N-round loop from BaseGame.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import {
  buildFixedBracket,
  resolveHeatFixed,
  advanceWave,
  isWaveComplete,
  getMatchPlayers,
  findHeat,
  type Finisher,
} from "../../utils/bracket";
import { Heat } from "../../schema/BracketState";
import { seededRng, stringSeed } from "../../utils/rng";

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

/** Bracket overview hold before the first heat (ms). */
const BRACKET_INIT_HOLD_MS = 3_000;

/** Heat preview ("You vs …") before the countdown (ms). */
const HEAT_PREVIEW_MS = 2_000;

/** Countdown before tapping starts (ms). */
const HEAT_COUNTDOWN_MS = 3_000;

/** Delay between matches within the same bracket round (ms). */
const INTER_MATCH_DELAY_MS = 3_000;

/** Delay after all matches in a bracket round complete (ms). */
const BRACKET_ROUND_DELAY_MS = 4_000;

/** Delay showing match result before moving on (ms). */
const MATCH_RESULT_DELAY_MS = 4_000;

/** G03-3: champion screen hold before the scoreboard (ms). */
const CHAMPION_REVEAL_MS = 6_000;

/** "Not enough players" notice before the scoreboard (ms). */
const SKIP_NOTICE_MS = 4_000;

/**
 * G03-4: a heat entrant disconnected this long forfeits. Heats last 5–20 s,
 * so the room-wide reconnect grace (30–60 s) could never trigger a forfeit;
 * a page refresh reconnects well within this window.
 */
const DISCONNECT_FORFEIT_MS = 5_000;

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
  advancerCount: number;
  durationMs: number;
  startedAt: number;
  ended: boolean;
}

/** Which heat is on screen (for round-state resync). */
interface HeatView {
  heatId: string;
  matchId: string;
  bracketRound: number;
  multi: boolean;
  advancerCount: number;
}

type TapSyncPhase =
  | "idle"
  | "skipped"
  | "bracket_init"
  | "preview"
  | "countdown"
  | "tapping"
  | "result"
  | "advance"
  | "champion";

interface MatchResultPayload {
  matchId: string;
  winnerId: string;
  winnerName: string;
  loserId: string;
  loserName: string;
  winnerTaps: number;
  loserTaps: number;
  forfeitedPlayerId: string;
  durationMs: number;
}

interface MultiResultPayload {
  matchId: string;
  advancingIds: string[];
  standings: { playerId: string; taps: number }[];
}

interface ChampionPayload {
  championId: string;
  championName: string;
  runnerUpId: string;
  runnerUpName: string;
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
  /**
   * The current match's end-of-time fallback. Cleared whenever a match ends:
   * left armed after an early end (forfeit, a player leaving, a decided
   * heat) it fired during the NEXT match and ended that one after seconds.
   */
  private matchEndTimer: ReturnType<typeof setTimeout> | null = null;

  /** Interval for coalesced live tap-count broadcasts. */
  private liveCountInterval: ReturnType<typeof setInterval> | null = null;

  /** Whether the latest tap counts still need broadcasting. */
  private liveCountsDirty = false;

  /** Resolve function for the current match promise. */
  private matchResolve: (() => void) | null = null;

  /** Extra timers for cleanup. */
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];

  /** Seed for bracket randomization. */
  private bracketSeed: number = 0;

  // ── Round-state snapshot (G03-1 / GX-02 resync) ──────────────────────────
  private syncPhase: TapSyncPhase = "idle";
  private skipReason = "";
  private bracketInitPayload: { totalPlayers: number; totalWaves: number } | null = null;
  private currentHeat: HeatView | null = null;
  private countdownEndsAt = 0;
  private lastResult:
    | { type: "tap_match_result"; payload: MatchResultPayload }
    | { type: "tap_multi_result"; payload: MultiResultPayload }
    | null = null;
  private lastAdvance: { newRound: number } | null = null;
  private championPayload: ChampionPayload | null = null;
  /** Grand-final standings (best first) when the final is a multi heat. */
  private finalStandings: string[] = [];
  /** Display names by session id — a dropped entrant's result still names them. */
  private names = new Map<string, string>();

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // Reset per-game player flags (never scores — GX-06)
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
      p.currentMatchOpponentId = "";
      this.names.set(p.id, p.name);
    }

    // S2/S36: deterministic per-session bracket seed (room code) instead of
    // Date.now(), so bracket draws are reproducible/auditable.
    this.bracketSeed = stringSeed(`${this.seedPrefix}:bracket`);

    // Build the fixed-tree bracket from active player IDs (§3.5). The fixed
    // tree supports 2-20 entrants and emits 3p→2/3p→1 opening heats in the
    // documented bands; tap-speed handles those via `_runMultiMatch`.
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
    if (this.isCancelled()) return;

    if (!bracket || bracket.totalWaves <= 0) {
      // GX-11: fewer than two entrants were left by the time the bracket was
      // built — say so instead of silently jumping to the scoreboard.
      this.skipReason = "Not enough connected players for a bracket (need 2+)";
      this.syncPhase = "skipped";
      this.broadcast("round_skipped", { reason: this.skipReason });
      await this.delay(SKIP_NOTICE_MS);
      if (this.isCancelled()) return;
      this._finish();
      await this.delay(6000);
      return;
    }

    // Broadcast the bracket setup (now the game component is mounted)
    const playerIds = this._activePlayers().map((p) => p.id);
    this.bracketInitPayload = {
      totalPlayers: playerIds.length,
      totalWaves: bracket.totalWaves,
    };
    this.syncPhase = "bracket_init";
    this.broadcast("tap_bracket_init", this.bracketInitPayload);

    // Brief pause to show bracket overview
    await this.delay(BRACKET_INIT_HOLD_MS);
    if (this.isCancelled()) return;

    if (this.hasPracticeRound()) {
      await this._runPracticeBracketRound();
      if (this.isCancelled()) return;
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
        this._announceAdvance(bracket.currentRound + 1);
        await this.delay(BRACKET_ROUND_DELAY_MS);
        if (this.isCancelled()) return;
        continue;
      }

      // Run each pending heat in this wave sequentially.
      for (const heat of pendingHeats) {
        const entrants = [...heat.playerIds].filter((id): id is string => !!id);
        if (entrants.length < 2) {
          // No real contest (shouldn't happen in the fixed tree, but guard).
          heat.status = "complete";
          continue;
        }

        this.room.state.currentRound = waveIndex + 1;
        heat.status = "in_progress";

        if (entrants.length === 2) {
          await this._run1v1Heat(heat, waveIndex, false);
        } else {
          await this._runMultiHeat(heat, waveIndex);
        }
        if (this.isCancelled()) return;

        this.currentMatch = null;
        this.currentMultiMatch = null;

        await this.delay(MATCH_RESULT_DELAY_MS);
        if (this.isCancelled()) return;

        const remainingInWave = currentWave.heats.filter(
          (h: Heat) => h.status !== "complete",
        );
        if (remainingInWave.length > 0) {
          await this.delay(INTER_MATCH_DELAY_MS);
          if (this.isCancelled()) return;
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

      this._announceAdvance(bracket.currentRound + 1);
      await this.delay(BRACKET_ROUND_DELAY_MS);
      if (this.isCancelled()) return;
    }

    // ── Tournament complete ────────────────────────────────────────────────
    const champion = bracket.championId;
    if (champion) {
      this._addScore(champion, CHAMPION_BONUS);

      // Runner-up: the other finalist (1v1 final) or the next-best finisher
      // of a 3-player final.
      const finalWave = bracket.rounds[bracket.totalWaves - 1];
      const finalHeat = finalWave?.heats[0];
      let runnerUp = this.finalStandings.find((id) => id !== champion) ?? "";
      if (!runnerUp && finalHeat) {
        for (const pid of finalHeat.playerIds) {
          if (pid && pid !== champion) { runnerUp = pid; break; }
        }
      }
      if (runnerUp) this._addScore(runnerUp, RUNNER_UP_BONUS);

      this.championPayload = {
        championId: champion,
        championName: this._name(champion),
        runnerUpId: runnerUp,
        runnerUpName: runnerUp ? this._name(runnerUp) : "",
      };
      this.syncPhase = "champion";
      this.broadcast("tap_tournament_complete", this.championPayload);

      // G03-3: the champion screen lives in the in_round game component —
      // hold it before switching to the scoreboard.
      await this.delay(CHAMPION_REVEAL_MS);
      if (this.isCancelled()) return;
    }

    this._finish();
    await this.delay(6000);
  }

  /** Switch to the scoreboard. */
  private _finish(): void {
    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
  }

  private _announceAdvance(newRound: number): void {
    this.lastAdvance = { newRound };
    this.currentHeat = null;
    this.syncPhase = "advance";
    this.broadcast("tap_bracket_round_advance", this.lastAdvance);
  }

  /**
   * Run a 1v1 tap duel (or an unscored practice duel) and resolve the heat
   * via the fixed-tree resolver.
   */
  private async _run1v1Heat(heat: Heat, waveIndex: number, practice: boolean): Promise<void> {
    const matchId = practice ? `practice-${heat.id}` : heat.id;
    this.currentHeat = {
      heatId: heat.id,
      matchId,
      bracketRound: practice ? 0 : waveIndex + 1,
      multi: false,
      advancerCount: 1,
    };
    this.lastResult = null;

    // G03-4: an entrant whose slot was already dropped can't play — walkover.
    if (!practice) {
      const [a, b] = getMatchPlayers(heat);
      const absent = [a, b].filter((id) => !this.room.state.players.has(id));
      if (absent.length > 0) {
        const winnerId = absent.includes(a) ? (absent.includes(b) ? a : b) : a;
        const loserId = winnerId === a ? b : a;
        this._resolve1v1(heat, {
          winnerId,
          loserId,
          winnerTaps: 0,
          loserTaps: 0,
          forfeitedPlayerId: loserId,
        }, matchId, 0);
        return;
      }
    }

    this._setOpponents(heat, true);
    this.syncPhase = "preview";
    this.broadcast("tap_match_start", this._heatStartPayload(this.currentHeat));

    await this.delay(HEAT_PREVIEW_MS);
    if (this.isCancelled()) return;
    this.syncPhase = "countdown";
    this.countdownEndsAt = Date.now() + HEAT_COUNTDOWN_MS;
    this.broadcast("tap_countdown", { seconds: Math.round(HEAT_COUNTDOWN_MS / 1000) });
    await this.delay(HEAT_COUNTDOWN_MS);
    if (this.isCancelled()) return;

    // G03-2: read the entrants NOW — a reconnect during the preview /
    // countdown migrated the heat's ids (GammaRoom rewrites the bracket tree).
    const [p1Id, p2Id] = getMatchPlayers(heat);
    this.syncPhase = "tapping";
    await this._runMatch(matchId, p1Id, p2Id);
    // G03-5: teardown resolves the match promise and nulls currentMatch.
    if (this.isCancelled() || !this.currentMatch) return;

    const cm = this.currentMatch;
    const outcome = this._resolveMatchOutcome(cm);
    if (practice) {
      this._publishMatchResult(this._matchResultPayload(matchId, outcome, cm.durationMs));
    } else {
      this._resolve1v1(heat, outcome, matchId, cm.durationMs);
    }
    this._setOpponents(heat, false);
  }

  /** Record a decided 1v1 heat in the bracket, award points, broadcast. */
  private _resolve1v1(heat: Heat, outcome: MatchOutcome, matchId: string, durationMs: number): void {
    const bracket = this.room.state.bracket;
    // The outcome (taps, forfeit or seeded tiebreak) is final: rank the winner
    // strictly first so the resolver can't pick a different advancer than the
    // one announced (its own tiebreak used to disagree on ties / forfeits).
    const finishers: Finisher[] = [
      { playerId: outcome.winnerId, score: 1 },
      { playerId: outcome.loserId, score: 0 },
    ];
    resolveHeatFixed(bracket, heat.id, finishers);

    const loser = this.room.state.players.get(outcome.loserId);
    if (loser) loser.isEliminated = true;

    this._addScore(outcome.winnerId, MATCH_WIN_POINTS + outcome.winnerTaps * POINTS_PER_TAP);
    this._addScore(outcome.loserId, outcome.loserTaps * POINTS_PER_TAP);

    this._publishMatchResult(this._matchResultPayload(matchId, outcome, durationMs));
  }

  private _matchResultPayload(matchId: string, outcome: MatchOutcome, durationMs: number): MatchResultPayload {
    return {
      matchId,
      winnerId: outcome.winnerId,
      winnerName: this._name(outcome.winnerId),
      loserId: outcome.loserId,
      loserName: this._name(outcome.loserId),
      winnerTaps: outcome.winnerTaps,
      loserTaps: outcome.loserTaps,
      forfeitedPlayerId: outcome.forfeitedPlayerId,
      durationMs,
    };
  }

  private _publishMatchResult(payload: MatchResultPayload): void {
    this.lastResult = { type: "tap_match_result", payload };
    this.syncPhase = "result";
    this.broadcast("tap_match_result", payload);
  }

  /**
   * Run an N-player (3p→2 / 3p→1) tap race and resolve the heat via the
   * fixed-tree resolver. The top `advancerCount` by tap count advance; ties at
   * the cut are broken deterministically by `resolveHeatFixed`'s seeded RNG.
   */
  private async _runMultiHeat(heat: Heat, waveIndex: number): Promise<void> {
    const bracket = this.room.state.bracket;
    this.currentHeat = {
      heatId: heat.id,
      matchId: heat.id,
      bracketRound: waveIndex + 1,
      multi: true,
      advancerCount: heat.advancerCount,
    };
    this.lastResult = null;

    const present = this._heatEntrants(heat).filter((id) => this.room.state.players.has(id));
    if (present.length > heat.advancerCount) {
      this.syncPhase = "preview";
      this.broadcast("tap_multi_start", this._heatStartPayload(this.currentHeat));

      await this.delay(HEAT_PREVIEW_MS);
      if (this.isCancelled()) return;
      this.syncPhase = "countdown";
      this.countdownEndsAt = Date.now() + HEAT_COUNTDOWN_MS;
      this.broadcast("tap_countdown", { seconds: Math.round(HEAT_COUNTDOWN_MS / 1000) });
      await this.delay(HEAT_COUNTDOWN_MS);
      if (this.isCancelled()) return;

      // G03-2: current (possibly migrated) entrant ids.
      this.syncPhase = "tapping";
      await this._runMultiMatch(heat.id, this._heatEntrants(heat), heat.advancerCount);
      if (this.isCancelled() || !this.currentMultiMatch) return;
    } else {
      // G03-4: too few entrants left to contest the cut — walkover.
      this.currentMultiMatch = {
        heatId: heat.id,
        players: this._heatEntrants(heat).map((id) => ({ id, taps: 0, lastTapAt: 0, disconnectedAt: 0 })),
        advancerCount: heat.advancerCount,
        durationMs: 0,
        startedAt: Date.now(),
        ended: true,
      };
    }

    const mm = this.currentMultiMatch;
    // Forfeited / departed entrants rank below everyone who stayed.
    const finishers: Finisher[] = mm.players.map((pl) => ({
      playerId: pl.id,
      score: this._multiForfeited(pl) ? -1 : pl.taps,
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

    const standings = mm.players
      .map((pl) => ({ playerId: pl.id, taps: pl.taps }))
      .sort((a, b) => {
        const ra = advancing.has(a.playerId) ? 0 : 1;
        const rb = advancing.has(b.playerId) ? 0 : 1;
        return ra - rb || b.taps - a.taps;
      });
    if (!heat.nextHeatId) {
      // Grand final: champion first, then the next-best finisher.
      const champion = heat.advancingIds[0] ?? "";
      this.finalStandings = [champion, ...standings.map((s) => s.playerId).filter((id) => id !== champion)];
    }

    const payload: MultiResultPayload = {
      matchId: heat.id,
      advancingIds: heat.advancingIds.filter((id): id is string => typeof id === "string"),
      standings,
    };
    this.lastResult = { type: "tap_multi_result", payload };
    this.syncPhase = "result";
    this.broadcast("tap_multi_result", payload);
  }

  /**
   * Run an N-player tap race. Resolves when the timer expires, or early once
   * forfeits leave no more than `advancerCount` contenders.
   */
  private async _runMultiMatch(heatId: string, playerIds: string[], advancerCount = 1): Promise<void> {
    const durationRng = seededRng(stringSeed(`${this.seedPrefix}:${heatId}:duration`));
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
      advancerCount,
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
      this.matchEndTimer = setTimeout(() => this._endMultiMatch(), durationMs);
    });
  }

  private _multiMatchTimerTick(): void {
    const mm = this.currentMultiMatch;
    if (!mm || mm.ended) return;
    for (const pl of mm.players) {
      const p = this.room.state.players.get(pl.id);
      if (!p || !p.isConnected) {
        if (pl.disconnectedAt === 0) pl.disconnectedAt = Date.now();
      } else {
        pl.disconnectedAt = 0;
      }
    }
    const contenders = mm.players.filter((pl) => !this._multiForfeited(pl)).length;
    if (contenders <= mm.advancerCount) {
      this._endMultiMatch();
      return;
    }
    if (Date.now() >= mm.startedAt + mm.durationMs) this._endMultiMatch();
  }

  private _multiForfeited(pl: MultiPlayer): boolean {
    return !this.room.state.players.has(pl.id) || this._disconnectExceededGrace(pl.disconnectedAt);
  }

  private _endMultiMatch(): void {
    const mm = this.currentMultiMatch;
    if (!mm || mm.ended) return;
    mm.ended = true;
    this._clearMatchIntervals();
    this.broadcast("tap_match_end", this._multiCountPayload(mm));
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
    this.broadcast("tap_counts", this._multiCountPayload(mm));
  }

  /**
   * runRound() is required by the abstract class but we don't use it —
   * our bracket loop handles everything in runRounds().
   */
  protected override async runRound(_round: number): Promise<void> {
    // Not used — bracket loop drives matches directly
  }

  protected override scoreRound(_round: number): void {
    // Not used — scores are applied as each heat resolves
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    if ((data as { action?: unknown }).action !== "tap") return;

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
    // Null the match state first, then resolve the pending match promise so
    // an aborted match doesn't leave the async runner hung; the runner checks
    // isCancelled() before touching the (now null) match (G03-5).
    const resolve = this.matchResolve;
    this.currentMatch = null;
    this.currentMultiMatch = null;
    this.matchResolve = null;
    this.syncPhase = "idle";
    resolve?.();
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    const swap = (id: string) => (id === oldId ? newId : id);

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

    // GX-08: cached snapshots replayed by sendRoundStateSync.
    if (this.lastResult?.type === "tap_match_result") {
      const r = this.lastResult.payload;
      r.winnerId = swap(r.winnerId);
      r.loserId = swap(r.loserId);
      r.forfeitedPlayerId = swap(r.forfeitedPlayerId);
    } else if (this.lastResult?.type === "tap_multi_result") {
      const r = this.lastResult.payload;
      r.advancingIds = r.advancingIds.map(swap);
      for (const s of r.standings) s.playerId = swap(s.playerId);
    }
    if (this.championPayload) {
      this.championPayload.championId = swap(this.championPayload.championId);
      this.championPayload.runnerUpId = swap(this.championPayload.runnerUpId);
    }
    this.finalStandings = this.finalStandings.map(swap);
    const name = this.names.get(oldId);
    if (name !== undefined) {
      this.names.delete(oldId);
      this.names.set(newId, name);
    }

    // GammaRoom already rewrote the replicated bracket tree (SRV-18); this is
    // a no-op safety net for direct callers. The phone re-requests the round
    // state once its game component remounts (G03-1) — pushing it from here
    // arrived before the new client registered its handlers.
    this._replaceBracketPlayerId(oldId, newId);
  }

  /**
   * G03-4: a heat entrant whose slot was removed (grace expired / left)
   * forfeits immediately instead of the match running out its timer.
   */
  override onPlayerDropped(sessionId: string): void {
    const cm = this.currentMatch;
    if (cm && !cm.ended) {
      const forfeitAt = Date.now() - DISCONNECT_FORFEIT_MS;
      if (cm.player1Id === sessionId) cm.player1DisconnectedAt = forfeitAt;
      if (cm.player2Id === sessionId) cm.player2DisconnectedAt = forfeitAt;
      if (cm.player1Id === sessionId || cm.player2Id === sessionId) this._endMatch();
    }
    const mm = this.currentMultiMatch;
    if (mm && !mm.ended) {
      const pl = mm.players.find((p) => p.id === sessionId);
      if (pl) {
        pl.disconnectedAt = Date.now() - DISCONNECT_FORFEIT_MS;
        const contenders = mm.players.filter((p) => p !== pl && !this._disconnectExceededGrace(p.disconnectedAt)).length;
        if (contenders <= mm.advancerCount) this._endMultiMatch();
      }
    }
  }

  /**
   * G03-1 / GX-02: idempotent snapshot of the bracket's current sub-phase for
   * a phone whose game component remounted, or a TV that (re)joined.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.syncPhase === "idle") return;
    const out = (type: string, payload: unknown) => client.send(type, payload);
    const isDisplay = this.isViewScreenClient(client);

    if (this.syncPhase === "skipped") {
      out("round_skipped", { reason: this.skipReason });
      return;
    }
    if (this.bracketInitPayload) out("tap_bracket_init", this.bracketInitPayload);

    switch (this.syncPhase) {
      case "bracket_init":
        return;
      case "advance":
        if (this.lastAdvance) out("tap_bracket_round_advance", this.lastAdvance);
        return;
      case "champion":
        if (this.championPayload) out("tap_tournament_complete", this.championPayload);
        return;
    }

    const view = this.currentHeat;
    if (!view) return;
    out(view.multi ? "tap_multi_start" : "tap_match_start", this._heatStartPayload(view));

    if (this.syncPhase === "countdown") {
      const seconds = Math.ceil((this.countdownEndsAt - Date.now()) / 1000);
      if (seconds > 0) out("tap_countdown", { seconds });
      return;
    }

    if (this.syncPhase === "tapping") {
      const cm = this.currentMatch;
      const mm = this.currentMultiMatch;
      if (!view.multi && cm && !cm.ended) {
        const endsAt = cm.startedAt + cm.durationMs;
        const isEntrant = client.sessionId === cm.player1Id || client.sessionId === cm.player2Id;
        if (!isDisplay && isEntrant) {
          out("tap_go", { durationMs: cm.durationMs, endsAt });
          out("tap_confirmed", {
            tapCount: client.sessionId === cm.player1Id ? cm.player1Taps : cm.player2Taps,
          });
        }
        out("tap_match_timer_start", { matchId: cm.matchId, durationMs: cm.durationMs, endsAt });
        out("tap_counts", this._tapCountPayload(cm));
      } else if (view.multi && mm && !mm.ended) {
        const endsAt = mm.startedAt + mm.durationMs;
        const me = mm.players.find((p) => p.id === client.sessionId);
        if (!isDisplay && me) {
          out("tap_go", { durationMs: mm.durationMs, endsAt });
          out("tap_confirmed", { tapCount: me.taps });
        }
        out("tap_match_timer_start", { matchId: mm.heatId, durationMs: mm.durationMs, endsAt });
        out("tap_counts", this._multiCountPayload(mm));
      }
      return;
    }

    if (this.syncPhase === "result" && this.lastResult) {
      out(this.lastResult.type, this.lastResult.payload);
    }
  }

  // ── Match runner ──────────────────────────────────────────────────────────

  /**
   * Run a single 1v1 match. Resolves when the timer expires or a player
   * forfeits.
   */
  private async _runMatch(
    matchId: string,
    player1Id: string,
    player2Id: string,
  ): Promise<void> {
    // Random duration between 5–20 seconds
    const durationRng = seededRng(stringSeed(`${this.seedPrefix}:${matchId}:duration`));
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

    // Wait for match to end (timer or forfeit)
    await new Promise<void>((resolve) => {
      this.matchResolve = resolve;

      // Set the main timeout
      this.matchEndTimer = setTimeout(() => this._endMatch(), durationMs);
    });
  }

  /** Periodic monitor tick — checks for disconnect forfeits and time expiry. */
  private _matchTimerTick(): void {
    const cm = this.currentMatch;
    if (!cm || cm.ended) return;

    // Track how long each entrant has been away (a dropped slot counts too).
    const p1 = this.room.state.players.get(cm.player1Id);
    const p2 = this.room.state.players.get(cm.player2Id);

    if (!p1 || !p1.isConnected) {
      if (cm.player1DisconnectedAt === 0) {
        cm.player1DisconnectedAt = Date.now();
      }
    } else {
      cm.player1DisconnectedAt = 0;
    }
    if (!p2 || !p2.isConnected) {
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

  /**
   * G03-3: apply points as soon as they're earned so the TV standings and
   * phones show live scores through the tournament (they read 0 until the
   * very end before). Practice duels never call this.
   */
  private _addScore(playerId: string, points: number): void {
    if (points === 0) return;
    const player = this.room.state.players.get(playerId);
    if (player) player.score += points;
  }

  private _disconnectExceededGrace(disconnectedAt: number): boolean {
    return disconnectedAt > 0 && Date.now() - disconnectedAt >= DISCONNECT_FORFEIT_MS;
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
      await this._run1v1Heat(practiceHeats[index], 0, true);
      this.currentMatch = null;
      if (this.isCancelled()) return;

      await this.delay(MATCH_RESULT_DELAY_MS);
      if (this.isCancelled()) return;

      if (index < practiceHeats.length - 1) {
        await this.delay(INTER_MATCH_DELAY_MS);
        if (this.isCancelled()) return;
      }
    }
    this.currentHeat = null;
    this.lastResult = null;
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

    const tiebreakRng = seededRng(stringSeed(`${this.seedPrefix}:${cm.matchId}:tiebreak`));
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
    if (!bracket) return;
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

  // ── Utilities ─────────────────────────────────────────────────────────────

  /** Return connected, non-eliminated players. */
  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  private _name(id: string): string {
    return this.room.state.players.get(id)?.name ?? this.names.get(id) ?? "Unknown";
  }

  private _heatEntrants(heat: Heat): string[] {
    return [...heat.playerIds].filter((id): id is string => !!id);
  }

  /** Set (or clear) the 1v1 opponent ids for a heat's current entrants. */
  private _setOpponents(heat: Heat, active: boolean): void {
    const [a, b] = getMatchPlayers(heat);
    const pa = this.room.state.players.get(a);
    const pb = this.room.state.players.get(b);
    if (pa) pa.currentMatchOpponentId = active ? b : "";
    if (pb) pb.currentMatchOpponentId = active ? a : "";
  }

  /** `tap_match_start` / `tap_multi_start` payload from the heat's CURRENT ids. */
  private _heatStartPayload(view: HeatView) {
    const heat = findHeat(this.room.state.bracket, view.heatId);
    if (view.multi) {
      const ids = heat ? this._heatEntrants(heat) : this.currentMultiMatch?.players.map((p) => p.id) ?? [];
      return {
        matchId: view.matchId,
        playerIds: ids,
        playerNames: ids.map((id) => this._name(id)),
        advancerCount: view.advancerCount,
        bracketRound: view.bracketRound,
      };
    }
    const [player1Id, player2Id] = heat
      ? getMatchPlayers(heat)
      : [this.currentMatch?.player1Id ?? "", this.currentMatch?.player2Id ?? ""];
    return {
      matchId: view.matchId,
      player1Id,
      player1Name: this._name(player1Id),
      player2Id,
      player2Name: this._name(player2Id),
      bracketRound: view.bracketRound,
    };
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

  private _multiCountPayload(mm: MultiMatchState) {
    return {
      matchId: mm.heatId,
      players: mm.players.map((pl) => ({ playerId: pl.id, taps: pl.taps })),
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

  /** Clear all live-match intervals. */
  private _clearMatchIntervals(): void {
    if (this.matchEndTimer) {
      clearTimeout(this.matchEndTimer);
      this.matchEndTimer = null;
    }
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
