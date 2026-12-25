import { describe, expect, it } from "vitest";
import {
  carouselStepMs,
  fitGrid,
  joinNames,
  myRoundPoints,
  outlawPortrait,
  phaseEndsAtLocal,
  planRows,
  posterNumber,
  shareLeft,
  sharedTheWin,
  timerLabel,
} from "./wantedAd";

describe("phaseEndsAtLocal (clock-skew safe)", () => {
  it("trusts a server timestamp that agrees with this clock", () => {
    // Sent 2 s ago with 20 s to go → 18 s left.
    expect(phaseEndsAtLocal(100_000, 98_000, 20_000)).toBe(118_000);
  });

  it("falls back to the full duration when the clocks disagree", () => {
    // TV clock 30 s ahead of the server: the old maths showed 0 at once.
    expect(phaseEndsAtLocal(130_000, 100_000, 20_000)).toBe(150_000);
    // Phone clock 10 s behind: the old maths showed 30 s for a 20 s phase.
    expect(phaseEndsAtLocal(90_000, 100_000, 20_000)).toBe(110_000);
  });

  it("survives junk", () => {
    expect(phaseEndsAtLocal(1_000, Number.NaN, 5_000)).toBe(6_000);
    expect(phaseEndsAtLocal(1_000, 1_000, Number.NaN)).toBe(1_000);
  });
});

describe("timer helpers", () => {
  it("formats whole seconds, rounding up", () => {
    expect(timerLabel(9.2)).toBe("10");
    expect(timerLabel(0.4)).toBe("01");
    expect(timerLabel(-3)).toBe("00");
  });

  it("shares the time left, clamped", () => {
    expect(shareLeft(5, 10)).toBe(0.5);
    expect(shareLeft(12, 10)).toBe(1);
    expect(shareLeft(5, 0)).toBe(0);
  });
});

describe("carouselStepMs", () => {
  it("reaches every poster inside the vote window", () => {
    for (let n = 2; n <= 12; n++) {
      const windowMs = Math.min(45, Math.max(20, 4 * n)) * 1000;
      const step = carouselStepMs(n, windowMs);
      expect(step).toBeLessThanOrEqual(4000);
      expect(step * n).toBeLessThanOrEqual(windowMs);
    }
  });

  it("doesn't rotate a single poster", () => {
    expect(carouselStepMs(1, 20_000)).toBe(0);
  });
});

describe("fitGrid", () => {
  it("fits 12 mini posters on a 720p vote area without scrolling", () => {
    const fit = fitGrid(12, 1150, 500, 16, 4 / 3, 3);
    expect(fit.cols * fit.rows).toBeGreaterThanOrEqual(12);
    expect(fit.cols * fit.tileW + (fit.cols - 1) * 16).toBeLessThanOrEqual(1150);
    expect(fit.rows * fit.tileH + (fit.rows - 1) * 16).toBeLessThanOrEqual(500);
    expect(fit.tileW).toBeGreaterThan(150);
  });

  it("fits a 4:3 screen too", () => {
    const fit = fitGrid(12, 920, 540, 16, 4 / 3, 3);
    expect(fit.rows * fit.tileH + (fit.rows - 1) * 16).toBeLessThanOrEqual(540);
    expect(fit.cols * fit.tileW + (fit.cols - 1) * 16).toBeLessThanOrEqual(920);
  });

  it("uses one big row for a few posters", () => {
    const fit = fitGrid(3, 1150, 500, 16, 4 / 3, 3);
    expect(fit.rows).toBe(1);
    expect(fit.cols).toBe(3);
  });

  it("returns zero-size tiles before the box is measured", () => {
    expect(fitGrid(6, 0, 0, 16, 4 / 3).tileW).toBe(0);
  });
});

describe("planRows", () => {
  it("shows everything that fits", () => {
    expect(planRows(4, 500, 50, 10)).toEqual({ shown: 4, more: 0 });
  });

  it("ends in a '+N more' row when they don't fit", () => {
    // 5 rows fit in 290 px (5 × 50 + 4 × 10); 11 posters → 4 + "+7 more".
    expect(planRows(11, 290, 50, 10)).toEqual({ shown: 4, more: 7 });
  });

  it("collapses to '+N more' before the box is measured", () => {
    expect(planRows(3, 0, 50, 10)).toEqual({ shown: 0, more: 3 });
    expect(planRows(0, 0, 50, 10)).toEqual({ shown: 0, more: 0 });
  });
});

describe("credits and points", () => {
  it("numbers posters by wall order, falling back to position", () => {
    expect(posterNumber({ authorId: "a", characterCreatorId: "b", number: 3 }, 0)).toBe(3);
    expect(posterNumber({ authorId: "a", characterCreatorId: "b" }, 4)).toBe(5);
  });

  it("joins names naturally", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["A"])).toBe("A");
    expect(joinNames(["A", "B"])).toBe("A & B");
    expect(joinNames(["A", "B", "C"])).toBe("A, B & C");
  });

  it("splits my round points into poster and outlaw shares", () => {
    expect(myRoundPoints("me", { me: 125 }, { me: 50 })).toEqual({ total: 125, poster: 75, outlaw: 50 });
    expect(myRoundPoints("me", { me: 50 }, { me: 50 })).toEqual({ total: 50, poster: 0, outlaw: 50 });
    expect(myRoundPoints(undefined, { me: 50 }, {})).toEqual({ total: 0, poster: 0, outlaw: 0 });
  });

  it("celebrates the winning poster's writer and its outlaw's inventor", () => {
    const posters = [
      { authorId: "w", characterCreatorId: "c", isWinner: true, voteCount: 2 },
      { authorId: "x", characterCreatorId: "w", isWinner: false, voteCount: 0 },
    ];
    expect(sharedTheWin("w", posters)).toBe(true);
    expect(sharedTheWin("c", posters)).toBe(true);
    expect(sharedTheWin("x", posters)).toBe(false);
    // A lone poster "wins" with no votes: nothing to celebrate.
    expect(sharedTheWin("a", [{ authorId: "a", characterCreatorId: "b", isWinner: true, voteCount: 0 }])).toBe(false);
  });

  it("builds a portrait stand-in for PlayerIcon", () => {
    const portrait = outlawPortrait("  Dusty  ", "c1", "{\"v\":1}");
    expect(portrait.name).toBe("Dusty");
    expect(portrait.id).toBe("wanted-c1");
    expect(portrait.iconDesign).toBe("{\"v\":1}");
    expect(outlawPortrait("", "", "").name).toBe("Unknown Outlaw");
  });
});
