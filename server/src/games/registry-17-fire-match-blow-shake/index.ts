import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import { rankSorted, pickTopNSorted } from "../../utils/ranking";
import { Heat } from "../../schema/BracketState";
import { stringSeed } from "../../utils/rng";

const UPDATE_INTERVAL_MS = 250;
const UPDATE_HEARTBEAT_MS = 1000;

/** M37: grace period before a permission-locked stage is auto-skipped. */
const PERMISSION_SKIP_GRACE_MS = 10_000;

/**
 * The four sequential stages of the fire game.
 * Each player progresses through these independently.
 */
type FireStage = "strike" | "blow" | "shake" | "extinguish";

const STAGE_ORDER: FireStage[] = ["strike", "blow", "shake", "extinguish"];

interface StageConfig {
  /** Base target value (individual per player). */
  baseTarget: number;
  /** Extra target per round (0-indexed). */
  perRound: number;
  /** The accepted input action name(s). */
  actions: string[];
  /** Base gain per input. */
  baseGain: number;
  /** For extinguish: progress is inverted (fire level starts high, must reach 0). */
  invertedProgress: boolean;
}

const STAGE_CONFIGS: Record<FireStage, StageConfig> = {
  strike: {
    baseTarget: 12,
    perRound: 3,
    actions: ["fire_strike"],
    baseGain: 1,
    invertedProgress: false,
  },
  blow: {
    baseTarget: 18,
    perRound: 4,
    actions: ["fire_blow"],
    baseGain: 1,
    invertedProgress: false,
  },
  shake: {
    baseTarget: 50,
    perRound: 10,
    actions: ["fire_shake"],
    baseGain: 3,
    invertedProgress: false,
  },
  extinguish: {
    baseTarget: 30,
    perRound: 8,
    actions: ["fire_tap"],
    baseGain: 1,
    invertedProgress: true,
  },
};

/** Per-player state tracking their individual progression through stages. */
interface PlayerProgress {
  /** Current stage index (0-3). 4 = finished all stages. */
  stageIndex: number;
  /** Accumulated input toward current stage target. */
  current: number;
  /** Target for current stage. */
  target: number;
  /** Total contribution across all stages (for scoring). */
  totalContribution: number;
  /** Whether this player finished all 4 stages. */
  finished: boolean;
  /** Timestamp when they finished (for ranking). */
  finishedAt: number;
  /** M37: when the current stage was entered, so a permission-locked player
   * (blow without mic / shake without motion) can be auto-advanced after a
   * grace period instead of being hard-stuck for the whole round. */
  stageEnteredAt: number;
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
  private roundResults = new Map<
    number,
    { playerResults: { playerId: string; finished: boolean; stagesCompleted: number; totalContribution: number; finishedAt: number }[] }
  >();

  /** The single game timer interval. */
  private updateTimer: ReturnType<typeof setInterval> | null = null;
  private roundResolve: (() => void) | null = null;
  private roundEndAt = 0;
  /** The round the safety-net timer belongs to (see runRound). */
  private activeRound = 0;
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

    this.bracketSeed = stringSeed(`${this.room.state.roomCode}:bracket`);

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
        await this.runRound(waveRoundNum);
        this.scoreRound(waveRoundNum);

        const finishersByHeat = new Map<string, Finisher[]>();
        for (const h of heats) {
          const heatPlayerIds = [...h.playerIds].filter((id): id is string => !!id);
          // Composite score folds the multi-key ordering (finished→finishedAt
          // →stagesCompleted→contribution) into one numeric key so
          // `resolveHeatFixed`'s `pickTopN` reproduces `_pickHeatAdvancers`.
          const finishers: Finisher[] = heatPlayerIds.map((pid) => {
            const pp = this.playerProgress.get(pid);
            const finished = pp?.finished ?? false;
            const finishedAt = pp?.finishedAt ?? Infinity;
            const stages = pp ? Math.min(pp.stageIndex, STAGE_ORDER.length) : 0;
            const contrib = pp?.totalContribution ?? 0;
            const score = finished
              ? 1e15 - finishedAt            // earlier finish ranks higher
              : stages * 1e8 + contrib;      // more stages, then contribution
            return { playerId: pid, score };
          });
          finishersByHeat.set(h.id, finishers);
        }
        return finishersByHeat;
      },
    });

    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
  }

  protected override async runRound(round: number): Promise<void> {
    const players = this._activePlayers();
    if (players.length < 1) {
      this.broadcast("fire_timeout", { reason: "No active players" });
      return;
    }
    // Tracks which round the safety-net timeout is scoped to (see runRound's
    // safety net guard — a stale timer must not end the NEXT round).
    this.activeRound = round;

    // Compute per-stage targets for this round.
    const stageTargets = STAGE_ORDER.map((stage) => {
      const cfg = STAGE_CONFIGS[stage];
      return Math.round(cfg.baseTarget + (round - 1) * cfg.perRound);
    });

    // Initialize per-player progress.
    this.playerProgress.clear();
    for (const p of players) {
      this.playerProgress.set(p.id, {
        stageIndex: 0,
        current: 0,
        target: stageTargets[0],
        totalContribution: 0,
        finished: false,
        finishedAt: 0,
        stageEnteredAt: Date.now(),
      });
    }

    // Total time limit: use the configured timeLimitSecs from game config.
    // Default is typically 60s, but host can set 10-120.
    const totalDurationMs = this.room.state.gameConfig.timeLimitSecs * 1000;
    const startedAt = Date.now();
    this.roundEndAt = startedAt + totalDurationMs;

    // Broadcast round start with per-player initial state.
    const roundStartPayload = {
      round,
      totalStages: STAGE_ORDER.length,
      stages: STAGE_ORDER,
      stageTargets,
      totalDurationMs,
      serverTimestamp: startedAt,
      players: players.map((p) => ({
        playerId: p.id,
        playerName: p.name,
        stageIndex: 0,
        stage: STAGE_ORDER[0],
        current: 0,
        target: stageTargets[0],
        finished: false,
      })),
    };
    this.broadcast("fire_round_start", roundStartPayload);
    this.lastRoundStart = {
      round,
      totalDurationMs,
      serverTimestamp: startedAt,
      stageTargets,
    };
    this.updateDirty = false;
    this.lastUpdateBroadcastAt = startedAt;

    // Wait for either all players to finish or time to run out.
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;

      this.updateTimer = setInterval(() => {
        this._broadcastUpdate();

        // Check: all players finished?
        const allFinished = [...this.playerProgress.values()].every((pp) => pp.finished);
        if (allFinished) {
          this._endRound(round, true);
          return;
        }

        // Check: time's up?
        if (Date.now() >= this.roundEndAt) {
          this._endRound(round, false);
          return;
        }
      }, UPDATE_INTERVAL_MS);

      // Safety net timeout. CRITICAL: this fires totalDurationMs+2s after the
      // ROUND it was scheduled for, and `roundResolve` is reused by the next
      // round — so an early-finished round N's stale net used to fire mid-round
      // N+1, call _endRound(N) on N+1's progress, resolve N+1's promise early,
      // and leave N+1 with no points (scoreRound found no roundResults entry).
      // Guard on the round it belongs to so a stale net is a no-op.
      const safetyRound = round;
      this.delay(totalDurationMs + 2000).then(() => {
        if (this.roundResolve && this.activeRound === safetyRound) {
          this._endRound(safetyRound, false);
        }
      });
    });

    await this.delay(2000);
  }

  protected override scoreRound(round: number): void {
    const result = this.roundResults.get(round);
    if (!result) return;

    // Sort by: finished first (by finishedAt), then by stagesCompleted desc, then by totalContribution desc.
    const sorted = [...result.playerResults].sort((a, b) => {
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (a.finished && b.finished) return a.finishedAt - b.finishedAt;
      if (a.stagesCompleted !== b.stagesCompleted) return b.stagesCompleted - a.stagesCompleted;
      return b.totalContribution - a.totalContribution;
    });

    // S58: byte-identical performances (equal on every sort key) now share a
    // rank, so the rank bonus no longer differs by array order. Two players
    // who finished at the same time both get the top rank bonus.
    const samePerformance = (
      a: (typeof sorted)[number],
      b: (typeof sorted)[number],
    ): boolean =>
      a.finished === b.finished &&
      a.finishedAt === b.finishedAt &&
      a.stagesCompleted === b.stagesCompleted &&
      a.totalContribution === b.totalContribution;
    const ranks = rankSorted(sorted, samePerformance);

    const players = this._activePlayers();
    const n = sorted.length;
    for (let i = 0; i < n; i++) {
      const pr = sorted[i];
      const player = players.find((p) => p.id === pr.playerId);
      if (!player) continue;

      // Points: completion bonus + rank bonus (shared rank → shared bonus)
      const completionBonus = pr.finished ? 100 : pr.stagesCompleted * 20;
      const rankBonus = Math.max(0, (n - ranks[i] + 1) * 15);
      player.score += completionBonus + rankBonus;
    }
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

    const input = data as {
      action?: string;
      power?: number;
      magnitude?: number;
      amplitude?: number;
    };
    if (!input?.action) return;

    const player = this.room.state.players.get(client.sessionId);
    if (!player || !player.isConnected || player.isEliminated) return;

    const pp = this.playerProgress.get(client.sessionId);
    if (!pp || pp.finished) return;

    const stageIdx = pp.stageIndex;
    if (stageIdx >= STAGE_ORDER.length) return;

    const stage = STAGE_ORDER[stageIdx];
    const cfg = STAGE_CONFIGS[stage];

    // Only accept actions valid for the player's current stage.
    if (!cfg.actions.includes(input.action)) return;
    if (stage === "blow" && !this.hasMicPermission(player)) return;
    if (stage === "shake" && !this.hasMotionPermission(player)) return;

    let gain = 0;

    switch (input.action) {
      case "fire_strike":
        gain = cfg.baseGain;
        break;
      case "fire_blow": {
        const amp = Number.isFinite(input.amplitude)
          ? Math.max(0.3, Math.min(3, input.amplitude as number))
          : 1;
        gain = Math.round(cfg.baseGain * amp);
        break;
      }
      case "fire_shake": {
        const mag = Number.isFinite(input.magnitude)
          ? Math.max(0.5, Math.min(3, input.magnitude as number))
          : 1;
        gain = Math.round(cfg.baseGain * mag);
        break;
      }
      case "fire_tap":
        gain = cfg.baseGain;
        break;
    }

    if (gain <= 0) return;

    pp.current += gain;
    pp.totalContribution += gain;
    this.updateDirty = true;

    // Check if player completed their current stage.
    const completed = cfg.invertedProgress
      ? pp.current >= pp.target   // For extinguish: current >= target means fire is out
      : pp.current >= pp.target;

    if (completed) {
      // Send per-player stage completion.
      this.send(client.sessionId, "fire_player_stage_complete", {
        stage,
        stageIndex: stageIdx,
      });
      // Also broadcast so TV can update.
      this.broadcast("fire_player_advanced", {
        playerId: client.sessionId,
        playerName: player.name,
        completedStage: stage,
        completedStageIndex: stageIdx,
        newStageIndex: stageIdx + 1,
        newStage: stageIdx + 1 < STAGE_ORDER.length ? STAGE_ORDER[stageIdx + 1] : null,
      });

      // Advance to next stage.
      pp.stageIndex = stageIdx + 1;
      pp.current = 0;
      pp.stageEnteredAt = Date.now();

      if (pp.stageIndex >= STAGE_ORDER.length) {
        // Player finished all stages!
        pp.finished = true;
        pp.finishedAt = Date.now();
        this.send(client.sessionId, "fire_player_finished", {});
        this.broadcast("fire_player_done", {
          playerId: client.sessionId,
          playerName: player.name,
        });
      } else {
        // Set target for next stage — we need the stageTargets. Compute inline.
        const round = this.room.state.isPracticeRound
          ? 1
          : Math.max(1, this.room.state.currentRound);
        const nextStage = STAGE_ORDER[pp.stageIndex];
        const nextCfg = STAGE_CONFIGS[nextStage];
        pp.target = Math.round(nextCfg.baseTarget + (round - 1) * nextCfg.perRound);
      }
    }
  }

  /**
   * M37: advance a permission-locked player past their current stage with no
   * contribution (they can't provide the required input). Mirrors the
   * completion path in handleInput so the TV and the player's phone stay in
   * sync.
   */
  private _autoAdvanceStage(playerId: string, pp: PlayerProgress): void {
    const stageIdx = pp.stageIndex;
    const stage = STAGE_ORDER[stageIdx];
    if (!stage) return;
    const player = this.room.state.players.get(playerId);

    this.send(playerId, "fire_player_stage_complete", { stage, stageIndex: stageIdx });
    this.broadcast("fire_player_advanced", {
      playerId,
      playerName: player?.name ?? "???",
      completedStage: stage,
      completedStageIndex: stageIdx,
      newStageIndex: stageIdx + 1,
      newStage: stageIdx + 1 < STAGE_ORDER.length ? STAGE_ORDER[stageIdx + 1] : null,
    });

    pp.stageIndex = stageIdx + 1;
    pp.current = 0;
    pp.stageEnteredAt = Date.now();

    if (pp.stageIndex >= STAGE_ORDER.length) {
      pp.finished = true;
      pp.finishedAt = Date.now();
      this.send(playerId, "fire_player_finished", {});
      this.broadcast("fire_player_done", {
        playerId,
        playerName: player?.name ?? "???",
      });
    } else {
      const round = this.room.state.isPracticeRound
        ? 1
        : Math.max(1, this.room.state.currentRound);
      const nextStage = STAGE_ORDER[pp.stageIndex];
      const nextCfg = STAGE_CONFIGS[nextStage];
      pp.target = Math.round(nextCfg.baseTarget + (round - 1) * nextCfg.perRound);
    }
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
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    const pp = this.playerProgress.get(oldId);
    if (pp) {
      this.playerProgress.delete(oldId);
      this.playerProgress.set(newId, pp);
    }
  }

  /**
   * Re-send `fire_round_start` with the players' CURRENT progress so a client
   * that refreshed mid-round leaves "waiting" and resumes its stage.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || !this.lastRoundStart) return;

    const players = [...this.playerProgress.entries()].map(([pid, pp]) => {
      const player = this.room.state.players.get(pid);
      const stage =
        pp.stageIndex < STAGE_ORDER.length
          ? STAGE_ORDER[pp.stageIndex]
          : STAGE_ORDER[STAGE_ORDER.length - 1];
      return {
        playerId: pid,
        playerName: player?.name ?? "???",
        stageIndex: pp.stageIndex,
        stage,
        current: pp.current,
        target: pp.target,
        finished: pp.finished,
      };
    });

    client.send("fire_round_start", {
      round: this.lastRoundStart.round,
      totalStages: STAGE_ORDER.length,
      stages: STAGE_ORDER,
      stageTargets: this.lastRoundStart.stageTargets,
      totalDurationMs: this.lastRoundStart.totalDurationMs,
      serverTimestamp: this.lastRoundStart.serverTimestamp,
      players,
    });
  }

  // ── Internal helpers ──────────────────────────────────────────────────────

  private _activePlayers() {
    // Include every active player in round/bracket participation.
    // Stage-specific sensor requirements are enforced in handleInput().
    return [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p));
  }

  /**
   * Pick exactly `advanceCount` advancers from a heat by round performance,
   * breaking ties at the cut deterministically with the bracket seed (S58).
   * Ordering: finished first (by finishedAt), then stagesCompleted desc, then
   * totalContribution desc.
   */
  private _pickHeatAdvancers(
    heatId: string,
    playerIds: string[],
    advanceCount: number,
  ): string[] {
    const results = playerIds.map((pid) => {
      const pp = this.playerProgress.get(pid);
      return {
        playerId: pid,
        finished: pp?.finished ?? false,
        stagesCompleted: pp ? Math.min(pp.stageIndex, STAGE_ORDER.length) : 0,
        totalContribution: pp?.totalContribution ?? 0,
        finishedAt: pp?.finishedAt ?? Infinity,
      };
    });

    results.sort((a, b) => {
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (a.finished && b.finished) return a.finishedAt - b.finishedAt;
      if (a.stagesCompleted !== b.stagesCompleted)
        return b.stagesCompleted - a.stagesCompleted;
      return b.totalContribution - a.totalContribution;
    });

    const samePerformance = (
      a: (typeof results)[number],
      b: (typeof results)[number],
    ): boolean =>
      a.finished === b.finished &&
      a.finishedAt === b.finishedAt &&
      a.stagesCompleted === b.stagesCompleted &&
      a.totalContribution === b.totalContribution;

    const seed = this.bracketSeed + stringSeed(heatId);
    const picked = pickTopNSorted(results, samePerformance, advanceCount, seed);
    return picked.map((r) => r.playerId);
  }

  private _broadcastUpdate(force = false): void {
    const now = Date.now();
    if (!force && !this.updateDirty && now - this.lastUpdateBroadcastAt < UPDATE_HEARTBEAT_MS) {
      return;
    }

    // M37: a player without the permission for their current stage (blow needs
    // mic, shake needs motion) can't register any input and would be hard-stuck
    // for the whole round. Auto-advance them after a short grace period so they
    // keep playing (they score less — no contribution — but aren't locked out).
    for (const [pid, pp] of this.playerProgress) {
      if (pp.finished) continue;
      const stage = pp.stageIndex < STAGE_ORDER.length ? STAGE_ORDER[pp.stageIndex] : null;
      if (!stage) continue;
      const player = this.room.state.players.get(pid);
      const blocked =
        (stage === "blow" && !this.hasMicPermission(player)) ||
        (stage === "shake" && !this.hasMotionPermission(player));
      if (blocked && now - pp.stageEnteredAt >= PERMISSION_SKIP_GRACE_MS) {
        this._autoAdvanceStage(pid, pp);
        this.updateDirty = true;
      }
    }

    const timeLeftMs = Math.max(0, this.roundEndAt - now);
    const playerStates = [...this.playerProgress.entries()].map(([pid, pp]) => {
      const player = this.room.state.players.get(pid);
      const stage = pp.stageIndex < STAGE_ORDER.length ? STAGE_ORDER[pp.stageIndex] : null;
      const cfg = stage ? STAGE_CONFIGS[stage] : null;
      return {
        playerId: pid,
        playerName: player?.name ?? "???",
        stageIndex: pp.stageIndex,
        stage,
        current: pp.current,
        target: pp.target,
        totalContribution: pp.totalContribution,
        finished: pp.finished,
        invertedProgress: cfg?.invertedProgress ?? false,
      };
    });

    this.broadcast("fire_update", {
      timeLeftMs,
      players: playerStates,
    });
    this.updateDirty = false;
    this.lastUpdateBroadcastAt = now;
  }

  private _endRound(round: number, allFinished: boolean): void {
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = null;
    }

    // Final update.
    this._broadcastUpdate(true);

    const playerResults = [...this.playerProgress.entries()].map(([pid, pp]) => ({
      playerId: pid,
      finished: pp.finished,
      stagesCompleted: Math.min(pp.stageIndex, STAGE_ORDER.length),
      totalContribution: pp.totalContribution,
      finishedAt: pp.finishedAt,
    }));

    this.roundResults.set(round, { playerResults });

    this.broadcast("fire_round_end", {
      allFinished,
      playerResults: playerResults.map((pr) => {
        const player = this.room.state.players.get(pr.playerId);
        return {
          ...pr,
          playerName: player?.name ?? "???",
        };
      }),
    });

    if (this.roundResolve) {
      this.roundResolve();
      this.roundResolve = null;
    }
  }
}
