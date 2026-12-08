/**
 * server/src/games/registry-14-dont-get-caught/index.ts
 *
 * "Don't Get Caught" — run from guards on a procedural stealth map.
 *
 * Game Rules
 * ──────────
 * • Players spawn on a fresh seeded tile map each round and move via joystick
 *   or device tilt.
 * • Guards wander for map coverage and respect walls (axis-sliding collision).
 * • 6 guards patrol every round (MAX_GUARDS).
 * • If a guard has LOS to a player, that player's detection meter fills.
 *   Detection is faster when the player is near the centre of the guard's
 *   vision cone (direct line of sight boost).
 *   At 100 the player is caught: respawned and a catch is charged.
 * • After CATCH_LIMIT catches the player is eliminated.
 * • Survivors score SURVIVAL_POINTS at round end, scaled by the share of the
 *   round they were actually connected (G14-2: a disconnected avatar can't
 *   be seen by guards, so it must not bank a full survival bonus or win a
 *   bracket heat by idling offline).
 *
 * Guard behaviour
 * ───────────────
 * • Smooth movement: facing angle is lerped rather than snapped — no twitching.
 * • Coverage wander: guards pick random far-off walkable destinations biased
 *   toward tiles they have not recently visited, so they sweep the whole map
 *   instead of cycling a fixed patrol loop (previously large regions stayed
 *   untouched and guards rattled along the same corridor route all round).
 * • Guards pause briefly at each destination and sweep their cone while idle.
 * • Guards collide with walls (axis-sliding), same as players.
 * • On alert (detection meter >= ALERT_THRESHOLD): enters "alert" mode.
 * • On full detection (meter >= 100): enters "chase" mode and pathfinds to
 *   the player. When the target escapes, the guard investigates its last
 *   known position before resuming wander.
 *
 * Player movement
 * ───────────────
 * • Sub-tile collision: checks four corners of the player bounding box.
 * • Player-player soft push-apart collision.
 *
 * Server Update Loop (20 Hz)
 * ──────────────────────────
 *   1. Move all guards (wall collision + smooth angle lerp)
 *   2. For each player, run LOS check against each guard
 *   3. Update detection meters (with direct LOS boost)
 *   4. Handle catches / eliminations
 *   5. Apply player-player push-apart collision
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import { pickTopNSorted } from "../../utils/ranking";
import { Heat, BracketState } from "../../schema/BracketState";
import {
  GAME_MAP,
  getSpawnPositions,
  getGuardSpawnPositions,
  getGuardStart,
  resetMap,
  refreshLegacyExports,
  getCurrentTiles,
  isWalkable,
  findPath,
  MAP_WIDTH,
  MAP_HEIGHT,
} from "../../utils/tilemap";
import { canGuardSeeTarget, hasLineOfSight } from "../../utils/los";
import { GuardState } from "../../schema/GuardState";
import { DontGetCaughtPlayerState } from "../../schema/DontGetCaughtPlayerState";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";

// ── Constants ─────────────────────────────────────────────────────────────────

const TICK_RATE_MS = 50;

/** M3/S56: minimum interval between accepted moves per player (~20 events/s). */
const MOVE_DEBOUNCE_MS = 50;

/** Base detection meter increment per tick. */
const BASE_DETECTION_INCREMENT = 2;
/**
 * Proximity multiplier for detection rate.
 * At 0 distance, detection is 1 + this value = 3x faster.
 * At GUARD_RANGE, detection is 1 + 0 = 1x (base rate).
 */
const DETECTION_PROXIMITY_MULTIPLIER = 2;
const DETECTION_DECREMENT = 2;

const BASE_GUARD_SPEED = 2.64 * 1.2; // 20% faster than previous baseline
const CHASE_SPEED_MULTIPLIER = 1.6;
const CATCH_LIMIT = 3;
const SURVIVAL_POINTS = 100;
const CAUGHT_PENALTY = 20;
const FOV_HALF_ANGLE = Math.PI / 4; // 45° each side = 90° total cone
const GUARD_RANGE = 6;
const ALERT_THRESHOLD = 30;

/** Direct LOS bonus: if angle to player is within this from center, detection is boosted. */
const DIRECT_LOS_HALF_ANGLE = Math.PI / 12; // 15° each side = 30° "direct" zone
const DIRECT_LOS_MULTIPLIER = 4; // 4x faster detection when dead center

/** Guard bounding-box half-size for wall collision (tiles). Slightly larger than players. */
const GUARD_HALF = 0.44;

/** Max guards regardless of round number. */
const MAX_GUARDS = 6;

/** Angle lerp rate (radians/tick) — controls how quickly guard turns. Higher = snappier. */
const ANGLE_LERP_RATE = 0.12;

/** Player bounding-box half-size for wall collision (tiles). Should be < 0.5. */
const PLAYER_HALF = 0.3;

/** Player-player soft push radius (tiles). */
const PLAYER_COLLISION_RADIUS = 0.55;

/** Minimum tile distance required between any two guard spawns. */
const MIN_GUARD_GUARD_DIST = 3.5;

/** Min distance (tiles) a wander destination must be from the guard. */
const WANDER_MIN_DIST = 4;

/** Walkable tiles sampled per wander target pick. Higher = broader coverage. */
const WANDER_SAMPLE_COUNT = 16;

/**
 * Recency window (ticks) for global tile coverage. Tiles any guard occupied
 * within this window are deprioritised for new wander targets, so the pack
 * spreads itself across the whole map instead of clustering on the same
 * corridors. 120 ticks @ 20 Hz = 6s.
 */
const RECENT_GLOBAL_WINDOW = 120;

/** Max score penalty applied to a tile occupied by any guard within the window. */
const RECENT_GLOBAL_PENALTY = 10;

/** Max ticks a guard hesitates at a waypoint before moving on. */
const IDLE_TICKS_MAX = 12;

/** Ticks after which a remembered last-seen player position goes stale. */
const LAST_SEEN_STALE_TICKS = 120;

// ── Input message type ────────────────────────────────────────────────────────

interface InputMessage {
  action: "move";
  dx?: number;
  dy?: number;
}

// ── Guard runtime state (not in schema) ──────────────────────────────────────

interface GuardRuntime {
  id: string;
  /** Small per-guard speed variance to reduce synchronisation. */
  speedMultiplier: number;
  /** BFS-computed path (list of tile centres). Empty = no active path. */
  bfsPath: Array<{ x: number; y: number }>;
  /** Tick count since last BFS recompute — prevents recomputing every tick. */
  bfsAge: number;
  /** Previous position for stuck detection. */
  prevX: number;
  prevY: number;
  /** Number of consecutive ticks with negligible movement. */
  stuckTicks: number;
  /** Current wander destination (tile centre). Null = needs a new target. */
  wanderTarget: { x: number; y: number } | null;
  /** Ticks of idle hesitation remaining after arriving at a waypoint. */
  idleTicks: number;
  /** Last position where this guard actually saw a player (investigation). */
  lastKnownPos: { x: number; y: number } | null;
  /** Tick at which lastKnownPos was recorded. */
  lastKnownAt: number;
}

/** Number of ticks with negligible movement before forcing BFS recompute. */
const STUCK_TICK_THRESHOLD = 4;
/** Distance threshold (tiles) below which a guard is considered "not moving". */
const STUCK_DISTANCE_THRESHOLD = 0.02;

// ── Angle lerp helper ─────────────────────────────────────────────────────────

/** Lerp between two angles (radians) taking the shortest arc. */
function lerpAngle(current: number, target: number, t: number): number {
  let diff = target - current;
  while (diff > Math.PI)  diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return current + diff * t;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class DontGetCaughtGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = true;
  static override bracketCapable = true;
  /** Advertised 1–12 players; solo play is supported in normal mode, and the
   * 1v1 bracket path self-guards at ≥2 entrants (onLoad). */
  static override minPlayers = 1;
  static override maxPlayers = 12;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  private guardSpeed: number = BASE_GUARD_SPEED;
  private tickInterval: ReturnType<typeof setInterval> | null = null;
  private roundTimeout: ReturnType<typeof setTimeout> | null = null;
  private caughtThisRound = new Map<string, number>();
  /**
   * Bracket mode: the players in this wave's heats. Anyone else who is not
   * eliminated (a side champion waiting out the other side's extra wave) is
   * benched — not spawned, invisible to guards, input ignored, no points.
   * Null outside bracket waves.
   */
  private waveParticipants: Set<string> | null = null;
  private roundResolve: (() => void) | null = null;
  private currentRound = 0;
  private guardRuntimes: GuardRuntime[] = [];

  /** Walkable tile list for the current map — rebuilt each round for wander
   * target selection. */
  private walkableTiles: Array<{ x: number; y: number }> = [];

  /** Total update ticks elapsed this round — used to timestamp guard memory. */
  private tickCount = 0;

  /** G14-2: ticks each player spent connected (and in play) this round. */
  private connectedTicks = new Map<string, number>();

  /**
   * Tick each tile was last occupied by any guard (global coverage memory).
   * Wander targets avoid recently-occupied tiles so the pack spreads out.
   */
  private tileLastVisitAt: Int32Array | null = null;

  /** M3/S56: last accepted move per player (ms), to enforce a per-move budget
   * that caps effective speed at the intended ~20 events/s (the global 60 msg/s
   * limiter alone allowed ~3× the designed speed). */
  private lastMoveAt = new Map<string, number>();

  /** Seed for bracket randomization. */
  private bracketSeed = 0;

  /** Seed used for guard spawn / patrol variation each round. */
  private guardPatrolSeed = 1;

  /** Seeded per-round guard decision RNG. */
  private guardDecisionRng: () => number = seededRng(1);

  /**
   * Get (creating if needed) the replicated per-player game state for a
   * sessionId. Entries live on `room.state.dgcPlayers`, keyed by sessionId —
   * off the global PlayerState shared by all games (Q9).
   */
  private _dgc(sessionId: string): DontGetCaughtPlayerState {
    let s = this.room.state.dgcPlayers.get(sessionId);
    if (!s) {
      s = new DontGetCaughtPlayerState();
      this.room.state.dgcPlayers.set(sessionId, s);
    }
    return s;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // Clear guards — map is regenerated per round in runRound()
    this.room.state.guards.clear();

    // Initialise player fields (positions assigned in runRound after map is ready)
    for (const p of this.room.state.players.values()) {
      p.isEliminated = false;
      p.isReady = false;
      const dgc = this._dgc(p.id);
      dgc.isDetected = false;
      dgc.detectionMeter = 0;
      dgc.timesCaught = 0;
    }

    this.bracketSeed = stringSeed(`${this.seedPrefix}:bracket`);

    // If bracket mode, build the fixed-tree bracket (§3.5)
    if (this.room.state.gameConfig.matchMode === "1v1_bracket") {
      const playerIds = [...this.room.state.players.values()]
        .filter((p) => this.isPlayerActive(p))
        .map((p) => p.id);
      if (playerIds.length >= 2) {
        const bracket = buildFixedBracket(playerIds, this.bracketSeed);
        this.room.state.bracket = bracket;
      }
    }
  }

  /**
   * Override runRounds for bracket mode: drive the fixed-tree wave runner.
   * All players in the current wave play simultaneously on the same map;
   * after scoring, each heat is resolved by survival (fewest catches, lowest
   * detection) via `resolveHeatFixed` (deterministic tiebreak — S11).
   */
  protected override async runRounds(): Promise<void> {
    if (this.room.state.gameConfig.matchMode !== "1v1_bracket") {
      return super.runRounds();
    }

    const bracket = this.room.state.bracket;
    if (!bracket || bracket.totalWaves <= 0) return;

    if (this.hasPracticeRound()) {
      await this._runBracketPracticeRound();
    }

    this.broadcast("bracket_init", {
      totalPlayers: [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p)).length,
      totalWaves: bracket.totalWaves,
    });

    await this.runBracketWaves({
      runWave: async (waveIndex, heats) => {
        const waveRoundNum = waveIndex + 1;
        const participants = new Set<string>();
        for (const h of heats) for (const id of h.playerIds) if (id) participants.add(id);
        this.waveParticipants = participants;
        try {
          // Reset per-round elimination fields for active players (bracket
          // uses its own elimination, not in-round elimination).
          for (const p of this.room.state.players.values()) {
            if (!p.isEliminated) {
              const dgc = this._dgc(p.id);
              dgc.timesCaught = 0;
              dgc.detectionMeter = 0;
              dgc.isDetected = false;
            }
          }

          await this.runRound(waveRoundNum);
          this.scoreRound(waveRoundNum);

          // Who was caught out this wave, read before the un-eliminate pass
          // below clears the flag for everyone still in the bracket.
          const caughtOut = new Set(
            [...this.room.state.players.values()].filter((p) => p.isEliminated).map((p) => p.id),
          );

          // Un-eliminate players caught out during the round who still appear
          // in an upcoming heat — bracket elimination is driven by the runner
          // after `resolveHeatFixed`, not by in-round catches.
          for (const p of this.room.state.players.values()) {
            if (p.isEliminated && this._isPlayerInBracket(p.id, bracket)) {
              p.isEliminated = false;
            }
          }

          const finishersByHeat = new Map<string, Finisher[]>();
          for (const h of heats) {
            const heatPlayerIds = [...h.playerIds].filter((id): id is string => !!id);
            const finishers: Finisher[] = heatPlayerIds.map((pid) => ({
              playerId: pid,
              score: this._heatScore(pid, caughtOut),
            }));
            finishersByHeat.set(h.id, finishers);
          }
          return finishersByHeat;
        } finally {
          this.waveParticipants = null;
        }
      },
    });

    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
  }

  protected override async runRound(round: number): Promise<void> {
    this.currentRound = round;
    this.caughtThisRound.clear();
    this.connectedTicks.clear();
    const isPractice = this.isPracticeRoundNow();
    // G14-3: the clients' round timer reads state.roundDurationSecs. The
    // bracket runner never set it, so bracket waves showed a stale value (60)
    // while the server ran gameConfig.timeLimitSecs.
    this.room.state.roundDurationSecs = this.room.state.gameConfig.timeLimitSecs;

    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
      this.roundTimeout = null;
    }

    // Refresh the fixed map exports each round so all clients receive the same layout
    const seed = stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:map`);
    this.guardPatrolSeed = seed ^ 0x9e3779b9;
    this.guardDecisionRng = seededRng(this.guardPatrolSeed);
    resetMap(seed);
    refreshLegacyExports();

    // Broadcast new tile data to clients
    this.room.state.mapTiles  = JSON.stringify(getCurrentTiles());
    this.room.state.mapWidth  = MAP_WIDTH;
    this.room.state.mapHeight = MAP_HEIGHT;

    // Reset per-round player state and place them in the new map
    const mapCenter = { x: MAP_WIDTH / 2, y: MAP_HEIGHT / 2 };
    const spawnPositions = [...getSpawnPositions()].sort((a, b) => {
      const aDist = Math.hypot(a.x + 0.5 - mapCenter.x, a.y + 0.5 - mapCenter.y);
      const bDist = Math.hypot(b.x + 0.5 - mapCenter.x, b.y + 0.5 - mapCenter.y);
      return bDist - aDist;
    });
    const players = [...this.room.state.players.values()];
    players.forEach((p, i) => {
      if (this._inPlay(p)) {
        const dgc = this._dgc(p.id);
        dgc.isDetected = false;
        dgc.detectionMeter = 0;
        dgc.timesCaught = 0;
        const spawn = spawnPositions[i % spawnPositions.length];
        dgc.x = spawn.x + 0.5;
        dgc.y = spawn.y + 0.5;
      } else if (!p.isEliminated) {
        // Benched for this wave: off the map (the TV skips x < 0).
        const dgc = this._dgc(p.id);
        dgc.isDetected = false;
        dgc.detectionMeter = 0;
        dgc.x = -1;
        dgc.y = -1;
      }
    });

    // Spawn guards as centrally as possible every round.
    this._spawnGuards(MAX_GUARDS);

    const roundDurationMs = this.room.state.gameConfig.timeLimitSecs * 1000;

    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
      this.tickInterval = setInterval(() => this._tick(), TICK_RATE_MS);
      this.roundTimeout = setTimeout(() => this._endRound(), roundDurationMs);
    });

    // GX-05: practice-round catches/eliminations must not carry into round 1
    // (runRound only resets players who are still in play).
    if (isPractice) this._resetPracticeOutcome();
  }

  /** GX-05: clear everything the unscored practice round did to players. */
  private _resetPracticeOutcome(): void {
    for (const p of this.room.state.players.values()) {
      p.isEliminated = false;
      const dgc = this.room.state.dgcPlayers.get(p.id);
      if (dgc) {
        dgc.isDetected = false;
        dgc.detectionMeter = 0;
        dgc.timesCaught = 0;
      }
    }
    this.caughtThisRound.clear();
    this.connectedTicks.clear();
  }

  /**
   * One wave's result for a heat player, higher is better. The composite
   * folds the multi-key ordering (tier → fewest catches → lowest detection)
   * into one number so `resolveHeatFixed` reproduces `_pickHeatAdvancers`.
   * G14-2: three tiers, so a player who sat the heat out disconnected
   * (guards can't see them, so they are never caught) ranks below everyone
   * who played, including players caught out:
   *   present & surviving  >  present but caught out  >  absent.
   */
  private _heatScore(pid: string, caughtOut: ReadonlySet<string>): number {
    const catches = this.caughtThisRound.get(pid) ?? 0;
    const player = this.room.state.players.get(pid);
    const meter = this.room.state.dgcPlayers.get(pid)?.detectionMeter ?? 100;
    const eliminated = !player || caughtOut.has(pid);
    const absent = !this._wasPresentForRound(pid);
    const tier = absent ? 0 : eliminated ? 1e12 : 2e12;
    return tier - catches * 1e6 - meter;
  }

  /** Not eliminated and, during a bracket wave, in one of the wave's heats. */
  private _inPlay(p: { id: string; isEliminated: boolean }): boolean {
    return !p.isEliminated && (!this.waveParticipants || this.waveParticipants.has(p.id));
  }

  /** G14-2: share of this round's ticks the player was connected (0–1). */
  private _connectedFraction(sessionId: string): number {
    if (this.tickCount <= 0) {
      return this.room.state.players.get(sessionId)?.isConnected ? 1 : 0;
    }
    return Math.min(1, (this.connectedTicks.get(sessionId) ?? 0) / this.tickCount);
  }

  /** G14-2: connected at round end and for at least half of the round. */
  private _wasPresentForRound(sessionId: string): boolean {
    const player = this.room.state.players.get(sessionId);
    if (!player?.isConnected) return false;
    return this._connectedFraction(sessionId) >= 0.5;
  }

  protected override scoreRound(_round: number): void {
    for (const p of this.room.state.players.values()) {
      if (this._inPlay(p)) {
        // G14-2: scale the survival bonus by time actually connected.
        p.score += Math.round(SURVIVAL_POINTS * this._connectedFraction(p.id));
      }
      const caught = this.caughtThisRound.get(p.id) ?? 0;
      p.score = Math.max(0, p.score - caught * CAUGHT_PENALTY);
    }

    // Adaptive difficulty: speed up guards if the round was easy
    const totalPlayers = this.room.state.players.size;
    const caughtCount = [...this.caughtThisRound.values()].filter((n) => n > 0).length;
    if (caughtCount < totalPlayers / 2) {
      this.guardSpeed = Math.min(this.guardSpeed * 1.15, BASE_GUARD_SPEED * 2);
    } else {
      this.guardSpeed = Math.max(this.guardSpeed * 0.95, BASE_GUARD_SPEED);
    }
  }

  override handleInput(client: Client, data: unknown): void {
    if (this.room.state.phase !== "in_round") return;
    if (!data || typeof data !== "object") return;
    const player = this.room.state.players.get(client.sessionId);
    if (!player || !this._inPlay(player)) return;

    const input = data as InputMessage;
    if (input.action === "move" && input.dx !== undefined && input.dy !== undefined) {
      if (typeof input.dx !== "number" || typeof input.dy !== "number" || !Number.isFinite(input.dx) || !Number.isFinite(input.dy)) return;
      this._handleMove(player.id, input.dx, input.dy);
    }
  }

  override teardown(): void {
    super.teardown();
    this.waveParticipants = null;
    if (this.tickInterval) {
      clearInterval(this.tickInterval);
      this.tickInterval = null;
    }
    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
      this.roundTimeout = null;
    }
    this.room.state.guards.clear();
    this.room.state.dgcPlayers.clear();
    this.lastMoveAt.clear();
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // Migrate the player's accumulated catch count and bracket entries so a
    // page refresh mid-round preserves their catch penalty instead of
    // resetting it to 0 (which was a scoring advantage) and keeps their
    // bracket placement (S52).
    if (this.caughtThisRound.has(oldId)) {
      const catches = this.caughtThisRound.get(oldId)!;
      this.caughtThisRound.delete(oldId);
      this.caughtThisRound.set(newId, (this.caughtThisRound.get(newId) ?? 0) + catches);
    }
    if (this.connectedTicks.has(oldId)) {
      const ticks = this.connectedTicks.get(oldId)!;
      this.connectedTicks.delete(oldId);
      this.connectedTicks.set(newId, (this.connectedTicks.get(newId) ?? 0) + ticks);
    }
    const lastMove = this.lastMoveAt.get(oldId);
    if (lastMove !== undefined) {
      this.lastMoveAt.delete(oldId);
      this.lastMoveAt.set(newId, lastMove);
    }
    // Migrate the replicated per-player game state to the new sessionId.
    const dgc = this.room.state.dgcPlayers.get(oldId);
    if (dgc) {
      this.room.state.dgcPlayers.delete(oldId);
      this.room.state.dgcPlayers.set(newId, dgc);
    }
    this._replaceBracketPlayerId(oldId, newId);
    if (this.waveParticipants?.delete(oldId)) this.waveParticipants.add(newId);
  }

  override onPlayerDropped(sessionId: string): void {
    // A permanently-removed slot leaves orphaned per-session state behind:
    // dgcPlayers is replicated to every client, and lastMoveAt/caughtThisRound
    // linger until the next round. Clean them up (onPlayerReconnected already
    // migrated the state for grace-period reconnects, so deleting here can't
    // lose an in-flight player).
    this.room.state.dgcPlayers.delete(sessionId);
    this.lastMoveAt.delete(sessionId);
    this.caughtThisRound.delete(sessionId);
    this.connectedTicks.delete(sessionId);
  }

  /** Remap a player's sessionId across all bracket heats/advancers. */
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

  // ── Guard spawning ────────────────────────────────────────────────────────

  private _spawnGuards(count: number): void {
    this.room.state.guards.clear();
    this.guardRuntimes = [];
    this.tickCount = 0;

    // Cache the walkable tile list for this map — used for wander targeting.
    this.walkableTiles = [];
    for (let row = 0; row < MAP_HEIGHT; row++) {
      for (let col = 0; col < MAP_WIDTH; col++) {
        if (isWalkable(col, row)) this.walkableTiles.push({ x: col, y: row });
      }
    }
    this.tileLastVisitAt = new Int32Array(MAP_WIDTH * MAP_HEIGHT).fill(-100_000);

    const guardSpawnPositions = this._buildGuardSpawnOrder(getGuardSpawnPositions(), count);
    if (this.walkableTiles.length === 0 || guardSpawnPositions.length === 0) return;

    for (let i = 0; i < count; i++) {
      const g = new GuardState();
      const key = String(i);
      g.id = key;

      const spawn = guardSpawnPositions[i % guardSpawnPositions.length] ?? getGuardStart();
      g.x = spawn.x + 0.5;
      g.y = spawn.y + 0.5;
      g.facingAngle = this.guardDecisionRng() * Math.PI * 2;
      g.patrolIndex = 0;
      g.guardMode = "patrol";
      g.targetPlayerId = "";

      const rt: GuardRuntime = {
        id: key,
        speedMultiplier: 1 + this.guardDecisionRng() * 0.12,
        bfsPath: [],
        bfsAge: 0,
        prevX: g.x,
        prevY: g.y,
        stuckTicks: 0,
        wanderTarget: null,
        idleTicks: 0,
        lastKnownPos: null,
        lastKnownAt: 0,
      };
      this.guardRuntimes.push(rt);

      // Give each guard an immediate, spread-out destination so they fan out
      // across the map instead of all heading for the same corridor.
      rt.wanderTarget = this._pickWanderTarget(g, rt);

      this.room.state.guards.set(key, g);
    }
  }

  // ── Tick ──────────────────────────────────────────────────────────────────

  private _tick(): void {
    this.tickCount++;
    // G14-2: track who is actually connected this tick. Presence is counted
    // independently of elimination: a player caught out mid-round was still
    // there, and must not rank as "absent" in bracket scoring.
    for (const p of this.room.state.players.values()) {
      if (p.isConnected) {
        this.connectedTicks.set(p.id, (this.connectedTicks.get(p.id) ?? 0) + 1);
      }
    }
    this._moveAllGuards();
    this._checkDetections();
    this._applyPlayerCollisions();
    this._checkRoundEnd();
  }

  // ── Guard movement ────────────────────────────────────────────────────────

  private _moveAllGuards(): void {
    const dt = TICK_RATE_MS / 1000;

    for (let i = 0; i < this.guardRuntimes.length; i++) {
      const rt = this.guardRuntimes[i];
      const guard = this.room.state.guards.get(rt.id);
      if (!guard) continue;

      const patrolSpeed = this.guardSpeed * rt.speedMultiplier * dt;
      const chaseSpeed = patrolSpeed * CHASE_SPEED_MULTIPLIER;

      rt.bfsAge++;

      // Record the tile this guard occupies for global coverage dispersion.
      if (this.tileLastVisitAt) {
        this.tileLastVisitAt[Math.floor(guard.y) * MAP_WIDTH + Math.floor(guard.x)] = this.tickCount;
      }

      // ── Chase mode: pathfind towards target player ─────────────────────
      if (guard.guardMode === "chase" && guard.targetPlayerId) {
        const target = this.room.state.players.get(guard.targetPlayerId);
        const targetDgc = this.room.state.dgcPlayers.get(guard.targetPlayerId);
        if (!target || !targetDgc || !this._inPlay(target) || !target.isConnected) {
          // Target gone — investigate where we last saw them, then wander.
          this._transitionToPatrol(guard, rt);
        } else {
          // Recompute BFS path every 10 ticks (0.5s) or if no path
          if (rt.bfsPath.length === 0 || rt.bfsAge >= 10) {
            const newPath = findPath(guard.x, guard.y, targetDgc.x, targetDgc.y);
            if (newPath && newPath.length > 0) {
              rt.bfsPath = newPath;
            }
            rt.bfsAge = 0;
          }

          // Follow BFS path
          if (rt.bfsPath.length > 0) {
            const nextWp = rt.bfsPath[0];
            const result = this._moveTowardsSmooth(
              guard, nextWp.x, nextWp.y,
              chaseSpeed,
            );
            if (result.arrived) {
              rt.bfsPath.shift();
            } else if (result.blocked) {
              // Path step blocked — recompute next tick
              rt.bfsPath = [];
              rt.bfsAge = 10;
            }
          } else {
            // No BFS path — fall back to direct movement (close range)
            const result = this._moveTowardsSmooth(
              guard, targetDgc.x, targetDgc.y,
              chaseSpeed,
            );
            if (result.blocked) {
              this._transitionToPatrol(guard, rt);
            }
          }
        }
        continue;
      }

      // ── Patrol mode: coverage wander ──────────────────────────────────
      this._runPatrol(guard, rt, patrolSpeed);
    }
  }

  /**
   * Patrol tick: hesitate at a waypoint, otherwise move toward the current
   * wander destination, picking a fresh one on arrival.
   */
  private _runPatrol(guard: GuardState, rt: GuardRuntime, patrolSpeed: number): void {
    // Idle hesitation after arriving at a destination — gives patrols a
    // natural rhythm and players breathing room. The cone sweeps while idle
    // instead of standing frozen.
    if (rt.idleTicks > 0) {
      rt.idleTicks--;
      guard.facingAngle += (this.guardDecisionRng() - 0.5) * 0.06;
      rt.prevX = guard.x;
      rt.prevY = guard.y;
      rt.stuckTicks = 0;
      return;
    }

    if (!rt.wanderTarget) {
      rt.wanderTarget = this._pickWanderTarget(guard, rt);
      if (!rt.wanderTarget) return; // no walkable tiles — stay put
    }

    const targetX = rt.wanderTarget.x;
    const targetY = rt.wanderTarget.y;

    // Try direct movement first; if blocked, use BFS pathfinding.
    const hasDirectRoute = hasLineOfSight(
      GAME_MAP,
      { x: guard.x, y: guard.y },
      { x: targetX, y: targetY },
    );
    const moveResult = hasDirectRoute
      ? this._moveTowardsSmooth(guard, targetX, targetY, patrolSpeed)
      : { arrived: false, blocked: true };

    // ── Stuck detection: track position delta across ticks ──
    const posDist = Math.hypot(guard.x - rt.prevX, guard.y - rt.prevY);
    rt.prevX = guard.x;
    rt.prevY = guard.y;

    if (posDist < STUCK_DISTANCE_THRESHOLD) {
      rt.stuckTicks++;
    } else {
      rt.stuckTicks = 0;
    }

    const isStuck = rt.stuckTicks >= STUCK_TICK_THRESHOLD;

    if (moveResult.arrived) {
      this._arriveAtWanderTarget(rt);
    } else if (moveResult.blocked || isStuck) {
      this._navigateStuckGuard(guard, rt, targetX, targetY, patrolSpeed);
    } else {
      // Moving fine with direct movement — clear any stale BFS path
      if (rt.bfsPath.length > 0) rt.bfsPath = [];
    }
  }

  /**
   * Pick a new wander destination: sample walkable tiles, prefer ones far from
   * the guard and not recently visited, with random jitter so patrols look
   * organic. This is what pushes guards into every pocket of the map.
   */
  private _pickWanderTarget(
    guard: GuardState,
    rt: GuardRuntime,
  ): { x: number; y: number } | null {
    if (this.walkableTiles.length === 0) return null;

    let best: { x: number; y: number } | null = null;
    let bestScore = -Infinity;

    for (let i = 0; i < WANDER_SAMPLE_COUNT; i++) {
      const tile = this.walkableTiles[Math.floor(this.guardDecisionRng() * this.walkableTiles.length)];
      const cx = tile.x + 0.5;
      const cy = tile.y + 0.5;
      const dist = Math.hypot(cx - guard.x, cy - guard.y);
      if (dist < WANDER_MIN_DIST) continue;

      // Penalise tiles any guard occupied recently so the pack disperses to
      // untouched pockets instead of re-walking the same corridors.
      let coveragePenalty = 0;
      const lastVisit = this.tileLastVisitAt ? this.tileLastVisitAt[tile.y * MAP_WIDTH + tile.x] : -100_000;
      const age = this.tickCount - lastVisit;
      if (age < RECENT_GLOBAL_WINDOW) {
        coveragePenalty = RECENT_GLOBAL_PENALTY * (1 - age / RECENT_GLOBAL_WINDOW);
      }

      // Distance spreads guards, jitter breaks ties + adds organic variety.
      const score = dist * 2 - coveragePenalty + this.guardDecisionRng() * 5;
      if (score > bestScore) {
        bestScore = score;
        best = { x: cx, y: cy };
      }
    }

    // Extremely unlikely fallback: all samples were within min-dist. Take the
    // farthest sample regardless so the guard never freezes.
    if (!best) {
      let farthestDist = -1;
      for (let i = 0; i < WANDER_SAMPLE_COUNT; i++) {
        const tile = this.walkableTiles[Math.floor(this.guardDecisionRng() * this.walkableTiles.length)];
        const dist = Math.hypot(tile.x + 0.5 - guard.x, tile.y + 0.5 - guard.y);
        if (dist > farthestDist) {
          farthestDist = dist;
          best = { x: tile.x + 0.5, y: tile.y + 0.5 };
        }
      }
    }

    return best;
  }

  /** Arrived at the current destination — set up a brief hesitation. */
  private _arriveAtWanderTarget(rt: GuardRuntime): void {
    rt.wanderTarget = null;
    rt.bfsPath = [];
    rt.stuckTicks = 0;
    rt.idleTicks = Math.floor(this.guardDecisionRng() * (IDLE_TICKS_MAX + 1));
  }

  /** Guard is blocked/stuck on the way to its destination — BFS around walls. */
  private _navigateStuckGuard(
    guard: GuardState,
    rt: GuardRuntime,
    targetX: number,
    targetY: number,
    speed: number,
  ): void {
    if (rt.bfsPath.length === 0 || rt.bfsAge >= 4) {
      const newPath = findPath(guard.x, guard.y, targetX, targetY);
      if (newPath && newPath.length > 0) {
        rt.bfsPath = newPath;
      } else {
        // Destination unreachable — bail to a fresh waypoint instead of
        // grinding against the wall.
        rt.wanderTarget = null;
        rt.bfsPath = [];
        rt.stuckTicks = 0;
      }
      rt.bfsAge = 0;
    }

    if (rt.bfsPath.length > 0) {
      const nextStep = rt.bfsPath[0];
      const bfsResult = this._moveTowardsSmooth(guard, nextStep.x, nextStep.y, speed);
      if (bfsResult.arrived) {
        rt.bfsPath.shift();
        rt.stuckTicks = 0;
      } else if (bfsResult.blocked) {
        // BFS step also blocked — recompute
        rt.bfsPath = [];
        rt.bfsAge = 4;
      }
    }
  }

  /** Leave chase mode. Investigate the last-seen player position while fresh,
   * otherwise resume random wander. */
  private _transitionToPatrol(guard: GuardState, rt: GuardRuntime): void {
    guard.guardMode = "patrol";
    guard.targetPlayerId = "";
    rt.bfsPath = [];
    rt.idleTicks = 0;

    if (
      rt.lastKnownPos &&
      this.tickCount - rt.lastKnownAt < LAST_SEEN_STALE_TICKS &&
      isWalkable(Math.floor(rt.lastKnownPos.x), Math.floor(rt.lastKnownPos.y))
    ) {
      rt.wanderTarget = { ...rt.lastKnownPos };
    } else {
      rt.wanderTarget = this._pickWanderTarget(guard, rt);
    }
  }

  private _runtimeForGuard(guardId: string): GuardRuntime | null {
    return this.guardRuntimes.find((rt) => rt.id === guardId) ?? null;
  }

  /**
   * Move entity towards (targetX, targetY) at most `speed` tiles.
   * Guards respect wall collision with axis-sliding (same as players).
   * Facing angle is lerped — no snapping to prevent twitching.
   * Returns { arrived: true } when at destination, { blocked: true } when
   * fully blocked by walls (no axis could slide), or neither.
   */
  private _moveTowardsSmooth(
    entity: { x: number; y: number; facingAngle: number },
    targetX: number,
    targetY: number,
    speed: number,
  ): { arrived: boolean; blocked: boolean } {
    const dx = targetX - entity.x;
    const dy = targetY - entity.y;
    const dist = Math.sqrt(dx * dx + dy * dy);

    if (dist < 0.05) return { arrived: true, blocked: false };

    const desiredAngle = Math.atan2(dy, dx);

    let moveX: number;
    let moveY: number;
    if (dist <= speed) {
      moveX = targetX;
      moveY = targetY;
    } else {
      moveX = entity.x + (dx / dist) * speed;
      moveY = entity.y + (dy / dist) * speed;
    }

    if (this._guardPositionWalkable(moveX, moveY)) {
      entity.facingAngle = lerpAngle(entity.facingAngle, desiredAngle, ANGLE_LERP_RATE);
      entity.x = moveX;
      entity.y = moveY;
      return { arrived: dist <= speed, blocked: false };
    }

    const candidates: Array<{ x: number; y: number; angle: number; score: number }> = [];

    if (this._guardPositionWalkable(moveX, moveY)) {
      candidates.push({
        x: moveX,
        y: moveY,
        angle: desiredAngle,
        score: this._scoreGuardMoveCandidate(entity.x, entity.y, moveX, moveY, desiredAngle, targetX, targetY),
      });
    }

    if (this._guardPositionWalkable(moveX, entity.y)) {
      candidates.push({
        x: moveX,
        y: entity.y,
        angle: Math.atan2(0, moveX - entity.x),
        score: this._scoreGuardMoveCandidate(entity.x, entity.y, moveX, entity.y, desiredAngle, targetX, targetY),
      });
    }

    if (this._guardPositionWalkable(entity.x, moveY)) {
      candidates.push({
        x: entity.x,
        y: moveY,
        angle: Math.atan2(moveY - entity.y, 0),
        score: this._scoreGuardMoveCandidate(entity.x, entity.y, entity.x, moveY, desiredAngle, targetX, targetY),
      });
    }

    for (const offset of [Math.PI / 6, -Math.PI / 6, Math.PI / 3, -Math.PI / 3, Math.PI / 2, -Math.PI / 2]) {
      const turnAngle = desiredAngle + offset;
      const candidateX = entity.x + Math.cos(turnAngle) * speed;
      const candidateY = entity.y + Math.sin(turnAngle) * speed;
      if (!this._guardPositionWalkable(candidateX, candidateY)) continue;

      candidates.push({
        x: candidateX,
        y: candidateY,
        angle: turnAngle,
        score: this._scoreGuardMoveCandidate(entity.x, entity.y, candidateX, candidateY, desiredAngle, targetX, targetY),
      });
    }

    if (candidates.length === 0) {
      return { arrived: false, blocked: true };
    }

    candidates.sort((a, b) => b.score - a.score);
    const bestMove = candidates[0];
    entity.facingAngle = lerpAngle(entity.facingAngle, bestMove.angle, ANGLE_LERP_RATE);
    entity.x = bestMove.x;
    entity.y = bestMove.y;

    const remainingDist = Math.hypot(targetX - entity.x, targetY - entity.y);
    return { arrived: remainingDist < 0.05, blocked: false };
  }

  /**
   * Returns true only if all 4 corners of the guard bounding box at (x, y)
   * are on walkable tiles.
   */
  private _guardPositionWalkable(x: number, y: number): boolean {
    const h = GUARD_HALF;
    return (
      isWalkable(Math.floor(x - h), Math.floor(y - h)) &&
      isWalkable(Math.floor(x + h), Math.floor(y - h)) &&
      isWalkable(Math.floor(x - h), Math.floor(y + h)) &&
      isWalkable(Math.floor(x + h), Math.floor(y + h))
    );
  }

  private _scoreGuardMoveCandidate(
    startX: number,
    startY: number,
    nextX: number,
    nextY: number,
    desiredAngle: number,
    targetX: number,
    targetY: number,
  ): number {
    const currentDist = Math.hypot(targetX - startX, targetY - startY);
    const nextDist = Math.hypot(targetX - nextX, targetY - nextY);
    const moveAngle = Math.atan2(nextY - startY, nextX - startX);
    const anglePenalty = Math.abs(this._normalizeAngle(moveAngle - desiredAngle));
    const probeDistance = 0.35;
    const probeX = nextX + Math.cos(moveAngle) * probeDistance;
    const probeY = nextY + Math.sin(moveAngle) * probeDistance;
    const clearanceBonus = this._guardPositionWalkable(probeX, probeY) ? 0.35 : 0;

    return (currentDist - nextDist) * 4 + clearanceBonus - anglePenalty;
  }

  private _normalizeAngle(angle: number): number {
    let normalized = angle;
    while (normalized > Math.PI) normalized -= Math.PI * 2;
    while (normalized < -Math.PI) normalized += Math.PI * 2;
    return normalized;
  }

  private _buildGuardSpawnOrder(
    spawnPositions: Array<{ x: number; y: number }>,
    count: number,
  ): Array<{ x: number; y: number }> {
    if (spawnPositions.length <= 1 || count <= 1) {
      return spawnPositions.map((spawn) => ({ ...spawn }));
    }

    const remaining = seededShuffle(
      spawnPositions.map((spawn) => ({ ...spawn })),
      this.guardPatrolSeed ^ 0x27d4eb2d,
    );
    const ordered: Array<{ x: number; y: number }> = [];

    while (ordered.length < Math.min(count, spawnPositions.length) && remaining.length > 0) {
      if (ordered.length === 0) {
        const first = remaining.shift();
        if (first) ordered.push(first);
        continue;
      }

      let bestIndex = 0;
      let bestScore = -Infinity;
      const lastSelected = ordered[ordered.length - 1] ?? ordered[0];

      for (let i = 0; i < remaining.length; i++) {
        const candidate = remaining[i];
        if (!candidate) continue;

        const minDist = ordered.reduce(
          (best, selected) => Math.min(best, Math.hypot(candidate.x - selected.x, candidate.y - selected.y)),
          Infinity,
        );
        const distFromLast = lastSelected
          ? Math.hypot(candidate.x - lastSelected.x, candidate.y - lastSelected.y)
          : 0;
        const separationBonus = minDist >= MIN_GUARD_GUARD_DIST ? 10 : 0;
        const score = separationBonus + minDist * 2 + distFromLast + this.guardDecisionRng() * 0.01;

        if (score > bestScore) {
          bestScore = score;
          bestIndex = i;
        }
      }

      const [selected] = remaining.splice(bestIndex, 1);
      if (selected) {
        ordered.push(selected);
      }
    }

    return ordered;
  }

  // ── Detection ─────────────────────────────────────────────────────────────

  private _checkDetections(): void {
    for (const player of this.room.state.players.values()) {
      if (!player.isConnected || !this._inPlay(player)) continue;

      const dgc = this._dgc(player.id);
      let seenByAnyGuard = false;

      for (const guard of this.room.state.guards.values()) {
        const visible = canGuardSeeTarget(
          { x: guard.x, y: guard.y },
          guard.facingAngle,
          { x: dgc.x, y: dgc.y },
          GAME_MAP,
          FOV_HALF_ANGLE,
          GUARD_RANGE,
        );

        if (visible) {
          seenByAnyGuard = true;

          // Remember where this guard last saw a player, so a chase that ends
          // in an escape becomes an investigation of that spot before the
          // guard resumes wandering.
          const rt = this._runtimeForGuard(guard.id);
          if (rt) {
            rt.lastKnownPos = { x: dgc.x, y: dgc.y };
            rt.lastKnownAt = this.tickCount;
          }

          // Detection rate increases with proximity
          const dx = guard.x - dgc.x;
          const dy = guard.y - dgc.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          const proximity = Math.max(0, 1 - dist / GUARD_RANGE); // 1 at point blank, 0 at edge of range
          let increment =
            BASE_DETECTION_INCREMENT * (1 + proximity * DETECTION_PROXIMITY_MULTIPLIER);

          // Direct LOS boost: if player is near the center of the guard's vision cone,
          // detection is dramatically faster (they're staring right at you)
          const angleToPlayer = Math.atan2(dgc.y - guard.y, dgc.x - guard.x);
          let angleDiff = angleToPlayer - guard.facingAngle;
          while (angleDiff > Math.PI) angleDiff -= 2 * Math.PI;
          while (angleDiff < -Math.PI) angleDiff += 2 * Math.PI;
          if (Math.abs(angleDiff) < DIRECT_LOS_HALF_ANGLE) {
            increment *= DIRECT_LOS_MULTIPLIER;
          }

          // M23: dirty-check before assigning — Colyseus marks a field dirty on
          // every assignment even when the value is unchanged, so ~680 fields/s
          // were being replicated at 20 Hz. Writing only on real change cuts
          // the steady-state patch churn substantially.
          const newMeter = Math.min(100, dgc.detectionMeter + increment);
          if (newMeter !== dgc.detectionMeter) dgc.detectionMeter = newMeter;

          if (guard.guardMode === "patrol" && dgc.detectionMeter >= ALERT_THRESHOLD) {
            guard.guardMode = "alert";
          }
          if (dgc.detectionMeter >= 100 && guard.guardMode !== "chase") {
            guard.guardMode = "chase";
            guard.targetPlayerId = player.id;
          }
        }
      }

      if (seenByAnyGuard) {
        if (!dgc.isDetected) dgc.isDetected = true;
        if (dgc.detectionMeter >= 100) {
          this._catchPlayer(player.id);
        }
      } else {
        if (dgc.isDetected) dgc.isDetected = false;
        const decayed = Math.max(0, dgc.detectionMeter - DETECTION_DECREMENT);
        if (decayed !== dgc.detectionMeter) dgc.detectionMeter = decayed;
      }
    }
  }

  // ── Player-player collision ───────────────────────────────────────────────

  private _applyPlayerCollisions(): void {
    const players = [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p) && this._inPlay(p),
    );

    for (let i = 0; i < players.length; i++) {
      for (let j = i + 1; j < players.length; j++) {
        const a = this._dgc(players[i].id);
        const b = this._dgc(players[j].id);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy);

        if (dist < PLAYER_COLLISION_RADIUS && dist > 0.001) {
          const overlap = PLAYER_COLLISION_RADIUS - dist;
          const nx = dx / dist;
          const ny = dy / dist;
          const halfPush = overlap * 0.5;

          const ax = a.x - nx * halfPush;
          const ay = a.y - ny * halfPush;
          const bx = b.x + nx * halfPush;
          const by = b.y + ny * halfPush;

          if (this._positionWalkable(ax, ay)) { a.x = ax; a.y = ay; }
          if (this._positionWalkable(bx, by)) { b.x = bx; b.y = by; }
        }
      }
    }
  }

  // ── Catch handling ────────────────────────────────────────────────────────

  private _catchPlayer(sessionId: string): void {
    const player = this.room.state.players.get(sessionId);
    if (!player || !this._inPlay(player)) return;

    const dgc = this._dgc(sessionId);
    dgc.timesCaught++;
    dgc.detectionMeter = 0;
    dgc.isDetected = false;

    const roundCatches = (this.caughtThisRound.get(sessionId) ?? 0) + 1;
    this.caughtThisRound.set(sessionId, roundCatches);

    // ALL guards that were chasing or on alert return to patrol immediately
    for (const guard of this.room.state.guards.values()) {
      if (guard.targetPlayerId === sessionId || guard.guardMode === "alert") {
        guard.guardMode = "patrol";
        guard.targetPlayerId = "";
      }
    }

    // Respawn at the spawn farthest from any guard
    const spawnPositions = getSpawnPositions();
    const guards = [...this.room.state.guards.values()];
    let bestSpawn = { x: spawnPositions[0].x, y: spawnPositions[0].y };
    let bestSpawnDist = 0;
    for (const sp of spawnPositions) {
      const minDistToGuard = guards.reduce((min, g) => {
        const d = Math.sqrt((g.x - sp.x) ** 2 + (g.y - sp.y) ** 2);
        return Math.min(min, d);
      }, Infinity);
      if (minDistToGuard > bestSpawnDist) {
        bestSpawnDist = minDistToGuard;
        bestSpawn = { x: sp.x, y: sp.y };
      }
    }

    dgc.x = bestSpawn.x + 0.5;
    dgc.y = bestSpawn.y + 0.5;

    // GX-11: elimination is replicated via PlayerState.isEliminated (the old
    // `player_eliminated` broadcast had no listener anywhere). The catch notice
    // goes only to the caught phone, which flashes it.
    if (dgc.timesCaught >= CATCH_LIMIT) {
      player.isEliminated = true;
    } else {
      this.send(sessionId, "player_caught", {
        playerId: sessionId,
        name: player.name,
        timesCaught: dgc.timesCaught,
        catchesRemaining: CATCH_LIMIT - dgc.timesCaught,
      });
    }
  }

  // ── Move handling ─────────────────────────────────────────────────────────

  private _handleMove(sessionId: string, dx: number, dy: number): void {
    const dgc = this.room.state.dgcPlayers.get(sessionId);
    if (!dgc) return;

    // M3/S56: per-move debounce so spamming inputs can't outrun the designed
    // speed. PLAYER_SPEED is calibrated for ~20 events/s (50 ms apart); the
    // global 60 msg/s cap alone allowed 3× that.
    const now = Date.now();
    const last = this.lastMoveAt.get(sessionId) ?? 0;
    if (now - last < MOVE_DEBOUNCE_MS) return;
    this.lastMoveAt.set(sessionId, now);

    const len = Math.sqrt(dx * dx + dy * dy);
    if (len === 0) return;
    const ndx = dx / len;
    const ndy = dy / len;

    const PLAYER_SPEED = 0.15; // tiles per input event (~20 events/s)

    const nx = dgc.x + ndx * PLAYER_SPEED;
    const ny = dgc.y + ndy * PLAYER_SPEED;

    // Bounding box collision — try full move, then axis-slide
    if (this._positionWalkable(nx, ny)) {
      dgc.x = nx;
      dgc.y = ny;
    } else if (this._positionWalkable(nx, dgc.y)) {
      dgc.x = nx;
    } else if (this._positionWalkable(dgc.x, ny)) {
      dgc.y = ny;
    }
    // Fully blocked — no movement applied
  }

  /**
   * Returns true only if all 4 corners of the player bounding box at (x, y)
   * are on walkable tiles. This prevents the player from clipping into walls
   * at sub-tile positions.
   */
  private _positionWalkable(x: number, y: number): boolean {
    const h = PLAYER_HALF;
    return (
      isWalkable(Math.floor(x - h), Math.floor(y - h)) &&
      isWalkable(Math.floor(x + h), Math.floor(y - h)) &&
      isWalkable(Math.floor(x - h), Math.floor(y + h)) &&
      isWalkable(Math.floor(x + h), Math.floor(y + h))
    );
  }

  // ── Bracket helpers ───────────────────────────────────────────────────────

  /**
   * Pick exactly `advanceCount` advancers from a heat by survival performance
   * (non-eliminated first, then fewest catches, then lowest detection meter),
   * breaking ties at the cut deterministically with the bracket seed (S11).
   */
  private _pickHeatAdvancers(
    heatId: string,
    playerIds: string[],
    advanceCount: number,
  ): string[] {
    const results = playerIds.map((pid) => {
      const catches = this.caughtThisRound.get(pid) ?? 0;
      const player = this.room.state.players.get(pid);
      const meter = this.room.state.dgcPlayers.get(pid)?.detectionMeter ?? 100;
      const eliminated = player?.isEliminated ?? true;
      return { playerId: pid, catches, meter, eliminated };
    });

    // Sort: non-eliminated before eliminated, fewer catches first, lower meter first
    results.sort((a, b) => {
      if (a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
      if (a.catches !== b.catches) return a.catches - b.catches;
      return a.meter - b.meter;
    });

    const samePerformance = (
      a: (typeof results)[number],
      b: (typeof results)[number],
    ): boolean => a.eliminated === b.eliminated && a.catches === b.catches && a.meter === b.meter;

    const seed = this.bracketSeed + stringSeed(heatId);
    const picked = pickTopNSorted(results, samePerformance, advanceCount, seed);
    return picked.map((r) => r.playerId);
  }

  /**
   * Check whether a player still appears in any non-complete heat in the
   * current or future bracket rounds (i.e. they haven't been eliminated
   * from the bracket yet).
   */
  private _isPlayerInBracket(playerId: string, bracket: BracketState): boolean {
    for (let ri = bracket.currentRound; ri < bracket.rounds.length; ri++) {
      const round = bracket.rounds[ri];
      if (!round) continue;
      for (const heat of round.heats) {
        if (heat.status === "complete") continue;
        for (const pid of heat.playerIds) {
          if (pid === playerId) return true;
        }
      }
    }
    // Also check if the player was an advancer in the current round
    const currentRound = bracket.rounds[bracket.currentRound];
    if (currentRound) {
      for (const heat of currentRound.heats) {
        for (const aid of heat.advancingIds) {
          if (aid === playerId) return true;
        }
      }
    }
    return false;
  }

  // ── Round end ─────────────────────────────────────────────────────────────

  private _checkRoundEnd(): void {
    const active = [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p) && this._inPlay(p),
    );
    if (active.length === 0) {
      this._endRound();
    }
  }

  private _endRound(): void {
    if (!this.tickInterval) return;

    clearInterval(this.tickInterval);
    this.tickInterval = null;

    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
      this.roundTimeout = null;
    }

    if (this.roundResolve) {
      this.roundResolve();
      this.roundResolve = null;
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

    for (const p of this.room.state.players.values()) {
      p.isEliminated = false;
      const dgc = this._dgc(p.id);
      dgc.isDetected = false;
      dgc.detectionMeter = 0;
      dgc.timesCaught = 0;
    }
    this.caughtThisRound.clear();

    this.setPhase("round_end");
    await this.delay(4000);

    this.room.state.isPracticeRound = false;
  }
}
