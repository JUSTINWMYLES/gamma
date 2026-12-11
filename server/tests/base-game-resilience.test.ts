/**
 * server/tests/base-game-resilience.test.ts
 *
 * RES-02 / RES-03 (docs/resilience-audit.md): players who come back after a
 * drop sit out until the next round, and a game whose every player is away
 * waits for them instead of playing rounds to an empty room.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseGame } from "../src/games/BaseGame";
import { ROOM_EMPTY_KEEPALIVE_MS } from "../src/config";

class ResilienceTestGame extends BaseGame {
  rounds = 0;
  protected override async runRound(): Promise<void> {
    this.rounds++;
  }
  protected override scoreRound(): void {}
  handleInput(): void {}

  waitNobody(maxMs?: number): Promise<void> {
    return this.waitWhileNobodyConnected(maxMs);
  }
  active(id: string): boolean {
    return this.isPlayerActive(this.room.state.players.get(id));
  }
  blocking(id: string): boolean {
    return this.isPlayerBlockingWait(this.room.state.players.get(id));
  }
  runOneRound(): Promise<void> {
    return (this as unknown as { _runConfiguredRound(a: number, b: number, c: boolean): Promise<void> })
      ._runConfiguredRound(1, 1, true);
  }
}

class FixedTeamsGame extends ResilienceTestGame {
  protected override readmitsReturningPlayers(): boolean {
    return false;
  }
}

function createPlayer(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    isReady: false,
    isConnected: true,
    disconnectedAt: 0,
    isEliminated: false,
    sittingOut: false,
    score: 0,
    ...overrides,
  };
}

function createRoomStub(parked = 0) {
  return {
    state: {
      phase: "scoreboard",
      selectedGame: "registry-20-odd-one-out",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: { roundCount: 1, timeLimitSecs: 60, practiceRoundEnabled: false },
      players: new Map<string, ReturnType<typeof createPlayer>>([
        ["p1", createPlayer("p1")],
        ["p2", createPlayer("p2")],
      ]),
    },
    broadcast: vi.fn(),
    clients: [],
    getParkedPlayerCount: () => parked,
  } as any;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("RES-02: sitting out after coming back", () => {
  it("a sitting-out player is neither active nor blocking a wait", () => {
    const room = createRoomStub();
    const game = new ResilienceTestGame(room);
    room.state.players.get("p2").sittingOut = true;
    expect(game.active("p1")).toBe(true);
    expect(game.active("p2")).toBe(false);
    expect(game.blocking("p2")).toBe(false);
  });

  it("the next round brings them back in", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new ResilienceTestGame(room);
    room.state.players.get("p2").sittingOut = true;

    const done = game.runOneRound();
    await vi.advanceTimersByTimeAsync(0);
    expect(room.state.players.get("p2").sittingOut).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(game.rounds).toBe(1);
  });

  it("games with teams fixed for the whole game keep them out", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new FixedTeamsGame(room);
    room.state.players.get("p2").sittingOut = true;

    const done = game.runOneRound();
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(room.state.players.get("p2").sittingOut).toBe(true);
  });
});

describe("RES-03: nobody connected", () => {
  it("resolves at once while anyone is connected", async () => {
    vi.useFakeTimers();
    const game = new ResilienceTestGame(createRoomStub());
    let resolved = false;
    void game.waitNobody().then(() => (resolved = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(true);
  });

  it("holds the next round until someone comes back", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new ResilienceTestGame(room);
    for (const p of room.state.players.values()) {
      p.isConnected = false;
      p.disconnectedAt = Date.now();
    }

    const done = game.runOneRound();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.rounds).toBe(0);
    expect(room.state.phase).toBe("scoreboard");

    room.state.players.get("p1").isConnected = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(game.rounds).toBe(1);
  });

  it("gives up waiting after the keep-alive window", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new ResilienceTestGame(room);
    for (const p of room.state.players.values()) p.isConnected = false;
    let resolved = false;
    void game.waitNobody().then(() => (resolved = true));
    await vi.advanceTimersByTimeAsync(ROOM_EMPTY_KEEPALIVE_MS - 1_000);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(resolved).toBe(true);
  });

  it("an empty player map counts as away only while dropped players may return", async () => {
    vi.useFakeTimers();
    const bare = createRoomStub(0);
    bare.state.players.clear();
    let bareResolved = false;
    void new ResilienceTestGame(bare).waitNobody().then(() => (bareResolved = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(bareResolved).toBe(true);

    const parked = createRoomStub(2);
    parked.state.players.clear();
    let parkedResolved = false;
    void new ResilienceTestGame(parked).waitNobody().then(() => (parkedResolved = true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(parkedResolved).toBe(false);
  });
});
