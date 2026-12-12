/**
 * birdFlightFx.ts — Bird Flight's TV sounds, synthesised with WebAudio (no
 * audio files):
 *
 *   startWind() / setWind(level) / stopWind()  a soft wind bed that rises
 *                                             with the birds' speed
 *   playWhoosh(intensity, pan)  a wing downstroke, panned to the bird's lane
 *   playBonk()                  a cartoon bonk with a feather puff
 *   playNest(order)             a chirpy two-tweet fanfare at the nest
 *   playTakeoff()               a rising whistle when the flight starts
 *   playCountTick(go)           preflight ticks
 *   playWordPop()               a pop when a name word lands (naming board)
 *   playFanfare()               the podium fanfare
 *
 * The TV keeps its own on/off switch (persisted in localStorage, on by
 * default). Every call is a silent no-op when sound is off, audio is
 * unavailable, or the browser hasn't unlocked audio yet: a TV usually has
 * (it typed the room code); `installBirdAudioUnlock()` resumes on the next
 * click or key press otherwise.
 */

const STORAGE_KEY = "gamma.birdFlight.sound";

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let enabled: boolean | null = null;
let lastWhooshAt = 0;
let lastBonkAt = 0;

let windSrc: AudioBufferSourceNode | null = null;
let windGain: GainNode | null = null;
let windFilter: BiquadFilterNode | null = null;

type AudioCtor = typeof AudioContext;

export function birdSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setBirdSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockBirdAudio();
  else stopWind();
}

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.ratio.value = 4;
      master = ctx.createGain();
      master.gain.value = 0.55;
      master.connect(comp);
      comp.connect(ctx.destination);
    } catch {
      ctx = null;
      master = null;
      return null;
    }
  }
  // Suspended, or interrupted by a call: resume now, or on the next tap.
  void resumeAudioContext(ctx);
  return ctx;
}

/** Resume audio (call from a user gesture). */
export function unlockBirdAudio(): void {
  if (birdSoundEnabled()) audio();
}

/** Resume audio on the next click / key press anywhere; returns a remover. */
export function installBirdAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => unlockBirdAudio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!birdSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

function noise(c: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === c.sampleRate) return noiseBuffer;
  const length = Math.floor(c.sampleRate * 2);
  const buffer = c.createBuffer(1, length, c.sampleRate);
  const data = buffer.getChannelData(0);
  // Sound texture only (never game state), so Math.random is fine here.
  for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
  noiseBuffer = buffer;
  return buffer;
}

function tone(
  c: AudioContext,
  out: AudioNode,
  type: OscillatorType,
  from: number,
  to: number,
  at: number,
  dur: number,
  peak: number,
): void {
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), at + dur);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + Math.min(0.012, dur / 4));
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain);
  gain.connect(out);
  osc.start(at);
  osc.stop(at + dur + 0.03);
}

function noiseBurst(
  c: AudioContext,
  out: AudioNode,
  at: number,
  dur: number,
  peak: number,
  filter: { type: BiquadFilterType; from: number; to: number; q?: number },
): void {
  const src = c.createBufferSource();
  src.buffer = noise(c);
  const f = c.createBiquadFilter();
  f.type = filter.type;
  f.Q.value = filter.q ?? 1;
  f.frequency.setValueAtTime(filter.from, at);
  f.frequency.exponentialRampToValueAtTime(Math.max(30, filter.to), at + dur);
  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(peak, at + dur * 0.3);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  src.connect(f);
  f.connect(gain);
  gain.connect(out);
  src.start(at, Math.random() * 1.5);
  src.stop(at + dur + 0.05);
}

// ── Wind ─────────────────────────────────────────────────────────────────────

export function startWind(): void {
  const a = ready();
  if (!a || windSrc) return;
  const { c, out } = a;
  windSrc = c.createBufferSource();
  windSrc.buffer = noise(c);
  windSrc.loop = true;
  windFilter = c.createBiquadFilter();
  windFilter.type = "bandpass";
  windFilter.Q.value = 0.7;
  windFilter.frequency.value = 380;
  windGain = c.createGain();
  windGain.gain.value = 0.0001;
  windSrc.connect(windFilter);
  windFilter.connect(windGain);
  windGain.connect(out);
  windSrc.start();
  windGain.gain.setTargetAtTime(0.03, c.currentTime, 0.6);
}

/** Wind level 0–1 (the average speed of the birds). */
export function setWind(level: number): void {
  if (!ctx || !windGain || !windFilter) return;
  const l = Math.max(0, Math.min(1, level));
  const t = ctx.currentTime;
  windGain.gain.setTargetAtTime(0.025 + l * 0.09, t, 0.35);
  windFilter.frequency.setTargetAtTime(320 + l * 900, t, 0.35);
}

export function stopWind(): void {
  if (!ctx || !windSrc || !windGain) {
    windSrc = null;
    return;
  }
  const src = windSrc;
  const t = ctx.currentTime;
  windGain.gain.setTargetAtTime(0.0001, t, 0.25);
  try {
    src.stop(t + 1.2);
  } catch {
    // Already stopped.
  }
  windSrc = null;
  windGain = null;
  windFilter = null;
}

// ── One-shots ────────────────────────────────────────────────────────────────

/** A wing downstroke: intensity 0–1, pan −1 (left) … 1 (right). Throttled. */
export function playWhoosh(intensity: number, pan: number): void {
  const a = ready();
  if (!a) return;
  const now = performance.now();
  if (now - lastWhooshAt < 110) return;
  lastWhooshAt = now;
  const { c, out } = a;
  const t = c.currentTime;
  let dest: AudioNode = out;
  if (typeof c.createStereoPanner === "function") {
    const p = c.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    p.connect(out);
    dest = p;
  }
  const k = Math.max(0.15, Math.min(1, intensity));
  noiseBurst(c, dest, t, 0.16 + 0.06 * k, 0.05 + 0.13 * k, { type: "bandpass", from: 260, to: 1300, q: 1.4 });
}

/** A collision: a dull bonk, a springy wobble and a feather puff. */
export function playBonk(): void {
  const a = ready();
  if (!a) return;
  const now = performance.now();
  if (now - lastBonkAt < 90) return;
  lastBonkAt = now;
  const { c, out } = a;
  const t = c.currentTime;
  tone(c, out, "sine", 520, 130, t, 0.2, 0.5);
  tone(c, out, "triangle", 260, 90, t, 0.12, 0.25);
  tone(c, out, "sine", 700, 980, t + 0.07, 0.09, 0.12);
  tone(c, out, "sine", 980, 520, t + 0.16, 0.16, 0.1);
  noiseBurst(c, out, t + 0.03, 0.35, 0.08, { type: "highpass", from: 2200, to: 5200, q: 0.6 });
}

/** A bird reaches the nest: two chirps, brighter for 1st place. */
export function playNest(order: number): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  const base = order <= 1 ? 1760 : order === 2 ? 1568 : 1397;
  for (let i = 0; i < 2; i++) {
    const at = t + i * 0.13;
    tone(c, out, "sine", base, base * 1.35, at, 0.07, 0.22);
    tone(c, out, "sine", base * 1.35, base * 1.1, at + 0.06, 0.06, 0.16);
  }
  [523, 659, 784].forEach((f, i) => tone(c, out, "triangle", f * (order <= 1 ? 1.5 : 1), f * (order <= 1 ? 1.5 : 1), t + 0.3 + i * 0.08, 0.22, 0.16));
}

/** Take-off: a rising whistle. */
export function playTakeoff(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  tone(c, out, "sine", 620, 1700, t, 0.32, 0.22);
  tone(c, out, "sine", 1700, 1500, t + 0.32, 0.18, 0.16);
}

/** Preflight count tick; `go` is the higher one. */
export function playCountTick(go: boolean): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  tone(c, out, "square", go ? 880 : 520, go ? 990 : 520, c.currentTime, go ? 0.2 : 0.09, 0.08);
}

/** A name word lands on the naming board. */
export function playWordPop(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  tone(c, out, "sine", 480, 960, c.currentTime, 0.07, 0.18);
}

/** The podium: a little four-note fanfare. */
export function playFanfare(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  [523, 659, 784, 1047].forEach((f, i) => {
    tone(c, out, "triangle", f, f, t + i * 0.11, i === 3 ? 0.5 : 0.16, 0.22);
    tone(c, out, "sine", f * 2, f * 2, t + i * 0.11, i === 3 ? 0.4 : 0.12, 0.06);
  });
}
