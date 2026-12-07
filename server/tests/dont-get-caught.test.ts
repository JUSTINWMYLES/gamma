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

describe("DontGetCaughtGame audit fixes", () => {
  it("G14-3: runRound mirrors timeLimitSecs into roundDurationSecs (bracket waves bypass BaseGame)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    room.state.roundDurationSecs = 60; // stale value from a previous game
    room.state.gameConfig.timeLimitSecs = 45;
    const game = new DontGetCaughtGame(room) as any;
    game._tick = vi.fn();
    const round = game.runRound(1);
    expect(room.state.roundDurationSecs).toBe(45);
    game._endRound();
    await round;
    game.teardown();
  });

  it("G14-2: survival points scale with time connected; an absent player can't win the heat", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new DontGetCaughtGame(room) as any;
    game.tickCount = 100;
    game.connectedTicks.set("p1", 100);
    game.connectedTicks.set("p2", 20); // offline (uncatchable) for most of the round

    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(100);
    expect(room.state.players.get("p2").score).toBe(20);

    expect(game._wasPresentForRound("p1")).toBe(true);
    expect(game._wasPresentForRound("p2")).toBe(false);
    room.state.players.get("p1").isConnected = false;
    expect(game._wasPresentForRound("p1")).toBe(false);
  });

  it("G14-2: ticks count connected players, including ones caught out", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new DontGetCaughtGame(room) as any;
    game._moveAllGuards = vi.fn();
    game._checkDetections = vi.fn();
    game._applyPlayerCollisions = vi.fn();
    game._checkRoundEnd = vi.fn();
    room.state.players.get("p2").isConnected = false;
    room.state.players.get("p3").isEliminated = true; // caught out, still here
    game._tick();
    game._tick();
    expect(game.connectedTicks.get("p1")).toBe(2);
    expect(game.connectedTicks.get("p2")).toBeUndefined();
    expect(game.connectedTicks.get("p3")).toBe(2);
  });

  it("G14-2: in a heat, caught out early still beats sitting it out offline", () => {
    const room = createRoomStub(["a", "b", "c"]);
    const game = new DontGetCaughtGame(room) as any;
    game.tickCount = 100;
    // a: caught out three times in the first 20 % but connected throughout.
    game.connectedTicks.set("a", 100);
    game.caughtThisRound.set("a", 3);
    game._dgc("a").detectionMeter = 0;
    // b: phone locked the whole wave — never seen, never caught.
    room.state.players.get("b").isConnected = false;
    game._dgc("b").detectionMeter = 0;
    // c: played and survived with one catch.
    game.connectedTicks.set("c", 100);
    game.caughtThisRound.set("c", 1);
    game._dgc("c").detectionMeter = 40;
    const caughtOut = new Set(["a"]);
    const a = game._heatScore("a", caughtOut);
    const b = game._heatScore("b", caughtOut);
    const c = game._heatScore("c", caughtOut);
    expect(c).toBeGreaterThan(a);
    expect(a).toBeGreaterThan(b);
    // A dropped slot (no player any more) ranks with the absent.
    expect(game._heatScore("gone", caughtOut)).toBeLessThan(a);
  });

  it("bracket wave: players outside the wave's heats are benched", () => {
    const room = createRoomStub(["p1", "p2", "champ"]);
    const game = new DontGetCaughtGame(room) as any;
    game.waveParticipants = new Set(["p1", "p2"]);
    game._spawnGuards(1);
    game._dgc("champ").x = 5;
    game._dgc("champ").y = 5;

    // Not spawned onto the map.
    game._tick = vi.fn();
    vi.useFakeTimers();
    const round = game.runRound(2);
    expect(room.state.dgcPlayers.get("champ").x).toBe(-1);
    expect(room.state.dgcPlayers.get("p1").x).toBeGreaterThan(0);
    game._endRound();

    // Input ignored, can't be caught, no survival points.
    const champClient = room.clients.find((c: { sessionId: string }) => c.sessionId === "champ");
    game._handleMove = vi.fn();
    game.handleInput(champClient, { action: "move", dx: 1, dy: 0 });
    expect(game._handleMove).not.toHaveBeenCalled();
    game._catchPlayer("champ");
    expect(game.caughtThisRound.has("champ")).toBe(false);
    game.tickCount = 10;
    game.connectedTicks.set("champ", 10);
    game.connectedTicks.set("p1", 10);
    game.scoreRound(2);
    expect(room.state.players.get("champ").score).toBe(0);
    expect(room.state.players.get("p1").score).toBe(100);

    // Reconnect keeps the participant set in step.
    game.onPlayerReconnected("p1", "p1b");
    expect(game.waveParticipants.has("p1b")).toBe(true);
    expect(game.waveParticipants.has("p1")).toBe(false);
    return round.then(() => game.teardown());
  });

  it("GX-05: practice-round eliminations and catches do not carry into round 1", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    room.state.isPracticeRound = true;
    const game = new DontGetCaughtGame(room) as any;
    game._tick = vi.fn();
    const practice = game.runRound(1);
    room.state.players.get("p1").isEliminated = true;
    room.state.dgcPlayers.get("p1").timesCaught = 3;
    game.caughtThisRound.set("p1", 3);
    game._endRound();
    await practice;
    expect(room.state.players.get("p1").isEliminated).toBe(false);
    expect(room.state.dgcPlayers.get("p1").timesCaught).toBe(0);
    expect(game.caughtThisRound.size).toBe(0);
    game.teardown();
  });

  it("GX-11: a catch notifies only the caught phone; elimination is state-only", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new DontGetCaughtGame(room) as any;
    game._spawnGuards(1);
    game._dgc("p1");
    game._catchPlayer("p1");
    const p1 = room.clients.find((c: { sessionId: string }) => c.sessionId === "p1");
    expect(p1.send).toHaveBeenCalledWith("player_caught", expect.objectContaining({ playerId: "p1", catchesRemaining: 2 }));
    expect(room.broadcast).not.toHaveBeenCalledWith("player_caught", expect.anything());

    game._catchPlayer("p1");
    game._catchPlayer("p1");
    expect(room.state.players.get("p1").isEliminated).toBe(true);
    expect(room.broadcast).not.toHaveBeenCalledWith("player_eliminated", expect.anything());
  });

  it("GX-08: reconnect migrates connected-time tracking", () => {
    const room = createRoomStub(["p1"]);
    const game = new DontGetCaughtGame(room) as any;
    game.connectedTicks.set("p1", 40);
    game.onPlayerReconnected("p1", "p1b");
    expect(game.connectedTicks.get("p1b")).toBe(40);
    expect(game.connectedTicks.has("p1")).toBe(false);
  });

  it("GX-01: non-object input is ignored", () => {
    const room = createRoomStub(["p1"]);
    const game = new DontGetCaughtGame(room) as any;
    const client = room.clients[0];
    expect(() => game.handleInput(client, null)).not.toThrow();
    expect(() => game.handleInput(client, { action: "move", dx: "1", dy: 2 })).not.toThrow();
  });
});
