import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import type { Heat } from "../../schema/BracketState";
import { stringSeed } from "../../utils/rng";
import {
  GAINS,
  LAST_CALL_MS,
  MIN_SENSOR_GAP_MS,
  STAGE_ACTIONS,
  STAGE_CONFIGS,
  STAGE_ORDER,
  rankResults,
  roundPoints,
  shouldStartLastCall,
  stageSensor,
  stageTargetsForRound,
  type FireResult,
  type FireSensor,
  type FireStage,
} from "./fireLogic";

const UPDATE_INTERVAL_MS = 250;
const UPDATE_HEARTBEAT_MS = 1000;
/** How long the race result stays up before the shared round-end screen. */
const RESULTS_HOLD_MS = 4000;

/** Why a round ended (shown as the TV results heading). */
type RoundEndReason = "all_finished" | "last_call" | "time_up";

/**
 * Per-player state tracking their individual progression through stages.
 * RES-02: it outlives a drop — a player who drops out keeps the progress
 * they made for the rest of the round (shown, ranked and scored), they just
 * stop holding the round open.
 */
interface PlayerProgress {
  /** Name at the start of the round (the player may drop out before the end). */
  playerName: string;
  /** Current stage index (0-3). 4 = finished all stages. */
  stageIndex: number;
  /** Progress toward the current stage's target. */
  current: number;
  /** Target for the current stage. */
  target: number;
  /** Whether this player finished all 4 stages. */
  finished: boolean;
  /** Server time they finished (for ranking). */
  finishedAt: number;
  /** Finish place (1 = first; shared on an exact tie). 0 until finished. */
  place: number;
  /** When the current stage was entered. */
  stageEnteredAt: number;
  /** The player used the tap fallback on the current (sensor) stage. */
  tapping: boolean;
  /** Last accepted blow/shake message (sensor messages are rate-capped). */
  lastSensorInputAt: number;
}

export default class FireMatchBlowShakeGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = true;
  static override bracketCapable = true;
  /** Advertised 1–16 players; solo play is supported in normal mode, and the
   * 1v1 bracket path self-guards at ≥2 entrants (onLoad). */
  static override minPlayers = 1;
  static override maxPlayers = 16;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 6;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = false;

  /** Per-player progress, keyed by sessionId. */
  private playerProgress = new Map<string, PlayerProgress>();

  /** Per-round results for scoring. */
  private roundResults = new Map<number, { playerResults: FireResult[] }>();

  /** The single game timer interval. */
  private updateTimer: ReturnType<typeof setInterval> | null = null;
  private roundResolve: (() => void) | null = null;
  private roundEndAt = 0;
  private roundStartedAt = 0;
  /** When the "last call" started this round (0 = not yet). */
  private lastCallAt = 0;
  /** The round the safety-net timer belongs to (see runRound). GX-05: a
   * monotonically increasing sequence, not the round number — the practice
   * round and round 1 both run as `runRound(1)`, so the practice round's
   * stale safety net used to end the real round 1 early. */
  private activeRound = 0;
  private roundSeq = 0;
  /** Per-stage targets of the current round (index = stage). */
  private stageTargets: number[] = [];
  /** G17-2: bracket mode — only the current wave's heat players take part. */
  private waveParticipants: Set<string> | null = null;
  /** G17-1: sensors each phone reported as unusable this game (e.g. a dead
   * mic, or iOS motion lost on a refresh). Shown on the TV tile. */
  private sensorUnavailable = new Map<string, Set<FireSensor>>();
  /** Sensors a phone enabled mid-game (it skipped the lobby consent, then
   * turned the mic / motion on from the game screen). A game-scoped grant on
   * top of the lobby answer in PlayerState. */
  private sensorGranted = new Map<string, Set<FireSensor>>();
  /** `fire_round_end` payload once the round ended (resync during the
   * post-round hold shows the result instead of a live round). */
  private lastRoundEnd: unknown = null;
  private updateDirty = false;
  private lastUpdateBroadcastAt = 0;

  /** Snapshot of the current round's start payload so a mid-round reconnect
   * can be re-synced (theme #1). Cleared on teardown. */
  private lastRoundStart: {
    round: number;
    totalDurationMs: number;
    serverTimestamp: number;
    stageTargets: number[];
  } | null = null;

  /** Seed for bracket randomization. */
  private bracketSeed = 0;

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }

    this.bracketSeed = stringSeed(`${this.seedPrefix}:bracket`);

    // If bracket mode, build the fixed-tree bracket (§3.5)
    if (this.room.state.gameConfig.matchMode === "1v1_bracket") {
      const playerIds = this._activePlayers().map((p) => p.id);
      if (playerIds.length >= 2) {
        const bracket = buildFixedBracket(playerIds, this.bracketSeed);
        this.room.state.bracket = bracket;
      }
    }
  }

  /**
   * Override runRounds for bracket mode: drive the fixed-tree wave runner.
   * All players in the current wave play the same round simultaneously; after
   * scoring, each heat is resolved by composite performance via
   * `resolveHeatFixed` (deterministic tiebreak at the cut line — S58).
   */
  protected override async runRounds(): Promise<void> {
    if (this.room.state.gameConfig.matchMode !== "1v1_bracket") {
      // FFA mode — use the default round loop from BaseGame
      return super.runRounds();
    }

    const bracket = this.room.state.bracket;
    if (!bracket || bracket.totalWaves <= 0) return;

    if (this.hasPracticeRound()) {
      await this._runBracketPracticeRound();
    }

    this.broadcast("bracket_init", {
      totalPlayers: this._activePlayers().length,
      totalWaves: bracket.totalWaves,
    });

    await this.runBracketWaves({
      runWave: async (waveIndex, heats) => {
        const waveRoundNum = waveIndex + 1;
        // G17-2: players with no heat in this wave (byes / later waves) and
        // bracket-eliminated players sit the wave out instead of playing
        // (and scoring) alongside it.
        this.waveParticipants = new Set(
          heats.flatMap((h) => [...h.playerIds].filter((id): id is string => !!id)),
        );
        try {
          await this.runRound(waveRoundNum);
        } finally {
          this.waveParticipants = null;
        }
        this.scoreRound(waveRoundNum);

        const finishersByHeat = new Map<string, Finisher[]>();
        for (const h of heats) finishersByHeat.set(h.id, this._heatFinishers(h));
        return finishersByHeat;
      },
    });

    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
  }

  protected override async runRound(round: number): Promise<void> {
    // GX-03/GX-05: reset per-round state synchronously, before any await, so
    // a resync never replays the previous (or practice) round and a stale
    // practice result can't be scored as round 1.
    const seq = ++this.roundSeq;
    this.activeRound = seq;
    this.playerProgress.clear();
    this.roundResults.delete(round);
    this.lastRoundStart = null;
    this.lastRoundEnd = null;
    this.roundResolve = null;
    this.lastCallAt = 0;
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = null;
    }

    const participants = this.waveParticipants;
    const players = this._activePlayers().filter((p) => !participants || participants.has(p.id));
    if (players.length < 1) {
      // (GX-11: the old `fire_timeout` broadcast had no listener.)
      return;
    }

    const stageTargets = stageTargetsForRound(round);
    this.stageTargets = stageTargets;

    const totalDurationMs = this.room.state.gameConfig.timeLimitSecs * 1000;
    const startedAt = Date.now();
    this.roundStartedAt = startedAt;
    this.roundEndAt = startedAt + totalDurationMs;

    for (const p of players) {
      this.playerProgress.set(p.id, {
        playerName: p.name,
        stageIndex: 0,
        current: 0,
        target: stageTargets[0],
        finished: false,
        finishedAt: 0,
        place: 0,
        stageEnteredAt: startedAt,
        tapping: false,
        lastSensorInputAt: 0,
      });
    }

    this.lastRoundStart = {
      round,
      totalDurationMs,
      serverTimestamp: startedAt,
      stageTargets,
    };
    this.broadcast("fire_round_start", this._roundStartPayload());
    this.updateDirty = false;
    this.lastUpdateBroadcastAt = startedAt;

    // Wait for every racer to finish, the last call, or the clock.
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;

      this.updateTimer = setInterval(() => this._tick(round), UPDATE_INTERVAL_MS);

      // Safety net timeout. CRITICAL: this fires totalDurationMs+2s after the
      // ROUND it was scheduled for, and `roundResolve` is reused by the next
      // round — so an early-finished round N's stale net used to fire mid-round
      // N+1, call _endRound(N) on N+1's progress, resolve N+1's promise early,
      // and leave N+1 with no points (scoreRound found no roundResults entry).
      // Guard on the round SEQUENCE it belongs to so a stale net is a no-op
      // (GX-05: practice and round 1 share the round number 1).
      this.delay(totalDurationMs + 2000).then(() => {
        if (this.roundResolve && this.activeRound === seq) {
          this._endRound(round, "time_up");
        }
      });
    });

    await this.delay(RESULTS_HOLD_MS);
  }

  protected override scoreRound(round: number): void {
    const result = this.roundResults.get(round);
    if (!result) return;

    // Race order (finish time, then stages and progress). S58: identical
    // performances share a rank, so the rank bonus never depends on array
    // order. Only finishers get a rank bonus (roundPoints). RES-02: every
    // racer is scored, by the id the round knew — a player who dropped out
    // mid-race gets their points too (parked, or on their new slot).
    const { sorted, ranks } = rankResults(result.playerResults);
    const n = sorted.length;
    for (let i = 0; i < n; i++) {
      const pr = sorted[i];
      const points = roundPoints(pr.finished, pr.stagesCompleted, ranks[i], n);
      if (points > 0) this.awardPoints(pr.playerId, points);
    }
  }

  /**
   * One bracket heat's finishers after its race. The composite score folds
   * the race order (finished → finishedAt → stages → progress in the
   * current stage; see compareResults) into one numeric key for
   * `resolveHeatFixed`'s `pickTopN`.
   *
   * RES-02: a racer who dropped out keeps the progress they made, so a
   * finished race still wins the heat (GammaRoom hands them the next heat
   * if they are back before it starts). A racer who came back during this
   * heat raced under their old id: the heat takes their new id, so the
   * advance (or elimination) lands on them. A place nobody raced this heat
   * (its player was away when it started) scores below every racer.
   */
  private _heatFinishers(heat: Heat): Finisher[] {
    const finishers: Finisher[] = [];
    heat.playerIds.forEach((heatId, slot) => {
      if (!heatId) return;
      const pid = this.resolvePlayerId(heatId) ?? heatId;
      if (pid !== heatId) heat.playerIds.setAt(slot, pid);
      const pp = this.playerProgress.get(pid);
      if (!pp) {
        finishers.push({ playerId: pid, score: -1 });
        return;
      }
      const r = this._resultFor(pid, pp);
      const score = r.finished
        ? 1e15 - r.finishedAt // earlier finish ranks higher
        : r.stagesCompleted * 1e8 + Math.round(r.stageProgress * 1e6);
      finishers.push({ playerId: pid, score });
    });
    return finishers;
  }

  private async _runBracketPracticeRound(): Promise<void> {
    this.room.state.currentRound = 0;
    this.room.state.isPracticeRound = true;

    this.setPhase("countdown");
    await this.delay(3000);

    this.setPhase("in_round");
    this.room.state.phaseStartedAt = Date.now();
    await this.delay(500);

    await this.runRound(1);

    this.setPhase("round_end");
    await this.delay(4000);

    this.room.state.isPracticeRound = false;
  }

  override handleInput(client: Client, data: unknown): void {
    if (this.room.state.phase !== "in_round") return;

    if (!data || typeof data !== "object") return;
    const input = data as {
      action?: unknown;
      magnitude?: unknown;
      amplitude?: unknown;
      swipe?: unknown;
      sensor?: unknown;
      available?: unknown;
    };
    if (typeof input.action !== "string") return;

    const playerId = client.sessionId;
    const player = this.room.state.players.get(playerId);
    if (!player || !player.isConnected || player.isEliminated) return;

    if (input.action === "fire_sensor_status") {
      this._handleSensorStatus(playerId, input.sensor, input.available);
      return;
    }

    const pp = this.playerProgress.get(playerId);
    if (!pp || pp.finished) return;

    const stage = STAGE_ORDER[pp.stageIndex];
    if (!stage) return;
    // Only accept actions valid for the player's current stage.
    if (!STAGE_ACTIONS[stage].includes(input.action)) return;

    const now = Date.now();
    let gain = 0;

    switch (input.action) {
      case "fire_strike":
        gain = input.swipe === true ? GAINS.strikeSwipe : GAINS.strikeTap;
        break;
      case "fire_blow": {
        if (!this._sensorAllowed(playerId, "mic")) return;
        if (now - pp.lastSensorInputAt < MIN_SENSOR_GAP_MS.fire_blow) return;
        const amp = typeof input.amplitude === "number" && Number.isFinite(input.amplitude)
          ? Math.max(GAINS.blowMinAmp, Math.min(GAINS.blowMaxAmp, input.amplitude))
          : 1;
        gain = amp;
        pp.lastSensorInputAt = now;
        // Real sensor input proves the sensor works again.
        this.sensorUnavailable.get(playerId)?.delete("mic");
        break;
      }
      case "fire_shake": {
        if (!this._sensorAllowed(playerId, "motion")) return;
        if (now - pp.lastSensorInputAt < MIN_SENSOR_GAP_MS.fire_shake) return;
        const mag = typeof input.magnitude === "number" && Number.isFinite(input.magnitude)
          ? Math.max(GAINS.shakeMinMag, Math.min(GAINS.shakeMaxMag, input.magnitude))
          : 1;
        gain = GAINS.shakePerG * mag;
        pp.lastSensorInputAt = now;
        this.sensorUnavailable.get(playerId)?.delete("motion");
        break;
      }
      case "fire_blow_tap":
        // Fallback for a missing / dead mic: anyone can tap, but it's slower.
        gain = GAINS.blowTap;
        pp.tapping = true;
        break;
      case "fire_shake_tap":
        gain = GAINS.shakeTap;
        pp.tapping = true;
        break;
      case "fire_tap":
        gain = GAINS.extinguishTap;
        break;
    }

    if (!(gain > 0)) return;

    pp.current = Math.round((pp.current + gain) * 100) / 100;
    this.updateDirty = true;

    if (pp.current >= pp.target) {
      this._advanceStage(playerId, pp, now);
    }
  }

  /**
   * A phone reports a sensor it can or can't use. `available: true` also
   * counts as a game-scoped grant, so a player who skipped the lobby consent
   * can turn the mic / motion on from the game screen (GammaRoom only takes
   * `update_permissions` in the lobby). The grant only lets that phone's own
   * blow / shake messages through — the same trust the lobby answer has.
   */
  private _handleSensorStatus(playerId: string, sensor: unknown, available: unknown): void {
    if (sensor !== "mic" && sensor !== "motion") return;
    if (typeof available !== "boolean") return;
    if (available) {
      this.sensorUnavailable.get(playerId)?.delete(sensor);
      let granted = this.sensorGranted.get(playerId);
      if (!granted) {
        granted = new Set();
        this.sensorGranted.set(playerId, granted);
      }
      granted.add(sensor);
    } else {
      let set = this.sensorUnavailable.get(playerId);
      if (!set) {
        set = new Set();
        this.sensorUnavailable.set(playerId, set);
      }
      set.add(sensor);
    }
    this.updateDirty = true;
  }

  /** Lobby permission or a game-scoped grant. */
  private _sensorAllowed(playerId: string, sensor: FireSensor): boolean {
    const player = this.room.state.players.get(playerId);
    const lobby = sensor === "mic" ? this.hasMicPermission(player) : this.hasMotionPermission(player);
    return lobby || !!this.sensorGranted.get(playerId)?.has(sensor);
  }

  /** Complete the player's current stage and move them on. */
  private _advanceStage(playerId: string, pp: PlayerProgress, now: number): void {
    const stageIdx = pp.stageIndex;
    const stage = STAGE_ORDER[stageIdx];
    if (!stage) return;

    this.send(playerId, "fire_player_stage_complete", {
      stage,
      stageIndex: stageIdx,
      stageMs: Math.max(0, now - pp.stageEnteredAt),
    });

    pp.stageIndex = stageIdx + 1;
    pp.current = 0;
    pp.stageEnteredAt = now;
    pp.tapping = false;
    pp.lastSensorInputAt = 0;
    this.updateDirty = true;

    if (pp.stageIndex >= STAGE_ORDER.length) {
      pp.finished = true;
      pp.finishedAt = now;
      // Exact same-millisecond finishes share the place.
      let ahead = 0;
      for (const other of this.playerProgress.values()) {
        if (other !== pp && other.finished && other.finishedAt < now) ahead++;
      }
      pp.place = ahead + 1;
      this.send(playerId, "fire_player_finished", {
        place: pp.place,
        timeMs: Math.max(0, now - this.roundStartedAt),
        racers: this.playerProgress.size,
      });
    } else {
      pp.target = this._stageTarget(pp.stageIndex);
    }
  }

  private _stageTarget(stageIndex: number): number {
    const fromRound = this.stageTargets[stageIndex];
    if (typeof fromRound === "number") return fromRound;
    const round = this.room.state.isPracticeRound ? 1 : Math.max(1, this.room.state.currentRound);
    const cfg = STAGE_CONFIGS[STAGE_ORDER[stageIndex]];
    return Math.round(cfg.baseTarget + (round - 1) * cfg.perRound);
  }

  override teardown(): void {
    super.teardown();
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = null;
    }
    this.updateDirty = false;
    this.lastUpdateBroadcastAt = 0;
    this.playerProgress.clear();
    this.roundResults.clear();
    this.roundResolve = null;
    this.lastRoundStart = null;
    this.lastRoundEnd = null;
    this.waveParticipants = null;
    this.sensorUnavailable.clear();
    this.sensorGranted.clear();
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    this._migratePlayerId(oldId, newId);
  }

  /**
   * RES-02: a player who dropped out came back under a new session id. The
   * progress and result they left (kept by `onPlayerDropped`) move to the new
   * id, so the TV shows their fire under it. They sit out the rest of the
   * round (GammaRoom ignores their input; `_racers` doesn't wait on them).
   * In a bracket, GammaRoom gives them the heats not yet played.
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    this._migratePlayerId(previousId, newId);
  }

  private _migratePlayerId(oldId: string, newId: string): void {
    const pp = this.playerProgress.get(oldId);
    if (pp) {
      this.playerProgress.delete(oldId);
      this.playerProgress.set(newId, pp);
    }
    // GX-08: the bracket wave's participant list and the stored round results
    // (scored after the round's post-round hold) also hold session ids —
    // a refresh in that window used to forfeit the player's points / heat.
    if (this.waveParticipants?.delete(oldId)) this.waveParticipants.add(newId);
    for (const result of this.roundResults.values()) {
      for (const pr of result.playerResults) {
        if (pr.playerId === oldId) pr.playerId = newId;
      }
    }
    // A refreshed phone re-reports its sensors on mount; an in-game grant
    // carries over (the browser remembers it).
    this.sensorUnavailable.delete(oldId);
    const granted = this.sensorGranted.get(oldId);
    this.sensorGranted.delete(oldId);
    if (granted) this.sensorGranted.set(newId, granted);
  }

  /**
   * The reconnect grace expired (or the player left). Their fire stays on
   * the TV with the progress they made, and it is ranked and scored at the
   * end of the round (RES-02); `_racers` stops waiting for them.
   */
  override onPlayerDropped(sessionId: string): void {
    this.sensorUnavailable.delete(sessionId);
    this.sensorGranted.delete(sessionId);
    if (this.playerProgress.has(sessionId)) this.updateDirty = true;
  }

  /**
   * Re-send `fire_round_start` with the players' CURRENT progress so a client
   * that refreshed mid-round leaves "waiting" and resumes its stage.
   */
  override sendRoundStateSync(client: Client): void {
    // GX-02: the payloads are the shared broadcasts, so a TV (pushed by the
    // room on a mid-round join) gets the same snapshot as a phone.
    if (this.room.state.phase !== "in_round" || !this.lastRoundStart) return;

    client.send("fire_round_start", this._roundStartPayload());
    // The round already ended (post-round hold): show the result, not a
    // live round.
    if (this.lastRoundEnd) client.send("fire_round_end", this.lastRoundEnd);
  }

  // ── Internal helpers ──────────────────────────────────────────────────────

  private _activePlayers() {
    // Include every active player in round/bracket participation.
    // Stage-specific sensor requirements are enforced in handleInput().
    return [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p));
  }

  /** Progress entries of players the round still waits for: a player who
   * has been gone longer than the wait tolerance (or was dropped) no longer
   * holds the round open. */
  private _racers(): PlayerProgress[] {
    const out: PlayerProgress[] = [];
    for (const [pid, pp] of this.playerProgress) {
      if (this.isPlayerBlockingWait(this.room.state.players.get(pid))) out.push(pp);
    }
    return out;
  }

  private _tick(round: number): void {
    const now = Date.now();
    const racers = this._racers();
    const finished = racers.filter((pp) => pp.finished).length;

    // Last call: everyone but the stragglers is done — give them a short,
    // visible countdown instead of the rest of the round timer.
    if (!this.lastCallAt && shouldStartLastCall(finished, racers.length)) {
      this.lastCallAt = now;
      this.roundEndAt = Math.min(this.roundEndAt, now + LAST_CALL_MS);
      this.updateDirty = true;
    }

    this._broadcastUpdate();

    if (finished === racers.length) {
      this._endRound(round, racers.length > 0 ? "all_finished" : "time_up");
      return;
    }
    if (now >= this.roundEndAt) {
      this._endRound(round, this.lastCallAt ? "last_call" : "time_up");
    }
  }

  /** One player's live state, as sent in `fire_round_start` / `fire_update`. */
  private _snapshot(pid: string, pp: PlayerProgress) {
    const player = this.room.state.players.get(pid);
    const stage: FireStage = STAGE_ORDER[Math.min(pp.stageIndex, STAGE_ORDER.length - 1)];
    const sensor = pp.finished ? null : stageSensor(stage);
    return {
      playerId: pid,
      playerName: player?.name ?? (pp.playerName || "???"),
      stageIndex: pp.stageIndex,
      stage,
      current: pp.current,
      target: pp.target,
      finished: pp.finished,
      place: pp.finished ? pp.place : 0,
      timeMs: pp.finished ? Math.max(0, pp.finishedAt - this.roundStartedAt) : 0,
      /** On a sensor stage and tapping instead (fallback). */
      tapping: !!sensor && pp.tapping,
      /** On a sensor stage whose sensor is off or reported dead. */
      sensorOff:
        !!sensor &&
        !!player &&
        !pp.tapping &&
        (!this._sensorAllowed(pid, sensor) || !!this.sensorUnavailable.get(pid)?.has(sensor)),
    };
  }

  private _roundStartPayload() {
    const start = this.lastRoundStart!;
    return {
      round: start.round,
      totalStages: STAGE_ORDER.length,
      stages: STAGE_ORDER,
      stageTargets: start.stageTargets,
      totalDurationMs: start.totalDurationMs,
      serverTimestamp: start.serverTimestamp,
      /** Time left right now — phones and TVs count down from receipt, so a
       * device whose clock is off still shows the right time. */
      timeLeftMs: Math.max(0, this.roundEndAt - Date.now()),
      lastCall: this.lastCallAt > 0,
      players: [...this.playerProgress].map(([pid, pp]) => this._snapshot(pid, pp)),
    };
  }

  private _broadcastUpdate(force = false): void {
    const now = Date.now();
    if (!force && !this.updateDirty && now - this.lastUpdateBroadcastAt < UPDATE_HEARTBEAT_MS) {
      return;
    }

    this.broadcast("fire_update", {
      timeLeftMs: Math.max(0, this.roundEndAt - now),
      lastCall: this.lastCallAt > 0,
      players: [...this.playerProgress].map(([pid, pp]) => this._snapshot(pid, pp)),
    });
    this.updateDirty = false;
    this.lastUpdateBroadcastAt = now;
  }

  private _resultFor(pid: string, pp: PlayerProgress | undefined): FireResult {
    if (!pp) return { playerId: pid, finished: false, finishedAt: 0, stagesCompleted: 0, stageProgress: 0 };
    return {
      playerId: pid,
      finished: pp.finished,
      finishedAt: pp.finished ? pp.finishedAt : 0,
      stagesCompleted: Math.min(pp.stageIndex, STAGE_ORDER.length),
      stageProgress: pp.finished || !(pp.target > 0) ? 0 : Math.min(1, pp.current / pp.target),
    };
  }

  private _endRound(round: number, reason: RoundEndReason): void {
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = null;
    }

    // Final update.
    this._broadcastUpdate(true);

    const playerResults = [...this.playerProgress].map(([pid, pp]) => this._resultFor(pid, pp));
    this.roundResults.set(round, { playerResults });

    const { sorted, ranks } = rankResults(playerResults);
    const roundEndPayload = {
      allFinished: reason === "all_finished",
      reason,
      // Best first; `rank` is the race place (exact ties share it).
      playerResults: sorted.map((pr, i) => ({
        ...pr,
        rank: ranks[i],
        timeMs: pr.finished ? Math.max(0, pr.finishedAt - this.roundStartedAt) : 0,
        playerName:
          this.room.state.players.get(pr.playerId)?.name ??
          (this.playerProgress.get(pr.playerId)?.playerName || "???"),
      })),
    };
    this.lastRoundEnd = roundEndPayload;
    this.broadcast("fire_round_end", roundEndPayload);

    if (this.roundResolve) {
      this.roundResolve();
      this.roundResolve = null;
    }
  }
}
