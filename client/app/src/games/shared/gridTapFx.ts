/**
 * gridTapFx.ts — Grid Tap Colors' sound effects, synthesised with WebAudio
 * (no audio files ship):
 *
 *   playTapBlip(n, total)  phone: a quiet blip as a lit phone is tapped; the
 *                          pitch climbs a pentatonic scale through the run
 *                          (tap 1 low … tap 10 high), the last tap sparkles
 *   playWrongBuzz()        phone: a short low buzz when an unlit phone is
 *                          slapped mid-run (the wrong cell)
 *   playCountBeep(go)      phone + TV: 3 · 2 · 1 ticks and a brighter GO
 *   playPrizeChime()       phone (a prize winner) + TV (each award card that
 *                          lands): a bright four-note arpeggio
 *
 * The app has no phone-wide mute, so the game keeps its own on/off switch
 * (persisted in localStorage per device; the phone shows it on the
 * placement and awards screens, the TV in a corner). Every call is a silent
 * no-op when sound is off, audio is unavailable, or the browser hasn't
 * unlocked audio yet: call `unlockGridAudio()` from a tap, or
 * `installGridAudioUnlock()` to resume on the first touch/key anywhere.
 */

export const GRID_SOUND_STORAGE_KEY = "gamma.gridTap.sound";

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let enabled: boolean | null = null;

type AudioCtor = typeof AudioContext;

// ── On/off switch ────────────────────────────────────────────────────────────

export function gridSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(GRID_SOUND_STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setGridSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(GRID_SOUND_STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockGridAudio();
}

/** Test hook: forget the cached switch so the next read hits storage again. */
export function resetGridSoundForTests(): void {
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

/** Resume audio (call from a user gesture: a tap, a click, a key). */
export function unlockGridAudio(): void {
  if (gridSoundEnabled()) audio();
}

/**
 * Resume audio on the first touch/click/key anywhere; returns a remover.
 * Also tries once straight away: a page that already had a gesture (typing
 * the room code, joining) may be unlockable now.
 */
export function installGridAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => unlockGridAudio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("touchstart", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  unlockGridAudio();
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("touchstart", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!gridSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

// ── Building block ───────────────────────────────────────────────────────────

interface Note {
  type: OscillatorType;
  from: number;
  to?: number;
  at: number;
  dur: number;
  vol: number;
  attack?: number;
  /** Optional low-pass cut-off (softens square/saw buzzes). */
  lowpass?: number;
}

/** A short enveloped oscillator note with an optional pitch glide. */
function note(c: AudioContext, out: AudioNode, { type, from, to = from, at, dur, vol, attack = 0.004, lowpass }: Note): void {
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(to, at + dur);
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(vol, at + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  if (lowpass) {
    const filter = c.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = lowpass;
    osc.connect(filter).connect(gain).connect(out);
  } else {
    osc.connect(gain).connect(out);
  }
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

// ── Pitch ────────────────────────────────────────────────────────────────────

/** Major pentatonic steps (semitones) — any two in a row sound good together. */
const PENTATONIC = [0, 2, 4, 7, 9] as const;
const BLIP_BASE_HZ = 523.25; // C5

/**
 * Pitch of the blip for tap `tapNumber` (1-based) of a `totalTaps` run:
 * climbs the pentatonic scale, two octaves over a 10-tap run (C5 … A6).
 * Longer or shorter runs are spread over the same range.
 */
export function tapBlipFreq(tapNumber: number, totalTaps: number): number {
  const total = Math.max(1, Math.floor(totalTaps) || 1);
  const i = Math.min(total - 1, Math.max(0, Math.floor(tapNumber) - 1));
  const step = total > 1 ? Math.round((i * 9) / (total - 1)) : 0;
  const semis = PENTATONIC[step % 5] + 12 * Math.floor(step / 5);
  return BLIP_BASE_HZ * Math.pow(2, semis / 12);
}

// ── Sounds ───────────────────────────────────────────────────────────────────

/** Phone: a lit phone was tapped — a soft blip that climbs through the run. */
export function playTapBlip(tapNumber: number, totalTaps: number): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  const f = tapBlipFreq(tapNumber, totalTaps);
  note(c, out, { type: "triangle", from: f, to: f * 1.06, at: t, dur: 0.09, vol: 0.22 });
  note(c, out, { type: "sine", from: f * 2, at: t, dur: 0.05, vol: 0.06 });
  if (tapNumber >= totalTaps) {
    // Last tap of the run: a little sparkle on top.
    note(c, out, { type: "triangle", from: f * 1.5, at: t + 0.08, dur: 0.16, vol: 0.14 });
    note(c, out, { type: "sine", from: f * 2, at: t + 0.15, dur: 0.22, vol: 0.1 });
  }
}

/** Phone: an unlit phone was slapped mid-run — a short, low, buzzy "nope". */
export function playWrongBuzz(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  note(c, out, { type: "square", from: 110, to: 92, at: t, dur: 0.17, vol: 0.09, lowpass: 900 });
  note(c, out, { type: "sawtooth", from: 116, to: 96, at: t, dur: 0.17, vol: 0.06, lowpass: 700 });
}

/** 3 · 2 · 1 tick; `go` is the brighter, rising GO beep. */
export function playCountBeep(go: boolean): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  if (go) {
    note(c, out, { type: "triangle", from: 988, to: 1319, at: t, dur: 0.26, vol: 0.2 });
    note(c, out, { type: "sine", from: 1976, at: t, dur: 0.18, vol: 0.05 });
  } else {
    note(c, out, { type: "triangle", from: 659, at: t, dur: 0.12, vol: 0.16 });
  }
}

/** A prize landed: a bright four-note arpeggio with a soft shimmer. */
export function playPrizeChime(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  [1047, 1319, 1568, 2093].forEach((f, i) => {
    note(c, out, { type: "triangle", from: f, at: t + i * 0.07, dur: 0.34, vol: 0.16 });
  });
  note(c, out, { type: "sine", from: 4186, at: t + 0.28, dur: 0.4, vol: 0.03 });
}
