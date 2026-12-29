/**
 * audioOverlayFx.ts — Audio Overlay's TV-only transition cues, synthesised
 * with WebAudio (no audio files ship). Kept strictly outside dub recording
 * and playback so player audio is never stepped on:
 *
 *   playClapperSnap()     TV: film clapperboard snap at the start of a dub intro
 *   playVotePop()         TV: soft pop as votes come in (after replay reel ends)
 *   playOverlayFanfare()  TV: brief winner chord right before the encore dub
 */

import { createFxEngine } from "./webAudioFx";

export const AUDIO_OVERLAY_SOUND_STORAGE_KEY = "gamma.audioOverlay.sound";

const fx = createFxEngine(AUDIO_OVERLAY_SOUND_STORAGE_KEY, { masterVolume: 0.5 });

let lastVotePopAt = 0;

export function audioOverlaySoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setAudioOverlaySoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetAudioOverlaySoundForTests(): void {
  lastVotePopAt = 0;
  fx.resetForTests();
}

export function unlockAudioOverlayAudio(): void {
  fx.unlock();
}

export function installAudioOverlayAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Crisp wooden film clapperboard snap before a dub's 3-2-1 lead-in. */
export function playClapperSnap(): void {
  fx.noiseBurst({ dur: 0.045, filter: "bandpass", from: 2100, to: 1100, q: 1.8, vol: 0.28, attack: 0.002 });
  fx.tone({ freq: 560, endFreq: 180, dur: 0.055, type: "triangle", vol: 0.22, attack: 0.002 });
}

/** Soft vote-in pop on TV (throttled; only played once the replay reel finishes). */
export function playVotePop(): void {
  const now = Date.now();
  if (now - lastVotePopAt < 110) return;
  lastVotePopAt = now;
  fx.tone({ freq: 500, endFreq: 780, dur: 0.08, type: "sine", vol: 0.14, attack: 0.004 });
}

/** Short winner chord (finishes well before the 1.2s encore dub starts). */
export function playOverlayFanfare(): void {
  [523, 659, 784, 1047].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 3 ? 0.32 : 0.13, type: "triangle", vol: 0.18, delay: i * 0.07 }),
  );
}
