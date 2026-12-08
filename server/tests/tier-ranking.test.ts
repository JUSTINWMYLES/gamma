import { describe, it, expect, vi, afterEach } from "vitest";
import TierRankingGame from "../src/games/registry-11-tier-ranking";
import {
  TIERS,
  TIER_POINTS,
  CATEGORY_SUGGESTIONS,
  selectCategoryChooser,
  pickRandomSuggestion,
  normalizeEntry,
  isDuplicateEntry,
  haveAllExpectedPlayersResponded,
  aggregateVotes,
  getResultsDisplayMs,
  orderResultsForReveal,
  RESULT_REVEAL_STEP_MS,
  scoreRound,
  othersConsensusTiers,
  CATEGORY_PICK_DURATION_SECS,
  ENTRY_SUBMIT_DURATION_SECS,
  TIER_RANK_DURATION_SECS,
  RESULTS_DISPLAY_MS,
  MIN_PLAYERS,
  MAX_PLAYERS,
  type Tier,
  type ItemResult,
} from "../src/games/registry-11-tier-ranking/tierRankingLogic";

// ── TIERS & TIER_POINTS ─────────────────────────────────────────────────────

describe("TIERS", () => {
  it("has exactly 5 tiers: S, A, B, C, D", () => {
    expect(TIERS).toEqual(["S", "A", "B", "C", "D"]);
  });

  it("TIER_POINTS assigns descending values S=5 down to D=1", () => {
    expect(TIER_POINTS.S).toBe(5);
    expect(TIER_POINTS.A).toBe(4);
    expect(TIER_POINTS.B).toBe(3);
    expect(TIER_POINTS.C).toBe(2);
    expect(TIER_POINTS.D).toBe(1);
  });
});

// ── selectCategoryChooser ───────────────────────────────────────────────────

describe("selectCategoryChooser", () => {
  it("returns one of the provided player IDs", () => {
    const playerIds = ["p1", "p2", "p3", "p4"];
    const chooser = selectCategoryChooser(playerIds);
    expect(playerIds).toContain(chooser);
  });

  it("returns the only player when there is one player", () => {
    expect(selectCategoryChooser(["solo"])).toBe("solo");
  });

  it("is deterministic with a fixed rng", () => {
    const rng = () => 0;
    const playerIds = ["p1", "p2", "p3"];
    expect(selectCategoryChooser(playerIds, rng)).toBe("p1");
  });

  it("selects different players with different rng values", () => {
    const playerIds = ["p1", "p2", "p3"];
    const c1 = selectCategoryChooser(playerIds, () => 0);
    const c2 = selectCategoryChooser(playerIds, () => 0.99);
    expect(c1).toBe("p1");
    expect(c2).toBe("p3");
  });
});

// ── pickRandomSuggestion ────────────────────────────────────────────────────

describe("pickRandomSuggestion", () => {
  it("returns a string from CATEGORY_SUGGESTIONS", () => {
    const suggestion = pickRandomSuggestion();
    expect(CATEGORY_SUGGESTIONS).toContain(suggestion);
  });

  it("is deterministic with a fixed rng", () => {
    const rng = () => 0;
    const s1 = pickRandomSuggestion(rng);
    const s2 = pickRandomSuggestion(rng);
    expect(s1).toBe(s2);
  });
});

// ── normalizeEntry ──────────────────────────────────────────────────────────

describe("normalizeEntry", () => {
  it("trims leading and trailing whitespace", () => {
    expect(normalizeEntry("  hello  ")).toBe("hello");
  });

  it("lowercases the entry", () => {
    expect(normalizeEntry("Lucky Charms")).toBe("lucky charms");
  });

  it("collapses multiple spaces into one", () => {
    expect(normalizeEntry("cocoa  puffs")).toBe("cocoa puffs");
  });

  it("returns null for an empty string", () => {
    expect(normalizeEntry("")).toBeNull();
  });

  it("returns null for whitespace-only input", () => {
    expect(normalizeEntry("   ")).toBeNull();
  });
});

// ── isDuplicateEntry ────────────────────────────────────────────────────────

describe("isDuplicateEntry", () => {
  it("returns false when the list is empty", () => {
    expect(isDuplicateEntry("Frosted Flakes", [])).toBe(false);
  });

  it("detects an exact duplicate", () => {
    expect(isDuplicateEntry("Frosted Flakes", ["Frosted Flakes"])).toBe(true);
  });

  it("detects a duplicate regardless of case", () => {
    expect(isDuplicateEntry("frosted flakes", ["Frosted Flakes"])).toBe(true);
    expect(isDuplicateEntry("FROSTED FLAKES", ["frosted flakes"])).toBe(true);
  });

  it("detects a duplicate regardless of surrounding whitespace", () => {
    expect(isDuplicateEntry("  Frosted Flakes  ", ["Frosted Flakes"])).toBe(true);
  });

  it("returns false when the entry is distinct", () => {
    expect(isDuplicateEntry("Lucky Charms", ["Frosted Flakes", "Cheerios"])).toBe(false);
  });

  it("returns false for an empty entry string", () => {
    expect(isDuplicateEntry("", ["Frosted Flakes"])).toBe(false);
  });
});

describe("haveAllExpectedPlayersResponded", () => {
  it("returns true when every expected player responded", () => {
    expect(haveAllExpectedPlayersResponded(["p1", "p2"], ["p2", "p1"])).toBe(true);
  });

  it("returns false when an expected player is still missing", () => {
    expect(haveAllExpectedPlayersResponded(["p1", "p2", "p3"], ["p1", "p2"])).toBe(false);
  });

  it("ignores duplicate and unexpected responders", () => {
    expect(
      haveAllExpectedPlayersResponded(["p1", "p2"], ["p1", "p1", "spectator", "p2"]),
    ).toBe(true);
  });
});

// ── aggregateVotes ──────────────────────────────────────────────────────────

describe("aggregateVotes", () => {
  it("returns the majority-voted tier for each item", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["Frosted Flakes", "B"], ["Lucky Charms", "S"]])],
      ["p2", new Map([["Frosted Flakes", "B"], ["Lucky Charms", "A"]])],
      ["p3", new Map([["Frosted Flakes", "A"], ["Lucky Charms", "S"]])],
    ]);
    const results = aggregateVotes(votes, ["Frosted Flakes", "Lucky Charms"]);

    expect(results.find((r) => r.item === "Frosted Flakes")?.tier).toBe("B");
    expect(results.find((r) => r.item === "Lucky Charms")?.tier).toBe("S");
  });

  it("breaks ties in favour of the higher tier (S > A > B > C > D)", () => {
    // 1 vote for B, 1 vote for C — B should win (higher tier)
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["item1", "B"]])],
      ["p2", new Map([["item1", "C"]])],
    ]);
    const results = aggregateVotes(votes, ["item1"]);
    expect(results[0].tier).toBe("B");
  });

  it("breaks ties S vs A — S wins", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["x", "S"]])],
      ["p2", new Map([["x", "A"]])],
    ]);
    const results = aggregateVotes(votes, ["x"]);
    expect(results[0].tier).toBe("S");
  });

  it("defaults to C tier when no votes are cast", () => {
    const votes = new Map<string, Map<string, Tier>>();
    const results = aggregateVotes(votes, ["Mystery Item"]);
    expect(results[0].tier).toBe("C");
  });

  it("returns correct vote counts", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["Cereal", "S"]])],
      ["p2", new Map([["Cereal", "S"]])],
      ["p3", new Map([["Cereal", "A"]])],
    ]);
    const results = aggregateVotes(votes, ["Cereal"]);
    const vcs = results[0].voteCounts;
    expect(vcs.S).toBe(2);
    expect(vcs.A).toBe(1);
    expect(vcs.B).toBe(0);
    expect(vcs.C).toBe(0);
    expect(vcs.D).toBe(0);
  });

  it("ignores votes for unknown items", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["unknown", "S"]])],
    ]);
    const results = aggregateVotes(votes, ["knownItem"]);
    // knownItem has no votes, so defaults to C
    expect(results[0].tier).toBe("C");
  });

  it("preserves item order from the items array", () => {
    const items = ["Z Item", "A Item", "M Item"];
    const results = aggregateVotes(new Map(), items);
    expect(results.map((r) => r.item)).toEqual(items);
  });
});

describe("orderResultsForReveal", () => {
  it("orders reveal items from D up to S", () => {
    const ordered = orderResultsForReveal([
      { item: "Top Pick", tier: "S", voteCounts: { S: 3, A: 0, B: 0, C: 0, D: 0 } },
      { item: "Mid Pick", tier: "B", voteCounts: { S: 0, A: 0, B: 3, C: 0, D: 0 } },
      { item: "Low Pick", tier: "D", voteCounts: { S: 0, A: 0, B: 0, C: 0, D: 3 } },
      { item: "Almost Top", tier: "A", voteCounts: { S: 0, A: 3, B: 0, C: 0, D: 0 } },
    ]);

    expect(ordered.map((entry) => `${entry.tier}:${entry.item}`)).toEqual([
      "D:Low Pick",
      "B:Mid Pick",
      "A:Almost Top",
      "S:Top Pick",
    ]);
  });

  it("preserves original order within the same tier", () => {
    const ordered = orderResultsForReveal([
      { item: "First B", tier: "B", voteCounts: { S: 0, A: 0, B: 2, C: 0, D: 0 } },
      { item: "Second B", tier: "B", voteCounts: { S: 0, A: 0, B: 2, C: 0, D: 0 } },
      { item: "Only C", tier: "C", voteCounts: { S: 0, A: 0, B: 0, C: 2, D: 0 } },
    ]);

    expect(ordered.map((entry) => entry.item)).toEqual(["Only C", "First B", "Second B"]);
  });
});

// ── scoreRound ──────────────────────────────────────────────────────────────

describe("scoreRound", () => {
  it("awards TIER_POINTS[tier] for each correctly predicted item", () => {
    const results: ItemResult[] = [
      { item: "Frosted Flakes", tier: "B", voteCounts: { S: 0, A: 0, B: 3, C: 0, D: 0 } },
      { item: "Lucky Charms", tier: "S", voteCounts: { S: 2, A: 1, B: 0, C: 0, D: 0 } },
    ];

    const playerVotes = new Map<string, Map<string, Tier>>([
      [
        "p1",
        new Map([
          ["Frosted Flakes", "B"], // correct → 3 pts
          ["Lucky Charms", "S"],   // correct → 5 pts
        ]),
      ],
    ]);

    const scores = scoreRound(playerVotes, results);
    expect(scores.get("p1")).toBe(8); // 3 + 5
  });

  it("awards 0 for an incorrectly predicted item", () => {
    const results: ItemResult[] = [
      { item: "Cereal", tier: "A", voteCounts: { S: 0, A: 3, B: 0, C: 0, D: 0 } },
    ];
    const playerVotes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["Cereal", "D"]])], // wrong
    ]);
    const scores = scoreRound(playerVotes, results);
    expect(scores.get("p1")).toBe(0);
  });

  it("totals points across multiple items", () => {
    // Counts include p1's own vote plus one other player agreeing on each.
    const results: ItemResult[] = [
      { item: "item1", tier: "S", voteCounts: { S: 2, A: 0, B: 0, C: 0, D: 0 } },
      { item: "item2", tier: "A", voteCounts: { S: 0, A: 2, B: 0, C: 0, D: 0 } },
      { item: "item3", tier: "D", voteCounts: { S: 0, A: 0, B: 0, C: 0, D: 2 } },
    ];
    const playerVotes = new Map<string, Map<string, Tier>>([
      [
        "p1",
        new Map([
          ["item1", "S"], // correct → 5
          ["item2", "A"], // correct → 4
          ["item3", "D"], // correct → 1
        ]),
      ],
    ]);
    const scores = scoreRound(playerVotes, results);
    expect(scores.get("p1")).toBe(10); // 5 + 4 + 1
  });

  it("handles players who did not vote for some items (score 0 for those items)", () => {
    const results: ItemResult[] = [
      { item: "item1", tier: "S", voteCounts: { S: 1, A: 0, B: 0, C: 0, D: 0 } },
    ];
    const playerVotes = new Map<string, Map<string, Tier>>([
      ["p1", new Map()], // no votes
    ]);
    const scores = scoreRound(playerVotes, results);
    expect(scores.get("p1")).toBe(0);
  });

  it("scores multiple players independently", () => {
    const results: ItemResult[] = [
      { item: "item1", tier: "A", voteCounts: { S: 0, A: 2, B: 1, C: 0, D: 0 } },
    ];
    const playerVotes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["item1", "A"]])], // correct → 4
      ["p2", new Map([["item1", "B"]])], // wrong  → 0
      ["p3", new Map([["item1", "A"]])], // correct → 4
    ]);
    const scores = scoreRound(playerVotes, results);
    expect(scores.get("p1")).toBe(4);
    expect(scores.get("p2")).toBe(0);
    expect(scores.get("p3")).toBe(4);
  });
});

// ── Constants ───────────────────────────────────────────────────────────────

describe("constants", () => {
  it("CATEGORY_PICK_DURATION_SECS is 30", () => {
    expect(CATEGORY_PICK_DURATION_SECS).toBe(30);
  });

  it("ENTRY_SUBMIT_DURATION_SECS is 30", () => {
    expect(ENTRY_SUBMIT_DURATION_SECS).toBe(30);
  });

  it("TIER_RANK_DURATION_SECS is 90", () => {
    expect(TIER_RANK_DURATION_SECS).toBe(90);
  });

  it("RESULTS_DISPLAY_MS is 10000", () => {
    expect(RESULTS_DISPLAY_MS).toBe(10_000);
  });

  it("uses a 5 second reveal cadence and extends result time for extra items", () => {
    expect(RESULT_REVEAL_STEP_MS).toBe(5_000);
    expect(getResultsDisplayMs(1)).toBe(10_000);
    expect(getResultsDisplayMs(4)).toBe(25_000);
  });

  it("MIN_PLAYERS is 2", () => {
    expect(MIN_PLAYERS).toBe(2);
  });

  it("MAX_PLAYERS is 16", () => {
    expect(MAX_PLAYERS).toBe(16);
  });

  it("CATEGORY_SUGGESTIONS has at least 10 entries", () => {
    expect(CATEGORY_SUGGESTIONS.length).toBeGreaterThanOrEqual(10);
  });

  it("all CATEGORY_SUGGESTIONS are non-empty strings", () => {
    for (const s of CATEGORY_SUGGESTIONS) {
      expect(typeof s).toBe("string");
      expect(s.trim().length).toBeGreaterThan(0);
    }
  });
});

// ── Integration ─────────────────────────────────────────────────────────────

describe("integration: full round flow", () => {
  it("end-to-end: pick chooser → build votes → aggregate → score", () => {
    const playerIds = ["p1", "p2", "p3", "p4"];

    // 1. Select category chooser
    const chooser = selectCategoryChooser(playerIds, () => 0.25);
    expect(playerIds).toContain(chooser);

    // 2. Simulate entries submitted (all unique)
    const entries = ["Frosted Flakes", "Lucky Charms", "Cheerios", "Cap'n Crunch"];
    for (let i = 1; i < entries.length; i++) {
      expect(isDuplicateEntry(entries[i], entries.slice(0, i))).toBe(false);
    }

    // 3. Simulate player votes
    const votes = new Map<string, Map<string, Tier>>([
      [
        "p1",
        new Map<string, Tier>([
          ["Frosted Flakes", "S"],
          ["Lucky Charms", "A"],
          ["Cheerios", "C"],
          ["Cap'n Crunch", "B"],
        ]),
      ],
      [
        "p2",
        new Map<string, Tier>([
          ["Frosted Flakes", "S"],
          ["Lucky Charms", "B"],
          ["Cheerios", "C"],
          ["Cap'n Crunch", "B"],
        ]),
      ],
      [
        "p3",
        new Map<string, Tier>([
          ["Frosted Flakes", "A"],
          ["Lucky Charms", "A"],
          ["Cheerios", "D"],
          ["Cap'n Crunch", "A"],
        ]),
      ],
      [
        "p4",
        new Map<string, Tier>([
          ["Frosted Flakes", "S"],
          ["Lucky Charms", "A"],
          ["Cheerios", "C"],
          ["Cap'n Crunch", "B"],
        ]),
      ],
    ]);

    // 4. Aggregate
    const results = aggregateVotes(votes, entries);

    // Frosted Flakes: S=3, A=1 → consensus S
    expect(results.find((r) => r.item === "Frosted Flakes")?.tier).toBe("S");
    // Lucky Charms: A=3, B=1 → consensus A
    expect(results.find((r) => r.item === "Lucky Charms")?.tier).toBe("A");
    // Cheerios: C=3, D=1 → consensus C
    expect(results.find((r) => r.item === "Cheerios")?.tier).toBe("C");
    // Cap'n Crunch: B=3, A=1 → consensus B
    expect(results.find((r) => r.item === "Cap'n Crunch")?.tier).toBe("B");

    // 5. Score
    const scores = scoreRound(votes, results);

    // p1: S(5) + A(4) + C(2) + B(3) = 14
    expect(scores.get("p1")).toBe(14);
    // p2: S(5) + 0 + C(2) + B(3) = 10
    expect(scores.get("p2")).toBe(10);
    // p3: 0 + A(4) + 0 + 0 = 4
    expect(scores.get("p3")).toBe(4);
    // p4: S(5) + A(4) + C(2) + B(3) = 14
    expect(scores.get("p4")).toBe(14);
  });
});

// ── G11-3: own vote excluded, no upward tie-break ───────────────────────────

describe("othersConsensusTiers (G11-3)", () => {
  it("excludes the player's own vote from the consensus", () => {
    // 2-player room: me S, other B → the other player's pick is the consensus.
    expect(othersConsensusTiers({ S: 1, A: 0, B: 1, C: 0, D: 0 }, "S")).toEqual(["B"]);
  });

  it("returns every tied top tier instead of breaking ties upward", () => {
    expect(othersConsensusTiers({ S: 1, A: 0, B: 2, C: 0, D: 0 }, "B")).toEqual(["S", "B"]);
  });

  it("returns nothing when no one else voted", () => {
    expect(othersConsensusTiers({ S: 1, A: 0, B: 0, C: 0, D: 0 }, "S")).toEqual([]);
  });
});

describe("scoreRound — S-everything is no longer dominant (G11-3)", () => {
  it("2 players who disagree both score 0 (S no longer wins the 1–1 tie)", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["spammer", new Map<string, Tier>([["x", "S"], ["y", "S"]])],
      ["honest", new Map<string, Tier>([["x", "B"], ["y", "S"]])],
    ]);
    const scores = scoreRound(votes, aggregateVotes(votes, ["x", "y"]));
    // x: S vs B → nobody matches the other; y: both S → both match (5).
    expect(scores.get("spammer")).toBe(5);
    expect(scores.get("honest")).toBe(5);
  });

  it("matching the other players beats voting S on everything", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["spammer", new Map<string, Tier>([["x", "S"]])],
      ["a", new Map<string, Tier>([["x", "C"]])],
      ["b", new Map<string, Tier>([["x", "C"]])],
    ]);
    const scores = scoreRound(votes, aggregateVotes(votes, ["x"]));
    expect(scores.get("spammer")).toBe(0);
    expect(scores.get("a")).toBe(TIER_POINTS.C);
    expect(scores.get("b")).toBe(TIER_POINTS.C);
  });
});

// ── Game-class behaviour ────────────────────────────────────────────────────

function createTrRoom(ids: string[] = ["p1", "p2", "p3"], tvIds: string[] = []) {
  const players = new Map(
    ids.map((id, i) => [
      id,
      { id, name: `P${i + 1}`, score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 },
    ]),
  );
  const tv = new Set(tvIds);
  return {
    state: {
      roomCode: "TRTEST",
      phase: "in_round",
      selectedGame: "registry-11-tier-ranking",
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      phaseStartedAt: 0,
      gameConfig: { roundCount: 3, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: [...ids, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => tv,
  } as any;
}

function clientOf(room: any, id: string) {
  return room.clients.find((c: { sessionId: string }) => c.sessionId === id);
}

function lastBroadcast(room: any, type: string): any {
  const calls = room.broadcast.mock.calls.filter((c: unknown[]) => c[0] === type);
  return calls.length ? calls[calls.length - 1][1] : undefined;
}

function sentTo(room: any, id: string, type: string): any[] {
  return clientOf(room, id)
    .send.mock.calls.filter((c: unknown[]) => c[0] === type)
    .map((c: unknown[]) => c[1]);
}

/** Drive a round to the ranking phase. Returns the round promise + token. */
async function driveToRanking(game: any, room: any, entries: Record<string, string>, roundNum = 1) {
  room.broadcast.mockClear();
  const roundPromise = game.runRound(roundNum);
  await vi.advanceTimersByTimeAsync(0);
  const cat = lastBroadcast(room, "tr_category_phase");
  game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
  await vi.advanceTimersByTimeAsync(0);
  const entryPhase = lastBroadcast(room, "tr_entry_phase");
  for (const [id, entry] of Object.entries(entries)) {
    game.handleInput(clientOf(room, id), { action: "tr_submit_entry", entry, roundToken: entryPhase.roundToken });
  }
  await vi.advanceTimersByTimeAsync(0);
  return { roundPromise, roundToken: entryPhase.roundToken as number, cat };
}

describe("TierRankingGame", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("G11-1: practice round accepts entries (server-issued roundToken, not state.currentRound=0)", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    room.state.isPracticeRound = true;
    room.state.currentRound = 0;
    const game = new TierRankingGame(room) as any;

    const { roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Pretzels" }, 1);
    expect(typeof roundToken).toBe("number");
    // Both entries accepted → the entry phase ended early and ranking began.
    expect(lastBroadcast(room, "tr_ranking_phase")).toMatchObject({ items: ["Chips", "Pretzels"], roundToken });
    // A submission echoing the old client value (state.currentRound = 0) is stale.
    expect(roundToken).not.toBe(0);
    game.teardown();
  });

  it("GX-05: practice-round points are never staged for round 1", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    room.state.isPracticeRound = true;
    const game = new TierRankingGame(room) as any;

    const { roundPromise, roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Pretzels" });
    for (const id of ["p1", "p2"]) {
      game.handleInput(clientOf(room, id), {
        action: "tr_submit_rankings",
        roundToken,
        rankings: [{ item: "Chips", tier: "S" }, { item: "Pretzels", tier: "S" }],
      });
    }
    await vi.advanceTimersByTimeAsync(60_000);
    await roundPromise;
    // Practice results still show the per-round points on screen…
    expect(lastBroadcast(room, "tr_round_result").scores).toEqual({ p1: 10, p2: 10 });
    // …but nothing is staged for scoring.
    room.state.isPracticeRound = false;
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
    expect(room.state.players.get("p2").score).toBe(0);
    game.teardown();
  });

  it("G11-2: every accepted entry broadcasts the progress count", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    room.broadcast.mockClear();
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const entryPhase = lastBroadcast(room, "tr_entry_phase");
    expect(entryPhase).toMatchObject({ currentEntryCount: 0, expectedCount: 3 });

    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_entry", entry: "Chips", roundToken: entryPhase.roundToken });
    expect(lastBroadcast(room, "tr_entry_progress")).toEqual({ currentEntryCount: 1, expectedCount: 3 });
    game.teardown();
  });

  it("a previous round's early-resolved phase timeout does not hijack the next round", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;

    // Round 1 finishes every phase early.
    const r1 = await driveToRanking(game, room, { p1: "Chips", p2: "Pretzels" }, 1);
    for (const id of ["p1", "p2"]) {
      game.handleInput(clientOf(room, id), {
        action: "tr_submit_rankings",
        roundToken: r1.roundToken,
        rankings: [{ item: "Chips", tier: "A" }, { item: "Pretzels", tier: "B" }],
      });
    }
    await vi.advanceTimersByTimeAsync(15_000); // results display (2 items)
    await r1.roundPromise;

    // Round 2 starts immediately; round 1's 30 s entry / 90 s ranking
    // timeouts would previously still fire and null round 2's resolvers.
    room.broadcast.mockClear();
    void game.runRound(2);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Drinks" });
    await vi.advanceTimersByTimeAsync(20_000); // past round 1's entry timeout
    const entryPhase = lastBroadcast(room, "tr_entry_phase");
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_entry", entry: "Tea", roundToken: entryPhase.roundToken });
    expect(sentTo(room, "p1", "tr_entry_ack").pop()).toMatchObject({ accepted: true, entry: "Tea" });
    game.teardown();
  });

  it("G11-4: resync restores the accepted entry and the submitted rankings", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    room.broadcast.mockClear();
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const { roundToken } = lastBroadcast(room, "tr_entry_phase");
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_entry", entry: "Chips", roundToken });

    clientOf(room, "p1").send.mockClear();
    game.sendRoundStateSync(clientOf(room, "p1"));
    expect(sentTo(room, "p1", "tr_entry_ack")).toEqual([{ accepted: true, currentEntryCount: 1, entry: "Chips" }]);
    expect(sentTo(room, "p1", "tr_entry_phase")[0]).toMatchObject({ roundToken, currentEntryCount: 1, expectedCount: 3 });

    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_entry", entry: "Nuts", roundToken });
    game.handleInput(clientOf(room, "p3"), { action: "tr_submit_entry", entry: "Fruit", roundToken });
    await vi.advanceTimersByTimeAsync(0);
    game.handleInput(clientOf(room, "p1"), {
      action: "tr_submit_rankings",
      roundToken,
      rankings: [{ item: "Chips", tier: "S" }, { item: "Nuts", tier: "B" }, { item: "Fruit", tier: "D" }],
    });

    clientOf(room, "p1").send.mockClear();
    game.sendRoundStateSync(clientOf(room, "p1"));
    expect(sentTo(room, "p1", "tr_ranking_phase")).toHaveLength(1);
    expect(sentTo(room, "p1", "tr_rankings_ack")[0].rankings).toEqual([
      { item: "Chips", tier: "S" },
      { item: "Nuts", tier: "B" },
      { item: "Fruit", tier: "D" },
    ]);
    game.teardown();
  });

  it("GX-02: a TV gets the shared entry snapshot (no per-player acks)", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"], ["tv"]);
    const game = new TierRankingGame(room) as any;
    room.broadcast.mockClear();
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const { roundToken } = lastBroadcast(room, "tr_entry_phase");
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_entry", entry: "Chips", roundToken });

    game.sendRoundStateSync(clientOf(room, "tv"));
    expect(sentTo(room, "tv", "tr_entry_phase")[0]).toMatchObject({
      category: "Snacks",
      currentEntryCount: 1,
      expectedCount: 2,
    });
    expect(sentTo(room, "tv", "tr_entry_ack")).toEqual([]);
    game.teardown();
  });

  it("a skipped round is replayed as round_skipped on resync, not the previous round", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1"]);
    const game = new TierRankingGame(room) as any;
    await game.runRound(1);
    game.sendRoundStateSync(clientOf(room, "p1"));
    expect(sentTo(room, "p1", "round_skipped")).toHaveLength(1);
    expect(sentTo(room, "p1", "tr_round_result")).toEqual([]);
  });

  it("GX-01: malformed inputs are ignored without throwing", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    const chooser = clientOf(room, cat.chooserId);
    expect(() => game.handleInput(chooser, { action: "tr_set_category", category: 5 })).not.toThrow();
    expect(() => game.handleInput(chooser, { action: 7 })).not.toThrow();
    game.handleInput(chooser, { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const { roundToken } = lastBroadcast(room, "tr_entry_phase");
    expect(() => game.handleInput(chooser, { action: "tr_submit_entry", entry: { x: 1 }, roundToken })).not.toThrow();
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_entry", entry: "A", roundToken });
    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_entry", entry: "B", roundToken });
    await vi.advanceTimersByTimeAsync(0);
    expect(() =>
      game.handleInput(clientOf(room, "p1"), { action: "tr_submit_rankings", roundToken, rankings: [null, 3, { item: 1, tier: "S" }] }),
    ).not.toThrow();
    game.teardown();
  });

  it("GX-08: reconnect migrates the stored entry and round scores", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const { roundToken } = lastBroadcast(room, "tr_entry_phase");
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_entry", entry: "Chips", roundToken });

    game.onPlayerReconnected("p1", "p1b");
    expect(game.round.entryByPlayer.get("p1b")).toBe("Chips");
    expect(game.round.entryPlayersSubmitted.has("p1b")).toBe(true);
    game.teardown();
  });

  it("a refresh during the category pick doesn't make entry and ranking wait out their timers", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");

    // p3 refreshes while the chooser is still picking.
    const p3 = room.state.players.get("p3");
    room.state.players.delete("p3");
    room.state.players.set("p3b", { ...p3, id: "p3b" });
    room.clients.push({ sessionId: "p3b", send: vi.fn() });
    game.onPlayerReconnected("p3", "p3b");
    const chooserId = cat.chooserId === "p3" ? "p3b" : cat.chooserId;

    game.handleInput(clientOf(room, chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const { roundToken } = lastBroadcast(room, "tr_entry_phase");
    for (const [id, entry] of [["p1", "Chips"], ["p2", "Nuts"], ["p3b", "Fruit"]]) {
      game.handleInput(clientOf(room, id), { action: "tr_submit_entry", entry, roundToken });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(game.phase).toBe("ranking"); // not still waiting on the old "p3"

    for (const id of ["p1", "p2", "p3b"]) {
      game.handleInput(clientOf(room, id), {
        action: "tr_submit_rankings",
        roundToken,
        rankings: [{ item: "Chips", tier: "S" }, { item: "Nuts", tier: "A" }, { item: "Fruit", tier: "B" }],
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.results).not.toBeNull(); // ranking ended without the 90 s timeout
    game.teardown();
  });

  it("the practice round and round 1 draw the category chooser from different seeds", async () => {
    vi.useFakeTimers();
    let differing = 0;
    for (const code of ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE", "FFFF", "GGGG", "HHHH"]) {
      const choosers: string[] = [];
      for (const practice of [true, false]) {
        const room = createTrRoom(["p1", "p2", "p3", "p4"]);
        room.state.roomCode = code;
        room.state.isPracticeRound = practice;
        const game = new TierRankingGame(room) as any;
        void game.runRound(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(game.round.seedKey).toBe(practice ? "practice" : "1");
        choosers.push(lastBroadcast(room, "tr_category_phase").chooserId);
        game.teardown();
      }
      if (choosers[0] !== choosers[1]) differing++;
    }
    // With one shared seed they were identical for every room.
    expect(differing).toBeGreaterThan(0);
  });

  it("entry progress counts submitters, so a drop can't show more entries than expected", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const { roundToken } = lastBroadcast(room, "tr_entry_phase");
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_entry", entry: "Chips", roundToken });
    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_entry", entry: "Nuts", roundToken });
    room.state.players.get("p2").isConnected = false;
    game.onPlayerDropped("p2");
    const progress = lastBroadcast(room, "tr_entry_progress");
    expect(progress).toEqual({ currentEntryCount: 1, expectedCount: 2 });
    expect(game.round.entries).toContain("Nuts"); // still in the pool to rank
    game.teardown();
  });
});
