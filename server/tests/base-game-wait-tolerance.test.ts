import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseGame } from "../src/games/BaseGame";
import { ACTIVE_WAIT_TOLERANCE_MS } from "../src/config";

class WaitTestGame extends BaseGame {
  protected override async runRound(): Promise<void> {}
  protected override scoreRound(): void {}
  handleInput(): void {}

  public waitForReady(timeoutMs?: number): Promise<void> {
    return this.waitForAllReady(timeoutMs);
  }
}

function createPlayer(id: string) {
  return {
    id,
    name: id,
    isReady: false,
    isConnected: true,
    disconnectedAt: 0,
    isEliminated: false,
    score: 0,
  };
}

function createRoomStub() {
  return {
    state: {
      phase: "instructions",
      selectedGame: "registry-20-odd-one-out",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
      },
      players: new Map([
        ["p1", createPlayer("p1")],
        ["p2", createPlayer("p2")],
      ]),
    },
    broadcast: vi.fn(),
    clients: [],
  } as any;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("BaseGame wait tolerance", () => {
  it("waitForAllReady stops waiting on players past active wait tolerance", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-05T13:00:00.000Z"));

    const room = createRoomStub();
    const game = new WaitTestGame(room);
    let resolved = false;

    room.state.players.get("p1").isReady = true;

    const waitPromise = game.waitForReady(60_000).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(250);
    expect(resolved).toBe(false);

    const blocker = room.state.players.get("p2");
    blocker.isConnected = false;
    blocker.disconnectedAt = Date.now() - ACTIVE_WAIT_TOLERANCE_MS - 1;

    await vi.advanceTimersByTimeAsync(250);
    expect(resolved).toBe(true);

    await waitPromise;
  });
});
