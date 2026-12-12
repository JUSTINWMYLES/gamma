import { afterEach, describe, expect, it, vi } from "vitest";
import LowballGame from "../src/games/registry-25-lowball-marketplace";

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
      selectedGame: "registry-25-lowball-marketplace",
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

function makeFmRound() {
  const itemPool = Array.from({ length: 16 }, (_, i) => ({
    name: `Item ${i}`,
    description: `desc ${i}`,
    category: "misc",
    askingPrice: i * 10,
    imageHint: "hint",
  }));
  return {
    itemPool,
    picks: new Map<string, number>(),
    entries: new Map(),
    votes: new Map<string, string>(),
    browseWriteStartedAt: Date.now(),
    votingOpen: false,
    phase: "writing",
    revealOrder: [] as string[],
    revealIndex: -1,
    revealEntryAt: 0,
    reactions: new Map(),
    reactionLastAt: new Map<string, number>(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Lowball FM itemIndex guard (1.4)", () => {
  it("rejects NaN itemIndex instead of poisoning picks", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    game.fmRoundData = makeFmRound();

    const client = getClient(room, "p1");
    game._handleFmPick(client, NaN);

    expect(game.fmRoundData.picks.has("p1")).toBe(false);
    expect(game.fmRoundData.picks.size).toBe(0);
  });

  it("rejects non-integer (float) itemIndex", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    game.fmRoundData = makeFmRound();

    const client = getClient(room, "p1");
    game._handleFmPick(client, 2.5);

    expect(game.fmRoundData.picks.has("p1")).toBe(false);
  });

  it("rejects out-of-range and negative itemIndex", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    game.fmRoundData = makeFmRound();

    const client = getClient(room, "p1");
    game._handleFmPick(client, -1);
    expect(game.fmRoundData.picks.has("p1")).toBe(false);

    game._handleFmPick(client, 16);
    expect(game.fmRoundData.picks.has("p1")).toBe(false);

    game._handleFmPick(client, 1);
    expect(game.fmRoundData.picks.get("p1")).toBe(1);
  });

  it("accepts a valid integer itemIndex and confirms the pick", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    game.fmRoundData = makeFmRound();

    const client = getClient(room, "p1");
    game._handleFmPick(client, 7);

    expect(game.fmRoundData.picks.get("p1")).toBe(7);
    expect(client.send).toHaveBeenCalledWith(
      "fm_pick_confirmed",
      expect.objectContaining({ itemIndex: 7 }),
    );
  });

  it("does not build an entry from a pre-existing poisoned pick", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    game.fmRoundData = makeFmRound();
    // Simulate a pick stored before the guard existed.
    game.fmRoundData.picks.set("p1", NaN);

    const client = getClient(room, "p1");
    game._handleFmMessage(client, "   hello world  ");

    expect(game.fmRoundData.entries.has("p1")).toBe(false);
  });

  it("computes FM results without throwing when a poisoned entry survives", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    game.fmRoundData = makeFmRound();
    // Poisoned entry that predates the guard.
    game.fmRoundData.entries.set("p1", {
      playerId: "p1",
      playerName: "Player 1",
      itemIndex: NaN,
      item: undefined,
      message: "legacy",
    });

    const result = game._computeFmResults();
    expect(result.entries).toHaveLength(0);
    expect(result.scores).toBeDefined();
    // The frozen results are what scoreRound applies (D).
    room.state.gameConfig.gameMode = "funny_messages";
    game.fmRoundData.results = result;
    expect(() => game.scoreRound(1)).not.toThrow();
  });
});
