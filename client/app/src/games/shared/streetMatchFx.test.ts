/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  STREET_MATCH_SOUND_STORAGE_KEY,
  installStreetMatchAudioUnlock,
  playConfirmTock,
  playGlobeFlyWhoosh,
  playGuessPop,
  playShutterSnap,
  playSpotReveal,
  playStreetFanfare,
  resetStreetMatchSoundForTests,
  setStreetMatchSoundEnabled,
  streetMatchSoundEnabled,
  unlockStreetMatchAudio,
} from "./streetMatchFx";

describe("streetMatchFx", () => {
  beforeEach(() => {
    localStorage.clear();
    resetStreetMatchSoundForTests();
  });

  it("is on by default and persists off/on in localStorage", () => {
    expect(streetMatchSoundEnabled()).toBe(true);
    setStreetMatchSoundEnabled(false);
    expect(localStorage.getItem(STREET_MATCH_SOUND_STORAGE_KEY)).toBe("off");
    resetStreetMatchSoundForTests();
    expect(streetMatchSoundEnabled()).toBe(false);

    setStreetMatchSoundEnabled(true);
    resetStreetMatchSoundForTests();
    expect(streetMatchSoundEnabled()).toBe(true);
  });

  it("is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installStreetMatchAudioUnlock();
    for (const on of [true, false]) {
      setStreetMatchSoundEnabled(on);
      expect(() => {
        unlockStreetMatchAudio();
        playConfirmTock();
        playShutterSnap();
        playGlobeFlyWhoosh();
        playGuessPop();
        playSpotReveal(true);
        playSpotReveal(false);
        playStreetFanfare();
      }).not.toThrow();
    }
    remove();
  });
});
