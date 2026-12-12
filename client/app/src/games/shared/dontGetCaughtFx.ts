/**
 * dontGetCaughtFx.ts — Don't Get Caught's TV sound cues, synthesised with
 * WebAudio (no audio files), kept quiet under the game's music:
 *
 *   playAlert()  a soft two-note "huh?" when a guard notices someone
 *   playChase()  a short rising siren when a guard gives chase
 *   playCatch()  a low thud + buzz on a catch
 *   playCoin()   a bright two-note ding on a coin pickup
 *
 * The TV joined with a tap, so its page already has user activation and an
 * AudioContext can start. Every call is a silent no-op where audio is
 * unavailable or still suspended.
 */

import { resumeAudioContext } from "../../lib/mediaResume";

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

type AudioCtor = typeof AudioContext;

function audio(): { c: AudioContext; out: GainNode } | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const Ctor: AudioCtor | undefined =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      master = ctx.createGain();
      master.gain.value = 0.35;
      master.connect(ctx.destination);
    } catch {
      ctx = null;
      master = null;
      return null;
    }
  }
  // Suspended, or interrupted by a call: resume now, or on the next tap.
  void resumeAudioContext(ctx);
  if (!master || ctx.state !== "running") return null;
  return { c: ctx, out: master };
}

function tone(
  freq: number,
  start: number,
  dur: number,
  type: OscillatorType,
  peak: number,
  endFreq = freq,
): void {
  const a = audio();
  if (!a) return;
  const { c, out } = a;
  const t = c.currentTime + start;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (endFreq !== freq) osc.frequency.exponentialRampToValueAtTime(endFreq, t + dur);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(peak, t + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain);
  gain.connect(out);
  osc.start(t);
  osc.stop(t + dur + 0.02);
}

export function playAlert(): void {
  tone(520, 0, 0.09, "triangle", 0.25);
  tone(700, 0.1, 0.12, "triangle", 0.25);
}

export function playChase(): void {
  tone(600, 0, 0.18, "square", 0.12, 900);
  tone(600, 0.2, 0.18, "square", 0.12, 900);
}

export function playCatch(): void {
  tone(160, 0, 0.32, "sine", 0.6, 60);
  tone(110, 0.02, 0.25, "sawtooth", 0.12, 70);
}

export function playCoin(): void {
  tone(988, 0, 0.08, "square", 0.12);
  tone(1319, 0.07, 0.18, "square", 0.12);
}
