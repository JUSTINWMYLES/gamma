/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  FIRE_SOUND_STORAGE_KEY,
  fireSoundEnabled,
  installFireAudioUnlock,
  playDouseSizzle,
  playFireFanfare,
  playFireFinish,
  playMatchStrike,
  playShakeFan,
  playStageComplete,
  resetFireSoundForTests,
  setFireSoundEnabled,
  unlockFireAudio,
} from "./fireMatchFx";

describe("fireMatchFx", () => {
  beforeEach(() => {
    localStorage.clear();
    resetFireSoundForTests();
  });

  it("is on by default and persists off/on in localStorage", () => {
    expect(fireSoundEnabled()).toBe(true);
    setFireSoundEnabled(false);
    expect(localStorage.getItem(FIRE_SOUND_STORAGE_KEY)).toBe("off");
    resetFireSoundForTests();
    expect(fireSoundEnabled()).toBe(false);

    setFireSoundEnabled(true);
    resetFireSoundForTests();
    expect(fireSoundEnabled()).toBe(true);
  });

  it("is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installFireAudioUnlock();
    for (const on of [true, false]) {
      setFireSoundEnabled(on);
      expect(() => {
        unlockFireAudio();
        playMatchStrike(true);
        playMatchStrike(false);
        playShakeFan();
        playDouseSizzle();
        playStageComplete("strike");
        playStageComplete("blow", true);
        playStageComplete("shake");
        playStageComplete("extinguish");
        playFireFinish(true);
        playFireFinish(false);
        playFireFanfare();
      }).not.toThrow();
    }
    remove();
  });
});
