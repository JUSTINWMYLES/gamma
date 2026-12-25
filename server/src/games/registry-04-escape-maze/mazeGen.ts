/**
 * server/src/games/registry-04-escape-maze/mazeGen.ts
 *
 * Maze generation for Escape Maze (registry-04).
 *
 * 1. A perfect maze: recursive backtracker (DFS) on a cell grid, seeded. Each
 *    cell is the odd tile (2cx+1, 2cy+1) of a (2W+1)×(2H+1) tile map.
 * 2. A few loops: a share of the remaining walls *between two cells* is
 *    knocked out. Every opening is one wall tile joining two existing
 *    corridors — never a tunnel through solid rock (the old L-shaped
 *    shortcut made "go down and right" work on almost every maze).
 * 3. One fork on the way out: a single wall is opened so a second route of
 *    similar length exists, so players have a real choice to make.
 * 4. A route budget: while the shortest route is longer than the time limit
 *    allows a decent player, the wall whose opening shortens it the *least*
 *    (while still fitting) is opened. The biggest maze stays beatable.
 *
 * Start and exit sit in opposite corners, picked by the seeded RNG, so the
 * first move isn't always the same.
 *
 * Difficulty scales with the round: round 1 is a 10×7-cell maze with ~10 %
 * of its walls knocked out; the last classic round is 14×10 with ~3 %.
 *
 * Fog ("lights out"): the final round of a 2+ round game is played in the
 * dark — each runner only sees a few steps around them. It uses its own
 * mid-size, loopier maze, and a careful explorer (`exploreMoves`, which only
 * knows what it has seen plus where the exit glows) must be able to escape
 * it in half the clock; `generateFogMaze` re-rolls until one does.
 */

import { seededRng } from "../../utils/rng";

// ── Tiles ────────────────────────────────────────────────────────────────────

export const TILE_WALL = 0;
export const TILE_PATH = 1;
export const TILE_EXIT = 2;
export const TILE_START = 3;

export interface TilePoint {
  x: number;
  y: number;
}

export type MazeMode = "individual" | "team";

// ── Difficulty ───────────────────────────────────────────────────────────────

/** Cell-grid size and loop density at difficulty 0 (first round). */
export const EASIEST = { cellsW: 10, cellsH: 7, wallRemovalRatio: 0.1 } as const;
/** Cell-grid size and loop density at difficulty 1 (last round). */
export const HARDEST = { cellsW: 14, cellsH: 10, wallRemovalRatio: 0.03 } as const;

const MIN_CELLS_W = 5;
const MIN_CELLS_H = 4;

/**
 * Moves per second a decent player keeps up while finding the way: tapping
 * (or holding) the phone's edges solo, or calling out and shaking as a team.
 * The server's hard cap is 10 moves/s (100 ms debounce).
 */
export const DECENT_MOVES_PER_SEC: Readonly<Record<MazeMode, number>> = { individual: 4, team: 2 };

/**
 * The shortest route may take at most this share of the clock at the decent
 * pace; the rest is for wrong turns and dead ends.
 */
export const ROUTE_TIME_SHARE = 0.5;

/**
 * The corner-to-corner straight-line distance may use at most this share of
 * the route budget, so a maze that has to fit a short clock shrinks instead
 * of being opened up until it's a field.
 */
const MANHATTAN_BUDGET_SHARE = 0.55;

/** The longest shortest-route (in moves) a decent player can finish in time. */
export function routeBudget(timeLimitSecs: number, mode: MazeMode): number {
  return Math.floor(timeLimitSecs * DECENT_MOVES_PER_SEC[mode] * ROUTE_TIME_SHARE);
}

export type RoundVariant = "classic" | "fog";

/**
 * The final round of a game with 2+ rounds is the fog round; the practice
 * round and one-round games are always classic.
 */
export function roundVariant(round: number, totalRounds: number, practice: boolean): RoundVariant {
  return !practice && totalRounds >= 2 && round >= totalRounds ? "fog" : "classic";
}

/**
 * Classic-round size: 0 for the first round (and the practice round), 1 for
 * the last classic round. The fog round at the end has its own size, so the
 * classic rounds before it spread over the whole range; a one-round game
 * plays the middle size.
 */
export function roundDifficulty(round: number, totalRounds: number, practice: boolean): number {
  if (practice) return 0;
  if (!(totalRounds > 1)) return 0.5;
  const classicRounds = totalRounds - 1;
  if (classicRounds <= 1) return 0;
  return clamp01((round - 1) / (classicRounds - 1));
}

// ── Fog round ────────────────────────────────────────────────────────────────

/** Walking steps a runner sees in the fog (plus the walls around them). */
export const FOG_VISION_STEPS = 4;

/** The fog maze: mid-size with plenty of loops, so there's more than one way through. */
export const FOG_MAZE = { cellsW: 11, cellsH: 8, wallRemovalRatio: 0.15 } as const;

/** The shortest route may take at most this share of the clock (classic: 0.5). */
const FOG_ROUTE_TIME_SHARE = 0.4;

/** A careful explorer must escape within this share of the clock. */
export const FOG_EXPLORE_TIME_SHARE = 0.5;

/** Fresh layouts tried for a fog round before settling for the easiest one. */
const FOG_ATTEMPTS = 6;

/** Moves a careful explorer may need in the fog at a decent pace. */
export function exploreBudget(timeLimitSecs: number, mode: MazeMode): number {
  return Math.floor(timeLimitSecs * DECENT_MOVES_PER_SEC[mode] * FOG_EXPLORE_TIME_SHARE);
}

export function fogMazeParams(timeLimitSecs: number, mode: MazeMode): MazeParams {
  const budget = Math.floor(timeLimitSecs * DECENT_MOVES_PER_SEC[mode] * FOG_ROUTE_TIME_SHARE);
  const { cellsW, cellsH } = fitCells(FOG_MAZE.cellsW, FOG_MAZE.cellsH, budget);
  return { cellsW, cellsH, wallRemovalRatio: FOG_MAZE.wallRemovalRatio, routeBudget: budget };
}

export interface MazeParams {
  cellsW: number;
  cellsH: number;
  wallRemovalRatio: number;
  /** Longest allowed shortest route, in moves. */
  routeBudget: number;
}

/** Straight-line moves between opposite corner cells. */
function cornerDistance(cellsW: number, cellsH: number): number {
  return 2 * (cellsW - 1) + 2 * (cellsH - 1);
}

/**
 * A short clock (or slow team play) shrinks the maze, keeping a TV-friendly
 * ~1.4:1 shape, rather than opening it up.
 */
function fitCells(cellsW: number, cellsH: number, budget: number): { cellsW: number; cellsH: number } {
  while (
    cornerDistance(cellsW, cellsH) > budget * MANHATTAN_BUDGET_SHARE &&
    (cellsW > MIN_CELLS_W || cellsH > MIN_CELLS_H)
  ) {
    if (cellsH <= MIN_CELLS_H || (cellsW > MIN_CELLS_W && cellsW >= cellsH * 1.4)) cellsW--;
    else cellsH--;
  }
  return { cellsW, cellsH };
}

export function mazeParams(difficulty: number, timeLimitSecs: number, mode: MazeMode): MazeParams {
  const d = clamp01(difficulty);
  const budget = routeBudget(timeLimitSecs, mode);
  const { cellsW, cellsH } = fitCells(
    Math.round(lerp(EASIEST.cellsW, HARDEST.cellsW, d)),
    Math.round(lerp(EASIEST.cellsH, HARDEST.cellsH, d)),
    budget,
  );
  return {
    cellsW,
    cellsH,
    wallRemovalRatio: lerp(EASIEST.wallRemovalRatio, HARDEST.wallRemovalRatio, d),
    routeBudget: budget,
  };
}

// ── Generation ───────────────────────────────────────────────────────────────

export interface Maze {
  width: number;
  height: number;
  tiles: number[];
  start: TilePoint;
  exit: TilePoint;
  /** Moves on the shortest start → exit route. */
  routeLength: number;
}

/** A wall tile between two cell-centre tiles (flat indices). */
interface CellWall {
  wall: number;
  a: number;
  b: number;
}

/** Re-carve a perfect maze whose route is under this × the straight line. */
const MIN_ROUTE_TO_STRAIGHT = 1.4;
const PERFECT_MAZE_ATTEMPTS = 8;
/** A loop may shorten the perfect maze's route to no less than this share. */
const LOOP_KEEPS_ROUTE = 0.85;

/** Recursive backtracker (stack-based, no recursion depth limit). */
function carvePerfectMaze(w: number, h: number, rng: () => number): number[] {
  const width = w * 2 + 1;
  const tiles = new Array<number>(width * (h * 2 + 1)).fill(TILE_WALL);
  const cellTile = (cx: number, cy: number) => (cy * 2 + 1) * width + (cx * 2 + 1);
  const visited = new Uint8Array(w * h);
  const stack: Array<[number, number]> = [[0, 0]];
  visited[0] = 1;
  tiles[cellTile(0, 0)] = TILE_PATH;
  while (stack.length > 0) {
    const [cx, cy] = stack[stack.length - 1];
    const next: Array<[number, number]> = [];
    if (cy > 0 && !visited[(cy - 1) * w + cx]) next.push([cx, cy - 1]);
    if (cy < h - 1 && !visited[(cy + 1) * w + cx]) next.push([cx, cy + 1]);
    if (cx > 0 && !visited[cy * w + cx - 1]) next.push([cx - 1, cy]);
    if (cx < w - 1 && !visited[cy * w + cx + 1]) next.push([cx + 1, cy]);
    if (next.length === 0) {
      stack.pop();
      continue;
    }
    const [nx, ny] = next[Math.floor(rng() * next.length)];
    // The wall between two neighbouring cells is the tile midway between them.
    tiles[(cy + ny + 1) * width + (cx + nx + 1)] = TILE_PATH;
    tiles[cellTile(nx, ny)] = TILE_PATH;
    visited[ny * w + nx] = 1;
    stack.push([nx, ny]);
  }
  return tiles;
}

export function generateMaze(params: MazeParams, seed: number): Maze {
  const rng = seededRng(seed);
  const w = Math.max(2, Math.floor(params.cellsW));
  const h = Math.max(2, Math.floor(params.cellsH));
  const width = w * 2 + 1;
  const height = h * 2 + 1;
  let tiles: number[] = [];
  let start: TilePoint = { x: 1, y: 1 };
  let exit: TilePoint = { x: 1, y: 1 };

  // 1–2. A perfect maze with start and exit in opposite corners. A DFS maze
  // now and then runs almost straight from corner to corner; carve another
  // (same RNG stream, so still deterministic) when the route is that short.
  const straight = cornerDistance(w, h);
  const minRoute = Math.min(params.routeBudget, Math.ceil(straight * MIN_ROUTE_TO_STRAIGHT));
  for (let attempt = 0; attempt < PERFECT_MAZE_ATTEMPTS; attempt++) {
    tiles = carvePerfectMaze(w, h, rng);
    const corner = Math.floor(rng() * 4);
    const startCell = { x: corner & 1 ? w - 1 : 0, y: corner & 2 ? h - 1 : 0 };
    start = { x: startCell.x * 2 + 1, y: startCell.y * 2 + 1 };
    exit = { x: (w - 1 - startCell.x) * 2 + 1, y: (h - 1 - startCell.y) * 2 + 1 };
    const route = bfs(tiles, width, height, start.y * width + start.x).dist[exit.y * width + exit.x];
    if (route >= minRoute) break;
  }
  const startIdx = start.y * width + start.x;
  const exitIdx = exit.y * width + exit.x;

  // 3. Loops: knock out a share of the walls left between two cells, but
  // skip any wall that would cut the way out down to a stroll — loops are
  // there to give choices, not to open a straight road to the exit.
  const candidates = cellWalls(tiles, w, h, width);
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }
  const removeCount = Math.floor(candidates.length * clamp01(params.wallRemovalRatio));
  const perfectRoute = bfs(tiles, width, height, startIdx).dist[exitIdx];
  const keepRoute = Math.ceil(perfectRoute * LOOP_KEEPS_ROUTE);
  let removed = 0;
  let fromStart = bfs(tiles, width, height, startIdx).dist;
  let fromExit = bfs(tiles, width, height, exitIdx).dist;
  for (const { wall, a, b } of candidates) {
    if (removed >= removeCount) break;
    const alt = Math.min(fromStart[a] + 2 + fromExit[b], fromStart[b] + 2 + fromExit[a]);
    if (alt < keepRoute) continue;
    tiles[wall] = TILE_PATH;
    removed++;
    fromStart = bfs(tiles, width, height, startIdx).dist;
    fromExit = bfs(tiles, width, height, exitIdx).dist;
  }

  // 4. One fork: a second way out, about as long as the first.
  openFork(tiles, w, h, width, height, startIdx, exitIdx, rng);

  // 5. Keep the shortest route inside the budget.
  for (let guard = 0; guard < 128; guard++) {
    const route = bfs(tiles, width, height, startIdx).dist[exitIdx];
    if (route >= 0 && route <= params.routeBudget) break;
    if (!openShortcut(tiles, w, h, width, height, startIdx, exitIdx, params.routeBudget, rng)) break;
  }

  tiles[startIdx] = TILE_START;
  tiles[exitIdx] = TILE_EXIT;

  return {
    width,
    height,
    tiles,
    start,
    exit,
    routeLength: bfs(tiles, width, height, startIdx).dist[exitIdx],
  };
}

/**
 * A fog-round maze: generated like any other, then checked with the
 * careful-explorer model. Up to FOG_ATTEMPTS layouts (from the same seed,
 * so still deterministic) are tried; the first one an explorer escapes
 * within `budget` moves wins, otherwise the easiest one tried.
 */
export function generateFogMaze(
  params: MazeParams,
  seed: number,
  visionSteps: number,
  budget: number,
): Maze & { exploreMoves: number } {
  let best: (Maze & { exploreMoves: number }) | null = null;
  for (let attempt = 0; attempt < FOG_ATTEMPTS; attempt++) {
    const maze = generateMaze(params, (seed + attempt * 15_485_863) >>> 0);
    const moves = exploreMoves(maze.tiles, maze.width, maze.height, maze.start, maze.exit, visionSteps);
    if (!best || moves < best.exploreMoves) best = { ...maze, exploreMoves: moves };
    if (moves <= budget) break;
  }
  return best!;
}

/** Every wall tile still standing between two neighbouring cells. */
function cellWalls(tiles: number[], w: number, h: number, width: number): CellWall[] {
  const out: CellWall[] = [];
  for (let cy = 0; cy < h; cy++) {
    for (let cx = 0; cx < w; cx++) {
      const a = (cy * 2 + 1) * width + (cx * 2 + 1);
      if (cx < w - 1 && tiles[a + 1] === TILE_WALL) out.push({ wall: a + 1, a, b: a + 2 });
      if (cy < h - 1 && tiles[a + width] === TILE_WALL) out.push({ wall: a + width, a, b: a + 2 * width });
    }
  }
  return out;
}

/**
 * Open one wall so a second route to the exit exists that is no shorter than
 * the current one and at most ~30 % longer, and that doesn't double back on
 * itself (a genuine fork, not a detour loop). Returns false if none fits.
 */
function openFork(
  tiles: number[],
  w: number,
  h: number,
  width: number,
  height: number,
  startIdx: number,
  exitIdx: number,
  rng: () => number,
): boolean {
  const fromStart = bfs(tiles, width, height, startIdx);
  const fromExit = bfs(tiles, width, height, exitIdx);
  const route = fromStart.dist[exitIdx];
  if (route < 0) return false;
  const maxDetour = Math.max(6, Math.round(route * 0.3));

  const picks: number[] = [];
  for (const { wall, a, b } of cellWalls(tiles, w, h, width)) {
    for (const [p, q] of [[a, b], [b, a]] as const) {
      const ds = fromStart.dist[p];
      const de = fromExit.dist[q];
      if (ds < 0 || de < 0) continue;
      const alt = ds + 2 + de;
      if (alt < route || alt - route > maxDetour) continue;
      if (!pathsDisjoint(fromStart.parent, p, fromExit.parent, q)) continue;
      picks.push(wall);
      break;
    }
  }
  if (picks.length === 0) return false;
  tiles[picks[Math.floor(rng() * picks.length)]] = TILE_PATH;
  return true;
}

/**
 * Open the one wall that brings the shortest route down to the budget while
 * shortening it the least (keeping as much of the puzzle as possible). If no
 * single wall gets there, open the one that shortens it the most and let the
 * caller go again. Returns false when no wall shortens the route.
 */
function openShortcut(
  tiles: number[],
  w: number,
  h: number,
  width: number,
  height: number,
  startIdx: number,
  exitIdx: number,
  budget: number,
  rng: () => number,
): boolean {
  const fromStart = bfs(tiles, width, height, startIdx).dist;
  const fromExit = bfs(tiles, width, height, exitIdx).dist;
  const route = fromStart[exitIdx];
  if (route < 0) return false;

  let bestUnder = -1;
  let under: number[] = [];
  let bestOver = Infinity;
  let over: number[] = [];
  for (const { wall, a, b } of cellWalls(tiles, w, h, width)) {
    const viaAB = fromStart[a] >= 0 && fromExit[b] >= 0 ? fromStart[a] + 2 + fromExit[b] : Infinity;
    const viaBA = fromStart[b] >= 0 && fromExit[a] >= 0 ? fromStart[b] + 2 + fromExit[a] : Infinity;
    const alt = Math.min(viaAB, viaBA);
    if (alt >= route) continue;
    if (alt <= budget) {
      if (alt > bestUnder) {
        bestUnder = alt;
        under = [wall];
      } else if (alt === bestUnder) {
        under.push(wall);
      }
    } else if (alt < bestOver) {
      bestOver = alt;
      over = [wall];
    } else if (alt === bestOver) {
      over.push(wall);
    }
  }
  const pool = under.length > 0 ? under : over;
  if (pool.length === 0) return false;
  tiles[pool[Math.floor(rng() * pool.length)]] = TILE_PATH;
  return true;
}

/** True when the BFS-tree paths start→p and q→exit share no tile. */
function pathsDisjoint(parentFromStart: Int32Array, p: number, parentFromExit: Int32Array, q: number): boolean {
  const seen = new Set<number>();
  for (let i = p; i >= 0; i = parentFromStart[i]) seen.add(i);
  for (let i = q; i >= 0; i = parentFromExit[i]) if (seen.has(i)) return false;
  return true;
}

// ── Search ───────────────────────────────────────────────────────────────────

/**
 * Breadth-first search over walkable tiles from one tile. `dist` is the move
 * count to every tile (-1 where unreachable); `parent` points one step back
 * towards `from` (-1 at `from` and unreachable tiles).
 */
export function bfs(
  tiles: ArrayLike<number>,
  width: number,
  height: number,
  from: number,
): { dist: Int32Array; parent: Int32Array } {
  const n = width * height;
  const dist = new Int32Array(n).fill(-1);
  const parent = new Int32Array(n).fill(-1);
  if (from < 0 || from >= n || tiles[from] === TILE_WALL) return { dist, parent };
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  queue[tail++] = from;
  dist[from] = 0;
  const neighbours = [0, 0, 0, 0];
  while (head < tail) {
    const cur = queue[head++];
    const x = cur % width;
    const y = (cur - x) / width;
    let count = 0;
    if (y > 0) neighbours[count++] = cur - width;
    if (y < height - 1) neighbours[count++] = cur + width;
    if (x > 0) neighbours[count++] = cur - 1;
    if (x < width - 1) neighbours[count++] = cur + 1;
    for (let k = 0; k < count; k++) {
      const next = neighbours[k];
      if (dist[next] !== -1 || tiles[next] === TILE_WALL) continue;
      dist[next] = dist[cur] + 1;
      parent[next] = cur;
      queue[tail++] = next;
    }
  }
  return { dist, parent };
}

/** Moves from every tile to `target` (-1 where unreachable). */
export function distancesTo(tiles: ArrayLike<number>, width: number, height: number, target: TilePoint): Int32Array {
  return bfs(tiles, width, height, target.y * width + target.x).dist;
}

/** Shortest walkable path from `from` to `to`, both ends included ([] if none). */
export function findPath(
  tiles: ArrayLike<number>,
  width: number,
  height: number,
  from: TilePoint,
  to: TilePoint,
): TilePoint[] {
  const { parent, dist } = bfs(tiles, width, height, from.y * width + from.x);
  const goal = to.y * width + to.x;
  if (dist[goal] < 0) return [];
  const path: TilePoint[] = [];
  for (let i = goal; i >= 0; i = parent[i]) path.push({ x: i % width, y: Math.floor(i / width) });
  return path.reverse();
}

// ── Fog: vision and the careful explorer ─────────────────────────────────────

const STEPS4: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

/**
 * What a runner standing on (x, y) sees in the fog: every walkable tile
 * within `steps` moves along the corridors (not through walls), plus every
 * tile touching one of those (so the walls around them show). Flat indices.
 */
export function visibleTiles(
  tiles: ArrayLike<number>,
  width: number,
  height: number,
  x: number,
  y: number,
  steps: number,
): number[] {
  const out = new Set<number>();
  if (x < 0 || y < 0 || x >= width || y >= height) return [];
  const dist = new Map<number, number>([[y * width + x, 0]]);
  const queue = [y * width + x];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    const cx = cur % width;
    const cy = (cur - cx) / width;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx >= 0 && ny >= 0 && nx < width && ny < height) out.add(ny * width + nx);
      }
    }
    const d = dist.get(cur)!;
    if (d >= steps) continue;
    for (const [dx, dy] of STEPS4) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const next = ny * width + nx;
      if (tiles[next] === TILE_WALL || dist.has(next)) continue;
      dist.set(next, d + 1);
      queue.push(next);
    }
  }
  return [...out];
}

/**
 * How many moves a careful player needs to escape in the fog: it remembers
 * everything it has seen, knows where the exit glows, and keeps heading for
 * the seen edge of the map that is closest to walk to plus closest (as the
 * crow flies) to the exit. A real player is slower, which the time budget
 * allows for. Returns `cap` if it never gets out.
 */
export function exploreMoves(
  tiles: ArrayLike<number>,
  width: number,
  height: number,
  start: TilePoint,
  exit: TilePoint,
  visionSteps: number,
  cap = 4 * width * height,
): number {
  const n = width * height;
  const seen = new Uint8Array(n);
  const known = new Array<number>(n).fill(TILE_WALL);
  const exitIdx = exit.y * width + exit.x;
  const see = (p: number) => {
    for (const t of visibleTiles(tiles, width, height, p % width, Math.floor(p / width), visionSteps)) {
      seen[t] = 1;
      known[t] = tiles[t] === TILE_WALL ? TILE_WALL : TILE_PATH;
    }
  };
  let pos = start.y * width + start.x;
  see(pos);
  let moves = 0;
  while (pos !== exitIdx && moves < cap) {
    const { dist, parent } = bfs(known, width, height, pos);
    let target = -1;
    let bestScore = Infinity;
    for (let i = 0; i < n; i++) {
      if (dist[i] <= 0) continue;
      let score: number;
      if (i === exitIdx) {
        score = -Infinity;
      } else {
        const x = i % width;
        const y = (i - x) / width;
        let frontier = false;
        for (const [dx, dy] of STEPS4) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < width && ny < height && !seen[ny * width + nx]) {
            frontier = true;
            break;
          }
        }
        if (!frontier) continue;
        score = dist[i] + Math.abs(x - exit.x) + Math.abs(y - exit.y);
      }
      if (score < bestScore) {
        bestScore = score;
        target = i;
      }
    }
    if (target < 0) return cap;
    let step = target;
    while (parent[step] !== pos && parent[step] >= 0) step = parent[step];
    pos = step;
    moves++;
    see(pos);
  }
  return pos === exitIdx ? moves : cap;
}

// ── Utilities ────────────────────────────────────────────────────────────────

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
