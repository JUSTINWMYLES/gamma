import { afterEach, describe, it, expect, vi } from "vitest";
import PaintMatchGame from "../src/games/registry-40-paint-match";
import {
  mixToRGB,
  deltaE,
  rgbToLab,
  computeScore,
  rankResults,
  generateTarget,
  generateTargetColor,
  randomTargetMix,
  HALF_SCORE_DELTA_E,
  MIN_TARGET_DISTANCE,
} from "../src/games/registry-40-paint-match/colorUtils";
import { seededRng } from "../src/utils/rng";
// The phone's copy of the mixer (the client build can't import server code).
import {
  mixToRGB as clientMixToRGB,
  matchPercent,
  colourName,
  BUCKETS,
} from "../../client/app/src/games/shared/paintMix";
import type {
  PaintMix,
  RGB,
  RoundResult,
} from "../src/games/registry-40-paint-match/colorUtils";

// ── mixToRGB ─────────────────────────────────────────────────────────────────

describe("mixToRGB", () => {
  it("empty mix (all zeros) returns white", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 0, white: 0, black: 0 });
    expect(rgb).toEqual([255, 255, 255]);
  });

  it("pure red paint produces red-ish colour", () => {
    const rgb = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    expect(rgb[0]).toBeGreaterThan(200); // high R
    expect(rgb[1]).toBeLessThan(50);     // low G
    expect(rgb[2]).toBeLessThan(50);     // low B
  });

  it("pure yellow paint produces yellow-ish colour", () => {
    const rgb = mixToRGB({ red: 0, yellow: 1, blue: 0, white: 0, black: 0 });
    expect(rgb[0]).toBeGreaterThan(200); // high R
    expect(rgb[1]).toBeGreaterThan(200); // high G
    expect(rgb[2]).toBeLessThan(50);     // low B
  });

  it("pure blue paint produces blue-ish colour", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 1, white: 0, black: 0 });
    expect(rgb[0]).toBeLessThan(50);     // low R
    expect(rgb[1]).toBeLessThan(110);    // some G (paint ultramarine, not RGB blue)
    expect(rgb[2]).toBeGreaterThan(200); // high B
  });

  it("pure white paint returns white", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 0, white: 1, black: 0 });
    expect(rgb).toEqual([255, 255, 255]);
  });

  it("pure black paint returns black", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 0, white: 0, black: 1 });
    expect(rgb).toEqual([0, 0, 0]);
  });

  // P2: the mixer normalised by the SUM of red/yellow/blue, so yellow + blue
  // came out grey-sage (128,178,128) and red + yellow a pale (255,160,64).
  // Paint-like mixing: equal parts land on the secondary colour.
  it("red + yellow mixes orange", () => {
    const rgb = mixToRGB({ red: 1, yellow: 1, blue: 0, white: 0, black: 0 });
    expect(rgb).toEqual([255, 130, 0]);
    // Any equal amount gives the same hue (only strength changes).
    const half = mixToRGB({ red: 0.5, yellow: 0.5, blue: 0, white: 0, black: 0 });
    expect(half[0]).toBeGreaterThan(half[1]);
    expect(half[1]).toBeGreaterThan(half[2]);
  });

  it("red + blue mixes purple", () => {
    const rgb = mixToRGB({ red: 1, yellow: 0, blue: 1, white: 0, black: 0 });
    expect(rgb).toEqual([120, 30, 140]);
  });

  it("yellow + blue mixes green, not grey", () => {
    const [r, g, b] = mixToRGB({ red: 0, yellow: 1, blue: 1, white: 0, black: 0 });
    expect(g).toBeGreaterThan(r + 100);
    expect(g).toBeGreaterThan(b + 60);
    const lab = rgbToLab([r, g, b]);
    expect(lab[1]).toBeLessThan(-40); // clearly on the green side of a*
    // Even a 60/40 split at half strength still reads green.
    const [r2, g2, b2] = mixToRGB({ red: 0, yellow: 0.3, blue: 0.2, white: 0, black: 0 });
    expect(g2).toBeGreaterThan(r2);
    expect(g2).toBeGreaterThan(b2);
  });

  it("more yellow pushes green towards lime, more blue towards teal", () => {
    const lime = mixToRGB({ red: 0, yellow: 1, blue: 0.4, white: 0, black: 0 });
    const teal = mixToRGB({ red: 0, yellow: 0.4, blue: 1, white: 0, black: 0 });
    expect(lime[0]).toBeGreaterThan(teal[0]);
    expect(teal[2]).toBeGreaterThan(lime[2]);
  });

  it("white tints red to pink", () => {
    const [r, g, b] = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 1, black: 0 });
    expect(r).toBeGreaterThan(230);
    expect(g).toBeGreaterThan(120);
    expect(b).toBeGreaterThan(120);
  });

  it("adding white lightens a colour", () => {
    const dark = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    const light = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 1, black: 0 });
    // Lightened version should have higher G and B channels (tinted towards white)
    expect(light[1]).toBeGreaterThan(dark[1]);
    expect(light[2]).toBeGreaterThan(dark[2]);
  });

  it("adding black darkens a colour", () => {
    const bright = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    const darkened = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 1 });
    // Darkened version should have lower R channel
    expect(darkened[0]).toBeLessThan(bright[0]);
  });

  it("all three primaries at full strength mix a near-black", () => {
    const rgb = mixToRGB({ red: 1, yellow: 1, blue: 1, white: 0, black: 0 });
    for (const ch of rgb) expect(ch).toBeLessThan(60);
    // Half of each is a mid grey: no colour cast to hide behind.
    const lazy = mixToRGB({ red: 0.5, yellow: 0.5, blue: 0.5, white: 0, black: 0 });
    const [, a, bStar] = rgbToLab(lazy);
    expect(Math.hypot(a, bStar)).toBeLessThan(8);
  });

  it("a little paint on its own stays pastel; more paint is stronger", () => {
    const pale = mixToRGB({ red: 0.2, yellow: 0, blue: 0, white: 0, black: 0 });
    const strong = mixToRGB({ red: 0.9, yellow: 0, blue: 0, white: 0, black: 0 });
    expect(pale[1]).toBeGreaterThan(strong[1]);
    expect(pale[0]).toBeGreaterThan(220);
  });

  it("returns integers in [0, 255]", () => {
    const rgb = mixToRGB({ red: 0.7, yellow: 0.3, blue: 0.1, white: 0.2, black: 0.05 });
    for (const ch of rgb) {
      expect(Number.isInteger(ch)).toBe(true);
      expect(ch).toBeGreaterThanOrEqual(0);
      expect(ch).toBeLessThanOrEqual(255);
    }
  });

  it("clamps negative input values to 0", () => {
    const rgb = mixToRGB({ red: -1, yellow: 0, blue: 0, white: 0, black: 0 });
    // Negative is clamped to 0, so this is like empty mix → white
    expect(rgb).toEqual([255, 255, 255]);
  });

  it("clamps input values above 1 to 1", () => {
    const clamped = mixToRGB({ red: 5, yellow: 0, blue: 0, white: 0, black: 0 });
    const normal = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    expect(clamped).toEqual(normal);
  });
});

// ── rgbToLab ─────────────────────────────────────────────────────────────────

describe("rgbToLab", () => {
  it("black has L* near 0", () => {
    const lab = rgbToLab([0, 0, 0]);
    expect(lab[0]).toBeCloseTo(0, 0);
  });

  it("white has L* near 100", () => {
    const lab = rgbToLab([255, 255, 255]);
    expect(lab[0]).toBeCloseTo(100, 0);
  });

  it("pure red has positive a* (red axis)", () => {
    const lab = rgbToLab([255, 0, 0]);
    expect(lab[1]).toBeGreaterThan(0);
  });

  it("pure green has negative a* (green axis)", () => {
    const lab = rgbToLab([0, 128, 0]);
    expect(lab[1]).toBeLessThan(0);
  });

  it("pure blue has negative b* (blue axis)", () => {
    const lab = rgbToLab([0, 0, 255]);
    expect(lab[2]).toBeLessThan(0);
  });

  it("pure yellow has positive b* (yellow axis)", () => {
    const lab = rgbToLab([255, 255, 0]);
    expect(lab[2]).toBeGreaterThan(0);
  });
});

// ── deltaE ───────────────────────────────────────────────────────────────────

describe("deltaE", () => {
  it("identical colours have distance 0", () => {
    expect(deltaE([128, 64, 200], [128, 64, 200])).toBe(0);
  });

  it("black vs white has large distance", () => {
    const d = deltaE([0, 0, 0], [255, 255, 255]);
    expect(d).toBeGreaterThan(90);
  });

  it("similar colours have small distance", () => {
    const d = deltaE([100, 100, 100], [105, 100, 100]);
    expect(d).toBeLessThan(5);
  });

  it("is symmetric", () => {
    const d1 = deltaE([255, 0, 0], [0, 0, 255]);
    const d2 = deltaE([0, 0, 255], [255, 0, 0]);
    expect(d1).toBeCloseTo(d2, 10);
  });

  it("is non-negative", () => {
    const d = deltaE([50, 100, 150], [200, 50, 25]);
    expect(d).toBeGreaterThanOrEqual(0);
  });

  it("red vs green has large distance", () => {
    const d = deltaE([255, 0, 0], [0, 255, 0]);
    expect(d).toBeGreaterThan(50);
  });
});

// ── computeScore ─────────────────────────────────────────────────────────────

describe("computeScore", () => {
  it("perfect match (distance 0) gives 1000", () => {
    expect(computeScore(0)).toBe(1000);
  });

  it("half marks at HALF_SCORE_DELTA_E", () => {
    expect(computeScore(HALF_SCORE_DELTA_E)).toBe(500);
  });

  it("is forgiving at the top and steep through the usual misses (P1)", () => {
    expect(computeScore(2)).toBeGreaterThan(990);
    expect(computeScore(5)).toBeGreaterThan(940);
    expect(computeScore(40)).toBeLessThan(250);
    expect(computeScore(60)).toBeLessThan(130);
    // The old linear curve still gave 600 points at ΔE 60.
  });

  it("very far mixes score next to nothing, never negative", () => {
    expect(computeScore(150)).toBeLessThan(30);
    expect(computeScore(1000)).toBe(0);
    expect(computeScore(Number.NaN)).toBe(0);
    expect(computeScore(-5)).toBe(1000);
  });

  it("returns non-negative integer", () => {
    const score = computeScore(42.7);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(score)).toBe(true);
  });

  it("closer distance gives higher score", () => {
    const close = computeScore(10);
    const far = computeScore(80);
    expect(close).toBeGreaterThan(far);
  });
});

// ── rankResults ──────────────────────────────────────────────────────────────

describe("rankResults", () => {
  it("ranks players by distance ascending (closest first)", () => {
    const results: RoundResult[] = [
      { playerId: "a", mixRGB: [255, 0, 0], distance: 30, score: 800, rank: 0 },
      { playerId: "b", mixRGB: [0, 255, 0], distance: 10, score: 933, rank: 0 },
      { playerId: "c", mixRGB: [0, 0, 255], distance: 50, score: 667, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].playerId).toBe("b");
    expect(results[1].playerId).toBe("a");
    expect(results[2].playerId).toBe("c");
  });

  it("assigns rank numbers starting from 1", () => {
    const results: RoundResult[] = [
      { playerId: "x", mixRGB: [128, 128, 128], distance: 5, score: 967, rank: 0 },
      { playerId: "y", mixRGB: [64, 64, 64], distance: 15, score: 900, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].rank).toBe(1);
    expect(results[1].rank).toBe(2);
  });

  it("handles empty array", () => {
    const results: RoundResult[] = [];
    expect(rankResults(results)).toEqual([]);
  });

  it("single player gets rank 1", () => {
    const results: RoundResult[] = [
      { playerId: "solo", mixRGB: [100, 100, 100], distance: 20, score: 867, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].rank).toBe(1);
  });

  it("breaks ties by score descending", () => {
    const results: RoundResult[] = [
      { playerId: "a", mixRGB: [100, 100, 100], distance: 20, score: 800, rank: 0 },
      { playerId: "b", mixRGB: [100, 100, 100], distance: 20, score: 900, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].playerId).toBe("b");
  });
});

// ── generateTargetColor ──────────────────────────────────────────────────────

describe("generateTargetColor", () => {
  const rngFor = (seed: number) => seededRng(seed);

  it("returns an RGB triplet with values in [0, 255]", () => {
    const rgb = generateTargetColor([], rngFor(1));
    expect(rgb.length).toBe(3);
    for (const ch of rgb) {
      expect(ch).toBeGreaterThanOrEqual(0);
      expect(ch).toBeLessThanOrEqual(255);
      expect(Number.isInteger(ch)).toBe(true);
    }
  });

  it("is reproducible per seed and varies across seeds", () => {
    expect(generateTargetColor([], rngFor(7))).toEqual(generateTargetColor([], rngFor(7)));
    const colours = new Set<string>();
    for (let i = 0; i < 20; i++) colours.add(generateTargetColor([], rngFor(i + 1)).join(","));
    expect(colours.size).toBeGreaterThan(15);
  });

  it("keeps consecutive targets at least MIN_TARGET_DISTANCE apart", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const rng = rngFor(seed);
      const targets: RGB[] = [];
      for (let i = 0; i < 5; i++) targets.push(generateTargetColor(targets, rng));
      for (let i = 1; i < targets.length; i++) {
        for (let j = 0; j < i; j++) {
          expect(deltaE(targets[i], targets[j])).toBeGreaterThanOrEqual(MIN_TARGET_DISTANCE);
        }
      }
    }
  });

  it("only generates exactly mixable targets on the sliders' 1 % steps (C8)", () => {
    const rng = rngFor(99);
    for (let i = 0; i < 300; i++) {
      const { mix, rgb } = generateTarget([], rng);
      expect(rgb).toEqual(mixToRGB(mix));
      for (const v of Object.values(mix)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
        expect(Math.abs(v * 100 - Math.round(v * 100))).toBeLessThan(1e-9);
      }
    }
  });

  it("targets are saturated colours, not beige and grey (P1)", () => {
    const rng = rngFor(2024);
    let chromaSum = 0;
    let nearGrey = 0;
    const N = 1000;
    for (let i = 0; i < N; i++) {
      const [, a, b] = rgbToLab(mixToRGB(randomTargetMix(rng)));
      const chroma = Math.hypot(a, b);
      chromaSum += chroma;
      if (chroma < 20) nearGrey++;
    }
    // The old uniform generator averaged chroma 32 with 26 % near-grey.
    expect(chromaSum / N).toBeGreaterThan(50);
    expect(nearGrey / N).toBeLessThan(0.03);
  });
});

// ── Scoring rewards matching (P1) ────────────────────────────────────────────

describe("scoring rewards matching skill over many seeded targets (P1)", () => {
  const N = 1500;
  const BUCKET_KEYS = ["red", "yellow", "blue", "white", "black"] as const;
  const scoreOf = (mix: PaintMix, target: RGB) => computeScore(deltaE(mixToRGB(mix), target));
  /** A player who lands each slider within ±spread of the answer (1 % steps). */
  const near = (answer: PaintMix, spread: number, rng: () => number): PaintMix => {
    const out = { ...answer };
    for (const k of BUCKET_KEYS) {
      const v = answer[k] + (rng() * 2 - 1) * spread;
      out[k] = Math.round(Math.min(1, Math.max(0, v)) * 100) / 100;
    }
    return out;
  };

  function averages() {
    const targetRng = seededRng(424242);
    const playRng = seededRng(17);
    const totals = { lazy: 0, whiteOnly: 0, random: 0, skilled: 0, sharp: 0 };
    const targets: Array<{ mix: PaintMix; rgb: RGB }> = [];
    for (let i = 0; i < N; i++) {
      const { mix, rgb } = generateTarget([], targetRng);
      targets.push({ mix, rgb });
      totals.lazy += scoreOf({ red: 0.5, yellow: 0.5, blue: 0.5, white: 0, black: 0 }, rgb);
      totals.whiteOnly += scoreOf({ red: 0, yellow: 0, blue: 0, white: 0.5, black: 0 }, rgb);
      totals.random += scoreOf(
        { red: playRng(), yellow: playRng(), blue: playRng(), white: playRng() * 0.5, black: playRng() * 0.3 },
        rgb,
      );
      totals.skilled += scoreOf(near(mix, 0.15, playRng), rgb);
      totals.sharp += scoreOf(near(mix, 0.05, playRng), rgb);
    }
    const avg = Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, v / N])) as typeof totals;
    return { avg, targets };
  }

  const { avg, targets } = averages();

  it("a lazy 50/50/50 mix averages well below a skilled match", () => {
    // Before: lazy 802 vs skilled 936 — near enough to not bother looking.
    expect(avg.lazy).toBeLessThan(300);
    expect(avg.skilled).toBeGreaterThan(700);
    expect(avg.lazy).toBeLessThan(avg.skilled * 0.35);
  });

  it("near-perfect play scores above 90 % and beats skilled play", () => {
    expect(avg.sharp).toBeGreaterThan(900);
    expect(avg.sharp).toBeGreaterThan(avg.skilled);
  });

  it("ignoring the TV (white only, random sliders) scores poorly", () => {
    expect(avg.whiteOnly).toBeLessThan(250);
    expect(avg.random).toBeLessThan(300);
  });

  it("no single fixed mix is a safe bet", () => {
    // Coarse search over every "always play this" mix.
    const steps = [0, 0.25, 0.5, 0.75, 1];
    const sample = targets.slice(0, 300);
    let best = 0;
    for (const red of steps) for (const yellow of steps) for (const blue of steps) {
      for (const white of [0, 0.25, 0.5]) for (const black of [0, 0.15, 0.3]) {
        const rgb = mixToRGB({ red, yellow, blue, white, black });
        let total = 0;
        for (const t of sample) total += computeScore(deltaE(rgb, t.rgb));
        best = Math.max(best, total / sample.length);
      }
    }
    expect(best).toBeLessThan(350);
  });
});

// ── Phone/server mixer parity (P2) ───────────────────────────────────────────

describe("phone preview mixes exactly like the server (paintMix.ts parity)", () => {
  it("agrees on a grid of slider positions", () => {
    const steps = [0, 0.01, 0.1, 0.25, 0.33, 0.5, 0.67, 0.99, 1];
    let checked = 0;
    for (const red of steps) for (const yellow of steps) for (const blue of steps) {
      for (const white of steps) for (const black of steps) {
        const mix = { red, yellow, blue, white, black };
        const server = mixToRGB(mix);
        const client = clientMixToRGB(mix);
        if (server[0] !== client[0] || server[1] !== client[1] || server[2] !== client[2]) {
          throw new Error(`mixers disagree on ${JSON.stringify(mix)}: server ${server} vs phone ${client}`);
        }
        checked++;
      }
    }
    expect(checked).toBe(9 ** 5);
  });

  it("agrees on random slider values (1 % steps and raw floats)", () => {
    const rng = seededRng(31337);
    for (let i = 0; i < 5000; i++) {
      const raw = { red: rng(), yellow: rng(), blue: rng(), white: rng(), black: rng() };
      const step = (v: number) => Math.round(v * 100) / 100;
      const stepped: PaintMix = {
        red: step(raw.red), yellow: step(raw.yellow), blue: step(raw.blue), white: step(raw.white), black: step(raw.black),
      };
      expect(clientMixToRGB(raw)).toEqual(mixToRGB(raw));
      expect(clientMixToRGB(stepped)).toEqual(mixToRGB(stepped));
    }
  });

  it("agrees on hostile values (NaN, negatives, > 1)", () => {
    const odd = [Number.NaN, -1, 5, Number.POSITIVE_INFINITY];
    for (const v of odd) {
      const mix = { red: v, yellow: 0.4, blue: v, white: 0.2, black: v };
      expect(clientMixToRGB(mix)).toEqual(mixToRGB(mix));
    }
  });

  it("bucket swatches show what each paint mixes to on its own", () => {
    for (const b of BUCKETS) {
      expect(b.rgb).toEqual(mixToRGB({ red: 0, yellow: 0, blue: 0, white: 0, black: 0, [b.key]: 1 }));
    }
  });

  it("matchPercent and colourName are sane", () => {
    expect(matchPercent(1000)).toBe(100);
    expect(matchPercent(0)).toBe(0);
    expect(matchPercent(504)).toBe(50);
    expect(matchPercent(Number.NaN)).toBe(0);
    expect(colourName(mixToRGB({ red: 0, yellow: 1, blue: 1, white: 0, black: 0 }))).toMatch(/green/);
    expect(colourName(mixToRGB({ red: 1, yellow: 1, blue: 0, white: 0, black: 0 }))).toMatch(/orange/);
    expect(colourName(mixToRGB({ red: 1, yellow: 0, blue: 1, white: 0, black: 0 }))).toMatch(/purple|violet|magenta/);
    expect(colourName([128, 128, 128])).toBe("a grey");
    expect(colourName(mixToRGB({ red: 1, yellow: 0, blue: 0, white: 1.0, black: 0 }))).toMatch(/pink/);
  });
});

// ── Integration: full mix-to-score flow ──────────────────────────────────────

describe("integration: mix → RGB → distance → score → rank", () => {
  it("a closer mix gets a higher score than a farther mix", () => {
    const target: RGB = [200, 100, 50];

    // Mix that should be somewhat close to an orange/brown target
    const closeMix: PaintMix = { red: 0.7, yellow: 0.5, blue: 0, white: 0.1, black: 0.1 };
    const farMix: PaintMix = { red: 0, yellow: 0, blue: 1, white: 0, black: 0 };

    const closeRGB = mixToRGB(closeMix);
    const farRGB = mixToRGB(farMix);

    const closeDist = deltaE(closeRGB, target);
    const farDist = deltaE(farRGB, target);

    expect(closeDist).toBeLessThan(farDist);
    expect(computeScore(closeDist)).toBeGreaterThan(computeScore(farDist));
  });

  it("full flow: mix → RGB → distance → score → rank", () => {
    const target: RGB = [128, 64, 192];

    const mixes: PaintMix[] = [
      { red: 0.5, yellow: 0, blue: 0.8, white: 0.1, black: 0 },
      { red: 0, yellow: 1, blue: 0, white: 0, black: 0 },
      { red: 0.3, yellow: 0.1, blue: 0.5, white: 0.2, black: 0.1 },
    ];

    const results: RoundResult[] = mixes.map((mix, i) => {
      const rgb = mixToRGB(mix);
      const distance = deltaE(rgb, target);
      const score = computeScore(distance);
      return {
        playerId: `player-${i}`,
        mixRGB: rgb,
        distance: Math.round(distance * 100) / 100,
        score,
        rank: 0,
      };
    });

    rankResults(results);

    // Verify ranks are assigned correctly
    expect(results[0].rank).toBe(1);
    expect(results[1].rank).toBe(2);
    expect(results[2].rank).toBe(3);

    // Verify ordering: lowest distance first
    expect(results[0].distance).toBeLessThanOrEqual(results[1].distance);
    expect(results[1].distance).toBeLessThanOrEqual(results[2].distance);

    // Verify all scores are valid
    for (const r of results) {
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(1000);
    }
  });

  it("re-mixing a generated target's own recipe scores a perfect 1000", () => {
    const { mix, rgb: target } = generateTarget([], seededRng(5));
    const distance = deltaE(mixToRGB(mix), target);
    expect(distance).toBe(0);
    expect(computeScore(distance)).toBe(1000);
  });
});

// ── Game: round-state sync, drops, reconnects (G40-1 / G40-2 / GX-02) ────────

describe("PaintMatchGame audit fixes", () => {
  afterEach(() => { vi.useRealTimers(); });

  function createRoom(playerIds: string[] = ["p1", "p2", "p3"], tvIds: string[] = ["tv"]) {
    const players = new Map(
      playerIds.map((id) => [id, { id, name: id, score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }]),
    );
    return {
      state: {
        phase: "in_round",
        selectedGame: "registry-40-paint-match",
        roomCode: "PAINT",
        phaseStartedAt: 0,
        currentRound: 1,
        isPracticeRound: false,
        roundDurationSecs: 30,
        gameConfig: { roundCount: 1, timeLimitSecs: 30, practiceRoundEnabled: false },
        players,
      },
      broadcast: vi.fn(),
      clients: [...playerIds, ...tvIds].map((sessionId) => ({ sessionId, send: vi.fn() })),
      getViewScreenSessionIds: () => new Set(tvIds),
    } as any;
  }
  const client = (room: any, id: string) => room.clients.find((c: any) => c.sessionId === id);
  const types = (c: any) => c.send.mock.calls.map(([type]: [string]) => type);
  const MIX = { red: 0.5, yellow: 0.2, blue: 0, white: 0.1, black: 0 };

  async function startRound(room: any) {
    vi.useFakeTimers();
    const game = new PaintMatchGame(room) as any;
    const round = game.runRound(1);
    return { game, round };
  }

  it("re-sends the TV-only target colour + submit count to a display that rejoins (GX-02)", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    const tv = client(room, "tv");
    game.requestRoundStateSync(tv);
    expect(types(tv)).toEqual(["color_target", "submit_count"]);
    expect(tv.send.mock.calls[0][1].targetRGB).toEqual(game.roundData.targetRGB);
    expect(tv.send.mock.calls[1][1]).toEqual({ submitted: 0, total: 3, submittedIds: [], playerIds: ["p1", "p2", "p3"] });
    game.teardown();
  });

  it("restores a phone's locked-in submission, not just its mix (G40-1)", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    const p1 = client(room, "p1");
    game.handleInput(p1, { action: "mix_submit", mix: MIX });
    p1.send.mockClear();

    game.requestRoundStateSync(p1);
    expect(types(p1)).toEqual(["color_target", "color_mix_sync", "submit_count"]);
    const sync = p1.send.mock.calls[1][1];
    expect(sync.submitted).toBe(true);
    expect(sync.mix).toEqual(MIX);
    expect(sync.mixRGB).toHaveLength(3);
    expect(p1.send.mock.calls[2][1]).toEqual({ submitted: 1, total: 3, submittedIds: ["p1"], playerIds: ["p1", "p2", "p3"] });
    game.teardown();
  });

  it("replays the revealed results to a client that rejoins during the results screen (G40-1)", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    await vi.advanceTimersByTimeAsync(400); // submissions poll

    const tv = client(room, "tv");
    game.requestRoundStateSync(tv);
    expect(types(tv)).toEqual(["color_target", "submit_count", "round_results"]);
    expect(tv.send.mock.calls[2][1].rankings).toHaveLength(2);
    game.teardown();
  });

  it("keeps a gone player's locked-in colour, but the count can't read 4/3 (G40-2 / RES-02)", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    game.handleInput(client(room, "p3"), { action: "mix_submit", mix: MIX });
    room.state.players.delete("p3");
    room.broadcast.mockClear();

    game.onPlayerDropped("p3");
    expect(game.roundData.submissions.has("p3")).toBe(true);
    expect(room.broadcast).toHaveBeenCalledWith("submit_count", { submitted: 0, total: 2, submittedIds: [], playerIds: ["p1", "p2"] });
    game.teardown();
  });

  it("ranks, shows and scores a colour locked in before the drop; an unlocked mix goes (RES-02)", async () => {
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const credited: Record<string, number> = {};
    room.creditPoints = (id: string, points: number) => {
      credited[id] = (credited[id] ?? 0) + points;
      return true;
    };
    const { game, round } = await startRound(room);
    game.handleInput(client(room, "p3"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p4"), { action: "mix_update", mix: MIX });
    // p3 locked in, p4 was still mixing; both phones lock past the grace.
    for (const id of ["p3", "p4"]) {
      game.onPlayerDropped(id);
      room.state.players.delete(id);
    }

    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: { ...MIX, blue: 0.4 } });
    // Everyone still here has locked in: the reveal comes without waiting on p3/p4.
    await vi.advanceTimersByTimeAsync(400);
    const results = room.broadcast.mock.calls.find(([type]: [string]) => type === "round_results")?.[1];
    expect(results.rankings.map((r: any) => r.playerId).sort()).toEqual(["p1", "p2", "p3"]);
    const p3 = results.rankings.find((r: any) => r.playerId === "p3");
    expect(p3.playerName).toBe("p3");
    expect(p3.score).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(10_000);
    await round;
    game.scoreRound(1);
    expect(credited.p3).toBe(p3.score);
    expect(credited).not.toHaveProperty("p4");
  });

  it("moves a returning player's locked-in colour to their new id (RES-02)", async () => {
    const room = createRoom(["p1", "p2", "p3"]);
    const { game } = await startRound(room);
    game.handleInput(client(room, "p3"), { action: "mix_submit", mix: MIX });
    game.onPlayerDropped("p3");
    room.state.players.delete("p3");

    // Back under a new session, sitting out the rest of the round.
    room.state.players.set("p3b", { id: "p3b", name: "p3", score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0, sittingOut: true });
    room.broadcast.mockClear();
    game.onPlayerReturned("p3", "p3b");
    expect(game.roundData.submissions.has("p3")).toBe(false);
    expect(game.roundData.submissions.get("p3b").mix).toEqual(MIX);
    // Sitting out: not on the "still mixing" strip, and not waited for.
    expect(room.broadcast).toHaveBeenCalledWith("submit_count", { submitted: 0, total: 2, submittedIds: [], playerIds: ["p1", "p2"] });
    game.teardown();
  });

  it("a leave or kick (slot still present and connected when notified) updates the total", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    room.broadcast.mockClear();

    // GammaRoom notifies the game before it deletes the slot.
    game.onPlayerDropped("p3");
    expect(room.broadcast).toHaveBeenCalledWith("submit_count", { submitted: 1, total: 2, submittedIds: ["p1"], playerIds: ["p1", "p2"] });
    game.teardown();
  });

  it("stops waiting on a disconnected player after the wait tolerance, not the 30 s grace (G40-2)", async () => {
    const room = createRoom(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 120;
    const { game, round } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = Date.now() - 20_000; // past the 15 s wait tolerance, inside the 30 s grace

    await vi.advanceTimersByTimeAsync(400);
    expect(room.broadcast).toHaveBeenCalledWith("round_results", expect.anything());
    await vi.advanceTimersByTimeAsync(10_000);
    await round;
  });

  it("keeps a refreshed player's points when they reconnect during the results screen (GX-08)", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game, round } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    await vi.advanceTimersByTimeAsync(400);

    const player = room.state.players.get("p1");
    room.state.players.delete("p1");
    player.id = "p1b";
    room.state.players.set("p1b", player);
    game.onPlayerReconnected("p1", "p1b");

    await vi.advanceTimersByTimeAsync(10_000);
    await round;
    game.scoreRound(1);
    expect(player.score).toBeGreaterThan(0);
    expect(game.roundData.resultsPayload.rankings.map((r: any) => r.playerId)).toContain("p1b");
  });

  it("scores a player who never adds paint 0 and ranks them last, even when white is closest", async () => {
    const room = createRoom(["p1", "p2", "p3"]);
    const { game, round } = await startRound(room);
    game.roundData.targetRGB = [235, 235, 235]; // near-white target
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: { red: 0, yellow: 0, blue: 0, white: 1, black: 0.05 } });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: { red: 0, yellow: 0, blue: 0, white: 0, black: 1 } });
    // p3 never touches a slider and is auto-submitted at the deadline.
    await vi.advanceTimersByTimeAsync(31_000);
    const rankings = game.roundData.resultsPayload.rankings;
    const p3 = rankings.find((r: any) => r.playerId === "p3");
    const p2 = rankings.find((r: any) => r.playerId === "p2");
    expect(p3).toMatchObject({ score: 0, noPaint: true, rank: 3 });
    expect(p3.distance).toBeLessThan(p2.distance); // white was closer than black...
    expect(p2.rank).toBe(2); // ...but a real attempt still ranks above no paint
    expect(rankings.find((r: any) => r.playerId === "p1").noPaint).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    await round;
  });

  it("scores Submit on an untouched canvas 0 and tells the phone why", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    const p1 = client(room, "p1");
    game.handleInput(p1, { action: "mix_submit", mix: { red: 0, yellow: 0, blue: 0, white: 0, black: 0 } });
    const confirm = p1.send.mock.calls.find(([type]: [string]) => type === "submit_confirmed")[1];
    expect(confirm).toMatchObject({ score: 0, noPaint: true });
    expect(game.roundData.submissions.get("p1").score).toBe(0);
    game.teardown();
  });

  it("ignores mix input after the reveal and from non-players", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    game.handleInput(client(room, "tv"), { action: "mix_submit", mix: MIX });
    expect(game.roundData.submissions.has("tv")).toBe(false);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    await vi.advanceTimersByTimeAsync(400);
    game.handleInput(client(room, "p1"), { action: "mix_update", mix: { ...MIX, red: 1 } });
    expect(game.roundData.currentMixes.get("p1")).not.toEqual({ ...MIX, red: 1 });
    expect(() => game.handleInput(client(room, "p1"), { action: 7 })).not.toThrow();
    game.teardown();
  });

  it("defaults to a 60 s mixing time (P9) and scales with relaxedTimers", async () => {
    expect(PaintMatchGame.defaultTimeLimitSecs).toBe(60);
    const room = createRoom(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 60;
    room.state.gameConfig.relaxedTimers = true;
    const { game } = await startRound(room);
    const target = room.broadcast.mock.calls.find(([type]: [string]) => type === "color_target")[1];
    expect(target.endsInMs).toBe(90_000);
    game.teardown();
  });

  it("sends the time left with the target so screens count down on their own clock (P12)", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    const target = room.broadcast.mock.calls.find(([type]: [string]) => type === "color_target")[1];
    expect(target.endsInMs).toBe(30_000);
    expect(target).not.toHaveProperty("mix"); // the recipe never leaves the server

    await vi.advanceTimersByTimeAsync(10_000);
    const p1 = client(room, "p1");
    game.requestRoundStateSync(p1);
    const resent = p1.send.mock.calls.find(([type]: [string]) => type === "color_target")[1];
    expect(resent.endsInMs).toBeGreaterThan(19_000);
    expect(resent.endsInMs).toBeLessThanOrEqual(20_000);
    game.teardown();
  });

  it("tells the TV who has locked in, without leaking anyone's colour (P4)", async () => {
    const room = createRoom(["p1", "p2", "p3"]);
    const { game } = await startRound(room);
    room.broadcast.mockClear();
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    const [type, payload] = room.broadcast.mock.calls.at(-1);
    expect(type).toBe("submit_count");
    expect(payload).toEqual({ submitted: 1, total: 3, submittedIds: ["p2"], playerIds: ["p1", "p2", "p3"] });
    expect(JSON.stringify(payload)).not.toMatch(/mix|rgb/i);
    game.teardown();
  });

  it("holds the results for 8 s so the TV reveal can play out (V1)", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game, round } = await startRound(room);
    let done = false;
    void round.then(() => { done = true; });
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    await vi.advanceTimersByTimeAsync(400);
    expect(room.broadcast).toHaveBeenCalledWith("round_results", expect.anything());
    await vi.advanceTimersByTimeAsync(7_000);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(done).toBe(true);
  });

  it("uses a seeded target per room, game and round", async () => {
    const a = await startRound(createRoom(["p1", "p2"]));
    const b = await startRound(createRoom(["p1", "p2"]));
    expect(a.game.roundData.targetRGB).toEqual(b.game.roundData.targetRGB);
    a.game.teardown();
    b.game.teardown();
  });

  it("re-sends the sticker ids when a player reconnects with a new session id", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    const player = room.state.players.get("p1");
    room.state.players.delete("p1");
    player.id = "p1b";
    room.state.players.set("p1b", player);
    room.broadcast.mockClear();

    game.onPlayerReconnected("p1", "p1b");
    expect(room.broadcast).toHaveBeenCalledWith("submit_count", {
      submitted: 1,
      total: 2,
      submittedIds: ["p1b"],
      playerIds: ["p2", "p1b"],
    });
    game.teardown();
  });
});
