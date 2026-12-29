/**
 * oddOneOutFx.ts — Odd One Out's TV-only sound effects, synthesised with
 * WebAudio (no audio files ship).
 *
 * Phones stay completely silent so sound never leaks who holds the odd card
 * or when someone tapped "I did it".
 *
 *   playWindowStart()    TV: subtle chime as an observation window opens
 *   playWindowPause()    TV: soft closing tone when a window ends
 *   playVotingFinal()    TV: brief suspense sting for last-chance voting
 *   playUnmaskReveal()   TV: dramatic unmask sting + reveal chord on results
 */

import { createFxEngine } from "./webAudioFx";

export const ODD_ONE_OUT_SOUND_STORAGE_KEY = "gamma.oddOneOut.sound";

const fx = createFxEngine(ODD_ONE_OUT_SOUND_STORAGE_KEY, { masterVolume: 0.5 });

export function oddOneOutSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setOddOneOutSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetOddOneOutSoundForTests(): void {
  fx.resetForTests();
}

export function unlockOddOneOutAudio(): void {
  fx.unlock();
}

export function installOddOneOutAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Subtle rising chime when an observation window opens. */
export function playWindowStart(): void {
  fx.tone({ freq: 440, dur: 0.14, type: "sine", vol: 0.15 });
  fx.tone({ freq: 587, dur: 0.2, type: "sine", vol: 0.16, delay: 0.08 });
}

/** Soft closing downward bell when an observation window pauses. */
export function playWindowPause(): void {
  fx.tone({ freq: 523, dur: 0.13, type: "sine", vol: 0.14 });
  fx.tone({ freq: 392, dur: 0.22, type: "sine", vol: 0.14, delay: 0.08 });
}

/** Brief low suspense sting when final voting opens. */
export function playVotingFinal(): void {
  fx.tone({ freq: 220, endFreq: 207, dur: 0.28, type: "triangle", vol: 0.18, lowpass: 720 });
  fx.tone({ freq: 330, dur: 0.26, type: "sine", vol: 0.12, delay: 0.1 });
}

/** Dramatic unmask sting + reveal chord when the odd one out is revealed. */
export function playUnmaskReveal(): void {
  fx.tone({ freq: 294, dur: 0.18, type: "triangle", vol: 0.18 });
  fx.tone({ freq: 349, dur: 0.18, type: "triangle", vol: 0.18, delay: 0.1 });
  fx.tone({ freq: 440, dur: 0.22, type: "triangle", vol: 0.2, delay: 0.2 });
  fx.tone({ freq: 587, dur: 0.42, type: "sine", vol: 0.22, delay: 0.3 });
}
