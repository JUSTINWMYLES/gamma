/**
 * server/src/games/registry-10-grid-tap-colors/gridTapLogic.ts
 *
 * Pure logic helpers for the "Grid Tap Colors" game.
 * Extracted for unit testing — no Colyseus/room dependencies.
 */

import { seededRng, stringSeed } from "../../utils/rng";

// ── Grid colors ──────────────────────────────────────────────────────────────

/** The palette of colors available to assign to phones in the grid. */
export const GRID_COLORS = [
  "#ef4444", // red
  "#f59e0b", // amber
  "#22c55e", // green
  "#3b82f6", // blue
  "#a855f7", // purple
  "#ec4899", // pink
  "#14b8a6", // teal
  "#f97316", // orange
] as const;

export type GridColor = (typeof GRID_COLORS)[number];

/**
 * G10-1: head-to-head lane colours. With 2/4 racers per turn each racer owns
 * one lane (a contiguous block of phones, `PhoneAssignment.groupIndex`); the
 * lane's phones are colour-coded on the TV and every light a racer chases is
 * shown in their lane colour, so concurrent racers can tell their lights
 * apart. Four maximally distinct hues from the palette.
 */
export const LANE_COLORS: readonly GridColor[] = [
  "#ef4444", // red
  "#3b82f6", // blue
  "#22c55e", // green
  "#a855f7", // purple
];

// ── Concurrency grouping ─────────────────────────────────────────────────────

/**
 * Determine how many players compete simultaneously.
 *   <  8 players → 1 at a time
 *   8–15 players → 2 at a time
 *  16+  players → 4 at a time
 */
export function getConcurrentPlayerCount(totalPlayers: number): 1 | 2 | 4 {
  if (totalPlayers >= 16) return 4;
  if (totalPlayers >= 8) return 2;
  return 1;
}

// ── Phone assignment ─────────────────────────────────────────────────────────

export interface PhoneAssignment {
  /** Session ID of the phone/client. */
  phoneId: string;
  /** 1-based display number shown on the physical device. */
  displayNumber: number;
  /** Color assigned to this phone (used in Mode 2). */
  color: GridColor;
  /** Which player group this phone belongs to (0-indexed). */
  groupIndex: number;
}

/**
 * Assign grid phones across player groups.
 *
 * With `groupCount > 1` (head-to-head) the phones are split into contiguous
 * lanes (`groupIndex`), one per concurrent racer, and coloured by lane so the
 * TV's placement grid shows each racer's block. Solo play keeps one colour
 * per phone.
 *
 * @param phoneIds   All phone session IDs that form the grid.
 * @param groupCount How many groups to split into (1, 2, or 4).
 * @returns A flat array of PhoneAssignments.
 */
export function assignPhones(
  phoneIds: string[],
  groupCount: number,
): PhoneAssignment[] {
  const phonesPerGroup = Math.ceil(phoneIds.length / groupCount);
  return phoneIds.map((phoneId, idx) => {
    const groupIndex = Math.floor(idx / phonesPerGroup);
    return {
      phoneId,
      displayNumber: idx + 1,
      color: groupCount > 1
        ? LANE_COLORS[groupIndex % LANE_COLORS.length]
        : GRID_COLORS[idx % GRID_COLORS.length],
      groupIndex,
    };
  });
}

/**
 * Pick the next phone a racer must tap (G10-1 / G10-3). Targets are chosen
 * one at a time from the phones that are tappable right now, so a phone whose
 * owner disconnected or dropped is never lit, and concurrent racers are
 * never sent to the same phone. Avoids repeating `previous` when another
 * candidate exists.
 *
 * @returns The chosen phone index, or -1 when no candidate is available.
 */
export function pickNextTarget(
  candidates: number[],
  previous: number,
  rngFn: () => number,
): number {
  if (candidates.length === 0) return -1;
  const pool = candidates.length > 1 ? candidates.filter((c) => c !== previous) : candidates;
  const choices = pool.length > 0 ? pool : candidates;
  return choices[Math.min(choices.length - 1, Math.floor(rngFn() * choices.length))];
}

/**
 * Return the subset of phone assignments belonging to a specific group.
 */
export function getPhonesForGroup(
  assignments: PhoneAssignment[],
  groupIndex: number,
): PhoneAssignment[] {
  return assignments.filter((a) => a.groupIndex === groupIndex);
}

// ── Mode 1: Speed Tap ────────────────────────────────────────────────────────

export interface SpeedTapRoundConfig {
  /** Total number of taps required to complete a round. */
  totalTaps: number;
}

export interface SpeedTapPlayerResult {
  playerId: string;
  /** Total time from first phone lit to final tap (ms). */
  completionTimeMs: number;
  /** Individual tap times (ms) from phone lit → phone tapped. */
  tapTimesMs: number[];
  /** Whether the player completed all taps. */
  completed: boolean;
}

export interface SpeedTapMetrics {
  tapCount: number;
  completionTimeMs: number | null;
  averageTapTimeMs: number | null;
  fastestTapTimeMs: number | null;
}

/**
 * Derive the player-facing timing metrics for a completed speed-tap turn.
 */
export function getSpeedTapMetrics(result: SpeedTapPlayerResult): SpeedTapMetrics {
  const tapCount = result.tapTimesMs.length;
  const averageTapTimeMs = tapCount > 0
    ? Math.round(result.tapTimesMs.reduce((sum, time) => sum + time, 0) / tapCount)
    : null;
  const fastestTapTimeMs = tapCount > 0 ? Math.min(...result.tapTimesMs) : null;

  return {
    tapCount,
    completionTimeMs: result.completed ? result.completionTimeMs : null,
    averageTapTimeMs,
    fastestTapTimeMs,
  };
}

/**
 * Score a Mode 1 (Speed Tap) round.
 *
 * Points breakdown:
 *   - Fastest overall completion: +100
 *   - Fastest average tap time:   +100
 *   - Fastest individual tap:     +100
 *
 * Ties share the category win and each tied player receives the full category
 * bonus. Average and overall time only consider fully completed turns.
 *
 * @param results All player results for the round.
 * @returns Map of playerId → points earned.
 */
export function scoreSpeedTapRound(results: SpeedTapPlayerResult[]): Map<string, number> {
  const scores = new Map<string, number>();
  if (results.length === 0) return scores;

  for (const r of results) {
    scores.set(r.playerId, 0);
  }

  awardCategory(scores, results.filter((result) => result.completed), (result) => result.completionTimeMs);
  awardCategory(
    scores,
    results.filter((result) => result.completed && result.tapTimesMs.length > 0),
    (result) => getSpeedTapMetrics(result).averageTapTimeMs,
  );
  awardCategory(
    scores,
    results.filter((result) => result.tapTimesMs.length > 0),
    (result) => getSpeedTapMetrics(result).fastestTapTimeMs,
  );

  return scores;
}

function awardCategory(
  scores: Map<string, number>,
  candidates: SpeedTapPlayerResult[],
  metric: (result: SpeedTapPlayerResult) => number | null,
): void {
  if (candidates.length === 0) return;

  let bestValue: number | null = null;
  for (const candidate of candidates) {
    const value = metric(candidate);
    if (value === null) continue;
    if (bestValue === null || value < bestValue) {
      bestValue = value;
    }
  }

  if (bestValue === null) return;

  for (const candidate of candidates) {
    if (metric(candidate) !== bestValue) continue;
    scores.set(candidate.playerId, (scores.get(candidate.playerId) ?? 0) + 100);
  }
}

// ── Mode 2: Color Sequence Memory ────────────────────────────────────────────

export interface ColorSequenceStep {
  /** Index into the phone assignments for the target phone. */
  phoneIndex: number;
  /** Color to display. */
  color: GridColor;
}

/**
 * Generate a random color sequence for Mode 2.
 *
 * @param phoneCount  Number of phones in the grid.
 * @param length      How many steps in the sequence.
 * @param rngFn       Optional RNG function returning [0,1). Defaults to a
 *                    seeded RNG (convention: never `Math.random`).
 * @returns Array of sequence steps.
 */
export function generateColorSequence(
  phoneCount: number,
  length: number,
  rngFn: () => number = seededRng(stringSeed(`color-seq:${phoneCount}:${length}`)),
): ColorSequenceStep[] {
  const sequence: ColorSequenceStep[] = [];
  for (let i = 0; i < length; i++) {
    const phoneIndex = Math.floor(rngFn() * phoneCount);
    const color = GRID_COLORS[phoneIndex % GRID_COLORS.length];
    sequence.push({ phoneIndex, color });
  }
  return sequence;
}

export interface ColorSequencePlayerResult {
  playerId: string;
  /** Taps in order — each entry is the phone index tapped. */
  taps: number[];
  /** The correct sequence for comparison. */
  correctSequence: ColorSequenceStep[];
  /** Time to complete from sequence shown (ms). */
  completionTimeMs: number;
  /** Whether the player submitted their answer. */
  submitted: boolean;
}

/**
 * Evaluate correctness of a player's color sequence taps.
 *
 * @returns Number of errors (wrong taps).
 */
export function countSequenceErrors(
  taps: number[],
  correct: ColorSequenceStep[],
): number {
  let errors = 0;
  for (let i = 0; i < correct.length; i++) {
    if (i >= taps.length || taps[i] !== correct[i].phoneIndex) {
      errors++;
    }
  }
  return errors;
}

/**
 * Score a Mode 2 (Color Sequence) round.
 *
 * Points breakdown:
 *   - Perfect sequence (0 errors): +500
 *   - Per correct tap:              +20
 *   - Per error:                    -30
 *   - Fastest completion bonus:    +200
 *   - Second fastest:              +100
 *
 * @param results All player results for the round.
 * @returns Map of playerId → points earned.
 */
export function scoreColorSequenceRound(
  results: ColorSequencePlayerResult[],
): Map<string, number> {
  const scores = new Map<string, number>();
  if (results.length === 0) return scores;

  for (const r of results) {
    const errors = countSequenceErrors(r.taps, r.correctSequence);
    const correctCount = r.correctSequence.length - errors;
    let points = correctCount * 20 - errors * 30;
    if (errors === 0 && r.submitted) points += 500;
    scores.set(r.playerId, Math.max(0, points));
  }

  // Completion order bonus (only submitted, sorted by time)
  const submitted = results
    .filter((r) => r.submitted)
    .sort((a, b) => a.completionTimeMs - b.completionTimeMs);

  const bonuses = [200, 100];
  for (let i = 0; i < submitted.length && i < bonuses.length; i++) {
    const prev = scores.get(submitted[i].playerId) ?? 0;
    scores.set(submitted[i].playerId, prev + bonuses[i]);
  }

  return scores;
}

// ── Player grouping for rounds ───────────────────────────────────────────────

/**
 * Split player IDs into groups for concurrent play.
 *
 * @param playerIds       All active player IDs.
 * @param concurrentCount How many players play simultaneously.
 * @returns Array of groups, where each group is an array of player IDs.
 */
export function buildPlayerGroups(
  playerIds: string[],
  concurrentCount: number,
): string[][] {
  const groups: string[][] = [];
  for (let i = 0; i < playerIds.length; i += concurrentCount) {
    groups.push(playerIds.slice(i, i + concurrentCount));
  }
  return groups;
}

// ── Grid layout patterns ─────────────────────────────────────────────────────

export interface GridLayout {
  /** Number of columns in the grid. */
  cols: number;
  /** Number of rows in the grid. */
  rows: number;
}

/**
 * Determine the optimal grid layout (rows × cols) for a given number of phones.
 *
 * Acceptable patterns for every player count:
 *   2 → 2×1    3 → 3×1     4 → 2×2     5 → 3×2 (one empty)
 *   6 → 3×2    7 → 4×2     8 → 4×2     9 → 3×3
 *  10 → 4×3   11 → 4×3    12 → 4×3    13 → 4×4
 *  14 → 4×4   15 → 4×4    16 → 4×4    17–20 → 5×4
 *  21–25 → 5×5  26–30 → 6×5  31–32 → 8×4
 */
export function getGridLayout(phoneCount: number): GridLayout {
  if (phoneCount <= 2) return { cols: 2, rows: 1 };
  if (phoneCount <= 3) return { cols: 3, rows: 1 };
  if (phoneCount <= 4) return { cols: 2, rows: 2 };
  if (phoneCount <= 6) return { cols: 3, rows: 2 };
  if (phoneCount <= 8) return { cols: 4, rows: 2 };
  if (phoneCount <= 9) return { cols: 3, rows: 3 };
  if (phoneCount <= 12) return { cols: 4, rows: 3 };
  if (phoneCount <= 16) return { cols: 4, rows: 4 };
  if (phoneCount <= 20) return { cols: 5, rows: 4 };
  if (phoneCount <= 25) return { cols: 5, rows: 5 };
  if (phoneCount <= 30) return { cols: 6, rows: 5 };
  return { cols: 8, rows: 4 };
}
