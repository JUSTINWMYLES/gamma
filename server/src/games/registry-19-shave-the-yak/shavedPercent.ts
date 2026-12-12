/**
 * server/src/games/registry-19-shave-the-yak/shavedPercent.ts
 *
 * Pure, side-effect-free utilities for computing the percentage of a yak
 * that has been shaved, plus rank assignment.
 *
 * The yak's "fur" is modelled as a flat bit-array (Uint8Array) representing
 * a W×H pixel mask.  A cell value of 1 means fur is still present; 0 means
 * shaved.  A swipe is a line segment; every cell whose centre lies within
 * SHAVE_RADIUS pixels of the segment is shaved.
 *
 * This module is imported by both the game plugin (server) and the test suite.
 * It has zero dependencies on Colyseus or Node.
 *
 * It is also the one place the game's rules live: rank thresholds, points per
 * percent and the combo multiplier. The server sends them to the phones and
 * the TV (`yak_round_start.rules`, `rank` / `multiplier` in every update), so
 * the clients never keep their own copy.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface Point { x: number; y: number; }

export interface YakMask {
  width: number;
  height: number;
  /** 1 = fur present, 0 = shaved.  Length = width * height. */
  cells: Uint8Array;
  /** Total number of cells that started as fur (computed once at creation). */
  totalFurCells: number;
}

/** Result of computing the final round outcome for one player. */
export interface RoundResult {
  playerId: string;
  shavedPercent: number;  // 0–100, rounded to 2 dp
  hits: number;
  misses: number;
  comboMax: number;
  score: number;
}

/** One rung of the rank ladder: `rank` from `min` % shaved upward. */
export interface RankThreshold {
  rank: Rank;
  min: number;
}

// ── Constants ────────────────────────────────────────────────────────────────

/** Half-width of the shave brush in mask pixels. */
export const SHAVE_RADIUS = 8;

/** Points per percentage point of fur shaved. */
export const POINTS_PER_PERCENT = 10;

/**
 * Combo (P2). Shaving without slipping off the yak builds a streak: every
 * COMBO_STEP_PERCENT of the yak shaved in a row adds one combo level, up to
 * COMBO_MAX_LEVEL. Fur shaved at level L earns × (1 + L · COMBO_BONUS_PER_LEVEL)
 * — ×1.00 up to ×1.05. A slip off the yak resets the streak.
 *
 * The streak is measured in fur shaved, not in strokes, so the way you swipe
 * doesn't matter: one long scrub builds the combo exactly as fast as ten
 * flicks that shave the same fur, and a player who shaved more (without
 * slipping more) always scores more.
 */
export const COMBO_STEP_PERCENT = 2;
export const COMBO_MAX_LEVEL = 5;
export const COMBO_BONUS_PER_LEVEL = 0.01;

function roundPercent(rawPercent: number): number {
  return Math.round(Math.min(100, Math.max(0, rawPercent)) * 100) / 100;
}

// ── Mask creation ────────────────────────────────────────────────────────────

/**
 * Build a rectangular fur mask from a 1-bit RLE-encoded string.
 *
 * The shape string encodes run-lengths of alternating 0/1 values starting
 * from 0 (no-fur / transparent background) then 1 (fur).
 *
 * Example:  "5,3,2,1"  →  00000,111,00,1  →  [ 0,0,0,0,0, 1,1,1, 0,0, 1 ]
 *
 * If shapeRle is omitted an ellipse inscribed in the bounding box is used
 * as the default yak silhouette.
 */
export function createYakMask(width: number, height: number, shapeRle?: string): YakMask {
  const cells = new Uint8Array(width * height);

  if (shapeRle) {
    // Decode RLE
    const runs = shapeRle.split(",").map(Number);
    let bit = 0; // starts at 0
    let idx = 0;
    for (const run of runs) {
      for (let r = 0; r < run && idx < cells.length; r++, idx++) {
        cells[idx] = bit;
      }
      bit ^= 1;
    }
  } else {
    // Default: filled ellipse
    const cx = width / 2;
    const cy = height / 2;
    const rx = width / 2;
    const ry = height / 2;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dx = (x + 0.5 - cx) / rx;
        const dy = (y + 0.5 - cy) / ry;
        cells[y * width + x] = dx * dx + dy * dy <= 1 ? 1 : 0;
      }
    }
  }

  let totalFurCells = 0;
  for (let i = 0; i < cells.length; i++) {
    totalFurCells += cells[i];
  }
  return { width, height, cells, totalFurCells };
}

/**
 * A mask that is fur everywhere. The phone renders fur over the WHOLE UV
 * texture of each fur shell (sphere UVs cover the full rectangle), so the
 * game uses full masks to keep the server's model identical to what players
 * can see and shave (G19-3) — the inscribed-ellipse default left the corners
 * shaveable on the phone but worth nothing on the server.
 */
export function createFullMask(width: number, height: number): YakMask {
  const cells = new Uint8Array(width * height).fill(1);
  return { width, height, cells, totalFurCells: cells.length };
}

// ── Shave application ────────────────────────────────────────────────────────

/**
 * Apply a swipe stroke to the mask.
 * Shaves every fur cell whose centre is within SHAVE_RADIUS of the
 * line segment (from → to).
 *
 * Returns the number of NEW cells shaved (cells that flipped from 1→0) or,
 * when `weights` is given (one per cell, see furWeights.ts), the sum of the
 * new cells' weights.
 */
export function applySwipe(
  mask: YakMask,
  from: Point,
  to: Point,
  radius = SHAVE_RADIUS,
  weights?: ArrayLike<number>,
): number {
  const { width, height, cells } = mask;
  let newlyShaved = 0;

  // Bounding box of the stroke + radius (clamped to mask bounds)
  const minX = Math.max(0, Math.floor(Math.min(from.x, to.x) - radius));
  const maxX = Math.min(width - 1,  Math.ceil(Math.max(from.x, to.x) + radius));
  const minY = Math.max(0, Math.floor(Math.min(from.y, to.y) - radius));
  const maxY = Math.min(height - 1, Math.ceil(Math.max(from.y, to.y) + radius));

  const r2 = radius * radius;

  // Segment direction
  const sdx = to.x - from.x;
  const sdy = to.y - from.y;
  const segLen2 = sdx * sdx + sdy * sdy;

  // Perf: a diagonal stroke's bounding box is mostly cells far from the
  // stroke (a 150 px diagonal is ~15k cells for ~3k that can be hit), and a
  // modified client could send 31 such segments per message. Each row only
  // scans the x-range the stroke can reach in that row: the closest point
  // P(t) of a hit cell has |P.y - cy| <= r and |P.x - cx| <= r. The range is
  // computed with r + 1 so floating-point error can never drop a cell the
  // exact test below would accept — results are bit-identical.
  const reach = radius + 1;

  for (let py = minY; py <= maxY; py++) {
    let rowMinX = minX;
    let rowMaxX = maxX;
    if (segLen2 !== 0) {
      const cy = py + 0.5;
      let tA = 0;
      let tB = 1;
      if (sdy === 0) {
        if (Math.abs(cy - from.y) > reach) continue;
      } else {
        tA = (cy - reach - from.y) / sdy;
        tB = (cy + reach - from.y) / sdy;
        if (tA > tB) {
          const swap = tA;
          tA = tB;
          tB = swap;
        }
        if (tA < 0) tA = 0;
        if (tB > 1) tB = 1;
        if (tA > tB) continue;
      }
      const xA = from.x + tA * sdx;
      const xB = from.x + tB * sdx;
      rowMinX = Math.max(minX, Math.floor(Math.min(xA, xB) - reach - 0.5));
      rowMaxX = Math.min(maxX, Math.ceil(Math.max(xA, xB) + reach - 0.5));
    }
    for (let px = rowMinX; px <= rowMaxX; px++) {
      const idx = py * width + px;
      if (cells[idx] === 0) continue; // already shaved

      // Point-to-segment squared distance
      const cx = px + 0.5;
      const cy = py + 0.5;

      let dist2: number;
      if (segLen2 === 0) {
        // Degenerate: from === to — treat as a point tap
        const dx = cx - from.x;
        const dy = cy - from.y;
        dist2 = dx * dx + dy * dy;
      } else {
        const t = Math.max(0, Math.min(1, ((cx - from.x) * sdx + (cy - from.y) * sdy) / segLen2));
        const projX = from.x + t * sdx;
        const projY = from.y + t * sdy;
        const ex = cx - projX;
        const ey = cy - projY;
        dist2 = ex * ex + ey * ey;
      }

      if (dist2 <= r2) {
        cells[idx] = 0;
        newlyShaved += weights ? weights[idx] : 1;
      }
    }
  }

  return newlyShaved;
}

// ── Percentage calculation ───────────────────────────────────────────────────

/**
 * Shaved share as a percentage (0–100, 2 dp). Works on cell counts or on
 * summed cell weights alike.
 */
export function computeShavedPercentFromCounts(totalFurCells: number, shavedCells: number): number {
  if (totalFurCells <= 0) return 0;
  const clampedShavedCells = Math.min(totalFurCells, Math.max(0, shavedCells));
  return roundPercent((clampedShavedCells / totalFurCells) * 100);
}

/**
 * Compute the current shaved percentage of the mask.
 *
 * shavedPercent = (totalFurCells - remainingFurCells) / totalFurCells * 100
 *
 * Returns 0 when totalFurCells is 0 (edge case: empty mask).
 * Result is clamped to [0, 100] and rounded to 2 decimal places.
 */
export function computeShavedPercent(mask: YakMask): number {
  if (mask.totalFurCells === 0) return 0;

  let remainingFurCells = 0;
  for (let i = 0; i < mask.cells.length; i++) {
    remainingFurCells += mask.cells[i];
  }

  return computeShavedPercentFromCounts(mask.totalFurCells, mask.totalFurCells - remainingFurCells);
}

// ── Rank assignment ──────────────────────────────────────────────────────────

export type Rank = "S" | "A" | "B" | "C" | "D";

/**
 * The rank ladder, best first. The only copy: the phone's rank ticks and the
 * TV's badges come from the server. A perfect shave reads 100 % now that
 * buried fur doesn't count (furWeights.ts), so S is reachable.
 */
export const RANK_THRESHOLDS: readonly RankThreshold[] = [
  { rank: "S", min: 90 },
  { rank: "A", min: 70 },
  { rank: "B", min: 50 },
  { rank: "C", min: 25 },
  { rank: "D", min: 0 },
];

/** Map a shaved % to a letter rank. */
export function assignRank(shavedPercent: number): Rank {
  for (const t of RANK_THRESHOLDS) if (shavedPercent >= t.min) return t.rank;
  return "D";
}

// ── Score computation ────────────────────────────────────────────────────────

/** Combo level reached after shaving `streakPercent` without slipping off. */
export function comboLevel(streakPercent: number): number {
  if (!(streakPercent > 0)) return 0;
  return Math.min(COMBO_MAX_LEVEL, Math.floor(streakPercent / COMBO_STEP_PERCENT));
}

/** Score multiplier at a combo level (×1.00 … ×1.05). */
export function comboMultiplier(level: number): number {
  const l = Math.max(0, Math.min(COMBO_MAX_LEVEL, Math.floor(level)));
  return Math.round((1 + l * COMBO_BONUS_PER_LEVEL) * 100) / 100;
}

/** ∫₀ˢ comboLevel(t) dt — the combo level integrated over a streak. */
function streakLevelArea(s: number): number {
  if (!(s > 0)) return 0;
  const capAt = COMBO_MAX_LEVEL * COMBO_STEP_PERCENT;
  const t = Math.min(s, capAt);
  const k = Math.min(COMBO_MAX_LEVEL, Math.floor(t / COMBO_STEP_PERCENT));
  // Full steps below level k, the partial step at level k, then the cap.
  return (
    COMBO_STEP_PERCENT * ((k * (k - 1)) / 2) +
    k * (t - k * COMBO_STEP_PERCENT) +
    COMBO_MAX_LEVEL * Math.max(0, s - capAt)
  );
}

/**
 * Bonus points for extending a clean streak from `fromPercent` to
 * `toPercent`: each bit of fur earns its share at the combo level it was
 * shaved at. Exact (integrated), so it doesn't depend on how the swipes were
 * batched into messages.
 */
export function streakBonusPoints(fromPercent: number, toPercent: number): number {
  if (!(toPercent > fromPercent)) return 0;
  return POINTS_PER_PERCENT * COMBO_BONUS_PER_LEVEL * (streakLevelArea(toPercent) - streakLevelArea(fromPercent));
}

/**
 * The round's score.
 *
 *   score = round(shavedPercent · POINTS_PER_PERCENT + comboBonusPoints)
 *
 * The combo bonus is at most 5 % on top, so the score is mainly "how much
 * fur" (P2). Always a non-negative integer.
 */
export function computeScore(shavedPercent: number, comboBonusPoints = 0): number {
  const base = shavedPercent * POINTS_PER_PERCENT;
  return Math.round(Math.max(0, base + Math.max(0, comboBonusPoints)));
}

/**
 * Build the full RoundResult for a player given their mask and stats.
 */
export function buildRoundResult(
  playerId: string,
  mask: YakMask,
  hits: number,
  misses: number,
  comboMax: number,
  comboBonusPoints = 0,
): RoundResult {
  const shavedPercent = computeShavedPercent(mask);
  const score = computeScore(shavedPercent, comboBonusPoints);
  return { playerId, shavedPercent, hits, misses, comboMax, score };
}

// ── Leaderboard sorting ──────────────────────────────────────────────────────

/**
 * Sort an array of RoundResults from highest to lowest score.
 * Mutates the input array in-place and also returns it.
 */
export function rankLeaderboard(results: RoundResult[]): RoundResult[] {
  return results.sort((a, b) => b.score - a.score || b.shavedPercent - a.shavedPercent);
}
