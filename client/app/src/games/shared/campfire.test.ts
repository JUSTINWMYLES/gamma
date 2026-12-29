import { describe, expect, it } from "vitest";
import {
  BLOW,
  BlowDetector,
  LocalProgress,
  StrokeCounter,
  blowAmplitude,
  formatSecs,
  initialRemainingMs,
  ordinal,
  reanchorEnd,
  rmsDb,
  shakeGain,
  stageVisual,
} from "./campfire";

describe("stageVisual", () => {
  it("keeps the flame unlit during the strike, then grows, peaks and is doused in steam", () => {
    expect(stageVisual("strike", 0.5, false)).toEqual({ intensity: 0, kindling: 0.5, steam: 0 });
    expect(stageVisual("blow", 0, false).intensity).toBeCloseTo(0.25);
    expect(stageVisual("blow", 1, false).intensity).toBeCloseTo(0.6);
    expect(stageVisual("shake", 1, false).intensity).toBeCloseTo(1);
    expect(stageVisual("extinguish", 0.75, false)).toEqual({ intensity: 0.25, kindling: 0.25, steam: 0.75 });
    expect(stageVisual("extinguish", 0.5, true)).toEqual({ intensity: 0, kindling: 0, steam: 0 });
  });
});

describe("text helpers", () => {
  it("ordinals and times", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101].map(ordinal)).toEqual([
      "1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "101st",
    ]);
    expect(formatSecs(8_400)).toBe("8.4 s");
    expect(formatSecs(-5)).toBe("0.0 s");
  });
});

describe("timers", () => {
  it("counts down from the server's time left, whatever this device's clock says", () => {
    const now = 1_000_000;
    expect(initialRemainingMs({ timeLeftMs: 42_000, serverTimestamp: now - 999_999, totalDurationMs: 60_000 }, now)).toBe(42_000);
  });

  it("falls back to the skew-checked server timestamp without timeLeftMs", () => {
    const now = 1_000_000;
    // Clocks agree: 18 s elapsed.
    expect(initialRemainingMs({ serverTimestamp: now - 18_000, totalDurationMs: 60_000 }, now)).toBe(42_000);
    // Clock 5 minutes off: trust "now" (the full round).
    expect(initialRemainingMs({ serverTimestamp: now + 300_000, totalDurationMs: 60_000 }, now)).toBe(60_000);
  });

  it("ignores network jitter but follows real jumps (the last call)", () => {
    expect(reanchorEnd(10_000, 1_000, 9_100)).toBe(10_000);
    expect(reanchorEnd(60_000, 1_000, 10_000)).toBe(11_000);
    expect(reanchorEnd(0, 1_000, 5_000)).toBe(6_000);
  });
});

describe("rmsDb", () => {
  it("measures dBFS and reports digital silence as -Infinity", () => {
    expect(rmsDb([1, -1, 1, -1])).toBeCloseTo(0);
    expect(rmsDb([0.1, -0.1])).toBeCloseTo(-20);
    expect(rmsDb([0, 0, 0])).toBe(-Infinity);
  });
});

describe("BlowDetector", () => {
  function run(det: BlowDetector, db: number, from: number, ms: number) {
    let frame = det.feed(db, from);
    for (let t = from + 50; t <= from + ms; t += 50) frame = det.feed(db, t);
    return frame;
  }

  it("measures the room first, then counts only sustained frames well above it", () => {
    const det = new BlowDetector();
    det.startStage(0);
    expect(det.feed(-60, 0).calibrating).toBe(true);
    run(det, -60, 50, 450);
    expect(det.calibrated).toBe(true);
    expect(det.thresholdDb).toBe(-38); // -60 + 15 = -45, raised to the minimum

    // Party chatter at -45 dBFS doesn't count.
    expect(det.feed(-45, 600).blowing).toBe(false);
    // One loud bump doesn't either; a sustained blow does.
    expect(det.feed(-12, 650).blowing).toBe(false);
    const f = det.feed(-12, 700);
    expect(f.blowing).toBe(true);
    expect(f.strength).toBeGreaterThan(0.9);
    expect(f.level).toBeGreaterThan(f.thresholdLevel ?? 1);
  });

  it("sits relative to a loud room's floor", () => {
    const det = new BlowDetector();
    det.startStage(0);
    run(det, -42, 0, 500);
    expect(det.thresholdDb).toBe(-42 + 15);

    // Implausibly loud "floor": capped so a real blow still clears it.
    const loud = new BlowDetector();
    loud.startStage(0);
    run(loud, -15, 0, 500);
    expect(loud.thresholdDb).toBe(-35 + 15);
  });

  it("isn't fooled by a player who starts blowing straight away (uses the quiet frames from Strike)", () => {
    const det = new BlowDetector();
    for (let i = 0; i < 30; i++) det.observeAmbient(-62);
    det.startStage(0);
    run(det, -10, 0, 500);
    expect(det.floorDb).toBe(-62);
    expect(det.feed(-10, 600).blowing).toBe(true);
  });

  it("flags a dead mic after a stretch of digital silence", () => {
    const det = new BlowDetector();
    det.startStage(0);
    expect(run(det, -Infinity, 0, BLOW.DEAD_MS - 500).dead).toBe(false);
    expect(run(det, -Infinity, BLOW.DEAD_MS - 450, 600).dead).toBe(true);
    expect(det.feed(-70, BLOW.DEAD_MS + 500).dead).toBe(false);
    expect(BLOW.DEAD_MS).toBeLessThan(5_000);
  });

  it("maps strength to the server's amplitude range", () => {
    expect(blowAmplitude(0)).toBe(0.5);
    expect(blowAmplitude(1)).toBe(2);
    expect(blowAmplitude(9)).toBe(2);
  });
});

describe("StrokeCounter", () => {
  it("counts each long enough leg of a back-and-forth swipe once", () => {
    const s = new StrokeCounter(70, 12);
    s.start(100);
    const moves = [120, 150, 175, 200, 260, 300]; // one long drag right
    expect(moves.filter((x) => s.move(x)).length).toBe(1);
    expect([290, 250, 220].filter((x) => s.move(x)).length).toBe(1); // back left ≥ 70
    expect([226, 232].filter((x) => s.move(x)).length).toBe(0); // a wobble
    expect(s.dragged).toBe(true);
  });

  it("treats a touch that barely moves as a tap", () => {
    const s = new StrokeCounter(70, 12);
    s.start(50);
    expect(s.move(55)).toBe(false);
    expect(s.dragged).toBe(false);
  });
});

describe("LocalProgress", () => {
  it("moves instantly and hands over to the server's value", () => {
    const p = new LocalProgress(200);
    p.add(1, 0);
    p.add(1, 100);
    expect(p.value(16)).toBe(2);
    p.sync(1, 250); // the server saw the first tap; the second is in flight
    expect(p.value(16)).toBe(2);
    p.sync(2, 400);
    expect(p.value(16)).toBe(2);
    p.add(20, 400);
    expect(p.value(16)).toBe(16);
  });

  it("mirrors the server's shake gain clamp", () => {
    expect(shakeGain(2)).toBe(6);
    expect(shakeGain(10)).toBe(7.5);
  });
});
