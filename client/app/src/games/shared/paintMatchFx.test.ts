/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  PAINT_MATCH_SOUND_STORAGE_KEY,
  installPaintAudioUnlock,
  paintSoundEnabled,
  playPaintClear,
  playPaintLock,
  playPaintPlop,
  playRevealTick,
  playSubmitPop,
  resetPaintSoundForTests,
  setPaintSoundEnabled,
  unlockPaintAudio,
} from "./paintMatchFx";

describe("paintMatchFx", () => {
  beforeEach(() => {
    localStorage.clear();
    resetPaintSoundForTests();
  });

  it("is on by default and persists off/on in localStorage", () => {
    expect(paintSoundEnabled()).toBe(true);
    setPaintSoundEnabled(false);
    expect(localStorage.getItem(PAINT_MATCH_SOUND_STORAGE_KEY)).toBe("off");
    resetPaintSoundForTests();
    expect(paintSoundEnabled()).toBe(false);

    setPaintSoundEnabled(true);
    resetPaintSoundForTests();
    expect(paintSoundEnabled()).toBe(true);
  });

  it("is a silent no-op without WebAudio (jsdom), on or off", () => {
    const remove = installPaintAudioUnlock();
    for (const on of [true, false]) {
      setPaintSoundEnabled(on);
      expect(() => {
        unlockPaintAudio();
        playPaintPlop(0);
        playPaintPlop(4);
        playPaintClear();
        playPaintLock();
        playSubmitPop();
        playRevealTick(0, 4);
        playRevealTick(3, 4);
      }).not.toThrow();
    }
    remove();
  });
});
