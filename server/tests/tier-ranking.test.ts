import { describe, it, expect, vi, afterEach } from "vitest";
import TierRankingGame from "../src/games/registry-11-tier-ranking";
import { ACTIVE_WAIT_TOLERANCE_MS } from "../src/config";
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
  buildRevealSchedule,
  orderResultsForReveal,
  scoreRound,
  consensusTiers,
  pointsForPick,
  nextCategoryChooser,
  roundSuggestions,
  normalizeCategory,
  rankingDurationSecs,
  CATEGORY_PICK_DURATION_SECS,
  ENTRY_SUBMIT_DURATION_SECS,
  TIER_RANK_DURATION_SECS,
  REVEAL_INTRO_MS,
  REVEAL_STEP_MS,
  REVEAL_BUDGET_MS,
  RESULTS_SUMMARY_MS,
  SUGGESTIONS_SHOWN,
  MIN_CONSENSUS_VOTES,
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
    for (const r of [0, 0.3, 0.6, 0.999]) {
      expect(playerIds).toContain(selectCategoryChooser(playerIds, () => r));
    }
  });

  it("returns the only player when there is one player", () => {
    expect(selectCategoryChooser(["solo"], () => 0.7)).toBe("solo");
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
    for (const r of [0, 0.5, 0.999]) {
      expect(CATEGORY_SUGGESTIONS).toContain(pickRandomSuggestion(() => r));
    }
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

// ── consensusTiers (P4: one function for display and scoring) ────────────────

const counts = (c: Partial<Record<Tier, number>>) => ({ S: 0, A: 0, B: 0, C: 0, D: 0, ...c });

describe("consensusTiers", () => {
  it("is the single most-voted tier", () => {
    expect(consensusTiers(counts({ S: 3, A: 1 }))).toEqual(["S"]);
  });

  it("lists every tied top tier, highest first (an honest 'S/A tie')", () => {
    expect(consensusTiers(counts({ A: 2, S: 2, D: 1 }))).toEqual(["S", "A"]);
  });

  it(`needs at least ${MIN_CONSENSUS_VOTES} votes: a 1–1 split is no agreement`, () => {
    expect(MIN_CONSENSUS_VOTES).toBe(2);
    expect(consensusTiers(counts({ S: 1, D: 1 }))).toEqual([]);
    expect(consensusTiers(counts({ S: 1 }))).toEqual([]);
    expect(consensusTiers(counts({}))).toEqual([]);
  });

  it("pointsForPick pays the pick's tier only when it is in the consensus", () => {
    expect(pointsForPick(["S", "A"], "A")).toBe(TIER_POINTS.A);
    expect(pointsForPick(["S", "A"], "B")).toBe(0);
    expect(pointsForPick([], "S")).toBe(0);
    expect(pointsForPick(["C"], undefined)).toBe(0);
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

  it("a tie keeps every tied tier; the board row is the higher one", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["x", "S"]])],
      ["p2", new Map([["x", "S"]])],
      ["p3", new Map([["x", "A"]])],
      ["p4", new Map([["x", "A"]])],
    ]);
    const [r] = aggregateVotes(votes, ["x"]);
    expect(r.tiers).toEqual(["S", "A"]);
    expect(r.tier).toBe("S");
  });

  it("a 1–1 split is no agreement (no tier, no row)", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["item1", "B"]])],
      ["p2", new Map([["item1", "C"]])],
    ]);
    const [r] = aggregateVotes(votes, ["item1"]);
    expect(r.tiers).toEqual([]);
    expect(r.tier).toBeNull();
  });

  it("an item nobody ranked has no consensus", () => {
    const [r] = aggregateVotes(new Map(), ["Mystery Item"]);
    expect(r.tier).toBeNull();
    expect(r.picks).toEqual({});
  });

  it("returns vote counts and each player's pick", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["Cereal", "S"]])],
      ["p2", new Map([["Cereal", "S"]])],
      ["p3", new Map([["Cereal", "A"]])],
      ["p4", new Map()],
    ]);
    const [r] = aggregateVotes(votes, ["Cereal"]);
    expect(r.voteCounts).toEqual({ S: 2, A: 1, B: 0, C: 0, D: 0 });
    expect(r.picks).toEqual({ p1: "S", p2: "S", p3: "A" });
  });

  it("ignores votes for unknown items", () => {
    const votes = new Map<string, Map<string, Tier>>([
      ["p1", new Map([["unknown", "S"]])],
    ]);
    const results = aggregateVotes(votes, ["knownItem"]);
    expect(results[0].voteCounts.S).toBe(0);
    expect(results[0].tier).toBeNull();
  });

  it("preserves item order from the items array", () => {
    const items = ["Z Item", "A Item", "M Item"];
    const results = aggregateVotes(new Map(), items);
    expect(results.map((r) => r.item)).toEqual(items);
  });
});

describe("orderResultsForReveal", () => {
  it("orders reveal items: no agreement first, then D up to S", () => {
    const ordered = orderResultsForReveal([
      { item: "Top Pick", tier: "S" as Tier | null },
      { item: "Mid Pick", tier: "B" as Tier | null },
      { item: "Split", tier: null },
      { item: "Low Pick", tier: "D" as Tier | null },
      { item: "Almost Top", tier: "A" as Tier | null },
    ]);

    expect(ordered.map((entry) => `${entry.tier ?? "-"}:${entry.item}`)).toEqual([
      "-:Split",
      "D:Low Pick",
      "B:Mid Pick",
      "A:Almost Top",
      "S:Top Pick",
    ]);
  });

  it("preserves original order within the same tier", () => {
    const ordered = orderResultsForReveal([
      { item: "First B", tier: "B" as Tier | null },
      { item: "Second B", tier: "B" as Tier | null },
      { item: "Only C", tier: "C" as Tier | null },
    ]);

    expect(ordered.map((entry) => entry.item)).toEqual(["Only C", "First B", "Second B"]);
  });
});

// ── scoreRound ──────────────────────────────────────────────────────────────

function score(votes: Record<string, Record<string, Tier>>, items: string[]) {
  const map = new Map(Object.entries(votes).map(([id, v]) => [id, new Map(Object.entries(v))] as [string, Map<string, Tier>]));
  return scoreRound(map, aggregateVotes(map, items));
}

describe("scoreRound", () => {
  it("awards TIER_POINTS[tier] for each item where you picked the consensus", () => {
    const s = score(
      {
        p1: { "Frosted Flakes": "B", "Lucky Charms": "S" },
        p2: { "Frosted Flakes": "B", "Lucky Charms": "S" },
        p3: { "Frosted Flakes": "B", "Lucky Charms": "A" },
      },
      ["Frosted Flakes", "Lucky Charms"],
    );
    expect(s.get("p1")).toBe(8); // 3 + 5
    expect(s.get("p3")).toBe(3); // B only
  });

  it("awards 0 for a pick outside the consensus", () => {
    const s = score({ p1: { Cereal: "D" }, p2: { Cereal: "A" }, p3: { Cereal: "A" } }, ["Cereal"]);
    expect(s.get("p1")).toBe(0);
    expect(s.get("p2")).toBe(TIER_POINTS.A);
  });

  it("items a player left unranked score 0", () => {
    const s = score({ p1: {}, p2: { x: "S" }, p3: { x: "S" } }, ["x"]);
    expect(s.get("p1")).toBe(0);
    expect(s.get("p2")).toBe(5);
  });

  it("a tie pays both sides of the split (what the board shows is what scored)", () => {
    const s = score({ a: { x: "S" }, b: { x: "S" }, c: { x: "A" }, d: { x: "A" }, e: { x: "D" } }, ["x"]);
    expect(s.get("a")).toBe(5);
    expect(s.get("c")).toBe(4);
    expect(s.get("e")).toBe(0);
  });
});

describe("scoreRound — voting S on everything is not dominant (G11-3 kept by the 2-vote rule)", () => {
  it("2 players who disagree both score 0 (no agreement), agreeing both score", () => {
    const s = score({ spammer: { x: "S", y: "S" }, honest: { x: "B", y: "S" } }, ["x", "y"]);
    // x: S vs B → no agreement; y: both S → both match (5).
    expect(s.get("spammer")).toBe(5);
    expect(s.get("honest")).toBe(5);
  });

  it("matching the other players beats voting S on everything", () => {
    const s = score({ spammer: { x: "S" }, a: { x: "C" }, b: { x: "C" } }, ["x"]);
    expect(s.get("spammer")).toBe(0);
    expect(s.get("a")).toBe(TIER_POINTS.C);
    expect(s.get("b")).toBe(TIER_POINTS.C);
  });

  it("a lone vote never counts as agreeing with yourself", () => {
    const s = score({ solo: { x: "S" }, idle: {} }, ["x"]);
    expect(s.get("solo")).toBe(0);
  });
});

// ── Reveal timeline (P9) ────────────────────────────────────────────────────

describe("buildRevealSchedule", () => {
  it("paces low tiers fast and gives S a longer hold", () => {
    const tiers: (Tier | null)[] = ["D", "B", "S"];
    const s = buildRevealSchedule(tiers.map((tier) => ({ tier })));
    expect(s.revealAtMs).toEqual([
      REVEAL_INTRO_MS,
      REVEAL_INTRO_MS + REVEAL_STEP_MS.D,
      REVEAL_INTRO_MS + REVEAL_STEP_MS.D + REVEAL_STEP_MS.B,
    ]);
    expect(s.revealEndMs).toBe(REVEAL_INTRO_MS + REVEAL_STEP_MS.D + REVEAL_STEP_MS.B + REVEAL_STEP_MS.S);
    expect(s.displayMs).toBe(s.revealEndMs + RESULTS_SUMMARY_MS);
    expect(getResultsDisplayMs(tiers.map((tier) => ({ tier })))).toBe(s.displayMs);
  });

  it("caps a 16-item reveal to the budget (it used to take 85 s)", () => {
    const s = buildRevealSchedule(Array.from({ length: 16 }, () => ({ tier: "S" as Tier })));
    expect(s.revealEndMs - REVEAL_INTRO_MS).toBeLessThanOrEqual(REVEAL_BUDGET_MS + 16);
    expect(s.revealAtMs).toHaveLength(16);
    for (let i = 1; i < 16; i++) expect(s.revealAtMs[i]).toBeGreaterThan(s.revealAtMs[i - 1]);
  });
});

// ── Chooser + suggestions (P7) ──────────────────────────────────────────────

describe("nextCategoryChooser", () => {
  it("deals every player once before anyone repeats", () => {
    const ids = ["p1", "p2", "p3", "p4"];
    const chose = new Set<string>();
    const picked: string[] = [];
    for (let round = 0; round < 4; round++) {
      const { chooserId, newCycle } = nextCategoryChooser(ids, chose, () => 0.99);
      expect(newCycle).toBe(false);
      chose.add(chooserId);
      picked.push(chooserId);
    }
    expect(new Set(picked).size).toBe(4);
    const fifth = nextCategoryChooser(ids, chose, () => 0);
    expect(fifth.newCycle).toBe(true);
    expect(ids).toContain(fifth.chooserId);
  });
});

describe("roundSuggestions", () => {
  it(`offers ${SUGGESTIONS_SHOWN} shuffled suggestions and leaves out used categories`, () => {
    const used = ["Pizza toppings", " best   CEREALS "];
    const s = roundSuggestions(used, () => 0.42);
    expect(s).toHaveLength(SUGGESTIONS_SHOWN);
    expect(new Set(s).size).toBe(SUGGESTIONS_SHOWN);
    const norm = s.map(normalizeCategory);
    expect(norm).not.toContain("pizza toppings");
    expect(norm).not.toContain("best cereals");
  });

  it("is a different order with a different seed", () => {
    expect(roundSuggestions([], () => 0.1)).not.toEqual(roundSuggestions([], () => 0.9));
  });

  it("pickRandomSuggestion draws from the shown pool", () => {
    const pool = ["One", "Two"];
    expect(pool).toContain(pickRandomSuggestion(() => 0.7, pool));
  });
});

// ── Constants ───────────────────────────────────────────────────────────────

describe("constants", () => {
  it("CATEGORY_PICK_DURATION_SECS is 45", () => {
    expect(CATEGORY_PICK_DURATION_SECS).toBe(45);
  });

  it("ENTRY_SUBMIT_DURATION_SECS is 50", () => {
    expect(ENTRY_SUBMIT_DURATION_SECS).toBe(50);
  });

  it("TIER_RANK_DURATION_SECS is 90, scales with item count at default, and respects overrides (10–300 s)", () => {
    expect(TIER_RANK_DURATION_SECS).toBe(90);
    expect(rankingDurationSecs(undefined)).toBe(90);
    expect(rankingDurationSecs(undefined, 4)).toBe(90);
    expect(rankingDurationSecs(90, 10)).toBe(110);
    expect(rankingDurationSecs(90, 30)).toBe(180);
    expect(rankingDurationSecs(120)).toBe(120);
    expect(rankingDurationSecs(120, 10)).toBe(120);
    expect(rankingDurationSecs(2)).toBe(10);
    expect(rankingDurationSecs(1e6)).toBe(300);
    expect(TierRankingGame.defaultTimeLimitSecs).toBe(90);
  });

  it("MIN_PLAYERS is 2", () => {
    expect(MIN_PLAYERS).toBe(2);
  });

  it("MAX_PLAYERS is 16", () => {
    expect(MAX_PLAYERS).toBe(16);
  });

  it("CATEGORY_SUGGESTIONS has enough entries for 10 rounds of 8 fresh suggestions", () => {
    expect(CATEGORY_SUGGESTIONS.length).toBeGreaterThanOrEqual(10 + SUGGESTIONS_SHOWN);
    expect(new Set(CATEGORY_SUGGESTIONS.map(normalizeCategory)).size).toBe(CATEGORY_SUGGESTIONS.length);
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
      ["p1", new Map<string, Tier>([["Frosted Flakes", "S"], ["Lucky Charms", "A"], ["Cheerios", "C"], ["Cap'n Crunch", "B"]])],
      ["p2", new Map<string, Tier>([["Frosted Flakes", "S"], ["Lucky Charms", "B"], ["Cheerios", "C"], ["Cap'n Crunch", "B"]])],
      ["p3", new Map<string, Tier>([["Frosted Flakes", "A"], ["Lucky Charms", "A"], ["Cheerios", "D"], ["Cap'n Crunch", "A"]])],
      ["p4", new Map<string, Tier>([["Frosted Flakes", "S"], ["Lucky Charms", "A"], ["Cheerios", "C"], ["Cap'n Crunch", "B"]])],
    ]);

    // 4. Aggregate
    const results = aggregateVotes(votes, entries);
    expect(results.find((r) => r.item === "Frosted Flakes")?.tier).toBe("S");
    expect(results.find((r) => r.item === "Lucky Charms")?.tier).toBe("A");
    expect(results.find((r) => r.item === "Cheerios")?.tier).toBe("C");
    expect(results.find((r) => r.item === "Cap'n Crunch")?.tier).toBe("B");

    // 5. Score
    const scores = scoreRound(votes, results);
    expect(scores.get("p1")).toBe(14); // S5 + A4 + C2 + B3
    expect(scores.get("p2")).toBe(10); // S5 + 0 + C2 + B3
    expect(scores.get("p3")).toBe(4); //  0 + A4 + 0 + 0
    expect(scores.get("p4")).toBe(14);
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
    expect(lastBroadcast(room, "tr_entry_progress")).toEqual({
      currentEntryCount: 1,
      expectedCount: 3,
      submittedIds: ["p2"],
      expectedIds: ["p1", "p2", "p3"],
    });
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
    await vi.advanceTimersByTimeAsync(30_000); // results display (2 items + summary)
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
    expect(progress).toMatchObject({ currentEntryCount: 1, expectedCount: 2, submittedIds: ["p1"] });
    expect(game.round.entries).toContain("Nuts"); // still in the pool to rank
    game.teardown();
  });
  // ── P2: drafts count when the clock runs out ─────────────────────────────

  it("P2: a player who runs out of time keeps every item they placed (latest draft)", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    const { roundPromise, roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Nuts", p3: "Fruit" });

    // p1 and p2 submit; p3 places two of three items and never presses Submit.
    const full = [{ item: "Chips", tier: "S" }, { item: "Nuts", tier: "B" }, { item: "Fruit", tier: "D" }];
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_rankings", roundToken, rankings: full });
    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_rankings", roundToken, rankings: full });
    game.handleInput(clientOf(room, "p3"), { action: "tr_ranking_draft", roundToken, rankings: [{ item: "Chips", tier: "A" }] });
    game.handleInput(clientOf(room, "p3"), {
      action: "tr_ranking_draft",
      roundToken,
      rankings: [{ item: "Chips", tier: "S" }, { item: "Nuts", tier: "B" }],
    });
    expect(game.phase).toBe("ranking"); // a draft is not a submission

    await vi.advanceTimersByTimeAsync(60_000); // the ranking clock (lobby time limit 60 s)
    const result = lastBroadcast(room, "tr_round_result");
    expect(result.endedEarly).toBe(false);
    expect(result.ranked).toEqual({ p1: 3, p2: 3, p3: 2 });
    expect(result.finishedIds.sort()).toEqual(["p1", "p2"]);
    const chips = result.finalTiers.find((r: any) => r.item === "Chips");
    expect(chips.voteCounts.S).toBe(3);
    expect(chips.picks).toEqual({ p1: "S", p2: "S", p3: "S" });
    const fruit = result.finalTiers.find((r: any) => r.item === "Fruit");
    expect(fruit.picks.p3).toBeUndefined(); // unplaced → not counted
    expect(result.scores).toEqual({ p1: 5 + 3 + 1, p2: 5 + 3 + 1, p3: 5 + 3 });

    await vi.advanceTimersByTimeAsync(result.displayMs);
    await roundPromise;
    game.teardown();
  });

  it("P2: a draft after Submit is ignored, and drafts restore on a resync", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    const { roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Nuts" });

    game.handleInput(clientOf(room, "p2"), { action: "tr_ranking_draft", roundToken, rankings: [{ item: "Nuts", tier: "C" }] });
    clientOf(room, "p2").send.mockClear();
    game.sendRoundStateSync(clientOf(room, "p2"));
    expect(sentTo(room, "p2", "tr_ranking_phase")[0].draft).toEqual([{ item: "Nuts", tier: "C" }]);

    game.handleInput(clientOf(room, "p1"), {
      action: "tr_submit_rankings",
      roundToken,
      rankings: [{ item: "Chips", tier: "A" }, { item: "Nuts", tier: "A" }],
    });
    game.handleInput(clientOf(room, "p1"), { action: "tr_ranking_draft", roundToken, rankings: [{ item: "Chips", tier: "D" }] });
    expect(game.round.playerVotes.get("p1").get("Chips")).toBe("A");
    expect(game.round.drafts.has("p1")).toBe(false);
    game.teardown();
  });

  // ── P5: ranking progress + early end ─────────────────────────────────────

  it("P5: every submission broadcasts ranking progress, and an all-in round ends early", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    const { roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Nuts" });
    expect(lastBroadcast(room, "tr_ranking_progress")).toEqual({ submittedIds: [], expectedIds: ["p1", "p2"] });

    const rankings = [{ item: "Chips", tier: "A" }, { item: "Nuts", tier: "A" }];
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_rankings", roundToken, rankings });
    expect(lastBroadcast(room, "tr_ranking_progress")).toEqual({ submittedIds: ["p1"], expectedIds: ["p1", "p2"] });
    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_rankings", roundToken, rankings });
    await vi.advanceTimersByTimeAsync(0);
    const result = lastBroadcast(room, "tr_round_result");
    expect(result.endedEarly).toBe(true);
    expect(result.missingCount).toBe(0);
    expect(result.revealAtMs).toHaveLength(2);
    expect(result.displayMs).toBe(result.revealEndMs + RESULTS_SUMMARY_MS);
    game.teardown();
  });

  // ── P6: fewer than 2 entries skips ───────────────────────────────────────

  it("P6: a round with one entry is skipped instead of ranking a single item", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    room.broadcast.mockClear();
    const roundPromise = game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    const { roundToken } = lastBroadcast(room, "tr_entry_phase");
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_entry", entry: "Chips", roundToken });
    await vi.advanceTimersByTimeAsync(ENTRY_SUBMIT_DURATION_SECS * 1000);
    await roundPromise;
    expect(lastBroadcast(room, "round_skipped").reason).toMatch(/at least 2/);
    expect(lastBroadcast(room, "tr_ranking_phase")).toBeUndefined();
    game.teardown();
  });

  // ── P7: choosers dealt without repeats, categories never replayed ───────

  async function playQuickRound(game: any, room: any, roundNum: number, category?: string) {
    room.broadcast.mockClear();
    const roundPromise = game.runRound(roundNum);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    if (category) game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category });
    await vi.advanceTimersByTimeAsync(category ? 0 : CATEGORY_PICK_DURATION_SECS * 1000);
    const chosen = lastBroadcast(room, "tr_category_chosen");
    // Nobody enters → the round skips right after the entry window.
    await vi.advanceTimersByTimeAsync(ENTRY_SUBMIT_DURATION_SECS * 1000);
    await roundPromise;
    return { cat, chosen };
  }

  it("P7: every player chooses once before anyone chooses twice", async () => {
    vi.useFakeTimers();
    for (const code of ["AAAA", "BBBB", "CCCC"]) {
      const room = createTrRoom(["p1", "p2", "p3", "p4"]);
      room.state.roomCode = code;
      const game = new TierRankingGame(room) as any;
      const choosers: string[] = [];
      for (let r = 1; r <= 4; r++) choosers.push((await playQuickRound(game, room, r, `Cat ${r}`)).cat.chooserId);
      expect(new Set(choosers).size).toBe(4);
      game.teardown();
    }
  });

  it("P7: 8 shuffled suggestions, used categories excluded, auto-pick from the shown ones", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    const r1 = await playQuickRound(game, room, 1); // auto-pick
    expect(r1.cat.suggestions).toHaveLength(SUGGESTIONS_SHOWN);
    expect(r1.cat.suggestions).toContain(r1.chosen.category);
    expect(r1.chosen.auto).toBe(true);

    const r2 = await playQuickRound(game, room, 2, "Pizza Toppings");
    expect(r2.cat.suggestions.map(normalizeCategory)).not.toContain(normalizeCategory(r1.chosen.category));
    expect(r2.chosen.auto).toBe(false);

    // Round 3: suggesting or typing an already-played category is refused.
    room.broadcast.mockClear();
    void game.runRound(3);
    await vi.advanceTimersByTimeAsync(0);
    const cat3 = lastBroadcast(room, "tr_category_phase");
    const norm3 = cat3.suggestions.map(normalizeCategory);
    expect(norm3).not.toContain("pizza toppings");
    expect(norm3).not.toContain(normalizeCategory(r1.chosen.category));
    game.handleInput(clientOf(room, cat3.chooserId), { action: "tr_set_category", category: "  pizza   TOPPINGS " });
    expect(sentTo(room, cat3.chooserId, "tr_category_rejected").pop().reason).toMatch(/already ranked/);
    expect(game.phase).toBe("category");
    game.handleInput(clientOf(room, cat3.chooserId), { action: "tr_set_category", category: "x".repeat(61) });
    expect(sentTo(room, cat3.chooserId, "tr_category_rejected").pop().reason).toMatch(/too long/);
    game.teardown();
  });

  // ── P10 + payload ────────────────────────────────────────────────────────

  it("P10: the lobby time limit sets the ranking window", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 120;
    const game = new TierRankingGame(room) as any;
    await driveToRanking(game, room, { p1: "Chips", p2: "Nuts" });
    expect(lastBroadcast(room, "tr_ranking_phase").durationMs).toBe(120_000);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(game.phase).toBe("ranking");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(game.phase).toBe("results");
    game.teardown();
  });

  it("results mark the practice round and replay the reveal clock on resync", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"], ["tv"]);
    room.state.isPracticeRound = true;
    const game = new TierRankingGame(room) as any;
    const { roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Nuts" });
    const rankings = [{ item: "Chips", tier: "D" }, { item: "Nuts", tier: "S" }];
    for (const id of ["p1", "p2"]) game.handleInput(clientOf(room, id), { action: "tr_submit_rankings", roundToken, rankings });
    await vi.advanceTimersByTimeAsync(3_000);
    const result = lastBroadcast(room, "tr_round_result");
    expect(result.practice).toBe(true);
    expect(result.finalTiers.map((r: any) => r.item)).toEqual(["Chips", "Nuts"]); // D before S
    expect(result.finalTiers[1]).toMatchObject({ tier: "S", tiers: ["S"] });

    game.sendRoundStateSync(clientOf(room, "tv"));
    const synced = sentTo(room, "tv", "tr_round_result")[0];
    expect(synced.elapsedMs).toBeGreaterThanOrEqual(3_000);
    expect(synced.revealAtMs).toEqual(result.revealAtMs);
    game.teardown();
  });

  it("reconnect during results remaps the player's picks for a resync", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    const { roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Nuts" });
    const rankings = [{ item: "Chips", tier: "B" }, { item: "Nuts", tier: "B" }];
    for (const id of ["p1", "p2"]) game.handleInput(clientOf(room, id), { action: "tr_submit_rankings", roundToken, rankings });
    await vi.advanceTimersByTimeAsync(0);
    game.onPlayerReconnected("p1", "p1b");
    room.clients.push({ sessionId: "p1b", send: vi.fn() });
    game.sendRoundStateSync(clientOf(room, "p1b"));
    const synced = sentTo(room, "p1b", "tr_round_result")[0];
    expect(synced.finalTiers[0].picks).toEqual({ p1b: "B", p2: "B" });
    expect(synced.scores.p1b).toBe(6);
    game.teardown();
  });
});

// ── Rainy day: quiet players, drops and returns ─────────────────────────────

describe("TierRankingGame — players who go quiet or drop", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The phone's socket closed `agoMs` ago (still inside the reconnect grace). */
  function goQuiet(room: any, id: string, agoMs = 0) {
    const p = room.state.players.get(id);
    p.isConnected = false;
    p.disconnectedAt = Date.now() - agoMs;
  }

  it("the entry phase stops waiting for a player gone quiet past the 15 s tolerance", async () => {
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
    goQuiet(room, "p3");

    await vi.advanceTimersByTimeAsync(ACTIVE_WAIT_TOLERANCE_MS - 1_000);
    expect(game.phase).toBe("entry"); // p3 may just be switching apps
    await vi.advanceTimersByTimeAsync(2_000);
    expect(game.phase).toBe("ranking"); // well before the 30 s entry clock
    expect(lastBroadcast(room, "tr_ranking_phase").items).toEqual(["Chips", "Nuts"]);
    game.teardown();
  });

  it("the ranking phase ends early once only quiet players are left, and the re-check stops with it", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    const { roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Nuts", p3: "Fruit" });
    const rankings = [{ item: "Chips", tier: "S" }, { item: "Nuts", tier: "A" }, { item: "Fruit", tier: "B" }];
    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_rankings", roundToken, rankings });
    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_rankings", roundToken, rankings });
    // p3 placed one item, then their phone went quiet.
    game.handleInput(clientOf(room, "p3"), { action: "tr_ranking_draft", roundToken, rankings: [{ item: "Chips", tier: "S" }] });
    goQuiet(room, "p3");

    await vi.advanceTimersByTimeAsync(ACTIVE_WAIT_TOLERANCE_MS + 1_000);
    const result = lastBroadcast(room, "tr_round_result");
    expect(result).toBeDefined(); // not the 60 s ranking clock
    expect(result.endedEarly).toBe(true);
    expect(result.missingCount).toBe(1); // so the reveal doesn't say "Everyone's in!"
    expect(result.ranked).toMatchObject({ p1: 3, p2: 3, p3: 1 }); // the draft still counts
    expect(game._extraTimers).toHaveLength(0); // phase timeout and re-check both cleared
    game.teardown();
  });

  it("with everyone quiet the phase runs its clock instead of ending at once", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2"]);
    const game = new TierRankingGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const cat = lastBroadcast(room, "tr_category_phase");
    game.handleInput(clientOf(room, cat.chooserId), { action: "tr_set_category", category: "Snacks" });
    await vi.advanceTimersByTimeAsync(0);
    goQuiet(room, "p1");
    goQuiet(room, "p2");

    await vi.advanceTimersByTimeAsync(ACTIVE_WAIT_TOLERANCE_MS + 5_000);
    expect(game.phase).toBe("entry"); // an empty wait list is not "everyone answered"
    await vi.advanceTimersByTimeAsync(ENTRY_SUBMIT_DURATION_SECS * 1000);
    expect(game.phase).toBe("skipped"); // the clock ran out with no entries
    game.teardown();
  });

  it("a chooser gone quiet past the tolerance gets the auto-pick before the 30 s clock", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    room.broadcast.mockClear();
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const { chooserId, suggestions } = lastBroadcast(room, "tr_category_phase");
    goQuiet(room, chooserId);

    await vi.advanceTimersByTimeAsync(ACTIVE_WAIT_TOLERANCE_MS - 1_000);
    expect(lastBroadcast(room, "tr_category_chosen")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    const chosen = lastBroadcast(room, "tr_category_chosen");
    expect(chosen).toMatchObject({ chooserId, auto: true });
    expect(suggestions).toContain(chosen.category);
    expect(game.phase).toBe("entry");
    game.teardown();
  });

  it("rankings submitted before a drop still count, and their points reach the parked player", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    room.creditPoints = vi.fn(() => true);
    const game = new TierRankingGame(room) as any;
    const { roundToken } = await driveToRanking(game, room, { p1: "Chips", p2: "Nuts", p3: "Fruit" });
    const rankings = [{ item: "Chips", tier: "S" }, { item: "Nuts", tier: "A" }, { item: "Fruit", tier: "B" }];
    game.handleInput(clientOf(room, "p3"), { action: "tr_submit_rankings", roundToken, rankings });

    // p3's grace runs out while the others are still ranking (GammaRoom:
    // onPlayerDropped, then the slot goes).
    goQuiet(room, "p3", 31_000);
    game.onPlayerDropped("p3");
    room.state.players.delete("p3");
    expect(lastBroadcast(room, "tr_ranking_progress")).toEqual({ submittedIds: [], expectedIds: ["p1", "p2"] });

    game.handleInput(clientOf(room, "p1"), { action: "tr_submit_rankings", roundToken, rankings });
    game.handleInput(clientOf(room, "p2"), { action: "tr_submit_rankings", roundToken, rankings });
    await vi.advanceTimersByTimeAsync(0);
    const result = lastBroadcast(room, "tr_round_result");
    expect(result.finalTiers.find((r: any) => r.item === "Chips").voteCounts.S).toBe(3);
    expect(result.finishedIds).toContain("p3");
    expect(result.scores.p3).toBe(5 + 4 + 3);

    game.scoreRound(1);
    expect(room.creditPoints).toHaveBeenCalledWith("p3", 12);
    expect(room.creditPoints).toHaveBeenCalledWith("p1", 12);
    game.teardown();
  });

  it("a returning player who already chose this cycle is not dealt the chooser again", async () => {
    vi.useFakeTimers();
    const room = createTrRoom(["p1", "p2", "p3"]);
    const game = new TierRankingGame(room) as any;
    game.choseThisCycle.add("p2");
    game.onPlayerReturned("p2", "p2b");
    expect([...game.choseThisCycle]).toEqual(["p2b"]);
    game.onPlayerReturned("p1", "p1b"); // hadn't chosen: nothing to carry
    expect([...game.choseThisCycle]).toEqual(["p2b"]);
    game.teardown();
  });
});
