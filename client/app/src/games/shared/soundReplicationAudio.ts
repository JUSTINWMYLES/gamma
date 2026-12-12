/**
 * soundReplicationAudio.ts — mic metering, take measurement and clip playback
 * for Sound Replication (registry-06), shared by the phone and the TV.
 *
 * The score is computed on the server from the take's LOUDNESS ENVELOPE
 * (the RMS of consecutive 40 ms frames, ENVELOPE_HZ = 25 per second) and its
 * BRIGHTNESS contour (each frame's log spectral centroid, same frames). The
 * phone measures both live from the mic with a Web Audio analyser while the
 * MediaRecorder records the audio (which is only used for playback). If the
 * analyser never ran (an audio context the browser kept suspended), both are
 * measured afterwards by decoding the recorded clip instead, with the same
 * maths (soundReplicationEnvelope.ts).
 *
 * The pure helpers (binning, levels, wording) live in
 * soundReplicationEnvelope.ts and are re-exported here.
 */

import {
  ANALYSER_FFT_SIZE,
  BRIGHT_GATE_RMS,
  binBrightness,
  binEnvelope,
  brightnessFromSamples,
  envelopeFromSamples,
  spectrumBrightness,
} from "./soundReplicationEnvelope";

import { resumeAudioContext } from "../../lib/mediaResume";

export * from "./soundReplicationEnvelope";

// ── Audio context ─────────────────────────────────────────────────────────────

type AudioCtor = typeof AudioContext;
let ctx: AudioContext | null = null;

/** The shared AudioContext (created on first use), or null if unsupported. */
export function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (ctx && ctx.state !== "closed") return ctx;
  const Ctor: AudioCtor | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
  } catch {
    ctx = null;
  }
  return ctx;
}

/** Resume the context (suspended, or interrupted by a call). Call from a tap. Never throws. */
export function unlockAudio(): void {
  void resumeAudioContext(getAudioContext());
}

/** Resume the audio context on the first touch / key press anywhere. */
export function installAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const handler = () => unlockAudio();
  document.addEventListener("pointerdown", handler, true);
  document.addEventListener("keydown", handler, true);
  return () => {
    document.removeEventListener("pointerdown", handler, true);
    document.removeEventListener("keydown", handler, true);
  };
}

/** Close the shared context (end of the game). */
export function closeAudioContext(): void {
  if (ctx && ctx.state !== "closed") void ctx.close().catch(() => {});
  ctx = null;
}

/** Decode base64 audio into a Blob (the TV plays each take in its reveal). */
export function base64ToBlob(b64: string, mimeType: string): Blob | null {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], mimeType ? { type: mimeType } : undefined);
  } catch {
    return null;
  }
}

// ── Live capture (phone) ──────────────────────────────────────────────────────

export interface CapturedEnvelope {
  envelope: number[];
  /** Brightness per envelope frame (0–1; 0 = too quiet to measure). */
  brightness: number[];
  durationSecs: number;
  /** Share of 40 ms frames with a real analyser reading (0–1). */
  coverage: number;
}

export interface EnvelopeCapture {
  /** RMS of the latest analyser window (0 while not running). */
  rms(): number;
  /** Stop measuring and return the take's envelope and brightness. */
  stop(): CapturedEnvelope;
}

const READ_INTERVAL_MS = 20;

/**
 * Start measuring `stream`'s loudness. Resolves null when Web Audio is
 * unavailable; the capture then reports coverage 0 and the caller falls back
 * to `decodeEnvelope`.
 */
export async function startEnvelopeCapture(stream: MediaStream): Promise<EnvelopeCapture | null> {
  const c = getAudioContext();
  if (!c) return null;
  if (c.state !== "running") {
    // Capture grants autoplay on most engines; give resume a moment.
    await Promise.race([c.resume().catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
  }
  let source: MediaStreamAudioSourceNode;
  let analyser: AnalyserNode;
  let sink: GainNode;
  try {
    source = c.createMediaStreamSource(stream);
    analyser = c.createAnalyser();
    analyser.fftSize = ANALYSER_FFT_SIZE;
    analyser.smoothingTimeConstant = 0;
    // WebKit only pulls audio through nodes that reach the destination: route
    // the analyser into a muted gain so it runs without feeding back.
    sink = c.createGain();
    sink.gain.value = 0;
    source.connect(analyser);
    analyser.connect(sink);
    sink.connect(c.destination);
  } catch {
    return null;
  }
  const floatBuf = new Float32Array(analyser.fftSize);
  const byteBuf = new Uint8Array(analyser.fftSize);
  const hasFloat = typeof analyser.getFloatTimeDomainData === "function";
  const hasSpectrum = typeof analyser.getFloatFrequencyData === "function";
  const freqBuf = new Float32Array(analyser.frequencyBinCount);
  const readings: Array<[number, number]> = [];
  const brightReadings: Array<[number, number, number]> = [];
  const t0 = performance.now();
  let lastRms = 0;
  let stopped = false;

  const read = () => {
    if (c.state !== "running") { lastRms = 0; return; }
    let s = 0;
    if (hasFloat) {
      analyser.getFloatTimeDomainData(floatBuf);
      for (let i = 0; i < floatBuf.length; i++) s += floatBuf[i] * floatBuf[i];
    } else {
      analyser.getByteTimeDomainData(byteBuf);
      for (let i = 0; i < byteBuf.length; i++) { const v = (byteBuf[i] - 128) / 128; s += v * v; }
    }
    const meanSquare = s / analyser.fftSize;
    const t = performance.now() - t0;
    lastRms = Math.sqrt(meanSquare);
    readings.push([t, meanSquare]);
    // Brightness of the same window (smoothing 0 = this window only).
    if (hasSpectrum && lastRms >= BRIGHT_GATE_RMS) {
      analyser.getFloatFrequencyData(freqBuf);
      const r = spectrumBrightness(freqBuf, c.sampleRate);
      if (r) brightReadings.push([t, r.brightness, r.weight]);
    }
  };
  const timer = setInterval(read, READ_INTERVAL_MS);

  return {
    rms: () => lastRms,
    stop() {
      if (!stopped) {
        stopped = true;
        read();
        clearInterval(timer);
        try { source.disconnect(); analyser.disconnect(); sink.disconnect(); } catch { /* already gone */ }
      }
      const durationMs = performance.now() - t0;
      const { envelope, coverage } = binEnvelope(readings, durationMs);
      const brightness = binBrightness(brightReadings, envelope.length);
      return { envelope, brightness, durationSecs: durationMs / 1000, coverage };
    },
  };
}

export interface DecodedTake {
  envelope: number[];
  /** Same length as `envelope`. */
  brightness: number[];
}

/** Measure a recorded clip's envelope and brightness by decoding it (fallback path). */
export async function decodeEnvelope(blob: Blob): Promise<DecodedTake | null> {
  const c = getAudioContext();
  if (!c || blob.size === 0) return null;
  try {
    const data = await blob.arrayBuffer();
    const buffer = await new Promise<AudioBuffer>((resolve, reject) => {
      // Callback form for older WebKit (no promise return).
      const p = c.decodeAudioData(data, resolve, reject);
      if (p && typeof p.then === "function") p.then(resolve, reject);
    });
    const mono = new Float32Array(buffer.length);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const d = buffer.getChannelData(ch);
      for (let i = 0; i < d.length; i++) mono[i] += d[i] / buffer.numberOfChannels;
    }
    const envelope = envelopeFromSamples(mono, buffer.sampleRate);
    if (envelope.length === 0) return null;
    return { envelope, brightness: brightnessFromSamples(mono, buffer.sampleRate) };
  } catch {
    return null;
  }
}

// ── Clip playback with progress (target on TV / phone, takes on the TV) ──────

export interface ClipPlayback {
  stop(): void;
}

export interface ClipCallbacks {
  /** Progress through the current play (0–1) and which play it is (0-based). */
  onProgress?: (progress: number, playIndex: number) => void;
  onPlayingChange?: (playing: boolean) => void;
  /** The browser refused autoplay (NotAllowedError). */
  onBlocked?: () => void;
  /** The clip can't play here (missing file, codec). */
  onUnavailable?: () => void;
  onDone?: () => void;
}

/**
 * Play `src` `plays` times with `gapMs` between plays (and `leadInMs`
 * before the first), stopping each play at `stopAtMs` when given. Progress
 * is reported every animation frame.
 */
export function playClip(
  src: string,
  opts: { plays?: number; gapMs?: number; leadInMs?: number; stopAtMs?: number } & ClipCallbacks,
): ClipPlayback {
  const plays = Math.max(1, opts.plays ?? 1);
  let audio: HTMLAudioElement | null = null;
  let raf = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let playIndex = 0;
  /** The current play has already been wrapped up (ended + limit can race). */
  let playFinished = false;

  const clearLoop = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  };

  const tick = () => {
    if (!audio || stopped) return;
    const limit = opts.stopAtMs ? opts.stopAtMs / 1000 : Number.POSITIVE_INFINITY;
    const dur = Math.min(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : limit, limit);
    if (Number.isFinite(dur) && dur > 0) opts.onProgress?.(Math.min(1, audio.currentTime / dur), playIndex);
    if (audio.currentTime >= limit) {
      audio.pause();
      finishPlay();
      return;
    }
    raf = requestAnimationFrame(tick);
  };

  const finishPlay = () => {
    if (playFinished) return;
    playFinished = true;
    clearLoop();
    opts.onProgress?.(1, playIndex);
    opts.onPlayingChange?.(false);
    playIndex++;
    if (stopped) return;
    if (playIndex < plays) {
      timer = setTimeout(startPlay, opts.gapMs ?? 700);
    } else {
      opts.onDone?.();
    }
  };

  const startPlay = () => {
    timer = null;
    if (stopped) return;
    playFinished = false;
    if (!audio) {
      audio = new Audio(src);
      audio.preload = "auto";
      audio.onended = () => finishPlay();
    } else {
      audio.currentTime = 0;
    }
    opts.onProgress?.(0, playIndex);
    audio.play().then(
      () => {
        if (stopped) return;
        opts.onPlayingChange?.(true);
        clearLoop();
        raf = requestAnimationFrame(tick);
      },
      (err: unknown) => {
        if (stopped) return;
        opts.onPlayingChange?.(false);
        if ((err as { name?: string })?.name === "NotAllowedError") opts.onBlocked?.();
        else opts.onUnavailable?.();
      },
    );
  };

  if (opts.leadInMs && opts.leadInMs > 0) timer = setTimeout(startPlay, opts.leadInMs);
  else startPlay();

  return {
    stop() {
      stopped = true;
      clearLoop();
      if (timer) clearTimeout(timer);
      timer = null;
      if (audio) {
        audio.onended = null;
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        audio = null;
      }
    },
  };
}
