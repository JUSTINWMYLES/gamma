/**
 * lowballFx.ts — Lowball Marketplace's synthesised sounds (WebAudio, no audio
 * files): a quiet "pop" for each "Ha!" reaction during the Funny Messages
 * reveal (P5).
 *
 *   playReactionPop(kind)  a short bubble pop; its pitch says which reaction
 *                          ("Ha!" bright and rising, "Savage" lower,
 *                          "Cheap!" falling like a price drop)
 *
 * The TV pops for every reaction it floats. A phone pops only for its own
 * taps, and only when no TV is connected (with a TV the room already hears
 * the TV). Pops are throttled so eight players mashing stay a patter, not a
 * roar.
 *
 * The app has no phone-wide mute, so Lowball keeps its own on/off switch
 * (persisted in localStorage, reachable from the phone's reaction bar).
 * Browsers keep an AudioContext suspended until a user gesture:
 * `installLowballAudioUnlock()` resumes it on the first touch or key. Every
 * call is a silent no-op when sound is off, audio is unavailable or it is
 * still locked.
 */

import type { FmReactionKind } from "./lowballMarketplace";
import { resumeAudioContext } from "../../lib/mediaResume";

const STORAGE_KEY = "gamma.lowball.sound";
/** At most one pop per this long; extra reactions float silently. */
const POP_MIN_GAP_S = 0.075;

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let enabled: boolean | null = null;
let lastPopAt = -1;

type AudioCtor = typeof AudioContext;

export function lowballSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setLowballSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockLowballAudio();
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

/** Resume audio (call from a user gesture: a tap, a click). */
export function unlockLowballAudio(): void {
  if (lowballSoundEnabled()) audio();
}

/** Resume audio on the first touch/click/key anywhere; returns a remover. */
export function installLowballAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => unlockLowballAudio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!lowballSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

/** Start/end pitch (Hz) and wave per reaction. */
const POP: Record<FmReactionKind, { from: number; to: number; type: OscillatorType }> = {
  ha: { from: 720, to: 1180, type: "sine" },
  savage: { from: 430, to: 640, type: "triangle" },
  cheap: { from: 980, to: 560, type: "sine" },
};

/**
 * One quiet pop. `volume` 0–1 scales it (the TV passes less when the room is
 * mashing). Returns false when it was skipped (off, locked or throttled).
 */
export function playReactionPop(kind: FmReactionKind, volume = 1): boolean {
  const a = ready();
  if (!a) return false;
  const { c, out } = a;
  const t = c.currentTime;
  if (lastPopAt >= 0 && t - lastPopAt < POP_MIN_GAP_S) return false;
  lastPopAt = t;

  const spec = POP[kind] ?? POP.ha;
  // A little detune so a run of pops doesn't sound like one machine.
  const detune = 1 + (Math.random() - 0.5) * 0.08;
  const peak = 0.14 * Math.max(0, Math.min(1, volume));
  const dur = 0.09;

  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = spec.type;
  osc.frequency.setValueAtTime(spec.from * detune, t);
  osc.frequency.exponentialRampToValueAtTime(spec.to * detune, t + dur * 0.7);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain);
  gain.connect(out);
  osc.start(t);
  osc.stop(t + dur + 0.02);
  return true;
}
