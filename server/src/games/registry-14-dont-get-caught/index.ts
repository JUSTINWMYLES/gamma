/**
 * server/src/games/registry-14-dont-get-caught/index.ts
 *
 * "Don't Get Caught" — a night-time heist: sneak around a walled map, grab
 * coins, and stay out of the guards' torch beams.
 *
 * Game Rules
 * ──────────
 * • Players spawn at the map's edge each round and move with a floating
 *   joystick or by tilting the phone. The phone sends its latest stick vector;
 *   the server moves every player at PLAYER_SPEED_TPS × deflection each tick
 *   (P12), so input jitter and message spam don't change the speed.
 * • 6 guards carry torches and wander the map for coverage (walls block both
 *   movement and sight).
 * • A guard that can see you fills your detection meter — faster up close and
 *   much faster in the middle of its beam — capped so 0 → 100 takes at least
 *   ~0.8 s (P10).
 * • Meter ≥ ALERT_THRESHOLD: that guard goes on alert (P2): it stops, turns
 *   toward what it saw and creeps closer. It calms down ~1 s after it last saw
 *   anyone suspicious.
 * • Meter 100: that guard CHASES you (P1) at a run slightly slower than a
 *   moving player. It only catches you on contact. Break line of sight and,
 *   after ~2 s without seeing you, it gives up, checks the spot it last saw
 *   you and goes back to its patrol. Stand still and you'll be caught.
 * • A catch respawns you at the spawn farthest from the guards. Three catches
 *   and you're out for the rest of THIS round (P9): everyone starts every
 *   free-for-all round back in play.
 * • Coins (6–10, seeded) sit in the open where the beams sweep; walking over
 *   one is +10 and it respawns away from every player (P7b).
 *
 * Scoring (each round, P7)
 * ───────
 *   + SURVIVAL_POINTS_PER_SEC for every second you were in play and connected
 *   + CLEAN_ROUND_BONUS for a round with no catches (present for the round)
 *   + COIN_POINTS per coin
 *   − CAUGHT_PENALTY per catch          (running total floored at 0)
 * When the clock runs out (or nobody is left), the round holds for
 * ROUND_OVER_BEAT_MS while phones and the TV show each player's breakdown.
 *
 * Bracket heats (unreachable from the lobby today) rank: present & surviving >
 * present but caught out > absent, then fewest catches, then the least total
 * exposure (detection meter summed over the round, P8).
 *
 * Server Update Loop (20 Hz)
 * ──────────────────────────
 *   1. Move players from their latest stick vectors
 *   2. Move guards (patrol wander / alert creep / chase)
 *   3. Detection meters, alert + chase state per guard
 *   4. Contact catches, coin pickups, player push-apart
 *   5. Round end when nobody is left in play
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import { BracketState } from "../../schema/BracketState";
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
const TICK_DT = TICK_RATE_MS / 1000;

/** Player top speed in tiles/s at full stick deflection (P12). */
export const PLAYER_SPEED_TPS = 3;
/** A stick vector older than this many ticks is dropped (the phone stopped sending). */
const MOVE_INTENT_TTL_TICKS = 4; // 200 ms
/** Stick deflection below this counts as released. */
const MOVE_DEADZONE = 0.08;

/** Base detection meter increment per tick. */
const BASE_DETECTION_INCREMENT = 2;
/**
 * Proximity multiplier for detection rate.
 * At 0 distance, detection is 1 + this value = 3x faster.
 * At GUARD_RANGE, detection is 1 + 0 = 1x (base rate).
 */
const DETECTION_PROXIMITY_MULTIPLIER = 2;
const DETECTION_DECREMENT = 2;
/** P10: the most the meter can rise in one tick, summed over every guard, so a
 * catch-worthy 0 → 100 takes at least ~0.85 s (17 ticks) — time to react. */
export const MAX_DETECTION_GAIN_PER_TICK = 6;

/** Patrol walking speed (tiles/s) at round 1 (P1: below the chase run). */
export const BASE_GUARD_SPEED = 2.2;
/** Adaptive-difficulty cap for the patrol walk. With the ≤12 % per-guard
 * variance it stays under CHASE_SPEED_TPS, so a chase is always a speed-up. */
const MAX_GUARD_SPEED = 2.4;
/** P1: chasing guards run slightly slower than a moving player, so running
 * and breaking line of sight escapes — but standing still gets you caught. */
export const CHASE_SPEED_TPS = PLAYER_SPEED_TPS * 0.9;
/** A guard this close (tiles, centre to centre) to the player it chases catches them. */
export const CATCH_RADIUS = 0.6;
/** Ticks a chasing guard keeps going after it last saw its target (~2 s). */
export const CHASE_LOST_TICKS = 40;
/** How fast a chasing guard swings its torch onto its target (rad lerp/tick). */
const CHASE_TURN_RATE = 0.3;
/** Ticks an alerted guard stays alert after it last saw a suspicious player (~1 s). */
export const ALERT_HOLD_TICKS = 20;
/** An alerted guard creeps toward what it saw at this share of its walk. */
const ALERT_MOVE_FACTOR = 0.35;
/** How fast an alerted guard turns toward what it saw (rad lerp/tick). */
const ALERT_TURN_RATE = 0.2;
/** A guard that made a catch stands still this long (~1 s) — the TV's beat. */
const CATCH_PAUSE_TICKS = 20;

export const CATCH_LIMIT = 3;
/** P7a: points per second survived (in play and connected). */
export const SURVIVAL_POINTS_PER_SEC = 2;
/** P7a: bonus for a round with no catches. */
export const CLEAN_ROUND_BONUS = 50;
export const CAUGHT_PENALTY = 20;
export const COIN_POINTS = 10;
const FOV_HALF_ANGLE = Math.PI / 4; // 45° each side = 90° total cone
const GUARD_RANGE = 6;
export const ALERT_THRESHOLD = 30;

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

/** Number of player map colours the clients draw (keep in step with the client palette). */
export const PLAYER_COLOR_COUNT = 12;

/** P7b: a player this close to a coin (tiles, centre to centre) picks it up. */
export const COIN_PICKUP_RADIUS = 0.55;
/** A (re)spawned coin keeps at least this far from every player in play. */
const COIN_MIN_PLAYER_DIST = 5;
/** …and from every other coin. */
const COIN_MIN_COIN_DIST = 4;
/** …and out of the spawn corners (they're where players wait). */
const COIN_MIN_SPAWN_DIST = 3;
/** Walkable tiles sampled per coin placement. */
const COIN_SAMPLE_COUNT = 28;
/** Ticks between full coin snapshots (a late-mounting screen catches up). */
const COIN_SNAPSHOT_EVERY_TICKS = 40;

/** How long the round holds after the clock runs out so every screen can show
 * the round's breakdown before the shared round-end screen (V8). */
const ROUND_OVER_BEAT_MS = 2200;

/** Bracket heat tiebreak: exposure stays below one catch's weight. */
const EXPOSURE_CAP = 999_999;

// ── Input message type ────────────────────────────────────────────────────────

interface InputMessage {
  action: "move";
  dx?: number;
  dy?: number;
}

/** Latest stick vector per player (P12). */
interface MoveIntent {
  dx: number;
  dy: number;
  /** Tick the vector arrived on. */
  tick: number;
}

/** A coin on the map (P7b). Replicated by the `dgc_coins` message. */
export interface DgcCoin {
  id: number;
  x: number;
  y: number;
}

/** `dgc_coins` payload: the full coin layout, plus the grab that changed it. */
export interface DgcCoinsPayload {
  round: number;
  /** True on the round's opening snapshot (clients start the spawn intro). */
  start?: boolean;
  coins: DgcCoin[];
  grab?: { id: number; x: number; y: number; playerId: string; points: number };
}

/** One player's round breakdown (V8). */
export interface DgcRoundLine {
  playerId: string;
  survivedSecs: number;
  survivalPts: number;
  coins: number;
  coinPts: number;
  catches: number;
  penalty: number;
  clean: boolean;
  cleanPts: number;
  /** Caught out (three catches) this round. */
  out: boolean;
  total: number;
}

/** `dgc_round_over` payload. */
export interface DgcRoundOverPayload {
  round: number;
  practice: boolean;
  lines: DgcRoundLine[];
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
  /** Goal tile (row * width + col) the current bfsPath leads to. */
  bfsGoalKey: number;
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
  /** P2: last tick this guard saw a player whose meter was ≥ ALERT_THRESHOLD. */
  alertSeenAt: number;
  /** P2: where that player was — the alerted guard turns toward it. */
  alertFocus: { x: number; y: number } | null;
  /** P1: last tick this guard saw the player it chases. */
  chaseSeenAt: number;
  /** P1: where it last saw them (it runs there once it loses sight). */
  chaseLastSeen: { x: number; y: number } | null;
}

/** Number of ticks with negligible movement before forcing BFS recompute. */
const STUCK_TICK_THRESHOLD = 4;
/** Distance threshold (tiles) below which a guard is considered "not moving". */
const STUCK_DISTANCE_THRESHOLD = 0.02;

const NEVER = -1_000_000;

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
  /** P3: the phone shows only a 9×9 glance map — the TV is where you see the
   * guards coming, so the game needs one. */
  static override requiresTV = true;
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

  /** G14-2: ticks each player spent connected this round (presence). */
  private connectedTicks = new Map<string, number>();

  /** P7a: ticks each player spent in play AND connected (survival points). */
  private survivalTicks = new Map<string, number>();

  /** P8: detection meter summed over the round (bracket heat tiebreak). */
  private exposure = new Map<string, number>();

  /** P12: latest stick vector per player. */
  private moveIntents = new Map<string, MoveIntent>();

  /**
   * Tick each tile was last occupied by any guard (global coverage memory).
   * Wander targets avoid recently-occupied tiles so the pack spreads out.
   */
  private tileLastVisitAt: Int32Array | null = null;

  /** P7b: coins on the map this round, and their seeded placement RNG. */
  private coins: DgcCoin[] = [];
  private nextCoinId = 1;
  private coinRng: () => number = seededRng(1);

  /** V8: the breakdown shown while the round holds after the clock runs out. */
  private roundOverPayload: DgcRoundOverPayload | null = null;
  /** Hold after the clock runs out (tests set 0). */
  protected roundOverBeatMs = ROUND_OVER_BEAT_MS;

  /** Seed for bracket randomization. */
  private bracketSeed = 0;

  /** Seed used for guard spawn / patrol variation each round. */
  private guardPatrolSeed = 1;

  /** Seeded per-round guard decision RNG. */
  private guardDecisionRng: () => number = seededRng(1);

  /** RES-02: dropped player id → their map colour (P4), for a later return. */
  private droppedColors = new Map<string, number>();
  /** RES-02: a returner's new id → the colour their map state gets when it is created. */
  private returnerColors = new Map<string, number>();

  /**
   * Get (creating if needed) the replicated per-player game state for a
   * sessionId. Entries live on `room.state.dgcPlayers`, keyed by sessionId —
   * off the global PlayerState shared by all games (Q9).
   */
  private _dgc(sessionId: string): DontGetCaughtPlayerState {
    let s = this.room.state.dgcPlayers.get(sessionId);
    if (!s) {
      s = new DontGetCaughtPlayerState();
      // RES-02: a player back after a drop gets their own colour again.
      s.colorIndex = this.returnerColors.get(sessionId) ?? this._freeColorIndex();
      this.returnerColors.delete(sessionId);
      this.room.state.dgcPlayers.set(sessionId, s);
    }
    return s;
  }

  /** P4: the lowest map colour nobody holds yet (wraps after 12 players). */
  private _freeColorIndex(): number {
    const used = new Set<number>();
    for (const s of this.room.state.dgcPlayers.values()) used.add(s.colorIndex);
    for (let i = 0; i < PLAYER_COLOR_COUNT; i++) if (!used.has(i)) return i;
    return used.size % PLAYER_COLOR_COUNT;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // Clear guards — map is regenerated per round in runRound()
    this.room.state.guards.clear();

    // Initialise player fields (positions assigned in runRound after map is ready).
    // P4/P5: each player gets a map colour for the whole game, by join order;
    // it lives on their dgc state, which follows them across a reconnect.
    let colorIndex = 0;
    for (const p of this.room.state.players.values()) {
      p.isEliminated = false;
      p.isReady = false;
      const dgc = this._dgc(p.id);
      dgc.colorIndex = colorIndex++ % PLAYER_COLOR_COUNT;
      dgc.isDetected = false;
      dgc.detectionMeter = 0;
      dgc.timesCaught = 0;
      dgc.coins = 0;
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
   * after scoring, each heat is resolved by survival (then fewest catches,
   * then least exposure) via `resolveHeatFixed` (deterministic tiebreak — S11).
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
    this.survivalTicks.clear();
    this.exposure.clear();
    this.moveIntents.clear();
    this.roundOverPayload = null;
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
    this.coinRng = seededRng(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:coins`));
    resetMap(seed);
    refreshLegacyExports();

    // Broadcast new tile data to clients
    this.room.state.mapTiles  = JSON.stringify(getCurrentTiles());
    this.room.state.mapWidth  = MAP_WIDTH;
    this.room.state.mapHeight = MAP_HEIGHT;

    // P9: elimination is for the round — everyone starts a free-for-all round
    // back in play (also clears what the practice round did, GX-05). Bracket
    // waves keep the runner's isEliminated (knocked out of the bracket).
    if (!this.waveParticipants) {
      for (const p of this.room.state.players.values()) {
        if (p.isEliminated) p.isEliminated = false;
      }
    }

    // Reset per-round player state and place them in the new map
    const mapCenter = { x: MAP_WIDTH / 2, y: MAP_HEIGHT / 2 };
    const spawnPositions = [...getSpawnPositions()].sort((a, b) => {
      const aDist = Math.hypot(a.x + 0.5 - mapCenter.x, a.y + 0.5 - mapCenter.y);
      const bDist = Math.hypot(b.x + 0.5 - mapCenter.x, b.y + 0.5 - mapCenter.y);
      return bDist - aDist;
    });
    const players = [...this.room.state.players.values()];
    players.forEach((p, i) => {
      const dgc = this._dgc(p.id);
      dgc.isDetected = false;
      dgc.detectionMeter = 0;
      dgc.coins = 0;
      if (this._inPlay(p)) {
        dgc.timesCaught = 0;
        const spawn = spawnPositions[i % spawnPositions.length];
        dgc.x = spawn.x + 0.5;
        dgc.y = spawn.y + 0.5;
      } else if (!p.isEliminated) {
        // Benched for this wave: off the map (the TV skips x < 0).
        dgc.x = -1;
        dgc.y = -1;
      }
    });

    // Spawn guards as centrally as possible every round.
    this._spawnGuards(MAX_GUARDS);
    this._spawnCoins();

    // P15: the clients' round clock counts from here — the moment the round
    // timeout below starts — not from the phase flip 500 ms earlier.
    this.room.state.phaseStartedAt = Date.now();
    this.broadcast("dgc_coins", this._coinSnapshot(true));

    const roundDurationMs = this.room.state.gameConfig.timeLimitSecs * 1000;

    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
      this.tickInterval = setInterval(() => this._tick(), TICK_RATE_MS);
      this.roundTimeout = setTimeout(() => this._endRound(), roundDurationMs);
    });
  }

  /**
   * One wave's result for a heat player, higher is better. The composite
   * folds the multi-key ordering (tier → fewest catches → least exposure)
   * into one number for `resolveHeatFixed`.
   * G14-2: three tiers, so a player who sat the heat out disconnected
   * (guards can't see them, so they are never caught) ranks below everyone
   * who played, including players caught out:
   *   present & surviving  >  present but caught out  >  absent.
   * P8: two clean survivors used to tie on the final tick's meter (usually 0
   * for both, a coin flip); the meter summed over the round separates them.
   */
  private _heatScore(pid: string, caughtOut: ReadonlySet<string>): number {
    const catches = this.caughtThisRound.get(pid) ?? 0;
    const player = this.room.state.players.get(pid);
    const exposure = Math.min(EXPOSURE_CAP, this.exposure.get(pid) ?? 0);
    const eliminated = !player || caughtOut.has(pid);
    const absent = !this._wasPresentForRound(pid);
    const tier = absent ? 0 : eliminated ? 1e12 : 2e12;
    return tier - catches * 1e6 - exposure;
  }

  /** Not eliminated and, during a bracket wave, in one of the wave's heats. */
  private _inPlay(p: { id: string; isEliminated: boolean; sittingOut?: boolean }): boolean {
    // RES-02: a player back after a drop sits out until the next round
    // instead of collecting survival points without playing.
    if (p.sittingOut) return false;
    return !p.isEliminated && (!this.waveParticipants || this.waveParticipants.has(p.id));
  }

  /** Took part in this round: everyone in free-for-all, the wave's heats in a bracket. */
  private _participated(pid: string): boolean {
    return !this.waveParticipants || this.waveParticipants.has(pid);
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

  /** P7/V8: one player's points for the round, itemised. */
  private _roundLine(pid: string): DgcRoundLine {
    const player = this.room.state.players.get(pid);
    const survivedSecs = (this.survivalTicks.get(pid) ?? 0) * TICK_DT;
    const survivalPts = Math.round(SURVIVAL_POINTS_PER_SEC * survivedSecs);
    const coins = this.room.state.dgcPlayers.get(pid)?.coins ?? 0;
    const catches = this.caughtThisRound.get(pid) ?? 0;
    const out = !!player?.isEliminated;
    const clean = !out && catches === 0 && this._wasPresentForRound(pid);
    const coinPts = coins * COIN_POINTS;
    const cleanPts = clean ? CLEAN_ROUND_BONUS : 0;
    const penalty = catches * CAUGHT_PENALTY;
    return {
      playerId: pid,
      survivedSecs: Math.round(survivedSecs),
      survivalPts,
      coins,
      coinPts,
      catches,
      penalty,
      clean,
      cleanPts,
      out,
      total: survivalPts + coinPts + cleanPts - penalty,
    };
  }

  protected override scoreRound(_round: number): void {
    for (const p of this.room.state.players.values()) {
      if (!this._participated(p.id)) continue;
      const line = this._roundLine(p.id);
      p.score = Math.max(0, p.score + line.total);
    }

    // Adaptive difficulty: speed up the patrol if the round was easy. P16:
    // count only the players who actually played it (not the benched, the
    // absent or the bracket's knocked-out), so a struggling table isn't
    // mistaken for an easy one.
    const played = [...this.room.state.players.values()]
      .filter((p) => this._participated(p.id) && this._wasPresentForRound(p.id))
      .map((p) => p.id);
    if (played.length === 0) return;
    const caughtCount = played.filter((id) => (this.caughtThisRound.get(id) ?? 0) > 0).length;
    if (caughtCount < played.length / 2) {
      this.guardSpeed = Math.min(this.guardSpeed * 1.05, MAX_GUARD_SPEED);
    } else {
      this.guardSpeed = Math.max(this.guardSpeed * 0.97, BASE_GUARD_SPEED);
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

  /**
   * GX-02: a screen that (re)joins or mounts mid-round gets the coin layout
   * (and, during the post-round hold, the breakdown).
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round") return;
    client.send("dgc_coins", this._coinSnapshot(false));
    if (this.roundOverPayload) client.send("dgc_round_over", this.roundOverPayload);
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
    this.moveIntents.clear();
    this.coins = [];
    // P16: let an in-flight runRound settle (BaseGame sees the cancel and stops).
    this._finishRound();
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // Migrate the player's accumulated catch count and bracket entries so a
    // page refresh mid-round preserves their catch penalty instead of
    // resetting it to 0 (which was a scoring advantage) and keeps their
    // bracket placement (S52).
    for (const map of [this.caughtThisRound, this.connectedTicks, this.survivalTicks, this.exposure]) {
      const value = map.get(oldId);
      if (value === undefined) continue;
      map.delete(oldId);
      map.set(newId, (map.get(newId) ?? 0) + value);
    }
    // A stale stick vector must not keep steering the new session.
    this.moveIntents.delete(oldId);
    // Migrate the replicated per-player game state (position, catches, map
    // colour) to the new sessionId.
    const dgc = this.room.state.dgcPlayers.get(oldId);
    if (dgc) {
      this.room.state.dgcPlayers.delete(oldId);
      this.room.state.dgcPlayers.set(newId, dgc);
    }
    // A guard chasing the old session keeps chasing the same person.
    for (const guard of this.room.state.guards.values()) {
      if (guard.targetPlayerId === oldId) guard.targetPlayerId = newId;
    }
    this._replaceBracketPlayerId(oldId, newId);
    if (this.waveParticipants?.delete(oldId)) this.waveParticipants.add(newId);
    const color = this.returnerColors.get(oldId);
    if (color !== undefined) {
      this.returnerColors.delete(oldId);
      this.returnerColors.set(newId, color);
    }
  }

  /**
   * RES-02: a player who dropped out came back under a new session id. They
   * keep the map colour they had all game. (A bracket heat not yet played is
   * theirs again: GammaRoom rewrote it, and the wave runner lets them in.)
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    const color = this.droppedColors.get(previousId);
    if (color === undefined) return;
    this.droppedColors.delete(previousId);
    this.returnerColors.set(newId, color);
  }

  override onPlayerDropped(sessionId: string): void {
    // RES-02: remember their colour, in case they come back.
    const color = this.room.state.dgcPlayers.get(sessionId)?.colorIndex ?? this.returnerColors.get(sessionId);
    if (color !== undefined) this.droppedColors.set(sessionId, color);
    this.returnerColors.delete(sessionId);
    // A permanently-removed slot leaves orphaned per-session state behind:
    // dgcPlayers is replicated to every client, and the per-round maps linger
    // until the next round. Clean them up (onPlayerReconnected already
    // migrated the state for grace-period reconnects, so deleting here can't
    // lose an in-flight player).
    this.room.state.dgcPlayers.delete(sessionId);
    this.moveIntents.delete(sessionId);
    this.caughtThisRound.delete(sessionId);
    this.connectedTicks.delete(sessionId);
    this.survivalTicks.delete(sessionId);
    this.exposure.delete(sessionId);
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
        bfsGoalKey: -1,
        prevX: g.x,
        prevY: g.y,
        stuckTicks: 0,
        wanderTarget: null,
        idleTicks: 0,
        lastKnownPos: null,
        lastKnownAt: 0,
        alertSeenAt: NEVER,
        alertFocus: null,
        chaseSeenAt: NEVER,
        chaseLastSeen: null,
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
      if (!p.isConnected) continue;
      this.connectedTicks.set(p.id, (this.connectedTicks.get(p.id) ?? 0) + 1);
      // P7a: survival time only counts while in play (and connected — a
      // disconnected avatar can't be seen, so it mustn't bank time either).
      if (this._inPlay(p)) {
        this.survivalTicks.set(p.id, (this.survivalTicks.get(p.id) ?? 0) + 1);
      }
    }
    this._movePlayers();
    this._moveAllGuards();
    this._checkDetections();
    this._checkContacts();
    this._checkCoinPickups();
    this._applyPlayerCollisions();
    if (this.tickCount % COIN_SNAPSHOT_EVERY_TICKS === 0 && this.coins.length > 0) {
      this.broadcast("dgc_coins", this._coinSnapshot(false));
    }
    this._checkRoundEnd();
  }

  // ── Player movement (P12) ─────────────────────────────────────────────────

  /** Record a player's latest stick vector; `_movePlayers` applies it each tick. */
  private _handleMove(sessionId: string, dx: number, dy: number): void {
    if (!this.room.state.dgcPlayers.has(sessionId)) return;
    let x = Math.max(-1, Math.min(1, dx));
    let y = Math.max(-1, Math.min(1, dy));
    const len = Math.hypot(x, y);
    if (len < MOVE_DEADZONE) {
      this.moveIntents.delete(sessionId);
      return;
    }
    // Analog: a small deflection sneaks, full deflection runs (never faster).
    if (len > 1) {
      x /= len;
      y /= len;
    }
    this.moveIntents.set(sessionId, { dx: x, dy: y, tick: this.tickCount });
  }

  private _movePlayers(): void {
    const step = PLAYER_SPEED_TPS * TICK_DT;
    for (const [id, intent] of this.moveIntents) {
      if (this.tickCount - intent.tick > MOVE_INTENT_TTL_TICKS) {
        this.moveIntents.delete(id);
        continue;
      }
      const player = this.room.state.players.get(id);
      const dgc = this.room.state.dgcPlayers.get(id);
      if (!player || !dgc || !player.isConnected || !this._inPlay(player) || dgc.x < 0) continue;

      const nx = dgc.x + intent.dx * step;
      const ny = dgc.y + intent.dy * step;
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
  }

  // ── Guard movement ────────────────────────────────────────────────────────

  private _moveAllGuards(): void {
    for (let i = 0; i < this.guardRuntimes.length; i++) {
      const rt = this.guardRuntimes[i];
      const guard = this.room.state.guards.get(rt.id);
      if (!guard) continue;

      const patrolSpeed = this.guardSpeed * rt.speedMultiplier * TICK_DT;

      rt.bfsAge++;

      // Record the tile this guard occupies for global coverage dispersion.
      if (this.tileLastVisitAt) {
        this.tileLastVisitAt[Math.floor(guard.y) * MAP_WIDTH + Math.floor(guard.x)] = this.tickCount;
      }

      if (guard.guardMode === "chase" && guard.targetPlayerId) {
        this._runChase(guard, rt, CHASE_SPEED_TPS * TICK_DT);
      } else if (guard.guardMode === "alert" && rt.alertFocus) {
        this._runAlert(guard, rt, patrolSpeed);
      } else {
        this._runPatrol(guard, rt, patrolSpeed);
      }
    }
  }

  /**
   * P1 chase: run at the target while it's in sight; once it isn't, run to
   * where it was last seen and search there. `_checkDetections` ends the
   * chase after CHASE_LOST_TICKS without a sighting.
   */
  private _runChase(guard: GuardState, rt: GuardRuntime, speed: number): void {
    const target = this.room.state.players.get(guard.targetPlayerId);
    const targetDgc = this.room.state.dgcPlayers.get(guard.targetPlayerId);
    if (!target || !targetDgc || !this._inPlay(target) || !target.isConnected) {
      // Target gone — investigate where we last saw them, then wander.
      this._transitionToPatrol(guard, rt);
      return;
    }

    const inSight = this.tickCount - rt.chaseSeenAt <= 1;
    const goal = inSight || !rt.chaseLastSeen
      ? { x: targetDgc.x, y: targetDgc.y }
      : rt.chaseLastSeen;
    const arrived = this._moveGuardTo(guard, rt, goal.x, goal.y, speed);

    if (!inSight && arrived) {
      // Lost them: stand at the spot and sweep the torch around.
      guard.facingAngle += 0.09;
    } else {
      // Keep the torch on the target (or where it vanished).
      const desired = Math.atan2(goal.y - guard.y, goal.x - guard.x);
      guard.facingAngle = lerpAngle(guard.facingAngle, desired, CHASE_TURN_RATE);
    }
  }

  /**
   * P2 alert: the guard noticed something. It stops its patrol, turns toward
   * where it saw the player and creeps closer — a visible warning (and a
   * real threat: turning puts you in the bright middle of its beam).
   */
  private _runAlert(guard: GuardState, rt: GuardRuntime, patrolSpeed: number): void {
    const focus = rt.alertFocus;
    if (!focus) return;
    rt.idleTicks = 0; // whatever it was doing, it's looking now
    const desired = Math.atan2(focus.y - guard.y, focus.x - guard.x);
    const dist = Math.hypot(focus.x - guard.x, focus.y - guard.y);
    if (dist > 1.2 && hasLineOfSight(GAME_MAP, { x: guard.x, y: guard.y }, focus)) {
      this._moveTowardsSmooth(guard, focus.x, focus.y, patrolSpeed * ALERT_MOVE_FACTOR);
    }
    guard.facingAngle = lerpAngle(guard.facingAngle, desired, ALERT_TURN_RATE);
    rt.prevX = guard.x;
    rt.prevY = guard.y;
    rt.stuckTicks = 0;
  }

  /**
   * Move a guard toward a goal: straight there when it's in sight, otherwise
   * along a BFS path (recomputed every few ticks or when the goal tile
   * changes). Returns true once the guard stands on the goal.
   */
  private _moveGuardTo(guard: GuardState, rt: GuardRuntime, goalX: number, goalY: number, speed: number): boolean {
    if (Math.hypot(goalX - guard.x, goalY - guard.y) < 0.05) return true;

    if (hasLineOfSight(GAME_MAP, { x: guard.x, y: guard.y }, { x: goalX, y: goalY })) {
      const direct = this._moveTowardsSmooth(guard, goalX, goalY, speed);
      if (!direct.blocked) {
        rt.bfsPath = [];
        return direct.arrived;
      }
    }

    const goalKey = Math.floor(goalY) * MAP_WIDTH + Math.floor(goalX);
    if (rt.bfsPath.length === 0 || rt.bfsAge >= 6 || rt.bfsGoalKey !== goalKey) {
      const path = findPath(guard.x, guard.y, goalX, goalY);
      rt.bfsPath = path ?? [];
      rt.bfsGoalKey = goalKey;
      rt.bfsAge = 0;
    }
    if (rt.bfsPath.length === 0) {
      // Same tile (or unreachable): close in directly.
      return this._moveTowardsSmooth(guard, goalX, goalY, speed).arrived;
    }
    const step = rt.bfsPath[0];
    const result = this._moveTowardsSmooth(guard, step.x, step.y, speed);
    if (result.arrived) rt.bfsPath.shift();
    else if (result.blocked) {
      rt.bfsPath = [];
      rt.bfsAge = 6;
    }
    return false;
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
    _rt: GuardRuntime,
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
    rt.chaseSeenAt = NEVER;
    rt.chaseLastSeen = null;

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

  /** P1: start (or retarget) a chase on a player the guard can see at 100. */
  private _startChase(guard: GuardState, rt: GuardRuntime, playerId: string, pos: { x: number; y: number }): void {
    guard.guardMode = "chase";
    guard.targetPlayerId = playerId;
    rt.chaseSeenAt = this.tickCount;
    rt.chaseLastSeen = { ...pos };
    rt.bfsPath = [];
    rt.idleTicks = 0;
    rt.alertFocus = null;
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
      // Benched (x < 0) or not placed on the map yet: nothing to see.
      if (!isWalkable(Math.floor(dgc.x), Math.floor(dgc.y))) continue;
      const pos = { x: dgc.x, y: dgc.y };
      let gain = 0;
      const seenBy: Array<{ guard: GuardState; rt: GuardRuntime }> = [];

      for (const guard of this.room.state.guards.values()) {
        const visible = canGuardSeeTarget(
          { x: guard.x, y: guard.y },
          guard.facingAngle,
          pos,
          GAME_MAP,
          FOV_HALF_ANGLE,
          GUARD_RANGE,
        );
        if (!visible) continue;

        const rt = this._runtimeForGuard(guard.id);
        if (rt) {
          // Remember where this guard last saw a player, so a chase that ends
          // in an escape becomes an investigation of that spot before the
          // guard resumes wandering.
          rt.lastKnownPos = { ...pos };
          rt.lastKnownAt = this.tickCount;
          if (guard.guardMode === "chase" && guard.targetPlayerId === player.id) {
            rt.chaseSeenAt = this.tickCount;
            rt.chaseLastSeen = { ...pos };
          }
          seenBy.push({ guard, rt });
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
        gain += increment;
      }

      if (seenBy.length > 0) {
        if (!dgc.isDetected) dgc.isDetected = true;
        // P10: cap the gain so a catch-worthy meter always takes ~0.85 s.
        // M23: dirty-check before assigning — Colyseus marks a field dirty on
        // every assignment even when the value is unchanged.
        const newMeter = Math.min(100, dgc.detectionMeter + Math.min(gain, MAX_DETECTION_GAIN_PER_TICK));
        if (newMeter !== dgc.detectionMeter) dgc.detectionMeter = newMeter;

        for (const { guard, rt } of seenBy) {
          if (dgc.detectionMeter >= ALERT_THRESHOLD) {
            rt.alertSeenAt = this.tickCount;
            rt.alertFocus = { ...pos };
          }
          // P1: full meter → this guard gives chase (catch only on contact).
          if (dgc.detectionMeter >= 100 && guard.guardMode !== "chase") {
            this._startChase(guard, rt, player.id, pos);
          }
        }
      } else {
        if (dgc.isDetected) dgc.isDetected = false;
        const decayed = Math.max(0, dgc.detectionMeter - DETECTION_DECREMENT);
        if (decayed !== dgc.detectionMeter) dgc.detectionMeter = decayed;
      }

      // P8: exposure over the round — the bracket heat tiebreak.
      if (dgc.detectionMeter > 0) {
        this.exposure.set(player.id, (this.exposure.get(player.id) ?? 0) + dgc.detectionMeter);
      }
    }

    this._updateGuardModes();
  }

  /** P1/P2: give up lost chases; set alert vs patrol from each guard's own sightings. */
  private _updateGuardModes(): void {
    for (const rt of this.guardRuntimes) {
      const guard = this.room.state.guards.get(rt.id);
      if (!guard) continue;
      if (guard.guardMode === "chase") {
        if (this.tickCount - rt.chaseSeenAt >= CHASE_LOST_TICKS) this._transitionToPatrol(guard, rt);
        continue;
      }
      const alert = this.tickCount - rt.alertSeenAt <= ALERT_HOLD_TICKS;
      const mode = alert ? "alert" : "patrol";
      if (guard.guardMode !== mode) guard.guardMode = mode;
      if (!alert) rt.alertFocus = null;
    }
  }

  // ── Contact catches (P1) ──────────────────────────────────────────────────

  private _checkContacts(): void {
    for (const guard of this.room.state.guards.values()) {
      if (guard.guardMode !== "chase" || !guard.targetPlayerId) continue;
      const target = this.room.state.players.get(guard.targetPlayerId);
      const dgc = this.room.state.dgcPlayers.get(guard.targetPlayerId);
      if (!target || !dgc || !target.isConnected || !this._inPlay(target)) continue;
      if (Math.hypot(guard.x - dgc.x, guard.y - dgc.y) <= CATCH_RADIUS) {
        this._catchPlayer(target.id);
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
    this.moveIntents.delete(sessionId);

    const roundCatches = (this.caughtThisRound.get(sessionId) ?? 0) + 1;
    this.caughtThisRound.set(sessionId, roundCatches);

    // P2: only the guards involved — the ones chasing this player — stand
    // down. They pause a beat (the TV's catch moment), then wander on.
    for (const guard of this.room.state.guards.values()) {
      if (guard.targetPlayerId !== sessionId) continue;
      guard.guardMode = "patrol";
      guard.targetPlayerId = "";
      const rt = this._runtimeForGuard(guard.id);
      if (rt) {
        rt.chaseSeenAt = NEVER;
        rt.chaseLastSeen = null;
        rt.alertSeenAt = NEVER;
        rt.alertFocus = null;
        rt.lastKnownPos = null;
        rt.bfsPath = [];
        rt.wanderTarget = null;
        rt.idleTicks = CATCH_PAUSE_TICKS;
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

  // ── Coins (P7b) ───────────────────────────────────────────────────────────

  private _coinSnapshot(start: boolean): DgcCoinsPayload {
    const payload: DgcCoinsPayload = {
      round: this.currentRound,
      coins: this.coins.map((c) => ({ ...c })),
    };
    if (start) payload.start = true;
    return payload;
  }

  private _spawnCoins(): void {
    this.coins = [];
    const inPlay = [...this.room.state.players.values()].filter((p) => this._inPlay(p)).length;
    const count = Math.min(10, 6 + Math.floor(inPlay / 3));
    for (let i = 0; i < count; i++) {
      const spot = this._pickCoinSpot();
      if (!spot) break;
      this.coins.push({ id: this.nextCoinId++, ...spot });
    }
  }

  /**
   * A coin spot: a walkable tile centre in the open (more floor around it,
   * so the beams reach it), on the guards' recent beat, away from every
   * player, every other coin and the spawn corners. Seeded per round.
   */
  private _pickCoinSpot(ignore?: DgcCoin): { x: number; y: number } | null {
    if (this.walkableTiles.length === 0) return null;
    const playerPositions = [...this.room.state.players.values()]
      .filter((p) => this._inPlay(p))
      .map((p) => this.room.state.dgcPlayers.get(p.id))
      .filter((d): d is DontGetCaughtPlayerState => !!d && d.x >= 0);
    const spawns = getSpawnPositions();
    const guards = [...this.room.state.guards.values()];

    const scoreTile = (tx: number, ty: number, strict: boolean): number | null => {
      const cx = tx + 0.5;
      const cy = ty + 0.5;
      for (const d of playerPositions) {
        if (Math.hypot(d.x - cx, d.y - cy) < (strict ? COIN_MIN_PLAYER_DIST : 2)) return null;
      }
      for (const c of this.coins) {
        if (c === ignore) continue;
        if (Math.hypot(c.x - cx, c.y - cy) < (strict ? COIN_MIN_COIN_DIST : 1)) return null;
      }
      if (strict) {
        for (const s of spawns) {
          if (Math.hypot(s.x + 0.5 - cx, s.y + 0.5 - cy) < COIN_MIN_SPAWN_DIST) return null;
        }
        for (const g of guards) {
          if (Math.hypot(g.x - cx, g.y - cy) < 1.5) return null;
        }
      }
      let open = 0;
      for (let oy = -2; oy <= 2; oy++) {
        for (let ox = -2; ox <= 2; ox++) {
          if (isWalkable(tx + ox, ty + oy)) open++;
        }
      }
      const lastVisit = this.tileLastVisitAt ? this.tileLastVisitAt[ty * MAP_WIDTH + tx] : -100_000;
      const onBeat = this.tickCount - lastVisit < RECENT_GLOBAL_WINDOW ? 4 : 0;
      return open + onBeat + this.coinRng() * 3;
    };

    for (const strict of [true, false]) {
      let best: { x: number; y: number } | null = null;
      let bestScore = -Infinity;
      for (let i = 0; i < COIN_SAMPLE_COUNT; i++) {
        const tile = this.walkableTiles[Math.floor(this.coinRng() * this.walkableTiles.length)];
        const score = scoreTile(tile.x, tile.y, strict);
        if (score === null || score <= bestScore) continue;
        bestScore = score;
        best = { x: tile.x + 0.5, y: tile.y + 0.5 };
      }
      if (best) return best;
    }
    return null;
  }

  private _checkCoinPickups(): void {
    if (this.coins.length === 0) return;
    for (const player of this.room.state.players.values()) {
      if (!player.isConnected || !this._inPlay(player)) continue;
      const dgc = this.room.state.dgcPlayers.get(player.id);
      if (!dgc || dgc.x < 0) continue;
      for (const coin of this.coins) {
        if (Math.hypot(coin.x - dgc.x, coin.y - dgc.y) > COIN_PICKUP_RADIUS) continue;
        dgc.coins++;
        const grab = { id: coin.id, x: coin.x, y: coin.y, playerId: player.id, points: COIN_POINTS };
        const next = this._pickCoinSpot(coin);
        if (next) {
          coin.id = this.nextCoinId++;
          coin.x = next.x;
          coin.y = next.y;
        } else {
          this.coins = this.coins.filter((c) => c !== coin);
        }
        this.broadcast("dgc_coins", { ...this._coinSnapshot(false), grab });
        break; // one coin per player per tick
      }
    }
  }

  // ── Bracket helpers ───────────────────────────────────────────────────────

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

  /**
   * The clock ran out (or nobody is left): stop the world, show every screen
   * the round's breakdown (V8), then hand back to BaseGame after the hold.
   */
  private _endRound(): void {
    if (!this.tickInterval) return;

    clearInterval(this.tickInterval);
    this.tickInterval = null;

    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
      this.roundTimeout = null;
    }

    this.moveIntents.clear();
    for (const dgc of this.room.state.dgcPlayers.values()) {
      if (dgc.isDetected) dgc.isDetected = false;
    }
    this.roundOverPayload = {
      round: this.currentRound,
      practice: this.isPracticeRoundNow(),
      lines: [...this.room.state.players.values()]
        .filter((p) => this._participated(p.id))
        .map((p) => this._roundLine(p.id)),
    };
    this.broadcast("dgc_round_over", this.roundOverPayload);

    if (this.roundOverBeatMs <= 0) {
      this._finishRound();
    } else {
      void this.delay(this.roundOverBeatMs).then(() => this._finishRound());
    }
  }

  private _finishRound(): void {
    const resolve = this.roundResolve;
    this.roundResolve = null;
    resolve?.();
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

    // P16: clear the practice outcome only after its round-end screen, so a
    // player caught out in practice sees "You were caught!", not "evaded".
    for (const p of this.room.state.players.values()) {
      p.isEliminated = false;
      const dgc = this._dgc(p.id);
      dgc.isDetected = false;
      dgc.detectionMeter = 0;
      dgc.timesCaught = 0;
      dgc.coins = 0;
    }
    this.caughtThisRound.clear();

    this.room.state.isPracticeRound = false;
  }
}
