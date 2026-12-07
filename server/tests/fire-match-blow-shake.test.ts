import { afterEach, describe, expect, it, vi } from "vitest";
import FireMatchBlowShakeGame from "../src/games/registry-17-fire-match-blow-shake";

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

function createRoomStub(playerIds: string[] = ["p1", "p2", "p3", "p4", "p5"]) {
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, `Player ${index + 1}`)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-17-fire-match-blow-shake",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 3,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "ffa",
      },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

function setPlayerProgress(
  game: any,
  sessionId: string,
  overrides: Partial<{
    stageIndex: number;
    current: number;
    target: number;
    totalContribution: number;
    finished: boolean;
    finishedAt: number;
  }> = {},
) {
  game.playerProgress.set(sessionId, {
    stageIndex: 0,
    current: 0,
    target: 12,
    totalContribution: 0,
    finished: false,
    finishedAt: 0,
    ...overrides,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("FireMatchBlowShakeGame scoring", () => {
  it("does not award effort bonus when all players finish", () => {
    const room = createRoomStub();
    const game = new FireMatchBlowShakeGame(room) as any;

    game.roundResults.set(1, {
      playerResults: [
        { playerId: "p1", finished: true, stagesCompleted: 4, totalContribution: 12, finishedAt: 1_000 },
        { playerId: "p2", finished: true, stagesCompleted: 4, totalContribution: 200, finishedAt: 1_500 },
        { playerId: "p3", finished: true, stagesCompleted: 4, totalContribution: 90, finishedAt: 2_000 },
        { playerId: "p4", finished: true, stagesCompleted: 4, totalContribution: 65, finishedAt: 2_500 },
        { playerId: "p5", finished: true, stagesCompleted: 4, totalContribution: 40, finishedAt: 3_000 },
      ],
    });

    game.scoreRound(1);

    expect(room.state.players.get("p1")?.score).toBe(175);
    expect(room.state.players.get("p2")?.score).toBe(160);
    expect(room.state.players.get("p3")?.score).toBe(145);
    expect(room.state.players.get("p4")?.score).toBe(130);
    expect(room.state.players.get("p5")?.score).toBe(115);
  });

  it("still uses total contribution only as a ranking tiebreaker", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new FireMatchBlowShakeGame(room) as any;

    game.roundResults.set(1, {
      playerResults: [
        { playerId: "p1", finished: false, stagesCompleted: 3, totalContribution: 50, finishedAt: Infinity },
        { playerId: "p2", finished: false, stagesCompleted: 3, totalContribution: 10, finishedAt: Infinity },
        { playerId: "p3", finished: false, stagesCompleted: 2, totalContribution: 999, finishedAt: Infinity },
      ],
    });

    game.scoreRound(1);

    expect(room.state.players.get("p1")?.score).toBe(105);
    expect(room.state.players.get("p2")?.score).toBe(90);
    expect(room.state.players.get("p3")?.score).toBe(55);
  });
});

describe("FireMatchBlowShakeGame input gating", () => {
  it("tracks active players without mic or motion permission so strike taps register", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const player = room.state.players.get("p1");
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;

    player.micPermission = "denied";
    player.motionPermission = "denied";
    room.state.gameConfig.timeLimitSecs = 1;

    const roundPromise = game.runRound(1);

    expect(game.playerProgress.has("p1")).toBe(true);
    expect(room.broadcast).toHaveBeenCalledWith(
      "fire_round_start",
      expect.objectContaining({
        players: [expect.objectContaining({ playerId: "p1", stage: "strike" })],
      }),
    );

    game.handleInput(client, { action: "fire_strike" });

    expect(game.playerProgress.get("p1")).toMatchObject({
      stageIndex: 0,
      current: 1,
      totalContribution: 1,
      finished: false,
    });

    await vi.runAllTimersAsync();
    await roundPromise;
  });

  it("allows extinguish taps without mic or motion permission", () => {
    const room = createRoomStub(["p1"]);
    const player = room.state.players.get("p1");
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;

    player.micPermission = "denied";
    player.motionPermission = "denied";

    setPlayerProgress(game, "p1", {
      stageIndex: 3,
      target: 30,
    });

    game.handleInput(client, { action: "fire_tap" });

    expect(game.playerProgress.get("p1")).toMatchObject({
      stageIndex: 3,
      current: 1,
      totalContribution: 1,
      finished: false,
    });
  });

  it("keeps blow and shake inputs gated by stage permissions", () => {
    const room = createRoomStub(["p1"]);
    const player = room.state.players.get("p1");
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;

    player.micPermission = "denied";
    player.motionPermission = "granted";
    setPlayerProgress(game, "p1", { stageIndex: 1, target: 18 });

    game.handleInput(client, { action: "fire_blow", amplitude: 3 });

    expect(game.playerProgress.get("p1")).toMatchObject({
      stageIndex: 1,
      current: 0,
      totalContribution: 0,
      finished: false,
    });

    player.micPermission = "granted";
    player.motionPermission = "denied";
    setPlayerProgress(game, "p1", { stageIndex: 2, target: 50 });

    game.handleInput(client, { action: "fire_shake", magnitude: 3 });

    expect(game.playerProgress.get("p1")).toMatchObject({
      stageIndex: 2,
      current: 0,
      totalContribution: 0,
      finished: false,
    });
  });
});

describe("FireMatchBlowShakeGame update broadcasts", () => {
  it("marks updates dirty when progress changes", () => {
    const room = createRoomStub(["p1"]);
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;

    setPlayerProgress(game, "p1", { stageIndex: 0, target: 12 });
    game.updateDirty = false;

    game.handleInput(client, { action: "fire_strike" });

    expect(game.updateDirty).toBe(true);
  });

  it("skips unchanged fire_update broadcasts until heartbeat", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;

    setPlayerProgress(game, "p1", { stageIndex: 0, current: 0, target: 12, totalContribution: 0 });
    game.roundEndAt = Date.now() + 5_000;
    game.updateDirty = false;
    game.lastUpdateBroadcastAt = Date.now();

    game._broadcastUpdate();
    expect(room.broadcast).not.toHaveBeenCalled();

    vi.advanceTimersByTime(999);
    game._broadcastUpdate();
    expect(room.broadcast).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    game._broadcastUpdate();
    expect(room.broadcast).toHaveBeenCalledWith(
      "fire_update",
      expect.objectContaining({
        players: [expect.objectContaining({ playerId: "p1", stage: "strike" })],
      }),
    );
  });

  it("forces a final fire_update broadcast when the round ends", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;

    setPlayerProgress(game, "p1", {
      stageIndex: 1,
      current: 5,
      target: 18,
      totalContribution: 5,
      finished: false,
    });
    game.roundEndAt = Date.now() + 5_000;
    game.updateDirty = false;
    game.lastUpdateBroadcastAt = Date.now();
    game.roundResolve = vi.fn();

    game._endRound(1, false);

    expect(room.broadcast).toHaveBeenCalledWith(
      "fire_update",
      expect.objectContaining({
        players: [expect.objectContaining({ playerId: "p1", stage: "blow" })],
      }),
    );
    expect(room.broadcast).toHaveBeenCalledWith(
      "fire_round_end",
      expect.objectContaining({
        allFinished: false,
        playerResults: [expect.objectContaining({ playerId: "p1", stagesCompleted: 1 })],
      }),
    );
  });
});

describe("FireMatchBlowShakeGame round-state sync (theme #1)", () => {
  it("re-sends fire_round_start with current progress to a mid-round reconnect", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));

    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;

    game.lastRoundStart = {
      round: 1,
      totalDurationMs: 60_000,
      serverTimestamp: Date.now(),
      stageTargets: [12, 18, 50, 30],
    };
    setPlayerProgress(game, "p1", {
      stageIndex: 1,
      current: 5,
      target: 18,
      totalContribution: 5,
    });
    setPlayerProgress(game, "p2", {
      stageIndex: 4,
      current: 0,
      target: 30,
      totalContribution: 40,
      finished: true,
      finishedAt: 1,
    });

    const client = getClient(room, "p1");
    game.sendRoundStateSync(client);

    expect(client.send).toHaveBeenCalledWith(
      "fire_round_start",
      expect.objectContaining({
        round: 1,
        totalStages: 4,
        totalDurationMs: 60_000,
        serverTimestamp: expect.any(Number),
        players: expect.arrayContaining([
          expect.objectContaining({
            playerId: "p1",
            stage: "blow",
            current: 5,
            target: 18,
            finished: false,
          }),
          expect.objectContaining({
            playerId: "p2",
            stage: "extinguish",
            finished: true,
          }),
        ]),
      }),
    );
  });

  it("is a no-op outside an active round", () => {
    const room = createRoomStub(["p1"]);
    room.state.phase = "scoreboard";
    const game = new FireMatchBlowShakeGame(room) as any;
    game.lastRoundStart = {
      round: 1,
      totalDurationMs: 60_000,
      serverTimestamp: 0,
      stageTargets: [12, 18, 50, 30],
    };
    const client = getClient(room, "p1");
    game.sendRoundStateSync(client);
    expect(client.send).not.toHaveBeenCalled();
  });
});

describe("FireMatchBlowShakeGame audit fixes", () => {
  it("GX-05: the practice round's safety net does not end the real round 1 early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1"]);
    room.state.gameConfig.timeLimitSecs = 10;
    const game = new FireMatchBlowShakeGame(room) as any;

    // Practice round (runs as runRound(1)) ends early: everyone finished.
    room.state.isPracticeRound = true;
    const practice = game.runRound(1);
    game.playerProgress.get("p1").finished = true;
    await vi.advanceTimersByTimeAsync(250 + 2_000);
    await practice;

    // round_end (4 s) + countdown (3 s) + mount grace (0.5 s), then the real
    // round 1 (t ≈ 9.75 s → ends ≈ 19.75 s). The practice safety net fires at
    // practice-start + 12 s — mid-way through this round.
    await vi.advanceTimersByTimeAsync(7_500);
    room.state.isPracticeRound = false;
    let resolved = false;
    const round1 = game.runRound(1).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(5_000); // t ≈ 14.75 s
    expect(resolved).toBe(false);
    expect(game.roundResults.has(1)).toBe(false);
    await vi.advanceTimersByTimeAsync(8_000);
    await round1;
    expect(resolved).toBe(true);
  });

  it("GX-05: a stale practice result is never scored as round 1", async () => {
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    game.roundResults.set(1, {
      playerResults: [{ playerId: "p1", finished: true, stagesCompleted: 4, totalContribution: 9, finishedAt: 1 }],
    });
    // Round 1 has nobody active → returns early, must not leave practice data.
    room.state.players.get("p1").isEliminated = true;
    await game.runRound(1);
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
  });

  it("G17-1: a phone reporting motion unavailable is auto-skipped past the shake stage", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    const client = getClient(room, "p1");
    setPlayerProgress(game, "p1", { stageIndex: 2, target: 50 });
    game.playerProgress.get("p1").stageEnteredAt = Date.now();
    game.roundEndAt = Date.now() + 60_000;

    // PlayerState still says "granted" (lobby answer); the phone reports the
    // sensor dead after a refresh.
    game.handleInput(client, { action: "fire_sensor_status", sensor: "motion", available: false });
    vi.advanceTimersByTime(10_000);
    game._broadcastUpdate(true);
    expect(game.playerProgress.get("p1").stageIndex).toBe(3);
  });

  it("G17-1: re-granting motion cancels the skip; malformed reports are ignored", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    const client = getClient(room, "p1");
    setPlayerProgress(game, "p1", { stageIndex: 2, target: 50 });
    game.playerProgress.get("p1").stageEnteredAt = Date.now();
    game.roundEndAt = Date.now() + 60_000;

    game.handleInput(client, { action: "fire_sensor_status", sensor: "motion", available: false });
    game.handleInput(client, { action: "fire_sensor_status", sensor: "motion", available: true });
    expect(() => game.handleInput(client, { action: "fire_sensor_status", sensor: 5, available: "no" })).not.toThrow();
    vi.advanceTimersByTime(10_000);
    game._broadcastUpdate(true);
    expect(game.playerProgress.get("p1").stageIndex).toBe(2);
  });

  it("G17-2: bracket waves only include the wave's heat players (waveless players don't score)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.gameConfig.timeLimitSecs = 1;
    const game = new FireMatchBlowShakeGame(room) as any;

    game.waveParticipants = new Set(["p1", "p2"]);
    const roundPromise = game.runRound(1);
    expect([...game.playerProgress.keys()].sort()).toEqual(["p1", "p2"]);
    const start = room.broadcast.mock.calls.find((c: unknown[]) => c[0] === "fire_round_start")[1];
    expect(start.players.map((p: { playerId: string }) => p.playerId).sort()).toEqual(["p1", "p2"]);
    game.handleInput(getClient(room, "p3"), { action: "fire_strike" });
    await vi.runAllTimersAsync();
    await roundPromise;
    game.scoreRound(1);
    expect(room.state.players.get("p3").score).toBe(0);
    expect(room.state.players.get("p1").score).toBeGreaterThan(0);
  });

  it("GX-08: a reconnect after the round ended keeps the player's round result", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    game.roundResults.set(1, {
      playerResults: [
        { playerId: "p1", finished: true, stagesCompleted: 4, totalContribution: 10, finishedAt: 1 },
        { playerId: "p2", finished: false, stagesCompleted: 1, totalContribution: 3, finishedAt: 0 },
      ],
    });
    const ps = room.state.players.get("p1");
    room.state.players.delete("p1");
    ps.id = "p1b";
    room.state.players.set("p1b", ps);
    game.onPlayerReconnected("p1", "p1b", { sessionId: "p1b" });
    game.scoreRound(1);
    expect(ps.score).toBeGreaterThan(0);
  });

  it("GX-11: stage completion no longer broadcasts the unused fire_player_* events", () => {
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    setPlayerProgress(game, "p1", { stageIndex: 0, current: 11, target: 12 });
    game.handleInput(getClient(room, "p1"), { action: "fire_strike" });
    const types = room.broadcast.mock.calls.map((c: unknown[]) => c[0]);
    expect(types).not.toContain("fire_player_advanced");
    expect(game.playerProgress.get("p1").stageIndex).toBe(1);
    expect(getClient(room, "p1").send).toHaveBeenCalledWith(
      "fire_player_stage_complete",
      expect.objectContaining({ stage: "strike" }),
    );
  });

  it("resync after the round ended also sends fire_round_end", () => {
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    setPlayerProgress(game, "p1", { stageIndex: 1, current: 2, target: 18, totalContribution: 14 });
    game.lastRoundStart = { round: 1, totalDurationMs: 60_000, serverTimestamp: 0, stageTargets: [12, 18, 50, 30] };
    game.roundResolve = vi.fn();
    game._endRound(1, false);
    const client = getClient(room, "p1");
    client.send.mockClear();
    game.sendRoundStateSync(client);
    expect(client.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["fire_round_start", "fire_round_end"]);
  });
});
