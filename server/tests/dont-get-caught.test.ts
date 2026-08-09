import { afterEach, describe, expect, it, vi } from "vitest";
import DontGetCaughtGame from "../src/games/registry-14-dont-get-caught";
import { seededRng } from "../src/utils/rng";
import { generateMap, MAP_HEIGHT, MAP_WIDTH } from "../src/utils/tilemap";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    micPermission: "granted",
    motionPermission: "granted",
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2"]) {
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, `Player ${index + 1}`)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-14-dont-get-caught",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 1,
      gameConfig: {
        roundCount: 2,
        timeLimitSecs: 1,
        practiceRoundEnabled: false,
        matchMode: "ffa",
      },
      players,
      guards: new Map(),
      dgcPlayers: new Map(),
      mapTiles: "",
      mapWidth: 0,
      mapHeight: 0,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DontGetCaughtGame round timing", () => {
  it("does not let a stale timeout from a prior round end the next round early", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new DontGetCaughtGame(room) as any;

    game._tick = vi.fn();

    const firstRound = game.runRound(1);
    await Promise.resolve();

    game._endRound();
    await firstRound;

    room.state.gameConfig.timeLimitSecs = 5;

    let secondRoundResolved = false;
    const secondRound = game.runRound(2).then(() => {
      secondRoundResolved = true;
    });
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(1_100);
    expect(secondRoundResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(3_800);
    expect(secondRoundResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(200);
    expect(secondRoundResolved).toBe(true);

    await secondRound;
  });

  it("spawns guards on distinct positions with spread-out wander destinations", () => {
    const room = createRoomStub(["p1"]);
    const game = new DontGetCaughtGame(room) as any;

    game.guardPatrolSeed = 2_468;
    game.guardDecisionRng = seededRng(2_468);
    game._spawnGuards(6);

    const runtimes = game.guardRuntimes;
    const guards = [...room.state.guards.values()];

    expect(guards).toHaveLength(6);
    expect(game.guardSpeed).toBeCloseTo(3.168, 6);

    // Guards spawn on distinct positions so they don't clump at round start.
    expect(new Set(guards.map((guard: { x: number; y: number }) => `${guard.x},${guard.y}`)).size).toBeGreaterThan(4);

    // Every guard immediately has a destination at least WANDER_MIN_DIST away
    // from its spawn — they fan out instead of sharing one corridor route.
    for (let i = 0; i < guards.length; i++) {
      const rt = runtimes[i];
      const guard = guards[i];
      expect(rt.wanderTarget, `guard ${i} has a wander target`).not.toBeNull();
      const dist = Math.hypot(rt.wanderTarget.x - guard.x, rt.wanderTarget.y - guard.y);
      expect(dist, `guard ${i} wander target is far enough`).toBeGreaterThanOrEqual(4);
    }
  });

  it("guards wander across the map instead of cycling a fixed loop", () => {
    const room = createRoomStub(["p1"]);
    const game = new DontGetCaughtGame(room) as any;

    game.guardPatrolSeed = 7;
    game.guardDecisionRng = seededRng(7);
    game._spawnGuards(6);
    game.guardSpeed = 3.168;

    const startPositions = [...room.state.guards.values()].map((g) => ({ x: g.x, y: g.y }));
    const visited = new Set<string>();
    const maxDistFromSpawn = startPositions.map(() => 0);

    // Simulate 15s of gameplay (300 ticks @ 20 Hz).
    for (let i = 0; i < 300; i++) {
      [...room.state.guards.values()].forEach((g, gi) => {
        visited.add(`${Math.floor(g.x)},${Math.floor(g.y)}`);
        const d = Math.hypot(g.x - startPositions[gi].x, g.y - startPositions[gi].y);
        if (d > maxDistFromSpawn[gi]) maxDistFromSpawn[gi] = d;
      });
      game._tick();
    }

    // Every guard left its spawn area — each reached a point well away from
    // where it started (net displacement is a poor metric: a wanderer that
    // sweeps a loop and returns home has ~0 net movement).
    for (let i = 0; i < maxDistFromSpawn.length; i++) {
      expect(maxDistFromSpawn[i], `guard ${i} wandered away from spawn`).toBeGreaterThan(4);
    }

    // No guard is stuck (position delta below threshold for 4+ ticks).
    for (const rt of game.guardRuntimes) {
      expect(rt.stuckTicks, `guard ${rt.id} is not stuck`).toBeLessThan(4);
    }

    // The guards collectively swept a broad area — well beyond the handful of
    // corridor waypoints the old fixed patrol path covered.
    expect(visited.size).toBeGreaterThanOrEqual(120);
  });

  it("same round seed produces identical wander destinations", () => {
    const room = createRoomStub(["p1"]);
    const game = new DontGetCaughtGame(room) as any;
    game.guardPatrolSeed = 99;
    game.guardDecisionRng = seededRng(99);
    game._spawnGuards(6);
    const first = [...room.state.guards.values()].map((g) => ({ x: g.x, y: g.y }));
    const targets1 = game.guardRuntimes.map((rt: { wanderTarget: { x: number; y: number } | null }) =>
      rt.wanderTarget ? `${rt.wanderTarget.x},${rt.wanderTarget.y}` : "none",
    );

    const room2 = createRoomStub(["p1"]);
    const game2 = new DontGetCaughtGame(room2) as any;
    game2.guardPatrolSeed = 99;
    game2.guardDecisionRng = seededRng(99);
    game2._spawnGuards(6);
    const second = [...room2.state.guards.values()].map((g) => ({ x: g.x, y: g.y }));
    const targets2 = game2.guardRuntimes.map((rt: { wanderTarget: { x: number; y: number } | null }) =>
      rt.wanderTarget ? `${rt.wanderTarget.x},${rt.wanderTarget.y}` : "none",
    );

    expect(first).toEqual(second);
    expect(targets1).toEqual(targets2);
  });

  it("adds interior patrol waypoints to reduce blind interior pockets", () => {
    const { patrolPath, tiles } = generateMap(42);
    const walkableTiles: Array<{ x: number; y: number }> = [];

    for (let y = 0; y < MAP_HEIGHT; y++) {
      for (let x = 0; x < MAP_WIDTH; x++) {
        if (tiles[y * MAP_WIDTH + x] === 0) {
          walkableTiles.push({ x, y });
        }
      }
    }

    expect(patrolPath).toEqual(expect.arrayContaining([
      { x: 3, y: 5 },
      { x: 6, y: 13 },
      { x: 15, y: 3 },
      { x: 18, y: 7 },
      { x: 27, y: 7 },
      { x: 15, y: 22 },
    ]));

    const farthestWalkableTile = walkableTiles.reduce((best, tile) => {
      const nearestPatrolDistance = patrolPath.reduce((nearest, waypoint) => {
        const distance = Math.abs(waypoint.x - tile.x) + Math.abs(waypoint.y - tile.y);
        return Math.min(nearest, distance);
      }, Number.POSITIVE_INFINITY);

      return nearestPatrolDistance > best ? nearestPatrolDistance : best;
    }, 0);

    expect(farthestWalkableTile).toBeLessThanOrEqual(5);
  });

  it("lets guards squeeze into a narrow corridor corner after patrol reroutes", () => {
    const room = createRoomStub(["p1"]);
    const game = new DontGetCaughtGame(room) as any;

    expect(game._guardPositionWalkable(4.25, 2.559)).toBe(true);
    expect(game._guardPositionWalkable(4.25, 2.561)).toBe(false);
  });
});
