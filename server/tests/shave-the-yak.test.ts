import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import ShaveYakGame, { YAK_H, YAK_W } from "../src/games/registry-19-shave-the-yak";
import {
  createYakMask,
  createFullMask,
  applySwipe,
  computeShavedPercent,
  computeShavedPercentFromCounts,
  computeScore,
  comboLevel,
  comboMultiplier,
  streakBonusPoints,
  buildRoundResult,
  rankLeaderboard,
  assignRank,
  RANK_THRESHOLDS,
  COMBO_MAX_LEVEL,
  COMBO_STEP_PERCENT,
  SHAVE_RADIUS,
} from "../src/games/registry-19-shave-the-yak/shavedPercent";
import { getFurWeights } from "../src/games/registry-19-shave-the-yak/furWeights";
import {
  encodeMaskRuns,
  MAX_OFFSET_PX,
  MAX_ROTATION,
  NUDGE_PX,
  NUDGE_ROT,
  POSE_RECOVER_MS,
  REVEAL_HOLD_MS,
  WOBBLE_PER_MISS,
  STEADY_POSE_KEEP,
  STEADY_WOBBLE_STEP,
  STEADY_MIN_INTERVAL_MS,
  STEADY_EPSILON,
  PHOTO_MAX_CHARS,
} from "../src/games/registry-19-shave-the-yak";
import type { YakMask, RoundResult } from "../src/games/registry-19-shave-the-yak/shavedPercent";
import { seededRng } from "../src/utils/rng";
import { createReturningPlayerRoom } from "./helpers/returningPlayerRoom";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    micPermission: "granted",
    motionPermission: "granted",
  };
}

function createRoomStub(playerIds: string[] = ["p1"]) {
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, `Player ${index + 1}`)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-19-shave-the-yak",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 20,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 20,
        practiceRoundEnabled: false,
        matchMode: "ffa",
      },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ── createYakMask ────────────────────────────────────────────────────────────

describe("createYakMask", () => {
  it("creates a mask with the correct dimensions", () => {
    const mask = createYakMask(100, 80);
    expect(mask.width).toBe(100);
    expect(mask.height).toBe(80);
    expect(mask.cells.length).toBe(100 * 80);
  });

  it("default ellipse has some fur cells and some empty cells", () => {
    const mask = createYakMask(100, 100);
    const furCount = mask.cells.reduce((s, v) => s + v, 0);
    const total = mask.cells.length;
    // Ellipse inscribed in 100x100 → ~78.5% area
    expect(furCount).toBeGreaterThan(total * 0.5);
    expect(furCount).toBeLessThan(total);
    expect(mask.totalFurCells).toBe(furCount);
  });

  it("totalFurCells matches actual fur cell count", () => {
    const mask = createYakMask(50, 50);
    const counted = mask.cells.reduce((s, v) => s + v, 0);
    expect(mask.totalFurCells).toBe(counted);
  });

  it("RLE encoding creates correct mask", () => {
    // 3 zeros, 4 ones, 3 zeros = 10 cells
    const mask = createYakMask(10, 1, "3,4,3");
    expect(mask.cells.length).toBe(10);
    expect(mask.totalFurCells).toBe(4);
    // First 3 = 0, next 4 = 1, last 3 = 0
    expect(mask.cells[0]).toBe(0);
    expect(mask.cells[2]).toBe(0);
    expect(mask.cells[3]).toBe(1);
    expect(mask.cells[6]).toBe(1);
    expect(mask.cells[7]).toBe(0);
    expect(mask.cells[9]).toBe(0);
  });

  it("RLE encoding handles all-fur mask", () => {
    // 0 zeros, 5 ones
    const mask = createYakMask(5, 1, "0,5");
    expect(mask.totalFurCells).toBe(5);
    for (let i = 0; i < 5; i++) {
      expect(mask.cells[i]).toBe(1);
    }
  });

  it("handles zero-size mask gracefully", () => {
    const mask = createYakMask(0, 0);
    expect(mask.cells.length).toBe(0);
    expect(mask.totalFurCells).toBe(0);
  });
});

// ── applySwipe ───────────────────────────────────────────────────────────────

describe("applySwipe", () => {
  let mask: YakMask;

  beforeEach(() => {
    // 50×50 all-fur mask (no ellipse — use RLE to fill everything)
    const allOnes = `0,${50 * 50}`;
    mask = createYakMask(50, 50, allOnes);
    expect(mask.totalFurCells).toBe(2500);
  });

  it("shaves cells near the swipe line", () => {
    const shaved = applySwipe(mask, { x: 25, y: 25 }, { x: 25, y: 25 }, 5);
    expect(shaved).toBeGreaterThan(0);
    // After shaving some cells, the remaining count should drop
    const remaining = mask.cells.reduce((s, v) => s + v, 0);
    expect(remaining).toBe(2500 - shaved);
  });

  it("returns 0 when swiping outside the mask", () => {
    const shaved = applySwipe(mask, { x: -100, y: -100 }, { x: -90, y: -90 }, 5);
    expect(shaved).toBe(0);
  });

  it("does not double-shave already shaved cells", () => {
    const first = applySwipe(mask, { x: 25, y: 25 }, { x: 25, y: 25 }, 5);
    const second = applySwipe(mask, { x: 25, y: 25 }, { x: 25, y: 25 }, 5);
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(0);
  });

  it("shaves more cells with a longer swipe", () => {
    const mask1 = createYakMask(50, 50, `0,${2500}`);
    const mask2 = createYakMask(50, 50, `0,${2500}`);

    const shortSwipe = applySwipe(mask1, { x: 25, y: 25 }, { x: 26, y: 25 }, SHAVE_RADIUS);
    const longSwipe = applySwipe(mask2, { x: 5, y: 25 }, { x: 45, y: 25 }, SHAVE_RADIUS);

    expect(longSwipe).toBeGreaterThan(shortSwipe);
  });

  it("shaves more cells with a larger radius", () => {
    const mask1 = createYakMask(50, 50, `0,${2500}`);
    const mask2 = createYakMask(50, 50, `0,${2500}`);

    const smallRadius = applySwipe(mask1, { x: 25, y: 25 }, { x: 30, y: 25 }, 3);
    const largeRadius = applySwipe(mask2, { x: 25, y: 25 }, { x: 30, y: 25 }, 12);

    expect(largeRadius).toBeGreaterThan(smallRadius);
  });

  it("point tap (from === to) shaves a circular area", () => {
    const shaved = applySwipe(mask, { x: 25, y: 25 }, { x: 25, y: 25 }, 5);
    // A circle of radius 5 has area ~78.5 → expect roughly that many cells
    expect(shaved).toBeGreaterThanOrEqual(60);
    expect(shaved).toBeLessThanOrEqual(100);
  });

  it("perf: the per-row scan shaves exactly what the full bounding-box scan did", () => {
    // The pre-optimisation algorithm, verbatim: test every cell in the box.
    function referenceSwipe(m: YakMask, from: { x: number; y: number }, to: { x: number; y: number }, radius: number): number {
      let n = 0;
      const minX = Math.max(0, Math.floor(Math.min(from.x, to.x) - radius));
      const maxX = Math.min(m.width - 1, Math.ceil(Math.max(from.x, to.x) + radius));
      const minY = Math.max(0, Math.floor(Math.min(from.y, to.y) - radius));
      const maxY = Math.min(m.height - 1, Math.ceil(Math.max(from.y, to.y) + radius));
      const r2 = radius * radius;
      const sdx = to.x - from.x;
      const sdy = to.y - from.y;
      const segLen2 = sdx * sdx + sdy * sdy;
      for (let py = minY; py <= maxY; py++) {
        for (let px = minX; px <= maxX; px++) {
          const idx = py * m.width + px;
          if (m.cells[idx] === 0) continue;
          const cx = px + 0.5;
          const cy = py + 0.5;
          let d2: number;
          if (segLen2 === 0) {
            d2 = (cx - from.x) ** 2 + (cy - from.y) ** 2;
          } else {
            const t = Math.max(0, Math.min(1, ((cx - from.x) * sdx + (cy - from.y) * sdy) / segLen2));
            const ex = cx - (from.x + t * sdx);
            const ey = cy - (from.y + t * sdy);
            d2 = ex * ex + ey * ey;
          }
          if (d2 <= r2) {
            m.cells[idx] = 0;
            n++;
          }
        }
      }
      return n;
    }

    const rng = seededRng(19);
    const W = YAK_W;
    const H = YAK_H;
    const fast = createYakMask(W, H, `0,${W * H}`);
    const ref = createYakMask(W, H, `0,${W * H}`);
    const coord = (span: number) => {
      const r = rng();
      // Mostly on the mask, sometimes off it, sometimes on exact half-cells.
      if (r < 0.1) return -20 + rng() * 40;
      if (r < 0.2) return Math.floor(rng() * span) + 0.5;
      return rng() * span;
    };
    for (let i = 0; i < 4000; i++) {
      const from = { x: coord(W), y: coord(H) };
      const kind = rng();
      // Horizontal, vertical, degenerate, short and long strokes.
      const to =
        kind < 0.1 ? { x: coord(W), y: from.y }
        : kind < 0.2 ? { x: from.x, y: coord(H) }
        : kind < 0.3 ? { ...from }
        : kind < 0.7 ? { x: from.x + (rng() - 0.5) * 30, y: from.y + (rng() - 0.5) * 30 }
        : { x: coord(W), y: coord(H) };
      const radius = [SHAVE_RADIUS, SHAVE_RADIUS * 0.5, 1, 12.3][i % 4];
      expect(applySwipe(fast, from, to, radius)).toBe(referenceSwipe(ref, from, to, radius));
      if (i % 500 === 499) {
        // Start over so the comparison keeps testing unshaved cells.
        expect(Buffer.from(fast.cells).equals(Buffer.from(ref.cells))).toBe(true);
        fast.cells.fill(1);
        ref.cells.fill(1);
      }
    }
  });
});

// ── computeShavedPercent ─────────────────────────────────────────────────────

describe("computeShavedPercent", () => {
  it("computes from tracked shaved counts", () => {
    expect(computeShavedPercentFromCounts(100, 0)).toBe(0);
    expect(computeShavedPercentFromCounts(100, 25)).toBe(25);
    expect(computeShavedPercentFromCounts(3, 1)).toBe(33.33);
  });

  it("clamps tracked shaved counts to valid bounds", () => {
    expect(computeShavedPercentFromCounts(10, -5)).toBe(0);
    expect(computeShavedPercentFromCounts(10, 50)).toBe(100);
    expect(computeShavedPercentFromCounts(0, 10)).toBe(0);
  });

  it("returns 0 for untouched mask", () => {
    const mask = createYakMask(50, 50);
    expect(computeShavedPercent(mask)).toBe(0);
  });

  it("returns 100 when all fur is shaved", () => {
    const mask = createYakMask(10, 1, "0,10");
    // Manually shave all cells
    for (let i = 0; i < mask.cells.length; i++) {
      mask.cells[i] = 0;
    }
    expect(computeShavedPercent(mask)).toBe(100);
  });

  it("returns 0 for empty mask (no fur cells)", () => {
    // All zeros = no fur
    const mask = createYakMask(10, 1, "10");
    expect(mask.totalFurCells).toBe(0);
    expect(computeShavedPercent(mask)).toBe(0);
  });

  it("returns correct percentage for partial shave", () => {
    const mask = createYakMask(10, 1, "0,10"); // 10 fur cells
    // Shave exactly 5 cells
    mask.cells[0] = 0;
    mask.cells[1] = 0;
    mask.cells[2] = 0;
    mask.cells[3] = 0;
    mask.cells[4] = 0;
    expect(computeShavedPercent(mask)).toBe(50);
  });

  it("matches pixel-mask simulation within 1% (acceptance criteria)", () => {
    // Create a 300×280 mask (production size) and apply known swipes
    const mask = createYakMask(300, 280);
    const totalFur = mask.totalFurCells;

    // Apply a large horizontal swipe across the center
    applySwipe(mask, { x: 0, y: 140 }, { x: 300, y: 140 });
    const pct = computeShavedPercent(mask);

    // Manually compute expected: count remaining fur
    const remaining = mask.cells.reduce((s, v) => s + v, 0);
    const expectedPct = ((totalFur - remaining) / totalFur) * 100;
    const rounded = Math.round(expectedPct * 100) / 100;

    expect(pct).toBe(rounded);
    expect(Math.abs(pct - expectedPct)).toBeLessThan(1);
  });

  it("percentage is clamped to [0, 100]", () => {
    const mask = createYakMask(10, 1, "0,10");
    // Corrupt: claim more fur was there than exists
    (mask as { totalFurCells: number }).totalFurCells = 5; // only 5, but 10 cells exist
    // 10 fur cells remain with totalFurCells=5 → shaved = 5-10 = negative
    // computeShavedPercent should clamp to 0
    const pct = computeShavedPercent(mask);
    expect(pct).toBeGreaterThanOrEqual(0);
    expect(pct).toBeLessThanOrEqual(100);
  });

  it("is rounded to 2 decimal places", () => {
    const mask = createYakMask(10, 1, "0,3"); // 3 fur cells
    mask.cells[0] = 0; // shave 1 of 3 → 33.333...%
    const pct = computeShavedPercent(mask);
    expect(pct).toBe(33.33);
  });
});

// ── assignRank ───────────────────────────────────────────────────────────────

describe("assignRank", () => {
  it("returns S for >= 90%", () => {
    expect(assignRank(90)).toBe("S");
    expect(assignRank(100)).toBe("S");
    expect(assignRank(95.5)).toBe("S");
  });

  it("returns A for 70-89%", () => {
    expect(assignRank(70)).toBe("A");
    expect(assignRank(89.99)).toBe("A");
  });

  it("returns B for 50-69%", () => {
    expect(assignRank(50)).toBe("B");
    expect(assignRank(69.99)).toBe("B");
  });

  it("returns C for 25-49%", () => {
    expect(assignRank(25)).toBe("C");
    expect(assignRank(49.99)).toBe("C");
  });

  it("returns D for < 25%", () => {
    expect(assignRank(0)).toBe("D");
    expect(assignRank(24.99)).toBe("D");
  });

  it("is driven by the one RANK_THRESHOLDS ladder the clients are sent", () => {
    for (const t of RANK_THRESHOLDS) expect(assignRank(t.min)).toBe(t.rank);
    expect(RANK_THRESHOLDS.map((t) => t.rank)).toEqual(["S", "A", "B", "C", "D"]);
  });
});

// ── computeScore / combo ─────────────────────────────────────────────────────

describe("computeScore", () => {
  it("returns 0 for 0% shaved and no bonus", () => {
    expect(computeScore(0)).toBe(0);
    expect(computeScore(0, 0)).toBe(0);
  });

  it("base score is shavedPercent * 10", () => {
    expect(computeScore(50)).toBe(500);
    expect(computeScore(100)).toBe(1000);
  });

  it("adds the combo bonus points on top", () => {
    expect(computeScore(40, 12.4)).toBe(412);
    expect(computeScore(40, -5)).toBe(400); // a bonus is never negative
  });

  it("score is always non-negative integer", () => {
    const score = computeScore(1.23, 0.77);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(score)).toBe(true);
  });
});

describe("combo streak (P2)", () => {
  it("a level every COMBO_STEP_PERCENT shaved, capped", () => {
    expect(comboLevel(0)).toBe(0);
    expect(comboLevel(COMBO_STEP_PERCENT - 0.01)).toBe(0);
    expect(comboLevel(COMBO_STEP_PERCENT)).toBe(1);
    expect(comboLevel(COMBO_STEP_PERCENT * 3.5)).toBe(3);
    expect(comboLevel(1000)).toBe(COMBO_MAX_LEVEL);
  });

  it("the multiplier runs ×1.00 … ×1.05", () => {
    expect(comboMultiplier(0)).toBe(1);
    expect(comboMultiplier(3)).toBe(1.03);
    expect(comboMultiplier(COMBO_MAX_LEVEL)).toBe(1.05);
    expect(comboMultiplier(99)).toBe(1.05);
  });

  it("the bonus is exact: it doesn't depend on how the streak was split into messages", () => {
    const whole = streakBonusPoints(0, 37);
    let pieces = 0;
    let at = 0;
    for (const step of [0.3, 1.9, 0.05, 4, 7.25, 3, 20.5]) {
      pieces += streakBonusPoints(at, at + step);
      at += step;
    }
    expect(at).toBeCloseTo(37, 9);
    expect(pieces).toBeCloseTo(whole, 9);
    // Level 0 for the first step, so a short streak earns nothing.
    expect(streakBonusPoints(0, COMBO_STEP_PERCENT)).toBe(0);
  });

  it("the bonus never tops 5 % of the score", () => {
    for (const pct of [5, 10, 40, 100]) {
      const bonus = streakBonusPoints(0, pct);
      expect(bonus).toBeLessThanOrEqual(pct * 10 * 0.05);
    }
  });

  it("more fur always wins between clean shavers, however they swiped", () => {
    // Clean (no-miss) players: the bonus is a function of % alone, so it
    // grows with %, and more % always scores more.
    let prev = -1;
    for (let pct = 0; pct <= 100; pct += 0.37) {
      const score = computeScore(pct, streakBonusPoints(0, pct));
      expect(score).toBeGreaterThanOrEqual(prev);
      prev = score;
    }
  });
});

// ── buildRoundResult ─────────────────────────────────────────────────────────

describe("buildRoundResult", () => {
  it("builds a consistent RoundResult", () => {
    const mask = createYakMask(10, 1, "0,10");
    mask.cells[0] = 0; // shave 1 of 10 → 10%
    const result = buildRoundResult("player1", mask, 5, 3, 4, 2);
    expect(result.playerId).toBe("player1");
    expect(result.shavedPercent).toBe(10);
    expect(result.hits).toBe(5);
    expect(result.misses).toBe(3);
    expect(result.comboMax).toBe(4);
    expect(result.score).toBe(computeScore(10, 2));
  });
});

// ── rankLeaderboard ──────────────────────────────────────────────────────────

describe("rankLeaderboard", () => {
  it("sorts players by score descending", () => {
    const results: RoundResult[] = [
      { playerId: "a", shavedPercent: 30, hits: 10, misses: 5, comboMax: 2, score: 300 },
      { playerId: "b", shavedPercent: 80, hits: 20, misses: 1, comboMax: 7, score: 900 },
      { playerId: "c", shavedPercent: 50, hits: 15, misses: 3, comboMax: 4, score: 600 },
    ];
    const ranked = rankLeaderboard(results);
    expect(ranked[0].playerId).toBe("b");
    expect(ranked[1].playerId).toBe("c");
    expect(ranked[2].playerId).toBe("a");
  });

  it("breaks ties by shavedPercent descending", () => {
    const results: RoundResult[] = [
      { playerId: "x", shavedPercent: 40, hits: 10, misses: 5, comboMax: 2, score: 500 },
      { playerId: "y", shavedPercent: 60, hits: 12, misses: 3, comboMax: 3, score: 500 },
    ];
    const ranked = rankLeaderboard(results);
    expect(ranked[0].playerId).toBe("y");
    expect(ranked[1].playerId).toBe("x");
  });

  it("handles empty array", () => {
    expect(rankLeaderboard([])).toEqual([]);
  });

  it("single player returns unchanged", () => {
    const results: RoundResult[] = [
      { playerId: "solo", shavedPercent: 75, hits: 30, misses: 2, comboMax: 8, score: 900 },
    ];
    const ranked = rankLeaderboard(results);
    expect(ranked.length).toBe(1);
    expect(ranked[0].playerId).toBe("solo");
  });
});

// ── Integration: full shave flow ─────────────────────────────────────────────

describe("integration: full shave flow", () => {
  it("multiple swipes progressively increase shaved percent", () => {
    const mask = createYakMask(100, 100);
    const pct0 = computeShavedPercent(mask);
    expect(pct0).toBe(0);

    applySwipe(mask, { x: 10, y: 50 }, { x: 90, y: 50 });
    const pct1 = computeShavedPercent(mask);
    expect(pct1).toBeGreaterThan(0);

    applySwipe(mask, { x: 10, y: 30 }, { x: 90, y: 30 });
    const pct2 = computeShavedPercent(mask);
    expect(pct2).toBeGreaterThan(pct1);

    applySwipe(mask, { x: 10, y: 70 }, { x: 90, y: 70 });
    const pct3 = computeShavedPercent(mask);
    expect(pct3).toBeGreaterThan(pct2);
  });

  it("shaved percent never exceeds 100", () => {
    const mask = createYakMask(20, 20);
    // Blanket the entire mask with overlapping swipes
    for (let y = 0; y < 20; y += 2) {
      applySwipe(mask, { x: 0, y }, { x: 20, y }, 10);
    }
    const pct = computeShavedPercent(mask);
    expect(pct).toBeLessThanOrEqual(100);
    expect(pct).toBeGreaterThanOrEqual(90); // should be nearly 100
  });

  it("production-size mask (300x280) works correctly", () => {
    const mask = createYakMask(300, 280);
    expect(mask.totalFurCells).toBeGreaterThan(0);
    expect(mask.cells.length).toBe(300 * 280);

    // A few strategic swipes
    applySwipe(mask, { x: 50, y: 140 }, { x: 250, y: 140 });
    applySwipe(mask, { x: 150, y: 50 }, { x: 150, y: 230 });
    const pct = computeShavedPercent(mask);
    expect(pct).toBeGreaterThan(0);
    expect(pct).toBeLessThan(100);
  });
});

// ── Fur weights (P3) ─────────────────────────────────────────────────────────

describe("fur weights (P3: visible, area-weighted fur)", () => {
  const W = getFurWeights(YAK_W, YAK_H, YAK_W / 2, YAK_H / 2);

  it("buries the fur hidden inside other parts (~6 % of the body, ~45 % of the head)", () => {
    expect(W.body.buriedCells / (YAK_W * YAK_H)).toBeGreaterThan(0.04);
    expect(W.body.buriedCells / (YAK_W * YAK_H)).toBeLessThan(0.08);
    expect(W.head.buriedCells / ((YAK_W / 2) * (YAK_H / 2))).toBeGreaterThan(0.4);
    expect(W.head.buriedCells / ((YAK_W / 2) * (YAK_H / 2))).toBeLessThan(0.5);
    // Head fur right in front of the snout is buried; the top of the head isn't.
    const headW = YAK_W / 2;
    const headH = YAK_H / 2;
    // u = 0.25 faces +z (the front), the middle row is the equator.
    expect(W.head.weights[Math.round(headH * 0.6) * headW + Math.round(headW * 0.25)]).toBe(0);
    expect(W.head.weights[3 * headW + 10]).toBeGreaterThan(0);
  });

  it("weighs cells by the skin they cover: pole rows count far less than the equator", () => {
    const row = (y: number) => W.body.weights[y * YAK_W + 5];
    expect(row(0)).toBeGreaterThan(0);
    expect(row(0)).toBeLessThan(row(YAK_H / 2) * 0.05);
    // Total visible fur ≈ the shells' surface area minus the buried parts.
    expect(W.body.total).toBeGreaterThan(14.5);
    expect(W.body.total).toBeLessThan(16.6);
    expect(W.head.total).toBeGreaterThan(1.6);
    expect(W.head.total).toBeLessThan(2.4);
  });

  it("a fully shaved yak reads 100 % (the S rank is reachable)", () => {
    const room = createRoomStub(["p1"]);
    const game = new ShaveYakGame(room) as any;
    game.roundLive = true;
    const pr = game._newPlayerRound(0);
    game.playerRounds.set("p1", pr);
    // A bot raster over both shells (16 px rows → full coverage).
    for (const part of ["body", "head"]) {
      for (let y = 0; y <= YAK_H; y += 12) {
        game.handleInput(room.clients[0], { action: "swipe", strokeId: y, part, points: [0, y, 150, y, 300, y], onTarget: true });
      }
    }
    expect(game._computeLiveShavedPercent(pr)).toBe(100);
    expect(assignRank(game._computeLiveShavedPercent(pr))).toBe("S");
  });

  it("shaving only buried fur earns nothing", () => {
    const mask = createFullMask(YAK_W / 2, YAK_H / 2);
    // Centre of a buried patch of head fur (in front, by the snout).
    const x = Math.round((YAK_W / 2) * 0.25);
    const y = Math.round((YAK_H / 2) * 0.6);
    const gained = applySwipe(mask, { x, y }, { x, y }, 1.5, W.head.weights);
    expect(mask.cells[y * (YAK_W / 2) + x]).toBe(0);
    expect(gained).toBe(0);
  });
});

describe("ShaveYakGame live update behavior", () => {
  function liveGame(room: any) {
    const game = new ShaveYakGame(room) as any;
    game.roundLive = true;
    return game;
  }

  it("tracks shaved fur incrementally for player updates", () => {
    const room = createRoomStub(["p1"]);
    const client = room.clients[0];
    const game = liveGame(room);
    game.playerRounds.set("p1", game._newPlayerRound(0));

    game.handleInput(client, {
      action: "swipe",
      x1: 20,
      y1: 120,
      x2: 80,
      y2: 120,
      onTarget: true,
    });

    const playerRound = game.playerRounds.get("p1");
    expect(playerRound.shavedWeight).toBeGreaterThan(0);
    // The shaved weight is exactly the weights of the cleared cells.
    const { body } = getFurWeights(YAK_W, YAK_H, YAK_W / 2, YAK_H / 2);
    let cleared = 0;
    playerRound.mask.cells.forEach((v: number, i: number) => {
      if (v === 0) cleared += body.weights[i];
    });
    expect(playerRound.shavedWeight).toBeCloseTo(cleared, 9);
    expect(client.send).toHaveBeenCalledWith(
      "shave_update",
      expect.objectContaining({
        shavedPercent: game._computeLiveShavedPercent(playerRound),
        rank: "D",
        multiplier: 1,
      }),
    );
  });

  it("P1/P5: a miss resets the combo, shoves the yak and tells only that phone", () => {
    const room = createRoomStub(["p1"]);
    const client = room.clients[0];
    const otherClient = { sessionId: "other", send: vi.fn() };
    room.clients.push(otherClient);
    const game = liveGame(room);
    game.playerRounds.set("p1", { ...game._newPlayerRound(0), combo: 3, comboMax: 3, streakPercent: 7 });

    game.handleInput(client, {
      action: "swipe",
      x1: 250,
      y1: 140,
      x2: 290,
      y2: 140,
      onTarget: false,
    });

    expect(client.send).toHaveBeenCalledWith(
      "yak_nudge",
      expect.objectContaining({
        yakOffsetX: NUDGE_PX,
        yakOffsetY: 0,
        yakRotation: expect.any(Number),
        combo: 0,
        comboMax: 3,
        multiplier: 1,
        misses: 1,
      }),
    );
    const pr = game.playerRounds.get("p1");
    expect(pr.combo).toBe(0);
    expect(pr.streakPercent).toBe(0);
    expect(otherClient.send).not.toHaveBeenCalled();
  });

  it("P9: the progress board goes to displays only, and skips when nothing changed", () => {
    const room = createRoomStub(["p1"]);
    const tv = { sessionId: "tv", send: vi.fn() };
    room.clients.push(tv);
    room.getViewScreenSessionIds = () => new Set(["tv"]);
    const game = liveGame(room);
    game.playerRounds.set("p1", game._newPlayerRound(0));

    game.progressDirty = false;
    game._broadcastProgress();
    expect(tv.send).not.toHaveBeenCalled();

    game.progressDirty = true;
    game._broadcastProgress();
    expect(tv.send).toHaveBeenCalledWith(
      "shave_progress_all",
      expect.objectContaining({
        players: [expect.objectContaining({ playerId: "p1", shavedPercent: 0, slot: 0, rank: "D", multiplier: 1 })],
      }),
    );
    expect(room.clients[0].send).not.toHaveBeenCalled();
    expect(room.broadcast).not.toHaveBeenCalledWith("shave_progress_all", expect.anything());
  });
});

describe("ShaveYakGame miss physics (P1)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const room = createRoomStub(["p1"]);
    const game = new ShaveYakGame(room) as any;
    game.roundLive = true;
    game.playerRounds.set("p1", game._newPlayerRound(0));
    const miss = (x1: number, y1: number, x2: number, y2: number) =>
      game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [x1, y1, x2, y2], onTarget: false });
    return { game, room, pr: game.playerRounds.get("p1"), miss };
  }

  it("turns by the push's torque: clockwise pushes turn one way, counter-clockwise the other", () => {
    const { pr, miss } = setup();
    // Bottom of the yak pushed right → counter-clockwise on screen → +yaw.
    miss(150, 220, 200, 220);
    expect(pr.yakRotation).toBeCloseTo(NUDGE_ROT, 9);
    // Top pushed right → clockwise → −yaw (back to 0).
    miss(150, 60, 200, 60);
    expect(pr.yakRotation).toBeCloseTo(0, 9);
    // Right flank pushed down → clockwise → −yaw.
    miss(260, 140, 260, 200);
    expect(pr.yakRotation).toBeCloseTo(-NUDGE_ROT, 9);
  });

  it("slides along the swipe and clamps both offset and turn", () => {
    const { pr, miss } = setup();
    miss(150, 220, 150, 260); // straight down from below the centre: radial
    expect(pr.yakOffsetX).toBeCloseTo(0, 9);
    expect(pr.yakOffsetY).toBeCloseTo(NUDGE_PX, 9);
    expect(pr.yakRotation).toBe(0); // no torque, no sideways push
    for (let i = 0; i < 20; i++) miss(150, 220, 200, 220);
    expect(pr.yakOffsetX).toBe(MAX_OFFSET_PX);
    expect(pr.yakRotation).toBe(MAX_ROTATION);
  });

  it("drifts back toward the centre over time (a setback, not a new normal)", () => {
    const { game, pr, miss, room } = setup();
    miss(150, 220, 200, 220);
    vi.advanceTimersByTime(POSE_RECOVER_MS);
    room.clients[0].send.mockClear();
    game.sendRoundStateSync(room.clients[0]); // not in a started round → nothing
    const payload = game._shaveUpdatePayload(pr);
    expect(payload.yakOffsetX).toBeCloseTo(NUDGE_PX / Math.E, 6);
    expect(payload.yakRotation).toBeCloseTo(NUDGE_ROT / Math.E, 6);
    // The next shove adds to what's left, not to the old peak.
    miss(150, 220, 200, 220);
    expect(pr.yakOffsetX).toBeCloseTo(NUDGE_PX / Math.E + NUDGE_PX, 6);
  });
});

describe("ShaveYakGame shake to steady", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const room = createRoomStub(["p1"]);
    const tv = { sessionId: "tv", send: vi.fn() };
    room.clients.push(tv);
    room.getViewScreenSessionIds = () => new Set(["tv"]);
    const game = new ShaveYakGame(room) as any;
    game.roundLive = true;
    game.playerRounds.set("p1", game._newPlayerRound(0));
    const phone = room.clients[0];
    const miss = () =>
      game.handleInput(phone, { action: "swipe", strokeId: 1, points: [150, 220, 200, 220], onTarget: false });
    const jolt = () => {
      game.handleInput(phone, { action: "steady" });
      vi.advanceTimersByTime(STEADY_MIN_INTERVAL_MS);
    };
    const lastSteady = () => {
      const calls = phone.send.mock.calls.filter((c: unknown[]) => c[0] === "yak_steady");
      return calls[calls.length - 1]?.[1];
    };
    return { game, room, tv, phone, pr: game.playerRounds.get("p1"), miss, jolt, lastSteady };
  }

  it("a slip rattles the yak: wobble rides along with the shove, capped at 1", () => {
    const { pr, phone, miss } = setup();
    miss();
    expect(pr.wobble).toBeCloseTo(WOBBLE_PER_MISS, 9);
    expect(phone.send).toHaveBeenCalledWith(
      "yak_nudge",
      expect.objectContaining({ wobble: WOBBLE_PER_MISS, unsteady: WOBBLE_PER_MISS }),
    );
    for (let i = 0; i < 5; i++) miss();
    expect(pr.wobble).toBe(1);
  });

  it("each jolt halves the shove and turn and takes a step off the wobble", () => {
    const { pr, miss, lastSteady, game, phone } = setup();
    for (let i = 0; i < 3; i++) miss(); // offset 90, turn 0.6, wobble 1
    const before = { x: pr.yakOffsetX, rot: pr.yakRotation, wobble: pr.wobble };
    game.handleInput(phone, { action: "steady" });
    expect(pr.yakOffsetX).toBeCloseTo(before.x * STEADY_POSE_KEEP, 6);
    expect(pr.yakRotation).toBeCloseTo(before.rot * STEADY_POSE_KEEP, 6);
    expect(pr.wobble).toBeCloseTo(before.wobble - STEADY_WOBBLE_STEP, 6);
    expect(lastSteady()).toEqual(
      expect.objectContaining({ steadied: false, steadies: 0, yakOffsetX: pr.yakOffsetX, wobble: pr.wobble }),
    );
  });

  it("a few jolts snap the yak back to the centre and count as steadied", () => {
    const { pr, miss, jolt, lastSteady } = setup();
    miss();
    let jolts = 0;
    while (lastSteady()?.steadied !== true && jolts < 10) {
      jolt();
      jolts++;
    }
    expect(jolts).toBeLessThanOrEqual(3); // one slip ≈ half a second of shaking
    expect(lastSteady()).toEqual(
      expect.objectContaining({ steadied: true, steadies: 1, yakOffsetX: 0, yakOffsetY: 0, yakRotation: 0, wobble: 0, unsteady: 0 }),
    );
    expect(pr.steadies).toBe(1);
    // A fully rattled yak takes a few more.
    for (let i = 0; i < 6; i++) miss();
    jolts = 0;
    while (lastSteady()?.steadies !== 2 && jolts < 10) {
      jolt();
      jolts++;
    }
    expect(jolts).toBeGreaterThan(3);
    expect(jolts).toBeLessThanOrEqual(5);
  });

  it("ignores jolts that come too fast, when the yak is calm, and after the timer", () => {
    const { game, pr, phone, miss, jolt } = setup();
    // Calm yak: nothing to steady, nothing sent.
    jolt();
    expect(phone.send).not.toHaveBeenCalled();

    miss();
    game.handleInput(phone, { action: "steady" });
    const after = pr.wobble;
    const sent = phone.send.mock.calls.length;
    vi.advanceTimersByTime(STEADY_MIN_INTERVAL_MS - 10);
    game.handleInput(phone, { action: "steady" }); // same jolt: changes nothing
    expect(pr.wobble).toBe(after);
    expect(phone.send.mock.calls.length).toBe(sent);

    // Left alone long enough, it settles by itself (slowly) and a jolt does nothing.
    vi.advanceTimersByTime(POSE_RECOVER_MS * 4);
    phone.send.mockClear();
    jolt();
    expect(phone.send).not.toHaveBeenCalled();
    expect(pr.steadies).toBe(0);

    miss();
    game.roundLive = false;
    phone.send.mockClear();
    jolt();
    expect(phone.send).not.toHaveBeenCalled();
  });

  it("the wobble settles on its own, but slowly: shaking is the quick way", () => {
    const { game, pr, miss } = setup();
    miss();
    vi.advanceTimersByTime(POSE_RECOVER_MS);
    const payload = game._shaveUpdatePayload(pr);
    expect(payload.wobble).toBeCloseTo(WOBBLE_PER_MISS / Math.E, 6);
    expect(payload.unsteady).toBeCloseTo(WOBBLE_PER_MISS / Math.E, 6);
    // Still unsteady well after a few seconds.
    expect(payload.unsteady).toBeGreaterThan(STEADY_EPSILON);
  });

  it("the TV board carries how rattled each yak is and how often it was steadied", () => {
    const { game, tv, miss, jolt } = setup();
    miss();
    game._broadcastProgress();
    let row = tv.send.mock.calls[tv.send.mock.calls.length - 1][1].players[0];
    expect(row).toEqual(expect.objectContaining({ unsteady: WOBBLE_PER_MISS, steadies: 0 }));
    for (let i = 0; i < 4; i++) jolt();
    game._broadcastProgress();
    row = tv.send.mock.calls[tv.send.mock.calls.length - 1][1].players[0];
    expect(row).toEqual(expect.objectContaining({ unsteady: 0, steadies: 1 }));
  });

  it("a phone that refreshes gets its yak's wobble back", () => {
    const { game, phone, miss } = setup();
    game.roundStart = { round: 1, participantIds: ["p1"], bracket: null, rules: {} };
    miss();
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    const update = phone.send.mock.calls.find((c: unknown[]) => c[0] === "shave_update")?.[1];
    expect(update).toEqual(expect.objectContaining({ wobble: WOBBLE_PER_MISS, unsteady: WOBBLE_PER_MISS }));
  });
});

describe("ShaveYakGame photo finish", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const PHOTO = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8U";

  function setup() {
    const room = createRoomStub(["p1", "p2"]);
    const tv = { sessionId: "tv", send: vi.fn() };
    room.clients.push(tv);
    room.getViewScreenSessionIds = () => new Set(["tv"]);
    room.state.gameConfig.timeLimitSecs = 1;
    const game = new ShaveYakGame(room) as any;
    const round = game.runRound(1);
    return { room, tv, game, round, p1: room.clients[0], p2: room.clients[1] };
  }

  it("during the reveal each player's first photo goes to the displays only", async () => {
    const { tv, game, round, p1, p2 } = setup();
    // Not while shaving.
    game.handleInput(p1, { action: "yak_photo", image: PHOTO });
    expect(tv.send).not.toHaveBeenCalledWith("yak_photo", expect.anything());

    await vi.advanceTimersByTimeAsync(1_000);
    game.handleInput(p1, { action: "yak_photo", image: PHOTO });
    expect(tv.send).toHaveBeenCalledWith("yak_photo", { playerId: "p1", image: PHOTO });
    expect(p2.send).not.toHaveBeenCalledWith("yak_photo", expect.anything());

    // One per player per round.
    tv.send.mockClear();
    game.handleInput(p1, { action: "yak_photo", image: PHOTO + "AAAA" });
    expect(tv.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REVEAL_HOLD_MS);
    await round;
  });

  it("drops anything that isn't a small base64 image data URL", async () => {
    const { tv, game, round, p1 } = setup();
    await vi.advanceTimersByTimeAsync(1_000);
    const bad: unknown[] = [
      undefined,
      42,
      "https://example.com/yak.jpg",
      "data:text/html;base64,PHNjcmlwdD4=",
      "data:image/svg+xml;base64,PHN2Zz4=",
      'data:image/jpeg;base64,abc"onerror="x',
      "data:image/jpeg;base64," + "A".repeat(PHOTO_MAX_CHARS),
    ];
    for (const image of bad) game.handleInput(p1, { action: "yak_photo", image });
    expect(tv.send).not.toHaveBeenCalledWith("yak_photo", expect.anything());
    // A player who had no yak this round can't post one.
    game.handleInput({ sessionId: "stranger", send: vi.fn() }, { action: "yak_photo", image: PHOTO });
    expect(tv.send).not.toHaveBeenCalledWith("yak_photo", expect.anything());
    await vi.advanceTimersByTimeAsync(REVEAL_HOLD_MS);
    await round;
  });

  it("a TV that refreshes during the reveal gets the board, the result and the photos", async () => {
    const { tv, game, round, p1 } = setup();
    await vi.advanceTimersByTimeAsync(1_000);
    game.handleInput(p1, { action: "yak_photo", image: PHOTO });
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(tv.send.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      "yak_round_start",
      "shave_progress_all",
      "yak_round_over",
      "yak_photo",
    ]);
    // A reconnect keeps the photo under the new id.
    game.onPlayerReconnected("p1", "p1b");
    expect(game.photos.get("p1b")).toBe(PHOTO);
    await vi.advanceTimersByTimeAsync(REVEAL_HOLD_MS);
    await round;
    // The next round starts without old photos.
    const next = game.runRound(2);
    expect(game.photos.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000 + REVEAL_HOLD_MS);
    await next;
  });

  it("perf: the progress board goes to displays only, and only when it changed", () => {
    const room = createRoomStub(["p1"]);
    const phone = room.clients[0];
    const tv = { sessionId: "tv", send: vi.fn() };
    room.clients.push(tv);
    room.getViewScreenSessionIds = () => new Set(["tv"]);
    const game = new ShaveYakGame(room) as any;
    game.roundLive = true;
    game.playerRounds.set("p1", game._newPlayerRound(0));
    const swipe = (strokeId: number, onTarget = true) =>
      game.handleInput(phone, { action: "swipe", strokeId, part: "body", points: [40, 40, 90, 40], onTarget });

    swipe(1);
    game._broadcastProgress();
    expect(tv.send).toHaveBeenCalledTimes(1);
    expect(room.broadcast).not.toHaveBeenCalled();
    expect(phone.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["shave_update"]);

    // Same stroke over the same (now bald) strip: nothing on the board
    // changes, so it is not rebuilt (the phone still gets its pose update).
    swipe(1);
    game._broadcastProgress();
    expect(tv.send).toHaveBeenCalledTimes(1);

    // A miss shoves the yak, and the board shows how rattled it is.
    swipe(1, false);
    game._broadcastProgress();
    expect(tv.send).toHaveBeenCalledTimes(2);

    // No display connected: the snapshot isn't built or sent at all.
    room.getViewScreenSessionIds = () => new Set();
    swipe(2);
    game._broadcastProgress();
    expect(tv.send).toHaveBeenCalledTimes(2);
    expect(game.progressDirty).toBe(false);
  });

});

describe("ShaveYakGame audit fixes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-27T00:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function liveGame(room: any) {
    const game = new ShaveYakGame(room) as any;
    for (const [i, id] of [...room.state.players.keys()].entries()) {
      game.playerRounds.set(id, game._newPlayerRound(i));
    }
    game.roundLive = true;
    return game;
  }

  /** A horizontal polyline across the body as flattened points. */
  function polyline(y: number, fromX: number, toX: number, step = 10): number[] {
    const pts: number[] = [];
    for (let x = fromX; x <= toX; x += step) pts.push(x, y);
    return pts;
  }

  it("G19-1: a batched polyline shaves every segment it carries", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    game.handleInput(room.clients[0], {
      action: "swipe",
      strokeId: 1,
      part: "body",
      points: polyline(100, 20, 280),
      onTarget: true,
    });
    const { body } = getFurWeights(YAK_W, YAK_H, YAK_W / 2, YAK_H / 2);
    const reference = createYakMask(YAK_W, YAK_H, `0,${YAK_W * YAK_H}`);
    const expected = applySwipe(reference, { x: 20, y: 100 }, { x: 280, y: 100 }, SHAVE_RADIUS, body.weights);
    // Collinear points → same capsule as one long segment.
    expect(game.playerRounds.get("p1").shavedWeight).toBeCloseTo(expected, 9);
  });

  it("G19-1: hits count once per stroke, not once per message/frame", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const client = room.clients[0];
    // One stroke split over 12 messages (what a 120 Hz phone used to send).
    for (let i = 0; i < 12; i++) {
      game.handleInput(client, {
        action: "swipe",
        strokeId: 7,
        part: "body",
        points: [20 + i * 10, 100, 30 + i * 10, 100],
        onTarget: true,
      });
    }
    const pr = game.playerRounds.get("p1");
    expect(pr.hits).toBe(1);
    game.handleInput(client, { action: "swipe", strokeId: 8, part: "body", points: [20, 150, 60, 150], onTarget: true });
    expect(pr.hits).toBe(2);
  });

  it("P2: the combo grows with fur shaved, not strokes — a long scrub never loses to fewer % in flicks", () => {
    const room = createRoomStub(["scrub", "flick"]);
    const game = liveGame(room);
    const [scrub, flick] = room.clients;
    // Scrubber: one stroke, many messages, rows 20..240.
    for (let y = 20; y <= 240; y += 16) {
      game.handleInput(scrub, { action: "swipe", strokeId: 1, part: "body", points: polyline(y, 0, 300, 15), onTarget: true });
    }
    // Flicker: 60 tiny separate strokes.
    for (let i = 0; i < 60; i++) {
      const y = 20 + (i % 14) * 16;
      game.handleInput(flick, { action: "swipe", strokeId: i, part: "body", points: [10 + (i % 5) * 50, y, 50 + (i % 5) * 50, y], onTarget: true });
    }
    const s = game.playerRounds.get("scrub");
    const f = game.playerRounds.get("flick");
    expect(s.hits).toBe(1);
    expect(f.hits).toBeGreaterThan(30);
    expect(game._computeLiveShavedPercent(s)).toBeGreaterThan(game._computeLiveShavedPercent(f));
    expect(s.comboMax).toBe(COMBO_MAX_LEVEL);
    expect(s.comboMax).toBeGreaterThanOrEqual(f.comboMax);
    expect(game._roundScore(s)).toBeGreaterThan(game._roundScore(f));
    // Strokes alone don't build a combo.
    const room2 = createRoomStub(["p1"]);
    const g2 = liveGame(room2);
    for (let i = 0; i < 20; i++) {
      g2.handleInput(room2.clients[0], { action: "swipe", strokeId: 100 + i, points: [20, 100, 30, 100], onTarget: true });
    }
    expect(g2.playerRounds.get("p1").combo).toBe(0);
  });

  it("P2: the combo bonus is small and a miss restarts the streak", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const client = room.clients[0];
    const pr = game.playerRounds.get("p1");
    for (let y = 20; y <= 120; y += 16) {
      game.handleInput(client, { action: "swipe", strokeId: 1, part: "body", points: polyline(y, 0, 300, 15), onTarget: true });
    }
    const pct = game._computeLiveShavedPercent(pr);
    expect(pr.combo).toBe(comboLevel(pct));
    expect(pr.bonusPoints).toBeGreaterThan(0);
    expect(pr.bonusPoints).toBeLessThanOrEqual(pct * 10 * 0.05);
    game.handleInput(client, { action: "swipe", strokeId: 2, points: [150, 140, 150, 300], onTarget: false });
    expect(pr.combo).toBe(0);
    expect(pr.comboMax).toBeGreaterThan(0);
  });

  it("GX-01: malformed swipe payloads are ignored", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const client = room.clients[0];
    const bad: unknown[] = [
      null,
      "swipe",
      { action: "swipe", points: [1, 2, 3] },
      { action: "swipe", points: [1, 2, "3", 4], onTarget: true },
      { action: "swipe", points: new Array(66).fill(10), onTarget: true },
      { action: "swipe", points: "1,2,3,4", onTarget: true },
      { action: "swipe", x1: 1, y1: 2, x2: Number.NaN, y2: 4, onTarget: true },
    ];
    for (const payload of bad) expect(() => game.handleInput(client, payload)).not.toThrow();
    const pr = game.playerRounds.get("p1");
    expect(pr.shavedWeight).toBe(0);
    expect(pr.hits + pr.misses).toBe(0);
    expect(client.send).not.toHaveBeenCalled();
    // A truthy-but-not-true onTarget is a miss, not a shave.
    game.handleInput(client, { action: "swipe", points: [20, 100, 80, 100], onTarget: "yes" });
    expect(pr.shavedWeight).toBe(0);
    expect(pr.misses).toBe(1);
  });

  it("G19-3: head strokes shave the head shell (half-res), not the body", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const pr = game.playerRounds.get("p1");
    expect(pr.headMask.width).toBe(YAK_W / 2);
    // The head is ~12 % of the visible fur (its real share of the surface).
    const W = getFurWeights(YAK_W, YAK_H, YAK_W / 2, YAK_H / 2);
    const headShare = W.head.total / (W.head.total + W.body.total);
    expect(headShare).toBeGreaterThan(0.08);
    expect(headShare).toBeLessThan(0.16);

    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, part: "head", points: [20, 40, 100, 40, 180, 40, 280, 40], onTarget: true });
    expect(pr.shavedWeight).toBe(0);
    expect(pr.headShavedWeight).toBeGreaterThan(0);

    // The same stroke on the body is still fully available (separate shells).
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 2, part: "body", points: [20, 40, 100, 40, 180, 40, 280, 40], onTarget: true });
    expect(pr.shavedWeight).toBeGreaterThan(pr.headShavedWeight);
  });

  it("G19-3: the whole UV texture can be shaved (corners count), and seam-wrap segments don't shave", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const pr = game.playerRounds.get("p1");
    expect(pr.mask.totalFurCells).toBe(YAK_W * YAK_H);

    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [2, 120, 8, 120], onTarget: true });
    const edgeWeight = pr.shavedWeight;
    expect(edgeWeight).toBeGreaterThan(0);

    // u 0.99 → 0.01 (x 297 → 3): a seam wrap, not a 294 px stroke.
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [297, 200, 3, 200], onTarget: true });
    expect(pr.shavedWeight).toBe(edgeWeight);
  });

  it("G19-2: bracket waves give a yak only to the wave's heat players; others can't bank points", async () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.gameConfig.matchMode = "1v1_bracket";
    room.state.gameConfig.timeLimitSecs = 1;
    room.state.bracket = { totalWaves: 1, rounds: [{ heats: [] }], championId: "" };
    const game = new ShaveYakGame(room) as any;
    const heat = { id: "h1", playerIds: ["p1", "p2"], advancingIds: [] };
    let finishers: Map<string, { playerId: string }[]> | null = null;
    game.runBracketWaves = vi.fn(async (opts: any) => {
      const pending = opts.runWave(0, [heat]);
      // Mid-wave: p3 (bye) sits out.
      expect([...game.playerRounds.keys()].sort()).toEqual(["p1", "p2"]);
      game.handleInput(room.clients[2], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
      game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
      finishers = await pending;
    });
    const run = game.runRounds();
    await vi.advanceTimersByTimeAsync(8_000 + REVEAL_HOLD_MS);
    await run;

    const start = room.broadcast.mock.calls.find((c: unknown[]) => c[0] === "yak_round_start")[1];
    expect(start).toEqual(
      expect.objectContaining({ round: 1, participantIds: ["p1", "p2"], bracket: { wave: 1, totalWaves: 1 } }),
    );
    expect(room.state.players.get("p3").score).toBe(0);
    expect(room.state.players.get("p1").score).toBeGreaterThan(0);
    expect(finishers!.get("h1")!.map((f) => f.playerId)).toEqual(["p1", "p2"]);
    expect(game.waveParticipants).toBeNull();
  });

  it("G19-2: outside bracket mode every active player gets a yak, with the shared rules", async () => {
    const room = createRoomStub(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 1;
    const game = new ShaveYakGame(room) as any;
    const round = game.runRound(1);
    const start = room.broadcast.mock.calls.find((c: unknown[]) => c[0] === "yak_round_start")[1];
    expect(start).toEqual(
      expect.objectContaining({
        round: 1,
        participantIds: ["p1", "p2"],
        bracket: null,
        rules: expect.objectContaining({
          ranks: RANK_THRESHOLDS,
          comboCap: COMBO_MAX_LEVEL,
          poseRecoverMs: POSE_RECOVER_MS,
          steadyEpsilon: STEADY_EPSILON,
          steadyMinIntervalMs: STEADY_MIN_INTERVAL_MS,
        }),
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000 + REVEAL_HOLD_MS);
    await round;
  });

  it("swipes after the round timer are ignored", async () => {
    const room = createRoomStub(["p1"]);
    room.state.gameConfig.timeLimitSecs = 1;
    const game = new ShaveYakGame(room) as any;
    const round = game.runRound(1);
    await vi.advanceTimersByTimeAsync(1_000);
    // During the reveal hold…
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    await vi.advanceTimersByTimeAsync(REVEAL_HOLD_MS);
    await round;
    // …and after it.
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 2, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    expect(game.playerRounds.get("p1").shavedWeight).toBe(0);
  });

  it("P4: time's up broadcasts the result by place and holds in_round before resolving", async () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.gameConfig.timeLimitSecs = 1;
    const game = new ShaveYakGame(room) as any;
    let done = false;
    const round = game.runRound(1).then(() => {
      done = true;
    });
    // p2 shaves most, p1 some, p3 nothing.
    for (let y = 20; y <= 200; y += 16) {
      game.handleInput(room.clients[1], { action: "swipe", strokeId: 1, points: polyline(y, 0, 300, 15), onTarget: true });
    }
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: polyline(100, 0, 300, 15), onTarget: true });

    await vi.advanceTimersByTimeAsync(1_000);
    const over = room.broadcast.mock.calls.find((c: unknown[]) => c[0] === "yak_round_over")?.[1];
    expect(over).toBeTruthy();
    expect(over.round).toBe(1);
    expect(over.players.map((p: { playerId: string }) => p.playerId)).toEqual(["p2", "p1", "p3"]);
    expect(over.players.map((p: { place: number }) => p.place)).toEqual([1, 2, 3]);
    expect(over.players[0]).toEqual(
      expect.objectContaining({ rank: assignRank(over.players[0].shavedPercent), hits: 1, misses: 0 }),
    );
    expect(over.players[2]).toEqual(expect.objectContaining({ shavedPercent: 0, score: 0, rank: "D" }));
    expect(done).toBe(false); // still holding for the reveal

    // A phone that refreshes during the hold gets the result, not a live yak.
    const phone = room.clients[0];
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(phone.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["yak_round_start", "yak_mask_sync", "yak_round_over"]);
    const p3 = room.clients[2];
    p3.send.mockClear();
    game.sendRoundStateSync(p3); // shaved nothing → no mask
    expect(p3.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["yak_round_start", "yak_round_over"]);

    await vi.advanceTimersByTimeAsync(REVEAL_HOLD_MS);
    await round;
    expect(done).toBe(true);

    // scoreRound banks exactly the revealed scores.
    game.scoreRound(1);
    for (const r of over.players) expect(room.state.players.get(r.playerId).score).toBe(r.score);
  });

  it("P4: equal results share a place", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = liveGame(room);
    game.handleInput(room.clients[2], { action: "swipe", strokeId: 1, points: polyline(100, 0, 300, 15), onTarget: true });
    const over = game._roundOverPayload(1);
    expect(over.players.map((p: { place: number }) => p.place)).toEqual([1, 2, 2]);
  });

  it("GX-11: scoring no longer broadcasts the unused round_result", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBeGreaterThan(0);
    expect(room.broadcast).not.toHaveBeenCalledWith("round_result", expect.anything());
  });

  it("GX-02/P8: a TV resync gets the line-up and board; a phone gets its HUD, pose and shaved masks", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const tv = { sessionId: "tv", send: vi.fn() };
    room.clients.push(tv);
    room.getViewScreenSessionIds = () => new Set(["tv"]);
    room.state.gameConfig.timeLimitSecs = 5;
    const game = new ShaveYakGame(room) as any;
    const round = game.runRound(1);
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 2, part: "head", points: [20, 60, 120, 60], onTarget: true });
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 3, points: [-20, 10, -40, 10], onTarget: false });

    game.sendRoundStateSync(tv);
    expect(tv.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["yak_round_start", "shave_progress_all"]);
    const board = tv.send.mock.calls[1][1];
    expect(board.players.map((p: { playerId: string }) => p.playerId)).toEqual(["p1", "p2"]);
    expect(board.players[0].shavedPercent).toBeGreaterThan(0);

    const phone = room.clients[0];
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(phone.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["yak_round_start", "shave_update", "yak_mask_sync"]);
    expect(phone.send.mock.calls[1][1]).toEqual(
      expect.objectContaining({ yakRotation: game.playerRounds.get("p1").yakRotation, combo: 0 }),
    );
    // The run lengths rebuild both masks exactly.
    const sync = phone.send.mock.calls[2][1];
    const pr = game.playerRounds.get("p1");
    for (const [runs, mask] of [[sync.body, pr.mask], [sync.head, pr.headMask]] as const) {
      const rebuilt: number[] = [];
      let bit = 1;
      for (const n of runs as number[]) {
        for (let k = 0; k < n; k++) rebuilt.push(bit);
        bit ^= 1;
      }
      expect(rebuilt.length).toBe(mask.cells.length);
      expect(rebuilt).toEqual([...mask.cells]);
    }
    expect(sync.bodyWidth).toBe(YAK_W);
    expect(sync.headWidth).toBe(YAK_W / 2);

    // A phone with nothing shaved gets no mask message.
    const other = room.clients[1];
    other.send.mockClear();
    game.sendRoundStateSync(other);
    expect(other.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["yak_round_start", "shave_update"]);

    await vi.advanceTimersByTimeAsync(5_000 + REVEAL_HOLD_MS);
    await round;
    tv.send.mockClear();
    room.state.phase = "round_end";
    game.sendRoundStateSync(tv); // round over → no stale replay
    expect(tv.send).not.toHaveBeenCalled();
  });

  it("P8: run-length encoding starts with fur and handles a shaved first cell", () => {
    const mask = createFullMask(4, 2);
    expect(encodeMaskRuns(mask)).toEqual([8]);
    mask.cells[0] = 0;
    mask.cells[5] = 0;
    mask.cells[6] = 0;
    expect(encodeMaskRuns(mask)).toEqual([0, 1, 4, 2, 1]);
  });

  it("GX-08: a reconnect keeps progress, colour slot and the round line-up", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = liveGame(room);
    game.roundStart = { round: 1, participantIds: ["p1", "p2"], bracket: { wave: 1, totalWaves: 2 } };
    game.waveParticipants = new Set(["p1", "p2"]);
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    const shaved = game.playerRounds.get("p1").shavedWeight;

    game.onPlayerReconnected("p1", "p1b");
    expect(game.playerRounds.get("p1b").shavedWeight).toBe(shaved);
    expect(game.roundStart.participantIds).toEqual(["p1b", "p2"]);
    expect(game.waveParticipants.has("p1b")).toBe(true);
    expect(game.waveParticipants.has("p1")).toBe(false);
    const board = game._progressSnapshot().players;
    expect(board.find((p: { playerId: string }) => p.playerId === "p1b").slot).toBe(0);
  });
});

describe("ShaveYakGame: a player back after a drop (RES-02)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("everyone keeps their colour when a player drops out, and the returner gets theirs back", () => {
    const env = createReturningPlayerRoom("YAKC");
    ["Alex", "Blair", "Casey"].forEach((name, i) => env.join(`p${i + 1}`, name));
    const game = env.startGame(new ShaveYakGame(env.room) as any);
    env.state.phase = "in_round";
    const colours = () =>
      Object.fromEntries([...env.state.players.values()].map((p) => [p.name, game._colourSlot(p.id)]));
    expect(colours()).toEqual({ Alex: 0, Blair: 1, Casey: 2 });

    env.dropPastGrace("p1");
    expect(colours()).toEqual({ Blair: 1, Casey: 2 }); // not shifted up to 0 and 1
    env.join("p1b", "Alex");
    expect(colours()).toEqual({ Alex: 0, Blair: 1, Casey: 2 });
  });

  it("bracket: plays the heat not yet played that is theirs again, and their shave counts", async () => {
    vi.useFakeTimers();
    const env = createReturningPlayerRoom("YAKS");
    ["Alex", "Blair", "Casey", "Drew"].forEach((name, i) => env.join(`p${i + 1}`, name));
    env.state.gameConfig.matchMode = "1v1_bracket";
    env.state.gameConfig.timeLimitSecs = 2;
    env.state.gameConfig.practiceRoundEnabled = false;
    const game = env.startGame(new ShaveYakGame(env.room) as any);
    await game.onLoad();
    const bracket = env.state.bracket;
    void game.runRounds();

    // Wave 1 plays out; then a player in a later heat drops out and comes back.
    for (let i = 0; i < 200 && !bracket.rounds[0]!.heats.every((h) => h.status === "complete"); i++) {
      await vi.advanceTimersByTimeAsync(250);
    }
    const next = bracket.rounds[1]!.heats.find((h) => h.playerIds.some(Boolean))!;
    expect(next.status).toBe("pending");
    const leaver = next.playerIds.find(Boolean)!;
    const name = env.state.players.get(leaver)!.name;
    env.dropPastGrace(leaver);
    env.join("back", name);
    const back = env.state.players.get("back")!;
    expect([...next.playerIds]).toContain("back");
    expect(back.sittingOut).toBe(true);
    const handleInput = vi.spyOn(game, "handleInput");
    const swipe = { action: "swipe", strokeId: 1, part: "body", points: [20, 100, 150, 100, 280, 100], onTarget: true };
    env.input("back", swipe);
    expect(handleInput).not.toHaveBeenCalled();

    // Their wave: they get a yak, and their swipe shaves it.
    for (let i = 0; i < 200 && !(game.roundLive && game.waveParticipants?.has("back")); i++) {
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(back.sittingOut).toBe(false);
    expect(game.roundStart.participantIds).toContain("back");
    env.input("back", swipe);
    expect(game.playerRounds.get("back").shavedWeight).toBeGreaterThan(0);
    expect(env.client("back").sent.some((m) => m.type === "shave_update")).toBe(true);

    // The heat is settled on their shave: they go through.
    for (let i = 0; i < 200 && next.status !== "complete"; i++) {
      await vi.advanceTimersByTimeAsync(250);
    }
    expect([...next.advancingIds]).toContain("back");
    game.teardown();
  });
});
