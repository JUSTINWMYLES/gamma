import { describe, expect, it } from "vitest";
import { CAMPFIRE_LABEL_H, campfireGridHeight, campfireLabelHeight, fitCampfires } from "./campfireLayout";

// Grid areas left for the fires on real TV sizes (screen minus the music
// credit, padding and the title/timer row), with the screen height.
const AREAS: Array<[string, number, number, number]> = [
  ["1280×720", 1232, 535, 720],
  ["960×540", 912, 355, 540],
  ["1920×1080", 1872, 895, 1080],
];

describe("fitCampfires", () => {
  for (const [label, w, h, screenH] of AREAS) {
    it(`fits 1–16 players on a ${label} TV without overflowing`, () => {
      const labelH = campfireLabelHeight(screenH);
      for (let n = 1; n <= 16; n++) {
        const layout = fitCampfires(n, w, h, labelH);
        const cols = layout.cols;
        expect(cols * layout.size + (cols - 1) * 16, `${n} players: width`).toBeLessThanOrEqual(w);
        if (layout.size > 48) expect(campfireGridHeight(n, layout, labelH), `${n} players: height`).toBeLessThanOrEqual(h);
      }
    });
  }

  it("sizes the label block in vh (68 px at 720p, bigger on a 1080p TV)", () => {
    expect(campfireLabelHeight(720)).toBe(CAMPFIRE_LABEL_H);
    expect(campfireLabelHeight(1080)).toBeGreaterThan(CAMPFIRE_LABEL_H);
    expect(campfireLabelHeight(0)).toBe(CAMPFIRE_LABEL_H);
  });

  it("puts 4 players in one row on a 720p TV (the old layout wrapped to a second row off the screen)", () => {
    expect(fitCampfires(4, 1232, 535)).toEqual({ cols: 4, size: expect.any(Number) });
    expect(fitCampfires(4, 1232, 535).size).toBeGreaterThanOrEqual(180);
  });

  it("keeps fires big for one or two players, and 16 fires at least 130 px on 720p", () => {
    expect(fitCampfires(2, 1232, 535).size).toBe(280);
    expect(fitCampfires(16, 1232, 535).size).toBeGreaterThanOrEqual(130);
  });
});
