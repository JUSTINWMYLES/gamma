/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  YAK_SOUND_STORAGE_KEY,
  installYakAudioUnlock,
  playShutterClick,
  playYakFanfare,
  playYakRankUp,
  playYakSlip,
  playYakSteady,
  resetYakSoundForTests,
  setClipperSpeed,
  setYakSoundEnabled,
  startClipper,
  stopClipper,
  unlockYakAudio,
  yakSoundEnabled,
} from "./shaveYakFx";

describe("shaveYakFx", () => {
  beforeEach(() => {
    localStorage.clear();
    resetYakSoundForTests();
  });

  it("is on by default and persists off/on in localStorage", () => {
    expect(yakSoundEnabled()).toBe(true);
    setYakSoundEnabled(false);
    expect(localStorage.getItem(YAK_SOUND_STORAGE_KEY)).toBe("off");
    resetYakSoundForTests();
    expect(yakSoundEnabled()).toBe(false);

    setYakSoundEnabled(true);
    resetYakSoundForTests();
    expect(yakSoundEnabled()).toBe(true);
  });

  it("is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installYakAudioUnlock();
    for (const on of [true, false]) {
      setYakSoundEnabled(on);
      expect(() => {
        unlockYakAudio();
        startClipper();
        setClipperSpeed(0.75);
        stopClipper();
        playYakRankUp("S");
        playYakRankUp("B");
        playYakSlip();
        playYakSteady();
        playShutterClick();
        playYakFanfare();
      }).not.toThrow();
    }
    remove();
  });
});
