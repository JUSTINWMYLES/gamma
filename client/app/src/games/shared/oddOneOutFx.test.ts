/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  ODD_ONE_OUT_SOUND_STORAGE_KEY,
  installOddOneOutAudioUnlock,
  oddOneOutSoundEnabled,
  playUnmaskReveal,
  playVotingFinal,
  playWindowPause,
  playWindowStart,
  resetOddOneOutSoundForTests,
  setOddOneOutSoundEnabled,
  unlockOddOneOutAudio,
} from "./oddOneOutFx";

describe("oddOneOutFx", () => {
  beforeEach(() => {
    localStorage.clear();
    resetOddOneOutSoundForTests();
  });

  it("is on by default and persists off/on in localStorage", () => {
    expect(oddOneOutSoundEnabled()).toBe(true);
    setOddOneOutSoundEnabled(false);
    expect(localStorage.getItem(ODD_ONE_OUT_SOUND_STORAGE_KEY)).toBe("off");
    resetOddOneOutSoundForTests();
    expect(oddOneOutSoundEnabled()).toBe(false);

    setOddOneOutSoundEnabled(true);
    resetOddOneOutSoundForTests();
    expect(oddOneOutSoundEnabled()).toBe(true);
  });

  it("is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installOddOneOutAudioUnlock();
    for (const on of [true, false]) {
      setOddOneOutSoundEnabled(on);
      expect(() => {
        unlockOddOneOutAudio();
        playWindowStart();
        playWindowPause();
        playVotingFinal();
        playUnmaskReveal();
      }).not.toThrow();
    }
    remove();
  });
});
