import { describe, expect, it } from "vitest";
import {
  agreementShare,
  boardRows,
  chipCapacity,
  consensusLabel,
  fitChips,
  itemOutcome,
  matchedIds,
  parseRoundResult,
  revealCursor,
  stampDelayMs,
  type TierResult,
} from "./tierRanking";

const result = (r: Partial<TierResult>): TierResult => ({
  item: "Pizza",
  tiers: ["S"],
  tier: "S",
  voteCounts: { S: 2, A: 1, B: 0, C: 0, D: 0 },
  picks: { a: "S", b: "S", c: "A" },
  ...r,
});

describe("itemOutcome", () => {
  it("reads the server's counted pick: match, miss or unranked", () => {
    const r = result({});
    expect(itemOutcome(r, "a")).toEqual({ pick: "S", status: "match", points: 5 });
    expect(itemOutcome(r, "c")).toEqual({ pick: "A", status: "miss", points: 0 });
    expect(itemOutcome(r, "zed")).toEqual({ pick: null, status: "unranked", points: 0 });
    expect(itemOutcome(r, undefined).status).toBe("unranked");
  });

  it("a tie pays both tied tiers", () => {
    const r = result({ tiers: ["S", "A"], voteCounts: { S: 2, A: 2, B: 0, C: 0, D: 0 }, picks: { a: "S", b: "S", c: "A", d: "A" } });
    expect(itemOutcome(r, "c")).toMatchObject({ status: "match", points: 4 });
    expect(matchedIds(r)).toEqual(["a", "b", "c", "d"]);
    expect(consensusLabel(r)).toBe("S/A tie");
  });

  it("no agreement scores nobody", () => {
    const r = result({ tiers: [], tier: null, picks: { a: "S", b: "D" } });
    expect(itemOutcome(r, "a").status).toBe("miss");
    expect(consensusLabel(r)).toBe("No agreement");
    expect(agreementShare(r)).toBe(0);
  });
});

describe("revealCursor", () => {
  const at = [2000, 4500, 8000];
  it("starts with an intro beat, then steps through the items", () => {
    expect(revealCursor(at, 13000, 500)).toMatchObject({ index: -1, landed: 0, done: false, stepMs: 2000 });
    expect(revealCursor(at, 13000, 2100)).toMatchObject({ index: 0, landed: 0, sinceStepMs: 100, stepMs: 2500 });
    expect(revealCursor(at, 13000, 9000)).toMatchObject({ index: 2, landed: 2, stepMs: 5000 });
    expect(revealCursor(at, 13000, 13000)).toMatchObject({ done: true, landed: 3 });
  });

  it("gives S a longer stamp delay than the other tiers", () => {
    expect(stampDelayMs("S", 5000)).toBeGreaterThan(stampDelayMs("D", 5000));
    expect(stampDelayMs("S", 1600)).toBeLessThan(1600);
  });
});

describe("TV board arithmetic", () => {
  it("fits 5 chips × 2 lines in a 720p row (1098 × 107 px, 186 × 40 px chips)", () => {
    expect(chipCapacity(1098, 107, 185.6, 40.3, 5.8)).toBe(10);
  });

  it("shows the newest items plus a '+N more' chip instead of overflowing", () => {
    const items = Array.from({ length: 16 }, (_, i) => i);
    expect(fitChips(items, 10)).toEqual({ shown: [7, 8, 9, 10, 11, 12, 13, 14, 15], more: 7 });
    expect(fitChips(items.slice(0, 4), 10)).toEqual({ shown: [0, 1, 2, 3], more: 0 });
    expect(fitChips(items, 0)).toEqual({ shown: [], more: 16 });
  });

  it("adds a 'no agreement' row only when an item needs it", () => {
    expect(boardRows([result({})])).toEqual(["S", "A", "B", "C", "D"]);
    expect(boardRows([result({ tier: null, tiers: [] })])).toEqual(["S", "A", "B", "C", "D", null]);
  });
});

describe("parseRoundResult", () => {
  it("survives junk and keeps valid fields", () => {
    const parsed = parseRoundResult({
      category: "Snacks",
      finalTiers: [null, { item: 3 }, { item: "Chips", tiers: ["S", "Q"], tier: "S", voteCounts: { S: 2, X: 9 }, picks: { a: "S", b: "nope" } }],
      scores: { a: 5, b: "x" },
      revealAtMs: [2000, "x"],
      revealEndMs: 7000,
    });
    expect(parsed.finalTiers).toEqual([
      { item: "Chips", tiers: ["S"], tier: "S", voteCounts: { S: 2, A: 0, B: 0, C: 0, D: 0 }, picks: { a: "S" } },
    ]);
    expect(parsed.scores).toEqual({ a: 5 });
    expect(parsed.revealAtMs).toEqual([2000]);
    expect(parsed.elapsedMs).toBe(0);
    expect(parseRoundResult(undefined).finalTiers).toEqual([]);
  });

  it("reads how many players never ranked (0 from an older server)", () => {
    expect(parseRoundResult({ endedEarly: true, missingCount: 2 }).missingCount).toBe(2);
    expect(parseRoundResult({ endedEarly: true }).missingCount).toBe(0);
    expect(parseRoundResult({ missingCount: -3 }).missingCount).toBe(0);
  });
});
