/**
 * server/src/games/registry-10-grid-tap-colors/gridTapLogic.ts
 *
 * Pure logic helpers for the "Grid Tap Colors" game.
 * Extracted for unit testing — no Colyseus/room dependencies.
 */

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
  /** Colour of this phone's placement tile (its lane colour head-to-head). */
  color: GridColor;
  /** Which player group this phone belongs to (0-indexed). */
  groupIndex: number;
  /**
   * Where the phone lies on the floor (0-based, top-left first). Numbers run
   * in reading order, so phone N is the Nth spot left-to-right, top-to-bottom
   * — but a lane's last row may end early, leaving a gap (see planLaneGrid).
   */
  row: number;
  col: number;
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
  const plan = planLaneGrid(phoneIds.length, groupCount);
  return phoneIds.map((phoneId, idx) => {
    const cell = plan.cells[idx];
    const groupIndex = cell.lane;
    return {
      phoneId,
      displayNumber: idx + 1,
      color: groupCount > 1
        ? LANE_COLORS[groupIndex % LANE_COLORS.length]
        : GRID_COLORS[idx % GRID_COLORS.length],
      groupIndex,
      row: cell.row,
      col: cell.col,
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

// ── Speed Tap ─────────────────────────────────────────────────────────────────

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

// ── Scoring: place points + three category prizes (P8) ─────────────────────

/**
 * Place points, best first. Everyone who landed at least one tap is ranked:
 * finishers by their own (server-observed) completion time, then the runs
 * that hit the 20 s cap by how many taps they landed. Places past the table
 * keep earning the last entry, so nobody who played ends a round on 0.
 */
export const RANK_POINTS: readonly number[] = [100, 80, 65, 50, 40, 30, 25, 20, 15, 10];

/** Bonus for each of the three category prizes (ties each get it). */
export const CATEGORY_BONUS = 50;

/** The three ways to win a round. */
export type SpeedTapCategory = "fastest_run" | "best_average" | "fastest_press";

export const SPEED_TAP_CATEGORIES: readonly SpeedTapCategory[] = [
  "fastest_run",
  "best_average",
  "fastest_press",
];

export interface CategoryWinner {
  category: SpeedTapCategory;
  playerId: string;
  /** The winning value: run time, average press or single press (ms). */
  valueMs: number;
}

export interface SpeedTapPlacement {
  playerId: string;
  /** 1-based place (ties share a place); null = no taps, unranked. */
  place: number | null;
  rankPoints: number;
  bonusPoints: number;
  /** rankPoints + bonusPoints. */
  points: number;
}

export interface SpeedTapRoundOutcome {
  /** playerId → points for the round (place points + prizes). */
  scores: Map<string, number>;
  /** Every racer, best place first (unranked last). */
  placements: SpeedTapPlacement[];
  /** One entry per category winner (a tie adds one entry per tied player). */
  categoryWinners: CategoryWinner[];
}

/** Points for a 1-based place. */
export function rankPointsFor(place: number): number {
  if (place < 1) return 0;
  return RANK_POINTS[place - 1] ?? RANK_POINTS[RANK_POINTS.length - 1];
}

/** Sort key: finishers by time, then capped runs by taps landed. */
function compareRuns(a: SpeedTapPlayerResult, b: SpeedTapPlayerResult): number {
  if (a.completed !== b.completed) return a.completed ? -1 : 1;
  if (a.completed) return a.completionTimeMs - b.completionTimeMs;
  return b.tapTimesMs.length - a.tapTimesMs.length;
}

/**
 * Score a Speed Tap round.
 *
 *   - Place points (RANK_POINTS) for everyone who landed a tap.
 *   - +CATEGORY_BONUS for the fastest run, the best average press (both among
 *     finishers) and the quickest single press (any run). Ties share a place
 *     and each tied player gets the full prize.
 */
export function scoreSpeedTapRoundDetailed(results: SpeedTapPlayerResult[]): SpeedTapRoundOutcome {
  const scores = new Map<string, number>();
  const placements: SpeedTapPlacement[] = [];
  const categoryWinners: CategoryWinner[] = [];
  if (results.length === 0) return { scores, placements, categoryWinners };

  const ranked = results.filter((r) => r.tapTimesMs.length > 0).sort(compareRuns);
  const placeOf = new Map<string, number>();
  ranked.forEach((r, i) => {
    const prev = ranked[i - 1];
    const place = prev && compareRuns(prev, r) === 0 ? placeOf.get(prev.playerId)! : i + 1;
    placeOf.set(r.playerId, place);
  });

  const bonus = new Map<string, number>();
  const award = (
    category: SpeedTapCategory,
    candidates: SpeedTapPlayerResult[],
    metric: (r: SpeedTapPlayerResult) => number | null,
  ) => {
    let best: number | null = null;
    for (const c of candidates) {
      const v = metric(c);
      if (v !== null && (best === null || v < best)) best = v;
    }
    if (best === null) return;
    for (const c of candidates) {
      if (metric(c) !== best) continue;
      categoryWinners.push({ category, playerId: c.playerId, valueMs: best });
      bonus.set(c.playerId, (bonus.get(c.playerId) ?? 0) + CATEGORY_BONUS);
    }
  };
  const finishers = results.filter((r) => r.completed && r.tapTimesMs.length > 0);
  award("fastest_run", finishers, (r) => r.completionTimeMs);
  award("best_average", finishers, (r) => getSpeedTapMetrics(r).averageTapTimeMs);
  award("fastest_press", results.filter((r) => r.tapTimesMs.length > 0), (r) => getSpeedTapMetrics(r).fastestTapTimeMs);

  for (const r of results) {
    const place = placeOf.get(r.playerId) ?? null;
    const rankPoints = place === null ? 0 : rankPointsFor(place);
    const bonusPoints = bonus.get(r.playerId) ?? 0;
    scores.set(r.playerId, rankPoints + bonusPoints);
    placements.push({ playerId: r.playerId, place, rankPoints, bonusPoints, points: rankPoints + bonusPoints });
  }
  placements.sort((a, b) => (a.place ?? Infinity) - (b.place ?? Infinity) || b.points - a.points);

  return { scores, placements, categoryWinners };
}

/** playerId → points for the round (see scoreSpeedTapRoundDetailed). */
export function scoreSpeedTapRound(results: SpeedTapPlayerResult[]): Map<string, number> {
  return scoreSpeedTapRoundDetailed(results).scores;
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

// ── Lane-aware grid (head-to-head) ───────────────────────────────────────────

/** A lane's band of whole rows (inclusive). */
export interface GridLaneBand {
  lane: number;
  rowStart: number;
  rowEnd: number;
}

/** The grid the clients draw: size plus (head-to-head) each lane's rows. */
export interface LaneGridLayout extends GridLayout {
  /** One band per lane; a single band covering the grid in solo play. */
  lanes: GridLaneBand[];
}

export interface GridCellPlan {
  row: number;
  col: number;
  lane: number;
}

export interface LaneGridPlan extends LaneGridLayout {
  /** Cell of phone i (displayNumber i + 1), in reading order. */
  cells: GridCellPlan[];
}

/**
 * Head-to-head row width by the size of the biggest lane. Each lane gets
 * whole rows of this width, so no row is shared by two racers:
 *   4 → 4 wide (8 players: 4×2, 16 players: 4×4 — one row per lane)
 *   5 → 5 wide (9–10 players: 5×2)
 *   6 → 3 wide (11–12 players: 3×4, each lane a 3×2 block)
 *   7–8 → 4 wide (13–15 players: 4×4, each lane two rows)
 */
const LANE_ROW_WIDTH: Record<number, number> = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 3, 7: 4, 8: 4 };

/** Phones per lane, as assignPhones splits them: the first lanes take ceil(n / lanes). */
export function laneSizes(phoneCount: number, laneCount: number): number[] {
  const lanes = Math.max(1, Math.floor(laneCount));
  const per = Math.ceil(phoneCount / lanes);
  const sizes: number[] = [];
  for (let i = 0; i < lanes; i++) {
    const n = Math.max(0, Math.min(per, phoneCount - i * per));
    if (n > 0) sizes.push(n);
  }
  return sizes;
}

/**
 * Where every phone goes, lane-aware.
 *
 * Solo (one lane): the classic `getGridLayout` grid, filled in reading order.
 *
 * Head-to-head: every lane is a clean band of whole rows — lane 0 on top,
 * then lane 1, … — so each racer works their own block of the floor and the
 * TV can draw a box round it. Within a lane phones run in reading order and
 * the lane's last row may end early (a gap on the floor). Because lanes are
 * stacked by rows, display numbers still run in reading order across the
 * whole grid, and each lane is one run of numbers ("phones 8–14").
 */
export function planLaneGrid(phoneCount: number, laneCount: number): LaneGridPlan {
  const n = Math.max(0, Math.floor(phoneCount));
  if (laneCount <= 1 || n === 0) {
    const { cols, rows } = getGridLayout(n);
    return {
      cols,
      rows,
      lanes: [{ lane: 0, rowStart: 0, rowEnd: rows - 1 }],
      cells: Array.from({ length: n }, (_, i) => ({ row: Math.floor(i / cols), col: i % cols, lane: 0 })),
    };
  }

  const sizes = laneSizes(n, laneCount);
  const biggest = Math.max(...sizes);
  const cols = laneCount >= 4
    ? biggest // four lanes: one row each (16 players → 4×4)
    : LANE_ROW_WIDTH[biggest] ?? Math.ceil(biggest / 2);
  const cells: GridCellPlan[] = [];
  const lanes: GridLaneBand[] = [];
  let row = 0;
  sizes.forEach((size, lane) => {
    for (let k = 0; k < size; k++) {
      cells.push({ row: row + Math.floor(k / cols), col: k % cols, lane });
    }
    const height = Math.ceil(size / cols);
    lanes.push({ lane, rowStart: row, rowEnd: row + height - 1 });
    row += height;
  });
  return { cols, rows: row, lanes, cells };
}

/** The layout payload for clients (`gridLayout` in grid_setup and friends). */
export function laneGridLayout(plan: LaneGridPlan): LaneGridLayout {
  return { cols: plan.cols, rows: plan.rows, lanes: plan.lanes.map((b) => ({ ...b })) };
}
