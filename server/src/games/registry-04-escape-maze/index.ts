/**
 * server/src/games/registry-04-escape-maze/index.ts
 *
 * "Escape A Maze" — Two game modes:
 *
 * Mode 1 — Individual Navigation
 * ──────────────────────────────
 * - Each player controls their own avatar on a shared maze.
 * - Maze is shown on the TV; phones have a D-pad / swipe UI.
 * - Players race to reach the exit within the time limit.
 * - Scoring based on order of finishing + time taken.
 *
 * Mode 2 — Team Shake (4 players per team)
 * ─────────────────────────────────────────
 * - Hosts can explicitly choose individual or team mode.
 * - Team mode only runs when motion-ready players can form full teams of 4.
 * - Otherwise the game falls back to individual mode.
 * - Each team of 4 shares a single avatar on the maze.
 * - Each team member is assigned a direction: UP, DOWN, LEFT, RIGHT.
 * - Shaking the phone sends a movement impulse in the assigned direction.
 * - Teams race to get their shared avatar to the exit.
 * - G04-2: if a later round can't form full teams (someone dropped), the
 *   leftovers join existing teams doubling up a direction; with fewer than 4
 *   motion-ready players left the rest of the game runs in individual mode.
 *   The resolved mode is always mirrored to `state.resolvedGameMode`, which
 *   the TV reads (G04-1 — a one-shot broadcast fired before it mounted).
 *
 * Maze Generation
 * ───────────────
 * - Recursive backtracker (DFS) algorithm, seeded for determinism.
 * - After the perfect maze is generated, a fraction of interior walls
 *   are removed to create loops and multiple routes from start to exit.
 *   This makes the maze feel more complex and gives players strategic
 *   choices about which way to go (WALL_REMOVAL_RATIO controls density).
 * - Maze is stored as a flat array of tiles (0 = wall, 1 = path, 2 = exit).
 * - Serialized to RoomState.mapTiles as JSON string.
 * - Start is always top-left area; exit is always bottom-right area.
 *
 * Lifecycle
 * ─────────
 * Uses standard BaseGame round loop. Each round generates a new maze.
 * Mode selection happens in onLoad() based on player count.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import { pickTopNSorted } from "../../utils/ranking";
import { Heat } from "../../schema/BracketState";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";

// ── Tile constants ────────────────────────────────────────────────────────────

const TILE_WALL = 0;
const TILE_PATH = 1;
const TILE_EXIT = 2;
const TILE_START = 3;

// ── Maze dimensions ───────────────────────────────────────────────────────────

/** Maze grid width (in cells — actual tile map is 2*W+1 wide). */
const MAZE_CELLS_W = 14;
/** Maze grid height (in cells — actual tile map is 2*H+1 tall). */
const MAZE_CELLS_H = 10;

/**
 * Fraction of interior walls to remove after DFS generation (0–1).
 * This creates loops / multiple routes through the maze, making it
 * feel less linear. ~0.15 gives noticeable alternative paths without
 * making the maze trivially open.
 */
const WALL_REMOVAL_RATIO = 0.15;

/** Actual tile dimensions. */
const MAP_W = MAZE_CELLS_W * 2 + 1;
const MAP_H = MAZE_CELLS_H * 2 + 1;

// ── Timing ────────────────────────────────────────────────────────────────────

/** Round duration in seconds. */
const ROUND_DURATION_SECS = 60;

/** Minimum time between accepted moves from one player/team (ms). */
const MOVE_DEBOUNCE_MS = 100;

/** How often to evaluate position sync broadcasts (ms). */
const SYNC_TICK_MS = 200;

/** Periodic full-sync heartbeat for idle position updates (ms). */
const POSITION_HEARTBEAT_MS = 1000;

/** How often to check for shake input in team mode (ms). */
const SHAKE_TICK_MS = 150;

/** Minimum interval between accepted shakes (ms). */
const SHAKE_DEBOUNCE_MS = 300;

// ── Scoring ───────────────────────────────────────────────────────────────────

/** Points for finishing (decreasing by finish order). */
const FINISH_POINTS = [1000, 700, 500, 350, 250, 200, 150, 120, 100, 80, 60, 50, 40, 30, 20, 10];

/** Bonus per second remaining on the clock when you escape. */
const TIME_BONUS_PER_SEC = 5;

/** Participation points (didn't escape but played). */
const PARTICIPATION_POINTS = 25;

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
}

interface TeamState {
  teamId: number;
  memberIds: string[]; // 4 session IDs
  roles: Map<string, Direction>; // sessionId → assigned direction
  pos: PlayerPos;
  lastShakeAt: Map<string, number>; // per-member debounce
}

/** G04-3: own-property check so `"__proto__"`/`"constructor"` aren't directions. */
function isDirection(value: unknown): value is Direction {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(DIR_OFFSETS, value);
}

interface TilePoint {
  x: number;
  y: number;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class EscapeMazeGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = true;
  static override bracketCapable = true;
  /** Advertised 1–16 players; solo play is supported in normal mode, and the
   * 1v1 bracket path self-guards at ≥2 entrants (onLoad). */
  static override minPlayers = 1;
  static override maxPlayers = 16;
  static override defaultRoundCount = 2;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = false;

  /** "individual" or "team" — determined by player count. */
  private gameMode: "individual" | "team" = "individual";

  /** Per-player positions (individual mode). Key = sessionId. */
  private playerPositions: Map<string, PlayerPos> = new Map();

  /** Team state (team mode). */
  private teams: TeamState[] = [];

  /** Current maze tile data. */
  private mazeTiles: number[] = [];

  /** Start position (tile space). */
  private startPos = { x: 1, y: 1 };

  /** Exit position (tile space). */
  private exitPos = { x: MAP_W - 2, y: MAP_H - 2 };

  /** Finish counter for scoring order. */
  private finishCount = 0;

  /** Round start timestamp. */
  private roundStartMs = 0;

  /** Position sync interval. */
  private syncInterval: ReturnType<typeof setInterval> | null = null;

  /** Round timer interval. */
  private timerInterval: ReturnType<typeof setInterval> | null = null;

  /** True when positions changed since the last sync broadcast. */
  private positionSyncDirty = false;

  /** Timestamp of the last position/team-position broadcast. */
  private lastPositionBroadcastAt = 0;

  /** Resolve to end the round early (all escaped). */
  private roundResolve: (() => void) | null = null;

  /** Active timeout that force-ends the current round. */
  private roundTimeout: ReturnType<typeof setTimeout> | null = null;

  /** Monotonic token so stale round timers cannot end a newer round. */
  private activeRoundToken = 0;

  /** Seed for maze generation. */
  private mazeSeed = 0;

  /** Seed for bracket randomization. */
  private bracketSeed = 0;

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

    this.mazeSeed = stringSeed(`${this.room.state.roomCode}:maze`);
    this.bracketSeed = stringSeed(`${this.room.state.roomCode}:bracket`);

    const isBracket = this.room.state.gameConfig.matchMode === "1v1_bracket";
    const desiredMode = this.configuredMode();

    // Bracket mode forces individual mode (no teams)
    if (isBracket) {
      this.gameMode = "individual";
      // M14: expose the resolved mode so instructions match what actually runs.
      this.room.state.resolvedGameMode = this.gameMode;

      const playerIds = this._activePlayers().map((p) => p.id);
      if (playerIds.length >= 2) {
        const bracket = buildFixedBracket(playerIds, this.bracketSeed);
        this.room.state.bracket = bracket;
      }
    } else {
      // 2.8: team mode requires EVERY active player to have motion. When any
      // player lacks it, building teams only from `_motionReadyPlayers()` left
      // the rest staring at an empty team + disabled SHAKE for the whole
      // round. Fall back to individual (dpad) mode so everyone can play.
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
  }

  /**
   * Override runRounds for bracket mode: drive the fixed-tree wave runner.
   * Each wave plays a maze round; escape order / distance determines heat
   * ranking via `resolveHeatFixed` (deterministic tiebreak — S11).
   */
  protected override async runRounds(): Promise<void> {
    if (this.room.state.gameConfig.matchMode !== "1v1_bracket") {
      return super.runRounds();
    }

    const bracket = this.room.state.bracket;
    if (!bracket || bracket.totalWaves <= 0) return;

    if (this.hasPracticeRound()) {
      await this._runBracketPracticeRound();
      if (this.isCancelled()) return;
    }

    await this.runBracketWaves({
      runWave: async (waveIndex, heats) => {
        const waveRoundNum = waveIndex + 1;
        await this.runRound(waveRoundNum);
        this.scoreRound(waveRoundNum);

        const finishersByHeat = new Map<string, Finisher[]>();
        for (const h of heats) {
          const heatPlayerIds = [...h.playerIds].filter((id): id is string => !!id);
          // Composite score folds the multi-key ordering (escaped→escapeOrder
          // →distance-to-exit) into one numeric key so `resolveHeatFixed`
          // reproduces `_pickHeatAdvancers`. Higher score is better.
          const finishers: Finisher[] = heatPlayerIds.map((pid) => {
            const pos = this.playerPositions.get(pid);
            const escaped = pos?.escaped ?? false;
            const escapeOrder = pos?.escapeOrder ?? Infinity;
            const dx = (pos?.x ?? 0) - this.exitPos.x;
            const dy = (pos?.y ?? 0) - this.exitPos.y;
            const distToExit = Math.sqrt(dx * dx + dy * dy);
            const score = escaped
              ? 1e15 - escapeOrder       // earlier escape ranks higher
              : 1e8 - distToExit;        // closer to exit ranks higher
            return { playerId: pid, score };
          });
          finishersByHeat.set(h.id, finishers);
        }
        return finishersByHeat;
      },
    });

    if (this.isCancelled()) return;
    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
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

    // Generate a new maze for this round
    this._generateMaze(this.roundSeed);

    // Set map data on room state (for TV rendering)
    this.room.state.mapTiles = JSON.stringify(this.mazeTiles);
    this.room.state.mapWidth = MAP_W;
    this.room.state.mapHeight = MAP_H;
    this.room.state.roundDurationSecs = ROUND_DURATION_SECS;

    if (this.gameMode === "individual") {
      await this._runIndividualRound(round, roundToken);
    } else {
      await this._runTeamRound(round, roundToken);
    }

    // Clean up intervals
    this._clearRoundLifecycle(roundToken);
  }

  protected override scoreRound(_round: number): void {
    if (this.gameMode === "individual") {
      this._scoreIndividual();
    } else {
      this._scoreTeam();
    }
  }

  private async _runBracketPracticeRound(): Promise<void> {
    this.room.state.currentRound = 0;
    this.room.state.isPracticeRound = true;

    this.setPhase("countdown");
    await this.delay(3000);
    if (this.isCancelled()) return;

    this.setPhase("in_round");
    this.room.state.phaseStartedAt = Date.now();
    await this.delay(500);
    if (this.isCancelled()) return;

    await this.runRound(1);
    if (this.isCancelled()) return;

    this.setPhase("round_end");
    await this.delay(4000);

    this.room.state.isPracticeRound = false;
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const input = data as Record<string, unknown>;

    // Phase gate: only accept movement while the round is live. A phone that
    // missed the countdown→in_round transition (or a stale handler firing at
    // round_end) would otherwise keep moving the avatar after the round was
    // scored — producing spurious "ESCAPED!" broadcasts and late score reads.
    if (this.room.state.phase !== "in_round") return;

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
    this.positionSyncDirty = false;
    this.lastPositionBroadcastAt = 0;
    this.playerPositions.clear();
    this.teams = [];
    this.roundResolve = null;
  }

  /**
   * S52 (theme #1): re-send the full round state so a phone/TV that refreshed
   * mid-round resumes the live maze instead of sitting on "Generating maze..."
   * (the pre-sync phone had no recovery until the next maze_generated, which
   * only fires on a fresh round).
   *
   * GX-02: displays get the same shared snapshot (maze, timer, positions)
   * plus the team roster and the escape log; phones get their role and, if
   * they already escaped, their escape result. Every message is an idempotent
   * snapshot (`maze_generated` clears the TV's escape log before the replay).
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
    const elapsed = Date.now() - this.roundStartMs;
    client.send("maze_timer", {
      timeRemaining: Math.max(0, ROUND_DURATION_SECS * 1000 - elapsed),
      finishCount: this.finishCount,
    });

    if (this.gameMode === "individual") {
      client.send("maze_positions", this._positionsPayload());
    } else {
      client.send("maze_team_positions", this._teamPositionsPayload());
    }

    if (isDisplay) {
      // Escape log, oldest first (the TV appends each event).
      if (this.gameMode === "individual") {
        const escaped = [...this.playerPositions.entries()]
          .filter(([, pos]) => pos.escaped)
          .sort(([, a], [, b]) => a.escapeOrder - b.escapeOrder);
        for (const [id, pos] of escaped) {
          client.send("maze_player_escaped", {
            playerId: id,
            playerName: this.room.state.players.get(id)?.name ?? "Unknown",
            order: pos.escapeOrder,
            timeMs: pos.escapeTimeMs,
          });
        }
      } else {
        const escaped = this.teams
          .filter((t) => t.pos.escaped)
          .sort((a, b) => a.pos.escapeOrder - b.pos.escapeOrder);
        for (const team of escaped) {
          client.send("maze_team_escaped", {
            teamId: team.teamId,
            memberNames: team.memberIds.map((id) => this.room.state.players.get(id)?.name ?? "Unknown"),
            order: team.pos.escapeOrder,
            timeMs: team.pos.escapeTimeMs,
          });
        }
      }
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
      width: MAP_W,
      height: MAP_H,
      startX: this.startPos.x,
      startY: this.startPos.y,
      exitX: this.exitPos.x,
      exitY: this.exitPos.y,
      tiles: [...this.mazeTiles],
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
        name: this.room.state.players.get(id)?.name ?? "Unknown",
        direction: team.roles.get(id) ?? "",
      })),
    };
  }

  private _teamsPayload() {
    return {
      teams: this.teams.map((t) => ({
        teamId: t.teamId,
        members: t.memberIds.map((id) => ({
          id,
          name: this.room.state.players.get(id)?.name ?? "Unknown",
          direction: t.roles.get(id) ?? "",
        })),
      })),
    };
  }

  /**
   * Clean up a permanently-dropped player's avatar/team/roles so the round
   * keeps running with the remaining players (their stale position would
   * otherwise keep the avatar frozen at its last spot for the whole round).
   */
  override onPlayerDropped(sessionId: string): void {
    this.playerPositions.delete(sessionId);
    for (const team of this.teams) {
      const idx = team.memberIds.indexOf(sessionId);
      if (idx !== -1) team.memberIds.splice(idx, 1);
      team.roles.delete(sessionId);
      team.lastShakeAt.delete(sessionId);
    }
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // Migrate per-player position and team membership/roles so a page refresh
    // mid-round lets the player keep moving instead of
    // playerPositions.get(sessionId) returning undefined for the rest of the
    // round (S52). The replicated bracket tree is migrated by GammaRoom
    // (SRV-18) before this hook runs.
    if (this.playerPositions.has(oldId)) {
      const pos = this.playerPositions.get(oldId)!;
      this.playerPositions.delete(oldId);
      this.playerPositions.set(newId, pos);
    }
    for (const team of this.teams) {
      for (let i = 0; i < team.memberIds.length; i++) {
        if (team.memberIds[i] === oldId) team.memberIds[i] = newId;
      }
      if (team.roles.has(oldId)) {
        const role = team.roles.get(oldId)!;
        team.roles.delete(oldId);
        team.roles.set(newId, role);
      }
      if (team.lastShakeAt.has(oldId)) {
        const t = team.lastShakeAt.get(oldId)!;
        team.lastShakeAt.delete(oldId);
        team.lastShakeAt.set(newId, t);
      }
    }
  }

  // ── Maze generation ───────────────────────────────────────────────────────

  /**
   * Generate a maze using recursive backtracker (DFS) algorithm.
   * The maze grid is MAZE_CELLS_W x MAZE_CELLS_H cells.
   * Each cell maps to a 2x2 block in tile space plus walls between them,
   * giving a (2*W+1) x (2*H+1) tile map.
   */
  private _generateMaze(seed: number): void {
    const rng = seededRng(seed);
    const w = MAZE_CELLS_W;
    const h = MAZE_CELLS_H;
    const totalTiles = MAP_W * MAP_H;

    // Initialize all tiles as walls
    this.mazeTiles = new Array(totalTiles).fill(TILE_WALL);

    // visited[row][col] for the cell grid
    const visited: boolean[][] = Array.from({ length: h }, () =>
      new Array(w).fill(false),
    );

    // Stack-based DFS (non-recursive to avoid stack overflow)
    const stack: [number, number][] = [];
    const startCellX = 0;
    const startCellY = 0;

    visited[startCellY][startCellX] = true;
    this._carveCell(startCellX, startCellY);
    stack.push([startCellX, startCellY]);

    while (stack.length > 0) {
      const [cx, cy] = stack[stack.length - 1];

      // Get unvisited neighbors
      const neighbors: [number, number, number, number][] = []; // nx, ny, wallTileX, wallTileY
      // Up
      if (cy > 0 && !visited[cy - 1][cx]) {
        neighbors.push([cx, cy - 1, cx * 2 + 1, (cy - 1) * 2 + 2]);
      }
      // Down
      if (cy < h - 1 && !visited[cy + 1][cx]) {
        neighbors.push([cx, cy + 1, cx * 2 + 1, cy * 2 + 2]);
      }
      // Left
      if (cx > 0 && !visited[cy][cx - 1]) {
        neighbors.push([cx - 1, cy, (cx - 1) * 2 + 2, cy * 2 + 1]);
      }
      // Right
      if (cx < w - 1 && !visited[cy][cx + 1]) {
        neighbors.push([cx + 1, cy, cx * 2 + 2, cy * 2 + 1]);
      }

      if (neighbors.length > 0) {
        // Pick a random neighbor
        const idx = Math.floor(rng() * neighbors.length);
        const [nx, ny, wallX, wallY] = neighbors[idx];

        // Remove wall between current and neighbor
        this.mazeTiles[wallY * MAP_W + wallX] = TILE_PATH;

        // Mark neighbor as visited and carve it
        visited[ny][nx] = true;
        this._carveCell(nx, ny);
        stack.push([nx, ny]);
      } else {
        // Backtrack
        stack.pop();
      }
    }

    // Set start position (top-left cell center)
    this.startPos = { x: 1, y: 1 };

    // Set exit position (bottom-right cell center)
    this.exitPos = { x: (w - 1) * 2 + 1, y: (h - 1) * 2 + 1 };

    // ── Create loops by removing interior walls ──────────────────
    // A perfect DFS maze has exactly one path between any two cells.
    // Removing some interior walls creates loops / alternative routes,
    // making the maze feel more complex and giving players choices.
    const baselinePath = this._findMazePath(this.startPos, this.exitPos);
    this._removeExtraWalls(rng, w, h);
    this._ensureAlternateRoute(baselinePath, rng);

    this.mazeTiles[this.startPos.y * MAP_W + this.startPos.x] = TILE_START;
    this.mazeTiles[this.exitPos.y * MAP_W + this.exitPos.x] = TILE_EXIT;

    // Broadcast maze info
    this.broadcast("maze_generated", this._mazePayload());
  }

  /** Carve a cell in the tile map (set its center tile to PATH). */
  private _carveCell(cellX: number, cellY: number): void {
    const tileX = cellX * 2 + 1;
    const tileY = cellY * 2 + 1;
    this.mazeTiles[tileY * MAP_W + tileX] = TILE_PATH;
  }

  /**
   * Remove a fraction of interior walls to create loops.
   *
   * We identify all interior wall tiles that sit between two path cells
   * (horizontally or vertically). These are candidate walls whose removal
   * creates an alternative route. We shuffle them and remove
   * WALL_REMOVAL_RATIO of them, converting them to TILE_PATH.
   */
  private _removeExtraWalls(rng: () => number, w: number, h: number): void {
    // Collect candidate walls: interior wall tiles between two carved cells.
    // In the tile map, cell centers are at odd coordinates (2*cx+1, 2*cy+1).
    // Walls between horizontally adjacent cells are at (2*cx+2, 2*cy+1).
    // Walls between vertically adjacent cells are at (2*cx+1, 2*cy+2).
    const candidates: number[] = []; // flat indices into mazeTiles

    // Horizontal walls: between cell (cx, cy) and (cx+1, cy)
    for (let cy = 0; cy < h; cy++) {
      for (let cx = 0; cx < w - 1; cx++) {
        const wallTileX = cx * 2 + 2;
        const wallTileY = cy * 2 + 1;
        const idx = wallTileY * MAP_W + wallTileX;
        if (this.mazeTiles[idx] === TILE_WALL) {
          candidates.push(idx);
        }
      }
    }

    // Vertical walls: between cell (cx, cy) and (cx, cy+1)
    for (let cy = 0; cy < h - 1; cy++) {
      for (let cx = 0; cx < w; cx++) {
        const wallTileX = cx * 2 + 1;
        const wallTileY = cy * 2 + 2;
        const idx = wallTileY * MAP_W + wallTileX;
        if (this.mazeTiles[idx] === TILE_WALL) {
          candidates.push(idx);
        }
      }
    }

    // Fisher-Yates shuffle using the seeded RNG
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }

    // Remove a fraction of the candidate walls
    const removeCount = Math.floor(candidates.length * WALL_REMOVAL_RATIO);
    for (let i = 0; i < removeCount; i++) {
      this.mazeTiles[candidates[i]] = TILE_PATH;
    }
  }

  private _ensureAlternateRoute(path: TilePoint[], rng: () => number): void {
    if (path.length < 12) return;

    let bestPair: { from: TilePoint; to: TilePoint } | null = null;
    let bestScore = -Infinity;

    for (let i = 2; i < path.length - 6; i++) {
      for (let j = i + 6; j < path.length - 2; j++) {
        const from = path[i];
        const to = path[j];
        const manhattan = Math.abs(from.x - to.x) + Math.abs(from.y - to.y);
        if (manhattan < 2 || manhattan > 8) continue;

        const score = (j - i) - manhattan;
        if (score > bestScore) {
          bestScore = score;
          bestPair = { from, to };
        }
      }
    }

    if (bestPair) {
      this._carveShortcut(bestPair.from, bestPair.to, rng);
      return;
    }

    const startIndex = Math.max(1, Math.floor(path.length * 0.2));
    const endIndex = Math.min(path.length - 2, Math.floor(path.length * 0.75));
    this._carveShortcut(path[startIndex], path[endIndex], rng);
  }

  private _carveShortcut(from: TilePoint, to: TilePoint, rng: () => number): void {
    const horizontalFirst = rng() >= 0.5;
    if (horizontalFirst) {
      this._carveLine(from.x, from.y, to.x, from.y);
      this._carveLine(to.x, from.y, to.x, to.y);
    } else {
      this._carveLine(from.x, from.y, from.x, to.y);
      this._carveLine(from.x, to.y, to.x, to.y);
    }
  }

  private _carveLine(fromX: number, fromY: number, toX: number, toY: number): void {
    const stepX = Math.sign(toX - fromX);
    const stepY = Math.sign(toY - fromY);
    let x = fromX;
    let y = fromY;

    this._setWalkableTile(x, y);
    while (x !== toX || y !== toY) {
      if (x !== toX) x += stepX;
      else if (y !== toY) y += stepY;
      this._setWalkableTile(x, y);
    }
  }

  private _setWalkableTile(x: number, y: number): void {
    if (x <= 0 || y <= 0 || x >= MAP_W - 1 || y >= MAP_H - 1) return;
    this.mazeTiles[y * MAP_W + x] = TILE_PATH;
  }

  private _findMazePath(start: TilePoint, goal: TilePoint): TilePoint[] {
    const queue: TilePoint[] = [start];
    const visited = new Set<string>([`${start.x},${start.y}`]);
    const parent = new Map<string, string>();

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.x === goal.x && current.y === goal.y) {
        const path: TilePoint[] = [];
        let key = `${goal.x},${goal.y}`;
        while (key) {
          const [x, y] = key.split(",").map(Number);
          path.push({ x, y });
          key = parent.get(key) ?? "";
        }
        return path.reverse();
      }

      for (const { dx, dy } of Object.values(DIR_OFFSETS)) {
        const nx = current.x + dx;
        const ny = current.y + dy;
        if (nx < 0 || ny < 0 || nx >= MAP_W || ny >= MAP_H) continue;
        if (this.mazeTiles[ny * MAP_W + nx] === TILE_WALL) continue;

        const key = `${nx},${ny}`;
        if (visited.has(key)) continue;
        visited.add(key);
        parent.set(key, `${current.x},${current.y}`);
        queue.push({ x: nx, y: ny });
      }
    }

    return [];
  }

  // ── Individual mode ───────────────────────────────────────────────────────

  private async _runIndividualRound(_round: number, roundToken: number): Promise<void> {
    const players = this._activePlayers();

    // Initialize player positions at start
    this.playerPositions.clear();
    for (const p of players) {
      this.playerPositions.set(p.id, {
        x: this.startPos.x,
        y: this.startPos.y,
        escaped: false,
        escapeOrder: 0,
        escapeTimeMs: 0,
        lastMoveAt: 0,
      });
    }

    // Send each player their role info
    for (const p of players) {
      this.send(p.id, "maze_role", {
        mode: "individual",
        controlType: "dpad", // phone shows a D-pad
      });
    }

    // Broadcast initial positions
    this._broadcastPositionSync(true);

    // Start sync and timer intervals
    this.syncInterval = setInterval(() => this._broadcastPositionSync(), SYNC_TICK_MS);
    this.timerInterval = setInterval(() => this._timerTick(), 250);

    // Wait for round to end (all escaped or time runs out)
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
      this._scheduleRoundTimeout(roundToken);
    });
  }

  private _handleIndividualMove(sessionId: string, direction: Direction): void {
    if (!isDirection(direction)) return;

    const pos = this.playerPositions.get(sessionId);
    if (!pos || pos.escaped) return;

    const now = Date.now();
    if (now - pos.lastMoveAt < MOVE_DEBOUNCE_MS) return;

    const { dx, dy } = DIR_OFFSETS[direction];
    const newX = pos.x + dx;
    const newY = pos.y + dy;

    // Bounds check
    if (newX < 0 || newX >= MAP_W || newY < 0 || newY >= MAP_H) return;

    // Wall check
    const tile = this.mazeTiles[newY * MAP_W + newX];
    if (tile === TILE_WALL) {
      this.send(sessionId, "maze_wall_bump", { direction });
      return;
    }

    // Apply movement
    pos.x = newX;
    pos.y = newY;
    pos.lastMoveAt = now;

    this._markPositionSyncDirty();

    // Check for exit
    if (tile === TILE_EXIT) {
      this._playerEscaped(sessionId);
    }
  }

  private _playerEscaped(sessionId: string): void {
    const pos = this.playerPositions.get(sessionId);
    if (!pos || pos.escaped) return;

    this.finishCount++;
    pos.escaped = true;
    pos.escapeOrder = this.finishCount;
    pos.escapeTimeMs = Date.now() - this.roundStartMs;
    this._markPositionSyncDirty();

    const player = this.room.state.players.get(sessionId);
    this.broadcast("maze_player_escaped", {
      playerId: sessionId,
      playerName: player?.name ?? "Unknown",
      order: this.finishCount,
      timeMs: pos.escapeTimeMs,
    });

    this.send(sessionId, "maze_you_escaped", {
      order: this.finishCount,
      timeMs: pos.escapeTimeMs,
    });

    // Check if all players have escaped
    const allEscaped = [...this.playerPositions.values()].every((p) => p.escaped);
    if (allEscaped) {
      this._endRound();
    }
  }

  private _scoreIndividual(): void {
    for (const [sessionId, pos] of this.playerPositions.entries()) {
      const player = this.room.state.players.get(sessionId);
      if (!player) continue;

      if (pos.escaped) {
        // Points by finish order
        const orderPoints = FINISH_POINTS[pos.escapeOrder - 1] ?? 10;
        // Time bonus
        const secsRemaining = Math.max(0, ROUND_DURATION_SECS - pos.escapeTimeMs / 1000);
        const timeBonus = Math.floor(secsRemaining * TIME_BONUS_PER_SEC);
        player.score += orderPoints + timeBonus;
      } else {
        // Participation points
        player.score += PARTICIPATION_POINTS;
      }
    }
  }

  // ── Team mode ─────────────────────────────────────────────────────────────

  private async _runTeamRound(_round: number, roundToken: number): Promise<void> {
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
      members.forEach((m, i) => {
        roles.set(m.id, directions[i % directions.length]);
        lastShakeAt.set(m.id, 0);
      });

      this.teams.push({
        teamId: t,
        memberIds: members.map((m) => m.id),
        roles,
        pos: {
          x: this.startPos.x,
          y: this.startPos.y,
          escaped: false,
          escapeOrder: 0,
          escapeTimeMs: 0,
          lastMoveAt: 0,
        },
        lastShakeAt,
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
    this.timerInterval = setInterval(() => this._timerTick(), 250);

    // Wait for round to end
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
      this._scheduleRoundTimeout(roundToken);
    });
  }

  private _handleTeamShake(sessionId: string): void {
    const player = this.room.state.players.get(sessionId);
    if (!this.hasMotionPermission(player)) return;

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

    // Debounce team movement
    if (now - team.pos.lastMoveAt < MOVE_DEBOUNCE_MS) return;

    const { dx, dy } = DIR_OFFSETS[direction];
    const newX = team.pos.x + dx;
    const newY = team.pos.y + dy;

    // Bounds check
    if (newX < 0 || newX >= MAP_W || newY < 0 || newY >= MAP_H) return;

    // Wall check
    const tile = this.mazeTiles[newY * MAP_W + newX];
    if (tile === TILE_WALL) {
      // Send feedback: wall bump
      this.send(sessionId, "maze_wall_bump", { direction });
      return;
    }

    // Apply movement (the TV picks it up on the next position sync tick)
    team.pos.x = newX;
    team.pos.y = newY;
    team.pos.lastMoveAt = now;
    this._markPositionSyncDirty();

    // Check for exit
    if (tile === TILE_EXIT) {
      this._teamEscaped(team);
    }
  }

  private _teamEscaped(team: TeamState): void {
    if (team.pos.escaped) return;

    this.finishCount++;
    team.pos.escaped = true;
    team.pos.escapeOrder = this.finishCount;
    team.pos.escapeTimeMs = Date.now() - this.roundStartMs;
    this._markPositionSyncDirty();

    const memberNames = team.memberIds.map((id) => {
      const p = this.room.state.players.get(id);
      return p?.name ?? "Unknown";
    });

    this.broadcast("maze_team_escaped", {
      teamId: team.teamId,
      memberNames,
      order: this.finishCount,
      timeMs: team.pos.escapeTimeMs,
    });

    // Notify each team member
    for (const mid of team.memberIds) {
      this.send(mid, "maze_you_escaped", {
        order: this.finishCount,
        timeMs: team.pos.escapeTimeMs,
      });
    }

    // Check if all teams escaped
    const allEscaped = this.teams.every((t) => t.pos.escaped);
    if (allEscaped) {
      this._endRound();
    }
  }

  private _scoreTeam(): void {
    for (const team of this.teams) {
      for (const memberId of team.memberIds) {
        const player = this.room.state.players.get(memberId);
        if (!player) continue;

        if (team.pos.escaped) {
          const orderPoints = FINISH_POINTS[team.pos.escapeOrder - 1] ?? 10;
          const secsRemaining = Math.max(0, ROUND_DURATION_SECS - team.pos.escapeTimeMs / 1000);
          const timeBonus = Math.floor(secsRemaining * TIME_BONUS_PER_SEC);
          player.score += orderPoints + timeBonus;
        } else {
          player.score += PARTICIPATION_POINTS;
        }
      }
    }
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
      this._broadcastPositions();
    } else {
      this._broadcastTeamPositions();
    }

    this.positionSyncDirty = false;
    this.lastPositionBroadcastAt = now;
  }

  private _positionsPayload() {
    return {
      positions: [...this.playerPositions.entries()].map(([id, pos]) => ({
        id,
        name: this.room.state.players.get(id)?.name ?? "Unknown",
        x: pos.x,
        y: pos.y,
        escaped: pos.escaped,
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

  private _broadcastPositions(): void {
    this.broadcast("maze_positions", this._positionsPayload());
  }

  private _broadcastTeamPositions(): void {
    this.broadcast("maze_team_positions", this._teamPositionsPayload());
  }

  private _timerTick(): void {
    const elapsed = Date.now() - this.roundStartMs;
    const remaining = Math.max(0, ROUND_DURATION_SECS * 1000 - elapsed);

    this.broadcast("maze_timer", {
      timeRemaining: remaining,
      finishCount: this.finishCount,
    });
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

  /**
   * Pick exactly `advanceCount` advancers from a heat by maze performance
   * (escaped first by escape order, then non-escaped by distance to exit),
   * breaking ties at the cut deterministically with the bracket seed (S11).
   */
  private _pickHeatAdvancers(
    heatId: string,
    playerIds: string[],
    advanceCount: number,
  ): string[] {
    const results = playerIds.map((pid) => {
      const pos = this.playerPositions.get(pid);
      const dx = (pos?.x ?? 0) - this.exitPos.x;
      const dy = (pos?.y ?? 0) - this.exitPos.y;
      return {
        playerId: pid,
        escaped: pos?.escaped ?? false,
        escapeOrder: pos?.escapeOrder ?? Infinity,
        distToExit: Math.sqrt(dx * dx + dy * dy),
      };
    });

    results.sort((a, b) => {
      // Escaped players first, by escape order
      if (a.escaped !== b.escaped) return a.escaped ? -1 : 1;
      if (a.escaped && b.escaped) return a.escapeOrder - b.escapeOrder;
      // Non-escaped: closer to exit is better
      return a.distToExit - b.distToExit;
    });

    const samePerformance = (
      a: (typeof results)[number],
      b: (typeof results)[number],
    ): boolean =>
      a.escaped === b.escaped && a.escapeOrder === b.escapeOrder && a.distToExit === b.distToExit;

    const seed = this.bracketSeed + stringSeed(heatId);
    const picked = pickTopNSorted(results, samePerformance, advanceCount, seed);
    return picked.map((r) => r.playerId);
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
    this.positionSyncDirty = false;
    this.lastPositionBroadcastAt = 0;
    this.playerPositions.clear();
    this.teams = [];
    // GX-05: the practice round runs as round 1 too — give it its own maze so
    // it doesn't reveal round 1's layout.
    this.roundSeed = this.mazeSeed + round * 7919 + (this.isPracticeRoundNow() ? 104_729 : 0);
    return this.activeRoundToken;
  }

  private _scheduleRoundTimeout(roundToken: number): void {
    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
    }

    this.roundTimeout = setTimeout(() => {
      this._endRound(roundToken);
    }, ROUND_DURATION_SECS * 1000);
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
