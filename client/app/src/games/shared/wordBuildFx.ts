/**
 * wordBuildFx.ts — Word Build's sound effects, synthesised with WebAudio (no
 * audio files ship):
 *
 *   playTileClack()       phone + TV: wooden letter-tile clack on round deal
 *   playLockStamp(mine)   phone + TV: heavy LOCKED stamp thud when a team hits Done
 *   playWordReveal()      TV: bright rising chord when the secret word reveals
 *   playVerdict(correct)  phone + TV: game-show ding (correct) vs. buzz (wrong)
 *   playWordFanfare()     TV: celebratory team-win fanfare on round results
 */

import { createFxEngine } from "./webAudioFx";

export const WORD_BUILD_SOUND_STORAGE_KEY = "gamma.wordBuild.sound";

const fx = createFxEngine(WORD_BUILD_SOUND_STORAGE_KEY, { masterVolume: 0.55 });

export function wordBuildSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setWordBuildSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetWordBuildSoundForTests(): void {
  fx.resetForTests();
}

export function unlockWordBuildAudio(): void {
  fx.unlock();
}

export function installWordBuildAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Wooden Scrabble-tile clack when letter fragments are dealt. */
export function playTileClack(): void {
  fx.tone({ freq: 620, endFreq: 210, dur: 0.045, type: "triangle", vol: 0.2, attack: 0.002 });
  fx.noiseBurst({ dur: 0.032, filter: "bandpass", from: 1800, to: 900, q: 2.2, vol: 0.16, attack: 0.002 });
  fx.tone({ freq: 760, endFreq: 260, dur: 0.04, type: "triangle", vol: 0.16, delay: 0.055, attack: 0.002 });
}

/** Heavy stamp thud when a team locks in Done. */
export function playLockStamp(ownTeam = true): void {
  fx.tone({ freq: 155, endFreq: 62, dur: 0.11, type: "triangle", vol: 0.26, attack: 0.003 });
  fx.noiseBurst({ dur: 0.06, filter: "lowpass", from: 950, to: 260, q: 1.0, vol: 0.18, attack: 0.003 });
  if (ownTeam) {
    fx.tone({ freq: 740, dur: 0.15, type: "sine", vol: 0.15, delay: 0.04 });
    fx.tone({ freq: 988, dur: 0.2, type: "sine", vol: 0.16, delay: 0.1 });
  } else {
    // Rival locked first: quick alert pulse.
    fx.tone({ freq: 440, dur: 0.09, type: "triangle", vol: 0.15, delay: 0.06 });
    fx.tone({ freq: 523, dur: 0.12, type: "triangle", vol: 0.16, delay: 0.14 });
  }
}

/** Bright rising chord as the target word reveals on TV. */
export function playWordReveal(): void {
  [440, 554, 659, 880].forEach((f, i) =>
    fx.tone({ freq: f, dur: 0.24, type: "triangle", vol: 0.16, delay: i * 0.05 }),
  );
}

/** Game-show ding for a valid word, low double-buzz for wrong. */
export function playVerdict(correct: boolean): void {
  if (correct) {
    fx.tone({ freq: 880, dur: 0.2, type: "sine", vol: 0.2 });
    fx.tone({ freq: 1318, dur: 0.32, type: "sine", vol: 0.22, delay: 0.08 });
  } else {
    fx.tone({ freq: 175, endFreq: 140, dur: 0.15, type: "sawtooth", vol: 0.16, lowpass: 560 });
    fx.tone({ freq: 145, endFreq: 115, dur: 0.22, type: "sawtooth", vol: 0.18, lowpass: 500, delay: 0.14 });
  }
}

/** Team winner fanfare at round end. */
export function playWordFanfare(): void {
  [523, 659, 784, 1047].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 3 ? 0.38 : 0.16, type: "triangle", vol: 0.2, delay: i * 0.085 }),
  );
}
