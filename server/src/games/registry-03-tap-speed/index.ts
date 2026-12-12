/**
 * server/src/games/registry-03-tap-speed/index.ts
 *
 * "Tap Speed" — a fixed-tree bracket of rapid-tapping heats.
 *
 * Game Rules
 * ──────────
 * - Players are seeded into a fixed left/right tree (docs/tournament-bracket-
 *   design.md): mostly 1v1 heats, plus 3-player opening heats ("top 2 go
 *   through" / "winner only") where the player count needs them.
 * - Every heat of a wave runs AT THE SAME TIME (design Core rule 2): one wave
 *   preview, one shared countdown, one seeded 5–20 s tapping window for the
 *   whole wave. The next wave starts only once every heat in it is decided.
 * - Players tap as fast as possible during the window; the most taps in a
 *   heat advance (a seeded coin flip settles exact ties).
 * - A player disconnected for DISCONNECT_FORFEIT_MS mid-heat (or whose slot is
 *   dropped) forfeits; a heat whose entrants already left is a walkover.
 * - The optional practice round plays every opening heat (3-player heats
 *   included) as an unscored warm-up.
 *
 * Scoring (applied as each heat resolves, so standings are live)
 * ───────
 * - Each heat won:                               +100
 * - Tap speed: 10 points per tap-per-second       (≈80 for 8 taps/s), so a
 *   long random timer no longer outscores a fast thumb (review P7)
 * - Champion bonus:                              +500
 * - Runner-up bonus:                             +200
 *
 * Anti-cheat
 * ──────────
 * - Minimum 25ms between taps (debounce) — anything faster is ignored.
 *
 * Messages (server → clients)
 * ───────────────────────────
 *   tap_bracket_init    { totalPlayers, totalWaves }
 *   tap_wave_start      TapWaveStartPayload        (every heat of the wave)
 *   tap_countdown       { seconds }                (shared)
 *   tap_go              { matchId, durationMs, endsAt }   → entrants only
 *   tap_timer_start     { durationMs, endsAt, matchIds }
 *   tap_confirmed       { matchId, tapCount }      → the tapper
 *   tap_counts          { heats: [{ matchId, players: [{ playerId, taps }] }] }
 *   tap_heat_result     TapHeatResultPayload       (one per heat, as it ends)
 *   tap_bracket_round_advance { newRound }
 *   tap_tournament_complete   { championId, championName, runnerUpId, runnerUpName }
 *   round_skipped       { reason }
 *
 * Lifecycle override
 * ──────────────────
 * This game overrides runRounds() entirely to drive the bracket loop instead
 * of the default N-round loop from BaseGame. It does not use
 * BaseGame.runBracketWaves: that runner flips the room phase to "countdown"
 * between waves, which would unmount the game component mid-bracket.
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

/** Minimum tapping window per wave (ms). */
const MIN_MATCH_DURATION_MS = 5_000;

/** Maximum tapping window per wave (ms). */
const MAX_MATCH_DURATION_MS = 20_000;

/** Minimum interval between accepted taps from one player (ms). */
const TAP_DEBOUNCE_MS = 25;

/** How often to check forfeits / expiry during a live wave (ms). */
const MATCH_MONITOR_TICK_MS = 250;

/** Maximum cadence for broadcasting live tap counts (ms). */
const LIVE_COUNT_BROADCAST_INTERVAL_MS = 100;

/** Bracket overview hold before the first wave (ms). */
const BRACKET_INIT_HOLD_MS = 3_000;

/** Wave preview (every heat's line-up) before the countdown (ms). */
const WAVE_PREVIEW_MS = 2_500;

/** Shared countdown before tapping starts (ms). */
const HEAT_COUNTDOWN_MS = 3_000;

/** Results on screen once every heat of a wave is decided (ms). */
const WAVE_RESULT_HOLD_MS = 4_500;

/** Bracket view between waves (ms). */
const BRACKET_ROUND_DELAY_MS = 4_000;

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

/** Points for winning (advancing from) a heat. */
const MATCH_WIN_POINTS = 100;

/** Speed points: this many per tap-per-second over the heat (P7). */
const SPEED_POINTS_PER_TAP_PER_SEC = 10;

/** Bonus for the tournament champion. */
const CHAMPION_BONUS = 500;

/** Bonus for the runner-up. */
const RUNNER_UP_BONUS = 200;

// ── Types ─────────────────────────────────────────────────────────────────────

interface HeatEntrant {
  id: string;
  taps: number;
  lastTapAt: number;
  disconnectedAt: number;
}

/** One heat being tapped right now (all heats of a wave are live together). */
interface LiveHeat {
  heatId: string;
  /** `heatId`, or `practice-<heatId>` for the warm-up. */
  matchId: string;
  practice: boolean;
  advancerCount: number;
  isFinal: boolean;
  players: HeatEntrant[];
  startedAt: number;
  durationMs: number;
  endedAt: number;
  ended: boolean;
}

export interface TapHeatInfo {
  matchId: string;
  heatId: string;
  side: "left" | "right" | "center";
  playerIds: string[];
  playerNames: string[];
  advancerCount: number;
  isFinal: boolean;
}

export interface TapWaveStartPayload {
  /** 1-based round number; 0 for the practice wave. */
  wave: number;
  totalWaves: number;
  practice: boolean;
  heats: TapHeatInfo[];
  /** Players still in the bracket who have no heat this wave (they wait). */
  byeIds: string[];
}

export interface TapHeatStanding {
  playerId: string;
  name: string;
  taps: number;
  advanced: boolean;
  forfeited: boolean;
}

export interface TapHeatResultPayload {
  matchId: string;
  heatId: string;
  wave: number;
  practice: boolean;
  isFinal: boolean;
  advancerCount: number;
  /** Who goes through (practice: the fastest, for display only). */
  advancingIds: string[];
  /** Best first. */
  standings: TapHeatStanding[];
  /** How long the heat was actually tapped (shorter when a forfeit ended it). */
  durationMs: number;
  /** Decided without tapping: the other entrant(s) had already left. */
  walkover: boolean;
}

interface ChampionPayload {
  championId: string;
  championName: string;
  runnerUpId: string;
  runnerUpName: string;
}

interface WaveMeta {
  waveIndex: number;
  /** 1-based round number; 0 for practice. */
  wave: number;
  practice: boolean;
  heatIds: string[];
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

/** Speed points for `taps` over `elapsedMs` (0 for an untapped walkover). */
export function tapSpeedPoints(taps: number, elapsedMs: number): number {
  if (taps <= 0 || elapsedMs <= 0) return 0;
  return Math.round((SPEED_POINTS_PER_TAP_PER_SEC * taps) / Math.max(1, elapsedMs / 1000));
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class TapSpeedGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = true;
  static override bracketCapable = true;
  /** 1v1 + 3p tap heats need at least 2 entrants; advertised max is 16. */
  static override minPlayers = 2;
  static override maxPlayers = 16;
  static override defaultRoundCount = 1; // bracket-driven, not round-driven
  static override minRounds = 1;
  static override maxRounds = 1;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  /** Every heat of the current wave while it is being tapped. */
  private liveHeats: LiveHeat[] = [];

  /** Interval for disconnect / timeout checks during a live wave. */
  private matchMonitorInterval: ReturnType<typeof setInterval> | null = null;
  /**
   * The current wave's end-of-time fallback. Cleared whenever a wave ends:
   * left armed after an early end it would fire during the NEXT wave.
   */
  private matchEndTimer: ReturnType<typeof setTimeout> | null = null;

  /** Interval for coalesced live tap-count broadcasts. */
  private liveCountInterval: ReturnType<typeof setInterval> | null = null;

  /** Whether the latest tap counts still need broadcasting. */
  private liveCountsDirty = false;

  /** Resolve function for the current wave's tapping promise. */
  private waveResolve: (() => void) | null = null;

  /** Seed for bracket randomization. */
  private bracketSeed: number = 0;

  // ── Round-state snapshot (G03-1 / GX-02 resync) ──────────────────────────
  private syncPhase: TapSyncPhase = "idle";
  private skipReason = "";
  private bracketInitPayload: { totalPlayers: number; totalWaves: number } | null = null;
  private waveMeta: WaveMeta | null = null;
  private countdownEndsAt = 0;
  private waveTimer: { durationMs: number; endsAt: number } | null = null;
  /** Results published this wave, by match id (replayed on resync). */
  private waveResults = new Map<string, TapHeatResultPayload>();
  private lastAdvance: { newRound: number } | null = null;
  private championPayload: ChampionPayload | null = null;
  /** Grand-final standings (best first). */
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

    // S2/S36: deterministic per-session bracket seed instead of Date.now(),
    // so bracket draws are reproducible/auditable.
    this.bracketSeed = stringSeed(`${this.seedPrefix}:bracket`);

    // Build the fixed-tree bracket from active player IDs (§3.5).
    const playerIds = this._activePlayers().map((p) => p.id);
    if (playerIds.length >= 2) {
      this.room.state.bracket = buildFixedBracket(playerIds, this.bracketSeed);
    }
  }

  /**
   * Override runRounds entirely — we drive the bracket loop instead of
   * the default round-count loop from BaseGame.
   */
  protected override async runRounds(): Promise<void> {
    const bracket = this.room.state.bracket;

    // The whole bracket stays in "in_round" so the game component is never
    // unmounted/remounted by phase switches; it runs its own sub-phases.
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

    const playerIds = this._activePlayers().map((p) => p.id);
    this.bracketInitPayload = {
      totalPlayers: playerIds.length,
      totalWaves: bracket.totalWaves,
    };
    this.syncPhase = "bracket_init";
    this.broadcast("tap_bracket_init", this.bracketInitPayload);

    await this.delay(BRACKET_INIT_HOLD_MS);
    if (this.isCancelled()) return;

    if (this.hasPracticeRound()) {
      await this._runPracticeWave();
      if (this.isCancelled()) return;
    }

    while (bracket.currentRound < bracket.totalWaves) {
      const waveIndex = bracket.currentRound;
      const currentWave = bracket.rounds[waveIndex];
      if (!currentWave) break;

      const pendingHeats = currentWave.heats.filter((h: Heat) => h.status !== "complete");
      if (pendingHeats.length > 0) {
        await this._runWave(waveIndex, pendingHeats, false);
        if (this.isCancelled()) return;
        await this.delay(WAVE_RESULT_HOLD_MS);
        if (this.isCancelled()) return;
      }

      // Wave fully resolved → advance the fixed tree. Defensive: never let an
      // unresolved heat wedge the bracket.
      if (!isWaveComplete(bracket, waveIndex)) {
        for (const h of currentWave.heats) {
          if (h.status !== "complete") {
            h.status = "complete";
            h.advancingIds.clear();
          }
        }
      }
      advanceWave(bracket);
      if (bracket.championId || waveIndex >= bracket.totalWaves - 1) break;
      // An empty wave never counts as complete: step past it explicitly.
      if (bracket.currentRound === waveIndex) bracket.currentRound = waveIndex + 1;

      this._announceAdvance(bracket.currentRound + 1);
      await this.delay(BRACKET_ROUND_DELAY_MS);
      if (this.isCancelled()) return;
    }

    // ── Tournament complete ────────────────────────────────────────────────
    const champion = bracket.championId;
    if (champion) {
      this._addScore(champion, CHAMPION_BONUS);

      let runnerUp = this.finalStandings.find((id) => id !== champion) ?? "";
      if (!runnerUp) {
        const finalHeat = bracket.rounds[bracket.totalWaves - 1]?.heats[0];
        for (const pid of finalHeat?.playerIds ?? []) {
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
      this.waveMeta = null;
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
    this.waveMeta = null;
    this.waveResults.clear();
    this.syncPhase = "advance";
    this.broadcast("tap_bracket_round_advance", this.lastAdvance);
  }

  /**
   * P3/P6: the warm-up plays every opening heat at once — 3-player heats as a
   * 3-way race, so nobody sits it out. Nothing is scored or resolved.
   */
  private async _runPracticeWave(): Promise<void> {
    const opening = this.room.state.bracket.rounds[0];
    const heats = (opening?.heats ?? []).filter((h: Heat) => this._heatEntrants(h).length >= 2);
    if (heats.length === 0) return;

    this.room.state.isPracticeRound = true;
    this.room.state.currentRound = 0;
    await this._runWave(0, heats, true);
    if (this.isCancelled()) return;
    await this.delay(WAVE_RESULT_HOLD_MS);
    if (this.isCancelled()) return;
    this.room.state.isPracticeRound = false;
    this.waveMeta = null;
    this.waveResults.clear();
  }

  /**
   * P1: run every heat of a wave at the same time — one preview, one shared
   * countdown, one tapping window — and resolve each heat as it ends.
   * Resolves once every heat of the wave is decided.
   */
  private async _runWave(waveIndex: number, heats: Heat[], practice: boolean): Promise<void> {
    const wave = practice ? 0 : waveIndex + 1;
    if (!practice) this.room.state.currentRound = wave;
    this.waveResults.clear();
    this.liveHeats = [];
    this.waveTimer = null;
    this.waveMeta = { waveIndex, wave, practice, heatIds: heats.map((h) => h.id) };

    // RES-02: a player who dropped out and came back holds their place in a
    // heat not yet played again (GammaRoom rewrote it to their new id); let
    // them play it. This loop runs its own waves, so BaseGame's bracket
    // runner never does this here.
    for (const h of heats) {
      for (const id of this._heatEntrants(h)) {
        const p = this.room.state.players.get(id);
        if (p?.sittingOut) p.sittingOut = false;
      }
    }

    // G03-4: a heat whose rivals' slots were already dropped can't be played.
    const walkovers: Heat[] = [];
    const contested: Heat[] = [];
    for (const h of heats) {
      if (!practice) h.status = "in_progress";
      const present = this._heatEntrants(h).filter((id) => this.room.state.players.has(id));
      if (!practice && present.length <= h.advancerCount) walkovers.push(h);
      else contested.push(h);
    }

    this.syncPhase = "preview";
    this.broadcast("tap_wave_start", this._waveStartPayload());
    for (const h of walkovers) this._resolveWalkover(h, wave);
    if (contested.length === 0) return;
    for (const h of contested) this._setOpponents(h, true);

    await this.delay(WAVE_PREVIEW_MS);
    if (this.isCancelled()) return;
    this.syncPhase = "countdown";
    this.countdownEndsAt = Date.now() + HEAT_COUNTDOWN_MS;
    this.broadcast("tap_countdown", { seconds: Math.round(HEAT_COUNTDOWN_MS / 1000) });
    await this.delay(HEAT_COUNTDOWN_MS);
    if (this.isCancelled()) return;

    // G03-2: read the entrants NOW — a reconnect during the preview /
    // countdown migrated the heat's ids (GammaRoom rewrites the bracket tree).
    // Every heat shares one seeded window so the whole wave ends together.
    const durationMs = this._waveDurationMs(waveIndex, practice);
    const now = Date.now();
    const endsAt = now + durationMs;
    this.liveHeats = contested.map((h) => ({
      heatId: h.id,
      matchId: practice ? `practice-${h.id}` : h.id,
      practice,
      advancerCount: h.advancerCount,
      isFinal: !h.nextHeatId,
      players: this._heatEntrants(h).map((id) => ({ id, taps: 0, lastTapAt: 0, disconnectedAt: 0 })),
      startedAt: now,
      durationMs,
      endedAt: 0,
      ended: false,
    }));
    this.waveTimer = { durationMs, endsAt };
    this.room.state.roundDurationSecs = Math.ceil(durationMs / 1000);
    this.syncPhase = "tapping";

    for (const lh of this.liveHeats) {
      for (const pl of lh.players) this.send(pl.id, "tap_go", { matchId: lh.matchId, durationMs, endsAt });
    }
    this.broadcast("tap_timer_start", {
      durationMs,
      endsAt,
      matchIds: this.liveHeats.map((lh) => lh.matchId),
    });

    // One light-weight monitor for disconnect / timeout checks and one
    // coalesced count broadcaster for every live heat.
    this.liveCountsDirty = false;
    this.matchMonitorInterval = setInterval(() => this._waveMonitorTick(), MATCH_MONITOR_TICK_MS);
    this.liveCountInterval = setInterval(() => this._flushLiveCountBroadcast(), LIVE_COUNT_BROADCAST_INTERVAL_MS);

    await new Promise<void>((resolve) => {
      this.waveResolve = resolve;
      this.matchEndTimer = setTimeout(() => this._endAllHeats(), durationMs);
    });
    // G03-5: teardown resolves the promise — touch nothing after it.
    if (this.isCancelled()) return;

    for (const h of contested) this._setOpponents(h, false);
    this.syncPhase = "result";
  }

  /** The wave's seeded 5–20 s window (shared by all its heats). */
  private _waveDurationMs(waveIndex: number, practice: boolean): number {
    const key = practice ? "practice" : `wave${waveIndex}`;
    const rng = seededRng(stringSeed(`${this.seedPrefix}:${key}:duration`));
    return MIN_MATCH_DURATION_MS + Math.floor(rng() * (MAX_MATCH_DURATION_MS - MIN_MATCH_DURATION_MS + 1));
  }

  /** Periodic monitor — forfeits per heat, and time expiry as a fallback. */
  private _waveMonitorTick(): void {
    const now = Date.now();
    for (const lh of this.liveHeats) {
      if (lh.ended) continue;
      for (const pl of lh.players) {
        const p = this.room.state.players.get(pl.id);
        if (!p || !p.isConnected) {
          if (pl.disconnectedAt === 0) pl.disconnectedAt = now;
        } else {
          pl.disconnectedAt = 0;
        }
      }
      const contenders = lh.players.filter((pl) => !this._forfeited(pl)).length;
      if (contenders <= lh.advancerCount || now >= lh.startedAt + lh.durationMs) {
        this._endHeat(lh);
      }
    }
  }

  private _forfeited(pl: HeatEntrant): boolean {
    return !this.room.state.players.has(pl.id) || this._disconnectExceededGrace(pl.disconnectedAt);
  }

  /** End every heat still running (the wave's timer ran out). */
  private _endAllHeats(): void {
    for (const lh of [...this.liveHeats]) this._endHeat(lh);
  }

  /** End one heat, publish its result, and finish the wave once all are done. */
  private _endHeat(lh: LiveHeat): void {
    if (lh.ended) return;
    lh.ended = true;
    lh.endedAt = Date.now();
    this._resolveLiveHeat(lh);
    if (this.liveHeats.every((h) => h.ended)) this._finishWave();
  }

  private _finishWave(): void {
    this._clearMatchIntervals();
    const resolve = this.waveResolve;
    this.waveResolve = null;
    resolve?.();
  }

  /**
   * Rank a heat: forfeits last, then most taps, then a seeded coin flip for
   * exact ties. The order is final — it is handed to the resolver with strictly
   * decreasing scores so the bracket advances exactly who was announced.
   */
  private _rankHeat(lh: LiveHeat): { pl: HeatEntrant; forfeited: boolean }[] {
    const rng = seededRng(stringSeed(`${this.seedPrefix}:${lh.matchId}:tiebreak`));
    const tie = new Map(lh.players.map((pl) => [pl, rng()] as const));
    return lh.players
      .map((pl) => ({ pl, forfeited: this._forfeited(pl) }))
      .sort((a, b) =>
        Number(a.forfeited) - Number(b.forfeited) ||
        b.pl.taps - a.pl.taps ||
        (tie.get(a.pl) ?? 0) - (tie.get(b.pl) ?? 0),
      );
  }

  /** Resolve a tapped heat: bracket, scores, eliminations, broadcast. */
  private _resolveLiveHeat(lh: LiveHeat): void {
    const ranked = this._rankHeat(lh);
    const elapsedMs = Math.max(0, Math.min(lh.durationMs, lh.endedAt - lh.startedAt));
    let advancing: string[];

    if (lh.practice) {
      advancing = ranked.slice(0, lh.advancerCount).map((r) => r.pl.id);
    } else {
      const bracket = this.room.state.bracket;
      const finishers: Finisher[] = ranked.map((r, i) => ({ playerId: r.pl.id, score: ranked.length - i }));
      resolveHeatFixed(bracket, lh.heatId, finishers);
      const heat = findHeat(bracket, lh.heatId);
      advancing = heat
        ? [...heat.advancingIds].filter((id): id is string => !!id)
        : ranked.slice(0, lh.advancerCount).map((r) => r.pl.id);

      for (const r of ranked) {
        const won = advancing.includes(r.pl.id);
        this._addScore(r.pl.id, tapSpeedPoints(r.pl.taps, elapsedMs) + (won ? MATCH_WIN_POINTS : 0));
        if (!won) {
          const p = this.room.state.players.get(r.pl.id);
          if (p) p.isEliminated = true;
        }
      }
      if (lh.isFinal) this.finalStandings = ranked.map((r) => r.pl.id);
    }

    this._publishResult({
      matchId: lh.matchId,
      heatId: lh.heatId,
      wave: this.waveMeta?.wave ?? 0,
      practice: lh.practice,
      isFinal: lh.isFinal,
      advancerCount: lh.advancerCount,
      advancingIds: advancing,
      standings: ranked.map((r) => ({
        playerId: r.pl.id,
        name: this._name(r.pl.id),
        taps: r.pl.taps,
        advanced: advancing.includes(r.pl.id),
        forfeited: r.forfeited,
      })),
      durationMs: elapsedMs,
      walkover: false,
    });
  }

  /** G03-4: entrants already gone when the wave starts — the rest go through. */
  private _resolveWalkover(heat: Heat, wave: number): void {
    const bracket = this.room.state.bracket;
    const entrants = this._heatEntrants(heat);
    const present = entrants.filter((id) => this.room.state.players.has(id));
    const ordered = [...present, ...entrants.filter((id) => !present.includes(id))];
    resolveHeatFixed(bracket, heat.id, ordered.map((id, i) => ({ playerId: id, score: ordered.length - i })));
    const advancing = [...heat.advancingIds].filter((id): id is string => !!id);
    for (const id of ordered) {
      if (advancing.includes(id)) {
        this._addScore(id, MATCH_WIN_POINTS);
      } else {
        const p = this.room.state.players.get(id);
        if (p) p.isEliminated = true;
      }
    }
    if (!heat.nextHeatId) this.finalStandings = ordered;

    this._publishResult({
      matchId: heat.id,
      heatId: heat.id,
      wave,
      practice: false,
      isFinal: !heat.nextHeatId,
      advancerCount: heat.advancerCount,
      advancingIds: advancing,
      standings: ordered.map((id) => ({
        playerId: id,
        name: this._name(id),
        taps: 0,
        advanced: advancing.includes(id),
        forfeited: !present.includes(id),
      })),
      durationMs: 0,
      walkover: true,
    });
  }

  private _publishResult(payload: TapHeatResultPayload): void {
    this.waveResults.set(payload.matchId, payload);
    this.broadcast("tap_heat_result", payload);
  }

  /**
   * runRound() is required by the abstract class but we don't use it —
   * our bracket loop handles everything in runRounds().
   */
  protected override async runRound(_round: number): Promise<void> {
    // Not used — bracket loop drives the waves directly
  }

  protected override scoreRound(_round: number): void {
    // Not used — scores are applied as each heat resolves
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    if ((data as { action?: unknown }).action !== "tap") return;

    const now = Date.now();
    const sessionId = client.sessionId;
    for (const lh of this.liveHeats) {
      if (lh.ended) continue;
      const pl = lh.players.find((p) => p.id === sessionId);
      if (!pl) continue;
      // A tap that lands after the window (before the timer callback runs).
      if (now >= lh.startedAt + lh.durationMs) return;
      if (now - pl.lastTapAt < TAP_DEBOUNCE_MS) return;
      pl.taps++;
      pl.lastTapAt = now;
      this.send(sessionId, "tap_confirmed", { matchId: lh.matchId, tapCount: pl.taps });
      this.liveCountsDirty = true;
      return;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearMatchIntervals();
    // Drop the live heats first, then resolve the pending wave promise so an
    // aborted wave doesn't leave the async runner hung; the runner checks
    // isCancelled() before touching anything (G03-5).
    const resolve = this.waveResolve;
    this.liveHeats = [];
    this.waveResolve = null;
    this.syncPhase = "idle";
    resolve?.();
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    const swap = (id: string) => (id === oldId ? newId : id);

    for (const lh of this.liveHeats) {
      for (const pl of lh.players) {
        if (pl.id === oldId) {
          pl.id = newId;
          pl.disconnectedAt = 0;
        }
      }
    }

    // GX-08: cached snapshots replayed by sendRoundStateSync.
    for (const r of this.waveResults.values()) {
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
    // state once its game component remounts (G03-1).
    this._replaceBracketPlayerId(oldId, newId);
  }

  /**
   * RES-02: a player who dropped out came back under a new session id.
   * GammaRoom already gave their heats not yet played the new id (`_runWave`
   * lets them play); keep their name for results shown after a later drop.
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    const name = this.names.get(previousId);
    if (name !== undefined) this.names.set(newId, name);
  }

  /**
   * G03-4: a heat entrant whose slot was removed (grace expired / left)
   * forfeits immediately instead of the heat running out its timer.
   */
  override onPlayerDropped(sessionId: string): void {
    for (const lh of this.liveHeats) {
      if (lh.ended) continue;
      const pl = lh.players.find((p) => p.id === sessionId);
      if (!pl) continue;
      pl.disconnectedAt = Date.now() - DISCONNECT_FORFEIT_MS;
      const contenders = lh.players.filter(
        (p) => p !== pl && !this._disconnectExceededGrace(p.disconnectedAt),
      ).length;
      if (contenders <= lh.advancerCount) this._endHeat(lh);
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

    if (!this.waveMeta) return;
    out("tap_wave_start", this._waveStartPayload());

    if (this.syncPhase === "countdown") {
      const seconds = Math.ceil((this.countdownEndsAt - Date.now()) / 1000);
      if (seconds > 0) out("tap_countdown", { seconds });
    } else if (this.syncPhase === "tapping" && this.waveTimer) {
      const { durationMs, endsAt } = this.waveTimer;
      const mine = isDisplay
        ? undefined
        : this.liveHeats.find((lh) => !lh.ended && lh.players.some((p) => p.id === client.sessionId));
      if (mine) {
        const me = mine.players.find((p) => p.id === client.sessionId)!;
        out("tap_go", { matchId: mine.matchId, durationMs, endsAt });
        out("tap_confirmed", { matchId: mine.matchId, tapCount: me.taps });
      }
      out("tap_timer_start", { durationMs, endsAt, matchIds: this.liveHeats.map((lh) => lh.matchId) });
      out("tap_counts", this._countsPayload());
    }

    // Heats already decided this wave (walkovers, early forfeits, or all of
    // them once the wave is over).
    for (const r of this.waveResults.values()) out("tap_heat_result", r);
  }

  // ── Scoring ───────────────────────────────────────────────────────────────

  /**
   * G03-3: apply points as soon as they're earned so the TV standings and
   * phones show live scores through the tournament. Practice never calls this.
   */
  private _addScore(playerId: string, points: number): void {
    if (points === 0) return;
    const player = this.room.state.players.get(playerId);
    if (player) player.score += points;
  }

  private _disconnectExceededGrace(disconnectedAt: number): boolean {
    return disconnectedAt > 0 && Date.now() - disconnectedAt >= DISCONNECT_FORFEIT_MS;
  }

  private _replaceBracketPlayerId(oldId: string, newId: string): void {
    const bracket = this.room.state.bracket;
    if (!bracket) return;
    for (const round of bracket.rounds) {
      for (const heat of round.heats) {
        for (let i = 0; i < heat.playerIds.length; i++) {
          if (heat.playerIds[i] === oldId) heat.playerIds[i] = newId;
        }
        for (let i = 0; i < heat.advancingIds.length; i++) {
          if (heat.advancingIds[i] === oldId) heat.advancingIds[i] = newId;
        }
      }
    }
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  /** Return connected, non-eliminated players. */
  private _activePlayers() {
    return [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p));
  }

  private _name(id: string): string {
    return this.room.state.players.get(id)?.name ?? this.names.get(id) ?? "Unknown";
  }

  private _heatEntrants(heat: Heat): string[] {
    return [...heat.playerIds].filter((id): id is string => !!id);
  }

  /** Set (or clear) the 1v1 opponent ids for a heat's current entrants. */
  private _setOpponents(heat: Heat, active: boolean): void {
    if (heat.playerIds.length !== 2) return;
    const [a, b] = getMatchPlayers(heat);
    const pa = this.room.state.players.get(a);
    const pb = this.room.state.players.get(b);
    if (pa) pa.currentMatchOpponentId = active ? b : "";
    if (pb) pb.currentMatchOpponentId = active ? a : "";
  }

  /** `tap_wave_start` payload from the heats' CURRENT ids. */
  private _waveStartPayload(): TapWaveStartPayload {
    const meta = this.waveMeta;
    const bracket = this.room.state.bracket;
    const heats: TapHeatInfo[] = [];
    const inWave = new Set<string>();
    for (const heatId of meta?.heatIds ?? []) {
      const heat = findHeat(bracket, heatId);
      if (!heat) continue;
      const ids = this._heatEntrants(heat);
      for (const id of ids) inWave.add(id);
      heats.push({
        matchId: meta?.practice ? `practice-${heat.id}` : heat.id,
        heatId: heat.id,
        side: heat.side,
        playerIds: ids,
        playerNames: ids.map((id) => this._name(id)),
        advancerCount: heat.advancerCount,
        isFinal: !heat.nextHeatId,
      });
    }

    // Byes: players already promoted into a later heat (e.g. a side finalist
    // waiting for the other side) — everyone plays the practice wave.
    const byeIds: string[] = [];
    if (meta && !meta.practice) {
      for (const round of bracket.rounds) {
        for (const h of round.heats) {
          if (h.level <= meta.waveIndex) continue;
          for (const id of h.playerIds) {
            if (id && !inWave.has(id) && !byeIds.includes(id)) byeIds.push(id);
          }
        }
      }
    }

    return {
      wave: meta?.wave ?? 0,
      totalWaves: bracket?.totalWaves ?? 0,
      practice: meta?.practice ?? false,
      heats,
      byeIds,
    };
  }

  private _countsPayload() {
    return {
      heats: this.liveHeats
        .filter((lh) => !lh.ended)
        .map((lh) => ({
          matchId: lh.matchId,
          players: lh.players.map((pl) => ({ playerId: pl.id, taps: pl.taps })),
        })),
    };
  }

  private _flushLiveCountBroadcast(): void {
    if (!this.liveCountsDirty) return;
    this.liveCountsDirty = false;
    if (!this.liveHeats.some((lh) => !lh.ended)) return;
    this.broadcast("tap_counts", this._countsPayload());
  }

  /** Clear all live-wave timers. */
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
