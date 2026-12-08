import { describe, it, expect, vi, afterEach } from "vitest";
import {
  getConcurrentPlayerCount,
  assignPhones,
  getPhonesForGroup,
  generateColorSequence,
  getSpeedTapMetrics,
  scoreSpeedTapRound,
  scoreColorSequenceRound,
  countSequenceErrors,
  buildPlayerGroups,
  getGridLayout,
  pickNextTarget,
  GRID_COLORS,
  LANE_COLORS,
  type SpeedTapPlayerResult,
  type ColorSequencePlayerResult,
  type ColorSequenceStep,
} from "../src/games/registry-10-grid-tap-colors/gridTapLogic";
import GridTapColorsGame from "../src/games/registry-10-grid-tap-colors";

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

// ── generateColorSequence ───────────────────────────────────────────────────

describe("generateColorSequence", () => {
  it("generates a sequence of the requested length", () => {
    const seq = generateColorSequence(4, 8);
    expect(seq.length).toBe(8);
  });

  it("uses phone indices within range", () => {
    const seq = generateColorSequence(4, 20);
    for (const step of seq) {
      expect(step.phoneIndex).toBeGreaterThanOrEqual(0);
      expect(step.phoneIndex).toBeLessThan(4);
    }
  });

  it("assigns colors from GRID_COLORS based on phone index", () => {
    const seq = generateColorSequence(3, 10);
    for (const step of seq) {
      expect(step.color).toBe(GRID_COLORS[step.phoneIndex % GRID_COLORS.length]);
    }
  });

  it("is deterministic with a fixed RNG", () => {
    let i = 0;
    const rng = () => {
      const vals = [0.1, 0.5, 0.9, 0.3, 0.7];
      return vals[i++ % vals.length];
    };
    const seq1 = generateColorSequence(5, 5, rng);
    i = 0;
    const seq2 = generateColorSequence(5, 5, rng);
    expect(seq1).toEqual(seq2);
  });

  it("handles single phone", () => {
    const seq = generateColorSequence(1, 5);
    expect(seq.every((s) => s.phoneIndex === 0)).toBe(true);
  });
});

// ── countSequenceErrors ─────────────────────────────────────────────────────

describe("countSequenceErrors", () => {
  const correct: ColorSequenceStep[] = [
    { phoneIndex: 0, color: GRID_COLORS[0] },
    { phoneIndex: 1, color: GRID_COLORS[1] },
    { phoneIndex: 2, color: GRID_COLORS[2] },
  ];

  it("returns 0 for perfect match", () => {
    expect(countSequenceErrors([0, 1, 2], correct)).toBe(0);
  });

  it("counts wrong taps as errors", () => {
    expect(countSequenceErrors([0, 2, 2], correct)).toBe(1); // index 1 is wrong
    expect(countSequenceErrors([3, 3, 3], correct)).toBe(3); // all wrong
  });

  it("counts missing taps as errors", () => {
    expect(countSequenceErrors([0], correct)).toBe(2); // 2 missing
    expect(countSequenceErrors([], correct)).toBe(3); // all missing
  });

  it("returns 0 for empty sequence", () => {
    expect(countSequenceErrors([], [])).toBe(0);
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

describe("scoreSpeedTapRound", () => {
  it("awards one category win per speed metric", () => {
    const results: SpeedTapPlayerResult[] = [
      { playerId: "a", completionTimeMs: 4800, tapTimesMs: [100, 700], completed: true },
      { playerId: "b", completionTimeMs: 3000, tapTimesMs: [300, 300], completed: true },
      { playerId: "c", completionTimeMs: 5600, tapTimesMs: [160, 160], completed: true },
    ];
    const scores = scoreSpeedTapRound(results);

    expect(scores.get("a")).toBe(100); // fastest individual tap
    expect(scores.get("b")).toBe(100); // fastest completion
    expect(scores.get("c")).toBe(100); // fastest average tap
  });

  it("awards ties the full category bonus", () => {
    const results: SpeedTapPlayerResult[] = [
      { playerId: "a", completionTimeMs: 4000, tapTimesMs: [200, 200], completed: true },
      { playerId: "b", completionTimeMs: 4000, tapTimesMs: [200, 200], completed: true },
    ];

    const scores = scoreSpeedTapRound(results);

    expect(scores.get("a")).toBe(300);
    expect(scores.get("b")).toBe(300);
  });

  it("ignores unfinished runs for completion and average categories", () => {
    const results: SpeedTapPlayerResult[] = [
      { playerId: "a", completionTimeMs: 2500, tapTimesMs: [120, 130], completed: false },
      { playerId: "b", completionTimeMs: 3100, tapTimesMs: [300, 320], completed: true },
    ];

    const scores = scoreSpeedTapRound(results);

    expect(scores.get("a")).toBe(100); // fastest single tap only
    expect(scores.get("b")).toBe(200); // fastest completion + fastest average
  });

  it("handles empty results", () => {
    const scores = scoreSpeedTapRound([]);
    expect(scores.size).toBe(0);
  });
});

// ── scoreColorSequenceRound ─────────────────────────────────────────────────

describe("scoreColorSequenceRound", () => {
  const correct: ColorSequenceStep[] = [
    { phoneIndex: 0, color: GRID_COLORS[0] },
    { phoneIndex: 1, color: GRID_COLORS[1] },
    { phoneIndex: 2, color: GRID_COLORS[2] },
  ];

  it("awards perfect sequence bonus", () => {
    const results: ColorSequencePlayerResult[] = [
      { playerId: "a", taps: [0, 1, 2], correctSequence: correct, completionTimeMs: 3000, submitted: true },
    ];
    const scores = scoreColorSequenceRound(results);
    // Perfect: 500, correct taps: 3×20=60, fastest: +200
    // Total: 500 + 60 + 200 = 760
    expect(scores.get("a")).toBe(760);
  });

  it("deducts points for errors", () => {
    const results: ColorSequencePlayerResult[] = [
      { playerId: "a", taps: [0, 2, 2], correctSequence: correct, completionTimeMs: 3000, submitted: true },
    ];
    const scores = scoreColorSequenceRound(results);
    // 1 error → 2 correct × 20 = 40, 1 error × -30 = -30
    // No perfect bonus, fastest: +200
    // Total: max(0, 40-30) + 200 = 210
    expect(scores.get("a")).toBe(210);
  });

  it("awards completion order bonuses", () => {
    const results: ColorSequencePlayerResult[] = [
      { playerId: "a", taps: [0, 1, 2], correctSequence: correct, completionTimeMs: 5000, submitted: true },
      { playerId: "b", taps: [0, 1, 2], correctSequence: correct, completionTimeMs: 3000, submitted: true },
    ];
    const scores = scoreColorSequenceRound(results);
    // b is faster → gets first-place bonus (200)
    // a gets second-place bonus (100)
    expect(scores.get("b")!).toBeGreaterThan(scores.get("a")!);
  });

  it("handles player who did not submit", () => {
    const results: ColorSequencePlayerResult[] = [
      { playerId: "a", taps: [], correctSequence: correct, completionTimeMs: 30000, submitted: false },
    ];
    const scores = scoreColorSequenceRound(results);
    // 0 correct, 3 errors → max(0, -90) = 0, no completion bonus
    expect(scores.get("a")).toBe(0);
  });

  it("handles empty results", () => {
    const scores = scoreColorSequenceRound([]);
    expect(scores.size).toBe(0);
  });

  it("scores never go negative", () => {
    const results: ColorSequencePlayerResult[] = [
      { playerId: "a", taps: [3, 3, 3], correctSequence: correct, completionTimeMs: 30000, submitted: true },
    ];
    const scores = scoreColorSequenceRound(results);
    // All wrong: 0 correct, 3 errors × -30 = -90 → clamped to 0
    // No perfect bonus, but submitted → fastest bonus 200
    // Total = max(0, -90) + 200 = 200
    expect(scores.get("a")!).toBeGreaterThanOrEqual(0);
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

// ── Integration: full flow simulation ───────────────────────────────────────

describe("integration: Grid Tap Colors game flow", () => {
  it("end-to-end: assign phones → build groups → generate sequence → score", () => {
    const playerIds = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const concurrent = getConcurrentPlayerCount(playerIds.length);
    expect(concurrent).toBe(1);

    const assignments = assignPhones(playerIds, 1);
    expect(assignments.length).toBe(6);
    expect(assignments[0].groupIndex).toBe(0);

    const groups = buildPlayerGroups(playerIds, concurrent);
    expect(groups.length).toBe(6); // 1 at a time

    // Mode 2: generate sequence
    const seq = generateColorSequence(assignments.length, 5);
    expect(seq.length).toBe(5);

    // Simulate player taps (perfect)
    const errors = countSequenceErrors(
      seq.map((s) => s.phoneIndex),
      seq,
    );
    expect(errors).toBe(0);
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
    expect(game._lanes(0)).toEqual([expect.objectContaining({ playerId: b, color: LANE_COLORS[1] })]);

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
    tapFor(game, "p0");
    tapFor(game, "p0");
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

    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(100);
      tapFor(game, a);
    }
    vi.advanceTimersByTime(3_000);
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(100);
      tapFor(game, b);
    }
    const results: any[] = await done;
    const ra = results.find((r) => r.playerId === a);
    const rb = results.find((r) => r.playerId === b);
    expect(ra.completionTimeMs).toBe(500);
    expect(rb.completionTimeMs).toBe(4_000);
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
    expect(light.payload).toMatchObject({ playerId: "p0", playerName: "P0", lit: true, tapNumber: 2, totalTaps: 5 });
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
    await vi.advanceTimersByTimeAsync(12_500); // announce + group start for p0
    for (let i = 0; i < 5; i++) tapFor(game, "p0");
    await vi.advanceTimersByTimeAsync(120_000);
    await practice;
    expect(game.pendingScores.get("p0")).toBeGreaterThan(0);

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
    await vi.advanceTimersByTimeAsync(12_500); // announce (10 s) + group start (2 s)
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
});
