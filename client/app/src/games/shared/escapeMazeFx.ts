/**
 * escapeMazeFx.ts — Escape Maze's sound effects, synthesised with WebAudio
 * (no audio files), short and quiet. The design asked for "footsteps,
 * collision sounds, minimap reveals":
 *
 *   playStep()        a soft footstep per confirmed move (alternating feet)
 *   playBump()        a dull thud + scrape when you walk into a wall
 *   playReveal(n)     a faint shimmer when your fog map uncovers new ground
 *   playEscape(order) a rising chime when you (phone) / anyone (TV) escapes
 *   playLightsOut()   a low descending swell as the fog round begins
 *   playFogLift()     an airy upward sweep when the fog lifts at the recap (TV)
 *
 * The app has no phone-wide mute, so the game keeps its own on/off switch
 * (persisted in localStorage, on by default; the TV reads the same key on its
 * own device). Every call is a silent no-op when sound is off, audio is
 * unavailable, or the browser hasn't unlocked audio yet: call
 * `unlockMazeAudio()` from a touch handler, or `installMazeAudioUnlock()` to
 * unlock on the first touch anywhere (a shaking team phone never taps).
 */

const STORAGE_KEY = "gamma.escapeMaze.sound";

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let enabled: boolean | null = null;
let stepFoot = 0;
let lastBumpAt = 0;
let lastRevealAt = 0;

type AudioCtor = typeof AudioContext;

export function mazeSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setMazeSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockMazeAudio();
}

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      master = ctx.createGain();
      master.gain.value = 0.4;
      master.connect(ctx.destination);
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
export function unlockMazeAudio(): void {
  if (mazeSoundEnabled()) audio();
}

/** Unlock audio on the first touch / key anywhere; returns a remover. */
export function installMazeAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => unlockMazeAudio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("touchend", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("touchend", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!mazeSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

/** White noise, made once (the TV and phone each make their own). */
function noise(c: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === c.sampleRate) return noiseBuffer;
  const length = Math.floor(c.sampleRate * 0.5);
  const buffer = c.createBuffer(1, length, c.sampleRate);
  const data = buffer.getChannelData(0);
  // A fixed LCG, so the same noise every time (no Math.random needed).
  let seed = 22_222;
  for (let i = 0; i < length; i++) {
    seed = (seed * 1_103_515_245 + 12_345) >>> 0;
    data[i] = (seed / 2_147_483_648) - 1;
  }
  noiseBuffer = buffer;
  return buffer;
}

function tone(
  a: { c: AudioContext; out: GainNode },
  { type, from, to = from, at = 0, dur, vol }: { type: OscillatorType; from: number; to?: number; at?: number; dur: number; vol: number },
): void {
  const { c, out } = a;
  const t = c.currentTime + at;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, t);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(to, t + dur);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(vol, t + Math.min(0.012, dur / 4));
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain);
  gain.connect(out);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

function hiss(
  a: { c: AudioContext; out: GainNode },
  { filter, from, to = from, q = 1, at = 0, dur, vol }: { filter: BiquadFilterType; from: number; to?: number; q?: number; at?: number; dur: number; vol: number },
): void {
  const { c, out } = a;
  const t = c.currentTime + at;
  const src = c.createBufferSource();
  src.buffer = noise(c);
  const f = c.createBiquadFilter();
  f.type = filter;
  f.Q.value = q;
  f.frequency.setValueAtTime(from, t);
  if (to !== from) f.frequency.exponentialRampToValueAtTime(to, t + dur);
  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(vol, t + Math.min(0.01, dur / 4));
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f);
  f.connect(gain);
  gain.connect(out);
  src.start(t);
  src.stop(t + dur + 0.02);
}

/** One footstep: a soft heel thump plus a brush of grit; the feet alternate. */
export function playStep(): void {
  const a = ready();
  if (!a) return;
  stepFoot ^= 1;
  const base = stepFoot ? 150 : 128;
  tone(a, { type: "sine", from: base, to: base * 0.6, dur: 0.07, vol: 0.32 });
  hiss(a, { filter: "bandpass", from: stepFoot ? 1500 : 1250, q: 1.4, dur: 0.045, vol: 0.12 });
}

/** Walked into a wall: a dull thud and a short scrape (throttled). */
export function playBump(): void {
  const now = Date.now();
  if (now - lastBumpAt < 250) return;
  const a = ready();
  if (!a) return;
  lastBumpAt = now;
  tone(a, { type: "sine", from: 95, to: 52, dur: 0.16, vol: 0.5 });
  tone(a, { type: "square", from: 70, to: 55, dur: 0.07, vol: 0.06 });
  hiss(a, { filter: "lowpass", from: 900, to: 300, dur: 0.1, vol: 0.16 });
}

/**
 * The fog map uncovered `count` new tiles: a faint two-partial shimmer,
 * brighter for a bigger reveal, at most a couple of times a second.
 */
export function playReveal(count: number): void {
  const now = Date.now();
  if (count < 3 || now - lastRevealAt < 450) return;
  const a = ready();
  if (!a) return;
  lastRevealAt = now;
  const lift = Math.min(1, count / 20);
  tone(a, { type: "sine", from: 1320 + 220 * lift, to: 1760 + 220 * lift, dur: 0.18, vol: 0.04 + 0.03 * lift });
  tone(a, { type: "sine", from: 1980, to: 2640, at: 0.04, dur: 0.16, vol: 0.025 + 0.02 * lift });
}

/** An escape: a rising three-note chime; 1st place gets a fourth, higher note. */
export function playEscape(order: number): void {
  const a = ready();
  if (!a) return;
  const notes = order === 1 ? [523, 659, 784, 1047] : [523, 659, 784];
  notes.forEach((f, i) => tone(a, { type: "triangle", from: f, at: i * 0.08, dur: 0.2, vol: 0.2 }));
}

/** The fog round begins: a low, descending swell. */
export function playLightsOut(): void {
  const a = ready();
  if (!a) return;
  tone(a, { type: "sine", from: 220, to: 110, dur: 0.7, vol: 0.18 });
  tone(a, { type: "triangle", from: 330, to: 165, at: 0.05, dur: 0.6, vol: 0.06 });
  hiss(a, { filter: "lowpass", from: 1200, to: 200, dur: 0.6, vol: 0.06 });
}

/** The fog lifts at the end of the round: an airy upward sweep. */
export function playFogLift(): void {
  const a = ready();
  if (!a) return;
  hiss(a, { filter: "bandpass", from: 400, to: 3200, q: 0.8, dur: 0.8, vol: 0.12 });
  tone(a, { type: "sine", from: 392, to: 784, at: 0.1, dur: 0.6, vol: 0.06 });
}
