/**
 * tierRankingFx.ts — S-Tier Ranking's sound effects, synthesised with
 * WebAudio (no audio files ship):
 *
 *   playTierDrop(tier)    phone: a soft wooden "thunk" when an item is placed
 *                         in a tier (a touch higher for the higher tiers)
 *   playRevealTick(tier)  TV: a short tick as an item's tier stamp lands
 *                         (pitch climbs D → S; S gets a bright double tick,
 *                         no agreement a dull one)
 *   playLandWhoosh()      TV: an airy whoosh as a chip flies into its row
 *   playPodiumFanfare()   TV: a short four-note fanfare when the podium appears
 *
 * The app has no phone-wide mute, so the game keeps its own on/off switch
 * (persisted in localStorage per device; phone and TV each show one). Every
 * call is a silent no-op when sound is off, audio is unavailable, or the
 * browser hasn't unlocked audio yet: call `unlockTierAudio()` from a tap, or
 * `installTierAudioUnlock()` to resume on the first touch/key anywhere.
 */

import type { Tier } from "./tierRanking";
import { resumeAudioContext } from "../../lib/mediaResume";

export const TIER_SOUND_STORAGE_KEY = "gamma.tierRanking.sound";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let enabled: boolean | null = null;

type AudioCtor = typeof AudioContext;

// ── On/off switch ────────────────────────────────────────────────────────────

export function tierSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(TIER_SOUND_STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setTierSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(TIER_SOUND_STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockTierAudio();
}

/** Test hook: forget the cached switch so the next read hits storage again. */
export function resetTierSoundForTests(): void {
  enabled = null;
}

// ── Context ──────────────────────────────────────────────────────────────────

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      master = ctx.createGain();
      master.gain.value = 0.45;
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
export function unlockTierAudio(): void {
  if (tierSoundEnabled()) audio();
}

/**
 * Resume audio on the first touch/click/key anywhere; returns a remover.
 * Also tries once straight away: a TV that already had a gesture (typing the
 * room code) may be unlockable now.
 */
export function installTierAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => unlockTierAudio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  unlockTierAudio();
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!tierSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

// ── Building blocks ──────────────────────────────────────────────────────────

/** Deterministic white noise (a small LCG), cached per sample rate. */
function noise(c: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === c.sampleRate) return noiseBuffer;
  const length = Math.floor(c.sampleRate * 0.6);
  const buffer = c.createBuffer(1, length, c.sampleRate);
  const data = buffer.getChannelData(0);
  let s = 0x2f6b1d;
  for (let i = 0; i < length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i] = (s / 0x100000000) * 2 - 1;
  }
  noiseBuffer = buffer;
  return buffer;
}

interface Blip {
  type: OscillatorType;
  from: number;
  to: number;
  at: number;
  dur: number;
  vol: number;
  attack?: number;
}

/** A short enveloped oscillator note with a pitch glide. */
function blip(c: AudioContext, out: AudioNode, { type, from, to, at, dur, vol, attack = 0.005 }: Blip): void {
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(to, at + dur);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(vol, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(gain).connect(out);
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

/** A burst of filtered noise. */
function hiss(
  c: AudioContext,
  out: AudioNode,
  { at, dur, vol, type, from, to, q }: { at: number; dur: number; vol: number; type: BiquadFilterType; from: number; to: number; q: number },
): void {
  const src = c.createBufferSource();
  src.buffer = noise(c);
  const filter = c.createBiquadFilter();
  filter.type = type;
  filter.Q.value = q;
  filter.frequency.setValueAtTime(from, at);
  filter.frequency.exponentialRampToValueAtTime(to, at + dur);
  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(vol, at + dur * 0.35);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  src.connect(filter).connect(gain).connect(out);
  src.start(at);
  src.stop(at + dur + 0.02);
}

/** Pitch step per tier, D lowest → S highest. */
const TIER_STEP: Record<Tier, number> = { D: 0, C: 1, B: 2, A: 3, S: 4 };

// ── Sounds ───────────────────────────────────────────────────────────────────

/** Phone: an item dropped into a tier. A soft, low wooden thunk. */
export function playTierDrop(tier: Tier): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  const base = 150 * Math.pow(1.09, TIER_STEP[tier]);
  // Body: a sine that drops fast, like a block landing on a table.
  blip(c, out, { type: "sine", from: base * 1.6, to: base * 0.7, at: t, dur: 0.14, vol: 0.55 });
  // Knock: a very short low-passed noise click on the attack.
  hiss(c, out, { at: t, dur: 0.045, vol: 0.18, type: "lowpass", from: 1800, to: 500, q: 0.7 });
}

/** TV: an item's tier stamp lands (null = no agreement). */
export function playRevealTick(tier: Tier | null): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  if (tier === null) {
    blip(c, out, { type: "triangle", from: 420, to: 300, at: t, dur: 0.09, vol: 0.22 });
    return;
  }
  const f = 880 * Math.pow(1.12, TIER_STEP[tier]);
  blip(c, out, { type: "triangle", from: f, to: f * 0.82, at: t, dur: 0.06, vol: 0.26 });
  if (tier === "S") {
    blip(c, out, { type: "triangle", from: f * 1.5, to: f * 1.4, at: t + 0.09, dur: 0.12, vol: 0.24 });
  }
}

/** TV: a chip flies from centre stage into its row. */
export function playLandWhoosh(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  hiss(c, out, { at: t, dur: 0.34, vol: 0.22, type: "bandpass", from: 500, to: 2600, q: 1.4 });
  // A faint landing tap at the end of the flight.
  blip(c, out, { type: "sine", from: 260, to: 170, at: t + 0.3, dur: 0.08, vol: 0.14 });
}

/** TV: the round-score podium appears. A short, bright four-note fanfare. */
export function playPodiumFanfare(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  // Brass-ish: a sawtooth through a gentle low-pass, doubled by a triangle.
  const brass = c.createBiquadFilter();
  brass.type = "lowpass";
  brass.frequency.value = 2200;
  brass.Q.value = 0.8;
  brass.connect(out);
  const notes: Array<{ f: number; at: number; dur: number }> = [
    { f: 523.25, at: 0, dur: 0.13 }, // C5
    { f: 659.25, at: 0.13, dur: 0.13 }, // E5
    { f: 783.99, at: 0.26, dur: 0.13 }, // G5
    { f: 1046.5, at: 0.4, dur: 0.6 }, // C6, held
  ];
  for (const n of notes) {
    blip(c, brass, { type: "sawtooth", from: n.f, to: n.f, at: t + n.at, dur: n.dur, vol: 0.12, attack: 0.012 });
    blip(c, out, { type: "triangle", from: n.f, to: n.f, at: t + n.at, dur: n.dur, vol: 0.16, attack: 0.012 });
  }
  // A soft shimmer under the last note.
  hiss(c, out, { at: t + 0.4, dur: 0.5, vol: 0.05, type: "highpass", from: 5000, to: 7000, q: 0.5 });
}
