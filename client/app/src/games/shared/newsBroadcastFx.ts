/**
 * newsBroadcastFx.ts — News Broadcast's TV-only transition cues, synthesised
 * with WebAudio (no audio files ship):
 *
 *   playBreakingNewsSting()  TV: classic 3-note newsroom bumper before a
 *                            segment airs (plays during `presentation_prepare`,
 *                            never overlapping TTS voiceover)
 *   playBroadcastFanfare()   TV: crisp news-desk outro chord on round results
 */

import { createFxEngine } from "./webAudioFx";

export const NEWS_SOUND_STORAGE_KEY = "gamma.newsBroadcast.sound";

const fx = createFxEngine(NEWS_SOUND_STORAGE_KEY, { masterVolume: 0.5 });

export function newsSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setNewsSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetNewsSoundForTests(): void {
  fx.resetForTests();
}

export function unlockNewsAudio(): void {
  fx.unlock();
}

export function installNewsAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Classic 3-note newsroom breaking-news bumper sting (before TTS starts). */
export function playBreakingNewsSting(): void {
  fx.tone({ freq: 587, dur: 0.11, type: "sawtooth", vol: 0.16, lowpass: 1800, attack: 0.004 });
  fx.tone({ freq: 587, dur: 0.11, type: "sawtooth", vol: 0.16, lowpass: 1800, delay: 0.12, attack: 0.004 });
  fx.tone({ freq: 880, dur: 0.34, type: "sawtooth", vol: 0.2, lowpass: 2200, delay: 0.24, attack: 0.005 });
  fx.tone({ freq: 440, dur: 0.34, type: "triangle", vol: 0.15, delay: 0.24, attack: 0.005 });
}

/** Crisp news-desk closing chord on round results. */
export function playBroadcastFanfare(): void {
  [523, 659, 784, 1047].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 3 ? 0.36 : 0.14, type: "triangle", vol: 0.18, delay: i * 0.075 }),
  );
}
