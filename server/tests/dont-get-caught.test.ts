import { afterEach, describe, expect, it, vi } from "vitest";
import DontGetCaughtGame, {
  ALERT_HOLD_TICKS,
  BASE_GUARD_SPEED,
  CATCH_RADIUS,
  CHASE_LOST_TICKS,
  CHASE_SPEED_TPS,
  CLEAN_ROUND_BONUS,
  COIN_POINTS,
  MAX_DETECTION_GAIN_PER_TICK,
  PLAYER_SPEED_TPS,
} from "../src/games/registry-14-dont-get-caught";
import { seededRng } from "../src/utils/rng";
import { generateMap, isWalkable, MAP_HEIGHT, MAP_WIDTH } from "../src/utils/tilemap";
import { createReturningPlayerRoom } from "./helpers/returningPlayerRoom";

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
      roomCode: "TEST",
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

/** A game whose round ends without the post-round hold (V8), for tests that
 * end rounds by hand. */
function makeGame(room: any) {
  const game = new DontGetCaughtGame(room) as any;
  game.roundOverBeatMs = 0;
  return game;
}

/**
 * Row 15 of the fixed map is open floor from x = 1 to x = 34, so a guard at
 * (10.5, 15.5) facing east (0 rad) sees straight down it.
 */
function guardOnOpenRow(game: any, x = 10.5) {
  game._spawnGuards(1);
  const guard = game.room.state.guards.get("0");
  guard.x = x;
  guard.y = 15.5;
  guard.facingAngle = 0;
  const rt = game.guardRuntimes[0];
  rt.prevX = guard.x;
  rt.prevY = guard.y;
  rt.wanderTarget = null;
  rt.idleTicks = 1_000; // hold still unless something sets it moving
  return { guard, rt };
}

/** One detection pass on the next tick (no guard movement). */
function detect(game: any, ticks = 1) {
  for (let i = 0; i < ticks; i++) {
    game.tickCount++;
    game._checkDetections();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DontGetCaughtGame round timing", () => {
  it("does not let a stale timeout from a prior round end the next round early", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = makeGame(room);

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

  it("V8: the round holds for the breakdown after the clock runs out", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    const game = new DontGetCaughtGame(room) as any; // default hold
    game._tick = vi.fn();
    let done = false;
    const round = game.runRound(1).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1_000); // timeLimitSecs = 1
    expect(room.broadcast).toHaveBeenCalledWith(
      "dgc_round_over",
      expect.objectContaining({ round: 1, practice: false, lines: [expect.objectContaining({ playerId: "p1" })] }),
    );
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2_300);
    expect(done).toBe(true);
    await round;
    game.teardown();
  });

  it("P16: teardown settles an in-flight round", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    room.state.gameConfig.timeLimitSecs = 60;
    const game = new DontGetCaughtGame(room) as any;
    game._tick = vi.fn();
    let done = false;
    const round = game.runRound(1).then(() => { done = true; });
    game.teardown();
    await round;
    expect(done).toBe(true);
  });

  it("spawns guards on distinct positions with spread-out wander destinations", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);

    game.guardPatrolSeed = 2_468;
    game.guardDecisionRng = seededRng(2_468);
    game._spawnGuards(6);

    const runtimes = game.guardRuntimes;
    const guards = [...room.state.guards.values()];

    expect(guards).toHaveLength(6);
    expect(game.guardSpeed).toBeCloseTo(BASE_GUARD_SPEED, 6);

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
    const game = makeGame(room);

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
    const game = makeGame(room);
    game.guardPatrolSeed = 99;
    game.guardDecisionRng = seededRng(99);
    game._spawnGuards(6);
    const first = [...room.state.guards.values()].map((g) => ({ x: g.x, y: g.y }));
    const targets1 = game.guardRuntimes.map((rt: { wanderTarget: { x: number; y: number } | null }) =>
      rt.wanderTarget ? `${rt.wanderTarget.x},${rt.wanderTarget.y}` : "none",
    );

    const room2 = createRoomStub(["p1"]);
    const game2 = makeGame(room2);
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
    const game = makeGame(room);

    expect(game._guardPositionWalkable(4.25, 2.559)).toBe(true);
    expect(game._guardPositionWalkable(4.25, 2.561)).toBe(false);
  });

  it("P15: runRound starts the clients' clock when the round timer starts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    game._tick = vi.fn();
    const round = game.runRound(1);
    expect(room.state.phaseStartedAt).toBe(1_000_000);
    game._endRound();
    await round;
  });
});

describe("DontGetCaughtGame chase and alert (P1/P2/P10)", () => {
  it("P10: the meter rises at most MAX_DETECTION_GAIN_PER_TICK, so a full meter takes ≥ 0.8 s", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    guardOnOpenRow(game);
    const dgc = game._dgc("p1");
    dgc.x = 12.5; // 2 tiles ahead, dead centre of the beam
    dgc.y = 15.5;

    detect(game);
    expect(dgc.detectionMeter).toBe(MAX_DETECTION_GAIN_PER_TICK);
    expect(dgc.isDetected).toBe(true);

    const ticksToFull = Math.ceil(100 / MAX_DETECTION_GAIN_PER_TICK);
    expect(ticksToFull * 50).toBeGreaterThanOrEqual(800);
    detect(game, ticksToFull - 2);
    expect(dgc.detectionMeter).toBeLessThan(100);
  });

  it("P1: a full meter starts a chase instead of an instant catch", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const { guard } = guardOnOpenRow(game);
    const dgc = game._dgc("p1");
    dgc.x = 14.5;
    dgc.y = 15.5;

    const ticksToFull = Math.ceil(100 / MAX_DETECTION_GAIN_PER_TICK);
    detect(game, ticksToFull - 1);
    expect(guard.guardMode).toBe("alert");
    detect(game);
    expect(dgc.detectionMeter).toBe(100);
    expect(guard.guardMode).toBe("chase");
    expect(guard.targetPlayerId).toBe("p1");
    // No catch until the guard actually reaches them.
    expect(dgc.timesCaught).toBe(0);
    expect(dgc.x).toBe(14.5);
  });

  it("P1: the chasing guard catches only on contact — standing still gets you caught", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const { guard, rt } = guardOnOpenRow(game);
    const dgc = game._dgc("p1");
    dgc.x = 14.5;
    dgc.y = 15.5;
    detect(game, Math.ceil(100 / MAX_DETECTION_GAIN_PER_TICK));
    expect(guard.guardMode).toBe("chase");

    let ticks = 0;
    while (dgc.timesCaught === 0 && ticks < 100) {
      const before = Math.hypot(guard.x - dgc.x, guard.y - dgc.y);
      game._tick();
      ticks++;
      if (dgc.timesCaught === 0) {
        // Still apart, and the guard ran no faster than its chase speed.
        expect(Math.hypot(guard.x - dgc.x, guard.y - dgc.y)).toBeGreaterThan(CATCH_RADIUS);
        expect(before - Math.hypot(guard.x - dgc.x, guard.y - dgc.y)).toBeLessThanOrEqual(CHASE_SPEED_TPS * 0.05 + 1e-9);
      }
    }
    expect(dgc.timesCaught).toBe(1);
    // ~3.4 tiles to close at 2.7 tiles/s ≈ 25 ticks.
    expect(ticks).toBeGreaterThan(15);
    // Respawned away, meter cleared, and the guard stands down for a beat.
    expect(Math.hypot(dgc.x - 14.5, dgc.y - 15.5)).toBeGreaterThan(2);
    expect(dgc.detectionMeter).toBe(0);
    expect(guard.guardMode).toBe("patrol");
    expect(guard.targetPlayerId).toBe("");
    expect(rt.idleTicks).toBeGreaterThan(0);
    expect(room.clients[0].send).toHaveBeenCalledWith("player_caught", expect.objectContaining({ catchesRemaining: 2 }));
  });

  it("P1: a player who keeps running outpaces the chase (guard runs slower than players)", () => {
    expect(CHASE_SPEED_TPS).toBeLessThan(PLAYER_SPEED_TPS);
    expect(CHASE_SPEED_TPS).toBeGreaterThan(BASE_GUARD_SPEED * 1.12);
  });

  it("P1: losing sight for ~2 s ends the chase; the guard investigates the last-seen spot", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const { guard, rt } = guardOnOpenRow(game);
    const dgc = game._dgc("p1");
    dgc.x = 14.5;
    dgc.y = 15.5;
    detect(game, Math.ceil(100 / MAX_DETECTION_GAIN_PER_TICK));
    expect(guard.guardMode).toBe("chase");

    // Duck out of sight: far away behind the walls.
    dgc.x = 30.5;
    dgc.y = 21.5;
    expect(isWalkable(30, 21)).toBe(true);
    let ticks = 0;
    while (guard.guardMode === "chase" && ticks < 100) {
      game._tick();
      ticks++;
    }
    // Gave up ~2 s after the last sighting…
    expect(ticks).toBeGreaterThanOrEqual(CHASE_LOST_TICKS - 1);
    expect(ticks).toBeLessThanOrEqual(CHASE_LOST_TICKS + 1);
    expect(guard.guardMode).toBe("patrol");
    expect(guard.targetPlayerId).toBe("");
    // …after running to where it lost them, which it then investigates.
    expect(Math.hypot(guard.x - 14.5, guard.y - 15.5)).toBeLessThan(0.3);
    expect(rt.wanderTarget).toEqual({ x: 14.5, y: 15.5 });
    expect(dgc.timesCaught).toBe(0);
    // The meter drained while hidden.
    expect(dgc.detectionMeter).toBeLessThan(100);
  });

  it("P2: alert is per guard and clears ~1 s after the guard stops seeing a suspicious player", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const { guard, rt } = guardOnOpenRow(game);
    const dgc = game._dgc("p1");
    dgc.x = 14.5;
    dgc.y = 15.5;
    detect(game, 5); // 5 × 6 = 30
    expect(dgc.detectionMeter).toBeGreaterThanOrEqual(30);
    expect(guard.guardMode).toBe("alert");
    expect(rt.alertFocus).toEqual({ x: 14.5, y: 15.5 });

    dgc.x = 30.5;
    dgc.y = 21.5;
    detect(game, ALERT_HOLD_TICKS);
    expect(guard.guardMode).toBe("alert");
    detect(game, 1);
    expect(guard.guardMode).toBe("patrol");
    expect(rt.alertFocus).toBeNull();
  });

  it("P2: an alerted guard turns toward what it saw", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const { guard } = guardOnOpenRow(game);
    const dgc = game._dgc("p1");
    dgc.x = 13.5; // slightly off-centre: up-right of the guard
    dgc.y = 14.5;
    guard.facingAngle = -0.5; // still inside the 45° half-cone
    detect(game, 6);
    expect(guard.guardMode).toBe("alert");
    const before = Math.abs(Math.atan2(14.5 - guard.y, 13.5 - guard.x) - guard.facingAngle);
    game._moveAllGuards();
    const after = Math.abs(Math.atan2(14.5 - guard.y, 13.5 - guard.x) - guard.facingAngle);
    expect(after).toBeLessThan(before);
  });

  it("P2: a catch resets only the guards chasing that player", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = makeGame(room);
    game._spawnGuards(2);
    const [g0, g1] = [room.state.guards.get("0"), room.state.guards.get("1")];
    const [rt0, rt1] = game.guardRuntimes;
    game._dgc("p1").x = 14.5;
    game._dgc("p1").y = 15.5;
    game._startChase(g0, rt0, "p1", { x: 14.5, y: 15.5 });
    g1.guardMode = "alert";
    rt1.alertSeenAt = game.tickCount;
    rt1.alertFocus = { x: 3.5, y: 3.5 };

    game._catchPlayer("p1");
    expect(g0.guardMode).toBe("patrol");
    expect(g1.guardMode).toBe("alert");
    expect(rt1.alertFocus).toEqual({ x: 3.5, y: 3.5 });
  });

  it("a reconnect keeps a chasing guard on the same person", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const { guard, rt } = guardOnOpenRow(game);
    game._startChase(guard, rt, "p1", { x: 14.5, y: 15.5 });
    game.onPlayerReconnected("p1", "p1b");
    expect(guard.targetPlayerId).toBe("p1b");
  });
});

describe("DontGetCaughtGame movement (P12)", () => {
  function setup() {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const dgc = game._dgc("p1");
    dgc.x = 14.5;
    dgc.y = 15.5;
    return { room, game, dgc, client: room.clients[0] };
  }

  it("moves PLAYER_SPEED_TPS × dt per tick from the latest stick vector; spam doesn't speed it up", () => {
    const { game, dgc, client } = setup();
    for (let i = 0; i < 5; i++) game.handleInput(client, { action: "move", dx: 1, dy: 0 });
    game._movePlayers();
    expect(dgc.x).toBeCloseTo(14.5 + PLAYER_SPEED_TPS * 0.05, 6);
    game.tickCount++;
    game._movePlayers();
    expect(dgc.x).toBeCloseTo(14.5 + 2 * PLAYER_SPEED_TPS * 0.05, 6);
  });

  it("a half deflection sneaks at half speed; over-long vectors are clamped", () => {
    const { game, dgc, client } = setup();
    game.handleInput(client, { action: "move", dx: 0.5, dy: 0 });
    game._movePlayers();
    expect(dgc.x).toBeCloseTo(14.5 + 0.5 * PLAYER_SPEED_TPS * 0.05, 6);
    game.handleInput(client, { action: "move", dx: 50, dy: 50 });
    const x = dgc.x;
    const y = dgc.y;
    game._movePlayers();
    expect(Math.hypot(dgc.x - x, dgc.y - y)).toBeCloseTo(PLAYER_SPEED_TPS * 0.05, 6);
  });

  it("stops on release (zero vector) and when the phone goes quiet for > 200 ms", () => {
    const { game, dgc, client } = setup();
    game.handleInput(client, { action: "move", dx: 0, dy: 1 });
    game.handleInput(client, { action: "move", dx: 0, dy: 0 });
    game._movePlayers();
    expect(dgc.y).toBe(15.5);

    game.handleInput(client, { action: "move", dx: 0, dy: -1 });
    game.tickCount += 5;
    game._movePlayers();
    expect(dgc.y).toBe(15.5);
    expect(game.moveIntents.size).toBe(0);
  });

  it("walls still block (axis-slide)", () => {
    const { game, dgc, client } = setup();
    dgc.x = 1.35; // against the west border wall
    game.handleInput(client, { action: "move", dx: -1, dy: 0 });
    game._movePlayers();
    expect(dgc.x).toBe(1.35);
  });
});

describe("DontGetCaughtGame scoring, coins and colours (P4/P7/P8/P9)", () => {
  it("P7: survival seconds + clean bonus + coins − catches, floored at 0", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = makeGame(room);
    game.tickCount = 1200; // 60 s
    for (const id of ["p1", "p2", "p3"]) game.connectedTicks.set(id, 1200);
    // p1: clean, 60 s, 3 coins.
    game.survivalTicks.set("p1", 1200);
    game._dgc("p1").coins = 3;
    // p2: 60 s, caught twice, 1 coin.
    game.survivalTicks.set("p2", 1200);
    game.caughtThisRound.set("p2", 2);
    game._dgc("p2").coins = 1;
    // p3: caught out after 20 s.
    game.survivalTicks.set("p3", 400);
    game.caughtThisRound.set("p3", 3);
    room.state.players.get("p3").isEliminated = true;
    room.state.players.get("p3").score = 10;

    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(120 + CLEAN_ROUND_BONUS + 3 * COIN_POINTS);
    expect(room.state.players.get("p2").score).toBe(120 + COIN_POINTS - 40);
    expect(room.state.players.get("p3").score).toBe(0); // 10 + 40 − 60 → floored

    const line = game._roundLine("p2");
    expect(line).toMatchObject({ survivedSecs: 60, survivalPts: 120, coins: 1, coinPts: 10, catches: 2, penalty: 40, clean: false, out: false, total: 90 });
  });

  it("G14-2: survival points follow time actually connected; no clean bonus for the absent", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = makeGame(room);
    game.tickCount = 1200;
    game.connectedTicks.set("p1", 1200);
    game.survivalTicks.set("p1", 1200);
    game.connectedTicks.set("p2", 240); // offline (uncatchable) for most of the round
    game.survivalTicks.set("p2", 240);

    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(120 + CLEAN_ROUND_BONUS);
    expect(room.state.players.get("p2").score).toBe(24);

    expect(game._wasPresentForRound("p1")).toBe(true);
    expect(game._wasPresentForRound("p2")).toBe(false);
    room.state.players.get("p1").isConnected = false;
    expect(game._wasPresentForRound("p1")).toBe(false);
  });

  it("G14-2: ticks count connected players, including ones caught out", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = makeGame(room);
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
    // …but only players in play bank survival time.
    expect(game.survivalTicks.get("p1")).toBe(2);
    expect(game.survivalTicks.get("p3")).toBeUndefined();
  });

  it("G14-2: in a heat, caught out early still beats sitting it out offline", () => {
    const room = createRoomStub(["a", "b", "c"]);
    const game = makeGame(room);
    game.tickCount = 100;
    // a: caught out three times in the first 20 % but connected throughout.
    game.connectedTicks.set("a", 100);
    game.caughtThisRound.set("a", 3);
    // b: phone locked the whole wave — never seen, never caught.
    room.state.players.get("b").isConnected = false;
    // c: played and survived with one catch.
    game.connectedTicks.set("c", 100);
    game.caughtThisRound.set("c", 1);
    game.exposure.set("c", 4_000);
    const caughtOut = new Set(["a"]);
    const a = game._heatScore("a", caughtOut);
    const b = game._heatScore("b", caughtOut);
    const c = game._heatScore("c", caughtOut);
    expect(c).toBeGreaterThan(a);
    expect(a).toBeGreaterThan(b);
    // A dropped slot (no player any more) ranks with the absent.
    expect(game._heatScore("gone", caughtOut)).toBeLessThan(a);
  });

  it("P8: two clean survivors are separated by exposure over the round, not a coin flip", () => {
    const room = createRoomStub(["a", "b"]);
    const game = makeGame(room);
    game.tickCount = 100;
    game.connectedTicks.set("a", 100);
    game.connectedTicks.set("b", 100);
    game.exposure.set("a", 900);
    game.exposure.set("b", 120);
    const none = new Set<string>();
    expect(game._heatScore("b", none)).toBeGreaterThan(game._heatScore("a", none));
    // Exposure never outweighs a catch.
    game.exposure.set("a", 50_000_000);
    game.caughtThisRound.set("b", 1);
    expect(game._heatScore("a", none)).toBeGreaterThan(game._heatScore("b", none));
    expect(typeof game._pickHeatAdvancers).toBe("undefined");
  });

  it("P8: exposure accumulates while seen", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    guardOnOpenRow(game);
    const dgc = game._dgc("p1");
    dgc.x = 14.5;
    dgc.y = 15.5;
    detect(game, 3);
    expect(game.exposure.get("p1")).toBe(6 + 12 + 18);
  });

  it("P7b: coins spawn in the open away from players and are picked up for points", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    game._spawnGuards(6);
    const dgc = game._dgc("p1");
    dgc.x = 2.5;
    dgc.y = 2.5;
    game.coinRng = seededRng(5);
    game._spawnCoins();
    expect(game.coins.length).toBe(6);
    for (const c of game.coins) {
      expect(isWalkable(Math.floor(c.x), Math.floor(c.y))).toBe(true);
      expect(Math.hypot(c.x - dgc.x, c.y - dgc.y)).toBeGreaterThanOrEqual(5);
      for (const o of game.coins) {
        if (o !== c) expect(Math.hypot(c.x - o.x, c.y - o.y)).toBeGreaterThanOrEqual(4);
      }
    }

    const coin = game.coins[0];
    const { id, x, y } = coin;
    dgc.x = x + 0.3;
    dgc.y = y;
    game._checkCoinPickups();
    expect(dgc.coins).toBe(1);
    expect(coin.id).not.toBe(id);
    expect(Math.hypot(coin.x - dgc.x, coin.y - dgc.y)).toBeGreaterThanOrEqual(5);
    expect(room.broadcast).toHaveBeenCalledWith(
      "dgc_coins",
      expect.objectContaining({ grab: { id, x, y, playerId: "p1", points: COIN_POINTS } }),
    );
    // Standing on the old spot again picks nothing up.
    game._checkCoinPickups();
    expect(dgc.coins).toBe(1);
  });

  it("P7b: coin placement is seeded", () => {
    const place = () => {
      const room = createRoomStub(["p1"]);
      const game = makeGame(room);
      game._spawnGuards(6);
      game._dgc("p1").x = 2.5;
      game._dgc("p1").y = 2.5;
      game.coinRng = seededRng(77);
      game._spawnCoins();
      return game.coins.map((c: { x: number; y: number }) => `${c.x},${c.y}`);
    };
    expect(place()).toEqual(place());
  });

  it("sendRoundStateSync sends the coin layout mid-round", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    game._tick = vi.fn();
    const round = game.runRound(1);
    expect(room.broadcast).toHaveBeenCalledWith("dgc_coins", expect.objectContaining({ round: 1, start: true }));
    const client = { sessionId: "tv", send: vi.fn() };
    game.sendRoundStateSync(client);
    expect(client.send).toHaveBeenCalledWith("dgc_coins", expect.objectContaining({ coins: expect.any(Array) }));
    expect(client.send.mock.calls[0][1].coins.length).toBeGreaterThan(0);
    game._endRound();
    await round;
  });

  it("P4/P5: each player gets a stable map colour that survives a reconnect", async () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = makeGame(room);
    await game.onLoad();
    expect(["p1", "p2", "p3"].map((id) => room.state.dgcPlayers.get(id).colorIndex)).toEqual([0, 1, 2]);
    game.onPlayerReconnected("p2", "p2b");
    expect(room.state.dgcPlayers.get("p2b").colorIndex).toBe(1);
    // A late arrival takes the lowest free colour.
    room.state.dgcPlayers.delete("p1");
    expect(game._dgc("late").colorIndex).toBe(0);
  });

  it("P9: elimination lasts one round — every free-for-all round starts everyone in play", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = makeGame(room);
    game._tick = vi.fn();
    room.state.players.get("p1").isEliminated = true;
    game._dgc("p1").timesCaught = 3;
    const round = game.runRound(2);
    expect(room.state.players.get("p1").isEliminated).toBe(false);
    expect(room.state.dgcPlayers.get("p1").timesCaught).toBe(0);
    expect(room.state.dgcPlayers.get("p1").x).toBeGreaterThan(0);
    game._endRound();
    await round;
  });

  it("bracket wave: players outside the wave's heats are benched", () => {
    const room = createRoomStub(["p1", "p2", "champ"]);
    const game = makeGame(room);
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
    game.tickCount = 200;
    game.connectedTicks.set("champ", 200);
    game.connectedTicks.set("p1", 200);
    game.survivalTicks.set("p1", 200);
    game.scoreRound(2);
    expect(room.state.players.get("champ").score).toBe(0);
    expect(room.state.players.get("p1").score).toBe(20 + CLEAN_ROUND_BONUS);

    // Reconnect keeps the participant set in step.
    game.onPlayerReconnected("p1", "p1b");
    expect(game.waveParticipants.has("p1b")).toBe(true);
    expect(game.waveParticipants.has("p1")).toBe(false);
    return round.then(() => game.teardown());
  });

  it("bracket wave: knocked-out players stay out (no round-scoped reset)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "out"]);
    const game = makeGame(room);
    game._tick = vi.fn();
    game.waveParticipants = new Set(["p1", "p2"]);
    room.state.players.get("out").isEliminated = true;
    const round = game.runRound(2);
    expect(room.state.players.get("out").isEliminated).toBe(true);
    game._endRound();
    await round;
  });

  it("GX-05/P16: a practice-round result shows at its round end, then never carries into round 1", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    room.state.isPracticeRound = true;
    const game = makeGame(room);
    game._tick = vi.fn();
    const practice = game.runRound(1);
    room.state.players.get("p1").isEliminated = true;
    room.state.dgcPlayers.get("p1").timesCaught = 3;
    game.caughtThisRound.set("p1", 3);
    game._endRound();
    await practice;
    // Still visible on the practice round-end screen ("You were caught!").
    expect(room.state.players.get("p1").isEliminated).toBe(true);
    expect(room.broadcast).toHaveBeenCalledWith("dgc_round_over", expect.objectContaining({ practice: true }));

    room.state.isPracticeRound = false;
    const round1 = game.runRound(1);
    expect(room.state.players.get("p1").isEliminated).toBe(false);
    expect(room.state.dgcPlayers.get("p1").timesCaught).toBe(0);
    expect(game.caughtThisRound.size).toBe(0);
    game._endRound();
    await round1;
    game.teardown();
  });

  it("P16: adaptive difficulty only counts players who played the round", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = makeGame(room);
    game.tickCount = 100;
    // Two present players, both caught; two absent ones never caught.
    for (const id of ["p1", "p2"]) {
      game.connectedTicks.set(id, 100);
      game.caughtThisRound.set(id, 1);
    }
    room.state.players.get("p3").isConnected = false;
    room.state.players.get("p4").isConnected = false;
    game.guardSpeed = 2.3;
    game.scoreRound(1);
    expect(game.guardSpeed).toBeLessThan(2.3); // a hard round, not an easy one
  });

  it("P3: needs a TV", () => {
    expect((DontGetCaughtGame as unknown as { requiresTV: boolean }).requiresTV).toBe(true);
  });

  it("GX-11: a catch notifies only the caught phone; elimination is state-only", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = makeGame(room);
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

  it("GX-08: reconnect migrates connected-time, survival and exposure tracking", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    game.connectedTicks.set("p1", 40);
    game.survivalTicks.set("p1", 30);
    game.exposure.set("p1", 500);
    game.onPlayerReconnected("p1", "p1b");
    expect(game.connectedTicks.get("p1b")).toBe(40);
    expect(game.survivalTicks.get("p1b")).toBe(30);
    expect(game.exposure.get("p1b")).toBe(500);
    expect(game.connectedTicks.has("p1")).toBe(false);
  });

  it("GX-01: non-object input is ignored", () => {
    const room = createRoomStub(["p1"]);
    const game = makeGame(room);
    const client = room.clients[0];
    expect(() => game.handleInput(client, null)).not.toThrow();
    expect(() => game.handleInput(client, { action: "move", dx: "1", dy: 2 })).not.toThrow();
    expect(() => game.handleInput(client, { action: "move", dx: Infinity, dy: 2 })).not.toThrow();
    expect(game.moveIntents.size).toBe(0);
  });
});

describe("DontGetCaughtGame: a player back after a drop (RES-02)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const NAMES = ["Alex", "Blair", "Casey", "Drew"];

  async function loadedGame(matchMode: "1v1_bracket" | "ffa") {
    const env = createReturningPlayerRoom("DGCB");
    NAMES.forEach((name, i) => env.join(`p${i + 1}`, name));
    env.state.gameConfig.matchMode = matchMode;
    env.state.gameConfig.timeLimitSecs = 2;
    env.state.gameConfig.practiceRoundEnabled = false;
    const game = env.startGame(makeGame(env.room));
    await game.onLoad();
    return { ...env, game };
  }

  it("bracket: plays the heat not yet played that is theirs again, in their own colour", async () => {
    vi.useFakeTimers();
    const env = await loadedGame("1v1_bracket");
    const { game, state } = env;
    const bracket = state.bracket;
    void game.runRounds();

    // Wave 1 plays out; then a finalist drops out past the grace and comes back.
    for (let i = 0; i < 200 && !bracket.rounds[0]!.heats.every((h) => h.status === "complete"); i++) {
      await vi.advanceTimersByTimeAsync(250);
    }
    const next = bracket.rounds[1]!.heats.find((h) => h.playerIds.some(Boolean))!;
    expect(next.status).toBe("pending");
    const leaver = next.playerIds.find(Boolean)!;
    const name = state.players.get(leaver)!.name;
    const color = state.dgcPlayers.get(leaver)!.colorIndex;
    env.dropPastGrace(leaver);
    env.join("back", name);
    const back = state.players.get("back")!;
    expect([...next.playerIds]).toContain("back");
    expect(back.sittingOut).toBe(true);
    const handleInput = vi.spyOn(game, "handleInput");
    env.input("back", { action: "move", dx: 1, dy: 0 });
    expect(handleInput).not.toHaveBeenCalled();

    // Their wave: they are in it, on the map in their colour, and can move.
    for (let i = 0; i < 200 && !game.waveParticipants?.has("back"); i++) {
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(game.waveParticipants?.has("back")).toBe(true);
    expect(back.sittingOut).toBe(false);
    expect(state.dgcPlayers.get("back")).toMatchObject({ colorIndex: color });
    expect(state.dgcPlayers.get("back")!.x).toBeGreaterThan(0);
    env.input("back", { action: "move", dx: 1, dy: 0 });
    expect(game.moveIntents.has("back")).toBe(true);
    game.teardown();
  });

  it("keeps their map colour even when a lower one is free", async () => {
    const env = await loadedGame("ffa");
    const { game, state } = env;
    env.state.phase = "in_round";
    const color = state.dgcPlayers.get("p3")!.colorIndex;
    expect(state.dgcPlayers.get("p1")!.colorIndex).toBeLessThan(color);

    env.dropPastGrace("p1");
    env.dropPastGrace("p3");
    env.join("p3b", "Casey");
    expect(game._dgc("p3b").colorIndex).toBe(color);
    // A new player (not a returner) still takes the lowest free colour.
    expect(game._dgc("someone-new").colorIndex).toBe(0);
  });
});
