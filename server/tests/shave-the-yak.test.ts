import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import ShaveYakGame, { YAK_H, YAK_W } from "../src/games/registry-19-shave-the-yak";
import {
  createYakMask,
  applySwipe,
  computeShavedPercent,
  computeShavedPercentFromCounts,
  computeScore,
  buildRoundResult,
  rankLeaderboard,
  assignRank,
  SHAVE_RADIUS,
} from "../src/games/registry-19-shave-the-yak/shavedPercent";
import type { YakMask, RoundResult } from "../src/games/registry-19-shave-the-yak/shavedPercent";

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
});

// ── computeScore ─────────────────────────────────────────────────────────────

describe("computeScore", () => {
  it("returns 0 for 0% shaved", () => {
    expect(computeScore(0, 0)).toBe(0);
    expect(computeScore(0, 10)).toBe(0);
  });

  it("base score is shavedPercent * 10", () => {
    // combo = 0 → no bonus
    expect(computeScore(50, 0)).toBe(500);
    expect(computeScore(100, 0)).toBe(1000);
  });

  it("combo adds percentage bonus to base", () => {
    // combo=5 → bonus = base * (5 * 0.05) = base * 0.25
    // base = 100 * 10 = 1000, bonus = 250, total = 1250
    expect(computeScore(100, 5)).toBe(1250);
  });

  it("score is always non-negative integer", () => {
    const score = computeScore(1.23, 3);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(score)).toBe(true);
  });

  it("higher combo always yields higher score for same shaved%", () => {
    const low = computeScore(50, 2);
    const high = computeScore(50, 8);
    expect(high).toBeGreaterThan(low);
  });
});

// ── buildRoundResult ─────────────────────────────────────────────────────────

describe("buildRoundResult", () => {
  it("builds a consistent RoundResult", () => {
    const mask = createYakMask(10, 1, "0,10");
    mask.cells[0] = 0; // shave 1 of 10 → 10%
    const result = buildRoundResult("player1", mask, 5, 3, 4);
    expect(result.playerId).toBe("player1");
    expect(result.shavedPercent).toBe(10);
    expect(result.hits).toBe(5);
    expect(result.misses).toBe(3);
    expect(result.comboMax).toBe(4);
    expect(result.score).toBe(computeScore(10, 4));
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

describe("ShaveYakGame live update behavior", () => {
  function liveGame(room: any) {
    const game = new ShaveYakGame(room) as any;
    game.roundLive = true;
    return game;
  }

  it("tracks shaved cells incrementally for player updates", () => {
    const room = createRoomStub(["p1"]);
    const client = room.clients[0];
    const game = liveGame(room);
    game.playerRounds.set("p1", game._newPlayerRound(0));

    game.handleInput(client, {
      action: "swipe",
      x1: 20,
      y1: 20,
      x2: 80,
      y2: 20,
      onTarget: true,
    });

    const playerRound = game.playerRounds.get("p1");
    expect(playerRound.shavedCells).toBeGreaterThan(0);
    const remaining = [...playerRound.mask.cells].reduce((a: number, b: number) => a + b, 0);
    expect(playerRound.shavedCells).toBe(playerRound.mask.totalFurCells - remaining);
    expect(client.send).toHaveBeenCalledWith(
      "shave_update",
      expect.objectContaining({
        shavedPercent: computeShavedPercentFromCounts(
          playerRound.mask.totalFurCells + playerRound.headMask.totalFurCells,
          playerRound.shavedCells,
        ),
        combo: 1,
        comboMax: 1,
      }),
    );
  });

  it("sends nudge updates directly to the active client", () => {
    const room = createRoomStub(["p1"]);
    const client = room.clients[0];
    const otherClient = { sessionId: "other", send: vi.fn() };
    room.clients.push(otherClient);
    const game = liveGame(room);
    game.playerRounds.set("p1", { ...game._newPlayerRound(0), combo: 3, comboMax: 3 });

    game.handleInput(client, {
      action: "swipe",
      x1: -10,
      y1: 10,
      x2: -40,
      y2: 15,
      onTarget: false,
    });

    expect(client.send).toHaveBeenCalledWith(
      "yak_nudge",
      expect.objectContaining({
        yakOffsetX: expect.any(Number),
        yakOffsetY: expect.any(Number),
        yakRotation: expect.any(Number),
      }),
    );
    expect(game.playerRounds.get("p1").combo).toBe(0);
    expect(otherClient.send).not.toHaveBeenCalled();
  });

  it("skips progress broadcasts when nothing changed", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    game.playerRounds.set("p1", game._newPlayerRound(0));

    game.progressDirty = false;
    game._broadcastProgress();
    expect(room.broadcast).not.toHaveBeenCalled();

    game.progressDirty = true;
    game._broadcastProgress();
    expect(room.broadcast).toHaveBeenCalledWith(
      "shave_progress_all",
      expect.objectContaining({
        players: [expect.objectContaining({ playerId: "p1", shavedPercent: 0, slot: 0 })],
      }),
    );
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
    const reference = createYakMask(YAK_W, YAK_H, `0,${YAK_W * YAK_H}`);
    const expected = applySwipe(reference, { x: 20, y: 100 }, { x: 280, y: 100 });
    // Collinear points → same capsule as one long segment.
    expect(game.playerRounds.get("p1").shavedCells).toBe(expected);
  });

  it("G19-1: combo and hits count once per stroke, not once per message/frame", () => {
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
    expect(pr.combo).toBe(1);
    expect(pr.hits).toBe(1);

    vi.advanceTimersByTime(300);
    game.handleInput(client, { action: "swipe", strokeId: 8, part: "body", points: [20, 150, 60, 150], onTarget: true });
    expect(pr.combo).toBe(2);
    expect(pr.comboMax).toBe(2);
  });

  it("G19-1: fabricated strokeIds can't farm the combo faster than real gestures", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const client = room.clients[0];
    for (let i = 0; i < 20; i++) {
      game.handleInput(client, { action: "swipe", strokeId: 100 + i, points: [20, 100, 30, 100], onTarget: true });
    }
    expect(game.playerRounds.get("p1").combo).toBe(1);
    // Legacy messages (no strokeId) are rate-limited the same way.
    for (let i = 0; i < 20; i++) {
      game.handleInput(client, { action: "swipe", x1: 20, y1: 120, x2: 40, y2: 120, onTarget: true });
    }
    expect(game.playerRounds.get("p1").comboMax).toBe(1);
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
    expect(pr.shavedCells).toBe(0);
    expect(pr.hits + pr.misses).toBe(0);
    expect(client.send).not.toHaveBeenCalled();
    // A truthy-but-not-true onTarget is a miss, not a shave.
    game.handleInput(client, { action: "swipe", points: [20, 100, 80, 100], onTarget: "yes" });
    expect(pr.shavedCells).toBe(0);
    expect(pr.misses).toBe(1);
  });

  it("G19-3: head strokes shave the head shell (half-res, ~20% weight), not the body", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const pr = game.playerRounds.get("p1");
    expect(pr.headMask.width).toBe(YAK_W / 2);
    const headShare = pr.headMask.totalFurCells / (pr.headMask.totalFurCells + pr.mask.totalFurCells);
    expect(headShare).toBeCloseTo(0.2, 2);

    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, part: "head", points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    expect(pr.shavedCells).toBe(0);
    expect(pr.headShavedCells).toBeGreaterThan(0);

    // The same stroke on the body is still fully available (separate shells).
    vi.advanceTimersByTime(200);
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 2, part: "body", points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    expect(pr.shavedCells).toBeGreaterThan(pr.headShavedCells);
  });

  it("G19-3: the whole UV texture counts (corners are fur), and seam-wrap segments don't shave", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    const pr = game.playerRounds.get("p1");
    expect(pr.mask.totalFurCells).toBe(YAK_W * YAK_H);

    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [2, 2, 8, 2], onTarget: true });
    const cornerCells = pr.shavedCells;
    expect(cornerCells).toBeGreaterThan(0);

    // u 0.99 → 0.01 (x 297 → 3): a seam wrap, not a 294 px stroke.
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [297, 200, 3, 200], onTarget: true });
    expect(pr.shavedCells).toBe(cornerCells);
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
    await vi.advanceTimersByTimeAsync(8_000);
    await run;

    const start = room.broadcast.mock.calls.find((c: unknown[]) => c[0] === "yak_round_start")[1];
    expect(start).toEqual({ round: 1, participantIds: ["p1", "p2"], bracket: { wave: 1, totalWaves: 1 } });
    expect(room.state.players.get("p3").score).toBe(0);
    expect(room.state.players.get("p1").score).toBeGreaterThan(0);
    expect(finishers!.get("h1")!.map((f) => f.playerId)).toEqual(["p1", "p2"]);
    expect(game.waveParticipants).toBeNull();
  });

  it("G19-2: outside bracket mode every active player gets a yak", async () => {
    const room = createRoomStub(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 1;
    const game = new ShaveYakGame(room) as any;
    const round = game.runRound(1);
    const start = room.broadcast.mock.calls.find((c: unknown[]) => c[0] === "yak_round_start")[1];
    expect(start).toEqual({ round: 1, participantIds: ["p1", "p2"], bracket: null });
    await vi.advanceTimersByTimeAsync(1_000);
    await round;
  });

  it("swipes after the round timer are ignored", async () => {
    const room = createRoomStub(["p1"]);
    room.state.gameConfig.timeLimitSecs = 1;
    const game = new ShaveYakGame(room) as any;
    const round = game.runRound(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await round;
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    expect(game.playerRounds.get("p1").shavedCells).toBe(0);
  });

  it("GX-11: scoring no longer broadcasts the unused round_result", () => {
    const room = createRoomStub(["p1"]);
    const game = liveGame(room);
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBeGreaterThan(0);
    expect(room.broadcast).not.toHaveBeenCalledWith("round_result", expect.anything());
  });

  it("GX-02: a TV resync gets the line-up and the progress board; a phone gets its HUD + pose", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const tv = { sessionId: "tv", send: vi.fn() };
    room.clients.push(tv);
    room.getViewScreenSessionIds = () => new Set(["tv"]);
    room.state.gameConfig.timeLimitSecs = 5;
    const game = new ShaveYakGame(room) as any;
    const round = game.runRound(1);
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [-20, 10, -40, 10], onTarget: false });

    game.sendRoundStateSync(tv);
    expect(tv.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["yak_round_start", "shave_progress_all"]);
    const board = tv.send.mock.calls[1][1];
    expect(board.players.map((p: { playerId: string }) => p.playerId)).toEqual(["p1", "p2"]);
    expect(board.players[0].shavedPercent).toBeGreaterThan(0);

    const phone = room.clients[0];
    phone.send.mockClear();
    game.sendRoundStateSync(phone);
    expect(phone.send.mock.calls.map((c: unknown[]) => c[0])).toEqual(["yak_round_start", "shave_update"]);
    expect(phone.send.mock.calls[1][1]).toEqual(
      expect.objectContaining({ yakRotation: game.playerRounds.get("p1").yakRotation, combo: 0 }),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    await round;
    tv.send.mockClear();
    game.sendRoundStateSync(tv); // round over → no stale replay
    expect(tv.send).not.toHaveBeenCalled();
  });

  it("GX-08: a reconnect keeps progress, colour slot and the round line-up", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = liveGame(room);
    game.roundStart = { round: 1, participantIds: ["p1", "p2"], bracket: { wave: 1, totalWaves: 2 } };
    game.waveParticipants = new Set(["p1", "p2"]);
    game.handleInput(room.clients[0], { action: "swipe", strokeId: 1, points: [20, 100, 100, 100, 180, 100, 280, 100], onTarget: true });
    const cells = game.playerRounds.get("p1").shavedCells;

    game.onPlayerReconnected("p1", "p1b");
    expect(game.playerRounds.get("p1b").shavedCells).toBe(cells);
    expect(game.roundStart.participantIds).toEqual(["p1b", "p2"]);
    expect(game.waveParticipants.has("p1b")).toBe(true);
    expect(game.waveParticipants.has("p1")).toBe(false);
    const board = game._progressSnapshot().players;
    expect(board.find((p: { playerId: string }) => p.playerId === "p1b").slot).toBe(0);
  });
});
