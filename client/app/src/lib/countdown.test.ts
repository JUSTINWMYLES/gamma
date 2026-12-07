import { describe, expect, it } from "vitest";
import { countdownElapsedMs, countdownValue } from "./countdown";

describe("countdown clock (CLI-17)", () => {
  it("uses the server timestamp when clocks agree", () => {
    expect(countdownElapsedMs(10_400, 9_000, 9_100, 3000)).toBe(1400);
    expect(countdownValue(1400)).toBe(2);
  });

  it("falls back to local mount time when the device clock is behind", () => {
    // Device clock 10 s behind: server elapsed looks like -9.9 s.
    expect(countdownElapsedMs(1_000 + 1200, 11_000, 1_000, 3000)).toBe(1200);
  });

  it("falls back to local mount time when the device clock is ahead", () => {
    // Device clock 20 s ahead: server elapsed looks like 20 s.
    expect(countdownElapsedMs(30_500, 10_000, 30_000, 3000)).toBe(500);
  });

  it("never shows below 1", () => {
    expect(countdownValue(9999)).toBe(1);
    expect(countdownValue(0)).toBe(3);
  });
});
