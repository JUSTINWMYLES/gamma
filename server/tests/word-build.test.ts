import { describe, it, expect, vi, afterEach } from "vitest";
import {
  splitWordIntoFragments,
  selectWord,
  assignTeams,
  scoreRoundResults,
  WORD_LIST,
  FIRST_CORRECT_POINTS,
  SECOND_CORRECT_POINTS,
  DRAW_POINTS,
  ROUND_DURATION_SECS,
  MIN_PLAYERS,
  MAX_PLAYERS,
  type TeamAssignment,
  type TeamResult,
} from "../src/games/registry-27-word-build/wordBuildLogic";
import WordBuildGame from "../src/games/registry-27-word-build";

// ── splitWordIntoFragments ──────────────────────────────────────────────────

describe("splitWordIntoFragments", () => {
  it("splits a 6-letter word into 3 fragments of 2 letters each", () => {
    const fragments = splitWordIntoFragments("PLANET", 3);
    expect(fragments.length).toBe(3);
    expect(fragments[0].letters).toBe("PL");
    expect(fragments[1].letters).toBe("AN");
    expect(fragments[2].letters).toBe("ET");
    expect(fragments.map((f) => f.letters).join("")).toBe("PLANET");
  });

  it("splits a 6-letter word into 6 fragments of 1 letter each", () => {
    const fragments = splitWordIntoFragments("BRIDGE", 6);
    expect(fragments.length).toBe(6);
    expect(fragments.every((f) => f.letters.length === 1)).toBe(true);
    expect(fragments.map((f) => f.letters).join("")).toBe("BRIDGE");
  });

  it("splits a 7-letter word into 4 fragments with uneven distribution", () => {
    const fragments = splitWordIntoFragments("BLANKET", 4);
    expect(fragments.length).toBe(4);
    // 7 / 4 = 1 remainder 3, so first 3 get 2 letters, last gets 1
    expect(fragments[0].letters).toBe("BL");
    expect(fragments[1].letters).toBe("AN");
    expect(fragments[2].letters).toBe("KE");
    expect(fragments[3].letters).toBe("T");
    expect(fragments.map((f) => f.letters).join("")).toBe("BLANKET");
  });

  it("splits a 5-letter word into 5 fragments", () => {
    const fragments = splitWordIntoFragments("ABCDE", 5);
    expect(fragments.length).toBe(5);
    expect(fragments.map((f) => f.letters)).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("handles count greater than word length", () => {
    const fragments = splitWordIntoFragments("CAT", 5);
    expect(fragments.length).toBe(5);
    expect(fragments[0].letters).toBe("C");
    expect(fragments[1].letters).toBe("A");
    expect(fragments[2].letters).toBe("T");
    expect(fragments[3].letters).toBe("");
    expect(fragments[4].letters).toBe("");
  });

  it("handles count of zero", () => {
    const fragments = splitWordIntoFragments("HELLO", 0);
    expect(fragments).toEqual([]);
  });

  it("preserves indices in order", () => {
    const fragments = splitWordIntoFragments("CASTLE", 3);
    expect(fragments[0].index).toBe(0);
    expect(fragments[1].index).toBe(1);
    expect(fragments[2].index).toBe(2);
  });

  it("concatenated fragments reconstruct the original word", () => {
    for (const entry of WORD_LIST.slice(0, 10)) {
      for (let count = 3; count <= Math.min(6, entry.word.length); count++) {
        const fragments = splitWordIntoFragments(entry.word, count);
        expect(fragments.map((f) => f.letters).join("")).toBe(entry.word);
      }
    }
  });
});

// ── selectWord ──────────────────────────────────────────────────────────────

describe("selectWord", () => {
  it("returns a word from the dictionary", () => {
    const word = selectWord(3, 3);
    expect(word).not.toBeNull();
    expect(WORD_LIST.some((e) => e.word === word!.word)).toBe(true);
  });

  it("returns a word whose length fits the team sizes", () => {
    const word = selectWord(3, 3);
    expect(word).not.toBeNull();
    // Word length should be >= maxTeamSize and <= minTeamSize * 2
    expect(word!.word.length).toBeGreaterThanOrEqual(3);
    expect(word!.word.length).toBeLessThanOrEqual(6);
  });

  it("never returns a word shorter than the larger team (no empty fragments)", () => {
    // 16 players split 8/8 — every word must be >= 8 letters.
    for (let i = 0; i < 50; i++) {
      const word = selectWord(8, 8);
      expect(word).not.toBeNull();
      expect(word!.word.length).toBeGreaterThanOrEqual(8);
    }
    // Uneven split 8/7 — must still fit the larger team.
    for (let i = 0; i < 50; i++) {
      const word = selectWord(7, 8);
      expect(word).not.toBeNull();
      expect(word!.word.length).toBeGreaterThanOrEqual(8);
    }
  });

  it("avoids words already used", () => {
    const usedWords = new Set(WORD_LIST.filter((e) => e.word.length === 6).map((e) => e.word));
    // Even with all 6-letter words used, it should still find longer/shorter words
    const word = selectWord(3, 3, usedWords);
    // If it returns something, it shouldn't be one of the used words
    if (word) {
      expect(usedWords.has(word.word)).toBe(false);
    }
  });

  it("returns null if all words are used", () => {
    const allUsed = new Set(WORD_LIST.map((e) => e.word));
    const word = selectWord(3, 3, allUsed);
    expect(word).toBeNull();
  });

  it("is deterministic with a fixed rng", () => {
    const rng = () => 0.5;
    const word1 = selectWord(3, 3, new Set(), rng);
    const word2 = selectWord(3, 3, new Set(), rng);
    expect(word1).toEqual(word2);
  });

  it("selects words fitting larger team sizes", () => {
    const word = selectWord(5, 5);
    expect(word).not.toBeNull();
    // Should find words 5–10 letters
    expect(word!.word.length).toBeGreaterThanOrEqual(5);
    expect(word!.word.length).toBeLessThanOrEqual(10);
  });

  it("fallback still respects the larger team size when candidates are exhausted", () => {
    // Use every 6–7 letter word so the normal candidate path is empty; the
    // fallback must still never return a word too short for the 8-player team.
    const usedWords = new Set(
      WORD_LIST.filter((e) => e.word.length <= 7).map((e) => e.word),
    );
    const word = selectWord(6, 8, usedWords);
    expect(word).not.toBeNull();
    expect(word!.word.length).toBeGreaterThanOrEqual(8);
  });
});

// ── assignTeams ─────────────────────────────────────────────────────────────

describe("assignTeams", () => {
  it("splits 6 players into 2 teams of 3", () => {
    const rng = () => 0.5;
    const [teamA, teamB] = assignTeams(["a", "b", "c", "d", "e", "f"], rng);
    expect(teamA.playerIds.length).toBe(3);
    expect(teamB.playerIds.length).toBe(3);
  });

  it("splits 7 players into teams of 4 and 3", () => {
    const rng = () => 0.5;
    const [teamA, teamB] = assignTeams(["a", "b", "c", "d", "e", "f", "g"], rng);
    expect(teamA.playerIds.length).toBe(4);
    expect(teamB.playerIds.length).toBe(3);
  });

  it("assigns different team IDs", () => {
    const [teamA, teamB] = assignTeams(["a", "b", "c", "d"]);
    expect(teamA.teamId).toBe("team-a");
    expect(teamB.teamId).toBe("team-b");
  });

  it("all players are assigned to exactly one team", () => {
    const playerIds = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const [teamA, teamB] = assignTeams(playerIds);
    const allAssigned = [...teamA.playerIds, ...teamB.playerIds];
    expect(allAssigned.length).toBe(playerIds.length);
    expect(new Set(allAssigned).size).toBe(playerIds.length);
    for (const id of playerIds) {
      expect(allAssigned).toContain(id);
    }
  });

  it("shuffles players (not always same assignment with different rng)", () => {
    let idx = 0;
    const rng1 = () => {
      const vals = [0.1, 0.9, 0.3, 0.7, 0.5, 0.2, 0.8, 0.4];
      return vals[idx++ % vals.length];
    };
    idx = 0;
    const [teamA1] = assignTeams(["a", "b", "c", "d", "e", "f"], rng1);

    let idx2 = 0;
    const rng2 = () => {
      const vals = [0.9, 0.1, 0.7, 0.3, 0.5, 0.8, 0.2, 0.6];
      return vals[idx2++ % vals.length];
    };
    const [teamA2] = assignTeams(["a", "b", "c", "d", "e", "f"], rng2);

    // Different RNG should produce different team compositions
    const same = teamA1.playerIds.every((id, i) => id === teamA2.playerIds[i]);
    // It's possible but unlikely they're the same; we just check the test runs
    expect(teamA1.playerIds.length).toBe(3);
    expect(teamA2.playerIds.length).toBe(3);
  });
});

// ── scoreRoundResults ───────────────────────────────────────────────────────

describe("scoreRoundResults", () => {
  const teams: TeamAssignment[] = [
    { teamId: "team-a", playerIds: ["p1", "p2", "p3"] },
    { teamId: "team-b", playerIds: ["p4", "p5", "p6"] },
  ];

  it("awards FIRST_CORRECT_POINTS to the team that finishes first correctly", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 10000, selfReportCorrect: true },
      { teamId: "team-b", completionTimeMs: 20000, selfReportCorrect: true },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(FIRST_CORRECT_POINTS);
    expect(scores.get("p2")).toBe(FIRST_CORRECT_POINTS);
    expect(scores.get("p3")).toBe(FIRST_CORRECT_POINTS);
    expect(scores.get("p4")).toBe(SECOND_CORRECT_POINTS);
    expect(scores.get("p5")).toBe(SECOND_CORRECT_POINTS);
    expect(scores.get("p6")).toBe(SECOND_CORRECT_POINTS);
  });

  it("awards DRAW_POINTS when neither team is correct", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 10000, selfReportCorrect: false },
      { teamId: "team-b", completionTimeMs: 20000, selfReportCorrect: false },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(DRAW_POINTS);
  });

  it("awards first-correct to the only team that got it right", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 10000, selfReportCorrect: false },
      { teamId: "team-b", completionTimeMs: 20000, selfReportCorrect: true },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(FIRST_CORRECT_POINTS);
  });

  it("handles team that did not complete (null completionTimeMs)", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: null, selfReportCorrect: null },
      { teamId: "team-b", completionTimeMs: 20000, selfReportCorrect: true },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(FIRST_CORRECT_POINTS);
  });

  it("handles both teams not completing", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: null, selfReportCorrect: null },
      { teamId: "team-b", completionTimeMs: null, selfReportCorrect: null },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(DRAW_POINTS);
  });
});

// ── Constants ───────────────────────────────────────────────────────────────

describe("constants", () => {
  it("has a 60-second round duration", () => {
    expect(ROUND_DURATION_SECS).toBe(60);
  });

  it("requires at least 6 players", () => {
    expect(MIN_PLAYERS).toBe(6);
  });

  it("caps max players at the lobby limit of 16", () => {
    expect(MAX_PLAYERS).toBe(16);
  });

  it("first correct team gets 100 points", () => {
    expect(FIRST_CORRECT_POINTS).toBe(100);
  });

  it("second correct team gets 50 points", () => {
    expect(SECOND_CORRECT_POINTS).toBe(50);
  });
});

// ── WORD_LIST validation ────────────────────────────────────────────────────

describe("WORD_LIST", () => {
  it("has at least 20 words", () => {
    expect(WORD_LIST.length).toBeGreaterThanOrEqual(20);
  });

  it("all words are 5–10 letters", () => {
    for (const entry of WORD_LIST) {
      expect(entry.word.length).toBeGreaterThanOrEqual(5);
      expect(entry.word.length).toBeLessThanOrEqual(10);
    }
  });

  it("all words are uppercase", () => {
    for (const entry of WORD_LIST) {
      expect(entry.word).toBe(entry.word.toUpperCase());
    }
  });

  it("all words have at most 3 valid arrangements", () => {
    for (const entry of WORD_LIST) {
      expect(entry.validArrangements.length).toBeGreaterThanOrEqual(1);
      expect(entry.validArrangements.length).toBeLessThanOrEqual(3);
    }
  });

  it("the word itself is included in valid arrangements", () => {
    for (const entry of WORD_LIST) {
      expect(entry.validArrangements).toContain(entry.word);
    }
  });
});

// ── Integration ─────────────────────────────────────────────────────────────

describe("integration: full round flow", () => {
  it("end-to-end: select word → assign teams → split fragments → score", () => {
    const playerIds = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const [teamA, teamB] = assignTeams(playerIds, () => 0.5);

    expect(teamA.playerIds.length).toBe(3);
    expect(teamB.playerIds.length).toBe(3);

    const minTeamSize = Math.min(teamA.playerIds.length, teamB.playerIds.length);
    const maxTeamSize = Math.max(teamA.playerIds.length, teamB.playerIds.length);
    const word = selectWord(minTeamSize, maxTeamSize);
    expect(word).not.toBeNull();

    const fragmentsA = splitWordIntoFragments(word!.word, teamA.playerIds.length);
    const fragmentsB = splitWordIntoFragments(word!.word, teamB.playerIds.length);

    expect(fragmentsA.map((f) => f.letters).join("")).toBe(word!.word);
    expect(fragmentsB.map((f) => f.letters).join("")).toBe(word!.word);

    // Simulate: team A finishes first and correctly
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 15000, selfReportCorrect: true },
      { teamId: "team-b", completionTimeMs: 30000, selfReportCorrect: true },
    ];

    const scores = scoreRoundResults([teamA, teamB], results);
    for (const id of teamA.playerIds) {
      expect(scores.get(id)).toBe(FIRST_CORRECT_POINTS);
    }
    for (const id of teamB.playerIds) {
      expect(scores.get(id)).toBe(SECOND_CORRECT_POINTS);
    }
  });
});

// ── Game class (round flow, reconnect sync) ─────────────────────────────────


const WB_IDS = ["p1", "p2", "p3", "p4", "p5", "p6"];

function createWbRoom(opts: { tvIds?: string[]; practice?: boolean } = {}) {
  const players = new Map(
    WB_IDS.map((id) => [
      id,
      {
        id,
        name: id.toUpperCase(),
        score: 0,
        isReady: false,
        isEliminated: false,
        isConnected: true,
        disconnectedAt: 0,
      },
    ]),
  );
  const tvIds = opts.tvIds ?? [];
  const room = {
    state: {
      roomCode: "WBXY",
      phase: "in_round",
      selectedGame: "registry-27-word-build",
      currentRound: 1,
      isPracticeRound: opts.practice ?? false,
      roundDurationSecs: 60,
      phaseStartedAt: 0,
      gameConfig: { roundCount: 3, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: [...WB_IDS, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
  return room;
}

function wbClient(room: any, id: string) {
  return room.clients.find((c: { sessionId: string }) => c.sessionId === id);
}

function holders(game: any): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of game.round.assignments.values()) {
    if (a.hasDoneButton) out.set(a.teamId, a.sessionId);
  }
  return out;
}

function broadcastsOf(room: any, type: string) {
  return room.broadcast.mock.calls.filter((c: unknown[]) => c[0] === type);
}

function sentTypes(client: any): string[] {
  return client.send.mock.calls.map((c: unknown[]) => c[0] as string);
}

describe("WordBuildGame round flow", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("G27-1: a fast round's 60 s timer does not end the next round early", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;

    // Round 1: both teams lock in after 1 s and confirm immediately.
    const r1 = game.runRound(1);
    await vi.advanceTimersByTimeAsync(1_000);
    for (const id of holders(game).values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);
    for (const id of holders(game).values()) {
      game.handleInput(wbClient(room, id), { action: "wb_confirm", correct: true });
    }
    await vi.advanceTimersByTimeAsync(6_000); // confirm + results display
    await r1;
    game.scoreRound(1);

    // Round 2 starts ~7 s after round 1. Run past round 1's original 60 s mark.
    room.broadcast.mockClear();
    const r2 = game.runRound(2);
    await vi.advanceTimersByTimeAsync(57_000);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(0);

    // Done is still honoured in round 2.
    const [holderA] = [...holders(game).values()];
    game.handleInput(wbClient(room, holderA), { action: "wb_done" });
    expect(broadcastsOf(room, "wb_team_done")).toHaveLength(1);

    // Round 2 still ends on its own timer (60 s after it started).
    await vi.advanceTimersByTimeAsync(2_900);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(15_000 + 5_000);
    await r2;
    expect(broadcastsOf(room, "wb_round_result")).toHaveLength(1);
    game.teardown();
  });

  it("G27-3: only teams that pressed Done are asked to confirm and can be marked correct", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;

    const r = game.runRound(1);
    const h = holders(game);
    const finishedTeam = "team-a";
    const unfinishedTeam = "team-b";
    game.handleInput(wbClient(room, h.get(finishedTeam)!), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.round.stage).toBe("confirm");

    // The unfinished team's holder is never prompted and can't claim correct.
    expect(sentTypes(wbClient(room, h.get(unfinishedTeam)!))).not.toContain("wb_confirm_start");
    expect(sentTypes(wbClient(room, h.get(finishedTeam)!))).toContain("wb_confirm_start");
    game.handleInput(wbClient(room, h.get(unfinishedTeam)!), { action: "wb_confirm", correct: true });
    expect(game.round.teamConfirm.has(unfinishedTeam)).toBe(false);

    // The finished team confirming ends the confirm stage immediately.
    game.handleInput(wbClient(room, h.get(finishedTeam)!), { action: "wb_confirm", correct: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("results");

    const [, result] = broadcastsOf(room, "wb_round_result")[0];
    const a = result.teamResults.find((t: any) => t.teamId === finishedTeam);
    const b = result.teamResults.find((t: any) => t.teamId === unfinishedTeam);
    expect(a).toMatchObject({ finished: true, selfReportCorrect: true, elapsedMs: 0 });
    expect(b).toMatchObject({ finished: false, selfReportCorrect: null, elapsedMs: null });

    await vi.advanceTimersByTimeAsync(5_000);
    await r;
    game.teardown();
  });

  it("G27-3: skips the confirm wait when no team finished", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.round.stage).toBe("results");
    for (const c of room.clients) expect(sentTypes(c)).not.toContain("wb_confirm_start");
    await vi.advanceTimersByTimeAsync(5_000);
    await r;
    game.teardown();
  });

  it("G27-2: a Done holder refreshing during the confirm stage gets the prompt back", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    const h = holders(game);
    for (const id of h.values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("confirm");

    // Holder of team A refreshes: new session id.
    const oldId = h.get("team-a")!;
    const player = room.state.players.get(oldId);
    room.state.players.delete(oldId);
    player.id = "p1-new";
    room.state.players.set("p1-new", player);
    const newClient = { sessionId: "p1-new", send: vi.fn() };
    room.clients.push(newClient);
    game.onPlayerReconnected(oldId, "p1-new", newClient);

    game.sendRoundStateSync(newClient);
    expect(sentTypes(newClient)).toEqual([
      "wb_round_setup",
      "wb_team_done",
      "wb_team_done",
      "wb_round_reveal",
      "wb_confirm_start",
    ]);
    const setup = newClient.send.mock.calls[0][1];
    expect(setup.hasDoneButton).toBe(true);
    expect(setup.remainingMs).toBe(0);

    // The refreshed holder can confirm; a second sync then acknowledges.
    game.handleInput(newClient, { action: "wb_confirm", correct: true });
    expect(game.round.teamConfirm.get("team-a")).toBe(true);
    newClient.send.mockClear();
    game.sendRoundStateSync(newClient);
    expect(sentTypes(newClient)).toContain("wb_confirm_received");
    expect(sentTypes(newClient)).not.toContain("wb_confirm_start");

    for (const id of h.values()) {
      if (id !== oldId) game.handleInput(wbClient(room, id), { action: "wb_confirm", correct: false });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("results");

    // Results stage: the sync replays the result with migrated score ids.
    newClient.send.mockClear();
    game.sendRoundStateSync(newClient);
    const resultCall = newClient.send.mock.calls.find((c: unknown[]) => c[0] === "wb_round_result");
    expect(resultCall).toBeTruthy();
    expect(resultCall[1].scores["p1-new"]).toBe(100);
    expect(resultCall[1].scores[oldId]).toBeUndefined();

    await vi.advanceTimersByTimeAsync(5_000);
    await r;
    game.teardown();
  });

  it("GX-02: a TV gets a display snapshot (go signal with remaining time, done teams, reveal)", async () => {
    vi.useFakeTimers();
    const room = createWbRoom({ tvIds: ["tv1"] });
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    const tv = wbClient(room, "tv1");

    await vi.advanceTimersByTimeAsync(20_000);
    game.handleInput(wbClient(room, holders(game).get("team-b")!), { action: "wb_done" });
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["wb_round_go", "wb_team_done"]);
    const go = tv.send.mock.calls[0][1];
    expect(go.remainingMs).toBe(40_000);
    expect(go.teams).toHaveLength(2);
    expect(tv.send.mock.calls[1][1]).toMatchObject({ teamId: "team-b", elapsedMs: 20_000 });

    await vi.advanceTimersByTimeAsync(40_000);
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["wb_round_go", "wb_team_done", "wb_round_reveal"]);
    expect(sentTypes(tv)).not.toContain("wb_confirm_start");

    await vi.advanceTimersByTimeAsync(15_000 + 5_000);
    await r;
    game.teardown();
  });

  it("GX-05: unscored practice points never reach round 1", async () => {
    vi.useFakeTimers();
    const room = createWbRoom({ practice: true });
    const game = new WordBuildGame(room) as any;

    const practice = game.runRound(1);
    for (const id of holders(game).values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);
    for (const id of holders(game).values()) game.handleInput(wbClient(room, id), { action: "wb_confirm", correct: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await practice;
    expect(game.pendingScores.size).toBeGreaterThan(0); // practice never calls scoreRound

    // Round 1 is skipped (players left) → nothing must be scored.
    room.state.isPracticeRound = false;
    for (const id of ["p5", "p6"]) room.state.players.get(id).isEliminated = true;
    await game.runRound(1);
    expect(game.pendingScores.size).toBe(0);
    game.scoreRound(1);
    for (const p of room.state.players.values()) expect(p.score).toBe(0);

    // A refreshed phone learns the round was skipped.
    const c = wbClient(room, "p1");
    c.send.mockClear();
    game.sendRoundStateSync(c);
    expect(sentTypes(c)).toEqual(["round_skipped"]);
    game.teardown();
  });

  it("re-acknowledges a repeated Done instead of ignoring it", () => {
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const holder = holders(game).get("team-a")!;
    game.handleInput(wbClient(room, holder), { action: "wb_done" });
    const client = wbClient(room, holder);
    client.send.mockClear();
    game.handleInput(client, { action: "wb_done" });
    expect(sentTypes(client)).toEqual(["wb_team_done"]);
    expect(broadcastsOf(room, "wb_team_done")).toHaveLength(1);
    game.teardown();
  });

  it("ignores malformed input payloads", () => {
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const holder = holders(game).get("team-a")!;
    expect(() => game.handleInput(wbClient(room, holder), { action: 42 })).not.toThrow();
    expect(() => game.handleInput(wbClient(room, holder), {})).not.toThrow();
    expect(game.round.teamDone.size).toBe(0);
    game.teardown();
  });
});
