/**
 * server/src/games/registry-41-hot-dog-shop/index.ts
 *
 * "Hot Dog Shop" — a knockout bracket of condiment heats.
 *
 * Game Rules
 * ──────────
 * - Players are seeded into the shared fixed left/right tree
 *   (docs/tournament-bracket-design.md): head-to-head heats, plus a 3-player
 *   opening heat ("top 2 go through" / "winner only") where the player count
 *   needs one, and a side finalist waits out a wave (a bye) when one side of
 *   the tree is shorter.
 * - Every heat of a wave runs AT THE SAME TIME, each player on their own
 *   phone: one preview, one shared countdown, one 30–45 s serving window
 *   (the lobby's time limit, clamped). The next wave starts once every heat
 *   of this one is decided.
 * - On the phone a hot dog slides in; pick up the ketchup or mustard and drag
 *   across it to squeeze. A meter shows the condiment on the dog with a fill
 *   line. Once the meter is at the line and the finger lifts, the dog is
 *   served (it slides off and a new one slides in). Every entrant of a heat
 *   gets the same seeded queue of dogs (sizes and fill lines).
 * - Phones report each finished dog (`dog_done`); the server checks it
 *   (sequence, amounts, the line reached, a minimum time per dog and a flow
 *   budget measured on the server clock) and scores it.
 * - The higher heat score goes through; ties: more dogs, then the neater
 *   average, then a seeded coin flip.
 * - A heat entrant disconnected for DISCONNECT_FORFEIT_MS (or whose slot is
 *   dropped) forfeits; a heat whose rivals already left is a walkover.
 * - The optional practice round plays every opening heat once as a 20 s
 *   unscored warm-up.
 * - After each wave the room sees the wave's sloppiest dog.
 *
 * Scoring (applied as each dog is served, so standings are live)
 * ───────
 * - Each served dog: 150 within 5% of the line, sliding to 100 at 25% mess,
 *   then −2 per extra % (min 10). Mess = overflow past the line + spills.
 * - Heat won:        +200
 * - Champion bonus:  +500
 * - Runner-up bonus: +200
 *
 * Messages (server → clients)
 * ───────────────────────────
 *   hds_bracket_init   { totalPlayers, totalWaves, heatSecs }
 *   hds_wave_start     HdsWaveStartPayload        (every heat of the wave)
 *   hds_countdown      { seconds }
 *   hds_go             HdsGoPayload               → entrants only
 *   hds_timer_start    { durationMs, endsAt, remainingMs, matchIds }
 *   hds_dog_ok         HdsDogOkPayload            → the server of the dog
 *   hds_dog_rejected   { matchId, dogIndex, reason, served } → that player
 *   hds_live           { heats: [{ matchId, players: [HdsLivePlayer] }] }  (≤ 5/s)
 *   hds_splat          HdsSloppyDog               (a "sloppy" dog was served)
 *   hds_heat_result    HdsHeatResultPayload       (one per heat, as it ends)
 *   hds_sloppiest      HdsSloppiestPayload        (after each wave)
 *   hds_bracket_round_advance { newRound }
 *   hds_tournament_complete   HdsChampionPayload
 *   round_skipped      { reason }
 *
 * Messages (phone → server, `game_input`)
 * ─────────────────────────────────────
 *   { action: "dog_done", matchId, dogIndex, ketchup, mustard, spill, ms }
 *   { action: "fill", matchId, dogIndex, fill }   (live meter, display only)
 *
 * Lifecycle: like Tap Speed, runRounds() is overridden to drive the bracket
 * and the room stays in "in_round" for the whole bracket so the game
 * component is never remounted between waves.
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
import { stringSeed, seededRng } from "../../utils/rng";
import {
  averageNeatness,
  buildDogQueue,
  compareTallies,
  heatLengthSecs,
  judgeDog,
  readDogReport,
  DEFAULT_HEAT_SECS,
  PRACTICE_HEAT_SECS,
  type DogGrade,
  type DogSize,
  type DogSpec,
} from "./hotDogShopLogic";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Bracket overview before the first wave (ms). */
const BRACKET_INIT_HOLD_MS = 3_500;
/** Wave preview (every heat's line-up) before the countdown (ms). */
const WAVE_PREVIEW_MS = 3_000;
/** Shared countdown before the shop opens (ms). */
const HEAT_COUNTDOWN_MS = 3_000;
/** Dogs finished right at the buzzer still count if they arrive this late (ms). */
const LATE_GRACE_MS = 700;
/** Heat results on screen once every heat of a wave is decided (ms). */
const WAVE_RESULT_HOLD_MS = 4_000;
/** The "sloppiest dog" moment after each wave (ms). */
const SLOPPIEST_HOLD_MS = 4_500;
/** Bracket view between waves (ms). */
const BRACKET_ROUND_DELAY_MS = 4_000;
/** Champion screen before the scoreboard (ms). */
const CHAMPION_REVEAL_MS = 7_000;
/** "Not enough players" notice before the scoreboard (ms). */
const SKIP_NOTICE_MS = 4_000;
/** A heat entrant disconnected this long forfeits (a refresh is ~3–5 s). */
const DISCONNECT_FORFEIT_MS = 10_000;
/** Forfeit / expiry checks during a live wave (ms). */
const MONITOR_TICK_MS = 250;
/** Coalesced live-heat broadcasts (ms). */
const LIVE_BROADCAST_MS = 200;
/** Accept at most one live-fill update per player this often (ms). */
const FILL_MIN_INTERVAL_MS = 100;
/** After this many rejected reports in one heat a phone's reports are ignored. */
const MAX_REJECTS_PER_HEAT = 40;

/** Points for winning (advancing from) a heat. */
export const HEAT_WIN_POINTS = 200;
/** Bonus for the champion. */
export const CHAMPION_BONUS = 500;
/** Bonus for the runner-up. */
export const RUNNER_UP_BONUS = 200;

// ── Types ─────────────────────────────────────────────────────────────────────

interface Entrant {
  id: string;
  served: number;
  score: number;
  messSum: number;
  perfects: number;
  /** Live meter of the current dog (on-dog ml / fill line), from the phone. */
  fill: number;
  /** Server time of the last accepted dog (the heat's start before any). */
  lastDogAt: number;
  lastFillAt: number;
  disconnectedAt: number;
  rejects: number;
}

interface LiveHeat {
  heatId: string;
  /** `heatId`, or `practice-<heatId>` for the warm-up. */
  matchId: string;
  practice: boolean;
  advancerCount: number;
  isFinal: boolean;
  players: Entrant[];
  dogs: DogSpec[];
  startedAt: number;
  durationMs: number;
  endsAt: number;
  endedAt: number;
  ended: boolean;
}

export interface HdsHeatInfo {
  matchId: string;
  heatId: string;
  side: "left" | "right" | "center";
  playerIds: string[];
  playerNames: string[];
  advancerCount: number;
  isFinal: boolean;
}

export interface HdsWaveStartPayload {
  /** 1-based round number; 0 for the practice wave. */
  wave: number;
  totalWaves: number;
  practice: boolean;
  heatSecs: number;
  heats: HdsHeatInfo[];
  /** Players still in the bracket with no heat this wave (they wait). */
  byeIds: string[];
}

export interface HdsGoPayload {
  matchId: string;
  practice: boolean;
  durationMs: number;
  endsAt: number;
  /** Time left when sent: phones count down from this (clock-skew safe). */
  remainingMs: number;
  dogs: DogSpec[];
  /** Dogs this player already served (non-zero after a reconnect). */
  served: number;
  score: number;
}

export interface HdsDogOkPayload {
  matchId: string;
  dogIndex: number;
  points: number;
  grade: DogGrade;
  mess: number;
  served: number;
  score: number;
}

export interface HdsLivePlayer {
  playerId: string;
  served: number;
  score: number;
  fill: number;
  neat: number;
}

export interface HdsSloppyDog {
  playerId: string;
  name: string;
  matchId: string;
  practice: boolean;
  dogIndex: number;
  size: DogSize;
  target: number;
  ketchup: number;
  mustard: number;
  spill: number;
  mess: number;
  points: number;
}

export interface HdsSloppiestPayload {
  wave: number;
  practice: boolean;
  /** Null when nobody served a dog this wave. */
  dog: HdsSloppyDog | null;
}

export interface HdsHeatStanding {
  playerId: string;
  name: string;
  dogs: number;
  score: number;
  neat: number;
  perfects: number;
  advanced: boolean;
  forfeited: boolean;
}

export interface HdsHeatResultPayload {
  matchId: string;
  heatId: string;
  wave: number;
  practice: boolean;
  isFinal: boolean;
  advancerCount: number;
  advancingIds: string[];
  /** Best first. */
  standings: HdsHeatStanding[];
  durationMs: number;
  walkover: boolean;
}

export interface HdsChampionPayload {
  championId: string;
  championName: string;
  runnerUpId: string;
  runnerUpName: string;
  /** Most dogs served over the whole bracket. */
  topServer: { playerId: string; name: string; dogs: number } | null;
  /** The sloppiest dog of the bracket (practice excluded). */
  sloppiest: HdsSloppyDog | null;
}

interface WaveMeta {
  waveIndex: number;
  wave: number;
  practice: boolean;
  heatSecs: number;
  heatIds: string[];
}

type SyncPhase =
  | "idle"
  | "skipped"
  | "bracket_init"
  | "preview"
  | "countdown"
  | "serving"
  | "result"
  | "sloppiest"
  | "advance"
  | "champion";

// ── Game class ────────────────────────────────────────────────────────────────

export default class HotDogShopGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = true;
  static override bracketCapable = true;
  static override minPlayers = 2;
  static override maxPlayers = 16;
  static override defaultRoundCount = 1; // bracket-driven, not round-driven
  static override minRounds = 1;
  static override maxRounds = 1;
  /** The heat length: the lobby's time limit, clamped to 30–45 s. */
  static override defaultTimeLimitSecs = DEFAULT_HEAT_SECS;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  /** Every heat of the current wave while the shop is open. */
  private liveHeats: LiveHeat[] = [];
  private monitorInterval: ReturnType<typeof setInterval> | null = null;
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private liveInterval: ReturnType<typeof setInterval> | null = null;
  private liveDirty = false;
  private waveResolve: (() => void) | null = null;
  private bracketSeed = 0;

  // ── Round-state snapshot (resync) ────────────────────────────────────────
  private syncPhase: SyncPhase = "idle";
  private skipReason = "";
  private bracketInitPayload: { totalPlayers: number; totalWaves: number; heatSecs: number } | null = null;
  private waveMeta: WaveMeta | null = null;
  private countdownEndsAt = 0;
  private waveTimer: { durationMs: number; endsAt: number } | null = null;
  private waveResults = new Map<string, HdsHeatResultPayload>();
  private waveSloppiest: HdsSloppyDog | null = null;
  private sloppiestPayload: HdsSloppiestPayload | null = null;
  private lastAdvance: { newRound: number } | null = null;
  private championPayload: HdsChampionPayload | null = null;
  /** Grand-final standings (best first). */
  private finalStandings: string[] = [];
  /** Display names by session id: a dropped entrant's result still names them. */
  private names = new Map<string, string>();
  /** Dogs served per player over the scored bracket. */
  private dogsServed = new Map<string, number>();
  private sloppiestOverall: HdsSloppyDog | null = null;

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
      p.currentMatchOpponentId = "";
      this.names.set(p.id, p.name);
    }
    this.bracketSeed = stringSeed(`${this.seedPrefix}:bracket`);
    const playerIds = this._activePlayers().map((p) => p.id);
    if (playerIds.length >= 2) {
      this.room.state.bracket = buildFixedBracket(playerIds, this.bracketSeed);
    }
  }

  protected override async runRounds(): Promise<void> {
    const bracket = this.room.state.bracket;

    this.setPhase("in_round");
    this.room.state.phaseStartedAt = Date.now();
    await this.delay(500); // let clients mount the game component
    if (this.isCancelled()) return;

    if (!bracket || bracket.totalWaves <= 0) {
      this.skipReason = "Not enough connected players for a bracket (need 2+)";
      this.syncPhase = "skipped";
      this.broadcast("round_skipped", { reason: this.skipReason });
      await this.delay(SKIP_NOTICE_MS);
      if (this.isCancelled()) return;
      this._finish();
      await this.delay(6000);
      return;
    }

    this.bracketInitPayload = {
      totalPlayers: this._activePlayers().length,
      totalWaves: bracket.totalWaves,
      heatSecs: this._heatSecs(false),
    };
    this.syncPhase = "bracket_init";
    this.broadcast("hds_bracket_init", this.bracketInitPayload);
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
        if (this._announceSloppiest()) {
          await this.delay(SLOPPIEST_HOLD_MS);
          if (this.isCancelled()) return;
        }
      }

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
      if (bracket.currentRound === waveIndex) bracket.currentRound = waveIndex + 1;

      this._announceAdvance(bracket.currentRound + 1);
      await this.delay(BRACKET_ROUND_DELAY_MS);
      if (this.isCancelled()) return;
    }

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
        topServer: this._topServer(),
        sloppiest: this.sloppiestOverall ? { ...this.sloppiestOverall } : null,
      };
      this.waveMeta = null;
      this.syncPhase = "champion";
      this.broadcast("hds_tournament_complete", this.championPayload);
      await this.delay(CHAMPION_REVEAL_MS);
      if (this.isCancelled()) return;
    }

    this._finish();
    await this.delay(6000);
  }

  private _finish(): void {
    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
  }

  private _announceAdvance(newRound: number): void {
    this.lastAdvance = { newRound };
    this.waveMeta = null;
    this.waveResults.clear();
    this.sloppiestPayload = null;
    this.syncPhase = "advance";
    this.broadcast("hds_bracket_round_advance", this.lastAdvance);
  }

  /** Broadcast the wave's sloppiest dog; false when nobody served one. */
  private _announceSloppiest(): boolean {
    const meta = this.waveMeta;
    if (!meta || !this.waveSloppiest) return false;
    this.sloppiestPayload = { wave: meta.wave, practice: meta.practice, dog: { ...this.waveSloppiest } };
    this.syncPhase = "sloppiest";
    this.broadcast("hds_sloppiest", this.sloppiestPayload);
    return true;
  }

  /** The warm-up plays every opening heat at once (20 s, nothing scored). */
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
    if (this._announceSloppiest()) {
      await this.delay(SLOPPIEST_HOLD_MS);
      if (this.isCancelled()) return;
    }
    this.room.state.isPracticeRound = false;
    this.waveMeta = null;
    this.waveResults.clear();
    this.sloppiestPayload = null;
  }

  private _heatSecs(practice: boolean): number {
    return practice ? PRACTICE_HEAT_SECS : heatLengthSecs(this.room.state.gameConfig.timeLimitSecs);
  }

  /**
   * Run every heat of a wave at the same time — one preview, one shared
   * countdown, one serving window — and resolve each heat as it ends.
   */
  private async _runWave(waveIndex: number, heats: Heat[], practice: boolean): Promise<void> {
    const wave = practice ? 0 : waveIndex + 1;
    if (!practice) this.room.state.currentRound = wave;
    const heatSecs = this._heatSecs(practice);
    this.waveResults.clear();
    this.waveSloppiest = null;
    this.sloppiestPayload = null;
    this.liveHeats = [];
    this.waveTimer = null;
    this.waveMeta = { waveIndex, wave, practice, heatSecs, heatIds: heats.map((h) => h.id) };

    const walkovers: Heat[] = [];
    const contested: Heat[] = [];
    for (const h of heats) {
      if (!practice) h.status = "in_progress";
      const present = this._heatEntrants(h).filter((id) => this.room.state.players.has(id));
      if (!practice && present.length <= h.advancerCount) walkovers.push(h);
      else contested.push(h);
    }

    this.syncPhase = "preview";
    this.broadcast("hds_wave_start", this._waveStartPayload());
    for (const h of walkovers) this._resolveWalkover(h, wave);
    if (contested.length === 0) {
      this.syncPhase = "result";
      return;
    }
    for (const h of contested) this._setOpponents(h, true);

    await this.delay(WAVE_PREVIEW_MS);
    if (this.isCancelled()) return;
    this.syncPhase = "countdown";
    this.countdownEndsAt = Date.now() + HEAT_COUNTDOWN_MS;
    this.broadcast("hds_countdown", { seconds: Math.round(HEAT_COUNTDOWN_MS / 1000) });
    await this.delay(HEAT_COUNTDOWN_MS);
    if (this.isCancelled()) return;

    // Read the entrants NOW: a reconnect during the preview/countdown
    // migrated the heat's ids (GammaRoom rewrites the bracket tree).
    const durationMs = heatSecs * 1000;
    const now = Date.now();
    const endsAt = now + durationMs;
    this.liveHeats = contested.map((h) => {
      const matchId = practice ? `practice-${h.id}` : h.id;
      return {
        heatId: h.id,
        matchId,
        practice,
        advancerCount: h.advancerCount,
        isFinal: !h.nextHeatId,
        players: this._heatEntrants(h).map((id) => this._newEntrant(id, now)),
        dogs: buildDogQueue(stringSeed(`${this.seedPrefix}:${matchId}:dogs`)),
        startedAt: now,
        durationMs,
        endsAt,
        endedAt: 0,
        ended: false,
      };
    });
    this.waveTimer = { durationMs, endsAt };
    this.room.state.roundDurationSecs = heatSecs;
    this.syncPhase = "serving";

    for (const lh of this.liveHeats) {
      for (const pl of lh.players) this.send(pl.id, "hds_go", this._goPayload(lh, pl));
    }
    this.broadcast("hds_timer_start", this._timerPayload());

    this.liveDirty = true;
    this.monitorInterval = setInterval(() => this._monitorTick(), MONITOR_TICK_MS);
    this.liveInterval = setInterval(() => this._flushLive(), LIVE_BROADCAST_MS);

    await new Promise<void>((resolve) => {
      this.waveResolve = resolve;
      this.endTimer = setTimeout(() => this._endAllHeats(), durationMs + LATE_GRACE_MS);
    });
    // Teardown resolves the promise — touch nothing after it.
    if (this.isCancelled()) return;

    for (const h of contested) this._setOpponents(h, false);
    this.syncPhase = "result";
  }

  private _newEntrant(id: string, now: number): Entrant {
    return {
      id,
      served: 0,
      score: 0,
      messSum: 0,
      perfects: 0,
      fill: 0,
      lastDogAt: now,
      lastFillAt: 0,
      disconnectedAt: 0,
      rejects: 0,
    };
  }

  private _goPayload(lh: LiveHeat, pl: Entrant): HdsGoPayload {
    return {
      matchId: lh.matchId,
      practice: lh.practice,
      durationMs: lh.durationMs,
      endsAt: lh.endsAt,
      remainingMs: Math.max(0, lh.endsAt - Date.now()),
      dogs: lh.dogs,
      served: pl.served,
      score: pl.score,
    };
  }

  private _timerPayload() {
    const t = this.waveTimer ?? { durationMs: 0, endsAt: Date.now() };
    return {
      durationMs: t.durationMs,
      endsAt: t.endsAt,
      remainingMs: Math.max(0, t.endsAt - Date.now()),
      matchIds: this.liveHeats.map((lh) => lh.matchId),
    };
  }

  /** Periodic monitor: forfeits per heat, and time expiry as a fallback. */
  private _monitorTick(): void {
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
      if (contenders <= lh.advancerCount || now >= lh.endsAt + LATE_GRACE_MS) {
        this._endHeat(lh);
      }
    }
  }

  private _forfeited(pl: Entrant): boolean {
    return !this.room.state.players.has(pl.id) || this._disconnectExceededGrace(pl.disconnectedAt);
  }

  private _endAllHeats(): void {
    for (const lh of [...this.liveHeats]) this._endHeat(lh);
  }

  private _endHeat(lh: LiveHeat): void {
    if (lh.ended) return;
    lh.ended = true;
    lh.endedAt = Date.now();
    this._resolveLiveHeat(lh);
    if (this.liveHeats.every((h) => h.ended)) this._finishWave();
  }

  private _finishWave(): void {
    this._clearWaveTimers();
    const resolve = this.waveResolve;
    this.waveResolve = null;
    resolve?.();
  }

  /** Forfeits last, then the heat ranking, then a seeded coin flip. */
  private _rankHeat(lh: LiveHeat): { pl: Entrant; forfeited: boolean }[] {
    const rng = seededRng(stringSeed(`${this.seedPrefix}:${lh.matchId}:tiebreak`));
    const tie = new Map(lh.players.map((pl) => [pl, rng()] as const));
    return lh.players
      .map((pl) => ({ pl, forfeited: this._forfeited(pl) }))
      .sort((a, b) =>
        Number(a.forfeited) - Number(b.forfeited) ||
        compareTallies(a.pl, b.pl) ||
        (tie.get(a.pl) ?? 0) - (tie.get(b.pl) ?? 0),
      );
  }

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
        if (won) this._addScore(r.pl.id, HEAT_WIN_POINTS);
        else {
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
        dogs: r.pl.served,
        score: r.pl.score,
        neat: averageNeatness(r.pl),
        perfects: r.pl.perfects,
        advanced: advancing.includes(r.pl.id),
        forfeited: r.forfeited,
      })),
      durationMs: elapsedMs,
      walkover: false,
    });
  }

  /** Entrants already gone when the wave starts: the rest go through. */
  private _resolveWalkover(heat: Heat, wave: number): void {
    const bracket = this.room.state.bracket;
    const entrants = this._heatEntrants(heat);
    const present = entrants.filter((id) => this.room.state.players.has(id));
    const ordered = [...present, ...entrants.filter((id) => !present.includes(id))];
    resolveHeatFixed(bracket, heat.id, ordered.map((id, i) => ({ playerId: id, score: ordered.length - i })));
    const advancing = [...heat.advancingIds].filter((id): id is string => !!id);
    for (const id of ordered) {
      if (advancing.includes(id)) this._addScore(id, HEAT_WIN_POINTS);
      else {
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
        dogs: 0,
        score: 0,
        neat: 100,
        perfects: 0,
        advanced: advancing.includes(id),
        forfeited: !present.includes(id),
      })),
      durationMs: 0,
      walkover: true,
    });
  }

  private _publishResult(payload: HdsHeatResultPayload): void {
    this.waveResults.set(payload.matchId, payload);
    this.broadcast("hds_heat_result", payload);
  }

  protected override async runRound(_round: number): Promise<void> {
    // Not used — the bracket loop in runRounds() drives the waves.
  }

  protected override scoreRound(_round: number): void {
    // Not used — points are applied as each dog is served / heat resolves.
  }

  // ── Input ─────────────────────────────────────────────────────────────────

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const msg = data as Record<string, unknown>;
    if (msg.action === "dog_done") this._onDogDone(client.sessionId, msg);
    else if (msg.action === "fill") this._onFill(client.sessionId, msg);
  }

  /** The live heat + entrant for `sessionId` (only while that heat runs). */
  private _entrantOf(sessionId: string, matchId: unknown): { lh: LiveHeat; pl: Entrant } | null {
    if (typeof matchId !== "string") return null;
    for (const lh of this.liveHeats) {
      if (lh.ended || lh.matchId !== matchId) continue;
      const pl = lh.players.find((p) => p.id === sessionId);
      if (pl) return { lh, pl };
    }
    return null;
  }

  private _onDogDone(sessionId: string, msg: Record<string, unknown>): void {
    const found = this._entrantOf(sessionId, msg.matchId);
    if (!found) return;
    const { lh, pl } = found;
    if (pl.rejects >= MAX_REJECTS_PER_HEAT) return;
    const now = Date.now();
    if (now < lh.startedAt || now > lh.endsAt + LATE_GRACE_MS) return;

    const reject = (reason: string) => {
      pl.rejects++;
      this.send(sessionId, "hds_dog_rejected", { matchId: lh.matchId, dogIndex: pl.served, reason, served: pl.served });
    };

    const dogIndex = msg.dogIndex;
    if (typeof dogIndex !== "number" || !Number.isInteger(dogIndex) || dogIndex !== pl.served) {
      reject("out_of_order");
      return;
    }
    const spec = lh.dogs[pl.served];
    if (!spec) {
      reject("no_more_dogs");
      return;
    }
    const report = readDogReport(msg);
    if (!report) {
      reject("bad_amount");
      return;
    }
    const verdict = judgeDog(report, spec, now - pl.lastDogAt);
    if (!verdict.ok) {
      reject(verdict.reason);
      return;
    }

    pl.served++;
    pl.score += verdict.points;
    pl.messSum += verdict.mess;
    if (verdict.grade === "perfect") pl.perfects++;
    pl.fill = 0;
    pl.lastDogAt = now;
    if (!lh.practice) {
      this._addScore(sessionId, verdict.points);
      this.dogsServed.set(sessionId, (this.dogsServed.get(sessionId) ?? 0) + 1);
    }

    const dog: HdsSloppyDog = {
      playerId: sessionId,
      name: this._name(sessionId),
      matchId: lh.matchId,
      practice: lh.practice,
      dogIndex,
      size: spec.size,
      target: spec.target,
      ketchup: Math.round(report.ketchup * 10) / 10,
      mustard: Math.round(report.mustard * 10) / 10,
      spill: Math.round(report.spill * 10) / 10,
      mess: verdict.mess,
      points: verdict.points,
    };
    if (!this.waveSloppiest || dog.mess > this.waveSloppiest.mess) this.waveSloppiest = dog;
    if (!lh.practice && (!this.sloppiestOverall || dog.mess > this.sloppiestOverall.mess)) {
      this.sloppiestOverall = dog;
    }

    const ok: HdsDogOkPayload = {
      matchId: lh.matchId,
      dogIndex,
      points: verdict.points,
      grade: verdict.grade,
      mess: verdict.mess,
      served: pl.served,
      score: pl.score,
    };
    this.send(sessionId, "hds_dog_ok", ok);
    if (verdict.grade === "sloppy") this.broadcast("hds_splat", dog);
    this.liveDirty = true;
  }

  private _onFill(sessionId: string, msg: Record<string, unknown>): void {
    const found = this._entrantOf(sessionId, msg.matchId);
    if (!found) return;
    const { pl } = found;
    const { dogIndex, fill } = msg;
    if (typeof dogIndex !== "number" || dogIndex !== pl.served) return;
    if (typeof fill !== "number" || !Number.isFinite(fill)) return;
    const now = Date.now();
    if (now - pl.lastFillAt < FILL_MIN_INTERVAL_MS) return;
    pl.lastFillAt = now;
    const next = Math.round(Math.max(0, Math.min(4, fill)) * 100) / 100;
    if (next === pl.fill) return;
    pl.fill = next;
    this.liveDirty = true;
  }

  // ── Teardown / reconnect ─────────────────────────────────────────────────

  override teardown(): void {
    super.teardown();
    this._clearWaveTimers();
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
    for (const r of this.waveResults.values()) {
      r.advancingIds = r.advancingIds.map(swap);
      for (const s of r.standings) s.playerId = swap(s.playerId);
    }
    for (const d of [this.waveSloppiest, this.sloppiestOverall, this.sloppiestPayload?.dog ?? null]) {
      if (d) d.playerId = swap(d.playerId);
    }
    if (this.championPayload) {
      this.championPayload.championId = swap(this.championPayload.championId);
      this.championPayload.runnerUpId = swap(this.championPayload.runnerUpId);
      if (this.championPayload.topServer) this.championPayload.topServer.playerId = swap(this.championPayload.topServer.playerId);
      if (this.championPayload.sloppiest) this.championPayload.sloppiest.playerId = swap(this.championPayload.sloppiest.playerId);
    }
    this.finalStandings = this.finalStandings.map(swap);
    const name = this.names.get(oldId);
    if (name !== undefined) {
      this.names.delete(oldId);
      this.names.set(newId, name);
    }
    const dogs = this.dogsServed.get(oldId);
    if (dogs !== undefined) {
      this.dogsServed.delete(oldId);
      this.dogsServed.set(newId, dogs);
    }
    this._replaceBracketPlayerId(oldId, newId);
    this.liveDirty = true;
  }

  override onPlayerDropped(sessionId: string): void {
    for (const lh of this.liveHeats) {
      if (lh.ended) continue;
      const pl = lh.players.find((p) => p.id === sessionId);
      if (!pl) continue;
      pl.disconnectedAt = Date.now() - DISCONNECT_FORFEIT_MS;
      const contenders = lh.players.filter(
        (p) => p !== pl && this.room.state.players.has(p.id) && !this._disconnectExceededGrace(p.disconnectedAt),
      ).length;
      if (contenders <= lh.advancerCount) this._endHeat(lh);
    }
  }

  /** Idempotent snapshot of the bracket's sub-phase for a remounted phone or a (re)joined TV. */
  override sendRoundStateSync(client: Client): void {
    if (this.syncPhase === "idle") return;
    const out = (type: string, payload: unknown) => client.send(type, payload);
    const isDisplay = this.isViewScreenClient(client);

    if (this.syncPhase === "skipped") {
      out("round_skipped", { reason: this.skipReason });
      return;
    }
    if (this.bracketInitPayload) out("hds_bracket_init", this.bracketInitPayload);

    switch (this.syncPhase) {
      case "bracket_init":
        return;
      case "advance":
        if (this.lastAdvance) out("hds_bracket_round_advance", this.lastAdvance);
        return;
      case "champion":
        if (this.championPayload) out("hds_tournament_complete", this.championPayload);
        return;
    }

    if (!this.waveMeta) return;
    out("hds_wave_start", this._waveStartPayload());

    if (this.syncPhase === "countdown") {
      const seconds = Math.ceil((this.countdownEndsAt - Date.now()) / 1000);
      if (seconds > 0) out("hds_countdown", { seconds });
    } else if (this.syncPhase === "serving" && this.waveTimer) {
      const mine = isDisplay
        ? undefined
        : this.liveHeats.find((lh) => !lh.ended && lh.players.some((p) => p.id === client.sessionId));
      if (mine) {
        const me = mine.players.find((p) => p.id === client.sessionId)!;
        out("hds_go", this._goPayload(mine, me));
      }
      out("hds_timer_start", this._timerPayload());
      out("hds_live", this._livePayload());
    }

    for (const r of this.waveResults.values()) out("hds_heat_result", r);
    if (this.syncPhase === "sloppiest" && this.sloppiestPayload) out("hds_sloppiest", this.sloppiestPayload);
  }

  // ── Scoring / helpers ─────────────────────────────────────────────────────

  private _addScore(playerId: string, points: number): void {
    if (points === 0) return;
    const player = this.room.state.players.get(playerId);
    if (player) player.score += points;
  }

  private _topServer(): HdsChampionPayload["topServer"] {
    let best: HdsChampionPayload["topServer"] = null;
    for (const [playerId, dogs] of this.dogsServed) {
      if (!best || dogs > best.dogs) best = { playerId, name: this._name(playerId), dogs };
    }
    return best;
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

  private _activePlayers() {
    return [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p));
  }

  private _name(id: string): string {
    return this.room.state.players.get(id)?.name ?? this.names.get(id) ?? "Unknown";
  }

  private _heatEntrants(heat: Heat): string[] {
    return [...heat.playerIds].filter((id): id is string => !!id);
  }

  private _setOpponents(heat: Heat, active: boolean): void {
    if (heat.playerIds.length !== 2) return;
    const [a, b] = getMatchPlayers(heat);
    const pa = this.room.state.players.get(a);
    const pb = this.room.state.players.get(b);
    if (pa) pa.currentMatchOpponentId = active ? b : "";
    if (pb) pb.currentMatchOpponentId = active ? a : "";
  }

  private _waveStartPayload(): HdsWaveStartPayload {
    const meta = this.waveMeta;
    const bracket = this.room.state.bracket;
    const heats: HdsHeatInfo[] = [];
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

    // Byes: players already promoted into a later heat (a side finalist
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
      heatSecs: meta?.heatSecs ?? this._heatSecs(false),
      heats,
      byeIds,
    };
  }

  private _livePayload() {
    return {
      heats: this.liveHeats
        .filter((lh) => !lh.ended)
        .map((lh) => ({
          matchId: lh.matchId,
          players: lh.players.map((pl): HdsLivePlayer => ({
            playerId: pl.id,
            served: pl.served,
            score: pl.score,
            fill: pl.fill,
            neat: averageNeatness(pl),
          })),
        })),
    };
  }

  private _flushLive(): void {
    if (!this.liveDirty) return;
    this.liveDirty = false;
    if (!this.liveHeats.some((lh) => !lh.ended)) return;
    this.broadcast("hds_live", this._livePayload());
  }

  private _clearWaveTimers(): void {
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
    }
    if (this.liveInterval) {
      clearInterval(this.liveInterval);
      this.liveInterval = null;
    }
    this.liveDirty = false;
  }
}
