/**
 * gridTapColors.ts — Grid Tap Colors helpers shared by the phone
 * (`player/GridTapColors.svelte`) and the TV (`viewer/GridTapColorsTV.svelte`):
 * the round's award categories, time formatting, lane ranges and the result
 * dot strip. Pure functions only (unit-tested in gridTapColors.test.ts).
 */
import type { IconName } from "../../lib/icons";

/** The three ways to win a round (server: `SpeedTapCategory`). */
export type GridAwardCategory = "fastest_run" | "best_average" | "fastest_press";

/** One prize winner from `grid_round_scores.categoryWinners` (a tie lists each player). */
export interface GridCategoryWinner {
  category: GridAwardCategory;
  playerId: string;
  playerName?: string;
  valueMs: number;
}

/** One racer's place from `grid_round_scores.placements`. */
export interface GridPlacement {
  playerId: string;
  playerName?: string;
  /** 1-based (ties share it); null = landed no taps. */
  place: number | null;
  rankPoints: number;
  bonusPoints: number;
  points: number;
}

export interface GridAward {
  category: GridAwardCategory;
  title: string;
  icon: IconName;
  winners: GridCategoryWinner[];
  /** The winning value, or null when nobody qualified (e.g. nobody finished). */
  valueMs: number | null;
}

export const AWARD_ORDER: readonly GridAwardCategory[] = ["fastest_run", "best_average", "fastest_press"];

export const AWARD_META: Record<GridAwardCategory, { title: string; icon: IconName; empty: string }> = {
  fastest_run: { title: "Fastest run", icon: "timer", empty: "Nobody finished" },
  best_average: { title: "Best average", icon: "target", empty: "Nobody finished" },
  fastest_press: { title: "Quickest press", icon: "bolt", empty: "No taps landed" },
};

/** The three award cards in display order, winners grouped (ties together). */
export function groupAwards(winners: readonly GridCategoryWinner[] | undefined): GridAward[] {
  return AWARD_ORDER.map((category) => {
    const these = (winners ?? []).filter((w) => w.category === category);
    return {
      category,
      title: AWARD_META[category].title,
      icon: AWARD_META[category].icon,
      winners: these,
      valueMs: these.length > 0 ? these[0].valueMs : null,
    };
  });
}

/** "4.21 s" */
export function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(2)} s`;
}

/** "312 ms" */
export function formatMs(ms: number): string {
  return `${Math.round(Math.max(0, ms))} ms`;
}

/** An award's value as shown on its card: run time in seconds, presses in ms. */
export function formatAwardValue(category: GridAwardCategory, valueMs: number): string {
  if (category === "fastest_run") return formatSeconds(valueMs);
  if (category === "best_average") return `${formatMs(valueMs)} avg`;
  return formatMs(valueMs);
}

/** 1 → "1st", 2 → "2nd", 11 → "11th", 22 → "22nd". */
export function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

/** "1:05" for a placement clock (rounded up, never negative). */
export function formatClock(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

export function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

/** The phones in `lane` as "first–last" grid numbers (null if the lane is empty). */
export function laneRange(
  phones: ReadonlyArray<{ displayNumber: number; groupIndex: number }>,
  lane: number,
): { from: number; to: number } | null {
  const nums = phones.filter((p) => p.groupIndex === lane).map((p) => p.displayNumber);
  if (nums.length === 0) return null;
  return { from: Math.min(...nums), to: Math.max(...nums) };
}

/** "phones 1–5", or "phone 3" for a one-phone lane. */
export function formatLaneRange(range: { from: number; to: number } | null): string {
  if (!range) return "";
  return range.from === range.to ? `phone ${range.from}` : `phones ${range.from}–${range.to}`;
}

/**
 * Size of a press's dot in the result strip: quick presses are big, slow
 * ones small (150 ms ≈ 1.08, 1 s ≈ 0.65, 1.5 s and slower = 0.4).
 */
export function dotScale(tapMs: number): number {
  if (!Number.isFinite(tapMs)) return 0.4;
  return Math.min(1.15, Math.max(0.4, 1.15 - tapMs / 2000));
}

// ── Lane-aware grid (the floor layout) ──────────────────────────────────────

/** A head-to-head lane's band of whole rows (server: `GridLaneBand`). */
export interface GridLaneBand {
  lane: number;
  rowStart: number;
  rowEnd: number;
}

/** `gridLayout` from grid_setup / grid_phone_assignment / grid_player_announce. */
export interface GridLayoutInfo {
  cols: number;
  rows: number;
  lanes?: GridLaneBand[];
}

/** A phone as the clients know it (row/col: where it lies on the floor). */
export interface GridPhonePos {
  displayNumber: number;
  groupIndex: number;
  row?: number;
  col?: number;
}

/** Where phone `index` lies (reading order when the server sent no position). */
export function phoneCell(p: GridPhonePos, index: number, cols: number): { row: number; col: number } {
  const c = Math.max(1, cols);
  if (Number.isInteger(p.row) && Number.isInteger(p.col)) return { row: p.row as number, col: p.col as number };
  return { row: Math.floor(index / c), col: index % c };
}

export interface LaneBlockCell<P> {
  phone: P;
  /** Row inside the block (0 = the block's first row). */
  row: number;
  col: number;
}

export interface LaneBlock<P> {
  /** Lane index; −1 = solo play (one block, drawn without a band). */
  lane: number;
  rowStart: number;
  rows: number;
  cells: LaneBlockCell<P>[];
  /** Spots in the block with no phone (a lane's last row can end early). */
  empties: Array<{ row: number; col: number }>;
  /** Grid numbers in the block, first–last (null when it has no phones). */
  range: { from: number; to: number } | null;
}

/**
 * The grid as drawn: head-to-head, one block per lane (a band of whole
 * rows); solo, a single block. Every phone keeps its floor position, so the
 * TV and the phone's mini-map match where the phones really lie.
 */
export function laneBlocks<P extends GridPhonePos>(
  phones: readonly P[],
  layout: GridLayoutInfo,
  headToHead: boolean,
): LaneBlock<P>[] {
  const cols = Math.max(1, layout.cols);
  const placed = phones.map((phone, i) => ({ phone, ...phoneCell(phone, i, cols) }));
  const totalRows = Math.max(layout.rows, ...placed.map((p) => p.row + 1), 1);

  let bands: GridLaneBand[];
  if (!headToHead) {
    bands = [{ lane: -1, rowStart: 0, rowEnd: totalRows - 1 }];
  } else if (layout.lanes && layout.lanes.length > 0) {
    bands = layout.lanes;
  } else {
    // Older payloads: derive each lane's rows from its phones.
    const lanes = [...new Set(placed.map((p) => p.phone.groupIndex))].sort((a, b) => a - b);
    bands = lanes.map((lane) => {
      const rows = placed.filter((p) => p.phone.groupIndex === lane).map((p) => p.row);
      return { lane, rowStart: Math.min(...rows), rowEnd: Math.max(...rows) };
    });
  }

  return bands.map((band) => {
    const inBand = placed.filter((p) =>
      band.lane < 0 ? true : p.phone.groupIndex === band.lane && p.row >= band.rowStart && p.row <= band.rowEnd,
    );
    const rows = band.rowEnd - band.rowStart + 1;
    const taken = new Set(inBand.map((p) => `${p.row - band.rowStart}:${p.col}`));
    const empties: Array<{ row: number; col: number }> = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) if (!taken.has(`${r}:${c}`)) empties.push({ row: r, col: c });
    }
    const nums = inBand.map((p) => p.phone.displayNumber);
    return {
      lane: band.lane,
      rowStart: band.rowStart,
      rows,
      cells: inBand.map((p) => ({ phone: p.phone, row: p.row - band.rowStart, col: p.col })),
      empties,
      range: nums.length > 0 ? { from: Math.min(...nums), to: Math.max(...nums) } : null,
    };
  });
}

/**
 * The fixed (non-cell) length along each axis of a drawn lane grid, as a CSS
 * length, so cells can be sized as (space − fixed) / count. Head-to-head
 * blocks add their padding (--bpad) and the gaps between blocks (--bgap)
 * instead of a plain row gap (--gap).
 */
export function laneGridFixed(blocks: ReadonlyArray<{ rows: number; lane: number }>, cols: number): { v: string; h: string } {
  const banded = blocks.length > 0 && blocks[0].lane >= 0;
  const rows = blocks.reduce((s, b) => s + b.rows, 0);
  const n = blocks.length;
  if (!banded) {
    return {
      v: `calc(${Math.max(0, rows - 1)} * var(--gap))`,
      h: `calc(${Math.max(0, cols - 1)} * var(--gap))`,
    };
  }
  return {
    v: `calc(${Math.max(0, rows - n)} * var(--gap) + ${n * 2} * var(--bpad) + ${Math.max(0, n - 1)} * var(--bgap))`,
    h: `calc(${Math.max(0, cols - 1)} * var(--gap) + 2 * var(--bpad))`,
  };
}
