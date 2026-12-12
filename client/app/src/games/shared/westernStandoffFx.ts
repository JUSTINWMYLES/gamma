/**
 * westernStandoffFx.ts — Western Standoff's synthesised sound (WebAudio, no
 * audio file): the TV's "False start!" buzzer. The duelists stand back-to-back,
 * so at least one of them faces away from the TV; the buzzer tells the room
 * the draw was called off before anyone looks round. (The draw itself is the
 * existing `/whip_crack.wav`.)
 *
 * TV only, like Hot Potato's boom: the TV page has no per-game switch and its
 * music follows the app's music setting. Browsers keep an AudioContext
 * suspended until a user gesture; `installStandoffAudioUnlock()` resumes it on
 * the first touch/click/key. Every call is a silent no-op where audio is
 * unavailable or still locked.
 */

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

type AudioCtor = typeof AudioContext;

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

/** Resume audio on the first touch/click/key anywhere; returns a remover. */
export function installStandoffAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => {
    audio();
  };
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  // A TV that already had a gesture (typing the room code) can start now.
  audio();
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

function tone(c: AudioContext, out: AudioNode, from: number, to: number, at: number, dur: number, vol: number): void {
  const osc = c.createOscillator();
  const lp = c.createBiquadFilter();
  const gain = c.createGain();
  osc.type = "sawtooth";
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(to, at + dur);
  // Take the rasp off the sawtooth so it buzzes rather than screeches.
  lp.type = "lowpass";
  lp.frequency.value = 1400;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(vol, at + 0.01);
  gain.gain.setValueAtTime(vol, at + dur * 0.75);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(lp).connect(gain).connect(out);
  osc.start(at);
  osc.stop(at + dur + 0.02);
}

/** "False start!": two short falling buzzes (~0.45 s). */
export function playFalseStartBuzz(): void {
  const a = ready();
  if (!a) return;
  const t = a.c.currentTime;
  tone(a.c, a.out, 220, 180, t, 0.17, 0.32);
  tone(a.c, a.out, 196, 140, t + 0.22, 0.22, 0.32);
}
