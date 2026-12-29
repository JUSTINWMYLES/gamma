/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  NEWS_SOUND_STORAGE_KEY,
  installNewsAudioUnlock,
  newsSoundEnabled,
  playBreakingNewsSting,
  playBroadcastFanfare,
  resetNewsSoundForTests,
  setNewsSoundEnabled,
  unlockNewsAudio,
} from "./newsBroadcastFx";
import {
  AUDIO_OVERLAY_SOUND_STORAGE_KEY,
  audioOverlaySoundEnabled,
  installAudioOverlayAudioUnlock,
  playClapperSnap,
  playOverlayFanfare,
  playVotePop,
  resetAudioOverlaySoundForTests,
  setAudioOverlaySoundEnabled,
  unlockAudioOverlayAudio,
} from "./audioOverlayFx";
import {
  SOUND_REP_SOUND_STORAGE_KEY,
  installSoundRepFxAudioUnlock,
  playLeaderboardFanfare,
  resetSoundRepFxForTests,
  setSoundRepFxEnabled,
  soundRepFxEnabled,
  unlockSoundRepFxAudio,
} from "./soundReplicationFx";

describe("voice-game TV transition FX modules", () => {
  beforeEach(() => {
    localStorage.clear();
    resetNewsSoundForTests();
    resetAudioOverlaySoundForTests();
    resetSoundRepFxForTests();
  });

  it("persists localStorage switches independently", () => {
    expect(newsSoundEnabled()).toBe(true);
    expect(audioOverlaySoundEnabled()).toBe(true);
    expect(soundRepFxEnabled()).toBe(true);

    setNewsSoundEnabled(false);
    setAudioOverlaySoundEnabled(false);
    setSoundRepFxEnabled(false);

    expect(localStorage.getItem(NEWS_SOUND_STORAGE_KEY)).toBe("off");
    expect(localStorage.getItem(AUDIO_OVERLAY_SOUND_STORAGE_KEY)).toBe("off");
    expect(localStorage.getItem(SOUND_REP_SOUND_STORAGE_KEY)).toBe("off");

    resetNewsSoundForTests();
    resetAudioOverlaySoundForTests();
    resetSoundRepFxForTests();

    expect(newsSoundEnabled()).toBe(false);
    expect(audioOverlaySoundEnabled()).toBe(false);
    expect(soundRepFxEnabled()).toBe(false);
  });

  it("every cue is a silent no-op without WebAudio (jsdom), on or off", () => {
    const cleanups = [
      installNewsAudioUnlock(),
      installAudioOverlayAudioUnlock(),
      installSoundRepFxAudioUnlock(),
    ];
    for (const on of [true, false]) {
      setNewsSoundEnabled(on);
      setAudioOverlaySoundEnabled(on);
      setSoundRepFxEnabled(on);
      expect(() => {
        unlockNewsAudio();
        playBreakingNewsSting();
        playBroadcastFanfare();
        unlockAudioOverlayAudio();
        playClapperSnap();
        playVotePop();
        playOverlayFanfare();
        unlockSoundRepFxAudio();
        playLeaderboardFanfare();
      }).not.toThrow();
    }
    for (const fn of cleanups) fn();
  });
});
