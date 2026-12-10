import { afterEach, describe, expect, it, vi } from "vitest";
import LowballMarketplaceGame from "../src/games/registry-25-lowball-marketplace";
import MedicalStoryGame from "../src/games/registry-43-medical-story";
import OddOneOutGame from "../src/games/registry-20-odd-one-out";
import HotPotatoGame from "../src/games/registry-07-hot-potato";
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
  };
}

function createRoomStub(gameId: string, playerIds: string[] = ["p1", "p2", "p3"]) {
  const names = ["Alex", "Blair", "Casey", "Drew"];
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, names[index] ?? id)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: gameId,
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
        gameMode: "classic",
      },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function disconnectPastWaitTolerance(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  const player = room.state.players.get(sessionId);
  player.isConnected = false;
  player.disconnectedAt = Date.now() - ACTIVE_WAIT_TOLERANCE_MS - 1;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Representative game reconnect/drop handling", () => {
  it("Lowball classic wait shrinks when a bidder stays disconnected past tolerance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-05T12:00:00.000Z"));

    const room = createRoomStub("registry-25-lowball-marketplace");
    const game = new LowballMarketplaceGame(room) as any;
    let resolved = false;

    game.roundData = {
      item: { askingPrice: 100 },
      reserve: 50,
      bids: new Map([["p1", { playerId: "p1", playerName: "Alex", amount: 60, timestamp: Date.now() }]]),
      biddingStartedAt: Date.now(),
    };

    const waitPromise = game._waitForAllBidsOrTimeout(60_000).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(350);
    expect(resolved).toBe(false);

    disconnectPastWaitTolerance(room, "p2");
    disconnectPastWaitTolerance(room, "p3");

    await vi.advanceTimersByTimeAsync(350);
    expect(resolved).toBe(true);

    await waitPromise;
  });

  it("Lowball funny-messages cleanup removes dropped picks, entries, and votes", () => {
    const room = createRoomStub("registry-25-lowball-marketplace");
    const game = new LowballMarketplaceGame(room) as any;

    game.fmRoundData = {
      itemPool: [],
      picks: new Map([["p2", 1]]),
      entries: new Map([["p2", { playerId: "p2", playerName: "Blair", itemIndex: 1, item: { name: "Item" }, message: "Hi" }]]),
      votes: new Map([["p1", "p2"], ["p2", "p1"]]),
      votingResolve: null,
      browseWriteStartedAt: Date.now(),
    };

    game.onPlayerDropped("p2");

    expect(game.fmRoundData.picks.has("p2")).toBe(false);
    expect(game.fmRoundData.entries.has("p2")).toBe(false);
    expect(game.fmRoundData.votes.has("p2")).toBe(false);
    expect(game.fmRoundData.votes.has("p1")).toBe(false);
  });

  it("Medical Story submissions stop waiting on players dropped past tolerance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-05T12:10:00.000Z"));

    const room = createRoomStub("registry-43-medical-story");
    const game = new MedicalStoryGame(room) as any;
    let resolved = false;

    game.round = {
      roles: new Map(),
      roleVotes: new Map(),
      currentPhase: "complaint",
      submissions: new Map([["p1", { playerId: "p1", text: "ow" }]]),
      phaseVotes: new Map(),
      submittedPlayers: new Set(["p1"]),
      votedPlayers: new Set(),
      phaseWinners: new Map(),
      history: [],
    };

    const waitPromise = game._waitForSubmissions(["p1", "p2", "p3"]).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(250);
    expect(resolved).toBe(false);

    disconnectPastWaitTolerance(room, "p2");
    disconnectPastWaitTolerance(room, "p3");

    await vi.advanceTimersByTimeAsync(250);
    expect(resolved).toBe(true);

    await waitPromise;
  });

  it("Medical Story drop cleanup removes session-keyed phase data", () => {
    const room = createRoomStub("registry-43-medical-story");
    const game = new MedicalStoryGame(room) as any;

    game.roundPlayerIds = ["p1", "p2", "p3"];
    game.expectedRoleVotePlayerIds = ["p1", "p2", "p3"];
    game.expectedSubmissionPlayerIds = ["p1", "p2", "p3"];
    game.expectedVotingPlayerIds = ["p1", "p2", "p3"];
    game.pendingScores = new Map([["p2", 100]]);
    game.round = {
      roles: new Map([["p2", "patient"]]),
      roleVotes: new Map([["p1", { patient: "p2", doctor: "p3", nurse: "p1" }], ["p2", { patient: "p1", doctor: "p3", nurse: "p2" }]]),
      currentPhase: "complaint",
      submissions: new Map([["p2", { playerId: "p2", text: "oops" }]]),
      phaseVotes: new Map([["p1", "p2"], ["p2", "p1"]]),
      submittedPlayers: new Set(["p2"]),
      votedPlayers: new Set(["p1", "p2"]),
      phaseWinners: new Map([["complaint", { playerId: "p2", text: "oops", voteCount: 1 }]]),
      history: [{ phase: "complaint", winner: { playerId: "p2", text: "oops", voteCount: 1 } }],
    };

    game.onPlayerDropped("p2");

    expect(game.roundPlayerIds).toEqual(["p1", "p3"]);
    expect(game.expectedSubmissionPlayerIds).toEqual(["p1", "p3"]);
    expect(game.pendingScores.has("p2")).toBe(false);
    expect(game.round.roles.has("p2")).toBe(false);
    expect(game.round.submissions.has("p2")).toBe(false);
    expect(game.round.phaseVotes.has("p1")).toBe(false);
    expect(game.round.phaseVotes.has("p2")).toBe(false);
    expect(game.round.phaseWinners.get("complaint")).toBeNull();
    expect(game.round.history[0]?.winner).toBeNull();
  });

  it("Odd One Out vote completion ignores dropped non-blocking voters", () => {
    const room = createRoomStub("registry-20-odd-one-out");
    const game = new OddOneOutGame(room) as any;

    // Everyone votes in Odd One Out (the odd one's vote is a decoy).
    game.roundData = {
      oddPlayerIds: new Set(["p1"]),
      votes: new Map([["p1", "p2"], ["p2", "p1"]]),
      voteTimestamps: new Map([["p1", Date.now()], ["p2", Date.now()]]),
      actionsDone: new Map(),
      votingOpen: true,
      promptPairIndex: 0,
      voteTargets: [{ id: "p1", name: "Alex" }, { id: "p2", name: "Blair" }, { id: "p3", name: "Casey" }],
      windowsPlayed: 1,
      departed: new Set(),
      votingClosed: false,
      results: null,
    };

    expect(game._allVotesIn()).toBe(false);

    disconnectPastWaitTolerance(room, "p3");

    expect(game._allVotesIn()).toBe(true);
    expect(game._votesInCount()).toBe(2);
  });

  it("Odd One Out drop removes the leaver's own vote, keeps votes against them, and resolves once remaining blocking voters are done", () => {
    const room = createRoomStub("registry-20-odd-one-out");
    const game = new OddOneOutGame(room) as any;
    const resolve = vi.fn();

    game.roundResolve = resolve;
    game.roundData = {
      oddPlayerIds: new Set(["p1"]),
      votes: new Map([["p1", "p3"], ["p2", "p1"], ["p3", "p2"]]),
      voteTimestamps: new Map([["p1", Date.now()], ["p2", Date.now()], ["p3", Date.now()]]),
      actionsDone: new Map(),
      votingOpen: true,
      promptPairIndex: 0,
      voteTargets: [{ id: "p1", name: "Alex" }, { id: "p2", name: "Blair" }, { id: "p3", name: "Casey" }],
      windowsPlayed: 1,
      departed: new Set(),
      votingClosed: false,
      results: null,
    };

    disconnectPastWaitTolerance(room, "p3");
    game.onPlayerDropped("p3");

    expect(game.roundData.votes.size).toBe(2);
    expect(game.roundData.votes.get("p2")).toBe("p1");
    expect(game.roundData.votes.get("p1")).toBe("p3");
    expect(game.roundData.voteTimestamps.size).toBe(2);
    expect(resolve).toHaveBeenCalledOnce();
  });

  it("Hot Potato voting denominator shrinks after wait tolerance", () => {
    const room = createRoomStub("registry-07-hot-potato", ["p1", "p2", "p3", "p4"]);
    const game = new HotPotatoGame(room) as any;

    // p2 (holder) and p3 (target) are on trial and don't vote: the jury is p1 and p4.
    game.round = {
      potatoDeviceId: "p1",
      holderId: "p2",
      targetId: "p3",
      timerEndsAt: Date.now() + 5_000,
      exploded: true,
      passCount: 0,
      passCounts: new Map(),
      votes: new Map([["p4", "p2"]]),
      votingOpen: true,
    };

    expect(game._allVotesIn()).toBe(false);

    disconnectPastWaitTolerance(room, "p1");

    expect(game._allVotesIn()).toBe(true);
    expect(game._votesInCount()).toBe(1);
  });

  it("Hot Potato preserves immediate explode behavior when the potato device disconnects", () => {
    const room = createRoomStub("registry-07-hot-potato");
    const game = new HotPotatoGame(room) as any;

    room.state.players.get("p1").isConnected = false;
    game.round = {
      potatoDeviceId: "p1",
      holderId: "p2",
      targetId: "p3",
      timerEndsAt: Date.now() + 5_000,
      exploded: false,
      passCount: 2,
      passCounts: new Map(),
      votes: new Map(),
      votingOpen: false,
    };

    game._checkHolderDisconnect();

    expect(game.round.exploded).toBe(true);
  });

  it("Hot Potato drop cleanup removes stale vote data", () => {
    const room = createRoomStub("registry-07-hot-potato");
    const game = new HotPotatoGame(room) as any;
    const resolve = vi.fn();

    game.roundResolve = resolve;
    game.round = {
      potatoDeviceId: "p1",
      holderId: "p2",
      targetId: "p3",
      timerEndsAt: Date.now() + 5_000,
      exploded: true,
      passCount: 1,
      passCounts: new Map([["p3", 1]]),
      votes: new Map([["p1", "p2"]]),
      votingOpen: true,
    };

    disconnectPastWaitTolerance(room, "p2");
    disconnectPastWaitTolerance(room, "p3");
    game.onPlayerDropped("p3");

    expect(game.round.passCounts.has("p3")).toBe(false);
    expect(resolve).toHaveBeenCalledOnce();
  });
});
