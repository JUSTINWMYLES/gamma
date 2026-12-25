import { describe, expect, it } from "vitest";
import { leadInStep, localDeadline, reelFinished, reelSchedule, reelSlotAt, secondsLeft } from "./timing";

describe("Audio Overlay timing", () => {
  it("counts down from receipt, minus the server-measured elapsed time (CLI-17)", () => {
    expect(localDeadline(30_000, undefined, 1_000)).toBe(31_000);
    expect(localDeadline(30_000, 7_500, 1_000)).toBe(23_500);
    expect(localDeadline(30_000, -5, 1_000)).toBe(31_000);
    expect(localDeadline("x", "y", 1_000)).toBe(1_000);
    expect(secondsLeft(23_500, 20_000)).toBe(3.5);
    expect(secondsLeft(1_000, 2_000)).toBe(0);
  });

  it("schedules the voting reel like the server sizes the vote", () => {
    const slots = reelSchedule(
      [
        { entryNumber: 2, audioDurationMs: 3_000 },
        { entryNumber: 1, audioDurationMs: 2_000 },
      ],
      1_500,
      1_500,
    );
    expect(slots).toEqual([
      { entryNumber: 1, startMs: 1_500, endMs: 3_500 },
      { entryNumber: 2, startMs: 5_000, endMs: 8_000 },
    ]);
    expect(reelSlotAt(slots, 1_000)).toBeNull();
    expect(reelSlotAt(slots, 2_000)?.entryNumber).toBe(1);
    expect(reelSlotAt(slots, 4_000)).toBeNull(); // the gap
    expect(reelSlotAt(slots, 7_999)?.entryNumber).toBe(2);
    expect(reelFinished(slots, 7_999)).toBe(false);
    expect(reelFinished(slots, 8_000)).toBe(true);
    expect(reelFinished([], 0)).toBe(true);
  });

  it("runs 3 · 2 · 1 · DUB! over the last three seconds of the intro", () => {
    expect(leadInStep(0, 4_500)).toBeNull();
    expect(leadInStep(1_600, 4_500)).toBe(3);
    expect(leadInStep(2_600, 4_500)).toBe(2);
    expect(leadInStep(3_600, 4_500)).toBe(1);
    expect(leadInStep(4_500, 4_500)).toBe("dub");
    // A late TV with a trimmed intro still gets the tail of the count.
    expect(leadInStep(0, 800)).toBe(1);
    expect(leadInStep(0, 0)).toBe("dub");
  });
});
