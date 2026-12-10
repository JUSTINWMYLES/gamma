import { afterEach, describe, expect, it, vi } from "vitest";
import OddOneOutGame, {
  ACTION_POINTS,
  CORRECT_VOTE_POINTS,
  ODD_SURVIVE_MAX,
  PROMPT_PAIRS,
  SPEED_BONUS_BY_RANK,
} from "../src/games/registry-20-odd-one-out";

function createRoom(ids: string[] = ["p1", "p2", "p3"], tvIds: string[] = []) {
  const players = new Map(
    ids.map((id, i) => [
      id,
      { id, name: `P${i + 1}`, score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 },
    ]),
  );
  const tv = new Set(tvIds);
  return {
    state: {
      roomCode: "OOOTEST",
      phase: "in_round",
      selectedGame: "registry-20-odd-one-out",
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      phaseStartedAt: 0,
      gameConfig: { roundCount: 3, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: [...ids, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => tv,
  } as any;
}

const clientOf = (room: any, id: string) => room.clients.find((c: { sessionId: string }) => c.sessionId === id);
const sentTypes = (room: any, id: string): string[] => clientOf(room, id).send.mock.calls.map((c: unknown[]) => c[0]);
const sentOf = (room: any, id: string, type: string): any[] =>
  clientOf(room, id).send.mock.calls.filter((c: unknown[]) => c[0] === type).map((c: unknown[]) => c[1]);
const lastBroadcast = (room: any, type: string): any => {
  const calls = room.broadcast.mock.calls.filter((c: unknown[]) => c[0] === type);
  return calls.length ? calls[calls.length - 1][1] : undefined;
};

/** Run the round up to the start of observation window 1. */
async function startObservation(game: any, room: any, round = 1) {
  const promise = game.runRound(round);
  await vi.advanceTimersByTimeAsync(200); // prompt delay
  for (const p of room.state.players.values()) p.isReady = true;
  await vi.advanceTimersByTimeAsync(250); // waitForAllReady poll
  const odd = [...game.roundData.oddPlayerIds][0] as string;
  const normals = [...room.state.players.keys()].filter((id: string) => id !== odd);
  return { promise, odd, normals };
}

/** Finish observation window 1 — voting opens when it ends (E). */
async function openVoting() {
  await vi.advanceTimersByTimeAsync(10_000 + 50);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OddOneOutGame", () => {
  it("G20-1: late votes after the reveal are rejected; scoreRound applies the revealed scores", async () => {
    vi.useFakeTimers();
    const room = createRoom();
    const game = new OddOneOutGame(room) as any;
    const { promise, odd, normals } = await startObservation(game, room);
    game.handleInput(clientOf(room, odd), { action: "did_action", window: 1 });

    await openVoting();
    // One normal votes for the other normal (wrong); the other never votes.
    game.handleInput(clientOf(room, normals[0]), { action: "vote", suspectId: normals[1] });
    // Rest of the windows + pauses + final voting window, then the reveal.
    for (const w of [2, 3]) {
      await vi.advanceTimersByTimeAsync(2_000);
      game.handleInput(clientOf(room, odd), { action: "did_action", window: w });
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await vi.advanceTimersByTimeAsync(20_000 + 500);
    const revealed = lastBroadcast(room, "round_result");
    expect(revealed).toBeDefined();
    // Nobody spotted the odd one and they did all 3 windows.
    expect(revealed.scores[odd]).toBe(ODD_SURVIVE_MAX + 3 * ACTION_POINTS);

    // A correct vote arriving during the results display must not count.
    game.handleInput(clientOf(room, normals[1]), { action: "vote", suspectId: odd });
    await vi.advanceTimersByTimeAsync(9_000);
    await promise;
    game.scoreRound(1);
    expect(room.state.players.get(odd).score).toBe(revealed.scores[odd]);
    expect(room.state.players.get(normals[1]).score).toBe(0);
    game.teardown();
  });

  it("G20-2: a resync during the next round's prompt does not replay the previous round's window", async () => {
    vi.useFakeTimers();
    const room = createRoom();
    const game = new OddOneOutGame(room) as any;
    const r1 = await startObservation(game, room, 1);
    await openVoting();
    for (const id of r1.normals) game.handleInput(clientOf(room, id), { action: "vote", suspectId: r1.odd });
    game.handleInput(clientOf(room, r1.odd), { action: "vote", suspectId: r1.normals[0] });
    await vi.advanceTimersByTimeAsync(2_000 + 9_000);
    await r1.promise;

    void game.runRound(2); // prompt phase of round 2 (before any await resolves)
    for (const c of room.clients) c.send.mockClear();
    game.sendRoundStateSync(clientOf(room, "p1"));
    expect(sentTypes(room, "p1")).toEqual(["round_setup", "assign_prompt", "phase_info"]);
    expect(sentOf(room, "p1", "phase_info")[0]).toEqual({ subPhase: "prompt_acknowledge" });
    game.teardown();
  });

  it("G20-3: the prompt resync tells a phone it already acknowledged", async () => {
    vi.useFakeTimers();
    const room = createRoom();
    const game = new OddOneOutGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(200);
    game.handleInput(clientOf(room, "p2"), { action: "acknowledge_prompt" });
    clientOf(room, "p2").send.mockClear();
    game.sendRoundStateSync(clientOf(room, "p2"));
    expect(sentOf(room, "p2", "assign_prompt")[0]).toMatchObject({ acknowledged: true });
    game.teardown();
  });

  it("GX-02: a TV gets the shared observation snapshot (never a role) with the true remaining time", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3"], ["tv"]);
    const game = new OddOneOutGame(room) as any;
    await startObservation(game, room);
    await vi.advanceTimersByTimeAsync(4_000);

    game.sendRoundStateSync(clientOf(room, "tv"));
    const types = sentTypes(room, "tv");
    expect(types).not.toContain("assign_prompt");
    // Window 1: voting hasn't opened yet (E), so no voting_open replay.
    expect(types).toEqual(["round_setup", "window_start", "vote_count_update"]);
    expect(sentOf(room, "tv", "window_start")[0].votingOpen).toBe(false);
    const ws = sentOf(room, "tv", "window_start")[0];
    expect(ws.windowNumber).toBe(1);
    expect(ws.durationMs).toBeLessThanOrEqual(6_000);
    expect(ws.durationMs).toBeGreaterThan(5_000);
    game.teardown();
  });

  it("resync restores a phone's own vote after voting_open", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const game = new OddOneOutGame(room) as any;
    const { odd, normals } = await startObservation(game, room);
    await openVoting();
    game.handleInput(clientOf(room, normals[0]), { action: "vote", suspectId: odd });
    clientOf(room, normals[0]).send.mockClear();
    game.sendRoundStateSync(clientOf(room, normals[0]));
    const types = sentTypes(room, normals[0]);
    expect(types.indexOf("voting_open")).toBeLessThan(types.indexOf("vote_confirmed"));
    expect(sentOf(room, normals[0], "vote_confirmed")[0]).toEqual({ suspectId: odd });
    game.teardown();
  });

  it("GX-08: a refresh during results keeps the revealed points", async () => {
    vi.useFakeTimers();
    const room = createRoom();
    const game = new OddOneOutGame(room) as any;
    const { promise, odd, normals } = await startObservation(game, room);
    await openVoting();
    for (const id of normals) game.handleInput(clientOf(room, id), { action: "vote", suspectId: odd });
    game.handleInput(clientOf(room, odd), { action: "vote", suspectId: normals[0] });
    await vi.advanceTimersByTimeAsync(2_000 + 100);
    const revealed = lastBroadcast(room, "round_result");
    const winner = normals[0];
    const revealedPoints = revealed.scores[winner] as number;
    expect(revealedPoints).toBeGreaterThan(0);

    // GammaRoom migrates the PlayerState, then calls the hook.
    const ps = room.state.players.get(winner);
    room.state.players.delete(winner);
    ps.id = `${winner}-new`;
    room.state.players.set(ps.id, ps);
    game.onPlayerReconnected(winner, ps.id, { sessionId: ps.id });

    await vi.advanceTimersByTimeAsync(9_000);
    await promise;
    game.scoreRound(1);
    expect(ps.score).toBe(revealedPoints);
    game.teardown();
  });

  it("the practice round and a Play Again don't repeat round 1's odd player", async () => {
    vi.useFakeTimers();
    const oddFor = async (room: any, practice: boolean) => {
      room.state.isPracticeRound = practice;
      room.broadcast.mockClear();
      const game = new OddOneOutGame(room) as any;
      void game.runRound(1);
      await vi.advanceTimersByTimeAsync(0);
      const odd = [...game.roundData.oddPlayerIds].join(",");
      game.teardown();
      return odd;
    };
    let practiceDiffers = 0;
    let playAgainDiffers = 0;
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6"];
    for (const code of ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE", "FFFF", "GGGG", "HHHH"]) {
      const room = createRoom(ids);
      room.state.roomCode = code;
      const practice = await oddFor(room, true); // run 1, practice
      // Same game instance numbering: practice + round 1 of one game share a run.
      const sameRun = createRoom(ids);
      sameRun.state.roomCode = code;
      const round1 = await oddFor(sameRun, false); // run 1, round 1
      const nextGame = await oddFor(sameRun, false); // run 2 (Play Again), round 1
      if (practice !== round1) practiceDiffers++;
      if (nextGame !== round1) playAgainDiffers++;
    }
    // With seeds keyed on room code + round number alone, both were 0.
    expect(practiceDiffers).toBeGreaterThan(0);
    expect(playAgainDiffers).toBeGreaterThan(0);
  });

  it("GX-01: malformed inputs are ignored without throwing", async () => {
    vi.useFakeTimers();
    const room = createRoom();
    const game = new OddOneOutGame(room) as any;
    await startObservation(game, room);
    await openVoting();
    expect(() => game.handleInput(clientOf(room, "p1"), { action: "vote", suspectId: { id: "p2" } })).not.toThrow();
    expect(() => game.handleInput(clientOf(room, "p1"), { action: 42 })).not.toThrow();
    expect(() => game.handleInput(clientOf(room, "p1"), { action: "did_action", window: "1" })).not.toThrow();
    expect(() => game.handleInput(clientOf(room, "p1"), { action: "did_action", window: 1.5 })).not.toThrow();
    expect(() => game.handleInput(clientOf(room, "p1"), { action: "vote", suspectId: "__proto__" })).not.toThrow();
    expect(game.roundData.votes.size).toBe(0);
    expect(game.roundData.actionsDone.size).toBe(0);
    game.teardown();
  });
  it("A: every player gets an action — normals share one, the odd one gets the pair's other action", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const game = new OddOneOutGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(200);
    const pair = PROMPT_PAIRS[game.roundData.promptPairIndex];
    expect(pair.normal).not.toBe(pair.odd);
    for (const id of ["p1", "p2", "p3", "p4"]) {
      const msg = sentOf(room, id, "assign_prompt")[0];
      const isOdd = game.roundData.oddPlayerIds.has(id);
      expect(msg.role).toBe(isOdd ? "odd" : "normal");
      expect(msg.prompt).toBe(isOdd ? pair.odd : pair.normal);
      expect(msg.prompt.length).toBeGreaterThan(0);
    }
    // The vote targets go to everyone up front (phones show the list from window 1).
    expect(lastBroadcast(room, "round_setup").players.map((p: { id: string }) => p.id)).toEqual(["p1", "p2", "p3", "p4"]);
    game.teardown();
  });

  it("every prompt pair is two different, non-empty actions of similar length", () => {
    expect(PROMPT_PAIRS.length).toBeGreaterThanOrEqual(12);
    for (const pair of PROMPT_PAIRS) {
      expect(pair.normal.trim()).not.toBe("");
      expect(pair.odd.trim()).not.toBe("");
      expect(pair.normal).not.toBe(pair.odd);
      // B: same card for both roles — keep the texts close in length.
      expect(Math.abs(pair.normal.length - pair.odd.length)).toBeLessThanOrEqual(8);
    }
  });

  it("D: a round with fewer than 3 players is skipped (no free 1-voter win)", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2"]);
    const game = new OddOneOutGame(room) as any;
    await game.runRound(1);
    expect(lastBroadcast(room, "round_skipped").reason).toMatch(/3\+ players/);
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
    expect(room.state.players.get("p2").score).toBe(0);
    game.teardown();
  });

  it("E: voting is locked during window 1 and opens when it ends", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const game = new OddOneOutGame(room) as any;
    const { odd, normals } = await startObservation(game, room);
    expect(lastBroadcast(room, "window_start")).toMatchObject({ windowNumber: 1, votingOpen: false });
    game.handleInput(clientOf(room, normals[0]), { action: "vote", suspectId: odd });
    expect(game.roundData.votes.size).toBe(0);
    expect(lastBroadcast(room, "voting_open")).toBeUndefined();

    await openVoting();
    expect(lastBroadcast(room, "voting_open")).toBeDefined();
    game.handleInput(clientOf(room, normals[0]), { action: "vote", suspectId: odd });
    expect(game.roundData.votes.get(normals[0])).toBe(odd);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(lastBroadcast(room, "window_start")).toMatchObject({ windowNumber: 2, votingOpen: true });
    game.teardown();
  });

  it("B/L: odd players vote too (a decoy) and the anonymous count covers everyone", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const game = new OddOneOutGame(room) as any;
    const { odd, normals } = await startObservation(game, room);
    await openVoting();
    expect(lastBroadcast(room, "voting_open").voterCount).toBe(4);
    game.handleInput(clientOf(room, odd), { action: "vote", suspectId: normals[0] });
    expect(sentOf(room, odd, "vote_confirmed")[0]).toEqual({ suspectId: normals[0] });
    expect(lastBroadcast(room, "vote_count_update")).toEqual({ votesIn: 1, totalVoters: 4 });
    // Can't vote for yourself or twice.
    game.handleInput(clientOf(room, normals[1]), { action: "vote", suspectId: normals[1] });
    game.handleInput(clientOf(room, odd), { action: "vote", suspectId: normals[1] });
    expect(game.roundData.votes.size).toBe(1);
    expect(game.roundData.votes.get(odd)).toBe(normals[0]);
    game.teardown();
  });

  it("C: \"I did it\" only counts for the current window (and the pause right after it)", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const game = new OddOneOutGame(room) as any;
    const { odd } = await startObservation(game, room);
    game.handleInput(clientOf(room, odd), { action: "did_action", window: 2 });
    expect(game.roundData.actionsDone.size).toBe(0);
    game.handleInput(clientOf(room, odd), { action: "did_action", window: 1 });
    expect(sentOf(room, odd, "action_confirmed")[0]).toEqual({ window: 1, done: [1] });

    await openVoting(); // pause after window 1 — still window 1's grace
    game.handleInput(clientOf(room, "p1"), { action: "did_action", window: 1 });
    expect(game.roundData.actionsDone.get("p1")).toEqual(new Set([1]));

    await vi.advanceTimersByTimeAsync(2_000); // window 2
    game.handleInput(clientOf(room, "p2"), { action: "did_action", window: 1 });
    expect(game.roundData.actionsDone.has("p2")).toBe(false);
    game.handleInput(clientOf(room, odd), { action: "did_action", window: 2 });
    expect([...game.roundData.actionsDone.get(odd)]).toEqual([1, 2]);
    game.teardown();
  });

  it("scoring: rank speed bonus, action points, and odd survival scaled by fooled share and windows done", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4", "p5"]);
    const game = new OddOneOutGame(room) as any;
    const { promise, odd, normals } = await startObservation(game, room);
    const [n0, n1, n2, n3] = normals;
    game.handleInput(clientOf(room, odd), { action: "did_action", window: 1 });
    game.handleInput(clientOf(room, n0), { action: "did_action", window: 1 });

    await openVoting();
    game.handleInput(clientOf(room, n0), { action: "vote", suspectId: odd }); // 1st correct
    game.handleInput(clientOf(room, odd), { action: "vote", suspectId: n0 }); // decoy
    await vi.advanceTimersByTimeAsync(2_000 + 1_000); // window 2
    game.handleInput(clientOf(room, odd), { action: "did_action", window: 2 });
    game.handleInput(clientOf(room, n1), { action: "vote", suspectId: odd }); // 2nd correct
    game.handleInput(clientOf(room, n2), { action: "vote", suspectId: n3 }); // wrong
    await vi.advanceTimersByTimeAsync(9_000 + 2_000 + 10_000 + 1_000); // into the final vote
    expect(lastBroadcast(room, "voting_final")).toBeDefined();
    game.handleInput(clientOf(room, n3), { action: "vote", suspectId: odd }); // 3rd correct
    await vi.advanceTimersByTimeAsync(300);

    const res = lastBroadcast(room, "round_result");
    expect(res).toBeDefined();
    expect(res.windowsPlayed).toBe(3);
    expect(res.normalVoterCount).toBe(4);
    expect(res.scores[n0]).toBe(ACTION_POINTS + CORRECT_VOTE_POINTS + SPEED_BONUS_BY_RANK[0]);
    expect(res.scores[n1]).toBe(CORRECT_VOTE_POINTS + SPEED_BONUS_BY_RANK[1]);
    expect(res.scores[n3]).toBe(CORRECT_VOTE_POINTS + SPEED_BONUS_BY_RANK[2]);
    expect(res.scores[n2]).toBe(0);
    // Spotted by 3 of 4 → fooled 1/4; did 2 of 3 windows.
    expect(res.outcomes[odd]).toMatchObject({ role: "odd", spottedBy: 3, windowsDone: 2, votedFor: n0 });
    expect(res.scores[odd]).toBe(2 * ACTION_POINTS + Math.round(ODD_SURVIVE_MAX * (1 / 4) * (2 / 3)));
    expect(res.outcomes[n0]).toMatchObject({ correct: true, speedRank: 1 });
    expect(res.outcomes[n2]).toMatchObject({ correct: false, votedFor: n3 });
    // Per-player accuracy (normal rounds only).
    expect(res.accuracy[n0]).toEqual({ correct: 1, rounds: 1 });
    expect(res.accuracy[n2]).toEqual({ correct: 0, rounds: 1 });
    expect(res.accuracy[odd]).toBeUndefined();
    // F: both roles top out at the same score.
    expect(CORRECT_VOTE_POINTS + SPEED_BONUS_BY_RANK[0]).toBe(ODD_SURVIVE_MAX);

    await vi.advanceTimersByTimeAsync(9_000);
    await promise;
    game.teardown();
  });

  it("an odd one who does nothing earns nothing, even if nobody spots them", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3"]);
    const game = new OddOneOutGame(room) as any;
    const { odd, normals } = await startObservation(game, room);
    await openVoting();
    game.handleInput(clientOf(room, normals[0]), { action: "vote", suspectId: normals[1] });
    game.handleInput(clientOf(room, normals[1]), { action: "vote", suspectId: normals[0] });
    game.handleInput(clientOf(room, odd), { action: "vote", suspectId: normals[0] });
    await vi.advanceTimersByTimeAsync(2_100);
    const res = lastBroadcast(room, "round_result");
    expect(res.windowsPlayed).toBe(1);
    expect(res.scores[odd]).toBe(0);
    game.teardown();
  });

  it("a dropped odd one keeps the correct votes against them", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const game = new OddOneOutGame(room) as any;
    const { odd, normals } = await startObservation(game, room);
    await openVoting();
    game.handleInput(clientOf(room, normals[0]), { action: "vote", suspectId: odd });

    game.onPlayerDropped(odd);
    room.state.players.delete(odd);
    expect(lastBroadcast(room, "vote_count_update")).toEqual({ votesIn: 1, totalVoters: 3 });

    game.handleInput(clientOf(room, normals[1]), { action: "vote", suspectId: odd });
    game.handleInput(clientOf(room, normals[2]), { action: "vote", suspectId: normals[0] });
    await vi.advanceTimersByTimeAsync(2_100);
    const res = lastBroadcast(room, "round_result");
    expect(res.oddPlayerIds).toEqual([odd]);
    expect(res.scores[normals[0]]).toBe(CORRECT_VOTE_POINTS + SPEED_BONUS_BY_RANK[0]);
    expect(res.scores[normals[1]]).toBe(CORRECT_VOTE_POINTS + SPEED_BONUS_BY_RANK[1]);
    expect(res.scores[normals[2]]).toBe(0);
    expect(odd in res.scores).toBe(false);
    expect(res.players.map((p: { id: string }) => p.id)).toContain(odd);
    game.teardown();
  });

  it("a refreshed phone mid-window gets its vote and its confirmed windows back; a reconnect keeps them", async () => {
    vi.useFakeTimers();
    const room = createRoom(["p1", "p2", "p3", "p4"]);
    const game = new OddOneOutGame(room) as any;
    const { odd, normals } = await startObservation(game, room);
    const me = normals[0];
    game.handleInput(clientOf(room, me), { action: "did_action", window: 1 });
    await openVoting();
    await vi.advanceTimersByTimeAsync(2_000); // window 2
    game.handleInput(clientOf(room, me), { action: "did_action", window: 2 });
    game.handleInput(clientOf(room, me), { action: "vote", suspectId: odd });

    // Reconnect under a new session id.
    const ps = room.state.players.get(me);
    room.state.players.delete(me);
    ps.id = `${me}-new`;
    room.state.players.set(ps.id, ps);
    room.clients.push({ sessionId: ps.id, send: vi.fn() });
    game.onPlayerReconnected(me, ps.id, { sessionId: ps.id });

    game.sendRoundStateSync(clientOf(room, ps.id));
    const types = sentTypes(room, ps.id);
    expect(types).toEqual([
      "round_setup",
      "assign_prompt",
      "voting_open",
      "window_start",
      "vote_confirmed",
      "action_confirmed",
      "vote_count_update",
    ]);
    expect(sentOf(room, ps.id, "window_start")[0]).toMatchObject({ windowNumber: 2, votingOpen: true });
    expect(sentOf(room, ps.id, "action_confirmed")[0]).toEqual({ window: 2, done: [1, 2] });
    expect(sentOf(room, ps.id, "vote_confirmed")[0]).toEqual({ suspectId: odd });
    expect(sentOf(room, ps.id, "round_setup")[0].players.map((p: { id: string }) => p.id)).toContain(ps.id);
    game.teardown();
  });
});
