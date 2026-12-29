/**
 * fireMatchFx.ts — Camp Fire's sound effects, synthesised with WebAudio (no
 * audio files ship):
 *
 *   playMatchStrike(swipe)    phone: scratchy match-striker flint + spark pop
 *   playShakeFan()            phone: airy fire-fanning whoosh + ember crackle
 *   playDouseSizzle()         phone: water drop plop + steam sizzle hiss
 *   playStageComplete(stage)  phone + TV: stage-clear cue (throttled on TV)
 *   playFireFinish(isFirst)   phone + TV: finish bell (brighter for 1st place)
 *   playFireFanfare()         TV: round-end winner fanfare
 *
 * Phone blow stage intentionally stays silent so speaker audio never triggers
 * the microphone breath meter.
 */

import { createFxEngine } from "./webAudioFx";
import type { FireStage } from "./campfire";

export const FIRE_SOUND_STORAGE_KEY = "gamma.campFire.sound";

const fx = createFxEngine(FIRE_SOUND_STORAGE_KEY, { masterVolume: 0.55 });

let lastFanAt = 0;
let lastTvStageAt = 0;

export function fireSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setFireSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetFireSoundForTests(): void {
  lastFanAt = 0;
  lastTvStageAt = 0;
  fx.resetForTests();
}

export function unlockFireAudio(): void {
  fx.unlock();
}

export function installFireAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Match striker friction scratch + tiny flint spark pop. */
export function playMatchStrike(swipe: boolean): void {
  if (swipe) {
    fx.noiseBurst({ dur: 0.13, filter: "bandpass", from: 2600, to: 1400, q: 2.0, vol: 0.22 });
    fx.tone({ freq: 1450, endFreq: 720, dur: 0.05, type: "triangle", vol: 0.11, delay: 0.04 });
  } else {
    fx.noiseBurst({ dur: 0.075, filter: "bandpass", from: 2900, to: 1800, q: 2.4, vol: 0.16 });
    fx.tone({ freq: 1200, endFreq: 640, dur: 0.04, type: "triangle", vol: 0.09, delay: 0.02 });
  }
}

/** Soft fanning whoosh + crackle on phone shake / tap-fan (throttled). */
export function playShakeFan(): void {
  const now = Date.now();
  if (now - lastFanAt < 110) return;
  lastFanAt = now;
  fx.noiseBurst({ dur: 0.14, filter: "bandpass", from: 420, to: 1350, q: 1.4, vol: 0.18 });
  fx.tone({ freq: 260, endFreq: 420, dur: 0.08, type: "triangle", vol: 0.08, delay: 0.02 });
}

/** Water splash bloop + crisp steam sizzle on douse tap. */
export function playDouseSizzle(): void {
  fx.tone({ freq: 520, endFreq: 210, dur: 0.085, type: "sine", vol: 0.16 });
  fx.noiseBurst({ dur: 0.14, filter: "highpass", from: 3200, to: 1800, q: 0.8, vol: 0.15, delay: 0.015 });
}

/** Stage completion cue (short ignition whoosh on strike, rising chimes after). */
export function playStageComplete(stage: FireStage, throttleTv = false): void {
  if (throttleTv) {
    const now = Date.now();
    if (now - lastTvStageAt < 180) return;
    lastTvStageAt = now;
  }
  if (stage === "strike") {
    // Kept short (~150ms) so ignition ends before mic breath calibration starts.
    fx.noiseBurst({ dur: 0.14, filter: "lowpass", from: 1100, to: 320, q: 0.9, vol: 0.22 });
    fx.tone({ freq: 523, endFreq: 784, dur: 0.11, type: "triangle", vol: 0.14 });
  } else if (stage === "blow") {
    fx.tone({ freq: 523, dur: 0.14, type: "triangle", vol: 0.16 });
    fx.tone({ freq: 784, dur: 0.2, type: "triangle", vol: 0.18, delay: 0.08 });
  } else if (stage === "shake") {
    [587, 740, 880].forEach((f, i) =>
      fx.tone({ freq: f, dur: 0.14, type: "triangle", vol: 0.16, delay: i * 0.065 }),
    );
  } else {
    // Extinguish: long steam-out hiss + clear chime.
    fx.noiseBurst({ dur: 0.3, filter: "highpass", from: 2800, to: 1100, q: 0.7, vol: 0.17 });
    fx.tone({ freq: 880, dur: 0.22, type: "sine", vol: 0.18, delay: 0.05 });
    fx.tone({ freq: 1175, dur: 0.28, type: "sine", vol: 0.16, delay: 0.14 });
  }
}

/** Camper finished putting out their fire. */
export function playFireFinish(isFirst: boolean): void {
  if (isFirst) {
    [523, 659, 784, 1047].forEach((f, i) =>
      fx.tone({ freq: f, dur: 0.2, type: "triangle", vol: 0.22, delay: i * 0.08 }),
    );
  } else {
    fx.tone({ freq: 659, dur: 0.16, type: "triangle", vol: 0.18 });
    fx.tone({ freq: 880, dur: 0.22, type: "triangle", vol: 0.18, delay: 0.09 });
  }
}

/** TV round-end winner fanfare. */
export function playFireFanfare(): void {
  [523, 659, 784, 1047, 1318].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 4 ? 0.42 : 0.16, type: "triangle", vol: 0.2, delay: i * 0.085 }),
  );
}
