/**
 * Loudness-envelope scoring for Sound Replication (registry-06).
 *
 * The phone measures its take while recording: the RMS loudness of each
 * 40 ms frame (ENVELOPE_HZ = 25 values per second), straight from the mic
 * through a Web Audio analyser. That series is what gets scored — the audio
 * file itself is only kept so the take can be played back. The target's
 * envelope is measured the same way from the real clip (`targets.ts`).
 *
 * How a take is compared (all pure, deterministic, no DSP library):
 *
 *  1. Loudness scale. Both series are turned into dB relative to their own
 *     loudest frame and mapped onto 0–1 over the same dynamic range. The
 *     range is 30 dB, narrowed to what the take actually has above its room
 *     noise (10th-percentile frame + 4 dB, never less than 12 dB) — so a
 *     noisy room compares only the top of both sounds instead of punishing
 *     the take for the hiss.
 *  2. Target segment. The target's loud part (frames ≥ 25 % on that scale)
 *     plus two frames of lead-in and three of tail.
 *  3. Search. Every start position in the take, and nine time-stretches
 *     from 0.67× to 1.5×, is resampled onto the target segment's frames
 *     (this aligns the onset — reaction time doesn't matter — and tolerates
 *     a slightly faster/slower imitation). Each candidate is scored by:
 *       shape   √(Pearson × Ruzicka) between the two curves: Pearson rewards
 *               the same rise/fall pattern, Ruzicka (Σmin/Σmax) the same
 *               amount of sound in the same places. A flat line has no
 *               Pearson correlation, so a steady tone can't score on shape.
 *       timing  1 within ±15 % speed, falling to 0.5 at 1.5× / 0.67×.
 *       clean   how much loud sound the take has OUTSIDE the matched part
 *               (talking, giggling, a long hiss): segment length /
 *               (segment length + extra loudness).
 *       timbre  BRIGHTNESS (log spectral centroid per frame, 0–1 over
 *               100 Hz–8 kHz, measured by the phone alongside loudness):
 *               on the frames where both sounds are loud (within 20 dB of
 *               their peaks), how close the take's brightness is to the
 *               target's, frame by frame (Gaussian, σ = 0.08).
 *     candidate = (0.65 × calibrated(shape) + 0.35 × timbre) × timing ×
 *     clean^0.8, then scaled down when the take's average brightness (over
 *     the frames lined up with the target's loud ones) is far from the whole
 *     target's: ×1 within ±0.055 (≈ ⅓ octave), down to ×0.3 at ±0.11 and
 *     beyond. A clap can't pass for a shout however well its loudness lines
 *     up (it tops out at 30), but scaling rather than clamping keeps better
 *     attempts ranked above worse ones. The best candidate wins.
 *
 * A take without brightness data (an old client) gets a fixed, low timbre
 * credit instead of being trusted. Silence (peak RMS under SILENT_RMS) and
 * takes with no distinct sound (loudest frame < 6 dB above the quiet floor)
 * score 0 outright.
 */

export const ENVELOPE_HZ = 25;
export const FRAME_MS = 1000 / ENVELOPE_HZ;

/** Peak frame RMS below this (≈ −48 dBFS) means nothing was heard. */
export const SILENT_RMS = 0.004;
/** Loudest frame less than this far above the quiet floor = no distinct sound. */
export const FLAT_RANGE_DB = 6;

/** Shortest take worth scoring (frames). */
export const MIN_ENVELOPE_FRAMES = 8;
/** How far the envelope's length may differ from the reported duration (s). */
export const ENVELOPE_LENGTH_SLACK_SECS = 0.5;

const RANGE_DB = 30;
const MIN_RANGE_DB = 12;
const NOISE_PERCENTILE = 0.1;
const NOISE_MARGIN_DB = 4;
const ACTIVE_LEVEL = 0.25;
const PAD_BEFORE = 2;
const PAD_AFTER = 3;
const TOLERANCE_BEFORE = 2;
const TOLERANCE_AFTER = 4;
const EXTRA_FLOOR = 0.25;
const CLEAN_POWER = 0.8;
const STRETCHES = [0.67, 0.74, 0.82, 0.9, 1, 1.1, 1.22, 1.35, 1.5];
const FREE_STRETCH = Math.log(1.15);
const MAX_STRETCH = Math.log(1.5);
const SHAPE_LOW = 0.45;
const SHAPE_HIGH = 0.95;
const SHAPE_POWER = 0.85;

/** Blend of loudness shape and brightness (timbre). */
const SHAPE_WEIGHT = 0.65;
const TIMBRE_WEIGHT = 0.35;
/** Frames count for timbre when within this many dB of their own peak. */
const TIMBRE_LEVEL_DB = 20;
/** Per-frame brightness closeness: exp(−(Δ/σ)²). */
const TIMBRE_SIGMA = 0.08;
/** Average-brightness gap where the cap starts, and where it bottoms out. */
const TIMBRE_CAP_FROM = 0.055;
const TIMBRE_CAP_TO = 0.11;
/** The lowest the factor goes (×100 = the best such a take can score). */
const TIMBRE_CAP_MIN = 0.3;
/** Timbre credit for a take sent without brightness (old clients). */
export const MISSING_TIMBRE_CREDIT = 0.3;

/** Plain-words reason shown with a result ("" = nothing to point out). */
export type TakeHint =
  | ""
  | "silent"
  | "flat"
  | "extra_noise"
  | "too_slow"
  | "too_fast"
  | "too_bright"
  | "too_dark"
  | "shape";

export interface EnvelopeMatch {
  /** 0–100 similarity. */
  score: number;
  /** 0–1: how alike the rise/fall pattern is (calibrated). */
  shape: number;
  /** 0–1: speed penalty (1 = within ±15 %). */
  timing: number;
  /** 0–1: penalty for extra sound outside the match. */
  clean: number;
  /** 0–1: how close the brightness is (null = the take had none). */
  timbre: number | null;
  /** Take's average brightness minus the target's (− = darker). */
  brightnessShift: number;
  hint: TakeHint;
  /** Target loudness over the compared segment (0–1), for drawing. */
  targetCurve: number[];
  /** The matched part of the take on the same frames (0–1), for drawing. */
  takeCurve: number[];
  /** Where the matched part sits in the take (seconds from record start). */
  matchStartSec: number;
  matchEndSec: number;
  /** Take length / target length of the match (>1 = slower). */
  stretch: number;
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

function toDb(v: number): number {
  return 20 * Math.log10(Math.max(v, 1e-5));
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
}

/** Usable dynamic range (dB) of a take: peak minus its noise-gated floor. */
function takeRangeDb(db: number[]): number {
  const peak = Math.max(...db);
  const floor = Math.min(
    Math.max(percentile(db, NOISE_PERCENTILE) + NOISE_MARGIN_DB, peak - RANGE_DB),
    peak - MIN_RANGE_DB,
  );
  return peak - floor;
}

/** dB values → 0–1 over the top `rangeDb` below their own peak. */
function loudness(db: number[], rangeDb: number): number[] {
  const peak = Math.max(...db);
  const floor = peak - rangeDb;
  return db.map((x) => Math.min(1, Math.max(0, (x - floor) / rangeDb)));
}

/** The target's loud part plus padding, and the target frame it starts at. */
function targetSegment(level: number[]): { curve: number[]; from: number } {
  let first = level.findIndex((v) => v >= ACTIVE_LEVEL);
  if (first < 0) first = 0;
  let last = level.length - 1;
  while (last > first && level[last] < ACTIVE_LEVEL) last--;
  const curve: number[] = [];
  for (let i = first - PAD_BEFORE; i <= last + PAD_AFTER; i++) curve.push(level[i] ?? 0);
  return { curve, from: first - PAD_BEFORE };
}

/** 0–1 weight of each frame for timbre: 1 at the peak, 0 at −20 dB or below. */
function timbreWeights(envelope: readonly number[]): number[] {
  const peak = toDb(Math.max(...envelope));
  return envelope.map((v) => Math.max(0, 1 - (peak - toDb(v)) / TIMBRE_LEVEL_DB));
}

/** Factor on the result for an average-brightness gap (1 = no penalty). */
function timbreCap(gap: number): number {
  const x = (Math.abs(gap) - TIMBRE_CAP_FROM) / (TIMBRE_CAP_TO - TIMBRE_CAP_FROM);
  return 1 - (1 - TIMBRE_CAP_MIN) * Math.min(1, Math.max(0, x));
}

/** Brightness of a target and a take, aligned with their envelopes. */
export interface BrightnessPair {
  target: readonly number[];
  /** null = the take came without brightness (scored with a low credit). */
  take: readonly number[] | null;
}

/** Linear resample of `src[start … start+span-1]` onto `n` points (0 outside). */
function resampleWindow(src: number[], start: number, span: number, n: number): number[] {
  const at = (i: number) => (i >= 0 && i < src.length ? src[i] : 0);
  const out = new Array<number>(n);
  for (let k = 0; k < n; k++) {
    const x = start + (n === 1 ? 0 : (k * (span - 1)) / (n - 1));
    const i = Math.floor(x);
    const f = x - i;
    out[k] = at(i) + (at(i + 1) - at(i)) * f;
  }
  return out;
}

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n;
  mb /= n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    sab += x * y;
    saa += x * x;
    sbb += y * y;
  }
  if (saa < 1e-9 || sbb < 1e-9) return 0;
  return sab / Math.sqrt(saa * sbb);
}

function ruzicka(a: number[], b: number[]): number {
  let min = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    min += Math.min(a[i], b[i]);
    max += Math.max(a[i], b[i]);
  }
  return max > 0 ? min / max : 0;
}

function timingFactor(stretch: number): number {
  const off = Math.abs(Math.log(stretch));
  if (off <= FREE_STRETCH) return 1;
  return 1 - 0.5 * Math.min(1, (off - FREE_STRETCH) / (MAX_STRETCH - FREE_STRETCH));
}

function calibrateShape(raw: number): number {
  const x = Math.min(1, Math.max(0, (raw - SHAPE_LOW) / (SHAPE_HIGH - SHAPE_LOW)));
  return Math.pow(x, SHAPE_POWER);
}

function emptyMatch(hint: TakeHint, frames: number): EnvelopeMatch {
  return {
    score: 0,
    shape: 0,
    timing: 0,
    clean: 0,
    timbre: null,
    brightnessShift: 0,
    hint,
    targetCurve: [],
    takeCurve: [],
    matchStartSec: 0,
    matchEndSec: round3(frames / ENVELOPE_HZ),
    stretch: 1,
  };
}

/** "silent" | "flat" | "" — the cheap checks the phone can also run. */
export function takeQuality(envelope: readonly number[]): "" | "silent" | "flat" {
  if (envelope.length === 0) return "silent";
  const peak = Math.max(...envelope);
  if (!(peak >= SILENT_RMS)) return "silent";
  const db = envelope.map(toDb);
  if (Math.max(...db) - percentile(db, NOISE_PERCENTILE) < FLAT_RANGE_DB) return "flat";
  return "";
}

/**
 * Compare a take's envelope (linear frame RMS, 25 Hz) with a target's, and
 * — when `brightness` is given — their brightness contours on the same
 * frames. Without `brightness` the comparison is loudness only.
 * Never throws; returns score 0 for silent/flat/empty takes.
 */
export function matchEnvelope(
  target: readonly number[],
  take: readonly number[],
  brightness?: BrightnessPair,
): EnvelopeMatch {
  const quality = takeQuality(take);
  if (quality) return emptyMatch(quality, take.length);
  if (target.length === 0) return emptyMatch("shape", take.length);

  const takeDb = take.map(toDb);
  const rangeDb = takeRangeDb(takeDb);
  const seg = targetSegment(loudness(target.map(toDb), rangeDb));
  const segment = seg.curve;
  const level = loudness(takeDb, rangeDb);
  const n = segment.length;

  // Loudness above a low floor, for the "extra sound" measure.
  const extra = level.map((v) => Math.max(0, v - EXTRA_FLOOR) / (1 - EXTRA_FLOOR));
  const prefix = [0];
  for (const v of extra) prefix.push(prefix[prefix.length - 1] + v);
  const extraTotal = prefix[prefix.length - 1];
  const extraBetween = (a: number, b: number) => {
    const lo = Math.max(0, Math.min(level.length, a));
    const hi = Math.max(lo, Math.min(level.length, b));
    return prefix[hi] - prefix[lo];
  };

  // Timbre inputs: the target's brightness and weight on each segment frame.
  const targetBright = brightness?.target ?? [];
  const useTimbre = targetBright.length > 0 && targetBright.length === target.length;
  const targetWeights = useTimbre ? timbreWeights(target) : [];
  const segBright = segment.map((_, k) => {
    const i = seg.from + k;
    if (!useTimbre || i < 0 || i >= target.length) return { b: 0, w: 0 };
    return { b: targetBright[i] ?? 0, w: targetWeights[i] ?? 0 };
  });
  const takeWeights = timbreWeights(take);
  const rawTakeBright = brightness?.take ?? null;
  const takeBright = useTimbre && rawTakeBright && rawTakeBright.length === take.length ? rawTakeBright : null;
  // Brightness that is all zeros where the take is loud counts as missing.
  const timbreKnown = !!takeBright && take.some((_, i) => takeWeights[i] > 0 && takeBright[i] > 0);
  // The target's average brightness over its loud frames (for the cap).
  let targetMean = 0;
  {
    let sw = 0;
    for (const t of segBright) if (t.w > 0 && t.b > 0) { sw += t.w; targetMean += t.w * t.b; }
    targetMean = sw > 0 ? targetMean / sw : 0;
  }

  let best = {
    value: -1, raw: -1, shape: 0, timing: 0, clean: 0, timbre: 0, gap: 0, cap: 1,
    curve: [] as number[], start: 0, span: n, stretch: 1,
  };
  // The best line-up before the brightness factor: the timbre hint comes from
  // it, so a misaligned candidate that dodges the factor can't turn "too
  // bright" into a misleading timing hint.
  let bestRaw = { raw: -1, gap: 0, cap: 1 };
  for (const stretch of STRETCHES) {
    const span = Math.max(2, Math.round(n * stretch));
    const timing = timingFactor(stretch);
    for (let start = -Math.floor(span / 2); start <= level.length - Math.ceil(span / 2); start++) {
      const curve = resampleWindow(level, start, span, n);
      const shapeRaw = Math.sqrt(Math.max(0, pearson(segment, curve)) * ruzicka(segment, curve));
      const outside = extraTotal - extraBetween(start - TOLERANCE_BEFORE, start + span + TOLERANCE_AFTER);
      const clean = n / (n + Math.max(0, outside));
      const shape = calibrateShape(shapeRaw);

      let timbre = 0;
      let gap = 0;
      let cap = 1;
      let mix = shape;
      if (useTimbre) {
        if (timbreKnown && takeBright) {
          let sw = 0;
          let sim = 0;
          let tw = 0;
          let tx = 0;
          for (let k = 0; k < n; k++) {
            const t = segBright[k];
            if (t.w <= 0 || t.b <= 0) continue;
            const j = Math.round(start + (n === 1 ? 0 : (k * (span - 1)) / (n - 1)));
            if (j < 0 || j >= take.length) continue;
            const xb = takeBright[j];
            if (takeWeights[j] <= 0 || xb <= 0) continue;
            const w = Math.min(t.w, takeWeights[j]);
            const d = (xb - t.b) / TIMBRE_SIGMA;
            sw += w;
            sim += w * Math.exp(-d * d);
            // The take's colour, weighted like the target's own frames.
            tw += t.w;
            tx += t.w * xb;
          }
          if (sw > 0) timbre = sim / sw;
          // The take's average brightness (over the frames lined up with the
          // target's loud ones) against the whole target's: far apart = the
          // wrong kind of sound, whichever part of the target it lines up with.
          if (tw > 0 && targetMean > 0) {
            gap = tx / tw - targetMean;
            cap = timbreCap(gap);
          }
        } else {
          timbre = MISSING_TIMBRE_CREDIT;
        }
        mix = SHAPE_WEIGHT * shape + TIMBRE_WEIGHT * timbre;
      }

      const raw = mix * timing * Math.pow(clean, CLEAN_POWER);
      // Scale (not clamp) by the brightness factor, so two wrong-timbre takes
      // still rank by how well they match otherwise instead of tying.
      const value = raw * cap;
      if (raw > bestRaw.raw) bestRaw = { raw, gap, cap };
      if (value > best.value || (value === best.value && raw > best.raw)) {
        best = { value, raw, shape, timing, clean, timbre, gap, cap, curve, start, span, stretch };
      }
    }
  }

  const score = Math.round(100 * Math.min(1, Math.max(0, best.value)));
  let hint: TakeHint = "";
  if (best.clean < 0.75) hint = "extra_noise";
  else if (timbreKnown && bestRaw.cap < 0.9 && Math.abs(bestRaw.gap) > TIMBRE_CAP_FROM) {
    hint = bestRaw.gap > 0 ? "too_bright" : "too_dark";
  } else if (timbreKnown && Math.abs(best.gap) > TIMBRE_CAP_FROM && (best.cap < 0.9 || best.timbre < 0.45)) {
    hint = best.gap > 0 ? "too_bright" : "too_dark";
  } else if (best.timing < 0.9) hint = best.stretch > 1 ? "too_slow" : "too_fast";
  else if (best.shape < 0.6) hint = "shape";

  return {
    score,
    shape: round3(best.shape),
    timing: round3(best.timing),
    clean: round3(best.clean),
    timbre: timbreKnown ? round3(best.timbre) : null,
    brightnessShift: timbreKnown ? round3(best.gap) : 0,
    hint,
    targetCurve: segment.map(round3),
    takeCurve: best.curve.map((v) => round3(Math.min(1, Math.max(0, v)))),
    matchStartSec: round3(Math.max(0, best.start) / ENVELOPE_HZ),
    matchEndSec: round3(Math.min(level.length, best.start + best.span) / ENVELOPE_HZ),
    stretch: best.stretch,
  };
}

export type EnvelopeCheck =
  | { ok: true; envelope: number[] }
  | { ok: false; reason: string };

/**
 * Sanity-check an untrusted envelope from a phone.
 *
 * @param raw          the submitted value
 * @param durationSecs the (already validated) reported take length
 * @param maxSecs      the longest take the server could have seen
 */
export function checkEnvelope(raw: unknown, durationSecs: number, maxSecs: number): EnvelopeCheck {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, reason: "No sound data" };
  if (raw.length < MIN_ENVELOPE_FRAMES) return { ok: false, reason: "Recording too short" };
  const maxFrames = Math.ceil((Math.max(0, maxSecs) + ENVELOPE_LENGTH_SLACK_SECS) * ENVELOPE_HZ);
  if (raw.length > maxFrames) return { ok: false, reason: "Recording too long" };
  const envelope: number[] = [];
  for (const v of raw) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 2) {
      return { ok: false, reason: "Invalid sound data" };
    }
    envelope.push(Math.round(Math.min(1, v) * 10_000) / 10_000);
  }
  if (Math.abs(envelope.length / ENVELOPE_HZ - durationSecs) > ENVELOPE_LENGTH_SLACK_SECS) {
    return { ok: false, reason: "Sound data doesn't match the recording length" };
  }
  return { ok: true, envelope };
}

export type BrightnessCheck =
  | { ok: true; brightness: number[] | null }
  | { ok: false; reason: string };

/**
 * Sanity-check an untrusted brightness contour. It is optional (older
 * phones don't send it; those takes get a low timbre credit instead), but
 * when present it must line up with the envelope frame for frame and stay
 * in 0–1.
 */
export function checkBrightness(raw: unknown, envelopeLength: number): BrightnessCheck {
  if (raw === undefined || raw === null) return { ok: true, brightness: null };
  if (!Array.isArray(raw)) return { ok: false, reason: "Invalid sound data" };
  if (raw.length !== envelopeLength) return { ok: false, reason: "Sound data doesn't match the recording length" };
  const brightness: number[] = [];
  for (const v of raw) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      return { ok: false, reason: "Invalid sound data" };
    }
    brightness.push(Math.round(v * 1000) / 1000);
  }
  return { ok: true, brightness };
}
