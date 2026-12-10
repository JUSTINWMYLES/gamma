import { describe, expect, it } from "vitest";
import { accusationArc, accusationCounts, ordinal, phaseRemainingMs, phoneOutcome } from "./oddOneOut";
import type { OooRoundResults, PlayerOutcome } from "./oddOneOut";

const outcome = (o: Partial<PlayerOutcome>): PlayerOutcome => ({
  role: "normal",
  votedFor: null,
  correct: false,
  windowsDone: 0,
  actionPoints: 0,
  votePoints: 0,
  speedPoints: 0,
  speedRank: 0,
  spottedBy: 0,
  survivePoints: 0,
  total: 0,
  ...o,
});

function results(outcomes: Record<string, Partial<PlayerOutcome>>, extra: Partial<OooRoundResults> = {}): OooRoundResults {
  return {
    oddPlayerIds: ["o"],
    votes: {},
    scores: {},
    promptPair: { normal: "Touch your nose", odd: "Touch your ear" },
    players: [
      { id: "o", name: "Sam" },
      { id: "a", name: "Alex" },
      { id: "b", name: "Bo" },
      { id: "c", name: "Cy" },
    ],
    outcomes: Object.fromEntries(Object.entries(outcomes).map(([id, o]) => [id, outcome(o)])),
    windowsPlayed: 3,
    normalVoterCount: 3,
    accuracy: {},
    ...extra,
  };
}

describe("odd one out helpers", () => {
  it("phaseRemainingMs trusts the server clock only when it agrees", () => {
    expect(phaseRemainingMs(10_400, 10_000, 10_000)).toBe(9_600);
    // Device clock 30 s ahead: fall back to the full duration from receipt.
    expect(phaseRemainingMs(40_000, 10_000, 10_000)).toBe(10_000);
    // Device clock behind: same fallback.
    expect(phaseRemainingMs(5_000, 10_000, 10_000)).toBe(10_000);
  });

  it("counts accusations per suspect", () => {
    expect(accusationCounts({ votes: { a: "o", b: "o", c: "a", o: "a" } })).toEqual({ o: 2, a: 2 });
  });

  it("classifies each phone's outcome", () => {
    const r = results({
      o: { role: "odd", spottedBy: 1, windowsDone: 3 },
      a: { votedFor: "o", correct: true, speedRank: 1 },
      b: { votedFor: "c" },
      c: {},
    });
    expect(phoneOutcome(r, "a")).toMatchObject({ kind: "caught", celebrate: true });
    expect(phoneOutcome(r, "a").detail).toContain("First to spot it");
    expect(phoneOutcome(r, "b")).toMatchObject({ kind: "fooled", sting: true });
    expect(phoneOutcome(r, "b").detail).toContain("It was Sam");
    expect(phoneOutcome(r, "c").kind).toBe("novote");
    expect(phoneOutcome(r, "o")).toMatchObject({ kind: "partial", headline: "You fooled 2 of 3" });
    expect(phoneOutcome(r, "zz").kind).toBe("spectator");

    expect(phoneOutcome(results({ o: { role: "odd", spottedBy: 3 } }), "o").kind).toBe("busted");
    expect(phoneOutcome(results({ o: { role: "odd", spottedBy: 0, windowsDone: 2 } }), "o")).toMatchObject({
      kind: "survived",
      celebrate: true,
    });
    expect(phoneOutcome(results({ o: { role: "odd", spottedBy: 0, windowsDone: 0 } }), "o").celebrate).toBe(false);
  });

  it("names every odd player", () => {
    const r = results({ a: {} }, { oddPlayerIds: ["o", "b", "c"] });
    expect(phoneOutcome(r, "a").detail).toBe("It was Sam, Bo & Cy.");
  });

  it("ordinal", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd"]);
  });

  it("arcs both ways between two players don't overlap", () => {
    const ab = accusationArc(100, 300, 200, 180);
    const ba = accusationArc(300, 100, 200, 180);
    expect(ab).not.toBe(ba);
    expect(ab.startsWith("M 106.0 200.0")).toBe(true);
  });
});
