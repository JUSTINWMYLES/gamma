import { afterEach, describe, expect, it, vi } from "vitest";
import EscapeMazeGame from "../src/games/registry-04-escape-maze";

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

function getFirstWalkableMove(game: any) {
  const path = game._findMazePath(game.startPos, game.exitPos) as Array<{ x: number; y: number }>;
  const next = path[1];

  if (!next) {
    throw new Error("Expected generated maze path to have a next step");
  }

  if (next.x > game.startPos.x) return { direction: "right", x: next.x, y: next.y };
  if (next.x < game.startPos.x) return { direction: "left", x: next.x, y: next.y };
  if (next.y > game.startPos.y) return { direction: "down", x: next.x, y: next.y };
  return { direction: "up", x: next.x, y: next.y };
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
    game._endRound();
    await firstRound;

    let secondRoundResolved = false;
    const secondRound = game.runRound(2).then(() => {
      secondRoundResolved = true;
    });
    await Promise.resolve();

    expect(game.finishCount).toBe(0);
    expect(game.playerPositions.get("p1")).toMatchObject({
      x: 1,
      y: 1,
      escaped: false,
      escapeOrder: 0,
    });
    expect(game.teams).toEqual([]);

    await vi.advanceTimersByTimeAsync(59_100);
    expect(secondRoundResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(900);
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
    gameA._endRound();
    await roundA;

    const gameB = new EscapeMazeGame(roomB) as any;
    gameB.gameMode = "team";
    gameB.mazeSeed = 9_001;

    const roundB = gameB.runRound(1);
    await Promise.resolve();
    const teamsB = getBroadcastPayload(roomB, "maze_teams");
    gameB._endRound();
    await roundB;

    expect(teamsA).toBeDefined();
    expect(teamsA).toEqual(teamsB);
  });
});

describe("EscapeMazeGame position sync", () => {
  it("does not rebroadcast unchanged maze_positions on every 200ms idle sync tick", async () => {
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

    game._endRound();
    await roundPromise;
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

    game._endRound();
    await roundPromise;
  });

  it("broadcasts updated positions on the next sync tick after a successful move", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-28T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;

    const roundPromise = game.runRound(1);
    await Promise.resolve();

    const client = getClient(room, "p1");
    const nextMove = getFirstWalkableMove(game);

    game.handleInput(client, {
      action: "move",
      direction: nextMove.direction,
    });

    expect(countBroadcasts(room, "maze_positions")).toBe(1);

    await vi.advanceTimersByTimeAsync(200);

    expect(countBroadcasts(room, "maze_positions")).toBe(2);
    expect(getLastBroadcastPayload(room, "maze_positions")).toEqual({
      positions: [expect.objectContaining({
        id: "p1",
        x: nextMove.x,
        y: nextMove.y,
        escaped: false,
      })],
    });

    game._endRound();
    await roundPromise;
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
      expect(game.playerPositions.get("p1")).toMatchObject({ x: 1, y: 1 });

      game._endRound();
      await round;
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

    game._endRound();
    await round;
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

    game._endRound();
    await round;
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

    game._endRound();
    await round;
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

    game._endRound();
    await round;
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

    game._endRound();
    await round;
  });

  it("replays escapes to a display after maze_generated (idempotent) and restores an escaped phone", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const tv = addDisplay(room);
    const game = new EscapeMazeGame(room) as any;
    game.mazeSeed = 4_242;
    const round = game.runRound(1);
    await Promise.resolve();

    game._playerEscaped("p2");
    game._playerEscaped("p1");

    game.sendRoundStateSync(tv);
    const types = sentTypes(tv);
    const escapes = tv.send.mock.calls
      .filter(([t]: [string]) => t === "maze_player_escaped")
      .map(([, payload]: [string, any]) => payload.playerId);
    expect(escapes).toEqual(["p2", "p1"]);
    expect(types.indexOf("maze_generated")).toBeLessThan(types.indexOf("maze_player_escaped"));

    const phone = getClient(room, "p2");
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(sentTypes(phone)).toContain("maze_role");
    expect(phone.send).toHaveBeenLastCalledWith("maze_you_escaped", expect.objectContaining({ order: 1 }));

    game._endRound();
    await round;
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
    game._endRound();
    await practice;

    room.state.isPracticeRound = false;
    const real = game.runRound(1);
    await Promise.resolve();
    expect(game.mazeTiles).not.toEqual(practiceTiles);
    game._endRound();
    await real;
  });
});
