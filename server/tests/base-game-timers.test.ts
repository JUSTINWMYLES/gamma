/**
 * Perf regressions: BaseGame helpers must not leave timers behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BaseGame } from "../src/games/BaseGame";

class TestGame extends BaseGame {
  protected override async runRound(): Promise<void> {}
  protected override scoreRound(): void {}
  handleInput(): void {}
}

function createRoomStub(ids: string[]) {
  const players = new Map(
    ids.map((id) => [id, { id, name: id, isReady: false, isConnected: true, isEliminated: false, disconnectedAt: 0 }]),
  );
  return {
    state: {
      phase: "instructions",
      selectedGame: "test",
      phaseStartedAt: 0,
      currentRound: 0,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: { roundCount: 1, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: ids.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

describe("BaseGame timers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waitForAllReady stops its poll AND its timeout when everyone readies early", async () => {
    const room = createRoomStub(["a", "b"]);
    const game = new TestGame(room) as any;
    let done = false;
    const wait = game.waitForAllReady(30_000).then(() => {
      done = true;
    });
    expect(vi.getTimerCount()).toBe(2);

    for (const p of room.state.players.values()) p.isReady = true;
    await vi.advanceTimersByTimeAsync(200);
    await wait;

    expect(done).toBe(true);
    // The 30 s timeout used to stay armed and both handles stayed listed.
    expect(vi.getTimerCount()).toBe(0);
    expect(game._timers).toHaveLength(0);
  });

  it("waitForAllReady clears its poll when it times out", async () => {
    const room = createRoomStub(["a"]);
    const game = new TestGame(room) as any;
    const wait = game.waitForAllReady(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await wait;
    expect(vi.getTimerCount()).toBe(0);
    expect(game._timers).toHaveLength(0);
  });

  it("teardown during waitForAllReady clears everything", () => {
    const room = createRoomStub(["a"]);
    const game = new TestGame(room) as any;
    void game.waitForAllReady(30_000);
    game.teardown();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("send reaches only the addressed client", () => {
    const room = createRoomStub(["a", "b"]);
    const game = new TestGame(room) as any;
    game.send("b", "hello", { x: 1 });
    expect(room.clients[0].send).not.toHaveBeenCalled();
    expect(room.clients[1].send).toHaveBeenCalledWith("hello", { x: 1 });
  });
});
