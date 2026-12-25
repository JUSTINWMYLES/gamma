import { afterEach, describe, expect, it, vi } from "vitest";
import EscapeMazeGame, {
  DEFAULT_TIME_LIMIT_SECS,
  MOVE_DEBOUNCE_MS,
  RECAP_MS,
  escapePoints,
  stuckPoints,
} from "../src/games/registry-04-escape-maze";
import {
  DECENT_MOVES_PER_SEC,
  FOG_VISION_STEPS,
  TILE_WALL,
  bfs,
  exploreBudget,
  exploreMoves,
  findPath,
  fogMazeParams,
  generateFogMaze,
  generateMaze,
  mazeParams,
  roundDifficulty,
  roundVariant,
  routeBudget,
  visibleTiles,
} from "../src/games/registry-04-escape-maze/mazeGen";
import { ACTIVE_WAIT_TOLERANCE_MS } from "../src/config";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    x: 0,
    y: 0,
    micPermission: "granted",
    motionPermission: "granted",
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2"], gameMode: "individual" | "team" = "individual") {
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, `Player ${index + 1}`)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-04-escape-maze",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 2,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "ffa",
        gameMode,
      },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function getBroadcastPayload(room: ReturnType<typeof createRoomStub>, type: string) {
  return room.broadcast.mock.calls.find(([messageType]: [string]) => messageType === type)?.[1];
}

function getBroadcastPayloads(room: ReturnType<typeof createRoomStub>, type: string) {
  return room.broadcast.mock.calls
    .filter(([messageType]: [string]) => messageType === type)
    .map(([, payload]: [string, unknown]) => payload);
}

function getLastBroadcastPayload(room: ReturnType<typeof createRoomStub>, type: string) {
  return getBroadcastPayloads(room, type).at(-1);
}

function countBroadcasts(room: ReturnType<typeof createRoomStub>, type: string) {
  return getBroadcastPayloads(room, type).length;
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

function sentPayloads(client: any, type: string) {
  return client.send.mock.calls.filter(([t]: [string]) => t === type).map(([, p]: [string, any]) => p);
}

type Point = { x: number; y: number };

function directionBetween(from: Point, to: Point): "up" | "down" | "left" | "right" {
  if (to.x > from.x) return "right";
  if (to.x < from.x) return "left";
  if (to.y > from.y) return "down";
  return "up";
}

/** The game's shortest route from its start to its exit. */
function routeOf(game: any): Point[] {
  return findPath(game.mazeTiles, game.mapW, game.mapH, game.startPos, game.exitPos);
}

function getFirstWalkableMove(game: any) {
  const next = routeOf(game)[1];
  if (!next) throw new Error("Expected generated maze path to have a next step");
  return { direction: directionBetween(game.startPos, next), x: next.x, y: next.y };
}

/** A move from the start that runs into a wall, if the start has one. */
function getWallMove(game: any) {
  for (const direction of ["up", "down", "left", "right"] as const) {
    const dx = direction === "left" ? -1 : direction === "right" ? 1 : 0;
    const dy = direction === "up" ? -1 : direction === "down" ? 1 : 0;
    const x = game.startPos.x + dx;
    const y = game.startPos.y + dy;
    if (x < 0 || y < 0 || x >= game.mapW || y >= game.mapH) continue;
    if (game.mazeTiles[y * game.mapW + x] === TILE_WALL) return direction;
  }
  throw new Error("start tile has no wall next to it");
}

/** End the race and let the recap run out so `runRound` resolves. */
async function finishRound(game: any, round: Promise<unknown>) {
  game._endRound();
  await vi.advanceTimersByTimeAsync(RECAP_MS);
  await round;
}

/** Walk a player along the shortest route, one move per `stepMs`. */
async function walkToExit(game: any, room: any, playerId: string, stepMs: number) {
  const route = routeOf(game);
  for (let i = 1; i < route.length; i++) {
    await vi.advanceTimersByTimeAsync(stepMs);
    game.handleInput(getClient(room, playerId), { action: "move", direction: directionBetween(route[i - 1], route[i]) });
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("EscapeMazeGame round lifecycle", () => {
  it("resets round counters and ignores stale prior-round timeouts", async () => {
    vi.useFakeTimers();

    const room = createRoomStub();
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;

    const firstRound = game.runRound(1);
    await Promise.resolve();

    game._playerEscaped("p1");
    expect(game.finishCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await finishRound(game, firstRound);

    let secondRoundResolved = false;
    const secondRound = game.runRound(2).then(() => {
      secondRoundResolved = true;
    });
    await Promise.resolve();

    expect(game.finishCount).toBe(0);
    expect(game.playerPositions.get("p1")).toMatchObject({
      x: game.startPos.x,
      y: game.startPos.y,
      escaped: false,
      escapeOrder: 0,
    });
    expect(game.teams).toEqual([]);

    // The 60 s race, then the recap; the first round's timers never fire.
    await vi.advanceTimersByTimeAsync(59_100);
    expect(secondRoundResolved).toBe(false);
    expect(game.roundLive).toBe(true);

    await vi.advanceTimersByTimeAsync(900);
    expect(game.roundLive).toBe(false);
    expect(secondRoundResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(RECAP_MS);
    expect(secondRoundResolved).toBe(true);

    await secondRound;
  });

  it("uses seeded team shuffling instead of Math.random", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockImplementation(() => {
      throw new Error("Math.random should not be used by EscapeMazeGame");
    });

    const playerIds = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const roomA = createRoomStub(playerIds, "team");
    const roomB = createRoomStub(playerIds, "team");

    const gameA = new EscapeMazeGame(roomA) as any;
    gameA.gameMode = "team";
    gameA.mazeSeed = 9_001;

    const roundA = gameA.runRound(1);
    await Promise.resolve();
    const teamsA = getBroadcastPayload(roomA, "maze_teams");
    const tilesA = [...gameA.mazeTiles];
    await finishRound(gameA, roundA);

    const gameB = new EscapeMazeGame(roomB) as any;
    gameB.gameMode = "team";
    gameB.mazeSeed = 9_001;

    const roundB = gameB.runRound(1);
    await Promise.resolve();
    const teamsB = getBroadcastPayload(roomB, "maze_teams");
    expect(gameB.mazeTiles).toEqual(tilesA);
    await finishRound(gameB, roundB);

    expect(teamsA).toBeDefined();
    expect(teamsA).toEqual(teamsB);
  });
});

describe("EscapeMazeGame metadata (P2 / P9 / P13)", () => {
  it("needs a TV, has no bracket mode and defaults to a 60 s round", () => {
    expect(EscapeMazeGame.requiresTV).toBe(true);
    expect(EscapeMazeGame.supportsBracket).toBe(false);
    expect(EscapeMazeGame.bracketCapable).toBe(false);
    expect(EscapeMazeGame.defaultTimeLimitSecs).toBe(60);
    expect(DEFAULT_TIME_LIMIT_SECS).toBe(60);
    const proto = EscapeMazeGame.prototype as any;
    expect(proto._runBracketPracticeRound).toBeUndefined();
    expect(proto._pickHeatAdvancers).toBeUndefined();
  });

  it("honours the lobby time limit and mirrors it to roundDurationSecs (P13)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    room.state.gameConfig.timeLimitSecs = 30;
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 11;

    let resolved = false;
    const round = game.runRound(1).then(() => { resolved = true; });
    await Promise.resolve();
    expect(room.state.roundDurationSecs).toBe(30);
    expect(getBroadcastPayload(room, "maze_timer")).toBeUndefined();

    await vi.advanceTimersByTimeAsync(250);
    expect(getLastBroadcastPayload(room, "maze_timer").timeRemaining).toBeLessThanOrEqual(30_000);
    expect(getLastBroadcastPayload(room, "maze_timer").timeRemaining).toBeGreaterThan(29_000);

    await vi.advanceTimersByTimeAsync(29_750);
    expect(game.roundLive).toBe(false);
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    expect(resolved).toBe(true);
    await round;
  });
});

describe("EscapeMazeGame maze generation (P3 / P6)", () => {
  it("grows the maze each classic round (10×7 cells first, 14×10 last), then plays the fog round", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    room.state.gameConfig.roundCount = 4;
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 321;

    const sizes: Array<[number, number]> = [];
    const variants: string[] = [];
    for (let r = 1; r <= 4; r++) {
      const round = game.runRound(r);
      await Promise.resolve();
      sizes.push([game.mapW, game.mapH]);
      variants.push(getLastBroadcastPayload(room, "maze_generated").variant);
      expect(room.state.mapWidth).toBe(game.mapW);
      expect(JSON.parse(room.state.mapTiles)).toHaveLength(game.mapW * game.mapH);
      await finishRound(game, round);
    }
    expect(sizes).toEqual([[21, 15], [25, 19], [29, 21], [23, 17]]);
    expect(variants).toEqual(["classic", "classic", "classic", "fog"]);
  });

  it("plays the practice round on the smallest maze", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    room.state.gameConfig.roundCount = 5;
    room.state.isPracticeRound = true;
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 5;
    const round = game.runRound(1);
    await Promise.resolve();
    expect([game.mapW, game.mapH]).toEqual([21, 15]);
    await finishRound(game, round);
  });

  it("puts start and exit in opposite corners, varying with the seed", () => {
    const params = mazeParams(1, 60, "individual");
    const starts = new Set<string>();
    for (let seed = 1; seed <= 40; seed++) {
      const maze = generateMaze(params, seed * 7_919);
      const corners = [1, maze.width - 2];
      const rows = [1, maze.height - 2];
      expect(corners).toContain(maze.start.x);
      expect(rows).toContain(maze.start.y);
      expect(maze.exit).toEqual({ x: maze.width - 1 - maze.start.x, y: maze.height - 1 - maze.start.y });
      starts.add(`${maze.start.x},${maze.start.y}`);
    }
    expect(starts.size).toBeGreaterThanOrEqual(3);
  });

  it("only opens walls between two corridors — never a tunnel through rock", () => {
    for (const difficulty of [0, 0.5, 1]) {
      for (let seed = 1; seed <= 30; seed++) {
        const maze = generateMaze(mazeParams(difficulty, 60, "individual"), seed * 104_729);
        for (let y = 0; y < maze.height; y++) {
          for (let x = 0; x < maze.width; x++) {
            const tile = maze.tiles[y * maze.width + x];
            const border = x === 0 || y === 0 || x === maze.width - 1 || y === maze.height - 1;
            // Borders and the even/even "pillars" between cells always stay
            // solid; only cell centres and the single walls between them open.
            if (border || (x % 2 === 0 && y % 2 === 0)) expect(tile).toBe(TILE_WALL);
          }
        }
      }
    }
  });

  it("keeps the puzzle: the final maze's route winds well beyond the straight line", () => {
    const params = mazeParams(1, 60, "individual");
    const ratios: number[] = [];
    for (let seed = 1; seed <= 60; seed++) {
      const maze = generateMaze(params, seed * 7_919 + 13);
      const straight = Math.abs(maze.start.x - maze.exit.x) + Math.abs(maze.start.y - maze.exit.y);
      expect(maze.routeLength).toBeGreaterThan(straight);
      ratios.push(maze.routeLength / straight);
    }
    ratios.sort((a, b) => a - b);
    // The old generator's median was 48 moves for a 44-move straight line.
    expect(ratios[Math.floor(ratios.length / 2)]).toBeGreaterThanOrEqual(1.8);
    expect(ratios[0]).toBeGreaterThanOrEqual(1.15);
  });

  it("is deterministic per seed", () => {
    const params = mazeParams(0.5, 60, "individual");
    expect(generateMaze(params, 77)).toEqual(generateMaze(params, 77));
    expect(generateMaze(params, 77).tiles).not.toEqual(generateMaze(params, 78).tiles);
  });

  it("scales difficulty from 0 (first / practice) to 1 (last classic round); one round plays the middle", () => {
    expect(roundDifficulty(1, 2, false)).toBe(0);
    expect(roundDifficulty(1, 3, false)).toBe(0);
    expect(roundDifficulty(2, 3, false)).toBe(1);
    expect(roundDifficulty(1, 4, false)).toBe(0);
    expect(roundDifficulty(2, 4, false)).toBe(0.5);
    expect(roundDifficulty(3, 4, false)).toBe(1);
    expect(roundDifficulty(1, 1, false)).toBe(0.5);
    expect(roundDifficulty(3, 3, true)).toBe(0);
  });

  it("rotates the fog round in as the final round of a 2+ round game (never practice or one-round games)", () => {
    expect(roundVariant(1, 1, false)).toBe("classic");
    expect(roundVariant(1, 2, false)).toBe("classic");
    expect(roundVariant(2, 2, false)).toBe("fog");
    expect(roundVariant(4, 5, false)).toBe("classic");
    expect(roundVariant(5, 5, false)).toBe("fog");
    expect(roundVariant(1, 2, true)).toBe("classic");
  });
});

describe("EscapeMazeGame — the biggest maze is beatable in 60 s", () => {
  it("keeps every final-round route within what a decent player covers in half the clock", () => {
    const budget = routeBudget(60, "individual");
    // 4 moves/s for half of 60 s.
    expect(budget).toBe(120);
    const params = mazeParams(roundDifficulty(4, 5, false), 60, "individual");
    expect([params.cellsW, params.cellsH]).toEqual([14, 10]);
    for (let seed = 1; seed <= 200; seed++) {
      const maze = generateMaze(params, seed * 2_654_435 + 1);
      expect(maze.routeLength).toBeGreaterThan(0);
      expect(maze.routeLength).toBeLessThanOrEqual(budget);
      // At the decent pace the shortest route takes at most half the round…
      expect((maze.routeLength / DECENT_MOVES_PER_SEC.individual) * 1000).toBeLessThanOrEqual(30_000);
      // …and at the server's move cap (one per 100 ms) at most a fifth.
      expect(maze.routeLength * MOVE_DEBOUNCE_MS).toBeLessThanOrEqual(12_000);
    }
  });

  it("keeps team mazes within a team's slower, shouted pace", () => {
    const budget = routeBudget(60, "team");
    expect(budget).toBe(60);
    const params = mazeParams(1, 60, "team");
    for (let seed = 1; seed <= 100; seed++) {
      expect(generateMaze(params, seed * 31 + 7).routeLength).toBeLessThanOrEqual(budget);
    }
  });

  it("a bot walking the biggest maze at 4 moves/s escapes with time to spare", async () => {
    vi.useFakeTimers();
    for (const seed of [1, 99, 4_242, 77_777]) {
      const room = createRoomStub(["p1"]);
      room.state.gameConfig.roundCount = 3;
      const game = new EscapeMazeGame(room) as any;
      game.mazeSeed = seed;
      // Round 2 of 3 is the last classic round (round 3 is the fog round).
      const round = game.runRound(2);
      await Promise.resolve();
      expect(game.mapW).toBe(29);

      await walkToExit(game, room, "p1", 250);
      const escaped = sentPayloads(getClient(room, "p1"), "maze_you_escaped")[0];
      expect(escaped).toBeDefined();
      expect(escaped.timeMs).toBeLessThanOrEqual(30_000);

      await vi.advanceTimersByTimeAsync(RECAP_MS);
      await round;
    }
  });
});

describe("EscapeMazeGame position sync", () => {
  it("does not rebroadcast unchanged maze_positions on every idle sync tick", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;

    const roundPromise = game.runRound(1);
    await Promise.resolve();

    expect(countBroadcasts(room, "maze_positions")).toBe(1);

    await vi.advanceTimersByTimeAsync(800);

    expect(countBroadcasts(room, "maze_positions")).toBe(1);

    await finishRound(game, roundPromise);
  });

  it("rebroadcasts unchanged maze_positions on the heartbeat", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;

    const roundPromise = game.runRound(1);
    await Promise.resolve();

    expect(countBroadcasts(room, "maze_positions")).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(countBroadcasts(room, "maze_positions")).toBe(2);

    await finishRound(game, roundPromise);
  });

  it("broadcasts updated positions (with the runner colour) on the next 100 ms tick after a move", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;
    await game.onLoad();

    const roundPromise = game.runRound(1);
    await Promise.resolve();

    const client = getClient(room, "p1");
    const nextMove = getFirstWalkableMove(game);

    game.handleInput(client, {
      action: "move",
      direction: nextMove.direction,
    });

    expect(countBroadcasts(room, "maze_positions")).toBe(1);

    await vi.advanceTimersByTimeAsync(100);

    expect(countBroadcasts(room, "maze_positions")).toBe(2);
    expect(getLastBroadcastPayload(room, "maze_positions")).toEqual({
      positions: [expect.objectContaining({
        id: "p1",
        x: nextMove.x,
        y: nextMove.y,
        escaped: false,
        color: 0,
      })],
    });

    await finishRound(game, roundPromise);
  });

  it("forces a final maze_positions broadcast with escaped state before teardown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;

    const roundPromise = game.runRound(1);
    await Promise.resolve();

    game._playerEscaped("p1");
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await roundPromise;

    expect(countBroadcasts(room, "maze_positions")).toBe(2);
    expect(getLastBroadcastPayload(room, "maze_positions")).toEqual({
      positions: [expect.objectContaining({
        id: "p1",
        escaped: true,
      })],
    });
  });

  it("forces a final maze_team_positions broadcast with escaped state before teardown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));

    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 4_242;

    const roundPromise = game.runRound(1);
    await Promise.resolve();

    expect(countBroadcasts(room, "maze_team_positions")).toBe(1);

    game._teamEscaped(game.teams[0]);
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await roundPromise;

    expect(countBroadcasts(room, "maze_team_positions")).toBe(2);
    expect(getLastBroadcastPayload(room, "maze_team_positions")).toEqual({
      teams: [expect.objectContaining({
        teamId: 0,
        escaped: true,
      })],
    });
  });
});

describe("EscapeMazeGame runner colours (P1)", () => {
  it("assigns colours in join order and keeps them across a reconnect", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 8;
    await game.onLoad();

    const round = game.runRound(1);
    await Promise.resolve();
    const before = getLastBroadcastPayload(room, "maze_positions").positions;
    expect(before.map((p: any) => [p.id, p.color])).toEqual([["p1", 0], ["p2", 1], ["p3", 2]]);

    // p1 refreshes: GammaRoom re-keys the slot (it moves to the end of the
    // players map), then tells the game.
    const slot = room.state.players.get("p1");
    room.state.players.delete("p1");
    slot.id = "p1b";
    room.state.players.set("p1b", slot);
    room.clients.push({ sessionId: "p1b", send: vi.fn() });
    game.onPlayerReconnected("p1", "p1b");

    await vi.advanceTimersByTimeAsync(1_000);
    const after = getLastBroadcastPayload(room, "maze_positions").positions;
    expect(after.find((p: any) => p.id === "p1b").color).toBe(0);
    expect(after.find((p: any) => p.id === "p2").color).toBe(1);

    await finishRound(game, round);
  });

  it("gives a newcomer the lowest free colour", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new EscapeMazeGame(room) as any;
    await game.onLoad();
    // p1's slot is released when the reconnect grace runs out.
    game.onPlayerDropped("p1");
    room.state.players.set("p9", createPlayer("p9", "Late"));
    expect(game._colorSlot("p9")).toBe(0);
    expect(game._colorSlot("p2")).toBe(1);
  });
});

describe("EscapeMazeGame scoring (P15)", () => {
  it("every escape outscores every non-escape", () => {
    const worstEscape = escapePoints(16, 60_000, 60);
    const bestStuck = stuckPoints(1, 120);
    expect(worstEscape).toBeGreaterThan(bestStuck);
    expect(escapePoints(1, 10_000, 60)).toBe(100 + 1000 + 250);
    expect(escapePoints(20, 0, 60)).toBe(100 + 10 + 300);
  });

  it("pays for progress by maze distance: never moving is the 25-point floor", () => {
    expect(stuckPoints(80, 80)).toBe(25);
    expect(stuckPoints(40, 80)).toBe(25 + 37);
    expect(stuckPoints(2, 80)).toBeGreaterThan(stuckPoints(40, 80));
    // Walking away from the exit doesn't go negative.
    expect(stuckPoints(95, 80)).toBe(25);
  });

  it("banks the recap's points: escapers by order + time, the rest by progress", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 1_234;
    await game.onLoad();
    const round = game.runRound(1);
    await Promise.resolve();

    // p1 walks to the exit; p2 takes a few right steps; p3 stays put.
    await walkToExit(game, room, "p1", 150);
    const route = routeOf(game);
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(150);
      game.handleInput(getClient(room, "p2"), { action: "move", direction: directionBetween(route[i - 1], route[i]) });
    }

    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.roundLive).toBe(false);
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;
    game.scoreRound(1);

    const p1 = room.state.players.get("p1").score;
    const p2 = room.state.players.get("p2").score;
    const p3 = room.state.players.get("p3").score;
    expect(p1).toBeGreaterThan(1100);
    expect(p2).toBeGreaterThan(25);
    expect(p2).toBeLessThan(100);
    expect(p3).toBe(25);

    const phone2 = sentPayloads(getClient(room, "p2"), "maze_round_over")[0];
    expect(phone2).toMatchObject({ escaped: false, tilesFromExit: route.length - 4, points: p2, reason: "time" });
  });
});

describe("EscapeMazeGame recap (P12 / V6)", () => {
  it("sends the TV every trail and the fastest escape, the phones their own result, and closes input", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const tv = (() => {
      room.clients.push({ sessionId: "tv", send: vi.fn() });
      room.getViewScreenSessionIds = () => new Set(["tv"]);
      return getClient(room, "tv");
    })();
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 2_024;
    await game.onLoad();
    const round = game.runRound(1);
    await Promise.resolve();
    const roundStart = Date.now();

    await walkToExit(game, room, "p2", 120);
    const route = routeOf(game);
    // Run the clock out, stopping inside the recap.
    await vi.advanceTimersByTimeAsync(roundStart + 60_000 - Date.now() + 10);
    expect(game.roundLive).toBe(false);
    expect(game.recap).not.toBeNull();

    const display = sentPayloads(tv, "maze_round_over")[0];
    expect(display).toMatchObject({ mode: "individual", reason: "time", practice: false });
    expect(display.fastest).toMatchObject({ name: "Player 2", color: 1 });
    const p2Runner = display.runners.find((r: any) => r.id === "p2");
    expect(p2Runner.trail).toHaveLength(route.length);
    expect(p2Runner.trail[0]).toBe(game.startPos.y * game.mapW + game.startPos.x);
    expect(display.runners.find((r: any) => r.id === "p1")).toMatchObject({
      escaped: false,
      tilesFromExit: route.length - 1,
      trail: [game.startPos.y * game.mapW + game.startPos.x],
    });

    const phone1 = sentPayloads(getClient(room, "p1"), "maze_round_over")[0];
    expect(phone1).toMatchObject({ escaped: false, tilesFromExit: route.length - 1, points: 25, fastest: { name: "Player 2" } });
    expect(sentPayloads(getClient(room, "p1"), "maze_round_over")).toHaveLength(1);

    // Moves during the recap are ignored.
    const move = getFirstWalkableMove(game);
    game.handleInput(getClient(room, "p1"), { action: "move", direction: move.direction });
    expect(game.playerPositions.get("p1")).toMatchObject({ x: game.startPos.x, y: game.startPos.y });

    // A phone that refreshes during the recap gets the recap back.
    const phone = getClient(room, "p1");
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(phone.send).toHaveBeenLastCalledWith("maze_round_over", expect.objectContaining({ tilesFromExit: route.length - 1 }));

    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;
    expect(game.recap).toBeNull();
  });

  it("ends early with reason 'escaped' when everyone is out, and marks practice points as zero", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    room.state.isPracticeRound = true;
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 3;
    const round = game.runRound(1);
    await Promise.resolve();
    await walkToExit(game, room, "p1", 110);
    await vi.advanceTimersByTimeAsync(1);
    expect(game.roundLive).toBe(false);
    const phone = sentPayloads(getClient(room, "p1"), "maze_round_over")[0];
    expect(phone).toMatchObject({ reason: "escaped", escaped: true, order: 1, practice: true, points: 0 });
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;
  });
});

describe("EscapeMazeGame — runners who left", () => {
  it("doesn't hold the round open for a runner who disconnected a while ago", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 42;
    const round = game.runRound(1);
    await Promise.resolve();

    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = Date.now();

    game._playerEscaped("p1");
    // p2 might just be refreshing, or have switched apps for a moment: still
    // racing for the 15 s wait tolerance (it used to be cut off after 8 s)…
    expect(game.roundLive).toBe(true);
    await vi.advanceTimersByTimeAsync(ACTIVE_WAIT_TOLERANCE_MS - 1_000);
    expect(game.roundLive).toBe(true);
    // …but not for the rest of the clock.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(game.roundLive).toBe(false);

    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;
  });

  it("a runner back within the tolerance can still finish the race", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 44;
    const round = game.runRound(1);
    await Promise.resolve();
    game._playerEscaped("p1");
    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = Date.now();
    await vi.advanceTimersByTimeAsync(10_000); // a phone backgrounded for 10 s
    p2.isConnected = true;
    p2.disconnectedAt = 0;
    expect(game.roundLive).toBe(true);
    await walkToExit(game, room, "p2", 120);
    expect(game.playerPositions.get("p2")).toMatchObject({ escaped: true, escapeOrder: 2 });
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;
  });

  it("an escaper who is dropped keeps the escape: on the board, in the recap, and scored", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.creditPoints = vi.fn(() => true);
    const tv = addDisplay(room);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 45;
    await game.onLoad();
    const round = game.runRound(1);
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(10_000);
    game._playerEscaped("p1");
    const { escapeTimeMs } = game.playerPositions.get("p1");
    // p1 locks their phone; the grace runs out (GammaRoom: hook, then delete).
    room.state.players.get("p1").isConnected = false;
    game.onPlayerDropped("p1");
    room.state.players.delete("p1");
    room.clients = room.clients.filter((c: { sessionId: string }) => c.sessionId !== "p1");

    expect(game.roundLive).toBe(true); // p2 and p3 are still racing
    expect(game._positionsPayload().positions.find((p: any) => p.id === "p1")).toMatchObject({
      name: "Player 1",
      escaped: true,
      color: 0,
    });
    // A TV joining now still sees the escape in its log.
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(sentPayloads(tv, "maze_player_escaped")).toEqual([
      expect.objectContaining({ playerId: "p1", playerName: "Player 1", order: 1 }),
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    const display = sentPayloads(tv, "maze_round_over")[0];
    expect(display.fastest).toMatchObject({ name: "Player 1", color: 0 });
    expect(display.runners.find((r: any) => r.id === "p1")).toMatchObject({ escaped: true, order: 1 });
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;

    game.scoreRound(1);
    expect(room.creditPoints).toHaveBeenCalledWith("p1", escapePoints(1, escapeTimeMs, 60));

    // Next round: the departed runner is gone and its colour is free again.
    const next = game.runRound(2);
    await Promise.resolve();
    expect(game.playerPositions.has("p1")).toBe(false);
    expect(game.departedNames.size).toBe(0);
    room.state.players.set("p9", createPlayer("p9", "Late"));
    expect(game._colorSlot("p9")).toBe(0);
    await finishRound(game, next);
  });

  it("a team member dropped after the team escaped keeps the team's points", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    room.creditPoints = vi.fn(() => true);
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 46;
    const round = game.runRound(1);
    await Promise.resolve();

    const team = game.teams[0];
    game._teamEscaped(team);
    const gone = team.memberIds[0];
    const goneName = room.state.players.get(gone).name;
    game.onPlayerDropped(gone);
    room.state.players.delete(gone);
    expect(team.memberIds).toContain(gone);
    expect(game._teamEscapedPayload(team).memberNames).toContain(goneName);

    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;
    game.scoreRound(1);
    const teamPoints = game.roundPoints.get(team.memberIds[1]);
    expect(teamPoints).toBeGreaterThan(100);
    expect(room.creditPoints).toHaveBeenCalledWith(gone, teamPoints);
  });

  it("ends the race when the last runner still racing is dropped", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 43;
    const round = game.runRound(1);
    await Promise.resolve();
    game._playerEscaped("p1");
    expect(game.roundLive).toBe(true);
    game.onPlayerDropped("p2");
    expect(game.roundLive).toBe(false);
    await vi.advanceTimersByTimeAsync(RECAP_MS);
    await round;
  });
});

describe("team-mode fallback (2.8)", () => {
  it("stays in team mode when every active player has motion and count is a multiple of 4", async () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    const game = new EscapeMazeGame(room) as any;
    await game.onLoad();
    expect(game.gameMode).toBe("team");
    expect(room.state.resolvedGameMode).toBe("team");
  });

  it("falls back to individual when any active player lacks motion", async () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    room.state.players.get("p4").motionPermission = "denied";
    const game = new EscapeMazeGame(room) as any;
    await game.onLoad();
    expect(game.gameMode).toBe("individual");
    // M14: expose the resolved mode so instructions match what actually runs.
    expect(room.state.resolvedGameMode).toBe("individual");
  });

  it("falls back to individual when the motion-ready count is not a multiple of 4", async () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4", "p5", "p6"], "team");
    const game = new EscapeMazeGame(room) as any;
    await game.onLoad();
    expect(game.gameMode).toBe("individual");
  });

  it("ignores a leftover bracket matchMode (no bracket path any more)", async () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    room.state.gameConfig.matchMode = "1v1_bracket";
    const game = new EscapeMazeGame(room) as any;
    await game.onLoad();
    expect(game.gameMode).toBe("team");
    expect(room.state.bracket).toBeUndefined();
  });
});

// ── Audit fixes (G04-*, GX-*) ─────────────────────────────────────────────────

function addDisplay(room: ReturnType<typeof createRoomStub>) {
  room.clients.push({ sessionId: "tv", send: vi.fn() });
  room.getViewScreenSessionIds = () => new Set(["tv"]);
  return getClient(room, "tv");
}

function sentTypes(client: any): string[] {
  return client.send.mock.calls.map((call: unknown[]) => call[0] as string);
}

describe("EscapeMazeGame input validation (G04-3)", () => {
  it.each(["__proto__", "constructor", "toString", 5, null, { dx: 1 }])(
    "ignores direction %p without corrupting the position",
    async (direction) => {
      vi.useFakeTimers();
      const room = createRoomStub(["p1"]);
      const game = new EscapeMazeGame(room) as any;
      game.mazeSeed = 4_242;
      const round = game.runRound(1);
      await Promise.resolve();

      game.handleInput(getClient(room, "p1"), { action: "move", direction });
      expect(game.playerPositions.get("p1")).toMatchObject({ x: game.startPos.x, y: game.startPos.y });

      await finishRound(game, round);
    },
  );

  it("does not send the dead maze_move_ok confirmation (GX-11)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;
    const round = game.runRound(1);
    await Promise.resolve();

    const move = getFirstWalkableMove(game);
    game.handleInput(getClient(room, "p1"), { action: "move", direction: move.direction });
    expect(game.playerPositions.get("p1")).toMatchObject({ x: move.x, y: move.y });
    expect(sentTypes(getClient(room, "p1"))).not.toContain("maze_move_ok");

    await finishRound(game, round);
  });

  it("answers a move into a wall with maze_wall_bump and stays put", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;
    const round = game.runRound(1);
    await Promise.resolve();

    const direction = getWallMove(game);
    game.handleInput(getClient(room, "p1"), { action: "move", direction });
    expect(sentPayloads(getClient(room, "p1"), "maze_wall_bump")).toEqual([{ direction }]);
    expect(game.playerPositions.get("p1")).toMatchObject({ x: game.startPos.x, y: game.startPos.y });

    await finishRound(game, round);
  });
});

describe("EscapeMazeGame team leftovers (G04-2)", () => {
  it("puts every active player on a team when the count isn't a multiple of 4", async () => {
    vi.useFakeTimers();
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"]; // 8 → one dropped
    const room = createRoomStub(ids, "team");
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 77;

    const round = game.runRound(2);
    await Promise.resolve();

    const members = game.teams.flatMap((t: any) => t.memberIds).sort();
    expect(members).toEqual([...ids].sort());
    for (const team of game.teams) {
      const dirs = new Set(team.memberIds.map((id: string) => team.roles.get(id)));
      expect(dirs).toEqual(new Set(["up", "down", "left", "right"]));
    }
    for (const id of ids) {
      const role = getClient(room, id).send.mock.calls.find(([t]: [string]) => t === "maze_role")?.[1];
      expect(role).toMatchObject({ mode: "team", teamId: expect.any(Number) });
      expect(Array.isArray(role.teamMembers)).toBe(true);
      expect(role.teamId).toBeGreaterThanOrEqual(0);
    }

    await finishRound(game, round);
  });

  it("falls back to individual mode when fewer than 4 motion-ready players remain", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"], "team");
    room.state.resolvedGameMode = "team";
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 77;

    const round = game.runRound(2);
    await Promise.resolve();

    expect(game.gameMode).toBe("individual");
    expect(room.state.resolvedGameMode).toBe("individual");
    expect(game.playerPositions.size).toBe(3);
    const role = getClient(room, "p1").send.mock.calls.find(([t]: [string]) => t === "maze_role")?.[1];
    expect(role).toEqual({ mode: "individual", controlType: "dpad" });

    await finishRound(game, round);
  });

  it("a resync for a player without a team still carries a teamMembers array", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4", "p5"], "team");
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 77;
    const round = game.runRound(1);
    await Promise.resolve();

    // p5 gets eliminated/removed from teams (e.g. dropped then reclaimed late).
    game.onPlayerDropped("p5");
    const p5 = getClient(room, "p5");
    p5.send.mockClear();
    game.sendRoundStateSync(p5);
    const role = p5.send.mock.calls.find(([t]: [string]) => t === "maze_role")?.[1];
    expect(role).toEqual({ mode: "team", teamId: -1, direction: "", teamMembers: [] });

    await finishRound(game, round);
  });

  it("moves the shared runner on a teammate's shake and bumps on a wall", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 4_242;
    const round = game.runRound(1);
    await Promise.resolve();

    const team = game.teams[0];
    const move = getFirstWalkableMove(game);
    const mover = team.memberIds.find((id: string) => team.roles.get(id) === move.direction);
    game.handleInput(getClient(room, mover), { action: "shake" });
    expect(team.pos).toMatchObject({ x: move.x, y: move.y });
    expect(team.pos.trail).toHaveLength(2);

    await finishRound(game, round);
  });

  it("lets a teammate without motion push with the tap fallback (P7)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 4_242;
    const round = game.runRound(1);
    await Promise.resolve();

    const team = game.teams[0];
    const move = getFirstWalkableMove(game);
    const mover = team.memberIds.find((id: string) => team.roles.get(id) === move.direction);
    // Their sensor stopped reporting mid-game: the phone shows the tap button.
    room.state.players.get(mover).motionPermission = "denied";
    game.handleInput(getClient(room, mover), { action: "shake" });
    expect(team.pos).toMatchObject({ x: move.x, y: move.y });

    await finishRound(game, round);
  });
});

describe("EscapeMazeGame display sync (GX-02 / G04-1 / GX-11)", () => {
  it("does not fire the pre-mount maze_mode broadcast; the mode lives in resolvedGameMode", async () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    const game = new EscapeMazeGame(room) as any;
    await game.onLoad();
    expect(countBroadcasts(room, "maze_mode")).toBe(0);
    expect(room.state.resolvedGameMode).toBe("team");
  });

  it("sends a display the maze, roster, positions and escape log — but no phone role", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4"], "team");
    const tv = addDisplay(room);
    const game = new EscapeMazeGame(room) as any;
    game.gameMode = "team";
    game.mazeSeed = 4_242;
    const round = game.runRound(1);
    await Promise.resolve();

    game.sendRoundStateSync(tv);
    const types = sentTypes(tv);
    expect(types).toEqual(expect.arrayContaining([
      "maze_mode", "maze_generated", "maze_teams", "maze_timer", "maze_team_positions",
    ]));
    expect(types).not.toContain("maze_role");
    expect(types.indexOf("maze_generated")).toBeLessThan(types.indexOf("maze_teams"));

    await finishRound(game, round);
  });

  it("replays escapes to a display after maze_generated (idempotent) and restores an escaped phone", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const tv = addDisplay(room);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;
    await game.onLoad();
    const round = game.runRound(1);
    await Promise.resolve();

    game._playerEscaped("p2");
    game._playerEscaped("p1");

    game.sendRoundStateSync(tv);
    const types = sentTypes(tv);
    const escapes = tv.send.mock.calls
      .filter(([t]: [string]) => t === "maze_player_escaped")
      .map(([, payload]: [string, any]) => payload);
    expect(escapes.map((e: any) => e.playerId)).toEqual(["p2", "p1"]);
    expect(escapes.map((e: any) => e.color)).toEqual([1, 0]);
    expect(types.indexOf("maze_generated")).toBeLessThan(types.indexOf("maze_player_escaped"));

    const phone = getClient(room, "p2");
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(sentTypes(phone)).toContain("maze_role");
    expect(phone.send).toHaveBeenLastCalledWith("maze_you_escaped", expect.objectContaining({ order: 1 }));

    await finishRound(game, round);
  });
});

describe("EscapeMazeGame practice round (GX-05)", () => {
  it("uses a different maze for the practice round than for round 1", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;

    room.state.isPracticeRound = true;
    const practice = game.runRound(1);
    await Promise.resolve();
    const practiceTiles = [...game.mazeTiles];
    await finishRound(game, practice);

    room.state.isPracticeRound = false;
    const real = game.runRound(1);
    await Promise.resolve();
    expect(game.mazeTiles).not.toEqual(practiceTiles);
    await finishRound(game, real);
  });
});

// ── Fog round ("lights out") + map pieces ──────────────────────────────────────

function sortedNums(list: number[]): number[] {
  return [...list].sort((a, b) => a - b);
}

function maskIndices(mask: Uint8Array): number[] {
  const out: number[] = [];
  mask.forEach((v, i) => {
    if (v) out.push(i);
  });
  return out;
}

function fogGame(ids: string[] = ["p1", "p2"], mode: "individual" | "team" = "individual") {
  const room = createRoomStub(ids, mode);
  const tv = addDisplay(room);
  const game = new EscapeMazeGame(room) as any;
  if (mode === "team") game.gameMode = "team";
  game.mazeSeed = 4_242;
  return { room, tv, game };
}

function startView(game: any): number[] {
  return sortedNums(visibleTiles(game.mazeTiles, game.mapW, game.mapH, game.startPos.x, game.startPos.y, FOG_VISION_STEPS));
}

describe("EscapeMazeGame fog round (lights out)", () => {
  it("plays the final round in the fog and uncovers only the start area at first", async () => {
    vi.useFakeTimers();
    const { room, tv, game } = fogGame();
    const round = game.runRound(2); // round 2 of 2
    await Promise.resolve();

    expect(getLastBroadcastPayload(room, "maze_generated")).toMatchObject({ variant: "fog", vision: FOG_VISION_STEPS });
    const view = startView(game);
    expect(view.length).toBeGreaterThan(0);
    expect(view.length).toBeLessThan((game.mapW * game.mapH) / 3);

    // The TV gets the stitched map; each phone its own explored tiles.
    const reveals = sentPayloads(tv, "maze_reveal");
    expect(reveals).toHaveLength(1);
    expect(reveals[0].reset).toBe(false);
    expect(sortedNums(reveals[0].tiles)).toEqual(view);
    for (const id of ["p1", "p2"]) {
      const phone = getClient(room, id);
      expect(sentPayloads(phone, "maze_reveal")).toHaveLength(0);
      expect(sortedNums(sentPayloads(phone, "maze_seen")[0].tiles)).toEqual(view);
    }

    await finishRound(game, round);
  });

  it("classic rounds carry no fog", async () => {
    vi.useFakeTimers();
    const { room, tv, game } = fogGame();
    const round = game.runRound(1);
    await Promise.resolve();
    expect(getLastBroadcastPayload(room, "maze_generated")).toMatchObject({ variant: "classic", vision: 0 });
    await vi.advanceTimersByTimeAsync(500);
    expect(sentPayloads(tv, "maze_reveal")).toHaveLength(0);
    expect(sentPayloads(getClient(room, "p1"), "maze_seen")).toHaveLength(0);
    expect(game.playerPositions.get("p1").seen).toBeNull();
    await finishRound(game, round);
  });

  it("uncovers what a runner sees as it moves: on its own phone and the TV, not on the other phone", async () => {
    vi.useFakeTimers();
    const { room, tv, game } = fogGame();
    const round = game.runRound(2);
    await Promise.resolve();
    const before = startView(game);
    const p1 = getClient(room, "p1");
    const p2 = getClient(room, "p2");
    for (const c of [p1, p2, tv]) c.send.mockClear();

    const move = getFirstWalkableMove(game);
    game.handleInput(p1, { action: "move", direction: move.direction });
    await vi.advanceTimersByTimeAsync(100);

    const nowSees = visibleTiles(game.mazeTiles, game.mapW, game.mapH, move.x, move.y, FOG_VISION_STEPS);
    const fresh = sortedNums(nowSees.filter((t) => !before.includes(t)));
    expect(fresh.length).toBeGreaterThan(0);
    expect(sortedNums(sentPayloads(tv, "maze_reveal").flatMap((p: any) => p.tiles))).toEqual(fresh);
    expect(sortedNums(sentPayloads(p1, "maze_seen").flatMap((p: any) => p.tiles))).toEqual(fresh);
    expect(sentPayloads(p2, "maze_seen")).toHaveLength(0);
    expect(maskIndices(game.playerPositions.get("p2").seen)).toEqual(before);

    // p2 walking the same way uncovers nothing new for the TV, but its own map grows.
    for (const c of [p2, tv]) c.send.mockClear();
    game.handleInput(p2, { action: "move", direction: move.direction });
    await vi.advanceTimersByTimeAsync(100);
    expect(sentPayloads(tv, "maze_reveal")).toHaveLength(0);
    expect(sortedNums(sentPayloads(p2, "maze_seen").flatMap((p: any) => p.tiles))).toEqual(fresh);

    await finishRound(game, round);
  });

  it("replays the explored map as a snapshot to a phone or TV that (re)joins mid-round", async () => {
    vi.useFakeTimers();
    const { room, tv, game } = fogGame();
    const round = game.runRound(2);
    await Promise.resolve();
    const move = getFirstWalkableMove(game);
    game.handleInput(getClient(room, "p1"), { action: "move", direction: move.direction });
    await vi.advanceTimersByTimeAsync(100);

    const phone = getClient(room, "p1");
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(sentPayloads(phone, "maze_generated")[0]).toMatchObject({ variant: "fog", vision: FOG_VISION_STEPS });
    expect(sentPayloads(phone, "maze_seen")).toEqual([
      { tiles: maskIndices(game.playerPositions.get("p1").seen), reset: true },
    ]);
    expect(sentPayloads(phone, "maze_reveal")).toHaveLength(0);

    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    const snap = sentPayloads(tv, "maze_reveal");
    expect(snap).toEqual([{ tiles: maskIndices(game.revealed), reset: true }]);
    const union = new Set([
      ...maskIndices(game.playerPositions.get("p1").seen),
      ...maskIndices(game.playerPositions.get("p2").seen),
    ]);
    expect(sortedNums([...union])).toEqual(snap[0].tiles);
    expect(sentPayloads(tv, "maze_seen")).toHaveLength(0);

    // A refresh keeps the runner's explored map (it moves with the position).
    game.onPlayerReconnected("p1", "p1b");
    expect(game.playerPositions.get("p1b").seen).toBeInstanceOf(Uint8Array);

    await finishRound(game, round);
  });

  it("sees along corridors, never through walls", () => {
    const maze = generateMaze(mazeParams(0.5, 60, "individual"), 99);
    const { width, height, tiles } = maze;
    const spots = [maze.start, maze.exit, { x: 5, y: 5 }, { x: 9, y: 7 }];
    for (const spot of spots) {
      const vis = new Set(visibleTiles(tiles, width, height, spot.x, spot.y, FOG_VISION_STEPS));
      const { dist } = bfs(tiles, width, height, spot.y * width + spot.x);
      const near = (i: number) => dist[i] >= 0 && dist[i] <= FOG_VISION_STEPS;
      for (let i = 0; i < width * height; i++) {
        if (near(i)) expect(vis.has(i)).toBe(true);
        if (!vis.has(i)) continue;
        // Every visible tile is reachable within the vision, or touches one that is.
        const x = i % width;
        const y = Math.floor(i / width);
        let touches = false;
        for (let dy = -1; dy <= 1 && !touches; dy++) {
          for (let dx = -1; dx <= 1 && !touches; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < width && ny < height && near(ny * width + nx)) touches = true;
          }
        }
        expect(touches).toBe(true);
      }
    }
  });
});

describe("EscapeMazeGame — the fog maze is fair", () => {
  it("is a mid-size, loopy maze a careful explorer escapes within half of a 60 s clock (solo and team)", () => {
    expect([fogMazeParams(60, "individual").cellsW, fogMazeParams(60, "individual").cellsH]).toEqual([11, 8]);
    for (const mode of ["individual", "team"] as const) {
      const params = fogMazeParams(60, mode);
      const budget = exploreBudget(60, mode);
      expect(budget).toBe(mode === "individual" ? 120 : 60);
      for (let seed = 1; seed <= 60; seed++) {
        const maze = generateFogMaze(params, seed * 7_919 + 13, FOG_VISION_STEPS, budget);
        expect(maze.exploreMoves).toBeLessThanOrEqual(budget);
        expect(maze.exploreMoves).toBeGreaterThanOrEqual(maze.routeLength);
        expect(maze.exploreMoves).toBe(
          exploreMoves(maze.tiles, maze.width, maze.height, maze.start, maze.exit, FOG_VISION_STEPS),
        );
        expect(maze.routeLength).toBeLessThanOrEqual(params.routeBudget);
        // At 4 moves/s solo (2 for teams) that's at most half the round.
        expect((maze.exploreMoves / DECENT_MOVES_PER_SEC[mode]) * 1000).toBeLessThanOrEqual(30_000);
      }
    }
  });

  it("shrinks for a short clock and stays deterministic per seed", () => {
    const short = fogMazeParams(20, "individual");
    expect(short.cellsW * short.cellsH).toBeLessThan(11 * 8);
    const maze = generateFogMaze(short, 5, FOG_VISION_STEPS, exploreBudget(20, "individual"));
    expect(maze.exploreMoves).toBeLessThanOrEqual(exploreBudget(20, "individual"));
    const params = fogMazeParams(60, "individual");
    expect(generateFogMaze(params, 77, FOG_VISION_STEPS, 120)).toEqual(generateFogMaze(params, 77, FOG_VISION_STEPS, 120));
  });
});

describe("EscapeMazeGame team fog round: map pieces (map stitching)", () => {
  it("deals each teammate a different quarter of the real map; together they cover it", async () => {
    vi.useFakeTimers();
    const ids = ["p1", "p2", "p3", "p4"];
    const { room, tv, game } = fogGame(ids, "team");
    const round = game.runRound(2);
    await Promise.resolve();

    const sections = ids.map((id) => sentPayloads(getClient(room, id), "maze_role")[0].section);
    expect(new Set(sections.map((s: any) => s.piece))).toEqual(
      new Set(["top-left", "top-right", "bottom-left", "bottom-right"]),
    );
    for (let y = 0; y < game.mapH; y++) {
      for (let x = 0; x < game.mapW; x++) {
        const holders = sections.filter((s: any) => x >= s.x && x < s.x + s.w && y >= s.y && y < s.y + s.h);
        expect(holders.length).toBeGreaterThanOrEqual(1);
        // Pieces only share the middle row / column where they join.
        if (x !== Math.floor(game.mapW / 2) && y !== Math.floor(game.mapH / 2)) expect(holders).toHaveLength(1);
      }
    }

    // The TV still uncovers the maze as the team explores; phones hold pieces, not fog.
    expect(sentPayloads(tv, "maze_reveal")).toHaveLength(1);
    for (const id of ids) expect(sentPayloads(getClient(room, id), "maze_seen")).toHaveLength(0);

    // A teammate who refreshes gets the same piece back.
    const phone = getClient(room, "p3");
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(sentPayloads(phone, "maze_role")[0].section).toEqual(sections[ids.indexOf("p3")]);

    await finishRound(game, round);
  });

  it("keeps each teammate's piece when someone drops or refreshes", async () => {
    vi.useFakeTimers();
    const ids = ["p1", "p2", "p3", "p4"];
    const { room, game } = fogGame(ids, "team");
    const round = game.runRound(2);
    await Promise.resolve();
    const pieceOf = (id: string) => sentPayloads(getClient(room, id), "maze_role")[0].section;
    const before = Object.fromEntries(ids.map((id) => [id, pieceOf(id)]));

    game.onPlayerDropped(game.teams[0].memberIds[0]);
    const survivor = game.teams[0].memberIds[game.teams[0].memberIds.length - 1];
    const phone = getClient(room, survivor);
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(sentPayloads(phone, "maze_role")[0].section).toEqual(before[survivor]);

    game.onPlayerReconnected(survivor, "fresh");
    expect(game.teams[0].sections.get("fresh")).toEqual(before[survivor]);

    await finishRound(game, round);
  });

  it("classic team rounds hand out no map pieces", async () => {
    vi.useFakeTimers();
    const { room, game } = fogGame(["p1", "p2", "p3", "p4"], "team");
    const round = game.runRound(1);
    await Promise.resolve();
    expect(sentPayloads(getClient(room, "p1"), "maze_role")[0].section).toBeNull();
    await finishRound(game, round);
  });
});

describe("EscapeMazeGame perf: maze_timer", () => {
  it("broadcasts only when the shown second or the finish count changes", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const room = createRoomStub();
      const game = new EscapeMazeGame(room) as any;
      game.roundStartMs = Date.now();
      const shown: number[] = [];
      for (let t = 0; t <= 61_000; t += 250) {
        vi.setSystemTime(100_000 + t);
        if (t === 10_250) game.finishCount = 1; // someone escapes mid-second
        game._timerTick();
      }
      const payloads = getBroadcastPayloads(room, "maze_timer");
      for (const p of payloads) shown.push(Math.ceil(p.timeRemaining / 1000));
      // One per displayed second 60..0, plus the escape tick.
      expect(payloads).toHaveLength(61 + 1);
      expect(new Set(shown).size).toBe(61);
      expect(payloads.at(-1).timeRemaining).toBe(0);
      expect(payloads.some((p: { finishCount: number }) => p.finishCount === 1)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
