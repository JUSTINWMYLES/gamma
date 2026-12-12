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
  laneBlocks,
  laneGridFixed,
  laneRange,
  ordinal,
  phoneCell,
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

describe("laneBlocks (lane-aware floor grid)", () => {
  /** 13 players head-to-head, as the server plans them: 4×4, lane 0 rows 0–1, lane 1 rows 2–3. */
  const thirteen = () => {
    const cells: Array<[number, number, number]> = [];
    for (let k = 0; k < 7; k++) cells.push([Math.floor(k / 4), k % 4, 0]);
    for (let k = 0; k < 6; k++) cells.push([2 + Math.floor(k / 4), k % 4, 1]);
    return cells.map(([row, col, lane], i) => ({ displayNumber: i + 1, groupIndex: lane, row, col, color: lane ? "#3b82f6" : "#ef4444" }));
  };
  const layout13 = {
    cols: 4,
    rows: 4,
    lanes: [
      { lane: 0, rowStart: 0, rowEnd: 1 },
      { lane: 1, rowStart: 2, rowEnd: 3 },
    ],
  };

  it("draws one block per lane with each phone at its floor spot", () => {
    const blocks = laneBlocks(thirteen(), layout13, true);
    expect(blocks.map((b) => [b.lane, b.rowStart, b.rows])).toEqual([[0, 0, 2], [1, 2, 2]]);
    expect(blocks[0].range).toEqual({ from: 1, to: 7 });
    expect(blocks[1].range).toEqual({ from: 8, to: 13 });
    // Phone 9 is the second spot of lane 1's first row.
    const nine = blocks[1].cells.find((c) => c.phone.displayNumber === 9)!;
    expect([nine.row, nine.col]).toEqual([0, 1]);
    // Lane 0 ends its last row one early; lane 1 two early.
    expect(blocks[0].empties).toEqual([{ row: 1, col: 3 }]);
    expect(blocks[1].empties).toEqual([{ row: 1, col: 2 }, { row: 1, col: 3 }]);
  });

  it("solo play is a single block over the whole grid", () => {
    const phones = Array.from({ length: 5 }, (_, i) => ({ displayNumber: i + 1, groupIndex: 0 }));
    const blocks = laneBlocks(phones, { cols: 3, rows: 2 }, false);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].lane).toBe(-1);
    expect(blocks[0].cells.map((c) => [c.row, c.col])).toEqual([[0, 0], [0, 1], [0, 2], [1, 0], [1, 1]]);
    expect(blocks[0].empties).toEqual([{ row: 1, col: 2 }]);
  });

  it("derives bands from the phones when the layout carries none", () => {
    const blocks = laneBlocks(thirteen(), { cols: 4, rows: 4 }, true);
    expect(blocks.map((b) => [b.lane, b.rowStart, b.rows])).toEqual([[0, 0, 2], [1, 2, 2]]);
  });

  it("falls back to reading order when a phone has no position", () => {
    expect(phoneCell({ displayNumber: 6, groupIndex: 0 }, 5, 4)).toEqual({ row: 1, col: 1 });
    expect(phoneCell({ displayNumber: 6, groupIndex: 0, row: 3, col: 0 }, 5, 4)).toEqual({ row: 3, col: 0 });
  });

  it("sizes the fixed gaps: banded grids pay padding and block gaps instead of row gaps", () => {
    const blocks = laneBlocks(thirteen(), layout13, true);
    expect(laneGridFixed(blocks, 4)).toEqual({
      v: "calc(2 * var(--gap) + 4 * var(--bpad) + 1 * var(--bgap))",
      h: "calc(3 * var(--gap) + 2 * var(--bpad))",
    });
    const solo = laneBlocks([{ displayNumber: 1, groupIndex: 0 }, { displayNumber: 2, groupIndex: 0 }], { cols: 2, rows: 1 }, false);
    expect(laneGridFixed(solo, 2)).toEqual({ v: "calc(0 * var(--gap))", h: "calc(1 * var(--gap))" });
  });
});
