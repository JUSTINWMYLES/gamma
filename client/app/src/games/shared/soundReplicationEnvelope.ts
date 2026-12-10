/**
 * soundReplicationEnvelope.ts — the DOM-free half of Sound Replication's
 * client audio code (registry-06): envelope and brightness binning, the
 * offline (decode / target clip) measurement, meter levels, the review
 * screen's silent/flat check, display curves and result wording.
 *
 * The server scores a take's LOUDNESS ENVELOPE: the RMS of consecutive 40 ms
 * frames (ENVELOPE_HZ = 25 per second), plus each frame's BRIGHTNESS (log
 * spectral centroid, see below). Keep ENVELOPE_HZ / SILENT_RMS /
 * FLAT_RANGE_DB in step with
 * server/src/games/registry-06-sound-replication/envelopeScore.ts —
 * server/tests/sound-replication.test.ts imports this file to check parity.
 */

export const ENVELOPE_HZ = 25;
export const FRAME_MS = 1000 / ENVELOPE_HZ;
/** Peak frame RMS below this (≈ −48 dBFS): nothing was heard. */
export const SILENT_RMS = 0.004;
/** Loudest frame less than this far above the quiet floor: no distinct sound. */
export const FLAT_RANGE_DB = 6;
/** Peak frame RMS below this (≈ −34 dBFS): heard, but quiet. */
export const QUIET_RMS = 0.02;
/** Live levels relayed to the TV run 0 … LEVEL_STEPS. */
export const LEVEL_STEPS = 15;

// ── Helpers ───────────────────────────────────────────────────────────────────

const toDb = (v: number) => 20 * Math.log10(Math.max(v, 1e-5));

/**
 * Bin timed mean-square readings into 40 ms frames → frame RMS. Frames with
 * no reading (a timer hiccup) are filled by linear interpolation.
 *
 * @param readings [msSinceStart, meanSquare] pairs
 * @returns the envelope and the share of frames that had a real reading
 */
export function binEnvelope(
  readings: ReadonlyArray<readonly [number, number]>,
  durationMs: number,
): { envelope: number[]; coverage: number } {
  const frames = Math.max(1, Math.ceil(durationMs / FRAME_MS));
  const sum = new Array<number>(frames).fill(0);
  const count = new Array<number>(frames).fill(0);
  for (const [t, ms] of readings) {
    if (!Number.isFinite(t) || !Number.isFinite(ms)) continue;
    const i = Math.min(frames - 1, Math.max(0, Math.floor(t / FRAME_MS)));
    sum[i] += Math.max(0, ms);
    count[i]++;
  }
  const filled: number[] = [];
  const values = new Array<number>(frames).fill(Number.NaN);
  for (let i = 0; i < frames; i++) {
    if (count[i] > 0) {
      values[i] = Math.sqrt(sum[i] / count[i]);
      filled.push(i);
    }
  }
  if (filled.length === 0) return { envelope: [], coverage: 0 };
  for (let i = 0; i < frames; i++) {
    if (!Number.isNaN(values[i])) continue;
    const next = filled.find((f) => f > i);
    let prev = -1;
    for (const f of filled) if (f < i) prev = f;
    if (prev < 0 && next !== undefined) values[i] = values[next];
    else if (next === undefined) values[i] = values[prev];
    else values[i] = values[prev] + ((values[next] - values[prev]) * (i - prev)) / (next - prev);
  }
  return {
    envelope: values.map((v) => Math.round(Math.min(1, v) * 10_000) / 10_000),
    coverage: filled.length / frames,
  };
}

/** RMS of 40 ms frames of mono PCM (the decode fallback). */
export function envelopeFromSamples(samples: Float32Array, sampleRate: number): number[] {
  const hop = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000));
  const out: number[] = [];
  for (let i = 0; i < samples.length; i += hop) {
    let s = 0;
    const end = Math.min(samples.length, i + hop);
    for (let j = i; j < end; j++) s += samples[j] * samples[j];
    out.push(Math.round(Math.min(1, Math.sqrt(s / (end - i))) * 10_000) / 10_000);
  }
  return out;
}

// ── Brightness (spectral centroid) ──────────────────────────────────────────
//
// Alongside loudness, each 40 ms frame carries its BRIGHTNESS: the spectral
// centroid of the analyser's spectrum, placed on a log-frequency scale from
// 100 Hz (0) to 8 kHz (1). A clap or a hiss is bright, a shouted vowel is
// darker. The live phone path reads it from the AnalyserNode
// (getFloatFrequencyData, fftSize 1024, Blackman window); the decode
// fallback and the target clips (targets.ts) run the very same maths on PCM
// through `analyserSpectrumDb` below. Frames quieter than BRIGHT_GATE_RMS
// carry 0 ("not measured"); the server also ignores frames well below the
// take's peak.

export const BRIGHT_LOW_HZ = 100;
export const BRIGHT_HIGH_HZ = 8000;
/** The analyser's FFT size (the offline measurement uses the same). */
export const ANALYSER_FFT_SIZE = 1024;
/** Windows quieter than this RMS (≈ −54 dBFS) have no brightness. */
export const BRIGHT_GATE_RMS = 0.002;

const LOG_LOW = Math.log(BRIGHT_LOW_HZ);
const LOG_SPAN = Math.log(BRIGHT_HIGH_HZ) - LOG_LOW;

/** Position of a frequency on the 100 Hz–8 kHz log scale (0–1). */
export function brightnessOfHz(hz: number): number {
  if (!(hz > 0)) return 0;
  return Math.min(1, Math.max(0, (Math.log(hz) - LOG_LOW) / LOG_SPAN));
}

/**
 * Brightness of one analyser spectrum (dB per bin, as getFloatFrequencyData
 * returns: `fftSize / 2` bins): the power-weighted spectral centroid over
 * the 100 Hz–8 kHz band, placed on the log scale. Power weighting follows
 * the dominant part of the sound (a vowel's low harmonics, a clap's
 * crack) and separates the targets more than magnitude weighting does.
 * `weight` is the band's power, used to average readings into a frame.
 * Null when the band holds no energy.
 */
export function spectrumBrightness(
  db: ArrayLike<number>,
  sampleRate: number,
): { brightness: number; weight: number } | null {
  const binHz = sampleRate / (db.length * 2);
  const lo = Math.max(1, Math.ceil(BRIGHT_LOW_HZ / binHz));
  const hi = Math.min(db.length - 1, Math.floor(BRIGHT_HIGH_HZ / binHz));
  let power = 0;
  let sumFreq = 0;
  for (let k = lo; k <= hi; k++) {
    const v = db[k];
    if (!Number.isFinite(v)) continue;
    const p = Math.pow(10, v / 10);
    power += p;
    sumFreq += p * k * binHz;
  }
  if (!(power > 0)) return null;
  return { brightness: brightnessOfHz(sumFreq / power), weight: power };
}

/**
 * Average timed brightness readings into 40 ms frames (power-weighted).
 * Frames without a reading are 0 ("not measured").
 *
 * @param readings [msSinceStart, brightness, weight]
 */
export function binBrightness(
  readings: ReadonlyArray<readonly [number, number, number]>,
  frames: number,
): number[] {
  const sum = new Array<number>(Math.max(0, frames)).fill(0);
  const weight = new Array<number>(Math.max(0, frames)).fill(0);
  for (const [t, b, w] of readings) {
    if (!Number.isFinite(t) || !Number.isFinite(b) || !(w > 0) || frames <= 0) continue;
    const i = Math.min(frames - 1, Math.max(0, Math.floor(t / FRAME_MS)));
    sum[i] += b * w;
    weight[i] += w;
  }
  return sum.map((s, i) => (weight[i] > 0 ? Math.round(Math.min(1, Math.max(0, s / weight[i])) * 1000) / 1000 : 0));
}

/** In-place radix-2 FFT (re/im arrays of a power-of-two length). */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar;
        im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar;
        im[i + k] += ai;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/**
 * What an AnalyserNode would report for the `ANALYSER_FFT_SIZE` samples
 * ending at `end`: Blackman window, FFT, |X|/N in dB (`fftSize / 2` bins).
 */
export function analyserSpectrumDb(samples: Float32Array, end: number): Float64Array {
  const n = ANALYSER_FFT_SIZE;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const j = end - n + i;
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / n) + 0.08 * Math.cos((4 * Math.PI * i) / n);
    re[i] = j >= 0 && j < samples.length ? samples[j] * w : 0;
  }
  fft(re, im);
  const db = new Float64Array(n / 2);
  for (let k = 0; k < n / 2; k++) db[k] = 20 * Math.log10(Math.max(1e-12, Math.hypot(re[k], im[k]) / n));
  return db;
}

/**
 * Brightness of each 40 ms frame of mono PCM, matching `envelopeFromSamples`
 * frame for frame: two analyser-sized windows per frame (ending mid-frame
 * and at its end, like the phone's ~20 ms readings), power-weighted.
 */
export function brightnessFromSamples(samples: Float32Array, sampleRate: number): number[] {
  const hop = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000));
  const frames = Math.ceil(samples.length / hop);
  const readings: Array<[number, number, number]> = [];
  for (let f = 0; f < frames; f++) {
    for (const end of [f * hop + Math.round(hop / 2), (f + 1) * hop]) {
      const e = Math.min(samples.length, end);
      let s = 0;
      let c = 0;
      for (let j = Math.max(0, e - ANALYSER_FFT_SIZE); j < e; j++) { s += samples[j] * samples[j]; c++; }
      if (c === 0 || Math.sqrt(s / c) < BRIGHT_GATE_RMS) continue;
      const r = spectrumBrightness(analyserSpectrumDb(samples, e), sampleRate);
      if (r) readings.push([f * FRAME_MS + FRAME_MS / 2, r.brightness, r.weight]);
    }
  }
  return binBrightness(readings, frames);
}

/** Meter position 0–1 for an RMS (−54 dBFS … −6 dBFS). */
export function meterLevel(rms: number): number {
  return Math.min(1, Math.max(0, (toDb(rms) + 54) / 48));
}

/** The 0–LEVEL_STEPS step relayed to the TV. */
export function levelStep(rms: number): number {
  return Math.round(meterLevel(rms) * LEVEL_STEPS);
}

/** "silent" / "flat" / "quiet" / "" for a take — the review screen's warning. */
export function takeQuality(envelope: readonly number[]): "" | "silent" | "flat" | "quiet" {
  if (envelope.length === 0) return "silent";
  const peak = Math.max(...envelope);
  if (!(peak >= SILENT_RMS)) return "silent";
  const db = envelope.map(toDb).sort((a, b) => a - b);
  const floor = db[Math.min(db.length - 1, Math.floor(db.length * 0.1))];
  if (toDb(peak) - floor < FLAT_RANGE_DB) return "flat";
  if (peak < QUIET_RMS) return "quiet";
  return "";
}

/**
 * Display curve for an envelope: dB below its own peak mapped onto 0–1 over
 * 30 dB (how the scorer sees loudness), resampled to `bars` points.
 */
export function displayCurve(envelope: readonly number[], bars = 40): number[] {
  if (envelope.length === 0) return [];
  const peak = toDb(Math.max(...envelope));
  const level = envelope.map((v) => Math.min(1, Math.max(0, (toDb(v) - (peak - 30)) / 30)));
  return Array.from({ length: bars }, (_, k) => {
    const a = Math.floor((k * level.length) / bars);
    const b = Math.max(a + 1, Math.floor(((k + 1) * level.length) / bars));
    let m = 0;
    for (let i = a; i < b && i < level.length; i++) m = Math.max(m, level[i]);
    return Math.round(m * 1000) / 1000;
  });
}

/** Only play clips the game ships (a short `/name.ext` path). */
export function isPlayableTargetFile(file: unknown): file is string {
  return typeof file === "string" && /^\/[a-z0-9_]+\.(flac|wav|mp3|m4a|ogg)$/.test(file);
}

// ── Shared result wording (phone and TV say the same thing) ──────────────────

/** One-word verdict for a similarity score (0–100). */
export function verdictFor(score: number): string {
  if (score >= 85) return "Spot on!";
  if (score >= 65) return "Really close!";
  if (score >= 40) return "Not bad!";
  if (score > 0) return "Nice try!";
  return "No match";
}

/** Plain-words feedback for the server's take hint. */
export function hintText(hint: string | undefined): string {
  switch (hint) {
    case "silent": return "We couldn't hear anything.";
    case "flat": return "No clear sound, just steady noise.";
    case "extra_noise": return "Extra sound around it cost points.";
    case "too_slow": return "Right shape, a bit too slow.";
    case "too_fast": return "Right shape, a bit too quick.";
    case "shape": return "The rise and fall didn't quite match.";
    case "too_bright": return "Sounded sharper or hissier than the target — go deeper.";
    case "too_dark": return "Sounded deeper than the target — go sharper and brighter.";
    case "no_take": return "No take this round.";
    default: return "";
  }
}
