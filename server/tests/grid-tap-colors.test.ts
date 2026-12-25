import { describe, it, expect, vi, afterEach } from "vitest";
import {
  getConcurrentPlayerCount,
  assignPhones,
  getPhonesForGroup,
  getSpeedTapMetrics,
  scoreSpeedTapRound,
  scoreSpeedTapRoundDetailed,
  rankPointsFor,
  buildPlayerGroups,
  getGridLayout,
  laneGridLayout,
  laneSizes,
  pickNextTarget,
  planLaneGrid,
  CATEGORY_BONUS,
  GRID_COLORS,
  LANE_COLORS,
  RANK_POINTS,
  type SpeedTapPlayerResult,
} from "../src/games/registry-10-grid-tap-colors/gridTapLogic";
import GridTapColorsGame from "../src/games/registry-10-grid-tap-colors";
import { createReturningPlayerRoom } from "./helpers/returningPlayerRoom";
import { PlayerState } from "../src/schema/PlayerState";

afterEach(() => {
  vi.useRealTimers();
});

// ── getConcurrentPlayerCount ─────────────────────────────────────────────────

describe("getConcurrentPlayerCount", () => {
  it("returns 1 for fewer than 8 players", () => {
    expect(getConcurrentPlayerCount(1)).toBe(1);
    expect(getConcurrentPlayerCount(4)).toBe(1);
    expect(getConcurrentPlayerCount(7)).toBe(1);
  });

  it("returns 2 for 8–15 players", () => {
    expect(getConcurrentPlayerCount(8)).toBe(2);
    expect(getConcurrentPlayerCount(12)).toBe(2);
    expect(getConcurrentPlayerCount(15)).toBe(2);
  });

  it("returns 4 for 16+ players", () => {
    expect(getConcurrentPlayerCount(16)).toBe(4);
    expect(getConcurrentPlayerCount(20)).toBe(4);
    expect(getConcurrentPlayerCount(32)).toBe(4);
  });
});

// ── assignPhones ────────────────────────────────────────────────────────────

describe("assignPhones", () => {
  it("assigns display numbers starting from 1", () => {
    const result = assignPhones(["a", "b", "c"], 1);
    expect(result[0].displayNumber).toBe(1);
    expect(result[1].displayNumber).toBe(2);
    expect(result[2].displayNumber).toBe(3);
  });

  it("assigns colors cyclically from GRID_COLORS", () => {
    const result = assignPhones(["a", "b", "c", "d", "e", "f", "g", "h", "i"], 1);
    expect(result[0].color).toBe(GRID_COLORS[0]);
    expect(result[7].color).toBe(GRID_COLORS[7]);
    expect(result[8].color).toBe(GRID_COLORS[0]); // wraps around
  });

  it("splits phones into groups when groupCount > 1", () => {
    const result = assignPhones(["a", "b", "c", "d"], 2);
    // 4 phones / 2 groups = 2 phones per group
    const group0 = result.filter((r) => r.groupIndex === 0);
    const group1 = result.filter((r) => r.groupIndex === 1);
    expect(group0.length).toBe(2);
    expect(group1.length).toBe(2);
  });

  it("handles uneven group splits", () => {
    const result = assignPhones(["a", "b", "c", "d", "e"], 2);
    // ceil(5/2) = 3 phones per group → group0=3, group1=2
    const group0 = result.filter((r) => r.groupIndex === 0);
    const group1 = result.filter((r) => r.groupIndex === 1);
    expect(group0.length).toBe(3);
    expect(group1.length).toBe(2);
  });

  it("assigns all phones to group 0 when groupCount is 1", () => {
    const result = assignPhones(["a", "b", "c"], 1);
    expect(result.every((r) => r.groupIndex === 0)).toBe(true);
  });

  it("returns empty array for empty input", () => {
    expect(assignPhones([], 1)).toEqual([]);
  });
});

// ── getPhonesForGroup ───────────────────────────────────────────────────────

describe("getPhonesForGroup", () => {
  it("filters phones by group index", () => {
    const assignments = assignPhones(["a", "b", "c", "d"], 2);
    const group0 = getPhonesForGroup(assignments, 0);
    const group1 = getPhonesForGroup(assignments, 1);
    expect(group0.every((a) => a.groupIndex === 0)).toBe(true);
    expect(group1.every((a) => a.groupIndex === 1)).toBe(true);
  });

  it("returns empty array for non-existent group", () => {
    const assignments = assignPhones(["a", "b"], 1);
    expect(getPhonesForGroup(assignments, 5)).toEqual([]);
  });
});

// ── buildPlayerGroups ───────────────────────────────────────────────────────

describe("buildPlayerGroups", () => {
  it("groups players by concurrent count", () => {
    const groups = buildPlayerGroups(["a", "b", "c", "d"], 2);
    expect(groups).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("handles uneven groups", () => {
    const groups = buildPlayerGroups(["a", "b", "c"], 2);
    expect(groups).toEqual([["a", "b"], ["c"]]);
  });

  it("puts all players in one group when concurrentCount >= playerCount", () => {
    const groups = buildPlayerGroups(["a", "b"], 4);
    expect(groups).toEqual([["a", "b"]]);
  });

  it("creates individual groups when concurrentCount is 1", () => {
    const groups = buildPlayerGroups(["a", "b", "c"], 1);
    expect(groups).toEqual([["a"], ["b"], ["c"]]);
  });

  it("handles empty player list", () => {
    expect(buildPlayerGroups([], 2)).toEqual([]);
  });
});

// ── scoreSpeedTapRound ──────────────────────────────────────────────────────

describe("getSpeedTapMetrics", () => {
  it("derives completion, average, and fastest tap metrics", () => {
    const metrics = getSpeedTapMetrics({
      playerId: "a",
      completionTimeMs: 3000,
      tapTimesMs: [200, 300, 500],
      completed: true,
    });

    expect(metrics.tapCount).toBe(3);
    expect(metrics.completionTimeMs).toBe(3000);
    expect(metrics.averageTapTimeMs).toBe(333);
    expect(metrics.fastestTapTimeMs).toBe(200);
  });

  it("omits completion time when the player did not finish", () => {
    const metrics = getSpeedTapMetrics({
      playerId: "a",
      completionTimeMs: 9000,
      tapTimesMs: [400, 450],
      completed: false,
    });

    expect(metrics.completionTimeMs).toBeNull();
    expect(metrics.averageTapTimeMs).toBe(425);
    expect(metrics.fastestTapTimeMs).toBe(400);
  });
});

describe("scoreSpeedTapRound (P8: place points + three +50 prizes)", () => {
  it("pays place points on completion time and +50 per category prize", () => {
    const results: SpeedTapPlayerResult[] = [
      { playerId: "a", completionTimeMs: 4800, tapTimesMs: [100, 700], completed: true },
      { playerId: "b", completionTimeMs: 3000, tapTimesMs: [300, 300], completed: true },
      { playerId: "c", completionTimeMs: 5600, tapTimesMs: [160, 160], completed: true },
    ];
    const scores = scoreSpeedTapRound(results);

    expect(scores.get("b")).toBe(100 + CATEGORY_BONUS); // 1st + fastest run
    expect(scores.get("a")).toBe(80 + CATEGORY_BONUS); // 2nd + quickest press
    expect(scores.get("c")).toBe(65 + CATEGORY_BONUS); // 3rd + best average
  });

  it("names each category's winner with the winning value", () => {
    const outcome = scoreSpeedTapRoundDetailed([
      { playerId: "a", completionTimeMs: 4800, tapTimesMs: [100, 700], completed: true },
      { playerId: "b", completionTimeMs: 3000, tapTimesMs: [300, 300], completed: true },
      { playerId: "c", completionTimeMs: 5600, tapTimesMs: [160, 160], completed: true },
    ]);
    expect(outcome.categoryWinners).toEqual([
      { category: "fastest_run", playerId: "b", valueMs: 3000 },
      { category: "best_average", playerId: "c", valueMs: 160 },
      { category: "fastest_press", playerId: "a", valueMs: 100 },
    ]);
    expect(outcome.placements.map((p) => [p.playerId, p.place, p.rankPoints, p.bonusPoints])).toEqual([
      ["b", 1, 100, 50],
      ["a", 2, 80, 50],
      ["c", 3, 65, 50],
    ]);
  });

  it("ties share the place and each tied player gets the full prize", () => {
    const outcome = scoreSpeedTapRoundDetailed([
      { playerId: "a", completionTimeMs: 4000, tapTimesMs: [200, 200], completed: true },
      { playerId: "b", completionTimeMs: 4000, tapTimesMs: [200, 200], completed: true },
      { playerId: "c", completionTimeMs: 5000, tapTimesMs: [300, 300], completed: true },
    ]);
    expect(outcome.scores.get("a")).toBe(100 + 3 * CATEGORY_BONUS);
    expect(outcome.scores.get("b")).toBe(100 + 3 * CATEGORY_BONUS);
    expect(outcome.placements.find((p) => p.playerId === "c")?.place).toBe(3);
    expect(outcome.scores.get("c")).toBe(65);
    expect(outcome.categoryWinners.filter((w) => w.category === "fastest_run").map((w) => w.playerId)).toEqual(["a", "b"]);
  });

  it("ranks capped runs after every finisher, by taps landed; no taps scores 0", () => {
    const outcome = scoreSpeedTapRoundDetailed([
      { playerId: "slow", completionTimeMs: 19000, tapTimesMs: [1900, 1900], completed: true },
      { playerId: "capped7", completionTimeMs: 20000, tapTimesMs: [120, 130, 900, 900, 900, 900, 900], completed: false },
      { playerId: "capped3", completionTimeMs: 20000, tapTimesMs: [500, 500, 500], completed: false },
      { playerId: "idle", completionTimeMs: 20000, tapTimesMs: [], completed: false },
    ]);
    const place = (id: string) => outcome.placements.find((p) => p.playerId === id)?.place;
    expect(place("slow")).toBe(1);
    expect(place("capped7")).toBe(2);
    expect(place("capped3")).toBe(3);
    expect(place("idle")).toBeNull();
    // The quickest single press still pays even without finishing.
    expect(outcome.scores.get("capped7")).toBe(80 + CATEGORY_BONUS);
    expect(outcome.scores.get("idle")).toBe(0);
    expect(outcome.placements[outcome.placements.length - 1].playerId).toBe("idle");
  });

  it("awards no run or average prize when nobody finishes", () => {
    const outcome = scoreSpeedTapRoundDetailed([
      { playerId: "a", completionTimeMs: 20000, tapTimesMs: [120, 130], completed: false },
      { playerId: "b", completionTimeMs: 20000, tapTimesMs: [300], completed: false },
    ]);
    expect(outcome.categoryWinners).toEqual([{ category: "fastest_press", playerId: "a", valueMs: 120 }]);
    expect(outcome.scores.get("a")).toBe(100 + CATEGORY_BONUS);
    expect(outcome.scores.get("b")).toBe(80);
  });

  it("keeps paying the last table entry past the table", () => {
    expect(rankPointsFor(1)).toBe(100);
    expect(rankPointsFor(RANK_POINTS.length)).toBe(RANK_POINTS[RANK_POINTS.length - 1]);
    expect(rankPointsFor(16)).toBe(RANK_POINTS[RANK_POINTS.length - 1]);
    const many = Array.from({ length: 16 }, (_, i) => ({
      playerId: `p${i}`, completionTimeMs: 5000 + i * 100, tapTimesMs: [400 + i], completed: true,
    }));
    const scores = scoreSpeedTapRound(many);
    expect([...scores.values()].every((v) => v > 0)).toBe(true);
  });

  it("handles empty results", () => {
    const scores = scoreSpeedTapRound([]);
    expect(scores.size).toBe(0);
  });
});

// ── getGridLayout ────────────────────────────────────────────────────────────

describe("getGridLayout", () => {
  it("returns 2×1 for 2 players", () => {
    const layout = getGridLayout(2);
    expect(layout).toEqual({ cols: 2, rows: 1 });
  });

  it("returns 3×1 for 3 players", () => {
    const layout = getGridLayout(3);
    expect(layout).toEqual({ cols: 3, rows: 1 });
  });

  it("returns 2×2 for 4 players", () => {
    const layout = getGridLayout(4);
    expect(layout).toEqual({ cols: 2, rows: 2 });
  });

  it("returns 3×2 for 5–6 players", () => {
    expect(getGridLayout(5)).toEqual({ cols: 3, rows: 2 });
    expect(getGridLayout(6)).toEqual({ cols: 3, rows: 2 });
  });

  it("returns 4×2 for 7–8 players", () => {
    expect(getGridLayout(7)).toEqual({ cols: 4, rows: 2 });
    expect(getGridLayout(8)).toEqual({ cols: 4, rows: 2 });
  });

  it("returns 3×3 for 9 players", () => {
    expect(getGridLayout(9)).toEqual({ cols: 3, rows: 3 });
  });

  it("returns 4×3 for 10–12 players", () => {
    expect(getGridLayout(10)).toEqual({ cols: 4, rows: 3 });
    expect(getGridLayout(11)).toEqual({ cols: 4, rows: 3 });
    expect(getGridLayout(12)).toEqual({ cols: 4, rows: 3 });
  });

  it("returns 4×4 for 13–16 players", () => {
    expect(getGridLayout(13)).toEqual({ cols: 4, rows: 4 });
    expect(getGridLayout(14)).toEqual({ cols: 4, rows: 4 });
    expect(getGridLayout(15)).toEqual({ cols: 4, rows: 4 });
    expect(getGridLayout(16)).toEqual({ cols: 4, rows: 4 });
  });

  it("returns 5×4 for 17–20 players", () => {
    expect(getGridLayout(17)).toEqual({ cols: 5, rows: 4 });
    expect(getGridLayout(20)).toEqual({ cols: 5, rows: 4 });
  });

  it("returns 5×5 for 21–25 players", () => {
    expect(getGridLayout(21)).toEqual({ cols: 5, rows: 5 });
    expect(getGridLayout(25)).toEqual({ cols: 5, rows: 5 });
  });

  it("returns 6×5 for 26–30 players", () => {
    expect(getGridLayout(26)).toEqual({ cols: 6, rows: 5 });
    expect(getGridLayout(30)).toEqual({ cols: 6, rows: 5 });
  });

  it("returns 8×4 for 31–32 players", () => {
    expect(getGridLayout(31)).toEqual({ cols: 8, rows: 4 });
    expect(getGridLayout(32)).toEqual({ cols: 8, rows: 4 });
  });

  it("grid always has enough cells for all phones", () => {
    for (let n = 2; n <= 32; n++) {
      const layout = getGridLayout(n);
      expect(layout.cols * layout.rows).toBeGreaterThanOrEqual(n);
    }
  });
});

// ── planLaneGrid (lane-aware layouts) ───────────────────────────────────────

describe("planLaneGrid: every lane is a clean band of rows", () => {
  const shape = (n: number) => {
    const p = planLaneGrid(n, getConcurrentPlayerCount(n));
    return `${p.cols}x${p.rows}`;
  };

  it("keeps the classic solo grids under 8 players", () => {
    for (let n = 2; n <= 7; n++) {
      const p = planLaneGrid(n, 1);
      const classic = getGridLayout(n);
      expect({ cols: p.cols, rows: p.rows }).toEqual(classic);
      expect(p.lanes).toEqual([{ lane: 0, rowStart: 0, rowEnd: classic.rows - 1 }]);
    }
  });

  it("picks a lane-friendly grid for every head-to-head count", () => {
    expect(shape(8)).toBe("4x2");
    expect(shape(9)).toBe("5x2");
    expect(shape(10)).toBe("5x2");
    expect(shape(11)).toBe("3x4");
    expect(shape(12)).toBe("3x4");
    expect(shape(13)).toBe("4x4");
    expect(shape(14)).toBe("4x4");
    expect(shape(15)).toBe("4x4");
    expect(shape(16)).toBe("4x4");
  });

  it("never splits a row between racers, numbers in reading order, lanes match assignPhones (2–16)", () => {
    for (let n = 2; n <= 16; n++) {
      const lanes = getConcurrentPlayerCount(n);
      const p = planLaneGrid(n, lanes);
      expect(p.cells).toHaveLength(n);
      // Unique, in bounds, reading order.
      const keys = p.cells.map((c) => c.row * 100 + c.col);
      expect(new Set(keys).size).toBe(n);
      expect([...keys].sort((a, b) => a - b)).toEqual(keys);
      for (const c of p.cells) {
        expect(c.row).toBeGreaterThanOrEqual(0);
        expect(c.row).toBeLessThan(p.rows);
        expect(c.col).toBeGreaterThanOrEqual(0);
        expect(c.col).toBeLessThan(p.cols);
      }
      // Each row belongs to exactly one lane, and each lane's band holds its cells.
      for (let r = 0; r < p.rows; r++) {
        const owners = new Set(p.cells.filter((c) => c.row === r).map((c) => c.lane));
        expect(owners.size).toBe(1);
      }
      for (const band of p.lanes) {
        const rows = p.cells.filter((c) => c.lane === band.lane).map((c) => c.row);
        expect(Math.min(...rows)).toBe(band.rowStart);
        expect(Math.max(...rows)).toBe(band.rowEnd);
      }
      // Bands stack top to bottom with no gaps.
      p.lanes.forEach((band, i) => {
        expect(band.rowStart).toBe(i === 0 ? 0 : p.lanes[i - 1].rowEnd + 1);
      });
      expect(p.lanes[p.lanes.length - 1].rowEnd).toBe(p.rows - 1);
      // Lane sizes and the phones' groupIndex agree with assignPhones.
      const ids = Array.from({ length: n }, (_, i) => `p${i}`);
      const assigned = assignPhones(ids, lanes);
      expect(assigned.map((a) => a.groupIndex)).toEqual(p.cells.map((c) => c.lane));
      expect(assigned.map((a) => [a.row, a.col])).toEqual(p.cells.map((c) => [c.row, c.col]));
      expect(laneSizes(n, lanes)).toEqual(p.lanes.map((b) => p.cells.filter((c) => c.lane === b.lane).length));
      // A small floor: never more than 4 rows or 5 columns up to 16 players.
      expect(p.rows).toBeLessThanOrEqual(4);
      expect(p.cols).toBeLessThanOrEqual(5);
    }
  });

  it("16 players: four lanes, one row each", () => {
    const p = planLaneGrid(16, 4);
    expect(p.lanes).toEqual([0, 1, 2, 3].map((lane) => ({ lane, rowStart: lane, rowEnd: lane })));
  });

  it("an uneven lane just ends its last row early (13 players: 7 + 6)", () => {
    const p = planLaneGrid(13, 2);
    expect(p.cells.filter((c) => c.lane === 0).map((c) => [c.row, c.col])).toEqual([
      [0, 0], [0, 1], [0, 2], [0, 3], [1, 0], [1, 1], [1, 2],
    ]);
    expect(p.cells.filter((c) => c.lane === 1).map((c) => [c.row, c.col])).toEqual([
      [2, 0], [2, 1], [2, 2], [2, 3], [3, 0], [3, 1],
    ]);
    expect(laneGridLayout(p)).toEqual({ cols: 4, rows: 4, lanes: p.lanes });
  });
});

// ── Integration: full flow simulation ───────────────────────────────────────

describe("integration: Grid Tap Colors game flow", () => {
  it("end-to-end: assign phones → build groups (solo racers under 8)", () => {
    const playerIds = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const concurrent = getConcurrentPlayerCount(playerIds.length);
    expect(concurrent).toBe(1);

    const assignments = assignPhones(playerIds, 1);
    expect(assignments.length).toBe(6);
    expect(assignments[0].groupIndex).toBe(0);

    const groups = buildPlayerGroups(playerIds, concurrent);
    expect(groups.length).toBe(6); // 1 at a time
  });

  it("end-to-end: 8+ players get 2 concurrent groups", () => {
    const playerIds = Array.from({ length: 10 }, (_, i) => `p${i}`);
    const concurrent = getConcurrentPlayerCount(playerIds.length);
    expect(concurrent).toBe(2);

    const groups = buildPlayerGroups(playerIds, concurrent);
    expect(groups.length).toBe(5); // 10 / 2 = 5 groups
    expect(groups[0].length).toBe(2);
  });

  it("end-to-end: 16+ players get 4 concurrent groups", () => {
    const playerIds = Array.from({ length: 20 }, (_, i) => `p${i}`);
    const concurrent = getConcurrentPlayerCount(playerIds.length);
    expect(concurrent).toBe(4);

    const groups = buildPlayerGroups(playerIds, concurrent);
    expect(groups.length).toBe(5); // 20 / 4 = 5 groups
    expect(groups[0].length).toBe(4);
  });
});

describe("GridTapColorsGame turn timing", () => {
  function createRoomStub() {
    const players = new Map([
      ["p1", { id: "p1", name: "Alex", score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }],
      ["p2", { id: "p2", name: "Blair", score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }],
      ["p3", { id: "p3", name: "Casey", score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }],
    ]);

    return {
      state: {
        phase: "in_round",
        selectedGame: "registry-10-grid-tap-colors",
        hostSessionId: "p1",
        phaseStartedAt: 0,
        currentRound: 1,
        isPracticeRound: false,
        roundDurationSecs: 10,
        gameConfig: {
          roundCount: 1,
          timeLimitSecs: 10,
          practiceRoundEnabled: false,
        },
        players,
      },
      broadcast: vi.fn(),
      clients: [
        { sessionId: "p1", send: vi.fn() },
        { sessionId: "p2", send: vi.fn() },
        { sessionId: "p3", send: vi.fn() },
      ],
    } as any;
  }

  it("clears the previous turn timeout when a group finishes early", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new GridTapColorsGame(room) as any;

    let firstWaitResolved = false;
    const firstWait = game._waitForAllSpeedTapsComplete(["p1"]);
    firstWait.then(() => {
      firstWaitResolved = true;
    });

    game.activeSpeedTaps.set("p1", {
      playerId: "p1",
      lane: 0,
      color: null,
      currentPhoneIndex: -1,
      previousPhoneIndex: 0,
      rng: () => 0,
      litAt: 0,
      tapTimesMs: [120],
      startedAt: 0,
      finishedAt: 120,
      totalTaps: 1,
      completed: true,
    });
    game._checkAllSpeedTapsDone();
    await Promise.resolve();

    expect(firstWaitResolved).toBe(true);
    expect(game.tapResolve).toBeNull();
    expect(game.tapTimeout).toBeNull();

    game.activeSpeedTaps.delete("p1");
    game.activeSpeedTaps.set("p2", {
      playerId: "p2",
      lane: 0,
      color: null,
      currentPhoneIndex: 1,
      previousPhoneIndex: -1,
      rng: () => 0,
      litAt: 0,
      tapTimesMs: [],
      startedAt: 0,
      finishedAt: null,
      totalTaps: 2,
      completed: false,
    });

    let secondWaitResolved = false;
    const secondWait = game._waitForAllSpeedTapsComplete(["p2"]);
    secondWait.then(() => {
      secondWaitResolved = true;
    });

    vi.advanceTimersByTime(19_999);
    await Promise.resolve();

    expect(secondWaitResolved).toBe(false);
    expect(game.activeSpeedTaps.get("p2")?.completed).toBe(false);

    void firstWait;
    void secondWait;
  });

  it("re-broadcasts grid setup each round after the initial placement flow", async () => {
    const room = createRoomStub();
    const game = new GridTapColorsGame(room) as any;

    game.phoneAssignments = [
      { phoneId: "p1", displayNumber: 1, color: "#ff0000", groupIndex: 0 },
      { phoneId: "p2", displayNumber: 2, color: "#00ff00", groupIndex: 0 },
    ];
    game.playerGroups = [["p1"], ["p2"]];
    game.totalTaps = 10;

    game._syncGridSetupState();
    expect(room.broadcast).toHaveBeenCalledWith(
      "grid_setup",
      expect.objectContaining({ totalTaps: 10, phoneAssignments: expect.any(Array) }),
    );

    room.broadcast.mockClear();
    game.gridSetupComplete = true;

    game._syncGridSetupState();
    expect(room.broadcast).toHaveBeenCalledWith(
      "grid_setup",
      expect.objectContaining({ totalTaps: 10, phoneAssignments: expect.any(Array) }),
    );
  });
});

// ── Audit fixes (G10-1..5, GX-02/05/08) ─────────────────────────────────────

describe("assignPhones head-to-head lanes (G10-1)", () => {
  it("colours phones by lane when racers share the grid", () => {
    const result = assignPhones(["a", "b", "c", "d", "e", "f", "g", "h"], 2);
    expect(result.slice(0, 4).every((r) => r.groupIndex === 0 && r.color === LANE_COLORS[0])).toBe(true);
    expect(result.slice(4).every((r) => r.groupIndex === 1 && r.color === LANE_COLORS[1])).toBe(true);
  });
});

describe("pickNextTarget", () => {
  it("returns -1 when no phone is tappable", () => {
    expect(pickNextTarget([], 0, () => 0.5)).toBe(-1);
  });

  it("never repeats the previous phone when another candidate exists", () => {
    for (const r of [0, 0.3, 0.6, 0.99]) {
      expect(pickNextTarget([2, 5], 2, () => r)).toBe(5);
    }
  });

  it("repeats the only candidate", () => {
    expect(pickNextTarget([3], 3, () => 0.7)).toBe(3);
  });
});

describe("GridTapColorsGame audit fixes", () => {
  type Sent = { type: string; payload: any };

  function createRoom(playerCount: number, opts: { tv?: boolean } = {}) {
    const players = new Map<string, any>();
    const clients: Array<{ sessionId: string; sent: Sent[]; send: (t: string, p: unknown) => void }> = [];
    const addClient = (sessionId: string) => {
      const c = {
        sessionId,
        sent: [] as Sent[],
        send(type: string, payload: unknown) {
          c.sent.push({ type, payload });
        },
      };
      clients.push(c);
      return c;
    };
    for (let i = 0; i < playerCount; i++) {
      const id = `p${i}`;
      players.set(id, {
        id, name: `P${i}`, score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0,
      });
      addClient(id);
    }
    const viewScreens = new Set<string>();
    if (opts.tv) {
      viewScreens.add("tv");
      addClient("tv");
    }
    const room: any = {
      state: {
        phase: "in_round",
        roomCode: "GRID",
        selectedGame: "registry-10-grid-tap-colors",
        hostSessionId: "p0",
        phaseStartedAt: 0,
        currentRound: 1,
        isPracticeRound: false,
        roundDurationSecs: 10,
        gameConfig: { roundCount: 1, timeLimitSecs: 5, practiceRoundEnabled: false },
        players,
      },
      broadcast: vi.fn((type: string, payload: unknown) => {
        for (const c of clients) c.send(type, payload);
      }),
      clients,
      getViewScreenSessionIds: () => viewScreens,
    };
    return { room, clients, players, addClient, client: (id: string) => clients.find((c) => c.sessionId === id)! };
  }

  async function loadedGame(playerCount: number, opts: { tv?: boolean } = {}) {
    const env = createRoom(playerCount, opts);
    const game = new GridTapColorsGame(env.room) as any;
    await game.onLoad();
    return { ...env, game };
  }

  /** Tap the phone currently lit for `racerId` (from that phone's own session). */
  function tapFor(game: any, racerId: string) {
    const run = game.activeSpeedTaps.get(racerId);
    const owner = game.phoneAssignments[run.currentPhoneIndex].phoneId;
    game.handleInput({ sessionId: owner }, { action: "tap" });
  }

  it("G10-1: head-to-head racers chase their own lane-coloured, non-overlapping lights", async () => {
    vi.useFakeTimers();
    const { game, clients } = await loadedGame(8, { tv: true });
    expect(game.concurrentPlayerCount).toBe(2);

    const group = game.playerGroups[0];
    const done = game._runSpeedTapGroup(group, 1);
    const [a, b] = group;

    for (let i = 0; i < 4; i++) {
      const runA = game.activeSpeedTaps.get(a);
      const runB = game.activeSpeedTaps.get(b);
      expect(runA.currentPhoneIndex).not.toBe(runB.currentPhoneIndex);
      expect(game.phoneAssignments[runA.currentPhoneIndex].groupIndex).toBe(0);
      expect(game.phoneAssignments[runB.currentPhoneIndex].groupIndex).toBe(1);

      // The lit phone shows the racer's lane colour, not the phone's own.
      const litOwner = clients.find((c) => c.sessionId === game.phoneAssignments[runB.currentPhoneIndex].phoneId)!;
      const lastLight = [...litOwner.sent].reverse().find((m) => m.type === "grid_phone_light")!;
      expect(lastLight.payload).toMatchObject({ playerId: b, lit: true, color: LANE_COLORS[1] });

      // Tapping B's phone credits B, never A.
      tapFor(game, b);
      expect(game.activeSpeedTaps.get(b).tapTimesMs.length).toBe(i + 1);
      expect(game.activeSpeedTaps.get(a).tapTimesMs.length).toBe(0);
    }

    vi.advanceTimersByTime(25_000);
    await done;
    game.teardown();
  });

  it("G10-4: a racer who drops doesn't shift the others' lanes or colours", async () => {
    vi.useFakeTimers();
    const { game, players } = await loadedGame(8);
    const group = game.playerGroups[0];
    const [a, b] = group;
    // As _runSpeedTapRound does at the announce.
    game.currentGroupIndex = 0;
    game.groupLaneOrder = [...group];

    // `a` leaves between the announce and the start of the race.
    game.onPlayerDropped(a);
    players.delete(a);
    expect(game.playerGroups[0]).not.toContain(a);

    const done = game._runSpeedTapGroup(game.playerGroups[0], 1);
    const runB = game.activeSpeedTaps.get(b);
    expect(runB.lane).toBe(1);
    expect(runB.color).toBe(LANE_COLORS[1]);
    expect(game.phoneAssignments[runB.currentPhoneIndex].groupIndex).toBe(1);
    // The resync's lane list agrees with the lights.
    expect(game._lanes(0)).toEqual([expect.objectContaining({ playerId: b, lane: 1, color: LANE_COLORS[1] })]);

    vi.advanceTimersByTime(25_000);
    await done;
    game.teardown();
  });

  it("G10-1: a tap on a phone nobody is targeting is ignored", async () => {
    vi.useFakeTimers();
    const { game } = await loadedGame(8);
    const group = game.playerGroups[0];
    void game._runSpeedTapGroup(group, 1);
    const targeted = new Set([...game.activeSpeedTaps.values()].map((r: any) => r.currentPhoneIndex));
    const idle = game.phoneAssignments.findIndex((_: unknown, i: number) => !targeted.has(i));
    game.handleInput({ sessionId: game.phoneAssignments[idle].phoneId }, { action: "tap" });
    for (const run of game.activeSpeedTaps.values()) expect(run.tapTimesMs).toEqual([]);
    game.teardown();
  });

  it("G10-2: a refreshed phone (new session, stale phoneIndex) can still be tapped and is resynced", async () => {
    vi.useFakeTimers();
    const { game, players, addClient } = await loadedGame(3);
    const done = game._runSpeedTapGroup(["p0"], 1);
    game.syncPhase = "playing";
    game.currentGroupIndex = 0;

    const run = game.activeSpeedTaps.get("p0");
    const oldOwner = game.phoneAssignments[run.currentPhoneIndex].phoneId;
    const newId = `${oldOwner}-new`;
    // GammaRoom migrates the PlayerState, then notifies the game.
    const slot = players.get(oldOwner);
    players.delete(oldOwner);
    slot.id = newId;
    players.set(newId, slot);
    const fresh = addClient(newId);
    game.onPlayerReconnected(oldOwner, newId);

    game.sendRoundStateSync(fresh);
    const types = fresh.sent.map((m) => m.type);
    expect(types).toContain("grid_phone_assignment");
    const racerId = [...game.activeSpeedTaps.keys()][0];
    expect(fresh.sent.find((m) => m.type === "grid_phone_light")?.payload).toMatchObject({ playerId: racerId, lit: true });

    // displayNumber was 0 on the remounted phone → phoneIndex -1; still counts.
    game.handleInput({ sessionId: newId }, { action: "tap", phoneIndex: -1 });
    expect(game.activeSpeedTaps.get(racerId).tapTimesMs.length).toBe(1);

    vi.advanceTimersByTime(25_000);
    await done;
    game.teardown();
  });

  it("G10-3: disconnected phones are never lit and a target that drops offline is re-targeted", async () => {
    vi.useFakeTimers();
    const { game, players } = await loadedGame(4);
    players.get("p2").isConnected = false;
    players.get("p2").disconnectedAt = Date.now();

    const done = game._runSpeedTapGroup(["p0"], 1);
    const run = game.activeSpeedTaps.get("p0");
    for (let i = 0; i < 3; i++) {
      expect(game.phoneAssignments[run.currentPhoneIndex].phoneId).not.toBe("p2");
      tapFor(game, "p0");
    }

    // The current target's owner disconnects: the watchdog moves the light.
    const stuckOwner = game.phoneAssignments[run.currentPhoneIndex].phoneId;
    players.get(stuckOwner).isConnected = false;
    vi.advanceTimersByTime(600);
    expect(run.currentPhoneIndex).toBeGreaterThanOrEqual(0);
    const newOwner = game.phoneAssignments[run.currentPhoneIndex].phoneId;
    expect([stuckOwner, "p2"]).not.toContain(newOwner);

    // Finishing is still possible: the run completes before the 20 s cap.
    while (run.tapTimesMs.length < run.totalTaps) tapFor(game, "p0");
    const results = await done;
    expect(results[0]).toMatchObject({ playerId: "p0", completed: true });
    game.teardown();
  });

  it("G10-3: a dropped phone's run target is moved immediately", async () => {
    vi.useFakeTimers();
    const { game } = await loadedGame(4);
    void game._runSpeedTapGroup(["p0"], 1);
    const run = game.activeSpeedTaps.get("p0");
    while (game.phoneAssignments[run.currentPhoneIndex].phoneId === "p0") tapFor(game, "p0");
    const owner = game.phoneAssignments[run.currentPhoneIndex].phoneId;
    game.onPlayerDropped(owner);
    expect(run.currentPhoneIndex).toBeGreaterThanOrEqual(0);
    expect(game.phoneAssignments[run.currentPhoneIndex].phoneId).not.toBe(owner);
    game.teardown();
  });

  it("G10-4: each racer's completion time is their own finish, not the group's", async () => {
    vi.useFakeTimers();
    const { game } = await loadedGame(8);
    const group = game.playerGroups[0];
    const [a, b] = group;
    const done = game._runSpeedTapGroup(group, 1);

    const taps = game.totalTaps;
    for (let i = 0; i < taps; i++) {
      vi.advanceTimersByTime(100);
      tapFor(game, a);
    }
    vi.advanceTimersByTime(3_000);
    for (let i = 0; i < taps; i++) {
      vi.advanceTimersByTime(100);
      tapFor(game, b);
    }
    const results: any[] = await done;
    const ra = results.find((r) => r.playerId === a);
    const rb = results.find((r) => r.playerId === b);
    expect(ra.completionTimeMs).toBe(taps * 100);
    expect(rb.completionTimeMs).toBe(2 * taps * 100 + 3_000);
    game.teardown();
  });

  it("G10-5: the lit phone carries the active racer's progress", async () => {
    vi.useFakeTimers();
    const { game, client } = await loadedGame(3);
    void game._runSpeedTapGroup(["p0"], 1);
    tapFor(game, "p0");
    tapFor(game, "p0");
    const run = game.activeSpeedTaps.get("p0");
    const owner = client(game.phoneAssignments[run.currentPhoneIndex].phoneId);
    const light = [...owner.sent].reverse().find((m) => m.type === "grid_phone_light")!;
    expect(light.payload).toMatchObject({ playerId: "p0", playerName: "P0", lit: true, tapNumber: 2, totalTaps: 10 });
    // The confirmation goes to the racer's own phone.
    expect(client("p0").sent.filter((m) => m.type === "grid_tap_confirmed").length).toBe(2);
    game.teardown();
  });

  it("GX-05: practice-round points never reach scores and do not leak into round 1", async () => {
    vi.useFakeTimers();
    const { game, room, players } = await loadedGame(2);
    game.gridSetupComplete = true;
    room.state.isPracticeRound = true;
    const practice = game.runRound(1);
    await vi.advanceTimersByTimeAsync(15_500); // white (2 s) + announce (10 s) + 3·2·1 (3 s)
    const first = game.playerGroups[0][0];
    for (let i = 0; i < game.totalTaps; i++) tapFor(game, first);
    await vi.advanceTimersByTimeAsync(120_000);
    await practice;
    expect(game.pendingScores.get(first)).toBeGreaterThan(0);

    // BaseGame skips scoreRound for practice; the next round resets the map.
    room.state.isPracticeRound = false;
    void game.runRound(1);
    expect(game.pendingScores.size).toBe(0);
    game.scoreRound(1);
    for (const p of players.values()) expect(p.score).toBe(0);
    game.teardown();
  });

  it("GX-02: a TV joining mid-turn gets a display snapshot of the grid", async () => {
    vi.useFakeTimers();
    const { game, client } = await loadedGame(8, { tv: true });
    game.gridSetupComplete = true;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(15_500); // white (2 s) + announce (10 s) + 3·2·1 (3 s)
    expect(game.syncPhase).toBe("playing");
    tapFor(game, game.playerGroups[0][0]);

    const tv = client("tv");
    tv.sent = [];
    game.sendRoundStateSync(tv);
    const types = tv.sent.map((m) => m.type);
    expect(types).toEqual(expect.arrayContaining([
      "grid_setup", "grid_round_start", "grid_group_start", "grid_phone_state", "grid_tap_progress",
    ]));
    expect(types).not.toContain("grid_phone_light");
    expect(tv.sent.filter((m) => m.type === "grid_phone_state").length).toBe(2);
    game.teardown();
  });

  it("GX-08: a racer refreshing after their turn keeps their round result", async () => {
    vi.useFakeTimers();
    const { game } = await loadedGame(2);
    game.roundResults = [{ playerId: "p0", completionTimeMs: 1000, tapTimesMs: [100], completed: true }];
    game.pendingScores = new Map([["p0", 300]]);
    game.onPlayerReconnected("p0", "p0b");
    expect(game.roundResults[0].playerId).toBe("p0b");
    expect(game.pendingScores.get("p0b")).toBe(300);
    expect(game.pendingScores.has("p0")).toBe(false);
  });

  it("does not reset cumulative scores on load (GX-06)", async () => {
    const env = createRoom(2);
    env.players.get("p0").score = 450;
    const game = new GridTapColorsGame(env.room) as any;
    await game.onLoad();
    expect(env.players.get("p0").score).toBe(450);
  });

  // ── 2026-12 fix-and-polish (review P1–P10) ────────────────────────────────

  /** Bot: every 250 ms, finish any run whose light is on (all taps at once). */
  async function playFor(game: any, ms: number) {
    for (let t = 0; t < ms; t += 250) {
      for (const [id, run] of game.activeSpeedTaps as Map<string, any>) {
        while (!run.completed && run.currentPhoneIndex >= 0) tapFor(game, id);
      }
      await vi.advanceTimersByTimeAsync(250);
    }
  }

  function lastBroadcast(room: any, type: string) {
    const calls = room.broadcast.mock.calls.filter((c: unknown[]) => c[0] === type);
    return calls[calls.length - 1]?.[1];
  }

  it("P3: a run is always 10 taps, whatever the lobby's time limit says", async () => {
    for (const secs of [10, 20, 60, 300]) {
      const env = createRoom(3);
      env.room.state.gameConfig.timeLimitSecs = secs;
      const game = new GridTapColorsGame(env.room) as any;
      await game.onLoad();
      expect(game.totalTaps).toBe(10);
    }
  });

  it("P2: placement waits up to 90 s (with the time left sent), not 20 s", async () => {
    vi.useFakeTimers();
    const { game, room } = await loadedGame(4);
    void game.runRound(1);
    expect(game.syncPhase).toBe("waiting_admin");
    expect(lastBroadcast(room, "grid_waiting_for_admin")).toMatchObject({ timeoutMs: 90_000 });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.syncPhase).toBe("waiting_admin");
    // A resync tells a remounted phone/TV how long is left.
    const tv = { sessionId: "late", sent: [] as Sent[], send(type: string, payload: unknown) { tv.sent.push({ type, payload }); } };
    game.sendRoundStateSync(tv);
    expect(tv.sent.find((m) => m.type === "grid_waiting_for_admin")?.payload.timeoutMs).toBe(30_000);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(game.syncPhase).toBe("white_ready");
    game.teardown();
  });

  it("P2: only the host's 'Phones are ready' ends placement early", async () => {
    vi.useFakeTimers();
    const { game } = await loadedGame(4);
    void game.runRound(1);
    game.handleInput({ sessionId: "p1" }, { action: "admin_grid_ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.syncPhase).toBe("waiting_admin");
    game.handleInput({ sessionId: "p0" }, { action: "admin_grid_ready" });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.syncPhase).toBe("white_ready");
    game.teardown();
  });

  it("P10: every phone glows white for 2 s before the first racer is announced", async () => {
    vi.useFakeTimers();
    const { game } = await loadedGame(3);
    game.gridSetupComplete = true;
    void game.runRound(1);
    expect(game.syncPhase).toBe("white_ready");
    await vi.advanceTimersByTimeAsync(1_900);
    expect(game.syncPhase).toBe("white_ready");
    await vi.advanceTimersByTimeAsync(200);
    expect(game.syncPhase).toBe("player_announce");
    game.teardown();
  });

  it("P7: group start carries the 3·2·1 delay and the run clock, relative to now", async () => {
    vi.useFakeTimers();
    const { game, room, client } = await loadedGame(3, { tv: true });
    game.gridSetupComplete = true;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(12_000); // white + announce
    expect(game.syncPhase).toBe("playing");
    expect(lastBroadcast(room, "grid_group_start")).toMatchObject({
      startsInMs: 3_000, runCapMs: 20_000, runEndsInMs: 23_000,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const tv = client("tv");
    tv.sent = [];
    game.sendRoundStateSync(tv);
    expect(tv.sent.find((m) => m.type === "grid_group_start")?.payload).toMatchObject({
      startsInMs: 2_000, runEndsInMs: 22_000,
    });
    game.teardown();
  });

  it("P6: the TV hears which unlight was a landed tap", async () => {
    vi.useFakeTimers();
    const { game, client } = await loadedGame(3, { tv: true });
    void game._runSpeedTapGroup(["p0"], 1);
    const tapped = game.activeSpeedTaps.get("p0").currentPhoneIndex;
    tapFor(game, "p0");
    const states = client("tv").sent.filter((m) => m.type === "grid_phone_state").map((m) => m.payload);
    expect(states).toEqual(expect.arrayContaining([
      expect.objectContaining({ phoneIndex: tapped, lit: false, tapped: true }),
    ]));
    // Plain lights carry no flag.
    expect(states.filter((p: any) => p.lit).every((p: any) => p.tapped === undefined)).toBe(true);
    game.teardown();
  });

  it("P4: the round's awards are broadcast and held 5 s before the round ends", async () => {
    vi.useFakeTimers();
    const { game, room } = await loadedGame(2);
    game.gridSetupComplete = true;
    let ended = false;
    void game.runRound(1).then(() => { ended = true; });

    await playFor(game, 40_000);
    const scores = lastBroadcast(room, "grid_round_scores");
    expect(scores).toBeDefined();
    expect(ended).toBe(false);
    expect(scores.displayMs).toBe(5_000);
    const categories = scores.categoryWinners.map((w: any) => w.category);
    expect(categories).toEqual(expect.arrayContaining(["fastest_run", "best_average", "fastest_press"]));
    for (const w of scores.categoryWinners) {
      expect(w).toMatchObject({ playerId: expect.any(String), playerName: expect.any(String), valueMs: expect.any(Number) });
    }
    expect(scores.placements).toHaveLength(2);
    expect(scores.placements[0]).toMatchObject({ place: 1, rankPoints: 100 });

    await vi.advanceTimersByTimeAsync(5_500);
    expect(ended).toBe(true);
    // Both racers finished: nobody scores 0 (P8).
    for (const points of game.pendingScores.values()) expect(points).toBeGreaterThan(0);
    game.teardown();
  });

  it("P4: a refreshed phone during the awards gets them again, with migrated ids", async () => {
    vi.useFakeTimers();
    const { game, addClient } = await loadedGame(2);
    game.syncPhase = "round_scores";
    game.lastRoundScores = { p0: 150 };
    game.lastCategoryWinners = [{ category: "fastest_run", playerId: "p0", valueMs: 4000 }];
    game.lastPlacements = [{ playerId: "p0", place: 1, rankPoints: 100, bonusPoints: 50, points: 150 }];
    game.onPlayerReconnected("p0", "p0b");
    const fresh = addClient("p0b");
    game.sendRoundStateSync(fresh);
    const payload = fresh.sent.find((m) => m.type === "grid_round_scores")?.payload;
    expect(payload.categoryWinners[0]).toMatchObject({ category: "fastest_run", playerId: "p0b" });
    expect(payload.placements[0]).toMatchObject({ playerId: "p0b", place: 1 });
    expect(payload.scores).toEqual({ p0b: 150 });
  });

  it("P10: the turn order is reshuffled (seeded) each round, keeping everyone", async () => {
    const { game } = await loadedGame(8);
    const joinOrder = game.playerGroups.flat();
    game._shuffleTurnOrder(1);
    const r1 = game.playerGroups.flat();
    game._shuffleTurnOrder(2);
    const r2 = game.playerGroups.flat();
    expect([...r1].sort()).toEqual([...joinOrder].sort());
    expect([...r2].sort()).toEqual([...joinOrder].sort());
    expect(r1).not.toEqual(r2);
    expect(game.playerGroups.every((g: string[]) => g.length === 2)).toBe(true);

    // Same room, same round → same order (seeded, never Math.random()).
    const again = await loadedGame(8);
    again.game._shuffleTurnOrder(1);
    expect(again.game.playerGroups.flat()).toEqual(r1);
  });

  it("lanes: grid_setup and each phone's assignment carry the lane-aware grid", async () => {
    const { game, clients, client } = await loadedGame(10, { tv: true });
    game._syncGridSetupState();
    const setup = client("tv").sent.find((m) => m.type === "grid_setup")!.payload;
    expect(setup.gridLayout).toEqual({
      cols: 5,
      rows: 2,
      lanes: [
        { lane: 0, rowStart: 0, rowEnd: 0 },
        { lane: 1, rowStart: 1, rowEnd: 1 },
      ],
    });
    expect(setup.phoneAssignments[6]).toMatchObject({ displayNumber: 7, groupIndex: 1, row: 1, col: 1 });
    // Each phone learns its own spot (row/col) for the mini-map.
    for (const c of clients.filter((x) => x.sessionId !== "tv")) {
      const a = c.sent.find((m) => m.type === "grid_phone_assignment")!.payload;
      expect(a.gridLayout).toEqual(setup.gridLayout);
      const mine = setup.phoneAssignments.find((x: any) => x.phoneId === c.sessionId);
      expect(a).toMatchObject({ displayNumber: mine.displayNumber, row: mine.row, col: mine.col, groupIndex: mine.groupIndex });
    }
    // The announce payload (and so a resync) uses the same layout.
    expect(game._announcePayload(0, 1000).gridLayout).toEqual(setup.gridLayout);
  });

  it("lanes: a racer's lights stay inside their own band of rows (13 players)", async () => {
    vi.useFakeTimers();
    const { game } = await loadedGame(13);
    const band = (lane: number) => game.gridLayout.lanes[lane];
    const group = game.playerGroups[0];
    const done = game._runSpeedTapGroup(group, 1);
    for (let i = 0; i < 6; i++) {
      for (const racer of group) {
        const run = game.activeSpeedTaps.get(racer);
        const { row } = game.phoneAssignments[run.currentPhoneIndex];
        expect(row).toBeGreaterThanOrEqual(band(run.lane).rowStart);
        expect(row).toBeLessThanOrEqual(band(run.lane).rowEnd);
        tapFor(game, racer);
      }
    }
    vi.advanceTimersByTime(25_000);
    await done;
    game.teardown();
  });

  it("wrong cell: a slapped unlit phone mid-run is marked on the TV (after GO, rate-limited)", async () => {
    vi.useFakeTimers();
    const { game, client } = await loadedGame(8, { tv: true });
    const group = game.playerGroups[0];
    game.syncPhase = "playing";
    game.groupGoAt = Date.now() + 3000;
    const done = game._runSpeedTapGroup(group, 1);
    const targeted = new Set([...game.activeSpeedTaps.values()].map((r: any) => r.currentPhoneIndex));
    const idle = game.phoneAssignments.findIndex((_: unknown, i: number) => !targeted.has(i));
    const slap = () => game.handleInput({ sessionId: game.phoneAssignments[idle].phoneId }, { action: "tap" });
    const misses = () => client("tv").sent.filter((m) => m.type === "grid_miss");

    slap(); // before GO: nothing
    expect(misses()).toHaveLength(0);

    vi.advanceTimersByTime(3000);
    slap();
    expect(misses().map((m) => m.payload)).toEqual([{ phoneIndex: idle }]);
    slap(); // within the cooldown
    expect(misses()).toHaveLength(1);
    vi.advanceTimersByTime(400);
    slap();
    expect(misses()).toHaveLength(2);
    // Phones never hear about it (display only), and nobody's run is touched.
    expect(client(game.phoneAssignments[idle].phoneId).sent.some((m) => m.type === "grid_miss")).toBe(false);
    for (const run of game.activeSpeedTaps.values()) expect(run.tapTimesMs).toEqual([]);

    // A real target is a hit, not a miss.
    tapFor(game, group[0]);
    expect(misses()).toHaveLength(2);

    vi.advanceTimersByTime(25_000);
    await done;
    game.teardown();
  });

  it("wrong cell: outside a race (announce, results) a slap is not a miss", async () => {
    const { game, client } = await loadedGame(8, { tv: true });
    game.syncPhase = "player_announce";
    game.handleInput({ sessionId: "p3" }, { action: "tap" });
    game.syncPhase = "group_results";
    game.handleInput({ sessionId: "p3" }, { action: "tap" });
    expect(client("tv").sent.some((m) => m.type === "grid_miss")).toBe(false);
  });
});

describe("GridTapColorsGame: a player back after a drop (RES-02)", () => {
  /** Two players, game loaded and the grid already placed (round 1 is over). */
  async function twoPlayerGame() {
    const env = createReturningPlayerRoom("GRID");
    env.join("p1", "Alex");
    env.join("p2", "Blair");
    const game = env.startGame(new GridTapColorsGame(env.room) as any);
    await game.onLoad();
    game.gridSetupComplete = true;
    env.state.phase = "round_end";
    return { ...env, game };
  }

  /** Run one scored round, tapping every lit phone from its owner's session. */
  async function playRound(env: ReturnType<typeof createReturningPlayerRoom>, game: any, round: number) {
    const taps: { racer: string; phoneOwner: string }[] = [];
    let finished = false;
    void game._runConfiguredRound(round, round, true).then(() => (finished = true));
    for (let step = 0; step < 1_000 && !finished; step++) {
      await vi.advanceTimersByTimeAsync(200);
      for (const run of game.activeSpeedTaps.values()) {
        if (run.completed || run.currentPhoneIndex < 0) continue;
        const phoneOwner = game.phoneAssignments[run.currentPhoneIndex].phoneId;
        taps.push({ racer: run.playerId, phoneOwner });
        env.input(phoneOwner, { action: "tap" });
      }
    }
    expect(finished).toBe(true);
    return taps;
  }

  it("keeps their phone's place, then races and is tapped again from the next round", async () => {
    vi.useFakeTimers();
    const env = await twoPlayerGame();
    const { game, state } = env;
    const blairPhone = game.phoneAssignments.findIndex((a: any) => a.phoneId === "p2");

    env.dropPastGrace("p2");
    expect(game.phoneAssignments[blairPhone].phoneId).toBe("");
    env.join("p2b", "Blair");
    const blair = state.players.get("p2b")!;
    expect(blair.sittingOut).toBe(true);
    // Watching for now: not in the rotation, no phone, input ignored.
    expect(game.playerGroups.flat()).toEqual(["p1"]);
    const handleInput = vi.spyOn(game, "handleInput");
    env.input("p2b", { action: "tap" });
    expect(handleInput).not.toHaveBeenCalled();

    const scoreBefore = blair.score;
    const taps = await playRound(env, game, 2);

    expect(blair.sittingOut).toBe(false);
    expect(game.phoneAssignments[blairPhone].phoneId).toBe("p2b");
    expect(game.playerGroups.flat().sort()).toEqual(["p1", "p2b"]);
    // Blair raced, and their phone's taps counted for Alex's run.
    expect(taps.some((t) => t.racer === "p2b")).toBe(true);
    expect(taps.some((t) => t.racer === "p1" && t.phoneOwner === "p2b")).toBe(true);
    expect(handleInput).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "p2b" }), { action: "tap" });
    const results = game.roundResults.map((r: any) => [r.playerId, r.completed]);
    expect(results).toEqual(expect.arrayContaining([["p1", true], ["p2b", true]]));
    expect(blair.score).toBeGreaterThan(scoreBefore);
    game.teardown();
  });

  it("a returner the game never placed keeps watching", async () => {
    vi.useFakeTimers();
    const env = await twoPlayerGame();
    const { game, state } = env;
    // Back from a drop in an earlier game: this game never had them.
    const casey = new PlayerState();
    casey.id = "p3";
    casey.name = "Casey";
    casey.isConnected = true;
    casey.sittingOut = true;
    state.players.set("p3", casey);
    game.onPlayerReturned("old-game-id", "p3");

    await playRound(env, game, 2);
    expect(casey.sittingOut).toBe(true);
    expect(game.playerGroups.flat()).not.toContain("p3");
    expect(game.phoneAssignments.some((a: any) => a.phoneId === "p3")).toBe(false);
    game.teardown();
  });

  it("a returner who drops again before the next round still gets the phone back later", async () => {
    const env = await twoPlayerGame();
    const { game, state } = env;
    const blairPhone = game.phoneAssignments.findIndex((a: any) => a.phoneId === "p2");

    env.dropPastGrace("p2");
    env.join("p2b", "Blair");
    env.dropPastGrace("p2b");
    env.join("p2c", "Blair");

    game.clearSittingOut();
    expect(state.players.get("p2c")!.sittingOut).toBe(false);
    expect(game.phoneAssignments[blairPhone].phoneId).toBe("p2c");
    expect(game.playerGroups.flat().sort()).toEqual(["p1", "p2c"]);
  });

  it("a returner whose phone reconnects under a new session before the next round still gets back in", async () => {
    const env = await twoPlayerGame();
    const { game, state } = env;
    const blairPhone = game.phoneAssignments.findIndex((a: any) => a.phoneId === "p2");

    env.dropPastGrace("p2");
    env.join("p2b", "Blair");
    // A Wi-Fi blip: the same phone takes its slot back under a new session id.
    env.join("p2c", "Blair");
    expect(state.players.get("p2c")!.sittingOut).toBe(true);

    game.clearSittingOut();
    expect(state.players.get("p2c")!.sittingOut).toBe(false);
    expect(game.phoneAssignments[blairPhone].phoneId).toBe("p2c");
  });

  it("never lights the phone of a player who is sitting out or eliminated", async () => {
    vi.useFakeTimers();
    const env = createReturningPlayerRoom("GRID");
    for (const [id, name] of [["p1", "Alex"], ["p2", "Blair"], ["p3", "Casey"], ["p4", "Drew"]]) env.join(id, name);
    const game = env.startGame(new GridTapColorsGame(env.room) as any);
    await game.onLoad();
    env.state.phase = "in_round";
    env.state.players.get("p2")!.sittingOut = true;
    env.state.players.get("p3")!.isEliminated = true;

    const done = game._runSpeedTapGroup(["p1"], 1);
    const run = game.activeSpeedTaps.get("p1");
    const lit: string[] = [];
    while (!run.completed) {
      const owner = game.phoneAssignments[run.currentPhoneIndex].phoneId;
      lit.push(owner);
      game.handleInput({ sessionId: owner }, { action: "tap" });
    }
    const results = await done;
    expect(results[0]).toMatchObject({ playerId: "p1", completed: true });
    expect(new Set(lit)).toEqual(new Set(["p1", "p4"]));
    game.teardown();
  });
});
