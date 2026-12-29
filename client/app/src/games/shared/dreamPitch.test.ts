import { describe, expect, it } from "vitest";
import {
  PITCH_REACTIONS,
  PITCH_STEPS,
  STEP_META,
  formatPitchTimer,
  pitchCompletionCount,
  reactionEmoji,
} from "./dreamPitch";

describe("dreamPitch client helpers", () => {
  it("defines step metadata for every pitch slide in order", () => {
    expect(PITCH_STEPS).toEqual(["location", "activity", "outfit", "recap"]);
    for (const step of PITCH_STEPS) {
      expect(STEP_META[step].title.length).toBeGreaterThan(0);
      expect(STEP_META[step].badge.length).toBeGreaterThan(0);
    }
  });

  it("formats timers cleanly for seconds and minutes", () => {
    expect(formatPitchTimer(0)).toBe("0s");
    expect(formatPitchTimer(42)).toBe("42s");
    expect(formatPitchTimer(65)).toBe("1:05");
    expect(formatPitchTimer(180)).toBe("3:00");
  });

  it("counts completed pitch parts accurately", () => {
    expect(pitchCompletionCount({ hasSpot: false, hasMedia: false, hasOutfit: false })).toBe(0);
    expect(pitchCompletionCount({ hasSpot: true, hasMedia: false, hasOutfit: true })).toBe(2);
    expect(pitchCompletionCount({ hasSpot: true, hasMedia: true, hasOutfit: true })).toBe(3);
  });

  it("maps every reaction kind to its emoji with a safe fallback", () => {
    for (const rx of PITCH_REACTIONS) {
      expect(reactionEmoji(rx.kind)).toBe(rx.emoji);
    }
    expect(reactionEmoji("unknown")).toBe("👏");
  });
});
