/**
 * paintMatchFx.ts — Paint Match's sound effects, synthesised with WebAudio (no
 * audio files ship):
 *
 *   playPaintPlop(bucketIndex)  phone: wet paint droplet plop per slider bucket
 *   playPaintClear()            phone: quick rinse swish when clearing the pot
 *   playPaintLock()             phone: paint-can lid snap on color lock-in
 *   playSubmitPop()             TV: soft pop as each player locks in
 *   playRevealTick(step, total) TV: rising xylophone tick as each % match lands
 */

import { createFxEngine } from "./webAudioFx";

export const PAINT_MATCH_SOUND_STORAGE_KEY = "gamma.paintMatch.sound";

const fx = createFxEngine(PAINT_MATCH_SOUND_STORAGE_KEY, { masterVolume: 0.55 });

// Distinct pentatonic plop pitches for Red, Yellow, Blue, White, Black.
const BUCKET_FREQS = [330, 392, 440, 523, 277] as const;

let lastPlopAt = 0;
let lastSubmitPopAt = 0;

export function paintSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setPaintSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetPaintSoundForTests(): void {
  lastPlopAt = 0;
  lastSubmitPopAt = 0;
  fx.resetForTests();
}

export function unlockPaintAudio(): void {
  fx.unlock();
}

export function installPaintAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Wet paint droplet plop as paint pours into the pot (throttled). */
export function playPaintPlop(bucketIndex: number): void {
  const now = Date.now();
  if (now - lastPlopAt < 95) return;
  lastPlopAt = now;
  const base = BUCKET_FREQS[Math.abs(bucketIndex) % BUCKET_FREQS.length];
  fx.tone({ freq: base * 0.72, endFreq: base * 1.45, dur: 0.085, type: "sine", vol: 0.17, attack: 0.004 });
}

/** Soft water rinse swish when clearing the paint pot. */
export function playPaintClear(): void {
  fx.noiseBurst({ dur: 0.18, filter: "bandpass", from: 1600, to: 520, q: 1.3, vol: 0.15 });
  fx.tone({ freq: 380, endFreq: 210, dur: 0.11, type: "sine", vol: 0.1 });
}

/** Paint-can lid snap + lock confirmation chime. */
export function playPaintLock(): void {
  fx.tone({ freq: 240, endFreq: 110, dur: 0.06, type: "triangle", vol: 0.22, attack: 0.002 });
  fx.noiseBurst({ dur: 0.04, filter: "highpass", from: 1800, to: 1100, q: 1.0, vol: 0.13, attack: 0.002 });
  fx.tone({ freq: 659, dur: 0.14, type: "sine", vol: 0.15, delay: 0.04 });
  fx.tone({ freq: 880, dur: 0.2, type: "sine", vol: 0.16, delay: 0.1 });
}

/** Soft pop on TV when another player locks in their color (throttled). */
export function playSubmitPop(): void {
  const now = Date.now();
  if (now - lastSubmitPopAt < 110) return;
  lastSubmitPopAt = now;
  fx.tone({ freq: 480, endFreq: 720, dur: 0.08, type: "sine", vol: 0.14, attack: 0.004 });
}

/** Rising reveal tick as each player's match card flips onto the TV. */
export function playRevealTick(step: number, total: number): void {
  const ratio = total > 1 ? Math.max(0, Math.min(1, step / (total - 1))) : 1;
  const freq = 420 * Math.pow(2, ratio * 0.9);
  const isWinner = step === total - 1;
  fx.tone({ freq, dur: isWinner ? 0.24 : 0.11, type: "triangle", vol: isWinner ? 0.2 : 0.14, attack: 0.003 });
  if (isWinner) {
    fx.tone({ freq: freq * 1.25, dur: 0.3, type: "sine", vol: 0.18, delay: 0.07 });
  }
}
