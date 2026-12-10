import { describe, expect, it } from "vitest";
import { getIcon } from "../../lib/icons";
import {
  AWARD_META,
  AWARD_ORDER,
  clamp01,
  dotScale,
  formatAwardValue,
  formatClock,
  formatLaneRange,
  groupAwards,
  laneRange,
  ordinal,
} from "./gridTapColors";

describe("groupAwards", () => {
  it("returns the three cards in order, with ties grouped and empty prizes kept", () => {
    const cards = groupAwards([
      { category: "fastest_press", playerId: "a", valueMs: 140 },
      { category: "fastest_run", playerId: "b", valueMs: 4210 },
      { category: "fastest_press", playerId: "c", valueMs: 140 },
    ]);
    expect(cards.map((c) => c.category)).toEqual(["fastest_run", "best_average", "fastest_press"]);
    expect(cards[0]).toMatchObject({ valueMs: 4210, winners: [expect.objectContaining({ playerId: "b" })] });
    expect(cards[1]).toMatchObject({ valueMs: null, winners: [] });
    expect(cards[2].winners.map((w) => w.playerId)).toEqual(["a", "c"]);
  });

  it("copes with a missing list", () => {
    expect(groupAwards(undefined).every((c) => c.winners.length === 0)).toBe(true);
  });

  it("uses icons that exist", () => {
    for (const category of AWARD_ORDER) expect(getIcon(AWARD_META[category].icon)).toBeTruthy();
  });
});

describe("formatting", () => {
  it("formats award values", () => {
    expect(formatAwardValue("fastest_run", 4213)).toBe("4.21 s");
    expect(formatAwardValue("best_average", 311.6)).toBe("312 ms avg");
    expect(formatAwardValue("fastest_press", 140)).toBe("140 ms");
  });

  it("formats ordinals", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23].map(ordinal)).toEqual([
      "1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd",
    ]);
  });

  it("formats the placement clock, rounding up", () => {
    expect(formatClock(90_000)).toBe("1:30");
    expect(formatClock(65_001)).toBe("1:06");
    expect(formatClock(4_200)).toBe("0:05");
    expect(formatClock(-10)).toBe("0:00");
  });

  it("clamps fractions", () => {
    expect(clamp01(1.4)).toBe(1);
    expect(clamp01(-0.2)).toBe(0);
    expect(clamp01(Number.NaN)).toBe(0);
  });
});

describe("laneRange", () => {
  const phones = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ displayNumber: n, groupIndex: n <= 5 ? 0 : 1 }));

  it("finds each lane's first and last phone", () => {
    expect(laneRange(phones, 0)).toEqual({ from: 1, to: 5 });
    expect(laneRange(phones, 1)).toEqual({ from: 6, to: 10 });
    expect(laneRange(phones, 2)).toBeNull();
  });

  it("formats ranges", () => {
    expect(formatLaneRange({ from: 6, to: 10 })).toBe("phones 6–10");
    expect(formatLaneRange({ from: 3, to: 3 })).toBe("phone 3");
    expect(formatLaneRange(null)).toBe("");
  });
});

describe("dotScale", () => {
  it("draws quick presses bigger than slow ones, within bounds", () => {
    expect(dotScale(150)).toBeGreaterThan(dotScale(600));
    expect(dotScale(0)).toBeLessThanOrEqual(1.15);
    expect(dotScale(5000)).toBe(0.4);
    expect(dotScale(Number.NaN)).toBe(0.4);
  });
});
