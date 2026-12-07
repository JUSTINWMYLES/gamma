import { afterEach, describe, expect, it, vi } from "vitest";
import WesternStandoffGame, {
  DUEL_DISCONNECT_GRACE_MS,
  NO_MOTION_HANDICAP_MS,
} from "../src/games/registry-44-western-standoff";
import {
  normalizeOrientation,
  shortestAngleDelta,
  validateShotPose,
  pickDeterministicWinner,
} from "../src/games/registry-44-western-standoff/westernStandoffLogic";
import { buildBracket } from "../src/utils/bracket";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    currentMatchOpponentId: "",
    micPermission: "granted",
    motionPermission: "granted",
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2"], tvIds: string[] = []) {
  const names = ["Alex", "Blair", "Casey", "Drew"];
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, names[index] ?? id)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-44-western-standoff",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "ffa",
      },
      players,
      bracket: buildBracket(playerIds, 7),
    },
    broadcast: vi.fn(),
    clients: [...playerIds, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

function createMatch(overrides: Record<string, unknown> = {}) {
  return {
    matchId: "heat-1",
    player1Id: "p1",
    player2Id: "p2",
    bracketRound: 1,
    isPractice: false,
    stage: "live",
    calibrations: new Map([
      ["p1", { alpha: 0, beta: 0, gamma: 0 }],
      ["p2", { alpha: 180, beta: 0, gamma: 0 }],
    ]),
    readyPlayerIds: new Set(["p1", "p2"]),
    drawAt: 1_000,
    ended: false,
    winnerId: "",
    loserId: "",
    shooterId: "",
    reactionMs: 0,
    resolutionReason: "",
    timeoutSeed: 123,
    stageEndsAt: 0,
    noMotionPlayerIds: new Set<string>(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("westernStandoffLogic", () => {
  it("normalizes alpha and rejects incomplete orientation payloads", () => {
    expect(normalizeOrientation({ alpha: -10, beta: 5, gamma: 90 })).toEqual({
      alpha: 350,
      beta: 5,
      gamma: 90,
    });

    expect(normalizeOrientation({ alpha: 0, beta: 0 })).toBeNull();
  });

  it("measures wraparound turns and validates the draw pose", () => {
    expect(shortestAngleDelta(350, 170)).toBe(180);

    expect(
      validateShotPose(
        { alpha: 350, beta: 0, gamma: 0 },
        { alpha: 170, beta: 20, gamma: 90 },
      ),
    ).toEqual({ valid: true, turnedAround: true, aimed: true });

    expect(
      validateShotPose(
        { alpha: 0, beta: 0, gamma: 0 },
        { alpha: 180, beta: 85, gamma: 20 },
      ),
    ).toEqual({ valid: false, turnedAround: true, aimed: false });
  });

  it("picks timeout winners deterministically", () => {
    expect(pickDeterministicWinner([], 10)).toBe("");
    expect(pickDeterministicWinner(["solo"], 10)).toBe("solo");

    const first = pickDeterministicWinner(["p1", "p2"], 99);
    const second = pickDeterministicWinner(["p1", "p2"], 99);

    expect(first).toBe(second);
    expect(["p1", "p2"]).toContain(first);
  });
});

describe("WesternStandoffGame shot handling", () => {
  it("rejects an early shot before draw even when orientation data is bad", () => {
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const player = getClient(room, "p1");

    game.currentMatch = createMatch({ stage: "calibrating" });

    game.handleInput(player, { action: "standoff_shoot", alpha: Number.NaN, beta: 0, gamma: 0 });

    expect(player.send).toHaveBeenCalledWith(
      "standoff_invalid_shot",
      expect.objectContaining({ reason: "too_early" }),
    );
  });

  it("rejects invalid live shots after calibration and resolves valid ones", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:02.000Z"));

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const player = getClient(room, "p1");

    game.currentMatch = createMatch({ drawAt: Date.now() - 250 });

    game.handleInput(player, {
      action: "standoff_shoot",
      alpha: 25,
      beta: 0,
      gamma: 90,
    });

    expect(player.send).toHaveBeenLastCalledWith(
      "standoff_invalid_shot",
      expect.objectContaining({ reason: "not_turned" }),
    );
    expect(game.currentMatch.ended).toBe(false);

    game.handleInput(player, {
      action: "standoff_shoot",
      alpha: 180,
      beta: 10,
      gamma: 90,
    });

    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.winnerId).toBe("p1");
    expect(game.currentMatch.loserId).toBe("p2");
    expect(game.currentMatch.shooterId).toBe("p1");
    expect(game.currentMatch.reactionMs).toBe(250);

    const resultPayload = room.broadcast.mock.calls.find(
      ([type]: [string]) => type === "standoff_match_result",
    )?.[1];

    expect(resultPayload).toEqual(
      expect.objectContaining({
        winnerId: "p1",
        loserId: "p2",
        shooterId: "p1",
        reason: "shot",
      }),
    );
  });
});

describe("WesternStandoffGame reconnect + duel flow", () => {
  it("migrates sessionId keyed match state, cached payloads, and bracket entries on reconnect", () => {
    const room = createRoomStub(["old-p1", "p2"]);
    room.state.bracket = buildBracket(["old-p1", "p2"], 13);
    room.state.bracket.rounds[0]?.heats[0]?.advancingIds.push("old-p1");

    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch({
      player1Id: "old-p1",
      winnerId: "old-p1",
      shooterId: "old-p1",
      calibrations: new Map([
        ["old-p1", { alpha: 0, beta: 0, gamma: 0 }],
        ["p2", { alpha: 180, beta: 0, gamma: 0 }],
      ]),
      readyPlayerIds: new Set(["old-p1", "p2"]),
    });
    game.tailSnapshot = { type: "standoff_match_result", payload: { winnerId: "old-p1", loserId: "p2" } };

    game.onPlayerReconnected("old-p1", "new-p1", { sessionId: "new-p1" });

    expect(game.currentMatch.player1Id).toBe("new-p1");
    expect(game.currentMatch.winnerId).toBe("new-p1");
    expect(game.currentMatch.shooterId).toBe("new-p1");
    expect(game.currentMatch.calibrations.has("old-p1")).toBe(false);
    expect(game.currentMatch.calibrations.get("new-p1")).toEqual({ alpha: 0, beta: 0, gamma: 0 });
    expect(game.currentMatch.readyPlayerIds.has("old-p1")).toBe(false);
    expect(game.currentMatch.readyPlayerIds.has("new-p1")).toBe(true);

    expect(game.tailSnapshot.payload).toEqual({ winnerId: "new-p1", loserId: "p2" });

    const heat = room.state.bracket.rounds[0]?.heats[0];
    expect([...heat.playerIds]).toContain("new-p1");
    expect([...heat.playerIds]).not.toContain("old-p1");
    expect([...heat.advancingIds]).toContain("new-p1");
    expect([...heat.advancingIds]).not.toContain("old-p1");
  });

  it("runs a duel from preview through draw and resolves on a valid shot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const player1 = getClient(room, "p1");
    const player2 = getClient(room, "p2");
    game.bracketSeed = 77;

    const duelPromise = game._runDuel({
      matchId: "heat-7",
      player1Id: "p1",
      player2Id: "p2",
      player1Name: "Alex",
      player2Name: "Blair",
      bracketRound: 1,
      isPractice: false,
    });

    expect(room.broadcast).toHaveBeenCalledWith(
      "standoff_match_preview",
      expect.objectContaining({ matchId: "heat-7", player1Id: "p1", player2Id: "p2" }),
    );

    await vi.advanceTimersByTimeAsync(10_000);
    expect(game.currentMatch.stage).toBe("calibrating");

    game.handleInput(player1, { action: "standoff_calibrate_done", alpha: 0, beta: 0, gamma: 0 });
    game.handleInput(player2, {
      action: "standoff_calibrate_done",
      alpha: 180,
      beta: 0,
      gamma: 0,
    });
    await Promise.resolve();

    expect(player1.send).toHaveBeenCalledWith(
      "standoff_calibration_saved",
      expect.objectContaining({ readyCount: 1, totalCount: 2 }),
    );
    expect(player2.send).toHaveBeenCalledWith(
      "standoff_calibration_saved",
      expect.objectContaining({ readyCount: 2, totalCount: 2 }),
    );

    await vi.advanceTimersByTimeAsync(3_000);
    expect(game.currentMatch.stage).toBe("live");

    game.handleInput(player1, {
      action: "standoff_shoot",
      alpha: 180,
      beta: 15,
      gamma: 90,
    });

    const outcome = await duelPromise;

    expect(outcome).toEqual(
      expect.objectContaining({
        winnerId: "p1",
        loserId: "p2",
        shooterId: "p1",
        reason: "shot",
        isPractice: false,
      }),
    );

    expect(room.state.roundDurationSecs).toBe(12);
    expect(room.broadcast.mock.calls.map(([type]: [string]) => type)).toEqual(
      expect.arrayContaining([
        "standoff_match_preview",
        "standoff_calibrate_start",
        "standoff_ready",
        "standoff_paces_countdown",
        "standoff_draw",
        "standoff_match_result",
      ]),
    );
  });

  it("ignores stale live timeout timers after a duel resolves early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;

    game.currentMatch = createMatch({ matchId: "m1", stage: "live", drawAt: Date.now() });
    const firstWait = game._waitForLiveResolution(12_000);

    await vi.advanceTimersByTimeAsync(1_000);
    game._resolveCurrentMatch({
      winnerId: "p1",
      loserId: "p2",
      shooterId: "p1",
      reactionMs: 1_000,
      reason: "shot",
    });
    await firstWait;

    game.currentMatch = createMatch({
      matchId: "m2",
      stage: "live",
      drawAt: Date.now(),
      ended: false,
      winnerId: "",
      loserId: "",
      shooterId: "",
      reactionMs: 0,
      resolutionReason: "",
      timeoutSeed: 456,
    });

    const secondWait = game._waitForLiveResolution(12_000);

    await vi.advanceTimersByTimeAsync(11_000);
    expect(game.currentMatch.ended).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    await secondWait;

    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.resolutionReason).toBe("timeout");
  });

  it("teardown clears pending calibration/live waits without hanging", async () => {
    vi.useFakeTimers();

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;

    game.currentMatch = createMatch({ matchId: "m-cal", stage: "calibrating" });
    const calibrationWait = game._waitForCalibration(20_000);

    await vi.advanceTimersByTimeAsync(250);
    game.teardown();
    await calibrationWait;

    expect(game.currentMatch).toBeNull();
    expect(game.calibrationResolve).toBeNull();

    game.currentMatch = createMatch({ matchId: "m-live", stage: "live", drawAt: Date.now() });
    const liveWait = game._waitForLiveResolution(12_000);

    await vi.advanceTimersByTimeAsync(250);
    game.teardown();
    await liveWait;

    expect(game.currentMatch).toBeNull();
    expect(game.matchResolve).toBeNull();
  });
});

describe("WesternStandoffGame audit fixes", () => {
  it("declares 2–16 players and keeps cumulative scores on load (GX-06/GX-07)", async () => {
    expect((WesternStandoffGame as any).minPlayers).toBe(2);
    expect((WesternStandoffGame as any).maxPlayers).toBe(16);
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.roomCode = "WILD";
    room.state.players.get("p1").score = 4;
    const game = new WesternStandoffGame(room) as any;
    await game.onLoad();
    expect(room.state.players.get("p1").score).toBe(4);
  });

  it("seeds the bracket from the room, not the clock (G44-4)", async () => {
    const draw = async () => {
      const room = createRoomStub(["p1", "p2", "p3", "p4"]);
      room.state.roomCode = "WILD";
      const game = new WesternStandoffGame(room) as any;
      await game.onLoad();
      return room.state.bracket.rounds[0].heats.map((h: any) => [...h.playerIds].join("v")).join("|");
    };
    const first = await draw();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    expect(await draw()).toBe(first);
  });

  it("lets a no-motion duelist fire after the handicap instead of auto-losing (G44-1)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:10.000Z"));
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const p1 = getClient(room, "p1");

    game.currentMatch = createMatch({ stage: "calibrating", calibrations: new Map(), readyPlayerIds: new Set() });
    game.handleInput(p1, { action: "standoff_calibrate_done", noMotion: true });
    expect(p1.send).toHaveBeenCalledWith(
      "standoff_calibration_saved",
      expect.objectContaining({ noMotion: true, handicapMs: NO_MOTION_HANDICAP_MS }),
    );

    game.currentMatch.stage = "live";
    game.currentMatch.drawAt = Date.now();

    // The old fallback shot ({0,0,0}) — too soon: handicap, not "not_turned".
    vi.advanceTimersByTime(NO_MOTION_HANDICAP_MS - 500);
    game.handleInput(p1, { action: "standoff_shoot", alpha: 0, beta: 0, gamma: 0, noMotion: true });
    expect(p1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "handicap" }));
    expect(game.currentMatch.ended).toBe(false);

    vi.advanceTimersByTime(500);
    game.handleInput(p1, { action: "standoff_shoot", alpha: 0, beta: 0, gamma: 0, noMotion: true });
    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.winnerId).toBe("p1");
    expect(game.currentMatch.reactionMs).toBe(NO_MOTION_HANDICAP_MS);
  });

  it("still pose-checks a duelist who calibrated with motion data", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const p1 = getClient(room, "p1");
    game.currentMatch = createMatch({ drawAt: Date.now() - 5_000 });
    game.handleInput(p1, { action: "standoff_shoot", alpha: 0, beta: 0, gamma: 0, noMotion: true });
    expect(p1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "not_turned" }));
  });

  it("rejects non-number orientation fields instead of coercing them", () => {
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const p1 = getClient(room, "p1");
    game.currentMatch = createMatch({ stage: "calibrating", calibrations: new Map(), readyPlayerIds: new Set() });
    game.handleInput(p1, { action: "standoff_calibrate_done", alpha: null, beta: "5", gamma: true });
    expect(p1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "invalid_orientation" }));
    expect(() => game.handleInput(p1, { action: 42 })).not.toThrow();
  });

  it("forfeits a duelist gone longer than the duel grace, not the 30 s reconnect grace (G44-3)", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch({ drawAt: Date.now() });
    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = Date.now();

    game._monitorCurrentMatch();
    expect(game.currentMatch.ended).toBe(false); // still inside the duel grace

    vi.advanceTimersByTime(DUEL_DISCONNECT_GRACE_MS + 1);
    game._monitorCurrentMatch();
    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.winnerId).toBe("p1");
    expect(game.currentMatch.resolutionReason).toBe("disconnect");
  });

  it("awards a live timeout to the connected duelist over one who just dropped (G44-3)", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      game.currentMatch = createMatch({ timeoutSeed: seed });
      const p1 = room.state.players.get("p1");
      p1.isConnected = false;
      p1.disconnectedAt = Date.now();
      game._resolveLiveTimeout(game.currentMatch);
      expect(game.currentMatch.winnerId).toBe("p2");
    }
  });

  it("scores byes and wins live so the champion beats the runner-up; champion found in any heat (G44-2/G44-4)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.roomCode = "WILD";
    const game = new WesternStandoffGame(room) as any;
    await game.onLoad();
    game.hasPracticeRound = () => false;

    const scoresDuringBracket: number[] = [];
    game._runDuel = async (options: any) => {
      scoresDuringBracket.push([...room.state.players.values()].reduce((sum: number, p: any) => sum + p.score, 0));
      // Lower-sorted id always wins, to keep the outcome deterministic.
      const [winnerId, loserId] = [options.player1Id, options.player2Id].sort();
      return { winnerId, loserId, shooterId: winnerId, reactionMs: 300, reason: "shot", isPractice: false };
    };

    const run = game.runRounds();
    await vi.runAllTimersAsync();
    await run;

    const scores = Object.fromEntries([...room.state.players.values()].map((p: any) => [p.id, p.score]));
    const complete = room.broadcast.mock.calls.find(([type]: [string]) => type === "standoff_tournament_complete")?.[1];
    expect(complete.championId).toBe("p1");
    expect(scores.p1).toBe(2); // two advancements
    expect(scores[complete.runnerUpId]).toBe(1);
    expect(scores.p1).toBeGreaterThan(scores[complete.runnerUpId]);
    expect(scoresDuringBracket[scoresDuringBracket.length - 1]).toBeGreaterThan(0); // standings update mid-tournament
  });

  it("names the champion from whichever final-round heat has the sole advancer (G44-2)", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    room.state.bracket = buildBracket(["p1", "p2", "p3", "p4"], 3);
    const [heatA, heatB] = room.state.bracket.rounds[0].heats;
    heatA.status = "complete"; // both players dropped: no advancer
    heatB.status = "complete";
    heatB.advancingIds.push(heatB.playerIds[1]);
    const game = new WesternStandoffGame(room) as any;
    expect(game._findChampion()).toEqual({ championId: heatB.playerIds[1], runnerUpId: heatB.playerIds[0] });
  });

  it("syncs a TV with the live duel and remaining time, and a duelist with its calibration (GX-02/G44-4)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3"], ["tv"]);
    const game = new WesternStandoffGame(room) as any;
    game.bracketInitPayload = { totalPlayers: 3, totalRounds: 2 };
    game.currentMatch = createMatch({ drawAt: Date.now() - 9_000, stageEndsAt: Date.now() + 3_000 });

    const tv = getClient(room, "tv");
    game.requestRoundStateSync(tv);
    expect(tv.send.mock.calls.map(([type]: [string]) => type)).toEqual([
      "standoff_bracket_init",
      "standoff_match_preview",
      "standoff_draw",
    ]);
    expect(tv.send.mock.calls[2][1]).toEqual(expect.objectContaining({ timeoutMs: 3_000 }));

    const spectator = getClient(room, "p3");
    game.requestRoundStateSync(spectator);
    expect(spectator.send.mock.calls.map(([type]: [string]) => type)).toContain("standoff_draw");
    expect(spectator.send.mock.calls.map(([type]: [string]) => type)).not.toContain("standoff_calibration_saved");

    const duelist = getClient(room, "p2");
    game.requestRoundStateSync(duelist);
    const saved = duelist.send.mock.calls.find(([type]: [string]) => type === "standoff_calibration_saved")?.[1];
    expect(saved).toEqual(expect.objectContaining({ baseline: { alpha: 180, beta: 0, gamma: 0 }, noMotion: false }));
  });

  it("replays the last duel result to a TV that joins between duels (GX-02)", () => {
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch();
    game._resolveCurrentMatch({ winnerId: "p1", loserId: "p2", shooterId: "p1", reactionMs: 400, reason: "shot" });
    game.currentMatch = null;

    const tv = getClient(room, "tv");
    game.requestRoundStateSync(tv);
    expect(tv.send).toHaveBeenCalledWith("standoff_match_result", expect.objectContaining({ winnerId: "p1" }));
  });
});
