import { afterEach, describe, expect, it, vi } from "vitest";
import HotPotatoGame from "../src/games/registry-07-hot-potato";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2", "p3"]) {
  const names = ["Alex", "Blair", "Casey", "Drew", "Emery"];
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, names[index] ?? id)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-07-hot-potato",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 20,
      gameConfig: {
        roundCount: 5,
        timeLimitSecs: 20,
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

function createRound(overrides: Record<string, unknown> = {}) {
  return {
    potatoDeviceId: "p1",
    holderId: "p2",
    targetId: "p3",
    timerEndsAt: Date.now() + 5_000,
    exploded: false,
    passCount: 4,
    passCounts: new Map<string, number>(),
    handoffs: [] as { giverId: string; ms: number }[],
    heatAt: [] as number[],
    heat: 0,
    votes: new Map<string, string>(),
    votingOpen: false,
    juryCount: 0,
    deviceReclaimed: false,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("HotPotatoGame timer cadence", () => {
  it("explodes on expiry without broadcasting redundant timer ticks", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    const potatoClient = getClient(room, "p1");
    const resolve = vi.fn();

    game.round = createRound({ timerEndsAt: Date.now() - 1 });
    game.roundResolve = resolve;

    game._timerTick();

    expect(room.broadcast.mock.calls.map(([type]: [string]) => type)).not.toContain("potato_timer");
    expect(potatoClient.send).toHaveBeenCalledWith("potato_play_sound", {});
    expect(room.broadcast).toHaveBeenCalledWith("potato_exploded", {
      holderId: "p2",
      holderName: "Blair",
      targetId: "p3",
      targetName: "Casey",
      passCount: 4,
      juryExpected: true,
    });
    expect(resolve).toHaveBeenCalledOnce();
  });

  it("still explodes immediately when the potato device disconnects", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:01:00.000Z"));

    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;

    room.state.players.get("p1").isConnected = false;
    game.round = createRound({ timerEndsAt: Date.now() + 10_000 });

    game._timerTick();

    expect(room.broadcast.mock.calls.map(([type]: [string]) => type)).not.toContain("potato_timer");
    expect(room.broadcast).toHaveBeenCalledWith("potato_exploded", expect.objectContaining({
      holderId: "p2",
      targetId: "p3",
      passCount: 4,
    }));
  });
});

// ── Audit fixes (G07-*, GX-*) ─────────────────────────────────────────────────

function createRoomWithDisplay(playerIds: string[] = ["p1", "p2", "p3"]) {
  const room = createRoomStub(playerIds);
  room.state.roomCode = "ABCD";
  room.clients.push({ sessionId: "tv", send: vi.fn() });
  room.getViewScreenSessionIds = () => new Set(["tv"]);
  return room;
}

function sentTypes(client: any): string[] {
  return client.send.mock.calls.map((call: unknown[]) => call[0] as string);
}

function startRound(game: any, roundNum = 1) {
  const promise = game.runRound(roundNum);
  return promise as Promise<void>;
}

describe("HotPotatoGame metadata (GX-07)", () => {
  it("declares the catalog's 2–12 player range", () => {
    expect(HotPotatoGame.minPlayers).toBe(2);
    expect(HotPotatoGame.maxPlayers).toBe(12);
  });
});

describe("HotPotatoGame accept validation (G07-1)", () => {
  it("ignores a double-tap: the second accept can't credit a pass to the next target", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const rd = game.round;
    const device = getClient(room, rd.potatoDeviceId);
    const firstTarget = rd.targetId;

    vi.advanceTimersByTime(1_500);
    game.handleInput(device, { action: "potato_accept", passNumber: 0 });
    expect(rd.passCount).toBe(1);
    expect(rd.holderId).toBe(firstTarget);
    const secondTarget = rd.targetId;

    // Double-tap: same pass number, a few ms later.
    vi.advanceTimersByTime(80);
    game.handleInput(device, { action: "potato_accept", passNumber: 0 });
    // Even with the fresh pass number it's too soon for a real hand-off.
    game.handleInput(device, { action: "potato_accept", passNumber: 1 });

    expect(rd.passCount).toBe(1);
    expect(rd.holderId).toBe(firstTarget);
    expect(rd.passCounts.get(secondTarget) ?? 0).toBe(0);
    expect(rd.handoffs).toHaveLength(1);
    game.teardown();
  });

  it("rejects an instant self-offload right after the target is shown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const rd = game.round;
    const device = getClient(room, rd.potatoDeviceId);

    game.handleInput(device, { action: "potato_accept", passNumber: 0 });
    expect(rd.passCount).toBe(0);

    vi.advanceTimersByTime(1_200);
    game.handleInput(device, { action: "potato_accept", passNumber: 0 });
    expect(rd.passCount).toBe(1);
    game.teardown();
  });

  it("only the potato device can accept and malformed payloads are ignored", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const rd = game.round;
    vi.advanceTimersByTime(2_000);

    const other = room.clients.find((c: { sessionId: string }) => c.sessionId !== rd.potatoDeviceId);
    game.handleInput(other, { action: "potato_accept", passNumber: 0 });
    game.handleInput(getClient(room, rd.potatoDeviceId), { action: "potato_accept", passNumber: "0" });
    game.handleInput(getClient(room, rd.potatoDeviceId), null);
    expect(rd.passCount).toBe(0);
    game.teardown();
  });
});

describe("HotPotatoGame pass dispute (G07-1 self-offload)", () => {
  function passOnce(room: any, game: any) {
    const rd = game.round;
    const device = getClient(room, rd.potatoDeviceId);
    const before = rd.holderId;
    const credited = rd.targetId;
    vi.advanceTimersByTime(1_500);
    game.handleInput(device, { action: "potato_accept", passNumber: rd.passCount });
    return { rd, before, credited };
  }

  it("the credited player's own phone can undo a pass they never received", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const { rd, before, credited } = passOnce(room, game);
    // The holder tapped the target's name themselves.
    expect(rd.holderId).toBe(credited);
    const accepted = room.broadcast.mock.calls.find((c: unknown[]) => c[0] === "potato_accepted")[1];
    expect(accepted).toMatchObject({ acceptorId: credited, passNumber: 1, disputeMs: 8_000 });

    if (credited === rd.potatoDeviceId) return; // can't dispute from the potato itself
    game.handleInput(getClient(room, credited), { action: "potato_not_me" });

    expect(rd.holderId).toBe(before);
    expect(rd.passCount).toBe(0);
    expect(rd.passCounts.get(credited) ?? 0).toBe(0);
    expect(rd.handoffs).toHaveLength(0); // an undone pass can't win fastest hands
    expect(rd.targetId).toBe(credited); // the potato is pointed at them again
    expect(room.broadcast).toHaveBeenCalledWith("potato_target", expect.objectContaining({ holderId: before, targetId: credited }));
    expect(room.broadcast).toHaveBeenCalledWith("potato_pass_disputed", expect.objectContaining({ passNumber: 0 }));
    const device = getClient(room, rd.potatoDeviceId);
    expect(device.send).toHaveBeenLastCalledWith("potato_show_target", expect.objectContaining({ targetId: credited, passNumber: 0 }));

    // Only once: a second "Not me" does nothing.
    game.handleInput(getClient(room, credited), { action: "potato_not_me" });
    expect(rd.holderId).toBe(before);
    game.teardown();
  });

  it("a dispute is refused from anyone else, from the potato phone, or after the window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const { rd, credited } = passOnce(room, game);

    const bystander = room.clients.find((c: { sessionId: string }) => c.sessionId !== credited && c.sessionId !== rd.potatoDeviceId);
    game.handleInput(bystander, { action: "potato_not_me" });
    game.handleInput(getClient(room, rd.potatoDeviceId), { action: "potato_not_me" });
    expect(rd.holderId).toBe(credited);

    vi.advanceTimersByTime(8_100);
    game.handleInput(getClient(room, credited), { action: "potato_not_me" });
    expect(rd.holderId).toBe(credited);
    expect(rd.passCount).toBe(1);
    game.teardown();
  });
});

describe("HotPotatoGame connected-only picks (G07-2)", () => {
  it("never picks an in-grace disconnected player as the potato device or a target", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));

    for (let round = 1; round <= 10; round++) {
      const room = createRoomStub(["p1", "p2", "p3", "p4"]);
      room.state.roomCode = `R${round}`;
      const p3 = room.state.players.get("p3");
      p3.isConnected = false;
      p3.disconnectedAt = Date.now() - 1_000; // still inside reconnect grace
      const game = new HotPotatoGame(room) as any;
      void startRound(game, round);
      expect(game.round.potatoDeviceId).not.toBe("p3");
      expect(game.round.targetId).not.toBe("p3");
      game.teardown();
    }
  });

  it("skips the round (and says why on resync) with fewer than 2 connected players", async () => {
    const room = createRoomWithDisplay(["p1", "p2"]);
    room.state.players.get("p2").isConnected = false;
    room.state.players.get("p2").disconnectedAt = Date.now() - 500;
    const game = new HotPotatoGame(room) as any;
    await game.runRound(1);
    expect(room.broadcast).toHaveBeenCalledWith("round_skipped", expect.anything());

    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(tv.send).toHaveBeenCalledWith("round_skipped", { reason: expect.any(String) });
  });

  it("tolerates a brief potato-device disconnect but explodes once it lasts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ timerEndsAt: Date.now() + 30_000 });
    const device = room.state.players.get("p1");
    device.isConnected = false;
    device.disconnectedAt = Date.now();

    game._timerTick();
    expect(game.round.exploded).toBe(false);

    vi.advanceTimersByTime(5_000);
    game._timerTick();
    expect(game.round.exploded).toBe(true);
  });

  it("explodes when the potato phone's owner is no longer active, even though it is connected", () => {
    vi.useFakeTimers();
    for (const inactive of [{ sittingOut: true }, { isEliminated: true }]) {
      const room = createRoomStub();
      const game = new HotPotatoGame(room) as any;
      game.round = createRound({ timerEndsAt: Date.now() + 30_000 });
      // The room drops a sitting-out player's input: no pass could be accepted.
      Object.assign(room.state.players.get("p1"), inactive);
      game._timerTick();
      expect(game.round.exploded).toBe(true);
      game.teardown();
    }
  });

  it("never hands the potato to a sitting-out returner, nor seats them on the jury", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    // p4 came back after a drop: connected, but sitting out until the next round.
    room.state.players.get("p4").sittingOut = true;
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ seedKey: "s", targetShownAt: 0, timerEndsAt: Date.now() + 30_000 });
    for (let pass = 0; pass < 12; pass++) {
      game._retarget([game.round.targetId]);
      expect(game.round.targetId).not.toBe("p4");
      game.round.passCount++;
    }
    game.round = createRound({ exploded: true, votingOpen: true });
    expect(game._waitBlockingVoterIds()).toEqual(["p1"]); // p2/p3 accused, p4 sitting out
    game.teardown();
  });

  it("re-targets the potato phone when the target is dropped", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ seedKey: "t", targetShownAt: 0, timerEndsAt: Date.now() + 30_000 });

    room.state.players.get("p3").isConnected = false;
    game.onPlayerDropped("p3");

    expect(game.round.targetId).not.toBe("p3");
    expect(game.round.targetId).not.toBe(game.round.holderId);
    expect(getClient(room, "p1").send).toHaveBeenCalledWith(
      "potato_show_target",
      expect.objectContaining({ targetId: game.round.targetId }),
    );
  });
});

describe("HotPotatoGame hidden fuse (G07-3)", () => {
  it("never broadcasts the fuse length", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const payload = room.broadcast.mock.calls.find(([t]: [string]) => t === "potato_round_start")?.[1];
    expect(payload).toBeDefined();
    expect(payload).not.toHaveProperty("timerDurationMs");
    game.teardown();
  });

  it("jitters the fuse per round instead of a fixed 20 s − 2 s/round schedule", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    vi.spyOn(Math, "random").mockImplementation(() => {
      throw new Error("Math.random must not be used");
    });

    const fuses: number[] = [];
    for (let nonce = 0; nonce < 12; nonce++) {
      const room = createRoomStub();
      room.state.roomCode = "FUSE";
      const game = new HotPotatoGame(room) as any;
      game.gameNonce = nonce;
      void startRound(game, 1);
      const fuse = game.round.timerEndsAt - Date.now();
      fuses.push(fuse);
      expect(fuse).toBeGreaterThanOrEqual(8_000);
      expect(fuse).toBeLessThanOrEqual(26_000);
      game.teardown();
    }
    expect(new Set(fuses).size).toBeGreaterThan(6);
  });
});

describe("HotPotatoGame round-state sync (GX-02 / GX-03 / GX-05 / GX-08)", () => {
  it("sends a display the shared pass snapshot, target included (never the potato phone's pass token)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T00:00:00.000Z"));
    const room = createRoomWithDisplay();
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const rd = game.round;
    vi.advanceTimersByTime(1_500);
    game.handleInput(getClient(room, rd.potatoDeviceId), { action: "potato_accept", passNumber: 0 });

    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["potato_round_start", "potato_accepted", "potato_target"]);
    expect(tv.send).toHaveBeenCalledWith("potato_target", expect.objectContaining({
      holderId: rd.holderId,
      targetId: rd.targetId,
      passNumber: 1,
    }));
    expect(tv.send).toHaveBeenCalledWith("potato_accepted", expect.objectContaining({
      acceptorId: rd.holderId,
      acceptorName: room.state.players.get(rd.holderId).name,
      passNumber: 1,
    }));
    game.teardown();
  });

  it("sends the vote snapshot with the live tally and the voter's confirmation", () => {
    vi.useFakeTimers();
    const room = createRoomWithDisplay(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, votingOpen: true, votes: new Map([["p4", "p3"]]) });
    game.votingEndsAt = Date.now() + 10_000;

    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["potato_vote_start", "potato_vote_update"]);
    // Jury: p1 (the potato phone's owner) and p4 — p2/p3 are on trial.
    expect(tv.send).toHaveBeenCalledWith("potato_vote_update", { votesIn: 1, totalVoters: 2, votedIds: ["p4"] });
    expect(tv.send).toHaveBeenCalledWith("potato_vote_start", expect.objectContaining({ voterIds: ["p1", "p4"], potatoDeviceId: "p1" }));

    const voter = getClient(room, "p4");
    game.sendRoundStateSync(voter);
    expect(sentTypes(voter)).toContain("potato_vote_confirmed");

    // The potato phone is told it was reclaimed again after a refresh.
    game.round.deviceReclaimed = true;
    const device = getClient(room, "p1");
    game.sendRoundStateSync(device);
    expect(sentTypes(device)).toContain("potato_reclaimed");
  });

  it("resets per-round state synchronously so a resync never replays the last result", () => {
    vi.useFakeTimers();
    const room = createRoomWithDisplay();
    const game = new HotPotatoGame(room) as any;
    game.lastResultPayload = { loserId: "p1", scores: {} };
    game.round = createRound({ exploded: true, votingOpen: false });

    void startRound(game, 2);
    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).not.toContain("potato_result");
    expect(sentTypes(tv)).toContain("potato_round_start");
    game.teardown();
  });

  it("does not carry practice-round scores into a skipped round 1", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new HotPotatoGame(room) as any;
    game.pendingScores.set("p1", 75); // left over from the practice round
    room.state.players.get("p2").isConnected = false;
    room.state.players.get("p2").disconnectedAt = Date.now() - 100;

    await game.runRound(1); // skipped: < 2 connected
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
  });

  it("migrates the cached result payload ids on reconnect", () => {
    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    game.lastResultPayload = {
      loserId: "p2",
      loserName: "Blair",
      loserPenalty: 50,
      survivalPoints: 50,
      scores: { p1: 50, p2: -50 },
      passCount: 3,
      holderId: "p2",
      targetId: "p3",
      holderVotes: 2,
      targetVotes: 1,
      verdict: "vote",
      fastestId: "p2",
      fastestName: "Blair",
      fastestAvgMs: 1800,
      fastestPasses: 2,
      fastestBonus: 25,
      practice: false,
    };

    game.onPlayerReconnected("p2", "p2b", {} as any);

    expect(game.lastResultPayload.loserId).toBe("p2b");
    expect(game.lastResultPayload.fastestId).toBe("p2b");
    expect(game.lastResultPayload.holderId).toBe("p2b");
    expect(game.lastResultPayload.scores).toEqual({ p1: 50, p2b: -50 });
  });

  it("ignores votes whose targetId is not a string", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, votingOpen: true });
    game.handleInput(getClient(room, "p4"), { action: "potato_vote", targetId: { toString: () => "p2" } });
    expect(game.round.votes.size).toBe(0);
    game.handleInput(getClient(room, "p4"), { action: "potato_vote", targetId: "p2" });
    expect(game.round.votes.get("p4")).toBe("p2");
  });
});

// ── 2026-12 polish: BOOM hold, heat, fair vote, fastest hands, live standings ─

function broadcastTypes(room: any): string[] {
  return room.broadcast.mock.calls.map((call: unknown[]) => call[0] as string);
}

function lastBroadcast(room: any, type: string): any {
  const calls = room.broadcast.mock.calls.filter((call: unknown[]) => call[0] === type);
  return calls.length ? calls[calls.length - 1][1] : undefined;
}

/** Run timers in 500 ms steps until the potato blows (fuse ≤ 26 s). */
async function burnFuse(room: any) {
  for (let i = 0; i < 80 && !broadcastTypes(room).includes("potato_exploded"); i++) {
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(broadcastTypes(room)).toContain("potato_exploded");
}

describe("HotPotatoGame BOOM hold (P1)", () => {
  it("keeps the explosion on screen for 3 s before the vote opens", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    const room = createRoomWithDisplay(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    void startRound(game);

    await burnFuse(room);
    expect(broadcastTypes(room)).not.toContain("potato_vote_start");

    // During the hold a refreshed TV gets the explosion again.
    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toContain("potato_exploded");

    await vi.advanceTimersByTimeAsync(2_900);
    expect(broadcastTypes(room)).not.toContain("potato_vote_start");
    await vi.advanceTimersByTimeAsync(200);
    expect(broadcastTypes(room)).toContain("potato_vote_start");
    game.teardown();
  });
});

describe("HotPotatoGame heat levels (P2)", () => {
  it("heats up 1 → 2 → 3 before the boom without ever sending the fuse", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const start = Date.now();
    const fuse = game.round.timerEndsAt - start;

    const heatAt: number[] = [];
    room.broadcast.mockImplementation((type: string, payload: { level: number }) => {
      if (type === "potato_heat") {
        expect(Object.keys(payload)).toEqual(["level"]);
        heatAt.push(Date.now() - start);
      }
    });
    await burnFuse(room);

    const levels = room.broadcast.mock.calls
      .filter((c: unknown[]) => c[0] === "potato_heat")
      .map((c: any[]) => c[1].level);
    expect(levels).toEqual([1, 2, 3]);
    const types = broadcastTypes(room);
    expect(types.lastIndexOf("potato_heat")).toBeLessThan(types.indexOf("potato_exploded"));
    // Coarse and jittered: level 1 in the 50–60 % band (+ one 500 ms tick).
    expect(heatAt[0]).toBeGreaterThanOrEqual(fuse * 0.5);
    expect(heatAt[0]).toBeLessThanOrEqual(fuse * 0.6 + 500);
    expect(heatAt[2]).toBeGreaterThanOrEqual(fuse * 0.88);
    game.teardown();
  });

  it("replays the current heat level on resync", () => {
    vi.useFakeTimers();
    const room = createRoomWithDisplay();
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    game.round.heat = 2;
    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(tv.send).toHaveBeenCalledWith("potato_heat", { level: 2 });
    game.teardown();
  });
});

describe("HotPotatoGame target on the TV (P5)", () => {
  it("broadcasts who the potato is heading to on start and after every pass", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const rd = game.round;
    expect(lastBroadcast(room, "potato_target")).toMatchObject({
      holderId: rd.potatoDeviceId,
      targetId: rd.targetId,
      passNumber: 0,
    });

    vi.advanceTimersByTime(1_800);
    const giver = rd.holderId;
    game.handleInput(getClient(room, rd.potatoDeviceId), { action: "potato_accept", passNumber: 0 });
    expect(lastBroadcast(room, "potato_accepted")).toMatchObject({ giverId: giver, passNumber: 1, handoffMs: 1_800 });
    expect(lastBroadcast(room, "potato_target")).toMatchObject({
      holderId: rd.holderId,
      targetId: rd.targetId,
      passNumber: 1,
    });
    expect(rd.targetId).not.toBe(rd.holderId);
    game.teardown();
  });

  it("broadcasts the new target when the old one is dropped", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ seedKey: "t", targetShownAt: 0, timerEndsAt: Date.now() + 30_000 });
    room.state.players.get("p3").isConnected = false;
    game.onPlayerDropped("p3");
    expect(lastBroadcast(room, "potato_target")).toMatchObject({ holderId: "p2", targetId: game.round.targetId });
  });
});

describe("HotPotatoGame fair vote (P3)", () => {
  function votingRound(room: any, game: any, overrides: Record<string, unknown> = {}) {
    game.round = createRound({ exploded: true, votingOpen: true, juryCount: 2, ...overrides });
    return game.round;
  }

  it("the accused don't vote; the potato phone votes only once its owner has it back", () => {
    const room = createRoomWithDisplay(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    const rd = votingRound(room, game); // device p1, holder p2, target p3

    game.handleInput(getClient(room, "p2"), { action: "potato_vote", targetId: "p3" });
    game.handleInput(getClient(room, "p3"), { action: "potato_vote", targetId: "p2" });
    game.handleInput(getClient(room, "tv"), { action: "potato_vote", targetId: "p3" });
    // Whoever holds the potato phone at the boom can't vote with it straight away.
    game.handleInput(getClient(room, "p1"), { action: "potato_vote", targetId: "p3" });
    expect(rd.votes.size).toBe(0);

    // Only the potato phone can reclaim itself.
    game.handleInput(getClient(room, "p4"), { action: "potato_reclaim" });
    expect(rd.deviceReclaimed).toBe(false);
    game.handleInput(getClient(room, "p1"), { action: "potato_reclaim" });
    expect(rd.deviceReclaimed).toBe(true);
    expect(getClient(room, "p1").send).toHaveBeenCalledWith("potato_reclaimed", {});

    game.handleInput(getClient(room, "p1"), { action: "potato_vote", targetId: "p3" });
    game.handleInput(getClient(room, "p4"), { action: "potato_vote", targetId: "p3" });
    expect([...rd.votes.entries()]).toEqual([["p1", "p3"], ["p4", "p3"]]);
    expect(game._allVotesIn()).toBe(true);
    expect(lastBroadcast(room, "potato_vote_update")).toEqual({ votesIn: 2, totalVoters: 2, votedIds: ["p1", "p4"] });
  });

  it("a potato phone whose owner is on trial can't be reclaimed to vote", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    const rd = votingRound(room, game, { holderId: "p1" }); // the owner holds their own phone
    game.handleInput(getClient(room, "p1"), { action: "potato_reclaim" });
    game.handleInput(getClient(room, "p1"), { action: "potato_vote", targetId: "p3" });
    expect(rd.deviceReclaimed).toBe(false);
    expect(rd.votes.size).toBe(0);
  });

  it("with 2 players there is no vote: the holder takes the hit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2"]);
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const holder = game.round.holderId;

    await burnFuse(room);
    expect(lastBroadcast(room, "potato_exploded")).toMatchObject({ juryExpected: false });
    await vi.advanceTimersByTimeAsync(3_100);
    expect(broadcastTypes(room)).not.toContain("potato_vote_start");
    const result = lastBroadcast(room, "potato_result");
    expect(result).toMatchObject({ verdict: "no_jury", loserId: holder, holderVotes: 0, targetVotes: 0 });
    game.teardown();
  });

  it("with 3 players the one bystander decides", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new HotPotatoGame(room) as any;
    void startRound(game);
    const rd = game.round;

    await burnFuse(room);
    await vi.advanceTimersByTimeAsync(3_100);
    const start = lastBroadcast(room, "potato_vote_start");
    expect(start.voterIds).toHaveLength(1);
    const [juror] = start.voterIds;
    expect([rd.holderId, rd.targetId]).not.toContain(juror);

    if (juror === rd.potatoDeviceId) game.handleInput(getClient(room, juror), { action: "potato_reclaim" });
    game.handleInput(getClient(room, juror), { action: "potato_vote", targetId: rd.targetId });
    await vi.advanceTimersByTimeAsync(300); // the all-voted poll closes the vote early

    expect(lastBroadcast(room, "potato_result")).toMatchObject({ verdict: "vote", loserId: rd.targetId, targetVotes: 1 });
    game.teardown();
  });

  it("a tie or no votes puts the hit on the holder", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4", "p5"]);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, juryCount: 3, votes: new Map([["p4", "p3"], ["p5", "p2"]]) });
    game._computeAndBroadcastResults();
    expect(lastBroadcast(room, "potato_result")).toMatchObject({ verdict: "tie", loserId: "p2" });

    game.round = createRound({ exploded: true, juryCount: 3 });
    game._computeAndBroadcastResults();
    expect(lastBroadcast(room, "potato_result")).toMatchObject({ verdict: "no_votes", loserId: "p2" });
  });
});

describe("HotPotatoGame fastest hands bonus (P6)", () => {
  it("+25 goes to the lowest average hand-off, not the most passes received", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({
      exploded: true,
      juryCount: 2,
      votes: new Map([["p1", "p2"], ["p4", "p2"]]),
      // p3 received the most passes, but p4 handed it on fastest.
      passCounts: new Map([["p3", 3], ["p4", 1]]),
      handoffs: [
        { giverId: "p1", ms: 3_000 },
        { giverId: "p3", ms: 2_600 },
        { giverId: "p4", ms: 1_400 },
        { giverId: "p3", ms: 2_400 },
        { giverId: "p4", ms: 1_800 },
      ],
    });
    game._computeAndBroadcastResults();
    const result = lastBroadcast(room, "potato_result");
    expect(result).toMatchObject({ fastestId: "p4", fastestName: "Drew", fastestAvgMs: 1_600, fastestPasses: 2, fastestBonus: 25 });
    expect(result.scores).toEqual({ p1: 50, p2: -50, p3: 50, p4: 75 });
  });

  it("no passes, no bonus", () => {
    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, juryCount: 1, passCount: 0 });
    game._computeAndBroadcastResults();
    const result = lastBroadcast(room, "potato_result");
    expect(result.fastestId).toBeNull();
    expect(result.scores).toEqual({ p1: 50, p2: -50, p3: 50 });
  });
});

describe("HotPotatoGame standings match the verdict (P4 / P7)", () => {
  it("banks a scored round as the result is shown, and only once", () => {
    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, juryCount: 1, votes: new Map([["p1", "p3"]]) });
    game._computeAndBroadcastResults();

    const score = (id: string) => room.state.players.get(id).score;
    expect([score("p1"), score("p2"), score("p3")]).toEqual([50, 50, -50]);
    expect(lastBroadcast(room, "potato_result")).toMatchObject({ practice: false, loserId: "p3" });

    game.scoreRound(1);
    expect([score("p1"), score("p2"), score("p3")]).toEqual([50, 50, -50]);
  });

  it("banks through awardPoints, by the id the round knew each player by", () => {
    const room = createRoomStub();
    room.creditPoints = vi.fn(() => true);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, juryCount: 1, votes: new Map([["p1", "p3"]]) });
    game._computeAndBroadcastResults();
    expect(room.creditPoints.mock.calls).toEqual([["p1", 50], ["p2", 50], ["p3", -50]]);
    game.scoreRound(1); // nothing left over: not banked twice
    expect(room.creditPoints).toHaveBeenCalledTimes(3);
  });

  it("a holder who drops out after the boom still takes the hit, under their name", () => {
    const room = createRoomStub();
    room.creditPoints = vi.fn(() => true);
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, juryCount: 1 });
    const holderName = room.state.players.get("p2").name;
    game.onPlayerDropped("p2");
    room.state.players.delete("p2");
    game._computeAndBroadcastResults();
    const result = lastBroadcast(room, "potato_result");
    expect(result).toMatchObject({ loserId: "p2", loserName: holderName });
    expect(result.scores.p2).toBe(-50);
    expect(room.creditPoints).toHaveBeenCalledWith("p2", -50);
  });

  it("shows a practice result without banking it", () => {
    const room = createRoomStub();
    room.state.isPracticeRound = true;
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, juryCount: 1 });
    game._computeAndBroadcastResults();
    expect(lastBroadcast(room, "potato_result")).toMatchObject({ practice: true, loserId: "p2" });
    expect([...room.state.players.values()].map((p: any) => p.score)).toEqual([0, 0, 0]);
  });
});
