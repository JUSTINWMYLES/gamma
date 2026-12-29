/**
 * dreamPitchFx.ts — Dream Pitch's sound effects, synthesised with WebAudio (no
 * audio files ship):
 *
 *   playPitchConfirm()       phone: soft lock-in tock (category / pitch / vote)
 *   playSlideClick()         phone + TV: crisp slide-clicker click on part advance
 *   playPitchStart()         TV: warm stage-spotlight chime for the next presenter
 *   playReactionPop(kind)    TV: distinct bubbly reaction pops (throttled)
 *   playPitchFanfare()       TV: winning pitch fanfare on round results
 */

import { createFxEngine } from "./webAudioFx";

export const DREAM_PITCH_SOUND_STORAGE_KEY = "gamma.dreamPitch.sound";

const fx = createFxEngine(DREAM_PITCH_SOUND_STORAGE_KEY, { masterVolume: 0.55 });

let lastReactionAt = 0;

export function dreamPitchSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setDreamPitchSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetDreamPitchSoundForTests(): void {
  lastReactionAt = 0;
  fx.resetForTests();
}

export function unlockDreamPitchAudio(): void {
  fx.unlock();
}

export function installDreamPitchAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Soft two-note lock-in tock for category, pitch submission, or voting. */
export function playPitchConfirm(): void {
  fx.tone({ freq: 523, dur: 0.08, type: "triangle", vol: 0.16, attack: 0.003 });
  fx.tone({ freq: 784, dur: 0.13, type: "triangle", vol: 0.16, delay: 0.055, attack: 0.003 });
}

/** Tactile slide-clicker click when advancing pitch sections. */
export function playSlideClick(): void {
  fx.noiseBurst({ dur: 0.025, filter: "highpass", from: 2600, to: 1600, q: 1.5, vol: 0.18, attack: 0.002 });
  fx.tone({ freq: 920, endFreq: 520, dur: 0.04, type: "triangle", vol: 0.16, attack: 0.002 });
  fx.tone({ freq: 1180, dur: 0.06, type: "sine", vol: 0.1, delay: 0.028, attack: 0.002 });
}

/** Warm rising stage chime when a new presenter starts pitching on TV. */
export function playPitchStart(): void {
  [440, 554, 659].forEach((f, i) =>
    fx.tone({ freq: f, dur: 0.2, type: "triangle", vol: 0.16, delay: i * 0.07 }),
  );
}

/** Playful pitched reaction pop on TV (throttled so crowds stay pleasant). */
export function playReactionPop(kind: string): void {
  const now = Date.now();
  if (now - lastReactionAt < 90) return;
  lastReactionAt = now;
  const k = kind.toLowerCase();
  if (k.includes("fire") || k.includes("hype") || k.includes("wow")) {
    fx.tone({ freq: 560, endFreq: 980, dur: 0.1, type: "sine", vol: 0.16, attack: 0.004 });
    fx.tone({ freq: 880, endFreq: 1240, dur: 0.08, type: "triangle", vol: 0.1, delay: 0.045 });
  } else if (k.includes("laugh") || k.includes("lol") || k.includes("haha")) {
    fx.tone({ freq: 640, endFreq: 860, dur: 0.075, type: "sine", vol: 0.15, attack: 0.004 });
    fx.tone({ freq: 720, endFreq: 960, dur: 0.075, type: "sine", vol: 0.13, delay: 0.055 });
  } else if (k.includes("question") || k.includes("hmm") || k.includes("sus") || k.includes("wild")) {
    fx.tone({ freq: 380, endFreq: 540, dur: 0.11, type: "triangle", vol: 0.15, attack: 0.004 });
  } else {
    fx.tone({ freq: 480, endFreq: 760, dur: 0.09, type: "sine", vol: 0.15, attack: 0.004 });
  }
}

/** Celebratory winning-pitch fanfare on TV. */
export function playPitchFanfare(): void {
  [523, 659, 784, 1047, 1318].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 4 ? 0.4 : 0.16, type: "triangle", vol: 0.2, delay: i * 0.08 }),
  );
}
