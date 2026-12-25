/**
 * wantedAdFx.ts — Wanted Ad's sound effects, synthesised with WebAudio so no
 * audio file ships (phone and TV, web and the mobile app alike):
 *
 *   playPinThunk()     a poster hits the wanted wall: a soft wooden thunk
 *                      with the tick of the tack going in
 *   playStamp()        the CAPTURED rubber stamp: a paper slap and a thud
 *   playWinnerSting()  a short bluesy harmonica figure for the winning poster
 *   playConfirm()      a soft two-note "tock" when your vote (or your outlaw,
 *                      or your poster) is locked in
 *
 * The app has no device-wide mute, so Wanted Ad keeps its own on/off switch
 * (persisted in localStorage, shared by the phone and the TV page on one
 * device). Every call is a silent no-op when sound is off, audio is
 * unavailable, or the browser hasn't unlocked audio yet: call
 * `unlockWantedAudio()` from a touch handler, or `installWantedAudioUnlock()`
 * once to resume on the first touch or key anywhere.
 *
 * The TV plays background music under this game, so every sound is short and
 * sits well below it.
 */

const STORAGE_KEY = "gamma.wantedAd.sound";

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let enabled: boolean | null = null;

type AudioCtor = typeof AudioContext;

// ── The switch ───────────────────────────────────────────────────────────────

export function wantedSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setWantedSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockWantedAudio();
}

// ── Audio context ────────────────────────────────────────────────────────────

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      master = ctx.createGain();
      master.gain.value = 0.5;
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

/** Resume audio (call from a user gesture: a tap, a click, a key). */
export function unlockWantedAudio(): void {
  if (wantedSoundEnabled()) audio();
}

/**
 * Resume audio on the first touch/click/key anywhere; returns a remover.
 * Also tries once straight away: a TV that already had a gesture (typing
 * the room code) may be unlockable now.
 */
export function installWantedAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => unlockWantedAudio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  unlockWantedAudio();
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!wantedSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

function noise(c: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === c.sampleRate) return noiseBuffer;
  const length = Math.floor(c.sampleRate * 0.5);
  const buffer = c.createBuffer(1, length, c.sampleRate);
  const data = buffer.getChannelData(0);
  // Sound texture only (not game logic), so Math.random is fine here.
  for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
  noiseBuffer = buffer;
  return buffer;
}

// ── Building blocks ──────────────────────────────────────────────────────────

/** A short enveloped oscillator sweep. */
function blip(
  c: AudioContext,
  out: AudioNode,
  { type, from, to, at, dur, vol }: { type: OscillatorType; from: number; to: number; at: number; dur: number; vol: number },
): void {
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(to, at + dur);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(vol, at + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain).connect(out);
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

/** A filtered noise burst (paper, wood, the tack). */
function burst(
  c: AudioContext,
  out: AudioNode,
  { filter, freq, q, at, dur, vol }: { filter: BiquadFilterType; freq: number; q: number; at: number; dur: number; vol: number },
): void {
  const src = c.createBufferSource();
  src.buffer = noise(c);
  const f = c.createBiquadFilter();
  f.type = filter;
  f.frequency.setValueAtTime(freq, at);
  f.Q.value = q;
  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(vol, at + 0.003);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  src.connect(f).connect(gain).connect(out);
  src.start(at);
  src.stop(at + dur + 0.02);
}

/**
 * One harmonica note: two reeds (a sawtooth and a slightly sharp square)
 * through a band-pass "cupped hands" filter, with a gentle vibrato that
 * swells in, and an optional scoop up into the pitch (a blues bend).
 */
function reed(
  c: AudioContext,
  out: AudioNode,
  { freq, at, dur, vol, bend = 0 }: { freq: number; at: number; dur: number; vol: number; bend?: number },
): void {
  const end = at + dur;
  const bp = c.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = 1250;
  bp.Q.value = 0.8;
  const lp = c.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = 3200;
  const env = c.createGain();
  env.gain.setValueAtTime(0.0001, at);
  env.gain.exponentialRampToValueAtTime(vol, at + 0.035);
  env.gain.setValueAtTime(vol, Math.max(at + 0.04, end - 0.09));
  env.gain.exponentialRampToValueAtTime(0.0001, end);
  bp.connect(lp).connect(env).connect(out);

  const lfo = c.createOscillator();
  lfo.type = "sine";
  lfo.frequency.value = 5.6;
  const depth = c.createGain();
  depth.gain.setValueAtTime(0, at);
  depth.gain.linearRampToValueAtTime(freq * 0.007, at + Math.min(0.25, dur * 0.6));
  lfo.connect(depth);

  const voices: Array<[OscillatorType, number]> = [["sawtooth", 0], ["square", 7]];
  for (const [type, detune] of voices) {
    const osc = c.createOscillator();
    osc.type = type;
    osc.detune.value = detune;
    osc.frequency.setValueAtTime(bend > 0 ? freq * (1 - bend) : freq, at);
    if (bend > 0) osc.frequency.exponentialRampToValueAtTime(freq, at + 0.08);
    depth.connect(osc.frequency);
    const g = c.createGain();
    g.gain.value = type === "square" ? 0.45 : 0.7;
    osc.connect(g).connect(bp);
    osc.start(at);
    osc.stop(end + 0.03);
  }
  lfo.start(at);
  lfo.stop(end + 0.03);
}

// ── The cues ─────────────────────────────────────────────────────────────────

/** A poster lands on the wanted wall and the tack goes in. */
export function playPinThunk(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  // The board: a low, damped knock.
  blip(c, out, { type: "sine", from: 190, to: 72, at: t, dur: 0.16, vol: 0.32 });
  burst(c, out, { filter: "lowpass", freq: 700, q: 0.7, at: t, dur: 0.07, vol: 0.18 });
  // The tack: a tiny bright tick just after.
  burst(c, out, { filter: "bandpass", freq: 3200, q: 3, at: t + 0.035, dur: 0.03, vol: 0.12 });
}

/** CAPTURED: the rubber stamp slaps the paper and thuds onto the desk. */
export function playStamp(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  burst(c, out, { filter: "highpass", freq: 2200, q: 0.7, at: t, dur: 0.025, vol: 0.16 });
  burst(c, out, { filter: "lowpass", freq: 900, q: 0.9, at: t + 0.01, dur: 0.11, vol: 0.4 });
  blip(c, out, { type: "sine", from: 135, to: 48, at: t + 0.01, dur: 0.22, vol: 0.5 });
}

/**
 * The winner: a short bluesy harmonica figure (about 1.2 s): a scooped
 * G up to A, a quick C, then a long A with a minor third on top, the vibrato
 * swelling in.
 */
export function playWinnerSting(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime + 0.02;
  reed(c, out, { freq: 392, at: t, dur: 0.16, vol: 0.11, bend: 0.05 });
  reed(c, out, { freq: 440, at: t + 0.15, dur: 0.15, vol: 0.12 });
  reed(c, out, { freq: 523.25, at: t + 0.29, dur: 0.17, vol: 0.12 });
  reed(c, out, { freq: 440, at: t + 0.46, dur: 0.72, vol: 0.13, bend: 0.06 });
  reed(c, out, { freq: 523.25, at: t + 0.5, dur: 0.68, vol: 0.05 });
}

/** Your vote (or outlaw, or poster) is locked in: a soft two-note tock. */
export function playConfirm(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  blip(c, out, { type: "triangle", from: 620, to: 600, at: t, dur: 0.09, vol: 0.14 });
  blip(c, out, { type: "triangle", from: 930, to: 900, at: t + 0.075, dur: 0.14, vol: 0.12 });
}

// ── Timing and replay guards (shared by the phone and the TV) ────────────────

/**
 * When each cue should sound, in ms after its screen appears, so it lands
 * with the animation:
 * - `pin`: the tack pops on at 320–330 ms and overshoots (both devices);
 * - `stamp`: WantedStamp's thump is 340 ms and hits the paper at ~60 %;
 * - `sting`: after the stamp has settled.
 * Reduced motion keeps the tack's delay (only durations are clamped) but the
 * stamp shows at once.
 */
export function cueDelayMs(cue: "pin" | "stamp" | "sting", reducedMotion: boolean): number {
  if (cue === "pin") return reducedMotion ? 330 : 400;
  if (cue === "stamp") return reducedMotion ? 0 : 190;
  return reducedMotion ? 350 : 640;
}

/**
 * A one-shot gate: `gate(key)` is true the first time a key is seen and
 * false after that, so a resync (the server replays the current poster or
 * the result) never plays the same cue twice.
 */
export function createCueGate(limit = 64): (key: string) => boolean {
  const seen: string[] = [];
  return (key: string) => {
    if (seen.includes(key)) return false;
    seen.push(key);
    if (seen.length > limit) seen.shift();
    return true;
  };
}

/** Pending cue timers for one component, cleared together. */
export function createCueTimers(): { after: (ms: number, fn: () => void) => void; clear: () => void } {
  let timers: ReturnType<typeof setTimeout>[] = [];
  return {
    after(ms, fn) {
      const id = setTimeout(() => {
        timers = timers.filter((t) => t !== id);
        fn();
      }, Math.max(0, ms));
      timers.push(id);
    },
    clear() {
      for (const id of timers) clearTimeout(id);
      timers = [];
    },
  };
}
