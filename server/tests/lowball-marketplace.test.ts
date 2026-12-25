import { afterEach, describe, expect, it, vi } from "vitest";
import LowballGame, {
  FM_REACTION_CAP_PER_ENTRY,
  FM_REACTION_COOLDOWN_MS,
  FM_REVEAL_ENTRY_MS,
  FM_REVEAL_MESSAGE_AT_MS,
  FM_RUSH_REMAINING_MS,
  FM_WRITE_DURATION_MS,
  ITEM_CATALOGUE,
  REVEAL_PER_BID_MS,
  REVEAL_VERDICT_HOLD_MS,
  computeReserve,
} from "../src/games/registry-25-lowball-marketplace";

// ── Stubs ────────────────────────────────────────────────────────────────────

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

function createRoomStub(
  playerIds: string[] = ["p1", "p2", "p3"],
  opts: { roomCode?: string; gameMode?: string; tvIds?: string[] } = {},
) {
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, `Player ${index + 1}`)]),
  );
  const tvIds = opts.tvIds ?? [];
  return {
    state: {
      roomCode: opts.roomCode ?? "ABCD",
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
        gameMode: opts.gameMode ?? "classic",
      },
      players,
    },
    broadcast: vi.fn(),
    clients: [...playerIds, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
}

type RoomStub = ReturnType<typeof createRoomStub>;

function client(room: RoomStub, sessionId: string) {
  return room.clients.find((c: { sessionId: string }) => c.sessionId === sessionId);
}

/** Simulate GammaRoom's reconnect migration (PlayerState + client) before the game hook. */
function migratePlayer(room: RoomStub, oldId: string, newId: string) {
  const player = room.state.players.get(oldId);
  room.state.players.delete(oldId);
  player.id = newId;
  room.state.players.set(newId, player);
  room.clients = room.clients.map((c: { sessionId: string }) =>
    c.sessionId === oldId ? { sessionId: newId, send: vi.fn() } : c,
  );
}

function sentTypes(c: { send: ReturnType<typeof vi.fn> }): string[] {
  return c.send.mock.calls.map((call: unknown[]) => call[0] as string);
}

function sentPayload(c: { send: ReturnType<typeof vi.fn> }, type: string): any {
  const call = c.send.mock.calls.find((x: unknown[]) => x[0] === type);
  return call?.[1];
}

function broadcastsOf(room: RoomStub, type: string): any[] {
  return room.broadcast.mock.calls.filter((c: unknown[]) => c[0] === type).map((c: unknown[]) => c[1]);
}

function catalogueIndex(name: string): number {
  return ITEM_CATALOGUE.findIndex((i) => i.name === name);
}

/** Put an FM round directly into a given phase (skips the 3-minute browse timer). */
function seedFmRound(game: any, phase: "writing" | "reveal" | "voting" | "results" = "writing") {
  const itemPool = Array.from({ length: 16 }, (_, i) => ({
    name: `Item ${i}`,
    description: `desc ${i}`,
    category: "misc",
    askingPrice: (i + 1) * 10,
    imageHint: "hint",
  }));
  game.fmRoundData = {
    itemPool,
    picks: new Map<string, number>(),
    entries: new Map(),
    votes: new Map<string, string>(),
    browseWriteStartedAt: Date.now(),
    votingOpen: phase === "voting",
    phase,
    revealOrder: [] as string[],
    revealIndex: -1,
    revealEntryAt: 0,
    reactions: new Map(),
    reactionLastAt: new Map<string, number>(),
  };
  return game.fmRoundData;
}

function addEntry(game: any, playerId: string, itemIndex: number, message: string) {
  const rd = game.fmRoundData;
  rd.picks.set(playerId, itemIndex);
  rd.entries.set(playerId, {
    playerId,
    playerName: game.room.state.players.get(playerId)?.name ?? playerId,
    itemIndex,
    item: rd.itemPool[itemIndex],
    message,
  });
  rd.revealOrder.push(playerId);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── G25-1: item seeding ──────────────────────────────────────────────────────

describe("Lowball item selection (G25-1)", () => {
  it("Play Again in the same room lists different items", () => {
    const room = createRoomStub();
    const first = new LowballGame(room) as any;
    const firstItems = Array.from({ length: 5 }, () => first._pickItem().name);

    const again = new LowballGame(room) as any; // Play Again → new game instance
    const againItems = Array.from({ length: 5 }, () => again._pickItem().name);

    expect(againItems.some((n) => firstItems.includes(n))).toBe(false);
  });

  it("is deterministic for the same room code and session ordinal", () => {
    const a = new LowballGame(createRoomStub(["p1", "p2"], { roomCode: "WXYZ" })) as any;
    const b = new LowballGame(createRoomStub(["p1", "p2"], { roomCode: "WXYZ" })) as any;
    const seqA = Array.from({ length: 6 }, () => a._pickItem().name);
    const seqB = Array.from({ length: 6 }, () => b._pickItem().name);
    expect(seqA).toEqual(seqB);
  });

  it("does not draw the FM pool as a contiguous catalogue slice", () => {
    const game = new LowballGame(createRoomStub()) as any;
    const indices = Array.from({ length: 16 }, () => catalogueIndex(game._pickItem().name)).sort(
      (x, y) => x - y,
    );
    expect(new Set(indices).size).toBe(16);
    const span = indices[indices.length - 1] - indices[0];
    // A contiguous slice spans exactly 15; independent draws over ~190 items don't.
    expect(span).toBeGreaterThan(15);
  });

  it("resets the room memory once the catalogue is exhausted", () => {
    const game = new LowballGame(createRoomStub()) as any;
    for (let i = 0; i < ITEM_CATALOGUE.length; i++) game._pickItem();
    expect(() => game._pickItem()).not.toThrow();
    expect(game._pickItem().name).toEqual(expect.any(String));
  });

  it("a pool that spans a catalogue reset never lists an item twice", () => {
    const game = new LowballGame(createRoomStub()) as any;
    // Leave 4 unseen items, then draw a 16-item Funny Messages pool.
    for (let i = 0; i < ITEM_CATALOGUE.length - 4; i++) game._pickItem();
    const pool = new Set<number>();
    const names = Array.from({ length: 16 }, () => game._pickItem(pool).name);
    expect(new Set(names).size).toBe(16);
    // The four pre-reset draws stay marked as used after the reset (the old
    // reset emptied the set, so later draws could repeat them).
    for (const name of names) expect(game.itemMemory.usedItemIndices.has(catalogueIndex(name))).toBe(true);
  });

  it("the item drawn just before a reset isn't the first one after it", () => {
    const game = new LowballGame(createRoomStub()) as any;
    let last = "";
    for (let i = 0; i < ITEM_CATALOGUE.length; i++) last = game._pickItem().name;
    expect(game.itemMemory.lastItemIndex).toBe(catalogueIndex(last));
    expect(game._pickItem().name).not.toBe(last);
    expect(game.itemMemory.usedItemIndices.size).toBe(2); // last + the new draw
  });
});

// ── G25-2: repeat inputs + resync ────────────────────────────────────────────

describe("Lowball repeat inputs are acknowledged (G25-2)", () => {
  it("echoes the stored bid when a player bids again", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    const round = game.runRound(1);

    const p1 = client(room, "p1");
    game.handleInput(p1, { action: "place_bid", amount: 10 });
    p1.send.mockClear();
    game.handleInput(p1, { action: "place_bid", amount: 5 });

    expect(sentPayload(p1, "bid_confirmed")).toEqual({ amount: 10 });
    expect(game.roundData.bids.get("p1").amount).toBe(10);

    game.teardown(); // clears the bidding wait; the round promise is abandoned
    void round;
  });

  it("re-acknowledges a repeat FM message and a repeat pick after submitting", () => {
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    seedFmRound(game, "writing");
    const p1 = client(room, "p1");

    game.handleInput(p1, { action: "fm_pick_item", itemIndex: 3 });
    game.handleInput(p1, { action: "fm_submit_message", message: "Will you take exposure?" });
    p1.send.mockClear();

    game.handleInput(p1, { action: "fm_submit_message", message: "again" });
    expect(sentTypes(p1)).toEqual(["fm_write_confirmed"]);

    p1.send.mockClear();
    game.handleInput(p1, { action: "fm_pick_item", itemIndex: 4 });
    expect(sentTypes(p1)).toEqual(["fm_write_confirmed"]);
    expect(game.fmRoundData.picks.get("p1")).toBe(3);
    expect(game.fmRoundData.entries.get("p1").message).toBe("Will you take exposure?");
  });

  it("echoes the stored vote on a repeat vote and rejects an invalid target", () => {
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    seedFmRound(game, "voting");
    addEntry(game, "p1", 0, "one");
    addEntry(game, "p2", 1, "two");
    const p3 = client(room, "p3");

    game.handleInput(p3, { action: "fm_vote", targetId: "nobody" });
    expect(sentTypes(p3)).toEqual(["fm_vote_rejected"]);
    expect(game.fmRoundData.votes.has("p3")).toBe(false);

    game.handleInput(p3, { action: "fm_vote", targetId: "p1" });
    p3.send.mockClear();
    game.handleInput(p3, { action: "fm_vote", targetId: "p2" });
    expect(sentPayload(p3, "fm_vote_confirmed")).toEqual({ targetId: "p1" });
    expect(game.fmRoundData.votes.get("p3")).toBe("p1");
  });

  it("restores a phone's bid status on resync during bidding", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    const round = game.runRound(1);
    const p1 = client(room, "p1");
    game.handleInput(p1, { action: "place_bid", amount: 7 });
    p1.send.mockClear();

    game.sendRoundStateSync(p1);
    expect(sentTypes(p1)).toEqual(["item_listing", "bid_confirmed", "bid_count_update"]);
    expect(sentPayload(p1, "bid_confirmed")).toEqual({ amount: 7 });
    expect(sentPayload(p1, "bid_count_update")).toEqual({ bidsIn: 1, totalBidders: 2 });

    game.teardown(); // clears the bidding wait; the round promise is abandoned
    void round;
  });

  it("restores FM write state on resync (picked → write screen, submitted → sent)", () => {
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    const rd = seedFmRound(game, "writing");
    game.lastSync = { type: "fm_browse_start", payload: { items: rd.itemPool, durationMs: 180_000, serverTimestamp: Date.now() } };

    const p1 = client(room, "p1");
    const p2 = client(room, "p2");
    game.handleInput(p1, { action: "fm_pick_item", itemIndex: 2 });
    game.handleInput(p2, { action: "fm_pick_item", itemIndex: 5 });
    game.handleInput(p2, { action: "fm_submit_message", message: "lol" });
    p1.send.mockClear();
    p2.send.mockClear();

    game.sendRoundStateSync(p1);
    expect(sentTypes(p1)).toEqual(["fm_browse_start", "fm_write_start", "fm_pick_update", "fm_write_update"]);
    expect(sentPayload(p1, "fm_write_start").itemIndex).toBe(2);

    game.sendRoundStateSync(p2);
    expect(sentTypes(p2)).toEqual([
      "fm_browse_start",
      "fm_write_start",
      "fm_write_confirmed",
      "fm_pick_update",
      "fm_write_update",
    ]);
  });

  it("restores a cast vote on resync during voting", () => {
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    seedFmRound(game, "voting");
    addEntry(game, "p1", 0, "one");
    addEntry(game, "p2", 1, "two");
    game.lastSync = { type: "fm_voting_start", payload: { entries: [], durationMs: 20_000, serverTimestamp: Date.now(), totalVoters: 3 } };
    const p3 = client(room, "p3");
    game.handleInput(p3, { action: "fm_vote", targetId: "p2" });
    p3.send.mockClear();

    game.sendRoundStateSync(p3);
    expect(sentTypes(p3)).toEqual(["fm_voting_start", "fm_vote_confirmed", "fm_vote_update"]);
    expect(sentPayload(p3, "fm_vote_confirmed")).toEqual({ targetId: "p2" });
  });
});

// ── GX-02: display snapshot ──────────────────────────────────────────────────

describe("Lowball TV resync snapshot (GX-02)", () => {
  it("sends a TV the listing and bid progress but never a phone-only bid ack", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"], { tvIds: ["tv"] });
    const game = new LowballGame(room) as any;
    const round = game.runRound(1);
    game.handleInput(client(room, "p1"), { action: "place_bid", amount: 9 });

    const tv = client(room, "tv");
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["item_listing", "bid_count_update"]);
    expect(sentPayload(tv, "bid_count_update").bidsIn).toBe(1);

    game.teardown(); // clears the bidding wait; the round promise is abandoned
    void round;
  });

  it("sends a TV the FM browse snapshot with the player-status dashboard", () => {
    const room = createRoomStub(["p1", "p2", "p3"], { tvIds: ["tv"] });
    const game = new LowballGame(room) as any;
    const rd = seedFmRound(game, "writing");
    game.lastSync = { type: "fm_browse_start", payload: { items: rd.itemPool, durationMs: 180_000, serverTimestamp: 1 } };
    game.handleInput(client(room, "p1"), { action: "fm_pick_item", itemIndex: 0 });
    game.handleInput(client(room, "p2"), { action: "fm_pick_item", itemIndex: 1 });
    game.handleInput(client(room, "p2"), { action: "fm_submit_message", message: "hi" });

    const tv = client(room, "tv");
    tv.send.mockClear();
    game.sendRoundStateSync(tv);

    expect(sentTypes(tv)).toEqual(["fm_browse_start", "fm_write_update"]);
    const snapshot = sentPayload(tv, "fm_browse_start");
    expect(snapshot.items).toHaveLength(16);
    expect(snapshot.statuses).toEqual([
      { playerId: "p1", playerName: "Player 1", status: "writing" },
      { playerId: "p2", playerName: "Player 2", status: "submitted" },
    ]);
    expect(sentPayload(tv, "fm_write_update")).toEqual({ writtenIn: 1, totalWriters: 3 });
  });

  it("replays the cached reveal entry and results to a TV", () => {
    const room = createRoomStub(["p1", "p2"], { tvIds: ["tv"] });
    const game = new LowballGame(room) as any;
    seedFmRound(game, "reveal");
    const reveal = { playerId: "p1", playerName: "Player 1", item: {}, message: "m", index: 0, total: 2, serverTimestamp: 1 };
    game.lastSync = { type: "fm_reveal_entry", payload: reveal };
    const tv = client(room, "tv");
    game.sendRoundStateSync(tv);
    expect(tv.send).toHaveBeenCalledWith("fm_reveal_entry", reveal);
  });

  it("does nothing outside in_round", () => {
    const room = createRoomStub(["p1", "p2"], { tvIds: ["tv"] });
    const game = new LowballGame(room) as any;
    game.lastSync = { type: "item_listing", payload: {} };
    room.state.phase = "round_end";
    const tv = client(room, "tv");
    game.sendRoundStateSync(tv);
    expect(tv.send).not.toHaveBeenCalled();
  });
});

// ── G25-3: no filler entries ─────────────────────────────────────────────────

describe("Lowball FM non-submitters (G25-3)", () => {
  it("does not reveal, ballot or score players who never submitted", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"], { gameMode: "funny_messages" });
    const game = new LowballGame(room) as any;
    const round = game.runRound(1);

    const p1 = client(room, "p1");
    const p2 = client(room, "p2");
    const p3 = client(room, "p3");
    game.handleInput(p1, { action: "fm_pick_item", itemIndex: 0 });
    game.handleInput(p1, { action: "fm_submit_message", message: "Is this haunted?" });
    game.handleInput(p2, { action: "fm_pick_item", itemIndex: 1 });
    game.handleInput(p2, { action: "fm_submit_message", message: "I can do $3" });
    game.handleInput(p3, { action: "fm_pick_item", itemIndex: 2 });

    // p3 never submits (2 of 3 is under the 75% rush) → the 90 s window times out.
    await vi.advanceTimersByTimeAsync(FM_WRITE_DURATION_MS - 1_000);
    expect(game.fmRoundData.phase).toBe("writing");
    await vi.advanceTimersByTimeAsync(2_900);
    expect(game.fmRoundData.phase).toBe("reveal");
    expect(broadcastsOf(room, "fm_deadline")).toHaveLength(0);

    // A late message during the reveal must not create a hidden scored entry.
    game.handleInput(p3, { action: "fm_submit_message", message: "late!" });
    expect(game.fmRoundData.entries.has("p3")).toBe(false);

    const reveals = broadcastsOf(room, "fm_reveal_entry");
    expect(reveals).toHaveLength(1); // first reveal fires immediately
    expect(reveals[0]).toMatchObject({ index: 0, total: 2 });

    await vi.advanceTimersByTimeAsync(FM_REVEAL_ENTRY_MS);
    expect(broadcastsOf(room, "fm_reveal_entry")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(FM_REVEAL_ENTRY_MS);
    expect(broadcastsOf(room, "fm_reveal_entry").map((r) => r.playerId).sort()).toEqual(["p1", "p2"]);
    expect(broadcastsOf(room, "fm_reveal_done")).toHaveLength(0); // GX-11: dead broadcast removed

    const voting = broadcastsOf(room, "fm_voting_start")[0];
    expect(voting.entries.map((e: { playerId: string }) => e.playerId).sort()).toEqual(["p1", "p2"]);

    game.handleInput(p3, { action: "fm_vote", targetId: "p1" });
    game.handleInput(p1, { action: "fm_vote", targetId: "p2" });
    game.handleInput(p2, { action: "fm_vote", targetId: "p1" });
    await vi.advanceTimersByTimeAsync(400);

    const result = broadcastsOf(room, "fm_result")[0];
    expect(result.entries).toHaveLength(2);
    expect(result.scores).toEqual({ p1: 25 + 2 * 50 + 100, p2: 25 + 50, p3: 0 });
    expect(result.winners).toEqual(["p1"]);
    expect(result.votingSkipped).toBeNull();
    // Authors are unmasked on the results, most votes first.
    expect(result.entries[0]).toMatchObject({ playerId: "p1", playerName: "Player 1", voteCount: 2, points: 225 });
    expect(game.lastSync.type).toBe("fm_result");

    await vi.advanceTimersByTimeAsync(15_000);
    await round;
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(225);
    expect(room.state.players.get("p2").score).toBe(75);
    expect(room.state.players.get("p3").score).toBe(0);
  });
});

// ── GX-05: no stale data in a skipped round ──────────────────────────────────

describe("Lowball per-round reset (GX-05)", () => {
  it("a skipped round does not re-score the previous (practice) round", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    // Leftover classic data from the practice round.
    game.roundData = {
      item: ITEM_CATALOGUE[0],
      reserve: 1,
      bids: new Map([["p1", { playerId: "p1", playerName: "Player 1", amount: 5, timestamp: 1 }]]),
      biddingStartedAt: 0,
      phase: "results",
    };
    game.lastSync = { type: "round_result", payload: { stale: true } };

    // Round 1: only one active player → skipped.
    room.state.players.get("p2").isConnected = false;
    room.state.players.get("p2").disconnectedAt = 1; // long gone
    await game.runRound(1);
    game.scoreRound(1);

    expect(room.state.players.get("p1").score).toBe(0);
    expect(game.roundData).toBeNull();
    expect(game.lastSync).toEqual({ type: "round_skipped", payload: { reason: "Need at least 2 players" } });
  });
});

// ── GX-08: reconnect migration ───────────────────────────────────────────────

describe("Lowball reconnect migration (GX-08)", () => {
  it("migrates FM votes, reveal order and cached ballot ids; resolves stale ballots", () => {
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    seedFmRound(game, "voting");
    addEntry(game, "p1", 0, "one");
    addEntry(game, "p2", 1, "two");
    game.fmRoundData.votes.set("p2", "p1");
    game.lastSync = {
      type: "fm_voting_start",
      payload: {
        durationMs: 20_000,
        serverTimestamp: 1,
        totalVoters: 3,
        entries: [
          { playerId: "p1", playerName: "Player 1", item: {}, message: "one" },
          { playerId: "p2", playerName: "Player 2", item: {}, message: "two" },
        ],
      },
    };

    migratePlayer(room, "p1", "p1b");
    game.onPlayerReconnected("p1", "p1b", client(room, "p1b"));

    expect(game.fmRoundData.entries.has("p1b")).toBe(true);
    expect(game.fmRoundData.revealOrder).toEqual(["p1b", "p2"]);
    expect(game.fmRoundData.votes.get("p2")).toBe("p1b");
    expect(game.lastSync.payload.entries.map((e: { playerId: string }) => e.playerId)).toEqual(["p1b", "p2"]);

    // p3's phone never refreshed: its ballot still says "p1".
    game.handleInput(client(room, "p3"), { action: "fm_vote", targetId: "p1" });
    expect(game.fmRoundData.votes.get("p3")).toBe("p1b");

    const result = game._computeFmResults();
    expect(result.scores.p1b).toBe(25 + 2 * 50 + 100);
  });

  it("migrates classic bids and the cached reveal/result payload", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new LowballGame(room) as any;
    game.roundData = {
      item: ITEM_CATALOGUE[0],
      reserve: 1,
      bids: new Map([["p1", { playerId: "p1", playerName: "Player 1", amount: 5, timestamp: 1 }]]),
      biddingStartedAt: 0,
      phase: "results",
    };
    game.lastSync = { type: "round_result", payload: game._computeClassicResults() };

    migratePlayer(room, "p1", "p1b");
    game.onPlayerReconnected("p1", "p1b", client(room, "p1b"));

    expect(game.roundData.bids.get("p1b")).toMatchObject({ playerId: "p1b", amount: 5 });
    expect(game.lastSync.payload.scores).toHaveProperty("p1b");
    expect(game.lastSync.payload.scores).not.toHaveProperty("p1");
    expect(game.lastSync.payload.rankings[0].playerId).toBe("p1b");
  });
});

// ── Untrusted input ──────────────────────────────────────────────────────────

describe("Lowball untrusted input", () => {
  it("ignores wrongly typed fields without throwing", () => {
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    seedFmRound(game, "writing");
    const p1 = client(room, "p1");
    expect(() => {
      game.handleInput(p1, { action: "fm_pick_item", itemIndex: "3" });
      game.handleInput(p1, { action: "fm_submit_message", message: 42 });
      game.handleInput(p1, { action: "fm_vote", targetId: { id: "p2" } });
      game.handleInput(p1, { action: "place_bid", amount: "100" });
      game.handleInput(p1, { action: 7 });
    }).not.toThrow();
    expect(game.fmRoundData.picks.size).toBe(0);
  });
});

// ── H: bidding time follows the lobby time limit ─────────────────────────────

describe("Lowball classic bidding time (H)", () => {
  it("uses the lobby time limit, clamped to 10–60 s", () => {
    expect(LowballGame.biddingDurationMs(20)).toBe(20_000);
    expect(LowballGame.biddingDurationMs(5)).toBe(10_000);
    expect(LowballGame.biddingDurationMs(300)).toBe(60_000);
    expect(LowballGame.biddingDurationMs(Number.NaN)).toBe(20_000);
    expect(LowballGame.biddingDurationMs(undefined)).toBe(20_000);
    expect(LowballGame.defaultTimeLimitSecs).toBe(20);
  });

  it("announces the configured bidding time and closes bidding after it", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 30;
    const game = new LowballGame(room) as any;
    const round = game.runRound(1);
    expect(broadcastsOf(room, "item_listing")[0].durationMs).toBe(30_000);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(game.roundData.phase).toBe("bidding");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(game.roundData.phase).toBe("reveal");

    game.teardown();
    void round;
  });
});

// ── C: round range per mode ──────────────────────────────────────────────────

describe("Lowball round count per mode (C)", () => {
  it("clamps Funny Messages to 1–3 rounds and classic to 3–10", async () => {
    const fm = createRoomStub(["p1", "p2", "p3"], { gameMode: "funny_messages" });
    fm.state.gameConfig.roundCount = 5;
    await (new LowballGame(fm) as any).onLoad();
    expect(fm.state.gameConfig.roundCount).toBe(3);

    const fmOne = createRoomStub(["p1", "p2", "p3"], { gameMode: "funny_messages" });
    fmOne.state.gameConfig.roundCount = 1;
    await (new LowballGame(fmOne) as any).onLoad();
    expect(fmOne.state.gameConfig.roundCount).toBe(1);

    const classic = createRoomStub(["p1", "p2"]);
    classic.state.gameConfig.roundCount = 1;
    await (new LowballGame(classic) as any).onLoad();
    expect(classic.state.gameConfig.roundCount).toBe(3);

    expect(LowballGame.roundRangeForMode("funny_messages")).toEqual({ min: 1, max: 3, default: 2 });
    expect(LowballGame.roundRangeForMode("classic")).toEqual({ min: 3, max: 10, default: 5 });
  });
});

// ── K: the reserve always comes from reserveFraction ─────────────────────────

describe("Lowball reserve (K)", () => {
  it("is asking × reserveFraction, kept within 5–95% of asking", () => {
    for (const item of ITEM_CATALOGUE) {
      const reserve = computeReserve(item);
      expect(reserve).toBe(Math.max(1, Math.round(item.askingPrice * item.reserveFraction)));
      expect(reserve).toBeLessThanOrEqual(item.askingPrice);
      expect(reserve).toBeGreaterThanOrEqual(1);
    }
    expect(computeReserve({ ...ITEM_CATALOGUE[0], askingPrice: 100, reserveFraction: 2 })).toBe(95);
  });
});

// ── D: classic results are frozen when the reveal starts ─────────────────────

/** Run a classic round up to the reveal with fixed bids (item: asking 450, reserve 180). */
async function classicToReveal(ids: string[], bids: Record<string, number>) {
  vi.useFakeTimers();
  const room = createRoomStub(ids);
  room.state.gameConfig.timeLimitSecs = 20;
  const game = new LowballGame(room) as any;
  const round = game.runRound(1);
  game.roundData.item = { ...game.roundData.item, askingPrice: 450 };
  game.roundData.reserve = 180;
  for (const [id, amount] of Object.entries(bids)) {
    game.handleInput(client(room, id), { action: "place_bid", amount });
    await vi.advanceTimersByTimeAsync(5); // distinct timestamps
  }
  await vi.advanceTimersByTimeAsync(400);
  return { room, game, round };
}

describe("Lowball classic frozen results (D)", () => {
  it("sends the verdicts and pacing with the reveal and scores exactly what was shown", async () => {
    const { room, game, round } = await classicToReveal(["p1", "p2", "p3"], { p1: 150, p2: 190, p3: 300 });
    const reveal = broadcastsOf(room, "reveal_start")[0];
    expect(reveal.bids.map((b: { amount: number }) => b.amount)).toEqual([150, 190, 300]);
    expect(reveal.stepMs).toBe(REVEAL_PER_BID_MS);
    expect(reveal.reserveAtMs).toBe(4 * REVEAL_PER_BID_MS);
    expect(reveal.durationMs).toBe(8_000); // 3.2 s + 3.5 s hold, floored at 8 s
    expect(reveal.rankings).toEqual([
      { playerId: "p2", playerName: "Player 2", amount: 190, accepted: true, rank: 1, pointsEarned: 25 + 100 + 25, rankBonus: 100, closeShave: true },
      { playerId: "p3", playerName: "Player 3", amount: 300, accepted: true, rank: 2, pointsEarned: 25 + 50, rankBonus: 50, closeShave: false },
      { playerId: "p1", playerName: "Player 1", amount: 150, accepted: false, rank: 0, pointsEarned: 0, rankBonus: 0, closeShave: false },
    ]);

    // p2's phone locks during the reveal and the grace runs out.
    room.state.players.delete("p2");
    game.onPlayerDropped("p2");
    expect(game.roundData.bids.has("p2")).toBe(true);

    await vi.advanceTimersByTimeAsync(8_000);
    const result = broadcastsOf(room, "round_result")[0];
    expect(result.rankings).toEqual(reveal.rankings);
    expect(result.scores).toEqual({ p1: 0, p2: 150, p3: 75 });

    await vi.advanceTimersByTimeAsync(15_000);
    await round;
    game.scoreRound(1);
    // p3 stays 2nd (+75): the shown results, not a recomputation without p2.
    expect(room.state.players.get("p3").score).toBe(75);
    expect(room.state.players.get("p1").score).toBe(0);
  });

  it("scales the reveal with the number of bids (capped)", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `p${i + 1}`);
    const bids = Object.fromEntries(ids.map((id, i) => [id, 100 + i * 10]));
    const { room, game } = await classicToReveal(ids, bids);
    const reveal = broadcastsOf(room, "reveal_start")[0];
    expect(reveal.reserveAtMs).toBe(13 * REVEAL_PER_BID_MS);
    expect(reveal.durationMs).toBe(13 * REVEAL_PER_BID_MS + REVEAL_VERDICT_HOLD_MS);
    game.teardown();
  });

});

// ── RES-02: work sent before a drop stays in the round ───────────────────────

/** GammaRoom's `creditPoints`: records who was credited (by the id the game knew). */
function trackCredits(room: RoomStub): Record<string, number> {
  const credited: Record<string, number> = {};
  room.creditPoints = (id: string, points: number) => {
    credited[id] = (credited[id] ?? 0) + points;
    return true;
  };
  return credited;
}

/** GammaRoom's drop: the game hears about it, then the slot goes. */
function drop(room: RoomStub, game: any, id: string) {
  game.onPlayerDropped(id);
  room.state.players.delete(id);
}

describe("Lowball keeps a dropped player's sent work (RES-02)", () => {
  it("a bid sent before the drop is revealed, ranked and scored; the wait and the counter skip them", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const credited = trackCredits(room);
    const game = new LowballGame(room) as any;
    const round = game.runRound(1);
    game.roundData.item = { ...game.roundData.item, askingPrice: 450 };
    game.roundData.reserve = 180;

    game.handleInput(client(room, "p2"), { action: "place_bid", amount: 190 });
    await vi.advanceTimersByTimeAsync(5); // distinct timestamps
    // p2's phone locks; the grace runs out while the others think.
    drop(room, game, "p2");
    expect(game.roundData.bids.has("p2")).toBe(true);

    room.broadcast.mockClear();
    game.handleInput(client(room, "p1"), { action: "place_bid", amount: 300 });
    // 2 of 3, not "2 of 2": p2's bid counts on both sides.
    expect(broadcastsOf(room, "bid_count_update")).toEqual([{ bidsIn: 2, totalBidders: 3 }]);
    await vi.advanceTimersByTimeAsync(5);
    game.handleInput(client(room, "p3"), { action: "place_bid", amount: 150 });

    // Everyone still here has bid: the reveal starts without waiting on p2.
    await vi.advanceTimersByTimeAsync(400);
    const reveal = broadcastsOf(room, "reveal_start")[0];
    expect(reveal.bids.map((b: { playerId: string }) => b.playerId)).toEqual(["p3", "p2", "p1"]);
    expect(reveal.rankings[0]).toMatchObject({ playerId: "p2", playerName: "Player 2", rank: 1, accepted: true });

    await vi.advanceTimersByTimeAsync(30_000);
    await round;
    game.scoreRound(1);
    expect(credited).toEqual({ p2: 25 + 100 + 25, p1: 25 + 50 });
  });

  it("a message sent before the drop is revealed, votable and scored; an unsent pick goes", async () => {
    const { room, game, round, send } = startFm(["p1", "p2", "p3", "p4", "p5"]);
    const credited = trackCredits(room);
    send("p1", 0, "one");
    send("p2", 1, "two");
    game.handleInput(client(room, "p3"), { action: "fm_pick_item", itemIndex: 2 });

    drop(room, game, "p2"); // sent: kept
    drop(room, game, "p3"); // only picked: dropped
    expect(game.fmRoundData.entries.has("p2")).toBe(true);
    expect(game.fmRoundData.picks.has("p2")).toBe(true);
    expect(game.fmRoundData.picks.has("p3")).toBe(false);

    // A TV that rejoins now still lists p2 as sent; the counter reads 2 of 4.
    const tv = client(room, "tv");
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(sentPayload(tv, "fm_browse_start").statuses).toContainEqual({ playerId: "p2", playerName: "Player 2", status: "submitted" });
    expect(sentPayload(tv, "fm_write_update")).toEqual({ writtenIn: 2, totalWriters: 4 });

    send("p4", 3, "four");
    send("p5", 4, "five");
    await vi.advanceTimersByTimeAsync(400);
    expect(game.fmRoundData.phase).toBe("reveal");
    expect(broadcastsOf(room, "fm_reveal_entry")[0].total).toBe(4);

    await vi.advanceTimersByTimeAsync(4 * FM_REVEAL_ENTRY_MS + 100);
    const ballot = broadcastsOf(room, "fm_voting_start")[0];
    expect(ballot.entries.map((e: { playerId: string }) => e.playerId).sort()).toEqual(["p1", "p2", "p4", "p5"]);
    game.handleInput(client(room, "p1"), { action: "fm_vote", targetId: "p2" });
    game.handleInput(client(room, "p4"), { action: "fm_vote", targetId: "p2" });
    game.handleInput(client(room, "p5"), { action: "fm_vote", targetId: "p1" });
    expect(sentPayload(client(room, "p1"), "fm_vote_confirmed")).toEqual({ targetId: "p2" });

    // Everyone still here voted: the vote ends without waiting on p2.
    await vi.advanceTimersByTimeAsync(400);
    const result = broadcastsOf(room, "fm_result")[0];
    expect(result.winners).toEqual(["p2"]);
    expect(result.entries.find((e: { playerId: string }) => e.playerId === "p2")).toMatchObject({ playerName: "Player 2", voteCount: 2 });

    await vi.advanceTimersByTimeAsync(15_000);
    await round;
    game.scoreRound(1);
    expect(credited).toEqual({ p1: 25 + 50, p2: 25 + 2 * 50 + 100, p4: 25, p5: 25 });
  });

  it("a player who comes back finds their message under their new id", () => {
    const room = createRoomStub(["p1", "p2", "p3"], { gameMode: "funny_messages" });
    const game = new LowballGame(room) as any;
    seedFmRound(game, "voting");
    addEntry(game, "p1", 0, "one");
    addEntry(game, "p2", 1, "two");
    game.fmRoundData.votes.set("p3", "p2");
    game.lastSync = {
      type: "fm_voting_start",
      payload: { durationMs: 20_000, serverTimestamp: 1, totalVoters: 3, entries: [{ playerId: "p2", message: "two" }] },
    };

    drop(room, game, "p2");
    // Back under a new session (GammaRoom restores the slot, then tells the game).
    room.state.players.set("p2b", { ...createPlayer("p2b", "Player 2"), sittingOut: true });
    game.onPlayerReturned("p2", "p2b");

    expect(game.fmRoundData.entries.get("p2b")).toMatchObject({ playerId: "p2b", message: "two" });
    expect(game.fmRoundData.revealOrder).toEqual(["p1", "p2b"]);
    expect(game.fmRoundData.votes.get("p3")).toBe("p2b");
    expect(game.lastSync.payload.entries[0].playerId).toBe("p2b");
    // A phone still holding the old id on its ballot reaches the new one.
    game.handleInput(client(room, "p1"), { action: "fm_vote", targetId: "p2" });
    expect(game.fmRoundData.votes.get("p1")).toBe("p2b");
  });
});

// ── C: Funny Messages pacing ─────────────────────────────────────────────────

/** Start a real FM round; every listed player picks item i and sends a message. */
function startFm(ids: string[]) {
  vi.useFakeTimers();
  const room = createRoomStub(ids, { gameMode: "funny_messages", tvIds: ["tv"] });
  const game = new LowballGame(room) as any;
  const round = game.runRound(1);
  const send = (id: string, i: number, message = `msg ${id}`) => {
    game.handleInput(client(room, id), { action: "fm_pick_item", itemIndex: i });
    game.handleInput(client(room, id), { action: "fm_submit_message", message });
  };
  return { room, game, round, send };
}

describe("Lowball Funny Messages pacing (C)", () => {
  it("writes for 90 s, and cuts the clock to 20 s once 75% have sent", async () => {
    const { room, game, round, send } = startFm(["p1", "p2", "p3", "p4"]);
    expect(broadcastsOf(room, "fm_browse_start")[0]).toMatchObject({ durationMs: FM_WRITE_DURATION_MS, rushed: false });

    await vi.advanceTimersByTimeAsync(10_000);
    send("p1", 0);
    send("p2", 1);
    expect(broadcastsOf(room, "fm_deadline")).toHaveLength(0);
    send("p3", 2);

    const deadline = broadcastsOf(room, "fm_deadline");
    expect(deadline).toHaveLength(1);
    expect(deadline[0]).toMatchObject({ durationMs: FM_RUSH_REMAINING_MS, rushed: true });
    // A phone/TV that resyncs now gets the rushed clock.
    expect(game.lastSync.payload).toMatchObject({ durationMs: FM_RUSH_REMAINING_MS, rushed: true });
    // p4 picks late: its write clock is the rushed one.
    game.handleInput(client(room, "p4"), { action: "fm_pick_item", itemIndex: 3 });
    expect(sentPayload(client(room, "p4"), "fm_write_start")).toMatchObject({ rushed: true });
    expect(sentPayload(client(room, "p4"), "fm_write_start").durationMs).toBeLessThanOrEqual(FM_RUSH_REMAINING_MS);

    await vi.advanceTimersByTimeAsync(FM_RUSH_REMAINING_MS - 1_000);
    expect(game.fmRoundData.phase).toBe("writing");
    await vi.advanceTimersByTimeAsync(3_000); // + the 1.5 s in-flight grace
    expect(game.fmRoundData.phase).toBe("reveal");
    expect(broadcastsOf(room, "fm_deadline")).toHaveLength(1);

    game.teardown();
    void round;
  });

  it("reveals each message anonymously for 9.5 s", async () => {
    const { room, game, round, send } = startFm(["p1", "p2", "p3"]);
    send("p1", 0, "one");
    send("p2", 1, "two");
    send("p3", 2, "three");
    await vi.advanceTimersByTimeAsync(400);

    const first = broadcastsOf(room, "fm_reveal_entry")[0];
    expect(first).toMatchObject({ buyerNo: 1, index: 0, total: 3, durationMs: FM_REVEAL_ENTRY_MS });
    expect(first.messageAtMs).toBeLessThan(FM_REVEAL_ENTRY_MS);
    expect(first).not.toHaveProperty("playerName");

    await vi.advanceTimersByTimeAsync(3 * FM_REVEAL_ENTRY_MS);
    const ballot = broadcastsOf(room, "fm_voting_start")[0];
    expect(ballot.entries.map((e: { buyerNo: number }) => e.buyerNo)).toEqual([1, 2, 3]);
    for (const e of ballot.entries) expect(e).not.toHaveProperty("playerName");

    game.teardown();
    void round;
  });
});

// ── F: two players, ties ─────────────────────────────────────────────────────

describe("Lowball Funny Messages votes (F)", () => {
  it("skips the vote with two players and gives both participation points", async () => {
    const { room, game, round, send } = startFm(["p1", "p2"]);
    send("p1", 0);
    send("p2", 1);
    await vi.advanceTimersByTimeAsync(400 + 2 * FM_REVEAL_ENTRY_MS + 100);

    expect(broadcastsOf(room, "fm_voting_start")).toHaveLength(0);
    const result = broadcastsOf(room, "fm_result")[0];
    expect(result.votingSkipped).toBe("two_players");
    expect(result.winners).toEqual([]);
    expect(result.scores).toEqual({ p1: 25, p2: 25 });

    await vi.advanceTimersByTimeAsync(15_000);
    await round;
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(25);
  });

  it("names every tied winner and gives each the bonus", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new LowballGame(room) as any;
    seedFmRound(game, "voting");
    addEntry(game, "p1", 0, "one");
    addEntry(game, "p2", 1, "two");
    addEntry(game, "p3", 2, "three");
    game.fmRoundData.votes.set("p1", "p2");
    game.fmRoundData.votes.set("p2", "p1");
    game.fmRoundData.votes.set("p3", "p1");
    game.fmRoundData.votes.set("p4", "p2");

    const result = game._computeFmResults();
    expect(result.winners.sort()).toEqual(["p1", "p2"]);
    expect(result.scores).toEqual({ p1: 25 + 100 + 100, p2: 25 + 100 + 100, p3: 25 });
    expect(result.entries.map((e: { buyerNo: number }) => e.buyerNo)).toEqual([1, 2, 3]);
  });

  it("keeps a dropped player's entry and the scores shown once the reveal has started (D)", () => {
    const room = createRoomStub(["p1", "p2", "p3"], { gameMode: "funny_messages" });
    const game = new LowballGame(room) as any;
    seedFmRound(game, "voting");
    addEntry(game, "p1", 0, "one");
    addEntry(game, "p2", 1, "two");
    game.fmRoundData.votes.set("p3", "p2");

    game.onPlayerDropped("p2");
    expect(game.fmRoundData.entries.has("p2")).toBe(true);
    expect(game.fmRoundData.votes.get("p3")).toBe("p2");

    game.fmRoundData.results = game._computeFmResults();
    game.fmRoundData.phase = "results";
    room.state.players.delete("p2");
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(25);
    expect(room.state.players.get("p3").score).toBe(0);
  });
});

// ── P5: "Ha!" reactions during the FM reveal ─────────────────────────────────

/**
 * An FM round mid-reveal: p1, p2 and p3 sent messages (reveal order p1, p2,
 * p3), entry `index` went up `sinceMs` ago. Fake timers, so Date.now is ours.
 */
function seedReveal(ids: string[] = ["p1", "p2", "p3", "p4"], index = 0, sinceMs = FM_REVEAL_MESSAGE_AT_MS) {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const room = createRoomStub(ids, { gameMode: "funny_messages", tvIds: ["tv"] });
  const game = new LowballGame(room) as any;
  const rd = seedFmRound(game, "reveal");
  addEntry(game, "p1", 0, "one");
  addEntry(game, "p2", 1, "two");
  addEntry(game, "p3", 2, "three");
  rd.revealIndex = index;
  rd.revealEntryAt = Date.now() - sinceMs;
  game.lastSync = {
    type: "fm_reveal_entry",
    payload: { playerId: rd.revealOrder[index], buyerNo: index + 1, index, total: 3, serverTimestamp: rd.revealEntryAt },
  };
  const react = (id: string, kind = "ha", i = index) =>
    game.handleInput(client(room, id), { action: "fm_react", kind, index: i });
  return { room, game, rd, react };
}

describe("Lowball FM reactions (P5)", () => {
  it("broadcasts an accepted reaction with the running total and the reactor's count", () => {
    const { room, rd, react } = seedReveal();
    react("p2", "ha");
    react("p3", "savage");
    react("p4", "cheap");
    const sent = broadcastsOf(room, "fm_reaction");
    expect(sent).toEqual([
      { index: 0, kind: "ha", playerId: "p2", total: 1, used: 1 },
      { index: 0, kind: "savage", playerId: "p3", total: 2, used: 1 },
      { index: 0, kind: "cheap", playerId: "p4", total: 3, used: 1 },
    ]);
    expect(rd.reactions.get("p1").counts).toEqual({ ha: 1, savage: 1, cheap: 1 });
  });

  it("never lets the author react to their own message", () => {
    const { room, rd, react } = seedReveal();
    react("p1"); // p1 wrote entry 0
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(0);
    expect(rd.reactions.size).toBe(0);
  });

  it("rate-limits each player to one reaction per 400 ms", () => {
    const { room, react } = seedReveal();
    react("p2");
    react("p2"); // same instant: dropped
    vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS - 1);
    react("p2"); // still inside the window: dropped
    react("p3"); // someone else: fine
    vi.advanceTimersByTime(1);
    react("p2"); // 400 ms after the first: counts
    expect(broadcastsOf(room, "fm_reaction").map((r) => r.playerId)).toEqual(["p2", "p3", "p2"]);
  });

  it("caps each player's reactions per message, and the cap resets for the next message", () => {
    const { room, game, rd, react } = seedReveal();
    for (let i = 0; i < FM_REACTION_CAP_PER_ENTRY + 5; i++) {
      react("p2");
      vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    }
    const mine = broadcastsOf(room, "fm_reaction").filter((r) => r.playerId === "p2");
    expect(mine).toHaveLength(FM_REACTION_CAP_PER_ENTRY);
    expect(mine.at(-1).used).toBe(FM_REACTION_CAP_PER_ENTRY);

    // Next message (p2's own): p2 can't react; p3 can, from zero.
    rd.revealIndex = 1;
    rd.revealEntryAt = Date.now() - FM_REVEAL_MESSAGE_AT_MS;
    react("p2", "ha", 1);
    react("p3", "ha", 1);
    expect(broadcastsOf(room, "fm_reaction").at(-1)).toMatchObject({ index: 1, playerId: "p3", used: 1, total: 1 });
    expect(rd.reactions.get("p2").byPlayer.has("p2")).toBe(false);
    void game;
  });

  it("only counts toward the message on screen, once its bubble has landed", () => {
    // Entry 0 went up 1 s ago: the bubble lands at 2.5 s, reactions open at 1.5 s.
    const { room, rd, react } = seedReveal(undefined, 0, 1_000);
    react("p2");
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(0);
    vi.advanceTimersByTime(FM_REVEAL_MESSAGE_AT_MS - 1_000 - 1_000); // 1.5 s in: the slack opens
    react("p2");
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(1);

    // A tap aimed at the previous/next message (in flight across the switch).
    vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    react("p3", "ha", 1);
    react("p3", "ha", -1);
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(1);
    expect(rd.reactions.get("p1").counts.ha).toBe(1);
  });

  it("ignores reactions outside the reveal, bad kinds, bad indexes and non-players", () => {
    const { room, game, rd, react } = seedReveal();
    react("p2", "lol");
    react("p2", 3 as unknown as string);
    react("p2", "ha", 0.5);
    react("tv"); // a display (never a player)
    // `index` missing or wrongly typed.
    expect(() => {
      game.handleInput(client(room, "p3"), { action: "fm_react", kind: "ha" });
      game.handleInput(client(room, "p3"), { action: "fm_react", kind: "ha", index: "0" });
    }).not.toThrow();
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(0);

    for (const phase of ["writing", "voting", "results"] as const) {
      rd.phase = phase;
      react("p2");
    }
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(0);
  });

  it("counts reactions per message on the results; the crowd favourite is a badge, never points", () => {
    const { rd, game, react } = seedReveal();
    // Entry 0 (p1): p2 mashes 4×. Entry 1 (p2): p1, p3, p4 once each = 3 from 3 people.
    for (let i = 0; i < 4; i++) {
      react("p2", i % 2 ? "savage" : "ha");
      vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    }
    rd.revealIndex = 1;
    rd.revealEntryAt = Date.now() - FM_REVEAL_MESSAGE_AT_MS;
    react("p1", "ha", 1);
    react("p3", "cheap", 1);
    react("p4", "ha", 1);
    rd.revealIndex = -1;
    rd.phase = "voting";
    rd.votes.set("p2", "p3");
    rd.votes.set("p4", "p3");

    const result = game._computeFmResults();
    const by = (id: string) => result.entries.find((e: { playerId: string }) => e.playerId === id);
    expect(by("p1")).toMatchObject({ reactions: 4, reactionCounts: { ha: 2, savage: 2, cheap: 0 } });
    expect(by("p2")).toMatchObject({ reactions: 3, reactionCounts: { ha: 2, savage: 0, cheap: 1 } });
    expect(by("p3")).toMatchObject({ reactions: 0, reactionCounts: { ha: 0, savage: 0, cheap: 0 } });
    expect(result.crowdFavourites).toEqual(["p1"]);
    // Scores and the vote winner ignore reactions entirely.
    expect(result.winners).toEqual(["p3"]);
    expect(result.scores).toEqual({ p1: 25, p2: 25, p3: 25 + 2 * 50 + 100, p4: 0 });
  });

  it("breaks a crowd-favourite tie by distinct reactors, then shares it; none without reactions", () => {
    const { rd, game, react } = seedReveal();
    // Entry 0 (p1): p2 twice. Entry 1 (p2): p3 and p4 once each. Both total 2.
    react("p2");
    vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    react("p2");
    rd.revealIndex = 1;
    react("p3", "ha", 1);
    react("p4", "ha", 1);
    expect(game._computeFmResults().crowdFavourites).toEqual(["p2"]);

    // Entry 2 (p3): p1 and p4 once each — same total and reactors as entry 1.
    vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    rd.revealIndex = 2;
    react("p1", "ha", 2);
    react("p4", "ha", 2);
    expect(game._computeFmResults().crowdFavourites.sort()).toEqual(["p2", "p3"]);

    rd.reactions.clear();
    expect(game._computeFmResults().crowdFavourites).toEqual([]);
  });

  it("resyncs the tally to a TV and the reactor's own count to a refreshed phone", () => {
    const { room, game, react } = seedReveal();
    react("p2", "ha");
    react("p3", "savage");
    vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    react("p2", "cheap");

    const tv = client(room, "tv");
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["fm_reveal_entry", "fm_reaction_sync"]);
    expect(sentPayload(tv, "fm_reaction_sync")).toEqual({
      index: 0,
      counts: { ha: 1, savage: 1, cheap: 1 },
      total: 3,
      used: 0,
    });

    const p2 = client(room, "p2");
    game.sendRoundStateSync(p2);
    expect(sentPayload(p2, "fm_reaction_sync")).toMatchObject({ index: 0, total: 3, used: 2 });
  });

  it("survives a reconnect: the reactor keeps their cap and cooldown, the author keeps their count", () => {
    const { room, game, rd, react } = seedReveal();
    for (let i = 0; i < FM_REACTION_CAP_PER_ENTRY; i++) {
      react("p2");
      vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    }
    react("p3");

    // The reactor (p2) reloads: same cap on the same message.
    migratePlayer(room, "p2", "p2b");
    game.onPlayerReconnected("p2", "p2b", client(room, "p2b"));
    react("p2b");
    expect(broadcastsOf(room, "fm_reaction").filter((r) => r.playerId === "p2b")).toHaveLength(0);
    game.sendRoundStateSync(client(room, "p2b"));
    expect(sentPayload(client(room, "p2b"), "fm_reaction_sync")).toMatchObject({ used: FM_REACTION_CAP_PER_ENTRY });

    // p3 reloads straight after reacting: the 400 ms cooldown follows them.
    migratePlayer(room, "p3", "p3b");
    game.onPlayerReconnected("p3", "p3b", client(room, "p3b"));
    react("p3b");
    expect(broadcastsOf(room, "fm_reaction").filter((r) => r.playerId === "p3b")).toHaveLength(0);
    vi.advanceTimersByTime(FM_REACTION_COOLDOWN_MS);
    react("p3b");
    expect(broadcastsOf(room, "fm_reaction").at(-1)).toMatchObject({ playerId: "p3b", used: 2 });

    // The author (p1) reloads: their reactions move with them to the results.
    migratePlayer(room, "p1", "p1b");
    game.onPlayerReconnected("p1", "p1b", client(room, "p1b"));
    expect(rd.revealOrder[0]).toBe("p1b");
    react("p1b"); // still can't react to their own message
    expect(broadcastsOf(room, "fm_reaction").filter((r) => r.playerId === "p1b")).toHaveLength(0);
    const result = game._computeFmResults();
    expect(result.entries.find((e: { playerId: string }) => e.playerId === "p1b").reactions).toBe(
      FM_REACTION_CAP_PER_ENTRY + 2,
    );
    expect(result.crowdFavourites).toEqual(["p1b"]);
  });

  it("keeps the reveal timing: reactions in a real round don't move the ballot", async () => {
    const { room, game, round, send } = startFm(["p1", "p2", "p3"]);
    send("p1", 0, "one");
    send("p2", 1, "two");
    send("p3", 2, "three");
    await vi.advanceTimersByTimeAsync(400);
    const startedAt = Date.now();

    const first = broadcastsOf(room, "fm_reveal_entry")[0];
    const reactors = ["p1", "p2", "p3"].filter((id) => id !== first.playerId);
    await vi.advanceTimersByTimeAsync(FM_REVEAL_MESSAGE_AT_MS);
    for (let i = 0; i < 6; i++) {
      for (const id of reactors) game.handleInput(client(room, id), { action: "fm_react", kind: "ha", index: 0 });
      await vi.advanceTimersByTimeAsync(FM_REACTION_COOLDOWN_MS);
    }
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(12);
    expect(broadcastsOf(room, "fm_reveal_entry")).toHaveLength(1);

    // The ballot still opens exactly 3 × 9.5 s after the reveal began.
    await vi.advanceTimersByTimeAsync(3 * FM_REVEAL_ENTRY_MS - (Date.now() - startedAt) - 400);
    expect(broadcastsOf(room, "fm_voting_start")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(broadcastsOf(room, "fm_voting_start")).toHaveLength(1);
    expect(game.fmRoundData.revealIndex).toBe(-1);
    // A late tap during voting is ignored.
    game.handleInput(client(room, reactors[0]), { action: "fm_react", kind: "ha", index: 2 });
    expect(broadcastsOf(room, "fm_reaction")).toHaveLength(12);

    game.teardown();
    void round;
  });
});

describe("Lowball perf: no repeat broadcasts, no timers left behind", () => {
  it("a re-pick confirms privately but does not re-broadcast unchanged counts/status", () => {
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    seedFmRound(game, "writing");
    const p1 = client(room, "p1");

    game.handleInput(p1, { action: "fm_pick_item", itemIndex: 3 });
    expect(broadcastsOf(room, "fm_pick_update")).toEqual([{ picksIn: 1, totalPickers: 3 }]);
    expect(broadcastsOf(room, "fm_player_status")).toHaveLength(1);

    for (let i = 0; i < 20; i++) game.handleInput(p1, { action: "fm_pick_item", itemIndex: 4 + (i % 3) });
    expect(game.fmRoundData.picks.get("p1")).toBe(4 + (19 % 3));
    expect(sentPayload(p1, "fm_pick_confirmed")).toEqual({ itemIndex: 3 });
    expect(sentTypes(p1).filter((t) => t === "fm_pick_confirmed")).toHaveLength(21);
    expect(broadcastsOf(room, "fm_pick_update")).toHaveLength(1);
    expect(broadcastsOf(room, "fm_player_status")).toHaveLength(1);

    // Another player's first pick changes the count → broadcast as before.
    game.handleInput(client(room, "p2"), { action: "fm_pick_item", itemIndex: 1 });
    expect(broadcastsOf(room, "fm_pick_update")).toEqual([
      { picksIn: 1, totalPickers: 3 },
      { picksIn: 2, totalPickers: 3 },
    ]);
    expect(broadcastsOf(room, "fm_player_status")).toHaveLength(2);
  });

  it("an early-finishing wait clears its fallback timeout", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new LowballGame(room) as any;
    let ready = false;
    const wait = game._waitForConditionOrTimeout(() => ready, 182_000);
    expect(vi.getTimerCount()).toBe(2);
    ready = true;
    await vi.advanceTimersByTimeAsync(300);
    await wait;
    expect(vi.getTimerCount()).toBe(0);
    expect(game._extraIntervals).toHaveLength(0);
    expect(game._extraTimeouts).toHaveLength(0);
  });
});
