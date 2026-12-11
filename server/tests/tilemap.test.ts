import { describe, it, expect, beforeEach } from "vitest";
import {
  PATROL_PATH,
  SPAWN_POSITIONS,
  GUARD_START,
  GAME_MAP,
  isWalkable,
  isHidingSpot,
  MAP_WIDTH,
  MAP_HEIGHT,
  resetMap,
  refreshLegacyExports,
  generateMap,
  findPath,
  getGuardSpawnPositions,
} from "../src/utils/tilemap";
import { hasLineOfSight } from "../src/utils/los";
import { seededRng } from "../src/utils/rng";

// Regenerate a fresh deterministic map before each suite
beforeEach(() => {
  resetMap(12345);
  refreshLegacyExports();
});

describe("tilemap walkability", () => {
  it("guard start is walkable", () => {
    expect(isWalkable(GUARD_START.x, GUARD_START.y)).toBe(true);
  });

  it("all patrol waypoints are walkable", () => {
    for (const wp of PATROL_PATH) {
      expect(isWalkable(wp.x, wp.y)).toBe(true);
    }
  });

  it("all spawn positions are walkable", () => {
    for (const sp of SPAWN_POSITIONS) {
      expect(isWalkable(sp.x, sp.y)).toBe(true);
    }
  });

  it("map boundary (row 0) is all walls", () => {
    for (let col = 0; col < MAP_WIDTH; col++) {
      expect(isWalkable(col, 0)).toBe(false);
    }
  });

  it("map boundary (row last) is all walls", () => {
    for (let col = 0; col < MAP_WIDTH; col++) {
      expect(isWalkable(col, MAP_HEIGHT - 1)).toBe(false);
    }
  });

  it("hiding spots are always false in the new no-hiding design", () => {
    // isHidingSpot should always return false — no hiding mechanic
    expect(isHidingSpot(5, 1)).toBe(false);
    expect(isHidingSpot(4, 4)).toBe(false);
    expect(isHidingSpot(1, 1)).toBe(false);
    expect(isHidingSpot(0, 0)).toBe(false);
  });
});

describe("guard patrol determinism", () => {
  it("patrol path has at least 4 waypoints", () => {
    expect(PATROL_PATH.length).toBeGreaterThanOrEqual(4);
  });

  it("guard patrol path indices cycle correctly", () => {
    for (let i = 0; i < 20; i++) {
      const idx = i % PATROL_PATH.length;
      expect(PATROL_PATH[idx]).toBeDefined();
    }
  });

  it("consecutive patrol waypoints are defined", () => {
    const wp0 = PATROL_PATH[0];
    const wp1 = PATROL_PATH[1];
    expect(wp0).toBeDefined();
    expect(wp1).toBeDefined();
  });
});

describe("game map integrity", () => {
  it("map tile array has correct size", () => {
    expect(GAME_MAP.tiles.length).toBe(MAP_WIDTH * MAP_HEIGHT);
  });

  it("wall tile ID set is not empty", () => {
    expect(GAME_MAP.wallTileIds.size).toBeGreaterThan(0);
  });

  it("map has same dimensions as MAP_WIDTH × MAP_HEIGHT", () => {
    expect(GAME_MAP.width).toBe(MAP_WIDTH);
    expect(GAME_MAP.height).toBe(MAP_HEIGHT);
  });
});

describe("fixed map generation", () => {
  it("same seed produces same map", () => {
    const m1 = generateMap(999);
    const m2 = generateMap(999);
    expect(m1.tiles).toEqual(m2.tiles);
  });

  it("different seeds still produce the same fixed map", () => {
    const m1 = generateMap(1);
    const m2 = generateMap(2);
    expect(m1.tiles).toEqual(m2.tiles);
  });

  it("generated map has correct dimensions", () => {
    const m = generateMap(42);
    expect(m.tiles.length).toBe(MAP_WIDTH * MAP_HEIGHT);
    expect(m.width).toBe(MAP_WIDTH);
    expect(m.height).toBe(MAP_HEIGHT);
  });

  it("generated map boundary is all walls", () => {
    const m = generateMap(42);
    for (let col = 0; col < MAP_WIDTH; col++) {
      expect(m.tiles[0 * MAP_WIDTH + col]).toBe(1); // top row
      expect(m.tiles[(MAP_HEIGHT - 1) * MAP_WIDTH + col]).toBe(1); // bottom row
    }
    for (let row = 0; row < MAP_HEIGHT; row++) {
      expect(m.tiles[row * MAP_WIDTH + 0]).toBe(1); // left col
      expect(m.tiles[row * MAP_WIDTH + (MAP_WIDTH - 1)]).toBe(1); // right col
    }
  });

  it("generated map has some floor tiles", () => {
    const m = generateMap(42);
    const floorCount = m.tiles.filter((t) => t === 0).length;
    expect(floorCount).toBeGreaterThan(MAP_WIDTH * MAP_HEIGHT * 0.2); // at least 20% floor
  });

  it("generated map spawn positions are walkable", () => {
    const m = generateMap(42);
    for (const sp of m.spawnPositions) {
      const tile = m.tiles[sp.y * MAP_WIDTH + sp.x];
      expect(tile).toBe(0);
    }
  });

  it("keeps player spawns farther from center than guard spawns", () => {
    const centerX = MAP_WIDTH / 2;
    const centerY = MAP_HEIGHT / 2;
    const guardSpawns = getGuardSpawnPositions();

    const farthestGuardDist = Math.max(
      ...guardSpawns.map((sp) => Math.hypot(sp.x + 0.5 - centerX, sp.y + 0.5 - centerY)),
    );
    const nearestPlayerDist = Math.min(
      ...SPAWN_POSITIONS.map((sp) => Math.hypot(sp.x + 0.5 - centerX, sp.y + 0.5 - centerY)),
    );

    expect(nearestPlayerDist).toBeGreaterThan(farthestGuardDist);
  });

  it("keeps every guard spawn near the map center", () => {
    const centerX = MAP_WIDTH / 2;
    const centerY = MAP_HEIGHT / 2;

    for (const spawn of getGuardSpawnPositions()) {
      const distanceFromCenter = Math.hypot(
        spawn.x + 0.5 - centerX,
        spawn.y + 0.5 - centerY,
      );
      expect(distanceFromCenter).toBeLessThanOrEqual(4.5);
    }
  });

  it("all consecutive patrol waypoints are connected by a valid path", () => {
    expect(PATROL_PATH.length).toBeGreaterThan(3);

    for (let i = 0; i < PATROL_PATH.length; i++) {
      const from = PATROL_PATH[i];
      const to = PATROL_PATH[(i + 1) % PATROL_PATH.length];
      const path = findPath(from.x + 0.5, from.y + 0.5, to.x + 0.5, to.y + 0.5);
      expect(path).not.toBeNull();
    }
  });

  it("routes across the full map — far corner pairs are reachable (regression)", () => {
    // Guards wander to arbitrary tiles; the old 200-step BFS cap silently
    // reported far-corner pairs as unreachable, freezing guards. Any pair of
    // walkable tiles must be connected by a path that fits in the map-size
    // budget (each walkable tile is visited at most once).
    const walkable: Array<{ x: number; y: number }> = [];
    for (let r = 0; r < MAP_HEIGHT; r++) {
      for (let c = 0; c < MAP_WIDTH; c++) {
        if (isWalkable(c, r)) walkable.push({ x: c + 0.5, y: r + 0.5 });
      }
    }

    // Probe far-apart pairs (Manhattan distance ≥ 40) — the old cap failed here.
    let probed = 0;
    for (let i = 0; i < walkable.length && probed < 200; i++) {
      for (let j = i + 1; j < walkable.length && probed < 200; j++) {
        const a = walkable[i];
        const b = walkable[j];
        if (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) < 40) continue;
        const path = findPath(a.x, a.y, b.x, b.y);
        expect(path, `path ${a.x.toFixed(0)},${a.y.toFixed(0)} → ${b.x.toFixed(0)},${b.y.toFixed(0)}`).not.toBeNull();
        probed++;
      }
    }
    expect(probed).toBeGreaterThan(0);
  });
});

describe("findPath (perf: shared BFS buffers)", () => {
  /** The pre-optimisation BFS, verbatim: fresh buffers on every call. */
  function referenceFindPath(sx: number, sy: number, gx: number, gy: number, maxSteps?: number) {
    const startCol = Math.floor(sx);
    const startRow = Math.floor(sy);
    const goalCol = Math.floor(gx);
    const goalRow = Math.floor(gy);
    if (startCol === goalCol && startRow === goalRow) return [];
    if (!isWalkable(goalCol, goalRow)) return null;
    const w = MAP_WIDTH;
    const h = MAP_HEIGHT;
    const stepsBudget = maxSteps ?? w * h;
    const visited = new Uint8Array(w * h);
    const parentIdx = new Int32Array(w * h).fill(-1);
    const queue: number[] = [];
    const startKey = startRow * w + startCol;
    const goalKey = goalRow * w + goalCol;
    visited[startKey] = 1;
    queue.push(startKey);
    const dirs = [[0, -1], [0, 1], [-1, 0], [1, 0]];
    let found = false;
    let steps = 0;
    let head = 0;
    while (head < queue.length && steps < stepsBudget) {
      const current = queue[head++];
      steps++;
      const cr = Math.floor(current / w);
      const cc = current % w;
      for (const [dc, dr] of dirs) {
        const nc = cc + dc;
        const nr = cr + dr;
        if (nc < 0 || nr < 0 || nc >= w || nr >= h) continue;
        const nk = nr * w + nc;
        if (visited[nk]) continue;
        if (!isWalkable(nc, nr)) continue;
        visited[nk] = 1;
        parentIdx[nk] = current;
        if (nk === goalKey) {
          found = true;
          break;
        }
        queue.push(nk);
      }
      if (found) break;
    }
    if (!found) return null;
    const path: Array<{ x: number; y: number }> = [];
    let cur = goalKey;
    while (cur !== startKey && cur !== -1) {
      path.push({ x: (cur % w) + 0.5, y: Math.floor(cur / w) + 0.5 });
      cur = parentIdx[cur];
    }
    return path.reverse();
  }

  it("returns exactly the paths the allocating BFS returned", () => {
    const rng = seededRng(14);
    const any = (span: number) => rng() * span;
    for (let i = 0; i < 3000; i++) {
      // Fractional positions anywhere (walls included), occasional step caps.
      const sx = any(MAP_WIDTH);
      const sy = any(MAP_HEIGHT);
      const gx = any(MAP_WIDTH);
      const gy = any(MAP_HEIGHT);
      const cap = i % 10 === 0 ? Math.floor(rng() * 300) : undefined;
      expect(findPath(sx, sy, gx, gy, cap)).toEqual(referenceFindPath(sx, sy, gx, gy, cap));
    }
  });
});
