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
