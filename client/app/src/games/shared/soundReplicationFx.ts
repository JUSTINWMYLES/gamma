/**
 * soundReplicationFx.ts — Sound Replication's TV-only leaderboard fanfare,
 * synthesised with WebAudio (no audio files ship).
 *
 * Plays only on the post-reveal leaderboard once all target clips and player
 * recordings have finished playing, so listening and recording stay 100% pure.
 */

import { createFxEngine } from "./webAudioFx";

export const SOUND_REP_SOUND_STORAGE_KEY = "gamma.soundReplication.sound";

const fx = createFxEngine(SOUND_REP_SOUND_STORAGE_KEY, { masterVolume: 0.5 });

export function soundRepFxEnabled(): boolean {
  return fx.isEnabled();
}

export function setSoundRepFxEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetSoundRepFxForTests(): void {
  fx.resetForTests();
}

export function unlockSoundRepFxAudio(): void {
  fx.unlock();
}

export function installSoundRepFxAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Ascending chime fanfare when the round leaderboard appears on TV. */
export function playLeaderboardFanfare(): void {
  [523, 659, 784, 1047].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 3 ? 0.38 : 0.15, type: "triangle", vol: 0.18, delay: i * 0.085 }),
  );
}
