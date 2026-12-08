import { afterEach, describe, expect, it, vi } from "vitest";
import OddOneOutGame from "../src/games/registry-20-odd-one-out";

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

afterEach(() => {
  vi.useRealTimers();
});

describe("OddOneOutGame", () => {
  it("G20-1: late votes after the reveal are rejected; scoreRound applies the revealed scores", async () => {
    vi.useFakeTimers();
    const room = createRoom();
    const game = new OddOneOutGame(room) as any;
    const { promise, odd, normals } = await startObservation(game, room);

    // One normal votes for the other normal (wrong); the other never votes.
    game.handleInput(clientOf(room, normals[0]), { action: "vote", suspectId: normals[1] });
    // 3 windows + 2 pauses + final voting window, then the reveal.
    await vi.advanceTimersByTimeAsync(3 * 10_000 + 2 * 2_000 + 20_000 + 500);
    const revealed = lastBroadcast(room, "round_result");
    expect(revealed).toBeDefined();
    expect(revealed.scores[odd]).toBe(60); // 1 wrong vote + 1 non-voter

    // A correct vote arriving during the results display must not count.
    game.handleInput(clientOf(room, normals[1]), { action: "vote", suspectId: odd });
    await vi.advanceTimersByTimeAsync(7_000);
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
    for (const id of r1.normals) game.handleInput(clientOf(room, id), { action: "vote", suspectId: r1.odd });
    await vi.advanceTimersByTimeAsync(10_000 + 7_000);
    await r1.promise;

    void game.runRound(2); // prompt phase of round 2 (before any await resolves)
    for (const c of room.clients) c.send.mockClear();
    game.sendRoundStateSync(clientOf(room, "p1"));
    expect(sentTypes(room, "p1")).toEqual(["assign_prompt", "phase_info"]);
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
    expect(types).toEqual(["voting_open", "window_start", "vote_count_update"]);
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
    for (const id of normals) game.handleInput(clientOf(room, id), { action: "vote", suspectId: odd });
    await vi.advanceTimersByTimeAsync(10_000 + 100);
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

    await vi.advanceTimersByTimeAsync(7_000);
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
    expect(() => game.handleInput(clientOf(room, "p1"), { action: "vote", suspectId: { id: "p2" } })).not.toThrow();
    expect(() => game.handleInput(clientOf(room, "p1"), { action: 42 })).not.toThrow();
    expect(game.roundData.votes.size).toBe(0);
    game.teardown();
  });
});
