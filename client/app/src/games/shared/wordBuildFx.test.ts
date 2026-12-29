/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  WORD_BUILD_SOUND_STORAGE_KEY,
  installWordBuildAudioUnlock,
  playLockStamp,
  playTileClack,
  playVerdict,
  playWordFanfare,
  playWordReveal,
  resetWordBuildSoundForTests,
  setWordBuildSoundEnabled,
  unlockWordBuildAudio,
  wordBuildSoundEnabled,
} from "./wordBuildFx";

describe("wordBuildFx", () => {
  beforeEach(() => {
    localStorage.clear();
    resetWordBuildSoundForTests();
  });

  it("is on by default and persists off/on in localStorage", () => {
    expect(wordBuildSoundEnabled()).toBe(true);
    setWordBuildSoundEnabled(false);
    expect(localStorage.getItem(WORD_BUILD_SOUND_STORAGE_KEY)).toBe("off");
    resetWordBuildSoundForTests();
    expect(wordBuildSoundEnabled()).toBe(false);

    setWordBuildSoundEnabled(true);
    resetWordBuildSoundForTests();
    expect(wordBuildSoundEnabled()).toBe(true);
  });

  it("is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installWordBuildAudioUnlock();
    for (const on of [true, false]) {
      setWordBuildSoundEnabled(on);
      expect(() => {
        unlockWordBuildAudio();
        playTileClack();
        playLockStamp(true);
        playLockStamp(false);
        playWordReveal();
        playVerdict(true);
        playVerdict(false);
        playWordFanfare();
      }).not.toThrow();
    }
    remove();
  });
});
