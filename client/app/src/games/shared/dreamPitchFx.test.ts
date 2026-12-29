/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  DREAM_PITCH_SOUND_STORAGE_KEY,
  dreamPitchSoundEnabled,
  installDreamPitchAudioUnlock,
  playPitchConfirm,
  playPitchFanfare,
  playPitchStart,
  playReactionPop,
  playSlideClick,
  resetDreamPitchSoundForTests,
  setDreamPitchSoundEnabled,
  unlockDreamPitchAudio,
} from "./dreamPitchFx";

describe("dreamPitchFx", () => {
  beforeEach(() => {
    localStorage.clear();
    resetDreamPitchSoundForTests();
  });

  it("is on by default and persists off/on in localStorage", () => {
    expect(dreamPitchSoundEnabled()).toBe(true);
    setDreamPitchSoundEnabled(false);
    expect(localStorage.getItem(DREAM_PITCH_SOUND_STORAGE_KEY)).toBe("off");
    resetDreamPitchSoundForTests();
    expect(dreamPitchSoundEnabled()).toBe(false);

    setDreamPitchSoundEnabled(true);
    resetDreamPitchSoundForTests();
    expect(dreamPitchSoundEnabled()).toBe(true);
  });

  it("is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installDreamPitchAudioUnlock();
    for (const on of [true, false]) {
      setDreamPitchSoundEnabled(on);
      expect(() => {
        unlockDreamPitchAudio();
        playPitchConfirm();
        playSlideClick();
        playPitchStart();
        playReactionPop("fire");
        playReactionPop("laugh");
        playReactionPop("hmm");
        playReactionPop("clap");
        playPitchFanfare();
      }).not.toThrow();
    }
    remove();
  });
});
