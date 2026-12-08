import { describe, expect, it } from "vitest";
import { campfireGridHeight, fitCampfires } from "./campfireLayout";

// Grid areas left for the fires on real TV sizes (screen minus the music
// credit, padding, title and timer).
const AREAS: Array<[string, number, number]> = [
  ["1280×720", 1232, 535],
  ["960×540", 912, 355],
  ["1920×1080", 1872, 895],
];

describe("fitCampfires", () => {
  for (const [label, w, h] of AREAS) {
    it(`fits 1–16 players on a ${label} TV without overflowing`, () => {
      for (let n = 1; n <= 16; n++) {
        const layout = fitCampfires(n, w, h);
        const cols = layout.cols;
        expect(cols * layout.size + (cols - 1) * 16, `${n} players: width`).toBeLessThanOrEqual(w);
        if (layout.size > 48) expect(campfireGridHeight(n, layout), `${n} players: height`).toBeLessThanOrEqual(h);
      }
    });
  }

  it("puts 4 players in one row on a 720p TV (the old layout wrapped to a second row off the screen)", () => {
    expect(fitCampfires(4, 1232, 535)).toEqual({ cols: 4, size: expect.any(Number) });
    expect(fitCampfires(4, 1232, 535).size).toBeGreaterThanOrEqual(180);
  });

  it("keeps fires big for one or two players", () => {
    expect(fitCampfires(2, 1232, 535).size).toBe(280);
  });
});
