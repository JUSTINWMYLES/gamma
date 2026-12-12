import { describe, expect, it } from "vitest";
import {
  ballotGrid,
  bidsShown,
  canReact,
  classicPointsBreakdown,
  classicTimeline,
  classicVerdict,
  crowdFavouritesOf,
  emojiFor,
  floatSpread,
  fmOutcome,
  freeFloatSlot,
  isReactionKind,
  laneCount,
  layoutPriceTags,
  normaliseFmResults,
  nudgeStep,
  offerBounds,
  phaseClock,
  reactionSummary,
  revealRankings,
  sellerInitial,
} from "./lowballMarketplace";
import type { ClassicRanking, FmResults } from "./lowballMarketplace";

const ranking = (r: Partial<ClassicRanking>): ClassicRanking => ({
  playerId: "a",
  playerName: "A",
  amount: 100,
  accepted: true,
  rank: 1,
  pointsEarned: 150,
  rankBonus: 100,
  closeShave: true,
  ...r,
});

describe("phaseClock (I: skew-safe)", () => {
  it("trusts a plausible server timestamp (a resync mid-phase keeps its place)", () => {
    const clock = phaseClock(10_000, 20_000, 15_000);
    expect(clock.elapsed(15_000)).toBe(5_000);
    expect(clock.remaining(16_000)).toBe(14_000);
  });

  it("starts on arrival when the device clock is far off, and never jumps back", () => {
    // Device 10 s behind the server: the message looks like it is from the future.
    const slow = phaseClock(20_000, 20_000, 10_000);
    expect(slow.remaining(10_000)).toBe(20_000);
    expect(slow.remaining(19_500)).toBe(10_500); // monotonic, no jump when "server time" becomes plausible
    // Device 60 s ahead: the phase would look long over.
    const fast = phaseClock(0, 20_000, 60_000);
    expect(fast.remaining(60_000)).toBe(20_000);
  });

  it("never goes negative", () => {
    const clock = phaseClock(0, 1_000, 0);
    expect(clock.remaining(5_000)).toBe(0);
    expect(clock.elapsed(-50)).toBe(0);
  });
});

describe("offers", () => {
  it("nudges by about half a percent in friendly steps", () => {
    expect(nudgeStep(15)).toBe(1);
    expect(nudgeStep(450)).toBe(2);
    expect(nudgeStep(2_500)).toBe(10);
    expect(nudgeStep(15_000)).toBe(50);
  });

  it("bounds the slider to 5–95% of asking, at least $1", () => {
    expect(offerBounds(450)).toEqual({ min: 23, max: 428 });
    expect(offerBounds(15)).toEqual({ min: 1, max: 14 });
  });
});

describe("classic verdicts", () => {
  const rankings = [
    ranking({ playerId: "w", rank: 1 }),
    ranking({ playerId: "s", rank: 2, rankBonus: 50, pointsEarned: 75, closeShave: false }),
    ranking({ playerId: "r", accepted: false, rank: 0, pointsEarned: 0, rankBonus: 0, closeShave: false }),
  ];

  it("labels best / accepted / rejected / no offer", () => {
    expect(classicVerdict(rankings, "w").kind).toBe("best");
    expect(classicVerdict(rankings, "s").kind).toBe("accepted");
    expect(classicVerdict(rankings, "r").kind).toBe("rejected");
    expect(classicVerdict(rankings, "x").kind).toBe("none");
    expect(classicVerdict(rankings, undefined).kind).toBe("none");
  });

  it("itemises the points (J-c)", () => {
    expect(classicPointsBreakdown(rankings[0])).toEqual([
      { label: "Accepted", points: 25, kind: "base" },
      { label: "#1 deal", points: 100, kind: "rank" },
      { label: "Close shave", points: 25, kind: "shave" },
    ]);
    expect(classicPointsBreakdown(rankings[2])).toEqual([]);
  });

  it("derives verdicts from the bids when an old server sends none", () => {
    const derived = revealRankings({
      reserve: 50,
      bids: [
        { playerId: "a", playerName: "A", amount: 40 },
        { playerId: "b", playerName: "B", amount: 60 },
      ],
    });
    expect(derived.map((r) => [r.playerId, r.accepted, r.rank])).toEqual([["b", true, 1], ["a", false, 0]]);
  });

  it("times the reveal like the server: one bid per step, then the reserve", () => {
    const t = classicTimeline({ bids: [{ playerId: "a", playerName: "A", amount: 1 }, { playerId: "b", playerName: "B", amount: 2 }] });
    expect(t).toEqual({ stepMs: 800, reserveAtMs: 2_400, verdictAtMs: 3_300 });
    expect(bidsShown(799, 2, 800)).toBe(0);
    expect(bidsShown(800, 2, 800)).toBe(1);
    expect(bidsShown(9_000, 2, 800)).toBe(2);
  });
});

describe("price line layout (A / P1)", () => {
  const tagW = 122;
  const bids = (amounts: number[]) => amounts.map((amount, i) => ({ playerId: `p${i}`, amount }));
  const overlaps = (tags: ReturnType<typeof layoutPriceTags>) => {
    for (const a of tags) {
      for (const b of tags) {
        if (a === b || a.lane !== b.lane) continue;
        if (a.left < b.left + tagW && b.left < a.left + tagW) return true;
      }
    }
    return false;
  };

  it("uses 1–4 lanes", () => {
    expect([2, 3, 4, 6, 7, 10, 12, 16].map(laneCount)).toEqual([1, 1, 2, 2, 3, 4, 4, 4]);
  });

  for (const n of [2, 6, 10, 12, 16]) {
    for (const axis of [1000, 800]) {
      it(`fits ${n} clustered bids on a ${axis}px axis without overlaps`, () => {
        // Worst case: everyone bids within a few dollars of each other.
        const tags = layoutPriceTags(bids(Array.from({ length: n }, (_, i) => 200 + i)), 450, axis, tagW);
        expect(tags).toHaveLength(n);
        expect(overlaps(tags)).toBe(false);
        for (const t of tags) {
          expect(t.left).toBeGreaterThanOrEqual(0);
          expect(t.left + tagW).toBeLessThanOrEqual(axis + 0.001);
        }
      });
    }
  }

  it("keeps a lone bid at its true price", () => {
    const [tag] = layoutPriceTags(bids([225]), 450, 1000, tagW);
    expect(tag.x).toBe(500);
    expect(tag.left).toBe(500 - tagW / 2);
  });
});

describe("Funny Messages", () => {
  it("lays the TV ballot out in at most 4 × 4", () => {
    expect(ballotGrid(2)).toEqual({ cols: 2, rows: 1 });
    expect(ballotGrid(6)).toEqual({ cols: 3, rows: 2 });
    expect(ballotGrid(10)).toEqual({ cols: 4, rows: 3 });
    expect(ballotGrid(16)).toEqual({ cols: 4, rows: 4 });
    for (let n = 1; n <= 16; n++) {
      const g = ballotGrid(n);
      expect(g.cols * g.rows).toBeGreaterThanOrEqual(n);
      expect(g.rows).toBeLessThanOrEqual(4);
    }
  });

  it("reports ties honestly on the phone", () => {
    const entry = (playerId: string, voteCount: number) => ({
      playerId, playerName: playerId, buyerNo: 1, itemName: "", itemDescription: "", itemCategory: "",
      imageHint: "", message: "", voteCount, points: 0,
      reactions: 0, reactionCounts: { ha: 0, savage: 0, cheap: 0 },
    });
    const results: FmResults = {
      winners: ["a", "b"],
      crowdFavourites: [],
      votingSkipped: null,
      scores: { a: 175, b: 175, c: 25, d: 0 },
      entries: [entry("a", 1), entry("b", 1), entry("c", 0)],
    };
    expect(fmOutcome(results, "a").kind).toBe("tied");
    expect(fmOutcome(results, "c").kind).toBe("sent");
    expect(fmOutcome(results, "d")).toMatchObject({ kind: "none", points: 0 });
    expect(fmOutcome({ ...results, winners: ["a"] }, "a").kind).toBe("won");
  });
});

describe("FM reactions (P5)", () => {
  it("knows the three reaction kinds", () => {
    expect(isReactionKind("ha")).toBe(true);
    expect(isReactionKind("cheap")).toBe(true);
    expect(isReactionKind("lol")).toBe(false);
    expect(isReactionKind(3)).toBe(false);
  });

  it("throttles taps a little wider than the server and stops at the cap", () => {
    const base = { open: true, used: 0, lastAtMs: 1_000, nowMs: 1_450 };
    expect(canReact(base)).toBe(true);
    expect(canReact({ ...base, nowMs: 1_420 })).toBe(false); // server would take it; jitter could not
    expect(canReact({ ...base, used: 10 })).toBe(false);
    expect(canReact({ ...base, open: false })).toBe(false);
    expect(canReact({ ...base, lastAtMs: 0, nowMs: 0 })).toBe(false);
    expect(canReact({ ...base, lastAtMs: -Infinity, nowMs: 0 })).toBe(true);
  });

  it("pools floats: reuses finished slots and drops a reaction when all are busy", () => {
    expect(freeFloatSlot([0, 0, 0], 10)).toBe(0);
    expect(freeFloatSlot([500, 5, 500], 10)).toBe(1);
    expect(freeFloatSlot([500, 500], 10)).toBe(-1);
    expect(freeFloatSlot([], 10)).toBe(-1);
  });

  it("spreads float positions across the band", () => {
    const xs = Array.from({ length: 12 }, (_, i) => floatSpread(i + 1));
    for (const x of xs) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
    // No two of the first twelve land within 3% of each other.
    const sorted = [...xs].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1]).toBeGreaterThan(0.03);
  });

  it("summarises the kinds used, most first", () => {
    expect(reactionSummary({ ha: 2, savage: 5, cheap: 0 })).toBe("Savage 5 · Ha! 2");
    expect(reactionSummary({ ha: 0, savage: 0, cheap: 0 })).toBe("");
    expect(reactionSummary(undefined)).toBe("");
  });

  it("finds the crowd favourite(s) and normalises an old results payload", () => {
    const old = {
      winners: ["a"],
      votingSkipped: null,
      scores: { a: 175 },
      entries: [{ playerId: "a", playerName: "A", buyerNo: 1, itemName: "", itemDescription: "", itemCategory: "", imageHint: "", message: "", voteCount: 1, points: 175 }],
    } as unknown as FmResults;
    const r = normaliseFmResults(old);
    expect(r.crowdFavourites).toEqual([]);
    expect(r.entries[0]).toMatchObject({ reactions: 0, reactionCounts: { ha: 0, savage: 0, cheap: 0 } });
    expect(crowdFavouritesOf(r)).toEqual([]);
    expect(crowdFavouritesOf({ ...r, crowdFavourites: ["a"] }).map((e) => e.playerId)).toEqual(["a"]);
  });
});

describe("listing flavour", () => {
  it("falls back to a price tag picture", () => {
    expect(emojiFor("toaster")).toBe("🍞");
    expect(emojiFor("nope")).toBe("🏷️");
    expect(emojiFor(undefined)).toBe("🏷️");
  });

  it("gives the seller a letter avatar", () => {
    expect(sellerInitial("toaster")).toMatch(/^[A-Z]$/);
  });
});
