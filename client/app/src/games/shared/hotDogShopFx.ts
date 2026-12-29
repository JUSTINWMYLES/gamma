/**
 * hotDogShopFx.ts — Hot Dog Shop's sounds, synthesised with WebAudio (no
 * audio files):
 *
 *   startSquirt(kind) / setSquirtFlow(f) / stopSquirt()
 *                   a wet, wobbling squirt that swells with the flow
 *   playLineDing()  the meter reached the fill line
 *   playOverflow()  a low "blorp" as it runs past the line
 *   playSplat()     a dull splat (a miss on the counter; the TV's sloppiest dog)
 *   playServe(perfect)  the send-off whoosh (+ a second ding for a perfect dog)
 *   playCountBeep(go), playWinChime()
 *
 * The app has no phone-wide mute, so the game keeps its own on/off switch,
 * remembered on the device. Every call is a silent no-op when sound is off,
 * audio is unavailable, or the browser has not unlocked audio yet (call
 * `unlockHotDogAudio()` from a touch).
 */

const STORAGE_KEY = "gamma.hotDogShop.sound";

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noise: AudioBuffer | null = null;
let enabled: boolean | null = null;

type AudioCtor = typeof AudioContext;

export function hotDogSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setHotDogSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockHotDogAudio();
  else stopSquirt();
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
      master.gain.value = 0.55;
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
export function unlockHotDogAudio(): void {
  if (hotDogSoundEnabled()) audio();
}

/** Resume audio on the next click/tap/key anywhere (used by TV). */
export function installHotDogAudioUnlock(): () => void {
  if (typeof window === "undefined") return () => {};
  const onGesture = (): void => unlockHotDogAudio();
  window.addEventListener("pointerdown", onGesture, { passive: true, capture: true });
  window.addEventListener("keydown", onGesture, { passive: true, capture: true });
  return () => {
    window.removeEventListener("pointerdown", onGesture, { capture: true });
    window.removeEventListener("keydown", onGesture, { capture: true });
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!hotDogSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

function noiseBuffer(c: AudioContext): AudioBuffer {
  if (!noise || noise.sampleRate !== c.sampleRate) {
    const len = Math.floor(c.sampleRate * 1.0);
    noise = c.createBuffer(1, len, c.sampleRate);
    const data = noise.getChannelData(0);
    // Deterministic noise (a tiny LCG): no Math.random() needed for a hiss.
    let s = 0x2468ace;
    for (let i = 0; i < len; i++) {
      s = (Math.imul(1664525, s) + 1013904223) >>> 0;
      data[i] = (s / 0x100000000) * 2 - 1;
    }
  }
  return noise;
}

function blip(freq: number, durationS: number, type: OscillatorType, peak: number, endFreq = freq, delayS = 0): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime + delayS;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (endFreq !== freq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + durationS);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(peak, t + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + durationS);
  osc.connect(gain);
  gain.connect(out);
  osc.start(t);
  osc.stop(t + durationS + 0.03);
}

function noiseBurst(durationS: number, filter: BiquadFilterType, from: number, to: number, peak: number, delayS = 0): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime + delayS;
  const src = c.createBufferSource();
  src.buffer = noiseBuffer(c);
  const f = c.createBiquadFilter();
  f.type = filter;
  f.frequency.setValueAtTime(from, t);
  f.frequency.exponentialRampToValueAtTime(to, t + durationS);
  f.Q.value = 0.9;
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + durationS);
  src.connect(f);
  f.connect(g);
  g.connect(out);
  src.start(t);
  src.stop(t + durationS + 0.05);
}

// ── The squirt (continuous while squeezing) ──────────────────────────────────

interface Squirt {
  src: AudioBufferSourceNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  lfo: OscillatorNode;
  lfoGain: GainNode;
  base: number;
}
let squirt: Squirt | null = null;

/** Start the squirt hiss (ketchup sits a little lower than mustard). */
export function startSquirt(kind: "ketchup" | "mustard"): void {
  stopSquirt();
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const src = c.createBufferSource();
  src.buffer = noiseBuffer(c);
  src.loop = true;
  const filter = c.createBiquadFilter();
  filter.type = "bandpass";
  const base = kind === "ketchup" ? 520 : 700;
  filter.frequency.value = base;
  filter.Q.value = 3.2;
  // A fast wobble on the filter: the wet "blblbl" of a squeezy bottle.
  const lfo = c.createOscillator();
  lfo.frequency.value = 17;
  const lfoGain = c.createGain();
  lfoGain.gain.value = base * 0.35;
  lfo.connect(lfoGain);
  lfoGain.connect(filter.frequency);
  const gain = c.createGain();
  gain.gain.value = 0.0001;
  src.connect(filter);
  filter.connect(gain);
  gain.connect(out);
  src.start();
  lfo.start();
  squirt = { src, filter, gain, lfo, lfoGain, base };
  // The opening "pfft" of the nozzle.
  noiseBurst(0.07, "highpass", 2400, 900, 0.12);
}

/** 0–1: how hard the bottle is squirting right now. */
export function setSquirtFlow(f: number): void {
  if (!squirt || !ctx) return;
  const v = Math.max(0, Math.min(1, f));
  const t = ctx.currentTime;
  squirt.gain.gain.setTargetAtTime(0.02 + v * 0.22, t, 0.03);
  squirt.filter.frequency.setTargetAtTime(squirt.base * (0.8 + v * 0.9), t, 0.05);
  squirt.lfo.frequency.setTargetAtTime(12 + v * 14, t, 0.05);
}

export function stopSquirt(): void {
  const s = squirt;
  squirt = null;
  if (!s || !ctx) return;
  const t = ctx.currentTime;
  try {
    s.gain.gain.setTargetAtTime(0.0001, t, 0.03);
    s.src.stop(t + 0.15);
    s.lfo.stop(t + 0.15);
  } catch {
    // Already stopped.
  }
}

// ── One-shots ────────────────────────────────────────────────────────────────

/** The meter reached the fill line: a bright little bell. */
export function playLineDing(): void {
  blip(1318, 0.5, "sine", 0.22);
  blip(2637, 0.3, "sine", 0.06);
}

/** Running past the line: a low wet blorp. */
export function playOverflow(): void {
  blip(220, 0.16, "sine", 0.24, 90);
  noiseBurst(0.1, "lowpass", 900, 300, 0.08);
}

/** A splat on the counter. */
export function playSplat(): void {
  blip(160, 0.14, "triangle", 0.26, 55);
  noiseBurst(0.16, "lowpass", 1400, 220, 0.16);
}

/** The send-off: a whoosh to the right; a perfect dog gets a second ding. */
export function playServe(perfect: boolean): void {
  noiseBurst(0.32, "bandpass", 400, 2600, 0.13);
  blip(988, 0.35, "sine", 0.16, 988, 0.05);
  if (perfect) blip(1480, 0.45, "sine", 0.18, 1480, 0.16);
}

/** Countdown tick; `go` is the higher, longer GO beep. */
export function playCountBeep(go: boolean): void {
  if (go) blip(880, 0.22, "square", 0.16, 990);
  else blip(440, 0.12, "square", 0.12);
}

/** Going through / winning: a quick rising chime. */
export function playWinChime(): void {
  [523, 659, 784, 1047].forEach((f, i) => blip(f, 0.18, "triangle", 0.26, f, i * 0.09));
}
