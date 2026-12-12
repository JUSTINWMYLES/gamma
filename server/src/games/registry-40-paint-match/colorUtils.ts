/**
 * server/src/games/registry-40-paint-match/colorUtils.ts
 *
 * Pure, side-effect-free utilities for the Paint Match game.
 *
 * Responsibilities:
 *   1. Subtractive colour mixing  — blend five paint buckets (red, yellow,
 *      blue, white, black) into an RGB colour using an RYB-cube paint model
 *      (mirrored on the phone by client/app/src/games/shared/paintMix.ts).
 *   2. Perceptual colour distance  — CIE76 deltaE computed in CIELAB space.
 *   3. Scoring and ranking         — convert distance to points; rank players.
 *   4. Target colour generation    — a saturated, mixable target (seeded RNG)
 *      at a minimum distance from previous targets.
 *
 * This module is imported by both the game plugin (server) and the test suite.
 * It has zero dependencies on Colyseus or Node.
 */

import { rankWithTies } from "../../utils/ranking";

// ── Types ────────────────────────────────────────────────────────────────────

/** A paint mix: fractional amounts [0, 1] for each bucket. */
export interface PaintMix {
  red: number;
  yellow: number;
  blue: number;
  white: number;
  black: number;
}

/** An RGB triplet, each channel in [0, 255]. */
export type RGB = [number, number, number];

/** CIELAB triplet: L* [0, 100], a* and b* unbounded but typically [-128, 127]. */
export type Lab = [number, number, number];

/** Result for one player in a round. */
export interface RoundResult {
  playerId: string;
  /** Display name when the colour was locked in (the player may have left since). */
  playerName?: string;
  mixRGB: RGB;
  distance: number; // CIE76 deltaE
  score: number;
  rank: number;
  /** No paint in the mix at all: scores 0 and ranks last. */
  noPaint?: boolean;
}

/** True when a mix has no paint in it (it renders as plain white). */
export function isEmptyMix(mix: PaintMix): boolean {
  return mix.red + mix.yellow + mix.blue + mix.white + mix.black <= 0;
}

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * The CIE76 distance at which a mix earns half marks (500 of 1000).
 *
 * The old curve fell linearly to 0 at ΔE 150, but real misses sit between
 * ΔE 10 and 60, so everyone scored 700-950 and a player who set red, yellow
 * and blue to 50 without looking at the TV averaged 802. The bell-shaped
 * curve below is forgiving at the top (ΔE 5 still reads 95 %), steep through
 * the range where players actually land, and never quite reaches 0.
 */
export const HALF_SCORE_DELTA_E = 22;

/** Maximum score for a perfect (distance = 0) match. */
const PERFECT_SCORE = 1000;

/**
 * Minimum perceptual distance (deltaE) between consecutive target colours
 * so they feel visually distinct.
 */
export const MIN_TARGET_DISTANCE = 30;

/** Maximum random-generation attempts before accepting whatever we got. */
const MAX_GEN_ATTEMPTS = 50;

// ── Subtractive (RYB → RGB) colour mixing ───────────────────────────────────
//
// KEEP IN SYNC with client/app/src/games/shared/paintMix.ts — the phone's live
// preview runs the same maths (the client build can't import server code).
// server/tests/paint-match.test.ts compares the two over thousands of mixes.

/**
 * Convert a PaintMix to an RGB colour.
 *
 * The five paints correspond to the artist's primaries:
 *   red, yellow, blue  — subtractive primaries
 *   white              — lightens (tint)
 *   black              — darkens (shade)
 *
 * Hue comes from Gosset & Chen's trilinear interpolation across an RYB cube,
 * with the red/yellow/blue amounts normalised by the LARGEST of them — so
 * equal yellow and blue land on the green corner, equal red and yellow on
 * orange, and all three together on near-black, the way paint behaves. (The
 * previous version normalised by the sum, which only ever sampled the
 * r+y+b = 1 plane of the cube: yellow + blue came out grey-sage and all three
 * came out tan.) The corners are paint-like colours rather than RGB primaries:
 *
 *   RYB (0,0,0) → (255,255,255) white canvas
 *   RYB (1,0,0) → (230, 30, 40) red
 *   RYB (0,1,0) → (255,220, 20) yellow
 *   RYB (0,0,1) → ( 30, 90,215) blue
 *   RYB (1,1,0) → (255,130,  0) orange
 *   RYB (1,0,1) → (120, 30,140) purple
 *   RYB (0,1,1) → ( 20,160, 70) green
 *   RYB (1,1,1) → ( 40, 30, 40) near-black
 *
 * The largest primary amount is also the pigment strength over the white
 * canvas, so a little paint on its own stays pastel. White then tints by its
 * share of (pigment + white) and black shades by its share of everything.
 */
export function mixToRGB(mix: PaintMix): RGB {
  // Clamp each channel to [0, 1]
  const r = clamp01(mix.red);
  const y = clamp01(mix.yellow);
  const b = clamp01(mix.blue);
  const w = clamp01(mix.white);
  const k = clamp01(mix.black);

  const pigment = Math.max(r, y, b);
  if (pigment + w + k === 0) return [255, 255, 255];

  let baseR = 255;
  let baseG = 255;
  let baseB = 255;
  if (pigment > 0) {
    const rn = r / pigment;
    const yn = y / pigment;
    const bn = b / pigment;
    baseR = lerp(255, cubicInterp(rn, yn, bn, RYB_CUBE_R), pigment);
    baseG = lerp(255, cubicInterp(rn, yn, bn, RYB_CUBE_G), pigment);
    baseB = lerp(255, cubicInterp(rn, yn, bn, RYB_CUBE_B), pigment);
  }

  const whiteWeight = pigment + w > 0 ? w / (pigment + w) : 0;
  const blackWeight = k / (pigment + w + k);

  return [
    clamp255(lerp(lerp(baseR, 255, whiteWeight), 0, blackWeight)),
    clamp255(lerp(lerp(baseG, 255, whiteWeight), 0, blackWeight)),
    clamp255(lerp(lerp(baseB, 255, whiteWeight), 0, blackWeight)),
  ];
}

/**
 * RYB cube corner values for each RGB output channel.
 * Index order: [R0Y0B0, R1Y0B0, R0Y1B0, R1Y1B0, R0Y0B1, R1Y0B1, R0Y1B1, R1Y1B1]
 *              [white,  red,    yellow, orange, blue,   purple, green,  black]
 */
const RYB_CUBE_R = [255, 230, 255, 255, 30, 120, 20, 40];
const RYB_CUBE_G = [255, 30, 220, 130, 90, 30, 160, 30];
const RYB_CUBE_B = [255, 40, 20, 0, 215, 140, 70, 40];

/** Trilinear interpolation inside a unit cube. */
function cubicInterp(r: number, y: number, b: number, corners: number[]): number {
  // corners indexed as [RYB] binary: 000, 100, 010, 110, 001, 101, 011, 111
  const c000 = corners[0];
  const c100 = corners[1];
  const c010 = corners[2];
  const c110 = corners[3];
  const c001 = corners[4];
  const c101 = corners[5];
  const c011 = corners[6];
  const c111 = corners[7];

  // Interpolate along R
  const c00 = c000 * (1 - r) + c100 * r;
  const c01 = c001 * (1 - r) + c101 * r;
  const c10 = c010 * (1 - r) + c110 * r;
  const c11 = c011 * (1 - r) + c111 * r;

  // Interpolate along Y
  const c0 = c00 * (1 - y) + c10 * y;
  const c1 = c01 * (1 - y) + c11 * y;

  // Interpolate along B
  return c0 * (1 - b) + c1 * b;
}

// ── CIE76 deltaE in CIELAB ──────────────────────────────────────────────────

/**
 * Compute perceptual colour distance between two RGB colours.
 * Uses CIE76 deltaE: Euclidean distance in CIELAB space.
 *
 * Returns a non-negative number. Typical range:
 *   0       = identical colours
 *   1–2     = not perceptible by most
 *   2–10    = noticeable if closely compared
 *   10–50   = clearly different
 *   50+     = very different colours
 */
export function deltaE(a: RGB, b: RGB): number {
  const labA = rgbToLab(a);
  const labB = rgbToLab(b);
  const dL = labA[0] - labB[0];
  const da = labA[1] - labB[1];
  const db = labA[2] - labB[2];
  return Math.sqrt(dL * dL + da * da + db * db);
}

/**
 * Convert sRGB [0, 255] to CIELAB.
 * Pipeline: sRGB → linear RGB → XYZ (D65) → CIELAB.
 */
export function rgbToLab(rgb: RGB): Lab {
  // sRGB → linear
  let r = rgb[0] / 255;
  let g = rgb[1] / 255;
  let b = rgb[2] / 255;

  r = r > 0.04045 ? Math.pow((r + 0.055) / 1.055, 2.4) : r / 12.92;
  g = g > 0.04045 ? Math.pow((g + 0.055) / 1.055, 2.4) : g / 12.92;
  b = b > 0.04045 ? Math.pow((b + 0.055) / 1.055, 2.4) : b / 12.92;

  // Linear RGB → XYZ (D65 reference white)
  let x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
  let y = (r * 0.2126729 + g * 0.7151522 + b * 0.0721750) / 1.0;
  let z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883;

  // XYZ → CIELAB
  const epsilon = 0.008856;
  const kappa = 903.3;

  x = x > epsilon ? Math.cbrt(x) : (kappa * x + 16) / 116;
  y = y > epsilon ? Math.cbrt(y) : (kappa * y + 16) / 116;
  z = z > epsilon ? Math.cbrt(z) : (kappa * z + 16) / 116;

  const L = 116 * y - 16;
  const a = 500 * (x - y);
  const bStar = 200 * (y - z);

  return [L, a, bStar];
}

// ── Scoring ──────────────────────────────────────────────────────────────────

/**
 * Compute a score from 0–1000 based on the deltaE distance:
 * 1000 / (1 + (ΔE / HALF_SCORE_DELTA_E)²). A perfect match gives 1000,
 * ΔE 5 about 950, ΔE 22 exactly 500 and ΔE 60 about 120 — the phones and TV
 * show it as "% match" (score / 10).
 */
export function computeScore(distance: number): number {
  if (!Number.isFinite(distance)) return 0;
  const ratio = Math.max(0, distance) / HALF_SCORE_DELTA_E;
  return Math.round(PERFECT_SCORE / (1 + ratio * ratio));
}

// ── Ranking ──────────────────────────────────────────────────────────────────

/**
 * Rank an array of RoundResults by distance (ascending — closest first) using
 * standard-competition ranking: players with equal distance share a rank and
 * the next rank skips by the count of ties. Ties are broken by higher score
 * for display order (which is effectively the same ordering). Returns a new
 * best-first array; assigns `rank` starting from 1.
 *
 * Previously assigned strict distinct ranks (`i + 1`) so tied players got fake
 * 1st/2nd trophies (S9).
 */
export function rankResults(results: RoundResult[]): RoundResult[] {
  // Pre-sort in place by distance (asc) then score (desc) so equal-distance
  // ties keep the higher-scoring player first; rankWithTies' stable index
  // tiebreak preserves that order and assigns shared ranks (S9).
  // A no-paint entry ranks last whatever its distance from the target.
  const key = (r: RoundResult) => (r.noPaint ? Number.POSITIVE_INFINITY : r.distance);
  results.sort((a, b) => key(a) - key(b) || b.score - a.score);
  const slots = rankWithTies(results, key, { ascending: true });
  for (const slot of slots) slot.item.rank = slot.rank;
  return results;
}

// ── Target colour generation ─────────────────────────────────────────────────

const PRIMARIES = ["red", "yellow", "blue"] as const;

/** Round to the phone sliders' 1 % steps so every target is exactly mixable. */
function toSliderStep(v: number): number {
  return Math.round(clamp01(v) * 100) / 100;
}

/**
 * Build the secret paint mix behind a round's target colour.
 *
 * C8: targets are mixed, not picked as raw RGB, so every one is reachable
 * with the five paints (exactly: amounts sit on the sliders' 1 % steps).
 *
 * P1: the old generator drew red, yellow and blue uniformly from 0..1, so
 * most targets were muddy beige, khaki or grey (average Lab chroma 32, a
 * quarter near-grey) and a lazy 50/50/50 mix scored well. A target is now
 * one dominant primary (70-100 %), a second at up to 90 % of it, a third at
 * most a 12 % dash, and white (30 % of rounds) or black (25 %) only some of
 * the time — clear, saturated colours a player can read and reason about.
 */
export function randomTargetMix(rng: () => number): PaintMix {
  const mix: PaintMix = { red: 0, yellow: 0, blue: 0, white: 0, black: 0 };
  const dominant = Math.min(2, Math.floor(rng() * 3));
  const second = (dominant + 1 + Math.min(1, Math.floor(rng() * 2))) % 3;
  const third = 3 - dominant - second;

  const lead = 0.7 + rng() * 0.3;
  mix[PRIMARIES[dominant]] = lead;
  mix[PRIMARIES[second]] = rng() * 0.9 * lead;
  mix[PRIMARIES[third]] = rng() < 0.5 ? 0 : rng() * 0.12;

  const shade = rng();
  if (shade < 0.3) mix.white = 0.1 + rng() * 0.7;
  else if (shade < 0.55) mix.black = 0.05 + rng() * 0.3;

  return {
    red: toSliderStep(mix.red),
    yellow: toSliderStep(mix.yellow),
    blue: toSliderStep(mix.blue),
    white: toSliderStep(mix.white),
    black: toSliderStep(mix.black),
  };
}

/** A round's target: the secret mix (server-only) and the colour it makes. */
export interface Target {
  mix: PaintMix;
  rgb: RGB;
}

/**
 * Generate a target that is at least MIN_TARGET_DISTANCE (in deltaE) from
 * every colour in `previousTargets`. If the attempts run out, returns the
 * candidate farthest from them.
 */
export function generateTarget(previousTargets: RGB[], rng: () => number): Target {
  const candidate = (): Target => {
    const mix = randomTargetMix(rng);
    return { mix, rgb: mixToRGB(mix) };
  };

  let best = candidate();
  if (previousTargets.length === 0) return best;
  let bestMinDist = minDistanceToPrevious(best.rgb, previousTargets);
  if (bestMinDist >= MIN_TARGET_DISTANCE) return best;

  for (let i = 0; i < MAX_GEN_ATTEMPTS; i++) {
    const next = candidate();
    const minDist = minDistanceToPrevious(next.rgb, previousTargets);
    if (minDist >= MIN_TARGET_DISTANCE) return next;
    if (minDist > bestMinDist) {
      best = next;
      bestMinDist = minDist;
    }
  }
  return best;
}

/** The target colour only (see generateTarget). */
export function generateTargetColor(previousTargets: RGB[], rng: () => number): RGB {
  return generateTarget(previousTargets, rng).rgb;
}

/** Return the minimum deltaE from `color` to any colour in `targets`. */
function minDistanceToPrevious(color: RGB, targets: RGB[]): number {
  if (targets.length === 0) return Infinity;
  let min = Infinity;
  for (const t of targets) {
    const d = deltaE(color, t);
    if (d < min) min = d;
  }
  return min;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// M1/S55: clamp functions must not propagate NaN — `Math.max(0, Math.min(1,
// NaN))` is NaN. A poisoned mix component used to permanently corrupt scores;
// treat non-finite input as the neutral value instead.
function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function clamp255(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clamp01(t);
}
