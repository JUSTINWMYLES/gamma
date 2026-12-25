import { afterEach, describe, expect, it, vi } from "vitest";
import FireMatchBlowShakeGame from "../src/games/registry-17-fire-match-blow-shake";
import { Heat } from "../src/schema/BracketState";
import {
  GAINS,
  LAST_CALL_MS,
  rankResults,
  roundPoints,
  shouldStartLastCall,
  stageTargetsForRound,
} from "../src/games/registry-17-fire-match-blow-shake/fireLogic";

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
    playerName: string;
    stageIndex: number;
    current: number;
    target: number;
    finished: boolean;
    finishedAt: number;
    place: number;
    stageEnteredAt: number;
    tapping: boolean;
    lastSensorInputAt: number;
  }> = {},
) {
  game.playerProgress.set(sessionId, {
    stageIndex: 0,
    current: 0,
    target: 16,
    finished: false,
    finishedAt: 0,
    place: 0,
    stageEnteredAt: 0,
    tapping: false,
    lastSensorInputAt: 0,
    ...overrides,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});


/** Messages sent to one client, by type. */
function sent(room: ReturnType<typeof createRoomStub>, sessionId: string, type: string) {
  return getClient(room, sessionId)
    .send.mock.calls.filter((c: unknown[]) => c[0] === type)
    .map((c: unknown[]) => c[1]);
}

function lastBroadcast(room: ReturnType<typeof createRoomStub>, type: string) {
  const calls = room.broadcast.mock.calls.filter((c: unknown[]) => c[0] === type);
  return calls[calls.length - 1]?.[1];
}

describe("fireLogic", () => {
  it("lengthens blow and shake (round 1) and escalates every stage per round", () => {
    expect(stageTargetsForRound(1)).toEqual([16, 30, 80, 30]);
    expect(stageTargetsForRound(3)).toEqual([24, 40, 104, 46]);
  });

  it("starts the last call only when everyone but the stragglers has finished", () => {
    expect(shouldStartLastCall(0, 1)).toBe(false); // solo: the round just ends
    expect(shouldStartLastCall(1, 1)).toBe(false);
    expect(shouldStartLastCall(1, 2)).toBe(true);
    expect(shouldStartLastCall(2, 4)).toBe(false);
    expect(shouldStartLastCall(3, 4)).toBe(true);
    expect(shouldStartLastCall(5, 8)).toBe(false);
    expect(shouldStartLastCall(6, 8)).toBe(true);
    expect(shouldStartLastCall(12, 16)).toBe(true);
    expect(shouldStartLastCall(16, 16)).toBe(false); // all done: the round ends
  });

  it("ranks finishers by finish time, the rest by stages then stage progress", () => {
    const { sorted, ranks } = rankResults([
      { playerId: "slow", finished: true, finishedAt: 2_000, stagesCompleted: 4, stageProgress: 0 },
      { playerId: "idle", finished: false, finishedAt: 0, stagesCompleted: 0, stageProgress: 0 },
      { playerId: "fast", finished: true, finishedAt: 1_000, stagesCompleted: 4, stageProgress: 0 },
      { playerId: "close", finished: false, finishedAt: 0, stagesCompleted: 3, stageProgress: 0.9 },
      { playerId: "far", finished: false, finishedAt: 0, stagesCompleted: 3, stageProgress: 0.2 },
      { playerId: "idle2", finished: false, finishedAt: 0, stagesCompleted: 0, stageProgress: 0 },
    ]);
    expect(sorted.map((r) => r.playerId)).toEqual(["fast", "slow", "close", "far", "idle", "idle2"]);
    expect(ranks).toEqual([1, 2, 3, 4, 5, 5]);
  });

  it("gives non-finishers stage points only — no rank bonus for idling", () => {
    expect(roundPoints(true, 4, 1, 5)).toBe(175);
    expect(roundPoints(true, 4, 5, 5)).toBe(115);
    expect(roundPoints(false, 3, 1, 5)).toBe(60);
    expect(roundPoints(false, 0, 5, 5)).toBe(0);
  });
});

describe("FireMatchBlowShakeGame scoring", () => {
  it("ranks finishers by finish time", () => {
    const room = createRoomStub();
    const game = new FireMatchBlowShakeGame(room) as any;

    game.roundResults.set(1, {
      playerResults: [
        { playerId: "p1", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 1_000 },
        { playerId: "p2", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 1_500 },
        { playerId: "p3", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 2_000 },
        { playerId: "p4", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 2_500 },
        { playerId: "p5", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 3_000 },
      ],
    });

    game.scoreRound(1);

    expect(room.state.players.get("p1")?.score).toBe(175);
    expect(room.state.players.get("p2")?.score).toBe(160);
    expect(room.state.players.get("p3")?.score).toBe(145);
    expect(room.state.players.get("p4")?.score).toBe(130);
    expect(room.state.players.get("p5")?.score).toBe(115);
  });

  it("only finishers get the rank bonus; an idle player scores nothing", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new FireMatchBlowShakeGame(room) as any;

    game.roundResults.set(1, {
      playerResults: [
        { playerId: "p1", finished: false, stagesCompleted: 3, stageProgress: 0.5, finishedAt: 0 },
        { playerId: "p2", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 9_000 },
        { playerId: "p3", finished: false, stagesCompleted: 2, stageProgress: 0.9, finishedAt: 0 },
        { playerId: "p4", finished: false, stagesCompleted: 0, stageProgress: 0, finishedAt: 0 },
      ],
    });

    game.scoreRound(1);

    expect(room.state.players.get("p2")?.score).toBe(100 + 4 * 15);
    expect(room.state.players.get("p1")?.score).toBe(60);
    expect(room.state.players.get("p3")?.score).toBe(40);
    expect(room.state.players.get("p4")?.score).toBe(0);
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
        timeLeftMs: 1_000,
        lastCall: false,
        players: [expect.objectContaining({ playerId: "p1", stage: "strike" })],
      }),
    );

    game.handleInput(client, { action: "fire_strike" });

    expect(game.playerProgress.get("p1")).toMatchObject({
      stageIndex: 0,
      current: 1,
      finished: false,
    });

    await vi.runAllTimersAsync();
    await roundPromise;
  });

  it("counts a swipe across the striker double a plain tap", () => {
    const room = createRoomStub(["p1"]);
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;
    setPlayerProgress(game, "p1");

    game.handleInput(client, { action: "fire_strike", swipe: true });
    game.handleInput(client, { action: "fire_strike" });
    game.handleInput(client, { action: "fire_strike", swipe: "yes" });

    expect(game.playerProgress.get("p1").current).toBe(GAINS.strikeSwipe + 2 * GAINS.strikeTap);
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
      finished: false,
    });
  });

  it("keeps blow and shake sensor inputs gated by stage permissions", () => {
    const room = createRoomStub(["p1"]);
    const player = room.state.players.get("p1");
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;

    player.micPermission = "denied";
    player.motionPermission = "granted";
    setPlayerProgress(game, "p1", { stageIndex: 1, target: 30 });

    game.handleInput(client, { action: "fire_blow", amplitude: 2 });

    expect(game.playerProgress.get("p1")).toMatchObject({
      stageIndex: 1,
      current: 0,
      finished: false,
    });

    player.micPermission = "granted";
    player.motionPermission = "denied";
    setPlayerProgress(game, "p1", { stageIndex: 2, target: 80 });

    game.handleInput(client, { action: "fire_shake", magnitude: 2 });

    expect(game.playerProgress.get("p1")).toMatchObject({
      stageIndex: 2,
      current: 0,
      finished: false,
    });
  });

  it("lets anyone tap through blow and shake, more slowly than the sensors", () => {
    const room = createRoomStub(["p1"]);
    const player = room.state.players.get("p1");
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;
    player.micPermission = "unknown"; // skipped the lobby consent
    player.motionPermission = "unknown";

    setPlayerProgress(game, "p1", { stageIndex: 1, target: 30 });
    game.handleInput(client, { action: "fire_blow_tap" });
    expect(game.playerProgress.get("p1")).toMatchObject({ current: GAINS.blowTap, tapping: true });
    // The wrong stage's fallback is ignored.
    game.handleInput(client, { action: "fire_shake_tap" });
    expect(game.playerProgress.get("p1").current).toBe(GAINS.blowTap);

    setPlayerProgress(game, "p1", { stageIndex: 2, target: 80 });
    game.handleInput(client, { action: "fire_shake_tap" });
    expect(game.playerProgress.get("p1")).toMatchObject({ current: GAINS.shakeTap, tapping: true });

    // A tap is worth less than a typical blow frame / shake.
    expect(GAINS.blowTap).toBeLessThan(1);
    expect(GAINS.shakeTap).toBeLessThan(GAINS.shakePerG * 1.5);
  });

  it("clamps blow amplitude and drops sensor frames closer together than the phone sends them", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1"]);
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;
    setPlayerProgress(game, "p1", { stageIndex: 1, target: 30 });

    game.handleInput(client, { action: "fire_blow", amplitude: 99 });
    expect(game.playerProgress.get("p1").current).toBe(GAINS.blowMaxAmp);
    game.handleInput(client, { action: "fire_blow", amplitude: 1 }); // same instant
    expect(game.playerProgress.get("p1").current).toBe(GAINS.blowMaxAmp);
    vi.advanceTimersByTime(150);
    game.handleInput(client, { action: "fire_blow", amplitude: "loud" });
    expect(game.playerProgress.get("p1").current).toBe(GAINS.blowMaxAmp + 1);

    setPlayerProgress(game, "p1", { stageIndex: 2, target: 80 });
    game.handleInput(client, { action: "fire_shake", magnitude: 2 });
    expect(game.playerProgress.get("p1").current).toBe(GAINS.shakePerG * 2);
  });

  it("honours a mid-game sensor grant from a player who skipped the lobby consent", () => {
    const room = createRoomStub(["p1"]);
    const player = room.state.players.get("p1");
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;
    player.micPermission = "unknown";
    setPlayerProgress(game, "p1", { stageIndex: 1, target: 30 });

    game.handleInput(client, { action: "fire_blow", amplitude: 1 });
    expect(game.playerProgress.get("p1").current).toBe(0);

    game.handleInput(client, { action: "fire_sensor_status", sensor: "mic", available: true });
    game.handleInput(client, { action: "fire_blow", amplitude: 1 });
    expect(game.playerProgress.get("p1").current).toBe(1);
    // The grant is game-scoped: the lobby answer is untouched.
    expect(player.micPermission).toBe("unknown");
  });
});

describe("FireMatchBlowShakeGame update broadcasts", () => {
  it("marks updates dirty when progress changes", () => {
    const room = createRoomStub(["p1"]);
    const client = getClient(room, "p1");
    const game = new FireMatchBlowShakeGame(room) as any;

    setPlayerProgress(game, "p1", { stageIndex: 0, target: 16 });
    game.updateDirty = false;

    game.handleInput(client, { action: "fire_strike" });

    expect(game.updateDirty).toBe(true);
  });

  it("skips unchanged fire_update broadcasts until heartbeat", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;

    setPlayerProgress(game, "p1", { stageIndex: 0, current: 0, target: 16 });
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
        timeLeftMs: 4_000,
        lastCall: false,
        players: [expect.objectContaining({ playerId: "p1", stage: "strike" })],
      }),
    );
  });

  it("flags a dead or missing sensor, and tap mode, for the TV tile", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    room.state.players.get("p2").micPermission = "denied";
    setPlayerProgress(game, "p1", { stageIndex: 1, target: 30 });
    setPlayerProgress(game, "p2", { stageIndex: 1, target: 30 });
    game.roundEndAt = Date.now() + 5_000;

    game.handleInput(getClient(room, "p1"), { action: "fire_sensor_status", sensor: "mic", available: false });
    game._broadcastUpdate(true);
    let players = lastBroadcast(room, "fire_update").players;
    expect(players.find((p: { playerId: string }) => p.playerId === "p1")).toMatchObject({ sensorOff: true, tapping: false });
    expect(players.find((p: { playerId: string }) => p.playerId === "p2")).toMatchObject({ sensorOff: true, tapping: false });

    game.handleInput(getClient(room, "p2"), { action: "fire_blow_tap" });
    game._broadcastUpdate(true);
    players = lastBroadcast(room, "fire_update").players;
    expect(players.find((p: { playerId: string }) => p.playerId === "p2")).toMatchObject({ sensorOff: false, tapping: true });
  });

  it("forces a final fire_update broadcast when the round ends", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));

    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;

    setPlayerProgress(game, "p1", {
      stageIndex: 1,
      current: 5,
      target: 30,
      finished: false,
    });
    game.roundEndAt = Date.now() + 5_000;
    game.updateDirty = false;
    game.lastUpdateBroadcastAt = Date.now();
    game.roundResolve = vi.fn();

    game._endRound(1, "time_up");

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
        reason: "time_up",
        playerResults: [expect.objectContaining({ playerId: "p1", stagesCompleted: 1, rank: 1 })],
      }),
    );
  });
});

describe("FireMatchBlowShakeGame race results", () => {
  it("fire_round_end lists the race in finish order with times (not by input volume)", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    game.roundStartedAt = 10_000;
    // p1 finished first; p2 second; p3 got 2 stages in.
    setPlayerProgress(game, "p2", { stageIndex: 4, finished: true, finishedAt: 22_000, place: 2 });
    setPlayerProgress(game, "p3", { stageIndex: 2, current: 40, target: 80 });
    setPlayerProgress(game, "p1", { stageIndex: 4, finished: true, finishedAt: 18_400, place: 1 });
    game.roundResolve = vi.fn();

    game._endRound(1, "last_call");

    const end = lastBroadcast(room, "fire_round_end");
    expect(end.reason).toBe("last_call");
    expect(end.playerResults.map((r: { playerId: string }) => r.playerId)).toEqual(["p1", "p2", "p3"]);
    expect(end.playerResults[0]).toMatchObject({ rank: 1, timeMs: 8_400, finished: true });
    expect(end.playerResults[1]).toMatchObject({ rank: 2, timeMs: 12_000 });
    expect(end.playerResults[2]).toMatchObject({ rank: 3, timeMs: 0, stagesCompleted: 2, stageProgress: 0.5 });
  });

  it("tells each phone when a stage completes and its finish place and time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    game.roundStartedAt = Date.now();
    const t0 = Date.now();
    setPlayerProgress(game, "p1", { stageIndex: 3, current: 29, target: 30, stageEnteredAt: t0 });
    setPlayerProgress(game, "p2", { stageIndex: 3, current: 29, target: 30, stageEnteredAt: t0 });

    vi.advanceTimersByTime(8_400);
    game.handleInput(getClient(room, "p1"), { action: "fire_tap" });
    expect(sent(room, "p1", "fire_player_stage_complete")).toEqual([
      { stage: "extinguish", stageIndex: 3, stageMs: 8_400 },
    ]);
    expect(sent(room, "p1", "fire_player_finished")).toEqual([{ place: 1, timeMs: 8_400, racers: 2 }]);

    vi.advanceTimersByTime(600);
    game.handleInput(getClient(room, "p2"), { action: "fire_tap" });
    expect(sent(room, "p2", "fire_player_finished")).toEqual([{ place: 2, timeMs: 9_000, racers: 2 }]);

    game.roundEndAt = Date.now() + 5_000;
    game._broadcastUpdate(true);
    const players = lastBroadcast(room, "fire_update").players;
    expect(players.find((p: { playerId: string }) => p.playerId === "p1")).toMatchObject({ finished: true, place: 1, timeMs: 8_400 });
  });

  it("same-millisecond finishers share the place", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    game.roundStartedAt = Date.now();
    setPlayerProgress(game, "p1", { stageIndex: 3, current: 29, target: 30 });
    setPlayerProgress(game, "p2", { stageIndex: 3, current: 29, target: 30 });
    game.handleInput(getClient(room, "p1"), { action: "fire_tap" });
    game.handleInput(getClient(room, "p2"), { action: "fire_tap" });
    expect(sent(room, "p2", "fire_player_finished")[0].place).toBe(1);
  });

  it("holds the race result for 4 s before the shared round-end screen", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    let done = false;
    const round = game.runRound(1).then(() => { done = true; });
    game.playerProgress.get("p1").finished = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(lastBroadcast(room, "fire_round_end")).toMatchObject({ allFinished: true, reason: "all_finished" });
    await vi.advanceTimersByTimeAsync(3_900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await round;
    expect(done).toBe(true);
  });
});

describe("FireMatchBlowShakeGame waiting for stragglers", () => {
  it("starts a 10 s last call once everyone but the stragglers has finished", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 60;
    const game = new FireMatchBlowShakeGame(room) as any;
    let done = false;
    const round = game.runRound(1).then(() => { done = true; });

    await vi.advanceTimersByTimeAsync(5_000);
    setPlayerProgress(game, "p1", { stageIndex: 4, finished: true, finishedAt: Date.now(), place: 1 });
    await vi.advanceTimersByTimeAsync(250);

    const update = lastBroadcast(room, "fire_update");
    expect(update.lastCall).toBe(true);
    expect(update.timeLeftMs).toBeLessThanOrEqual(LAST_CALL_MS);
    expect(update.timeLeftMs).toBeGreaterThan(LAST_CALL_MS - 500);

    // p2 idles: the round ends ~10 s later instead of at 60 s.
    await vi.advanceTimersByTimeAsync(LAST_CALL_MS);
    expect(lastBroadcast(room, "fire_round_end")).toMatchObject({ allFinished: false, reason: "last_call" });
    await vi.advanceTimersByTimeAsync(4_500);
    await round;
    expect(done).toBe(true);

    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(100 + 2 * 15);
    expect(room.state.players.get("p2").score).toBe(0);
  });

  it("never cuts the round timer longer, and a dropped player stops holding the round open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3", "p4", "p5"]);
    room.state.gameConfig.timeLimitSecs = 60;
    const game = new FireMatchBlowShakeGame(room) as any;
    const round = game.runRound(1);

    // 3 of 5 finished: 2 stragglers > a quarter of the field → no last call.
    for (const id of ["p1", "p2", "p3"]) {
      setPlayerProgress(game, id, { stageIndex: 4, finished: true, finishedAt: Date.now(), place: 1 });
    }
    await vi.advanceTimersByTimeAsync(1_000); // heartbeat update
    expect(lastBroadcast(room, "fire_update").lastCall).toBe(false);

    // p5 leaves for good: 3 of 4 → last call for p4. p5's fire stays on the
    // TV (RES-02) but no longer holds the round open.
    game.onPlayerDropped("p5");
    room.state.players.delete("p5");
    await vi.advanceTimersByTimeAsync(250);
    const update = lastBroadcast(room, "fire_update");
    expect(update.lastCall).toBe(true);
    expect(update.players.find((p: { playerId: string }) => p.playerId === "p5")).toMatchObject({
      playerName: "Player 5",
      finished: false,
    });

    // p4 finishes: everyone left is done → the round ends right away.
    setPlayerProgress(game, "p4", { stageIndex: 4, finished: true, finishedAt: Date.now(), place: 4 });
    await vi.advanceTimersByTimeAsync(250);
    expect(lastBroadcast(room, "fire_round_end")).toMatchObject({ allFinished: true });
    await vi.runAllTimersAsync();
    await round;
  });

  it("a player gone longer than the wait tolerance no longer blocks 'everyone finished'", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    const round = game.runRound(1);
    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = Date.now() - 20_000;
    game.playerProgress.get("p1").finished = true;
    await vi.advanceTimersByTimeAsync(250);
    expect(lastBroadcast(room, "fire_round_end")).toMatchObject({ allFinished: true });
    await vi.runAllTimersAsync();
    await round;
  });
});

describe("FireMatchBlowShakeGame keeps a dropped racer's progress (RES-02)", () => {
  /** GammaRoom's `creditPoints`: records who was credited (by the id the game knew). */
  function trackCredits(room: ReturnType<typeof createRoomStub>): Record<string, number> {
    const credited: Record<string, number> = {};
    room.creditPoints = (id: string, points: number) => {
      credited[id] = (credited[id] ?? 0) + points;
      return true;
    };
    return credited;
  }

  it("a racer who finished, then dropped, is shown, ranked and scored; the round doesn't wait for them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3"]);
    const credited = trackCredits(room);
    const game = new FireMatchBlowShakeGame(room) as any;
    const round = game.runRound(1);

    const t0 = Date.now();
    setPlayerProgress(game, "p2", { playerName: "Player 2", stageIndex: 4, finished: true, finishedAt: t0 + 1_000, place: 1 });
    // p2 puts the phone down; the grace runs out mid-race.
    game.onPlayerDropped("p2");
    room.state.players.delete("p2");
    setPlayerProgress(game, "p1", { stageIndex: 4, finished: true, finishedAt: t0 + 2_000, place: 2 });
    setPlayerProgress(game, "p3", { stageIndex: 2 });

    // Last call for p3 only (p2 doesn't count as a straggler), then time.
    await vi.advanceTimersByTimeAsync(250);
    expect(lastBroadcast(room, "fire_update").lastCall).toBe(true);
    await vi.advanceTimersByTimeAsync(LAST_CALL_MS + 500);
    const end = lastBroadcast(room, "fire_round_end");
    expect(end.reason).toBe("last_call");
    expect(end.playerResults.map((r: { playerId: string }) => r.playerId)).toEqual(["p2", "p1", "p3"]);
    expect(end.playerResults[0]).toMatchObject({ playerName: "Player 2", rank: 1, finished: true });

    await vi.runAllTimersAsync();
    await round;
    game.scoreRound(1);
    // Three racers: the winner beat 2, so 100 + 3 × 15; p1 100 + 2 × 15.
    expect(credited).toEqual({ p2: 145, p1: 130, p3: 40 });
  });

  it("a returning racer's progress moves to their new id", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    setPlayerProgress(game, "p2", { stageIndex: 3, current: 4 });
    game.onPlayerDropped("p2");
    room.state.players.delete("p2");

    room.state.players.set("p2b", { ...createPlayer("p2b", "Player 2"), sittingOut: true });
    game.onPlayerReturned("p2", "p2b");
    expect(game.playerProgress.has("p2")).toBe(false);
    expect(game.playerProgress.get("p2b")).toMatchObject({ stageIndex: 3, current: 4 });
    // Sitting out: they no longer hold the round open.
    expect(game._racers()).toHaveLength(0);
  });

  describe("bracket heats", () => {
    function heat(...ids: string[]) {
      const h = new Heat();
      h.id = "h1";
      for (const id of ids) h.playerIds.push(id);
      return h;
    }

    it("a dropped racer who won the race still wins the heat", () => {
      const room = createRoomStub(["p1", "p2"]);
      const game = new FireMatchBlowShakeGame(room) as any;
      setPlayerProgress(game, "p1", { stageIndex: 4, finished: true, finishedAt: 1_000 });
      setPlayerProgress(game, "p2", { stageIndex: 2, current: 3 });
      game.onPlayerDropped("p1");
      room.state.players.delete("p1");

      const [a, b] = game._heatFinishers(heat("p1", "p2"));
      expect(a.playerId).toBe("p1");
      expect(a.score).toBeGreaterThan(b.score);
    });

    it("a racer back during the heat takes it (and its result) under their new id", () => {
      const room = createRoomStub(["p1", "p2"]);
      room.resolvePlayerId = (id: string) => (id === "p1" ? "p1b" : room.state.players.has(id) ? id : null);
      const game = new FireMatchBlowShakeGame(room) as any;
      setPlayerProgress(game, "p1", { stageIndex: 4, finished: true, finishedAt: 1_000 });
      setPlayerProgress(game, "p2", { stageIndex: 1 });
      game.onPlayerDropped("p1");
      room.state.players.delete("p1");
      room.state.players.set("p1b", { ...createPlayer("p1b", "Player 1"), sittingOut: true });
      game.onPlayerReturned("p1", "p1b");

      const h = heat("p1", "p2");
      const finishers = game._heatFinishers(h);
      expect([...h.playerIds]).toEqual(["p1b", "p2"]);
      expect(finishers[0].playerId).toBe("p1b");
      expect(finishers[0].score).toBeGreaterThan(finishers[1].score);
    });

    it("a place nobody raced this heat ranks below a racer who never moved", () => {
      const room = createRoomStub(["p2"]);
      const game = new FireMatchBlowShakeGame(room) as any;
      setPlayerProgress(game, "p2"); // raced, made no progress
      const [absent, idle] = game._heatFinishers(heat("gone", "p2"));
      expect(absent).toEqual({ playerId: "gone", score: -1 });
      expect(idle.score).toBe(0);
    });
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
      stageTargets: [16, 30, 80, 30],
    };
    game.roundStartedAt = Date.now();
    game.roundEndAt = Date.now() + 42_000;
    setPlayerProgress(game, "p1", {
      stageIndex: 1,
      current: 5,
      target: 30,
    });
    setPlayerProgress(game, "p2", {
      stageIndex: 4,
      current: 0,
      target: 30,
      finished: true,
      finishedAt: Date.now() + 1,
      place: 1,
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
        timeLeftMs: 42_000,
        players: expect.arrayContaining([
          expect.objectContaining({
            playerId: "p1",
            stage: "blow",
            current: 5,
            target: 30,
            finished: false,
          }),
          expect.objectContaining({
            playerId: "p2",
            stage: "extinguish",
            finished: true,
            place: 1,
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
      stageTargets: [16, 30, 80, 30],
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
    await vi.advanceTimersByTimeAsync(250 + 4_000);
    await practice;

    // round_end (4 s) + countdown (3 s) + mount grace (0.5 s), then the real
    // round 1 (t ≈ 11.75 s → ends ≈ 21.75 s). The practice safety net fires at
    // practice-start + 12 s — mid-way through this round.
    await vi.advanceTimersByTimeAsync(7_500);
    room.state.isPracticeRound = false;
    let resolved = false;
    const round1 = game.runRound(1).then(() => {
      resolved = true;
    });
    await vi.advanceTimersByTimeAsync(5_000); // t ≈ 16.75 s
    expect(resolved).toBe(false);
    expect(game.roundResults.has(1)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await round1;
    expect(resolved).toBe(true);
  });

  it("GX-05: a stale practice result is never scored as round 1", async () => {
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    game.roundResults.set(1, {
      playerResults: [{ playerId: "p1", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 1 }],
    });
    // Round 1 has nobody active → returns early, must not leave practice data.
    room.state.players.get("p1").isEliminated = true;
    await game.runRound(1);
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
  });

  it("G17-1: a reported-dead sensor no longer auto-skips the stage — the player taps through instead", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    const client = getClient(room, "p1");
    setPlayerProgress(game, "p1", { stageIndex: 2, target: 80, stageEnteredAt: Date.now() });
    game.roundEndAt = Date.now() + 60_000;

    game.handleInput(client, { action: "fire_sensor_status", sensor: "motion", available: false });
    vi.advanceTimersByTime(15_000);
    game._broadcastUpdate(true);
    expect(game.playerProgress.get("p1").stageIndex).toBe(2);

    for (let i = 0; i < 80 / GAINS.shakeTap; i++) game.handleInput(client, { action: "fire_shake_tap" });
    expect(game.playerProgress.get("p1").stageIndex).toBe(3);
  });

  it("G17-1: real sensor input clears a dead-sensor report; malformed reports are ignored", () => {
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    const client = getClient(room, "p1");
    setPlayerProgress(game, "p1", { stageIndex: 2, target: 80 });

    game.handleInput(client, { action: "fire_sensor_status", sensor: "motion", available: false });
    expect(game.sensorUnavailable.get("p1").has("motion")).toBe(true);
    expect(() => game.handleInput(client, { action: "fire_sensor_status", sensor: 5, available: "no" })).not.toThrow();
    game.handleInput(client, { action: "fire_shake", magnitude: 2 });
    expect(game.sensorUnavailable.get("p1").has("motion")).toBe(false);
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
    game.handleInput(getClient(room, "p1"), { action: "fire_strike" });
    await vi.runAllTimersAsync();
    await roundPromise;
    game.scoreRound(1);
    expect(room.state.players.get("p3").score).toBe(0);
    expect(game.roundResults.get(1).playerResults.map((r: { playerId: string }) => r.playerId).sort()).toEqual(["p1", "p2"]);
  });

  it("GX-08: a reconnect after the round ended keeps the player's round result", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    game.roundResults.set(1, {
      playerResults: [
        { playerId: "p1", finished: true, stagesCompleted: 4, stageProgress: 0, finishedAt: 1 },
        { playerId: "p2", finished: false, stagesCompleted: 1, stageProgress: 0.1, finishedAt: 0 },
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

  it("a mid-game sensor grant survives a refresh", () => {
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    room.state.players.get("p1").micPermission = "unknown";
    game.handleInput(getClient(room, "p1"), { action: "fire_sensor_status", sensor: "mic", available: true });
    game.onPlayerReconnected("p1", "p1b", { sessionId: "p1b" });
    expect(game.sensorGranted.get("p1b")?.has("mic")).toBe(true);
    expect(game.sensorGranted.has("p1")).toBe(false);
  });

  it("GX-11: stage completion no longer broadcasts the unused fire_player_* events", () => {
    const room = createRoomStub(["p1"]);
    const game = new FireMatchBlowShakeGame(room) as any;
    setPlayerProgress(game, "p1", { stageIndex: 0, current: 15, target: 16 });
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
    setPlayerProgress(game, "p1", { stageIndex: 1, current: 2, target: 30 });
    game.lastRoundStart = { round: 1, totalDurationMs: 60_000, serverTimestamp: 0, stageTargets: [16, 30, 80, 30] };
    game.roundResolve = vi.fn();
    game._endRound(1, "time_up");
    const client = getClient(room, "p1");
    client.send.mockClear();
    game.sendRoundStateSync(client);
    expect(client.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["fire_round_start", "fire_round_end"]);
  });
});
