/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  TIER_SOUND_STORAGE_KEY,
  installTierAudioUnlock,
  playLandWhoosh,
  playPodiumFanfare,
  playRevealTick,
  playTierDrop,
  resetTierSoundForTests,
  setTierSoundEnabled,
  tierSoundEnabled,
  unlockTierAudio,
} from "./tierRankingFx";

describe("tierRankingFx sound switch", () => {
  beforeEach(() => {
    localStorage.clear();
    resetTierSoundForTests();
  });

  it("is on by default", () => {
    expect(tierSoundEnabled()).toBe(true);
  });

  it("persists off and on across a reload", () => {
    setTierSoundEnabled(false);
    expect(localStorage.getItem(TIER_SOUND_STORAGE_KEY)).toBe("off");
    resetTierSoundForTests();
    expect(tierSoundEnabled()).toBe(false);

    setTierSoundEnabled(true);
    resetTierSoundForTests();
    expect(tierSoundEnabled()).toBe(true);
  });

  it("every sound is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installTierAudioUnlock();
    for (const on of [true, false]) {
      setTierSoundEnabled(on);
      expect(() => {
        unlockTierAudio();
        playTierDrop("S");
        playTierDrop("D");
        playRevealTick("A");
        playRevealTick(null);
        playLandWhoosh();
        playPodiumFanfare();
      }).not.toThrow();
    }
    remove();
  });
});
