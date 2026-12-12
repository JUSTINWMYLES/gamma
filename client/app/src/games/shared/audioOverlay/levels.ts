/**
 * Turns an AnalyserNode's spectrum into a handful of 0–1 bar heights for a
 * level meter (voice range, log-spaced so every bar moves when people talk).
 */

/** Size the analyser for a meter: small FFT, light smoothing. */
export function configureMeterAnalyser(analyser: AnalyserNode): void {
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.6;
  analyser.minDecibels = -85;
  analyser.maxDecibels = -20;
}

/**
 * Fill `out` with one level per bar from `analyser`. `scratch` must hold
 * `analyser.frequencyBinCount` bytes. Returns false when there is nothing
 * to read.
 */
export function readMeterBars(analyser: AnalyserNode | null, scratch: Uint8Array<ArrayBuffer>, out: Float32Array): boolean {
  if (!analyser || out.length === 0) return false;
  analyser.getByteFrequencyData(scratch);
  const nyquist = analyser.context.sampleRate / 2;
  const binHz = nyquist / scratch.length;
  // ~90 Hz to ~7 kHz: where voices and most mouth noises live.
  const lo = Math.max(1, Math.floor(90 / binHz));
  const hi = Math.min(scratch.length - 1, Math.ceil(7000 / binHz));
  const bars = out.length;
  const span = hi - lo;
  for (let i = 0; i < bars; i++) {
    // Power-curve spacing: narrow bars low down, wide ones up high.
    const a = lo + Math.floor(span * Math.pow(i / bars, 1.7));
    const b = Math.max(a + 1, lo + Math.floor(span * Math.pow((i + 1) / bars, 1.7)));
    let peak = 0;
    for (let k = a; k < b && k < scratch.length; k++) peak = Math.max(peak, scratch[k]);
    out[i] = Math.pow(peak / 255, 1.4);
  }
  return true;
}

type AudioCtor = typeof AudioContext;

/** A new AudioContext, or null where Web Audio is missing. */
export function createAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor: AudioCtor | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}
