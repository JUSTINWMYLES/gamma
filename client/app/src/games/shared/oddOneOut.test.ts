import { describe, expect, it } from "vitest";
import {
  accusationArc,
  accusationCounts,
  ordinal,
  phaseRemainingMs,
  phoneOutcome,
  replayLoop,
  replayPlayhead,
  signedPoints,
  tapTimeLabel,
  upsertReplay,
} from "./oddOneOut";
import type { OooRoundResults, PlayerOutcome } from "./oddOneOut";

const outcome = (o: Partial<PlayerOutcome>): PlayerOutcome => ({
  role: "normal",
  votedFor: null,
  passed: false,
  passPoints: 0,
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
    passes: [],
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

  it("passes and missing votes", () => {
    const r = results({
      a: { passed: true, passPoints: -20 },
      b: { passPoints: -20 },
      c: {},
      o: { role: "odd", spottedBy: 0, windowsDone: 3 },
    }, { normalVoterCount: 0 });
    expect(phoneOutcome(r, "a")).toMatchObject({ kind: "passed", headline: "You passed", sting: false });
    expect(phoneOutcome(r, "b")).toMatchObject({ kind: "novote" });
    expect(phoneOutcome(r, "b").detail).toContain("counts as a pass");
    expect(phoneOutcome(r, "c").detail).not.toContain("counts as a pass");
    // Every normal passed: nobody accused the odd one.
    expect(phoneOutcome(r, "o")).toMatchObject({ kind: "survived", celebrate: true });
    expect(phoneOutcome(r, "o").detail).toContain("Nobody accused anyone");
  });

  it("signed points", () => {
    expect([20, 0, -20].map(signedPoints)).toEqual(["+20", "+0", "-20"]);
  });

  it("replay timing: playhead, tap labels, the last-chance loop and late-tap updates", () => {
    expect(replayPlayhead(1_000, 5, 10_000)).toBe(5_000);
    expect(replayPlayhead(5_000, 5, 10_000)).toBe(10_000);
    expect(replayPlayhead(-50, 5, 10_000)).toBe(0);
    expect(tapTimeLabel(3_240, 10_000)).toBe("3.2 s");
    expect(tapTimeLabel(10_400, 10_000)).toBe("late");

    // 2× speed + 1 s hold → a 6 s slot per window.
    expect(replayLoop(0, [], 10_000, 2, 1_000)).toBeNull();
    expect(replayLoop(2_000, [1, 2, 3], 10_000, 2, 1_000)).toEqual({ window: 1, t: 4_000, pass: 0 });
    expect(replayLoop(5_500, [1, 2, 3], 10_000, 2, 1_000)).toEqual({ window: 1, t: 10_000, pass: 0 });
    expect(replayLoop(6_500, [1, 2, 3], 10_000, 2, 1_000)).toEqual({ window: 2, t: 1_000, pass: 1 });
    expect(replayLoop(18_000, [1, 2, 3], 10_000, 2, 1_000)?.window).toBe(1);

    const w1 = { window: 1, durationMs: 10_000, marks: [], noReport: ["a"] };
    const w2 = { window: 2, durationMs: 10_000, marks: [], noReport: [] };
    const w1late = { window: 1, durationMs: 10_000, marks: [{ id: "a", atMs: 10_300 }], noReport: [] };
    expect(upsertReplay(upsertReplay(upsertReplay([], w1), w2), w1late)).toEqual([w1late, w2]);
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
