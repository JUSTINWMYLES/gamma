/**
 * streetMatchFx.ts — Street Match's sound effects, synthesised with WebAudio
 * (no audio files ship):
 *
 *   playConfirmTock()      phone: soft two-note lock-in tock (prompt / guess)
 *   playShutterSnap()      phone: crisp camera shutter when framing a street view
 *   playGlobeFlyWhoosh()   TV: airy globe fly-in whoosh as the map zooms to a spot
 *   playGuessPop()         TV: soft pop as each guess arrives (throttled)
 *   playSpotReveal(anyHit) TV: bright reveal chord for each spot's true prompt
 *   playStreetFanfare()    TV: celebratory round-end standings fanfare
 */

import { createFxEngine } from "./webAudioFx";

export const STREET_MATCH_SOUND_STORAGE_KEY = "gamma.streetMatch.sound";

const fx = createFxEngine(STREET_MATCH_SOUND_STORAGE_KEY, { masterVolume: 0.55 });

let lastPopAt = 0;

export function streetMatchSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setStreetMatchSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetStreetMatchSoundForTests(): void {
  lastPopAt = 0;
  fx.resetForTests();
}

export function unlockStreetMatchAudio(): void {
  fx.unlock();
}

export function installStreetMatchAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Soft two-note confirmation tock for prompt/guess lock-in. */
export function playConfirmTock(): void {
  fx.tone({ freq: 523, dur: 0.08, type: "triangle", vol: 0.16, attack: 0.003 });
  fx.tone({ freq: 698, dur: 0.12, type: "triangle", vol: 0.16, delay: 0.055, attack: 0.003 });
}

/** Mechanical camera shutter click when locking in a Street View frame. */
export function playShutterSnap(): void {
  fx.noiseBurst({ dur: 0.032, filter: "highpass", from: 2900, to: 1700, q: 1.2, vol: 0.22, attack: 0.002 });
  fx.noiseBurst({ dur: 0.045, filter: "bandpass", from: 2100, to: 880, q: 1.4, vol: 0.18, delay: 0.042, attack: 0.002 });
  fx.tone({ freq: 190, endFreq: 90, dur: 0.05, type: "triangle", vol: 0.14, delay: 0.038 });
}

/** Airy globe swoop as the TV flies across the map to the next location. */
export function playGlobeFlyWhoosh(): void {
  fx.noiseBurst({ dur: 0.48, filter: "bandpass", from: 320, to: 1450, q: 1.1, vol: 0.16, attack: 0.08 });
  fx.tone({ freq: 240, endFreq: 480, dur: 0.34, type: "sine", vol: 0.11, delay: 0.06, attack: 0.06 });
}

/** Soft pop on TV when a player submits a guess (throttled). */
export function playGuessPop(): void {
  const now = Date.now();
  if (now - lastPopAt < 110) return;
  lastPopAt = now;
  fx.tone({ freq: 460, endFreq: 740, dur: 0.085, type: "sine", vol: 0.15, attack: 0.004 });
}

/** Reveal chord when a spot's true prompt is unmasked on TV. */
export function playSpotReveal(anyCorrect = true): void {
  if (anyCorrect) {
    [523, 659, 784].forEach((f, i) =>
      fx.tone({ freq: f, dur: 0.22, type: "triangle", vol: 0.17, delay: i * 0.06 }),
    );
  } else {
    fx.tone({ freq: 440, dur: 0.14, type: "triangle", vol: 0.15 });
    fx.tone({ freq: 392, dur: 0.22, type: "triangle", vol: 0.15, delay: 0.09 });
  }
}

/** Round-end standings fanfare on TV. */
export function playStreetFanfare(): void {
  [523, 659, 784, 1047].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 3 ? 0.38 : 0.16, type: "triangle", vol: 0.2, delay: i * 0.085 }),
  );
}
