/**
 * server/src/games/registry-04-escape-maze/index.ts
 *
 * "Escape A Maze" — Two game modes:
 *
 * Mode 1 — Individual Navigation
 * ──────────────────────────────
 * - Each player controls their own runner on a shared maze.
 * - The whole maze is on the TV (required); each phone shows a close-up map
 *   around its own runner above a four-wedge tap pad.
 * - Players race to reach the exit within the time limit.
 * - Scoring: escaping is worth a flat bonus + finish-order points + time
 *   left; not escaping is worth a little + how close you got.
 *
 * Mode 2 — Team Shake (4 players per team)
 * ─────────────────────────────────────────
 * - Hosts can explicitly choose individual or team mode.
 * - Team mode only runs when motion-ready players can form full teams of 4.
 * - Otherwise the game falls back to individual mode.
 * - Each team of 4 shares a single runner on the maze.
 * - Each team member is assigned a direction: UP, DOWN, LEFT, RIGHT.
 * - Shaking the phone sends a movement impulse in the assigned direction.
 * - Teams race to get their shared runner to the exit.
 * - G04-2: if a later round can't form full teams (someone dropped), the
 *   leftovers join existing teams doubling up a direction; with fewer than 4
 *   motion-ready players left the rest of the game runs in individual mode.
 *   The resolved mode is always mirrored to `state.resolvedGameMode`, which
 *   the TV reads (G04-1 — a one-shot broadcast fired before it mounted).
 *
 * Maze Generation (mazeGen.ts)
 * ───────────────
 * - Seeded recursive backtracker, a few loops knocked through single walls,
 *   one fork, and a route budget so the clock is always beatable.
 * - Start and exit are in opposite corners (seeded).
 * - Mazes grow each round: 10×7 cells / ~10 % loops in round 1, 14×10 / ~3 %
 *   in the last round. A short time limit (or team play) shrinks them.
 * - Stored as a flat tile array (0 wall, 1 path, 2 exit, 3 start), mirrored
 *   to RoomState.mapTiles as JSON.
 *
 * Fog round ("lights out")
 * ────────────────────────
 * The final round of a 2+ round game is played in the dark (no lobby
 * setting: it rotates in by round). Each runner sees FOG_VISION_STEPS moves
 * around itself; the server tracks what every runner has seen and what the
 * whole room has uncovered:
 * - individual phones get `maze_seen` (their own explored tiles) and show
 *   only those on the close-up map;
 * - the TV gets `maze_reveal` (everyone's exploration, stitched together)
 *   and uncovers the maze as runners explore it;
 * - in team mode each teammate's phone holds a different quarter of the real
 *   map (`maze_role.section`), so the team stitches the map together by
 *   talking while the TV only shows where teams have been.
 * The exit glows through the fog, and the fog maze is checked so a careful
 * explorer escapes within half the clock (mazeGen.generateFogMaze).
 *
 * Lifecycle
 * ─────────
 * Standard BaseGame round loop. Each round: new maze → race (ends when the
 * clock runs out or every runner escaped) → a short recap (`maze_round_over`,
 * still in_round, input closed) with every runner's trail and the fastest
 * escape → round_end.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededShuffle, stringSeed } from "../../utils/rng";
import {
  FOG_VISION_STEPS,
  TILE_EXIT,
  TILE_WALL,
  distancesTo,
  exploreBudget,
  fogMazeParams,
  generateFogMaze,
  generateMaze,
  mazeParams,
  roundDifficulty,
  roundVariant,
  visibleTiles,
  type RoundVariant,
  type TilePoint,
} from "./mazeGen";

// ── Timing ────────────────────────────────────────────────────────────────────

/** Default round length (s); the lobby's time limit (10–300 s) overrides it. */
export const DEFAULT_TIME_LIMIT_SECS = 60;
const MIN_TIME_LIMIT_SECS = 10;
const MAX_TIME_LIMIT_SECS = 300;

/** Minimum time between accepted moves from one player/team (ms). */
export const MOVE_DEBOUNCE_MS = 100;

/** How often to evaluate position sync broadcasts (ms) — one move's worth. */
const SYNC_TICK_MS = 100;

/** Periodic full-sync heartbeat for idle position updates (ms). */
const POSITION_HEARTBEAT_MS = 1000;

/** Timer broadcast cadence (ms). */
const TIMER_TICK_MS = 250;

/** Minimum interval between accepted shakes (ms). */
const SHAKE_DEBOUNCE_MS = 300;

/** How long the end-of-round recap (trails, fastest, "N tiles away") shows. */
export const RECAP_MS = 3500;

/** Trail entries kept per runner (one per move; far more than a round needs). */
const TRAIL_MAX = 2000;

/** Distinct runner colours (the client palette has the same count). */
const COLOR_SLOTS = 16;

// ── Scoring ───────────────────────────────────────────────────────────────────

/** Flat bonus for escaping: keeps every escaper above every non-escaper. */
const ESCAPE_POINTS = 100;

/** Points for finishing (decreasing by finish order). */
const FINISH_POINTS = [1000, 700, 500, 350, 250, 200, 150, 120, 100, 80, 60, 50, 40, 30, 20, 10];

/** Bonus per second remaining on the clock when you escape. */
const TIME_BONUS_PER_SEC = 5;

/** Didn't escape but played. */
const PARTICIPATION_POINTS = 25;

/** Up to this much more for how far along the shortest route you got (P15). */
const PROGRESS_POINTS = 75;

/** Points for an escape: bonus + finish order + 5 per second left. */
export function escapePoints(order: number, timeMs: number, roundSecs: number): number {
  const orderPoints = FINISH_POINTS[order - 1] ?? FINISH_POINTS[FINISH_POINTS.length - 1];
  const secsRemaining = Math.max(0, roundSecs - timeMs / 1000);
  return ESCAPE_POINTS + orderPoints + Math.floor(secsRemaining * TIME_BONUS_PER_SEC);
}

/**
 * Points for a runner that didn't escape: participation + a share of
 * PROGRESS_POINTS for how much of the start→exit distance they covered
 * (maze distance, not straight line). Always below the smallest escape.
 */
export function stuckPoints(tilesFromExit: number, startTiles: number): number {
  if (!(startTiles > 0) || !(tilesFromExit >= 0)) return PARTICIPATION_POINTS;
  const progress = Math.min(1, Math.max(0, 1 - tilesFromExit / startTiles));
  return PARTICIPATION_POINTS + Math.min(PROGRESS_POINTS - 1, Math.floor(PROGRESS_POINTS * progress));
}

// ── Direction enum ────────────────────────────────────────────────────────────

type Direction = "up" | "down" | "left" | "right";

const DIR_OFFSETS: Record<Direction, { dx: number; dy: number }> = {
  up:    { dx: 0,  dy: -1 },
  down:  { dx: 0,  dy: 1 },
  left:  { dx: -1, dy: 0 },
  right: { dx: 1,  dy: 0 },
};

// ── Types ─────────────────────────────────────────────────────────────────────

interface PlayerPos {
  x: number; // tile-space x
  y: number; // tile-space y
  escaped: boolean;
  escapeOrder: number;
  escapeTimeMs: number;
  lastMoveAt: number;
  /** Every tile visited, as flat indices (for the recap trails). */
  trail: number[];
  /** Fog round, individual: every tile this runner has seen (else null). */
  seen: Uint8Array | null;
  /** Newly seen tiles not yet sent to the runner's phone. */
  seenDelta: number[];
}

/** One teammate's quarter of the map in a team fog round (tile space). */
interface MapSection {
  x: number;
  y: number;
  w: number;
  h: number;
  piece: "top-left" | "top-right" | "bottom-left" | "bottom-right";
}

const PIECES: ReadonlyArray<MapSection["piece"]> = ["top-left", "top-right", "bottom-left", "bottom-right"];

interface TeamState {
  teamId: number;
  memberIds: string[]; // 4 session IDs (more when leftovers double up)
  roles: Map<string, Direction>; // sessionId → assigned direction
  pos: PlayerPos;
  lastShakeAt: Map<string, number>; // per-member debounce
  /** Fog round: each member's quarter of the map, fixed for the round. */
  sections: Map<string, MapSection>;
}

/** G04-3: own-property check so `"__proto__"`/`"constructor"` aren't directions. */
function isDirection(value: unknown): value is Direction {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DIR_OFFSETS, value);
}

type EndReason = "escaped" | "time";

/** One runner (player or team) in the TV recap. */
interface RecapRunner {
  id: string;
  name: string;
  /** Colour slot: player slot in individual mode, team id in team mode. */
  color: number;
  team: boolean;
  escaped: boolean;
  order: number;
  timeMs: number;
  tilesFromExit: number;
  trail: number[];
}

interface DisplayRecap {
  mode: "individual" | "team";
  variant: RoundVariant;
  practice: boolean;
  reason: EndReason;
  startTiles: number;
  runners: RecapRunner[];
  fastest: { name: string; color: number; team: boolean; timeMs: number } | null;
  closest: { name: string; color: number; team: boolean; tilesFromExit: number } | null;
}

interface PhoneRecap {
  mode: "individual" | "team";
  variant: RoundVariant;
  practice: boolean;
  reason: EndReason;
  spectator: boolean;
  escaped: boolean;
  order: number;
  timeMs: number;
  tilesFromExit: number;
  startTiles: number;
  points: number;
  fastest: { name: string; timeMs: number } | null;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class EscapeMazeGame extends BaseGame {
  /** P2: the maze only exists in full on the TV. */
  static override requiresTV = true;
  /** P9: the unreachable 1v1 bracket path was removed. */
  static override supportsBracket = false;
  static override minPlayers = 1;
  static override maxPlayers = 16;
  static override defaultRoundCount = 2;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override defaultTimeLimitSecs = DEFAULT_TIME_LIMIT_SECS;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = false;

  /** "individual" or "team" — the host's pick, if the room can play it. */
  private gameMode: "individual" | "team" = "individual";

  /** Per-player positions (individual mode). Key = sessionId. */
  private playerPositions: Map<string, PlayerPos> = new Map();

  /** Team state (team mode). */
  private teams: TeamState[] = [];

  /** Current maze tile data. */
  private mazeTiles: number[] = [];
  private mapW = 0;
  private mapH = 0;

  /** Moves from each tile to the exit (BFS over the maze). */
  private distToExit: Int32Array = new Int32Array(0);

  /** This round's variant: the classic lit maze, or the fog round. */
  private variant: RoundVariant = "classic";

  /** Fog round: every tile any runner has uncovered (the TV's map), else null. */
  private revealed: Uint8Array | null = null;

  /** Newly uncovered tiles not yet sent to the TV. */
  private revealDelta: number[] = [];

  /** Start position (tile space). */
  private startPos: TilePoint = { x: 1, y: 1 };

  /** Exit position (tile space). */
  private exitPos: TilePoint = { x: 1, y: 1 };

  /** Finish counter for scoring order. */
  private finishCount = 0;

  /** Round start timestamp. */
  private roundStartMs = 0;

  /** This round's length (the lobby time limit, clamped). */
  private roundSecs = DEFAULT_TIME_LIMIT_SECS;

  /** True from the maze broadcast until the round ends (moves accepted). */
  private roundLive = false;

  /** The recap shown between the race and round_end (null otherwise). */
  private recap: { display: DisplayRecap; phones: Map<string, PhoneRecap> } | null = null;

  /** Points each player earned this round (computed once when it ends). */
  private roundPoints: Map<string, number> = new Map();

  /** Stable runner colour per player for the whole game (P1). */
  private colorSlots: Map<string, number> = new Map();

  /**
   * Names of runners who escaped this round and were then dropped: their
   * result stays on the board and in the recap, and is scored. Forgotten
   * (with their colour) when the next round starts.
   */
  private departedNames: Map<string, string> = new Map();

  /** Position sync interval. */
  private syncInterval: ReturnType<typeof setInterval> | null = null;

  /** Round timer interval. */
  private timerInterval: ReturnType<typeof setInterval> | null = null;

  /** True when positions changed since the last sync broadcast. */
  private positionSyncDirty = false;

  /** Timestamp of the last position/team-position broadcast. */
  private lastPositionBroadcastAt = 0;

  /**
   * Perf: what the last `maze_timer` broadcast showed. Both screens display
   * whole seconds (ceil) and the finish count, so a tick that changes
   * neither is not broadcast (4 → 1 broadcast/s). Reset each round.
   */
  private lastTimerShown: { secs: number; finishCount: number } | null = null;

  /** Resolve to end the round early (all escaped). */
  private roundResolve: (() => void) | null = null;

  /** Active timeout that force-ends the current round. */
  private roundTimeout: ReturnType<typeof setTimeout> | null = null;

  /** Monotonic token so stale round timers cannot end a newer round. */
  private activeRoundToken = 0;

  /** Seed for maze generation. */
  private mazeSeed = 0;

  /** Seed for per-round randomness (maze layout, team shuffle). */
  private roundSeed = 0;

  private configuredMode(): "individual" | "team" {
    return this.room.state.gameConfig.gameMode === "team" ? "team" : "individual";
  }

  private _motionReadyPlayers() {
    return this._activePlayers().filter((p) => this.hasMotionPermission(p));
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // Reset player state
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }

    this.mazeSeed = stringSeed(`${this.seedPrefix}:maze`);

    // P1: one colour per player for the whole game, in join order, kept
    // across reconnects (onPlayerReconnected migrates it to the new id).
    this.colorSlots.clear();
    for (const id of this.room.state.players.keys()) this._colorSlot(id);

    // 2.8: team mode requires EVERY active player to have motion. When any
    // player lacks it, building teams only from `_motionReadyPlayers()` left
    // the rest staring at an empty team + disabled SHAKE for the whole
    // round. Fall back to individual (dpad) mode so everyone can play.
    const desiredMode = this.configuredMode();
    const activeCount = this._activePlayers().length;
    const motionReadyCount = this._motionReadyPlayers().length;
    if (
      desiredMode === "team" &&
      motionReadyCount >= 4 &&
      motionReadyCount === activeCount &&
      motionReadyCount % 4 === 0
    ) {
      this.gameMode = "team";
    } else {
      this.gameMode = "individual";
    }
    // M14: expose the resolved mode so instructions match what actually runs
    // (a team→individual fallback must not show team instructions). The TV
    // also derives its mode from this (G04-1) — the old one-shot `maze_mode`
    // broadcast fired here, before any game component was mounted (GX-11).
    this.room.state.resolvedGameMode = this.gameMode;
  }

  protected override async runRound(round: number): Promise<void> {
    const roundToken = this._beginRound(round);

    // G04-2: a team round needs at least one full team of motion-ready
    // players. If drops left fewer than 4, play on in individual mode rather
    // than leaving everyone on a dead SHAKE screen.
    if (this.gameMode === "team" && this._motionReadyPlayers().length < 4) {
      this.gameMode = "individual";
      this.room.state.resolvedGameMode = "individual";
    }

    // P13: honour the lobby time limit; P3/P6: the maze grows each round and
    // its shortest route always fits the clock. The final round is the fog
    // round (its own mid-size maze, checked for a careful explorer).
    this.roundSecs = this._timeLimitSecs();
    const roundCount = this.room.state.gameConfig.roundCount;
    const practice = this.isPracticeRoundNow();
    this.variant = roundVariant(round, roundCount, practice);
    this._generateMaze(roundDifficulty(round, roundCount, practice));

    // Set map data on room state (for TV rendering)
    this.room.state.mapTiles = JSON.stringify(this.mazeTiles);
    this.room.state.mapWidth = this.mapW;
    this.room.state.mapHeight = this.mapH;
    this.room.state.roundDurationSecs = this.roundSecs;
    this.roundLive = true;

    if (this.gameMode === "individual") {
      await this._runIndividualRound(roundToken);
    } else {
      await this._runTeamRound(roundToken);
    }

    // Clean up intervals
    this._clearRoundLifecycle(roundToken);

    await this._runRecap(roundToken);
  }

  protected override scoreRound(_round: number): void {
    // RES-02: by the id the round knew them by, so an escape (or a recap
    // result) still pays out to a player who dropped afterwards: onto their
    // parked record, or their new slot if they came back.
    for (const [sessionId, points] of this.roundPoints) {
      this.awardPoints(sessionId, points);
    }
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const input = data as Record<string, unknown>;

    // Phase gate: only accept movement while the race is live. A phone that
    // missed the countdown→in_round transition (or a stale handler firing at
    // round_end / during the recap) would otherwise keep moving the runner
    // after the round was scored — spurious "ESCAPED!" broadcasts.
    if (this.room.state.phase !== "in_round" || !this.roundLive) return;

    if (this.gameMode === "individual" && input.action === "move") {
      if (isDirection(input.direction)) this._handleIndividualMove(client.sessionId, input.direction);
    } else if (this.gameMode === "team" && input.action === "shake") {
      this._handleTeamShake(client.sessionId);
    }
  }

  override teardown(): void {
    super.teardown();
    this.activeRoundToken++;
    this._clearRoundLifecycle();
    this.roundLive = false;
    this.recap = null;
    this.revealed = null;
    this.revealDelta = [];
    this.positionSyncDirty = false;
    this.lastPositionBroadcastAt = 0;
    this.playerPositions.clear();
    this.roundPoints.clear();
    this.departedNames.clear();
    this.teams = [];
    this.roundResolve = null;
  }

  /**
   * S52 (theme #1): re-send the full round state so a phone/TV that refreshed
   * mid-round resumes the live maze instead of sitting on "Building the
   * maze…" (the pre-sync phone had no recovery until the next maze_generated,
   * which only fires on a fresh round).
   *
   * GX-02: displays get the same shared snapshot (maze, timer, positions)
   * plus the team roster and the escape log; phones get their role and, if
   * they already escaped, their escape result. During the recap both get
   * the recap instead. Every message is an idempotent snapshot
   * (`maze_generated` clears the TV's escape log before the replay).
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round") return;
    if (this.mazeTiles.length === 0) return;

    const isDisplay = this.isViewScreenClient(client);

    client.send("maze_mode", { mode: this.gameMode });

    // Maze — same payload shape as maze_generated so the TV canvas and the
    // phone's "playing" transition both recover.
    client.send("maze_generated", this._mazePayload());

    if (isDisplay) {
      if (this.gameMode === "team") client.send("maze_teams", this._teamsPayload());
    } else {
      // Per-player role (also flips the phone out of "waiting" via subPhase).
      client.send("maze_role", this._rolePayload(client.sessionId));
    }

    // Timer + positions so both screens render immediately.
    client.send("maze_timer", {
      timeRemaining: this.roundLive ? this._timeRemainingMs() : 0,
      finishCount: this.finishCount,
    });

    if (this.gameMode === "individual") {
      client.send("maze_positions", this._positionsPayload());
    } else {
      client.send("maze_team_positions", this._teamPositionsPayload());
    }

    // Fog round: the whole uncovered map (TV) or your own explored tiles
    // (phone), as a snapshot that replaces whatever the client had.
    if (this.revealed) {
      if (isDisplay) {
        client.send("maze_reveal", { tiles: setIndices(this.revealed), reset: true });
      } else {
        const seen = this.playerPositions.get(client.sessionId)?.seen;
        if (seen) client.send("maze_seen", { tiles: setIndices(seen), reset: true });
      }
    }

    if (isDisplay) {
      // Escape log, oldest first (the TV appends each event).
      if (this.gameMode === "individual") {
        const escaped = [...this.playerPositions.entries()]
          .filter(([, pos]) => pos.escaped)
          .sort(([, a], [, b]) => a.escapeOrder - b.escapeOrder);
        for (const [id, pos] of escaped) {
          client.send("maze_player_escaped", this._playerEscapedPayload(id, pos));
        }
      } else {
        const escaped = this.teams
          .filter((t) => t.pos.escaped)
          .sort((a, b) => a.pos.escapeOrder - b.pos.escapeOrder);
        for (const team of escaped) {
          client.send("maze_team_escaped", this._teamEscapedPayload(team));
        }
      }
      if (this.recap) client.send("maze_round_over", this.recap.display);
      return;
    }

    if (this.recap) {
      client.send("maze_round_over", this.recap.phones.get(client.sessionId) ?? this._spectatorRecap());
      return;
    }

    // A phone that already escaped must not be dropped back onto the controls.
    const myPos = this.gameMode === "individual"
      ? this.playerPositions.get(client.sessionId)
      : this.teams.find((t) => t.memberIds.includes(client.sessionId))?.pos;
    if (myPos?.escaped) {
      client.send("maze_you_escaped", { order: myPos.escapeOrder, timeMs: myPos.escapeTimeMs });
    }
  }

  private _mazePayload() {
    return {
      width: this.mapW,
      height: this.mapH,
      startX: this.startPos.x,
      startY: this.startPos.y,
      exitX: this.exitPos.x,
      exitY: this.exitPos.y,
      tiles: [...this.mazeTiles],
      variant: this.variant,
      /** Fog round: walking steps a runner sees around itself (0 = no fog). */
      vision: this.variant === "fog" ? FOG_VISION_STEPS : 0,
    };
  }

  /** `maze_role` for one phone. Never omits `teamMembers` (G04-2 client crash). */
  private _rolePayload(sessionId: string) {
    if (this.gameMode === "individual") {
      return { mode: "individual" as const, controlType: "dpad" as const };
    }
    const team = this.teams.find((t) => t.memberIds.includes(sessionId));
    if (!team) {
      return { mode: "team" as const, teamId: -1, direction: "", teamMembers: [] };
    }
    return {
      mode: "team" as const,
      teamId: team.teamId,
      direction: team.roles.get(sessionId) ?? "",
      teamMembers: team.memberIds.map((id) => ({
        id,
        name: this._playerName(id),
        direction: team.roles.get(id) ?? "",
      })),
      // Fog round: this teammate's quarter of the real map (map stitching).
      section: team.sections.get(sessionId) ?? null,
    };
  }

  /**
   * The quarter of the maze a teammate holds in a team fog round: members
   * 1–4 get the four quarters (a fifth or later member doubles one up). The
   * quarters share their middle row/column so the pieces visibly join.
   */
  private _sectionFor(memberIndex: number): MapSection {
    const q = ((memberIndex % 4) + 4) % 4;
    const midX = Math.floor(this.mapW / 2);
    const midY = Math.floor(this.mapH / 2);
    const left = q % 2 === 0;
    const top = q < 2;
    return {
      x: left ? 0 : midX,
      y: top ? 0 : midY,
      w: left ? midX + 1 : this.mapW - midX,
      h: top ? midY + 1 : this.mapH - midY,
      piece: PIECES[q],
    };
  }

  private _teamsPayload() {
    return {
      teams: this.teams.map((t) => ({
        teamId: t.teamId,
        members: t.memberIds.map((id) => ({
          id,
          name: this._playerName(id),
          direction: t.roles.get(id) ?? "",
        })),
      })),
    };
  }

  /**
   * Clean up a permanently-dropped player's runner/team/roles so the round
   * keeps running with the remaining players (their stale position would
   * otherwise keep the runner frozen at its last spot for the whole round).
   *
   * A runner (or a team member) who already escaped this round keeps that
   * result: it stays at the exit, in the escape log and the recap, and is
   * scored. The escape used to vanish with the slot, points and all.
   */
  override onPlayerDropped(sessionId: string): void {
    const escaped =
      (this.playerPositions.get(sessionId)?.escaped ?? false) ||
      this.teams.some((t) => t.pos.escaped && t.memberIds.includes(sessionId));
    if (escaped) {
      const name = this.room.state.players.get(sessionId)?.name;
      if (name !== undefined) this.departedNames.set(sessionId, name);
      return;
    }

    this.playerPositions.delete(sessionId);
    this.colorSlots.delete(sessionId); // free the colour for a newcomer
    for (const team of this.teams) {
      const idx = team.memberIds.indexOf(sessionId);
      if (idx !== -1) team.memberIds.splice(idx, 1);
      team.roles.delete(sessionId);
      team.lastShakeAt.delete(sessionId);
      team.sections.delete(sessionId);
    }
    this._markPositionSyncDirty();
    // The dropped runner may have been the last one still racing.
    if (this.roundLive) this._endRoundIfNobodyRacing();
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // Migrate per-player position, colour, points, recap and team
    // membership/roles so a page refresh mid-round lets the player keep
    // moving in the same colour (S52, P1).
    const moveKey = <V>(map: Map<string, V>) => {
      if (!map.has(oldId)) return;
      const value = map.get(oldId)!;
      map.delete(oldId);
      map.set(newId, value);
    };
    moveKey(this.playerPositions);
    moveKey(this.colorSlots);
    moveKey(this.roundPoints);
    if (this.recap) moveKey(this.recap.phones);
    for (const team of this.teams) {
      for (let i = 0; i < team.memberIds.length; i++) {
        if (team.memberIds[i] === oldId) team.memberIds[i] = newId;
      }
      moveKey(team.roles);
      moveKey(team.lastShakeAt);
      moveKey(team.sections);
    }
  }

  // ── Maze generation ───────────────────────────────────────────────────────

  private _generateMaze(difficulty: number): void {
    const maze = this.variant === "fog"
      ? generateFogMaze(
        fogMazeParams(this.roundSecs, this.gameMode),
        this.roundSeed,
        FOG_VISION_STEPS,
        exploreBudget(this.roundSecs, this.gameMode),
      )
      : generateMaze(mazeParams(difficulty, this.roundSecs, this.gameMode), this.roundSeed);
    this.mazeTiles = maze.tiles;
    this.mapW = maze.width;
    this.mapH = maze.height;
    this.startPos = maze.start;
    this.exitPos = maze.exit;
    this.distToExit = distancesTo(maze.tiles, maze.width, maze.height, maze.exit);
    this.revealed = this.variant === "fog" ? new Uint8Array(maze.width * maze.height) : null;
    this.revealDelta = [];

    this.broadcast("maze_generated", this._mazePayload());
  }

  private _tileIndex(x: number, y: number): number {
    return y * this.mapW + x;
  }

  /** Moves from (x, y) to the exit along the maze. */
  private _tilesFromExit(pos: { x: number; y: number }): number {
    const d = this.distToExit[this._tileIndex(pos.x, pos.y)];
    return typeof d === "number" && d >= 0 ? d : this._startTiles();
  }

  private _startTiles(): number {
    const d = this.distToExit[this._tileIndex(this.startPos.x, this.startPos.y)];
    return typeof d === "number" && d > 0 ? d : 1;
  }

  /**
   * A runner on the start tile. In a fog round it immediately sees around
   * the start; `trackSeen` keeps its own explored map (individual phones —
   * team phones hold map pieces instead).
   */
  private _newPos(trackSeen = false): PlayerPos {
    const pos: PlayerPos = {
      x: this.startPos.x,
      y: this.startPos.y,
      escaped: false,
      escapeOrder: 0,
      escapeTimeMs: 0,
      lastMoveAt: 0,
      trail: [this._tileIndex(this.startPos.x, this.startPos.y)],
      seen: trackSeen && this.revealed ? new Uint8Array(this.mapW * this.mapH) : null,
      seenDelta: [],
    };
    this._reveal(pos);
    return pos;
  }

  /** Fog round: uncover what a runner sees from where it stands. */
  private _reveal(pos: PlayerPos): void {
    const revealed = this.revealed;
    if (!revealed) return;
    for (const t of visibleTiles(this.mazeTiles, this.mapW, this.mapH, pos.x, pos.y, FOG_VISION_STEPS)) {
      if (pos.seen && !pos.seen[t]) {
        pos.seen[t] = 1;
        pos.seenDelta.push(t);
      }
      if (!revealed[t]) {
        revealed[t] = 1;
        this.revealDelta.push(t);
      }
    }
  }

  /**
   * Fog round: send what was uncovered since the last sync — the stitched
   * map to the TV, each runner's own new tiles to its phone. Runs with every
   * position sync, so the reveal keeps pace with the runners.
   */
  private _flushFog(): void {
    if (!this.revealed) return;
    if (this.revealDelta.length > 0) {
      this.sendToViewScreens("maze_reveal", { tiles: this.revealDelta, reset: false });
      this.revealDelta = [];
    }
    for (const [id, pos] of this.playerPositions) {
      if (pos.seenDelta.length === 0) continue;
      this.send(id, "maze_seen", { tiles: pos.seenDelta, reset: false });
      pos.seenDelta = [];
    }
  }

  /**
   * Try to step a runner one tile. Returns the tile it moved onto, or
   * "wall" / "blocked" (debounced or off the map).
   */
  private _step(pos: PlayerPos, direction: Direction, now: number): number | "wall" | "blocked" {
    if (now - pos.lastMoveAt < MOVE_DEBOUNCE_MS) return "blocked";
    const { dx, dy } = DIR_OFFSETS[direction];
    const newX = pos.x + dx;
    const newY = pos.y + dy;
    if (newX < 0 || newX >= this.mapW || newY < 0 || newY >= this.mapH) return "blocked";
    const idx = this._tileIndex(newX, newY);
    const tile = this.mazeTiles[idx];
    if (tile === TILE_WALL) return "wall";
    pos.x = newX;
    pos.y = newY;
    pos.lastMoveAt = now;
    if (pos.trail.length < TRAIL_MAX) pos.trail.push(idx);
    this._reveal(pos);
    this._markPositionSyncDirty();
    return tile;
  }

  // ── Individual mode ───────────────────────────────────────────────────────

  private async _runIndividualRound(roundToken: number): Promise<void> {
    const players = this._activePlayers();

    // Initialize player positions at start
    this.playerPositions.clear();
    for (const p of players) {
      this._colorSlot(p.id);
      this.playerPositions.set(p.id, this._newPos(true));
    }

    // Send each player their role info
    for (const p of players) {
      this.send(p.id, "maze_role", {
        mode: "individual",
        controlType: "dpad", // phone shows the wedge pad
      });
    }

    // Broadcast initial positions
    this._broadcastPositionSync(true);

    // Start sync and timer intervals
    this.syncInterval = setInterval(() => this._broadcastPositionSync(), SYNC_TICK_MS);
    this.lastTimerShown = null;
    this.timerInterval = setInterval(() => this._timerTick(), TIMER_TICK_MS);

    // Wait for round to end (all escaped or time runs out)
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
      this._scheduleRoundTimeout(roundToken);
    });
  }

  private _handleIndividualMove(sessionId: string, direction: Direction): void {
    const pos = this.playerPositions.get(sessionId);
    if (!pos || pos.escaped) return;

    const result = this._step(pos, direction, Date.now());
    if (result === "blocked") return;
    if (result === "wall") {
      this.send(sessionId, "maze_wall_bump", { direction });
      return;
    }
    if (result === TILE_EXIT) this._playerEscaped(sessionId);
  }

  private _playerEscapedPayload(sessionId: string, pos: PlayerPos) {
    return {
      playerId: sessionId,
      playerName: this._playerName(sessionId),
      order: pos.escapeOrder,
      timeMs: pos.escapeTimeMs,
      color: this._colorSlot(sessionId),
    };
  }

  private _playerEscaped(sessionId: string): void {
    const pos = this.playerPositions.get(sessionId);
    if (!pos || pos.escaped) return;

    this.finishCount++;
    pos.escaped = true;
    pos.escapeOrder = this.finishCount;
    pos.escapeTimeMs = Date.now() - this.roundStartMs;
    this._markPositionSyncDirty();

    this.broadcast("maze_player_escaped", this._playerEscapedPayload(sessionId, pos));

    this.send(sessionId, "maze_you_escaped", {
      order: this.finishCount,
      timeMs: pos.escapeTimeMs,
    });

    this._endRoundIfNobodyRacing();
  }

  // ── Team mode ─────────────────────────────────────────────────────────────

  private async _runTeamRound(roundToken: number): Promise<void> {
    // G04-2: full teams of 4 come from motion-ready players; everyone else
    // still active (a leftover after a drop, or a player whose motion
    // permission lapsed) joins a team doubling up a direction instead of
    // getting no role — they used to sit on a dead D-pad.
    const motionReady = this._motionReadyPlayers();
    const teamCount = Math.floor(motionReady.length / 4);
    const shuffled = seededShuffle(motionReady, this.roundSeed ^ 0x51f15e5d);
    const core = shuffled.slice(0, teamCount * 4);
    const coreIds = new Set(core.map((p) => p.id));
    const extras = [
      ...shuffled.slice(teamCount * 4),
      ...this._activePlayers().filter((p) => !this.hasMotionPermission(p)),
    ].filter((p) => !coreIds.has(p.id));

    this.teams = [];
    const directions: Direction[] = ["up", "down", "left", "right"];

    for (let t = 0; t < teamCount; t++) {
      const members = core.slice(t * 4, t * 4 + 4);
      // Extras are dealt round-robin across teams.
      extras.forEach((p, i) => {
        if (i % teamCount === t) members.push(p);
      });

      const roles = new Map<string, Direction>();
      const lastShakeAt = new Map<string, number>();
      const sections = new Map<string, MapSection>();
      members.forEach((m, i) => {
        roles.set(m.id, directions[i % directions.length]);
        lastShakeAt.set(m.id, 0);
        if (this.variant === "fog") sections.set(m.id, this._sectionFor(i));
      });

      this.teams.push({
        teamId: t,
        memberIds: members.map((m) => m.id),
        roles,
        pos: this._newPos(),
        lastShakeAt,
        sections,
      });
    }

    // Send each member their role
    for (const team of this.teams) {
      for (const id of team.memberIds) {
        this.send(id, "maze_role", this._rolePayload(id));
      }
    }

    // Broadcast team setup
    this.broadcast("maze_teams", this._teamsPayload());

    // Broadcast initial positions
    this._broadcastPositionSync(true);

    // Start sync interval
    this.syncInterval = setInterval(() => this._broadcastPositionSync(), SYNC_TICK_MS);
    this.lastTimerShown = null;
    this.timerInterval = setInterval(() => this._timerTick(), TIMER_TICK_MS);

    // Wait for round to end
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
      this._scheduleRoundTimeout(roundToken);
    });
  }

  private _handleTeamShake(sessionId: string): void {
    // Any team member may push: a phone with a sensor sends a shake, one
    // without (or a G04-2 leftover who never granted motion) gets the tap
    // fallback button after 2 s with no motion (P7).

    // Find which team this player belongs to
    const team = this.teams.find((t) => t.memberIds.includes(sessionId));
    if (!team || team.pos.escaped) return;

    const now = Date.now();
    const lastShake = team.lastShakeAt.get(sessionId) ?? 0;
    if (now - lastShake < SHAKE_DEBOUNCE_MS) return;
    team.lastShakeAt.set(sessionId, now);

    // Get this player's assigned direction
    const direction = team.roles.get(sessionId);
    if (!direction) return;

    const result = this._step(team.pos, direction, now);
    if (result === "blocked") return;
    if (result === "wall") {
      this.send(sessionId, "maze_wall_bump", { direction });
      return;
    }
    if (result === TILE_EXIT) this._teamEscaped(team);
  }

  private _teamEscapedPayload(team: TeamState) {
    return {
      teamId: team.teamId,
      memberNames: team.memberIds.map((id) => this._playerName(id)),
      order: team.pos.escapeOrder,
      timeMs: team.pos.escapeTimeMs,
    };
  }

  private _teamEscaped(team: TeamState): void {
    if (team.pos.escaped) return;

    this.finishCount++;
    team.pos.escaped = true;
    team.pos.escapeOrder = this.finishCount;
    team.pos.escapeTimeMs = Date.now() - this.roundStartMs;
    this._markPositionSyncDirty();

    this.broadcast("maze_team_escaped", this._teamEscapedPayload(team));

    // Notify each team member
    for (const mid of team.memberIds) {
      this.send(mid, "maze_you_escaped", {
        order: this.finishCount,
        timeMs: team.pos.escapeTimeMs,
      });
    }

    this._endRoundIfNobodyRacing();
  }

  // ── Round end: points and recap ───────────────────────────────────────────

  /**
   * End the race once nobody who could still finish is racing: every runner
   * escaped, or the ones left have been away longer than the 15 s wait
   * tolerance (a quiet, disconnected player used to hold everyone for the
   * full clock). The tolerance, not a shorter cut-off, so a phone that was
   * only briefly backgrounded comes back to a race it can still finish.
   */
  private _endRoundIfNobodyRacing(): void {
    if (!this.roundLive) return;
    const present = (id: string) => this.isPlayerBlockingWait(this.room.state.players.get(id));
    const racing = this.gameMode === "individual"
      ? [...this.playerPositions.entries()].some(([id, pos]) => !pos.escaped && present(id))
      : this.teams.some((t) => !t.pos.escaped && t.memberIds.some(present));
    if (!racing) this._endRound();
  }

  /** This round's points per player (escape points or progress points). */
  private _computeRoundPoints(): Map<string, number> {
    const points = new Map<string, number>();
    const startTiles = this._startTiles();
    const award = (id: string, pos: PlayerPos) => {
      points.set(
        id,
        pos.escaped
          ? escapePoints(pos.escapeOrder, pos.escapeTimeMs, this.roundSecs)
          : stuckPoints(this._tilesFromExit(pos), startTiles),
      );
    };
    if (this.gameMode === "individual") {
      for (const [id, pos] of this.playerPositions) award(id, pos);
    } else {
      for (const team of this.teams) for (const id of team.memberIds) award(id, team.pos);
    }
    return points;
  }

  /**
   * Hold the round open for a short recap (P12/V6): input is closed, the TV
   * draws every runner's trail and names the fastest escape, and each phone
   * shows how it went ("you were N tiles from the exit") before round_end
   * unmounts the game.
   */
  private async _runRecap(roundToken: number): Promise<void> {
    if (roundToken !== this.activeRoundToken || this.isCancelled()) return;
    this.roundLive = false;
    this.roundPoints = this._computeRoundPoints();
    this.recap = this._buildRecap();

    this.sendToViewScreens("maze_round_over", this.recap.display);
    const viewScreens = this.viewScreenSessionIds();
    for (const client of this.room.clients as Iterable<Client>) {
      if (viewScreens.has(client.sessionId)) continue;
      client.send("maze_round_over", this.recap.phones.get(client.sessionId) ?? this._spectatorRecap());
    }

    await this.delay(RECAP_MS);
    if (roundToken === this.activeRoundToken) this.recap = null;
  }

  private _buildRecap(): { display: DisplayRecap; phones: Map<string, PhoneRecap> } {
    const practice = this.isPracticeRoundNow();
    const startTiles = this._startTiles();
    const runners: RecapRunner[] = [];
    const runnerFor = (id: string, name: string, color: number, team: boolean, pos: PlayerPos): RecapRunner => ({
      id,
      name,
      color,
      team,
      escaped: pos.escaped,
      order: pos.escapeOrder,
      timeMs: pos.escapeTimeMs,
      tilesFromExit: pos.escaped ? 0 : this._tilesFromExit(pos),
      trail: [...pos.trail],
    });

    const phones = new Map<string, PhoneRecap>();
    const phoneFor = (id: string, pos: PlayerPos): PhoneRecap => ({
      mode: this.gameMode,
      variant: this.variant,
      practice,
      reason: "time",
      spectator: false,
      escaped: pos.escaped,
      order: pos.escapeOrder,
      timeMs: pos.escapeTimeMs,
      tilesFromExit: pos.escaped ? 0 : this._tilesFromExit(pos),
      startTiles,
      points: practice ? 0 : this.roundPoints.get(id) ?? 0,
      fastest: null,
    });

    if (this.gameMode === "individual") {
      for (const [id, pos] of this.playerPositions) {
        const name = this._playerName(id);
        runners.push(runnerFor(id, name, this._colorSlot(id), false, pos));
        phones.set(id, phoneFor(id, pos));
      }
    } else {
      for (const team of this.teams) {
        runners.push(runnerFor(`team-${team.teamId}`, `Team ${team.teamId + 1}`, team.teamId, true, team.pos));
        for (const id of team.memberIds) phones.set(id, phoneFor(id, team.pos));
      }
    }

    const escapedRunners = runners.filter((r) => r.escaped).sort((a, b) => a.order - b.order);
    const stuck = runners.filter((r) => !r.escaped).sort((a, b) => a.tilesFromExit - b.tilesFromExit);
    const reason: EndReason = runners.length > 0 && stuck.length === 0 ? "escaped" : "time";
    const first = escapedRunners[0];
    const fastest = first
      ? { name: first.name, color: first.color, team: first.team, timeMs: first.timeMs }
      : null;
    const nearest = stuck[0];
    const closest = !first && nearest && nearest.tilesFromExit < startTiles
      ? { name: nearest.name, color: nearest.color, team: nearest.team, tilesFromExit: nearest.tilesFromExit }
      : null;

    for (const recap of phones.values()) {
      recap.reason = reason;
      recap.fastest = fastest ? { name: fastest.name, timeMs: fastest.timeMs } : null;
    }

    return {
      display: { mode: this.gameMode, variant: this.variant, practice, reason, startTiles, runners, fastest, closest },
      phones,
    };
  }

  private _spectatorRecap(): PhoneRecap {
    const fastest = this.recap?.display.fastest ?? null;
    return {
      mode: this.gameMode,
      variant: this.variant,
      practice: this.isPracticeRoundNow(),
      reason: this.recap?.display.reason ?? "time",
      spectator: true,
      escaped: false,
      order: 0,
      timeMs: 0,
      tilesFromExit: 0,
      startTiles: this._startTiles(),
      points: 0,
      fastest: fastest ? { name: fastest.name, timeMs: fastest.timeMs } : null,
    };
  }

  // ── Broadcasting ──────────────────────────────────────────────────────────

  private _markPositionSyncDirty(): void {
    this.positionSyncDirty = true;
  }

  private _broadcastPositionSync(force = false): void {
    const now = Date.now();
    if (!force && !this.positionSyncDirty && now - this.lastPositionBroadcastAt < POSITION_HEARTBEAT_MS) {
      return;
    }

    if (this.gameMode === "individual") {
      this.broadcast("maze_positions", this._positionsPayload());
    } else {
      this.broadcast("maze_team_positions", this._teamPositionsPayload());
    }
    this._flushFog();

    this.positionSyncDirty = false;
    this.lastPositionBroadcastAt = now;
  }

  private _positionsPayload() {
    return {
      positions: [...this.playerPositions.entries()].map(([id, pos]) => ({
        id,
        name: this._playerName(id),
        x: pos.x,
        y: pos.y,
        escaped: pos.escaped,
        color: this._colorSlot(id),
      })),
    };
  }

  private _teamPositionsPayload() {
    return {
      teams: this.teams.map((t) => ({
        teamId: t.teamId,
        x: t.pos.x,
        y: t.pos.y,
        escaped: t.pos.escaped,
      })),
    };
  }

  private _timeRemainingMs(): number {
    return Math.max(0, this.roundSecs * 1000 - (Date.now() - this.roundStartMs));
  }

  private _timerTick(): void {
    // Perf: both screens show Math.ceil(timeRemaining / 1000) and the finish
    // count (the TV's bar eases over a second to match), and react to
    // timeRemaining <= 0, itself a change of seconds — so the timer goes out
    // when one of those changes, not 4 times a second.
    const remaining = this._timeRemainingMs();
    const secs = Math.ceil(remaining / 1000);
    const last = this.lastTimerShown;
    if (!last || last.secs !== secs || last.finishCount !== this.finishCount) {
      this.lastTimerShown = { secs, finishCount: this.finishCount };
      this.broadcast("maze_timer", { timeRemaining: remaining, finishCount: this.finishCount });
    }
    // A runner who left mid-race shouldn't hold everyone else for the clock.
    this._endRoundIfNobodyRacing();
  }

  // ── Round end ─────────────────────────────────────────────────────────────

  private _endRound(roundToken: number = this.activeRoundToken): void {
    if (roundToken !== this.activeRoundToken) return;

    const roundWasActive = !!(
      this.syncInterval || this.timerInterval || this.roundTimeout || this.roundResolve
    );
    if (roundWasActive) {
      this._broadcastPositionSync(true);
    }

    this.roundLive = false;
    this._clearIntervals();
    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
      this.roundTimeout = null;
    }

    const resolve = this.roundResolve;
    this.roundResolve = null;
    resolve?.();
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /** The lobby time limit, clamped to the room's 10–300 s range. */
  private _timeLimitSecs(): number {
    const n = Number(this.room.state.gameConfig.timeLimitSecs);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIME_LIMIT_SECS;
    return Math.min(MAX_TIME_LIMIT_SECS, Math.max(MIN_TIME_LIMIT_SECS, Math.round(n)));
  }

  /** A runner's name, including an escaper who has since been dropped. */
  private _playerName(sessionId: string): string {
    return this.room.state.players.get(sessionId)?.name ?? this.departedNames.get(sessionId) ?? "Unknown";
  }

  /** A player's runner colour: kept for the game, lowest free slot for newcomers. */
  private _colorSlot(sessionId: string): number {
    const existing = this.colorSlots.get(sessionId);
    if (existing !== undefined) return existing;
    const used = new Set(this.colorSlots.values());
    let slot = 0;
    while (slot < COLOR_SLOTS && used.has(slot)) slot++;
    if (slot >= COLOR_SLOTS) slot = this.colorSlots.size % COLOR_SLOTS;
    this.colorSlots.set(sessionId, slot);
    return slot;
  }

  private _clearIntervals(): void {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }

  private _beginRound(round: number): number {
    this._clearRoundLifecycle();
    this.activeRoundToken += 1;
    this.finishCount = 0;
    this.roundStartMs = Date.now();
    this.roundResolve = null;
    this.roundLive = false;
    this.recap = null;
    this.roundPoints = new Map();
    this.positionSyncDirty = false;
    this.lastPositionBroadcastAt = 0;
    this.playerPositions.clear();
    this.teams = [];
    // Escapers dropped last round: their result has been scored; free the colour.
    for (const id of this.departedNames.keys()) this.colorSlots.delete(id);
    this.departedNames.clear();
    this.variant = "classic";
    this.revealed = null;
    this.revealDelta = [];
    // GX-05: the practice round runs as round 1 too — give it its own maze so
    // it doesn't reveal round 1's layout.
    this.roundSeed = (this.mazeSeed + round * 7919 + (this.isPracticeRoundNow() ? 104_729 : 0)) >>> 0;
    return this.activeRoundToken;
  }

  private _scheduleRoundTimeout(roundToken: number): void {
    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
    }

    this.roundTimeout = setTimeout(() => {
      this._endRound(roundToken);
    }, this.roundSecs * 1000);
  }

  private _clearRoundLifecycle(roundToken?: number): void {
    if (roundToken !== undefined && roundToken !== this.activeRoundToken) return;
    this._clearIntervals();
    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
      this.roundTimeout = null;
    }
  }
}

/** Flat indices of the set entries of a 0/1 tile mask. */
function setIndices(mask: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) out.push(i);
  return out;
}
