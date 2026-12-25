/**
 * hotPotatoFx.ts — Hot Potato's sound effects, synthesised with WebAudio so
 * no audio file ships (phone and TV, web and the mobile app alike).
 *
 *   playTick(heat)   the potato phone's fuse tick (pitch rises with heat)
 *   playPass()       a quick rising chirp when a pass is accepted
 *   playHeat(level)  a low "whomp" when the potato heats up (TV)
 *   playBoom()       the explosion: a noise blast through a closing low-pass
 *                    filter over a sub-bass drop
 *
 * Browsers create an AudioContext suspended until a user gesture.
 * `unlockPotatoAudio()` resumes it; call it from tap handlers, and use
 * `installAudioUnlock()` to resume on the first touch anywhere. Every call is
 * a silent no-op where audio is unavailable or still locked.
 */

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;

type AudioCtor = typeof AudioContext;

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      // A compressor on the way out keeps the boom loud without clipping.
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.ratio.value = 6;
      master = ctx.createGain();
      master.gain.value = 0.9;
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

/** Resume audio (call from a user gesture: a tap, a click). */
export function unlockPotatoAudio(): void {
  audio();
}

/** Resume audio on the first touch/click anywhere; returns a remover. */
export function installAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => unlockPotatoAudio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

function noise(c: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === c.sampleRate) return noiseBuffer;
  const length = Math.floor(c.sampleRate * 1.6);
  const buffer = c.createBuffer(1, length, c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
  noiseBuffer = buffer;
  return buffer;
}

/** A short enveloped oscillator blip. */
function blip(
  c: AudioContext,
  out: AudioNode,
  { type, from, to, at, dur, vol }: { type: OscillatorType; from: number; to: number; at: number; dur: number; vol: number },
): void {
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(to, at + dur);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(vol, at + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain).connect(out);
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

/** The fuse tick; `heat` 1–3 raises its pitch. */
export function playTick(heat: number): void {
  const a = ready();
  if (!a) return;
  const f = 1100 + Math.max(0, Math.min(3, heat)) * 260;
  blip(a.c, a.out, { type: "square", from: f, to: f * 0.92, at: a.c.currentTime, dur: 0.045, vol: 0.09 });
}

/** A pass was accepted. */
export function playPass(): void {
  const a = ready();
  if (!a) return;
  const t = a.c.currentTime;
  blip(a.c, a.out, { type: "triangle", from: 520, to: 700, at: t, dur: 0.08, vol: 0.22 });
  blip(a.c, a.out, { type: "triangle", from: 780, to: 1180, at: t + 0.07, dur: 0.11, vol: 0.22 });
}

/** The potato heated up a level (1–3): a low whomp that grows with it. */
export function playHeat(level: number): void {
  const a = ready();
  if (!a) return;
  const t = a.c.currentTime;
  const vol = 0.18 + 0.08 * Math.max(1, Math.min(3, level));
  blip(a.c, a.out, { type: "sine", from: 150 + level * 20, to: 60, at: t, dur: 0.45, vol });
}

/** The BOOM. `volume` 0–1. */
export function playBoom(volume = 1): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;

  // Blast: white noise through a low-pass that closes as it decays.
  const src = c.createBufferSource();
  src.buffer = noise(c);
  const lp = c.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.setValueAtTime(2600, t);
  lp.frequency.exponentialRampToValueAtTime(140, t + 1.3);
  const blast = c.createGain();
  blast.gain.setValueAtTime(0.0001, t);
  blast.gain.exponentialRampToValueAtTime(1.0 * volume, t + 0.012);
  blast.gain.exponentialRampToValueAtTime(0.0001, t + 1.5);
  src.connect(lp).connect(blast).connect(out);
  src.start(t);
  src.stop(t + 1.6);

  // Thump: a sub-bass drop under it.
  blip(c, out, { type: "sine", from: 95, to: 32, at: t, dur: 0.9, vol: 0.95 * volume });
  // Crack: a bright transient on top.
  blip(c, out, { type: "sawtooth", from: 420, to: 60, at: t, dur: 0.18, vol: 0.35 * volume });
}
