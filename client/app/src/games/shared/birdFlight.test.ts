import { describe, expect, it } from "vitest";
import {
  BIRD_Y,
  FlapDetector,
  GLIDE_DEG,
  MIN_AHEAD_M,
  TAPS_FULL,
  TEAM_COLORS,
  TapFlapMeter,
  WingBeat,
  bankDeg,
  decodeCourse,
  decodeTick,
  formatClock,
  laneCamera,
  lerpSnap,
  maxColumnWidth,
  normalizeWord,
  ordinal,
  standings,
  teamColor,
} from "./birdFlight";

const G = 9.81;
const HZ = 60;

/** Run a detector over `secs` of samples from `accel(t)` (linear, m/s², along gravity). */
function simulate(
  accel: (t: number) => number,
  secs: number,
  opts: { withLinear?: boolean; noise?: number; sideways?: (t: number) => number } = {},
) {
  const det = new FlapDetector();
  const withLinear = opts.withLinear ?? true;
  let seed = 7;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
  const n = Math.round(secs * HZ);
  let t = 0;
  for (let i = 0; i < n; i++) {
    t = 1000 + (i * 1000) / HZ;
    const s = t / 1000;
    const v = accel(s) + (opts.noise ?? 0) * rand();
    const side = opts.sideways?.(s) ?? 0;
    // Phone held flat-ish: gravity along +y (as accelerationIncludingGravity reports it).
    const lin = { x: side, y: v, z: (opts.noise ?? 0) * rand() };
    det.feed(withLinear ? lin : null, { x: lin.x, y: G + lin.y, z: lin.z }, t);
  }
  return { det, t };
}

describe("FlapDetector", () => {
  it("reads big 2 Hz arm flaps as high amplitude at about 2 Hz", () => {
    const { det, t } = simulate((s) => 18 * Math.sin(2 * Math.PI * 2 * s), 4);
    const { a, r } = det.summary(t);
    expect(a).toBeGreaterThan(0.75);
    expect(r).toBeGreaterThan(1.7);
    expect(r).toBeLessThan(2.3);
  });

  it("works from accelerationIncludingGravity alone", () => {
    const { det, t } = simulate((s) => 18 * Math.sin(2 * Math.PI * 1.6 * s), 5, { withLinear: false });
    const { a, r } = det.summary(t);
    expect(a).toBeGreaterThan(0.5);
    expect(r).toBeGreaterThan(1.3);
    expect(r).toBeLessThan(1.9);
  });

  it("ignores a resting phone and walking-level jiggle", () => {
    const rest = simulate(() => 0, 3, { noise: 0.4 });
    expect(rest.det.summary(rest.t)).toEqual({ a: 0, r: 0 });
    const walk = simulate((s) => 2.2 * Math.sin(2 * Math.PI * 1.8 * s), 4, { noise: 0.5, sideways: (s) => 1.2 * Math.sin(2 * Math.PI * 0.9 * s) });
    const w = walk.det.summary(walk.t);
    expect(w.r).toBe(0);
    expect(w.a).toBeLessThan(0.15);
  });

  it("gentle flaps give a smaller amplitude than big ones", () => {
    const small = simulate((s) => 7 * Math.sin(2 * Math.PI * 1.5 * s), 4);
    const big = simulate((s) => 20 * Math.sin(2 * Math.PI * 1.5 * s), 4);
    expect(small.det.summary(small.t).a).toBeLessThan(big.det.summary(big.t).a);
    expect(small.det.summary(small.t).r).toBeGreaterThan(1);
  });

  it("drops to zero when flapping stops or samples stop", () => {
    const det = new FlapDetector();
    let t = 1000;
    for (let i = 0; i < 180; i++, t += 1000 / HZ) {
      const v = 18 * Math.sin(2 * Math.PI * 2 * (t / 1000));
      det.feed({ x: 0, y: v, z: 0 }, { x: 0, y: G + v, z: 0 }, t);
    }
    expect(det.summary(t).r).toBeGreaterThan(1);
    for (let i = 0; i < 120; i++, t += 1000 / HZ) det.feed({ x: 0, y: 0, z: 0 }, { x: 0, y: G, z: 0 }, t);
    expect(det.summary(t)).toEqual({ a: 0, r: 0 });
    expect(det.summary(t + 1000)).toEqual({ a: 0, r: 0 });
  });

  it("rejects samples without data", () => {
    const det = new FlapDetector();
    expect(det.feed(null, null, 1)).toBe(false);
    expect(det.feed({ x: null, y: 1, z: 1 }, { x: Number.NaN, y: 0, z: 0 }, 2)).toBe(false);
    expect(det.lastSampleAt).toBe(0);
  });
});

describe("TapFlapMeter", () => {
  it("maps tap speed to the flap scale: about 7 taps/s is full rate", () => {
    const m = new TapFlapMeter();
    expect(m.summary(0)).toEqual({ a: 0, r: 0 });
    let t = 0;
    for (let i = 0; i < 20; i++, t += 1000 / TAPS_FULL) m.tap(t);
    const s = m.summary(t);
    expect(s.a).toBe(1);
    expect(s.r).toBeGreaterThan(1.6);
    const slow = new TapFlapMeter();
    for (let i = 0; i < 6; i++) slow.tap(i * 500);
    expect(slow.summary(2600).r).toBeLessThan(0.8);
    expect(slow.summary(5000)).toEqual({ a: 0, r: 0 });
  });
});

describe("WingBeat", () => {
  it("beats at the real amplitude and glides when the flapping stops", () => {
    const wing = new WingBeat();
    let min = Infinity;
    let max = -Infinity;
    let downs = 0;
    for (let i = 0; i < 120; i++) {
      const a = wing.step(1 / 60, 1, 2);
      if (i > 30) {
        min = Math.min(min, a);
        max = Math.max(max, a);
      }
      if (wing.downstroke) downs++;
    }
    expect(max - min).toBeGreaterThan(70);
    expect(downs).toBeGreaterThanOrEqual(3);
    expect(downs).toBeLessThanOrEqual(5);
    for (let i = 0; i < 120; i++) wing.step(1 / 60, 0, 0);
    expect(Math.abs(wing.angle - GLIDE_DEG)).toBeLessThan(1);

    const small = new WingBeat();
    let smin = Infinity;
    let smax = -Infinity;
    for (let i = 0; i < 120; i++) {
      const a = small.step(1 / 60, 0.3, 2);
      if (i > 30) {
        smin = Math.min(smin, a);
        smax = Math.max(smax, a);
      }
    }
    expect(smax - smin).toBeLessThan((max - min) * 0.5);
  });
});

describe("course and ticks", () => {
  it("decodes the course and the compact ticks", () => {
    const course = decodeCourse({ halfWidth: 6, nest: 440, obstacles: [[150, 400, 110, 0], [-200, 320, 45, 1], [1]] });
    expect(course.obstacles).toEqual([
      { x: -2, d: 32, r: 0.45, kind: 1 },
      { x: 1.5, d: 40, r: 1.1, kind: 0 },
    ]);
    const tick = decodeTick({ t: 5000, b: [[3, -120, 1234, 125, 15, 80, 90, 20, 40, 50, 18, 0, 0, 0, 1 | 4, 2], [1, 2]] });
    const snap = tick.get(3)!;
    expect(tick.size).toBe(1);
    expect(snap).toMatchObject({ x: -1.2, d: 123.4, v: 12.5, vx: 1.5, lp: 0.8, la: 0.9, lr: 2, rp: 0.4, rr: 1.8 });
    expect(snap.stunned).toBe(true);
    expect(snap.leftEmpty).toBe(true);
    expect(snap.nested).toBe(false);
    expect(snap.collisions).toBe(2);
  });

  it("interpolates between ticks and never runs backwards", () => {
    const a = decodeTick({ t: 0, b: [[0, 0, 100, 100, 0, 50, 50, 20, 50, 50, 20, 0, 0, 0, 0, 0]] }).get(0)!;
    const b = decodeTick({ t: 80, b: [[0, 100, 110, 100, 0, 50, 50, 20, 50, 50, 20, 0, 0, 0, 0, 0]] }).get(0)!;
    expect(lerpSnap(a, b, 0.5).d).toBeCloseTo(10.5);
    expect(lerpSnap(a, b, 0.5).x).toBeCloseTo(0.5);
    expect(lerpSnap(a, b, 3).d).toBeCloseTo(11.25);
    expect(lerpSnap(b, a, 0.5)).toBe(a);
    expect(lerpSnap(undefined, b, 0.5)).toBe(b);
  });
});

describe("TV layout", () => {
  it("always shows the whole course width and enough course ahead", () => {
    // 8 teams across 1280×720 and 960×720 (4:3): ~150 / ~112 px lanes.
    for (const [w, h] of [[150, 420], [112, 440], [380, 420], [620, 420]]) {
      const cam = laneCamera(w, h, 6);
      expect(cam.scale * 12).toBeLessThanOrEqual(w);
      expect(cam.ahead).toBeGreaterThanOrEqual(MIN_AHEAD_M - 1e-9);
      expect(cam.birdY).toBeCloseTo(h * BIRD_Y);
    }
    expect(maxColumnWidth(420)).toBe(378);
  });

  it("rolls the bird away from the stronger wing", () => {
    expect(bankDeg(1, 0.3, 2)).toBeGreaterThan(0);
    expect(bankDeg(0.2, 1, -2)).toBeLessThan(0);
    expect(Math.abs(bankDeg(1, 0, 20))).toBeLessThanOrEqual(28);
  });
});

describe("misc", () => {
  it("mirrors the server's word rule", () => {
    expect(normalizeWord(" thunder ")).toBe("Thunder");
    expect(normalizeWord("two words")).toBeNull();
    expect(normalizeWord("a")).toBeNull();
    expect(normalizeWord("abcdefghijklm")).toBeNull();
  });

  it("formats and ranks", () => {
    expect(ordinal(1)).toBe("1st");
    expect(ordinal(2)).toBe("2nd");
    expect(ordinal(3)).toBe("3rd");
    expect(ordinal(11)).toBe("11th");
    expect(formatClock(45_000)).toBe("0:45");
    expect(formatClock(59_001)).toBe("1:00");
    expect(standings([{ teamId: 0, total: 10 }, { teamId: 1, total: 30 }, { teamId: 2, total: 10 }]).map((s) => [s.teamId, s.place])).toEqual([[1, 1], [0, 2], [2, 2]]);
    expect(teamColor(9)).toBe(TEAM_COLORS[1]);
    expect(TEAM_COLORS).toHaveLength(8);
  });
});
