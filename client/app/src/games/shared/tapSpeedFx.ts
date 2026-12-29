/**
 * tapSpeedFx.ts — Tap Speed's phone sounds, synthesised with WebAudio (no
 * audio files): a short click per tap whose pitch climbs with the combo tier,
 * countdown beeps, and a little chime for going through.
 *
 * The app has no phone-wide mute, so Tap Speed keeps its own on/off switch
 * (persisted in localStorage). Every call is a silent no-op when sound is off,
 * audio is unavailable, or the browser hasn't unlocked audio yet (call
 * `unlockTapAudio()` from a touch handler).
 */

const STORAGE_KEY = "gamma.tapSpeed.sound";

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let enabled: boolean | null = null;

type AudioCtor = typeof AudioContext;

export function tapSoundEnabled(): boolean {
  if (enabled === null) {
    try {
      enabled = localStorage.getItem(STORAGE_KEY) !== "off";
    } catch {
      enabled = true;
    }
  }
  return enabled;
}

export function setTapSoundEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    // Private mode / storage blocked: keep the in-memory choice.
  }
  if (on) unlockTapAudio();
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

/** Resume audio (call from a user gesture). */
export function unlockTapAudio(): void {
  if (tapSoundEnabled()) audio();
}

/** Resume audio on the next click/tap/key anywhere (used by TV). */
export function installTapAudioUnlock(): () => void {
  if (typeof window === "undefined") return () => {};
  const onGesture = (): void => unlockTapAudio();
  window.addEventListener("pointerdown", onGesture, { passive: true, capture: true });
  window.addEventListener("keydown", onGesture, { passive: true, capture: true });
  return () => {
    window.removeEventListener("pointerdown", onGesture, { capture: true });
    window.removeEventListener("keydown", onGesture, { capture: true });
  };
}

function ready(): { c: AudioContext; out: GainNode } | null {
  if (!tapSoundEnabled()) return null;
  const c = audio();
  if (!c || !master || c.state !== "running") return null;
  return { c, out: master };
}

function blip(freq: number, durationS: number, type: OscillatorType, peak: number, endFreq = freq): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (endFreq !== freq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + durationS);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(peak, t + 0.004);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + durationS);
  osc.connect(gain);
  gain.connect(out);
  osc.start(t);
  osc.stop(t + durationS + 0.02);
}

const CLICK_FREQ = [540, 720, 960] as const;

/** One tap: a 35 ms click, higher when the combo is HOT / ON FIRE. */
export function playTapClick(tier: 0 | 1 | 2): void {
  const f = CLICK_FREQ[tier];
  blip(f, 0.035, "triangle", 0.35, f * 0.7);
}

/** Countdown tick; `go` is the higher, longer GO beep. */
export function playCountBeep(go: boolean): void {
  if (go) blip(880, 0.22, "square", 0.18, 990);
  else blip(440, 0.12, "square", 0.14);
}

/** Finish-line whistle when the surprise timer expires on TV. */
export function playFinishWhistle(): void {
  const a = ready();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime;
  const osc = c.createOscillator();
  const lfo = c.createOscillator();
  const lfoGain = c.createGain();
  const gain = c.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(2480, t);
  osc.frequency.exponentialRampToValueAtTime(2150, t + 0.34);
  lfo.frequency.value = 34;
  lfoGain.gain.value = 110;
  lfo.connect(lfoGain);
  lfoGain.connect(osc.frequency);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.22, t + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.36);
  osc.connect(gain);
  gain.connect(out);
  osc.start(t);
  lfo.start(t);
  osc.stop(t + 0.4);
  lfo.stop(t + 0.4);
}

/** Going through / winning: a quick rising three-note chime. */
export function playWinChime(): void {
  const a = ready();
  if (!a) return;
  [523, 659, 784].forEach((f, i) => {
    setTimeout(() => blip(f, 0.16, "triangle", 0.3), i * 90);
  });
}
