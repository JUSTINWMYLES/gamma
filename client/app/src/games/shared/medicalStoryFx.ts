/**
 * medicalStoryFx.ts — Medical Story's TV sound effects, synthesised with
 * WebAudio (no audio files ship):
 *
 *   playSiren()      a short two-tone "nee-naw" as the ambulance arrives
 *   playHeartbeat()  one soft "lub-dub" thump (the drumroll's beat)
 *   playReveal()     a bright rising chime when a winner is revealed
 *
 * Browsers keep an AudioContext suspended until a user gesture;
 * `installMedicalStoryAudioUnlock()` resumes it on the first touch or key.
 * Every call is a silent no-op where audio is unavailable or still locked.
 */

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let out: GainNode | null = null;

type AudioCtor = typeof AudioContext;

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      out = ctx.createGain();
      out.gain.value = 0.5;
      out.connect(ctx.destination);
    } catch {
      ctx = null;
      out = null;
      return null;
    }
  }
  // Suspended, or interrupted by a call: resume now, or on the next tap.
  void resumeAudioContext(ctx);
  return ctx;
}

function ready(): { c: AudioContext; dest: GainNode } | null {
  const c = audio();
  if (!c || !out || c.state !== "running") return null;
  return { c, dest: out };
}

/** Resume audio on the first touch/click/key anywhere; returns a remover. */
export function installMedicalStoryAudioUnlock(): () => void {
  if (typeof document === "undefined") return () => {};
  const onGesture = () => void audio();
  document.addEventListener("pointerdown", onGesture, { passive: true });
  document.addEventListener("keydown", onGesture);
  // A TV that already had a gesture (typing the room code) may be unlockable now.
  void audio();
  return () => {
    document.removeEventListener("pointerdown", onGesture);
    document.removeEventListener("keydown", onGesture);
  };
}

function tone(c: AudioContext, dest: AudioNode, type: OscillatorType, freq: number, start: number, length: number, peak: number): OscillatorNode {
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(peak, start + 0.02);
  gain.gain.setValueAtTime(peak, start + Math.max(0.03, length - 0.06));
  gain.gain.exponentialRampToValueAtTime(0.0001, start + length);
  osc.connect(gain);
  gain.connect(dest);
  osc.start(start);
  osc.stop(start + length + 0.02);
  return osc;
}

export function playSiren(): void {
  const a = ready();
  if (!a) return;
  const t = a.c.currentTime;
  for (let i = 0; i < 4; i++) {
    tone(a.c, a.dest, "triangle", i % 2 ? 660 : 880, t + i * 0.36, 0.34, 0.16);
  }
}

export function playHeartbeat(): void {
  const a = ready();
  if (!a) return;
  const t = a.c.currentTime;
  for (const [offset, peak] of [[0, 0.5], [0.16, 0.35]] as const) {
    const osc = tone(a.c, a.dest, "sine", 70, t + offset, 0.14, peak);
    osc.frequency.exponentialRampToValueAtTime(42, t + offset + 0.14);
  }
}

export function playReveal(): void {
  const a = ready();
  if (!a) return;
  const t = a.c.currentTime;
  [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
    tone(a.c, a.dest, "triangle", freq, t + i * 0.07, i === 3 ? 0.6 : 0.18, 0.14);
  });
}
