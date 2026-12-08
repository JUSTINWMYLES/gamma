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
  const names = ["Alex", "Blair", "Casey"];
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
    votes: new Map<string, string>(),
    votingOpen: false,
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
    expect(rd.targetId).toBe(credited); // the potato is pointed at them again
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
  it("sends a display the shared pass snapshot (never the potato phone's target)", () => {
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
    expect(sentTypes(tv)).toEqual(["potato_round_start", "potato_accepted"]);
    expect(tv.send).toHaveBeenCalledWith("potato_accepted", expect.objectContaining({
      acceptorId: rd.holderId,
      acceptorName: room.state.players.get(rd.holderId).name,
      passNumber: 1,
    }));
    game.teardown();
  });

  it("sends the vote snapshot with the live tally and the voter's confirmation", () => {
    vi.useFakeTimers();
    const room = createRoomWithDisplay();
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, votingOpen: true, votes: new Map([["p2", "p3"]]) });
    game.votingEndsAt = Date.now() + 10_000;

    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["potato_vote_start", "potato_vote_update"]);
    expect(tv.send).toHaveBeenCalledWith("potato_vote_update", { votesIn: 1, totalVoters: 3 });

    const voter = getClient(room, "p2");
    game.sendRoundStateSync(voter);
    expect(sentTypes(voter)).toContain("potato_vote_confirmed");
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
      scores: { p1: 50, p2: -50 },
      passCount: 3,
      passLeaderId: "p2",
      passLeaderName: "Blair",
      passLeaderCount: 2,
      holderVotes: 2,
      targetVotes: 1,
    };

    game.onPlayerReconnected("p2", "p2b", {} as any);

    expect(game.lastResultPayload.loserId).toBe("p2b");
    expect(game.lastResultPayload.passLeaderId).toBe("p2b");
    expect(game.lastResultPayload.scores).toEqual({ p1: 50, p2b: -50 });
  });

  it("ignores votes whose targetId is not a string", () => {
    const room = createRoomStub();
    const game = new HotPotatoGame(room) as any;
    game.round = createRound({ exploded: true, votingOpen: true });
    game.handleInput(getClient(room, "p1"), { action: "potato_vote", targetId: { toString: () => "p2" } });
    expect(game.round.votes.size).toBe(0);
    game.handleInput(getClient(room, "p1"), { action: "potato_vote", targetId: "p2" });
    expect(game.round.votes.get("p1")).toBe("p2");
  });
});
