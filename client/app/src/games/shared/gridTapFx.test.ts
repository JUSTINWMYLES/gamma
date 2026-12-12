/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  GRID_SOUND_STORAGE_KEY,
  gridSoundEnabled,
  installGridAudioUnlock,
  playCountBeep,
  playPrizeChime,
  playTapBlip,
  playWrongBuzz,
  resetGridSoundForTests,
  setGridSoundEnabled,
  tapBlipFreq,
  unlockGridAudio,
} from "./gridTapFx";

describe("gridTapFx sound switch", () => {
  beforeEach(() => {
    localStorage.clear();
    resetGridSoundForTests();
  });

  it("is on by default", () => {
    expect(gridSoundEnabled()).toBe(true);
  });

  it("persists off and on across a reload", () => {
    setGridSoundEnabled(false);
    expect(localStorage.getItem(GRID_SOUND_STORAGE_KEY)).toBe("off");
    resetGridSoundForTests();
    expect(gridSoundEnabled()).toBe(false);

    setGridSoundEnabled(true);
    resetGridSoundForTests();
    expect(gridSoundEnabled()).toBe(true);
  });

  it("every sound is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installGridAudioUnlock();
    for (const on of [true, false]) {
      setGridSoundEnabled(on);
      expect(() => {
        unlockGridAudio();
        playTapBlip(1, 10);
        playTapBlip(10, 10);
        playWrongBuzz();
        playCountBeep(false);
        playCountBeep(true);
        playPrizeChime();
      }).not.toThrow();
    }
    remove();
  });
});

describe("tapBlipFreq", () => {
  it("climbs with every tap of a 10-tap run, two octaves from C5", () => {
    const f = Array.from({ length: 10 }, (_, i) => tapBlipFreq(i + 1, 10));
    for (let i = 1; i < f.length; i++) expect(f[i]).toBeGreaterThan(f[i - 1]);
    expect(f[0]).toBeCloseTo(523.25, 1);
    expect(f[5]).toBeCloseTo(1046.5, 1); // an octave up at the 6th tap
    expect(f[9]).toBeCloseTo(1760, 0); // A6
  });

  it("clamps out-of-range taps and odd run lengths", () => {
    expect(tapBlipFreq(0, 10)).toBe(tapBlipFreq(1, 10));
    expect(tapBlipFreq(99, 10)).toBe(tapBlipFreq(10, 10));
    expect(tapBlipFreq(1, 1)).toBeCloseTo(523.25, 1);
    expect(tapBlipFreq(5, 5)).toBeCloseTo(tapBlipFreq(10, 10), 5);
    expect(Number.isFinite(tapBlipFreq(3, 0))).toBe(true);
  });
});
