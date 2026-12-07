/**
 * GX-03: round-state requests that arrive while a new round is being set up
 * (countdown + 500 ms mount grace) must be answered with the NEW round's
 * state, not replay the previous round.
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { BaseGame } from "../src/games/BaseGame";
import { RoomState } from "../src/schema/RoomState";
import { GameConfig } from "../src/schema/GameConfig";

class ProbeGame extends BaseGame {
  roundLabel = "none";
  synced: string[] = [];
  protected async runRound(round: number): Promise<void> {
    this.roundLabel = `round-${round}`; // per-round reset happens synchronously
    await this.delay(1000);
  }
  protected scoreRound(): void {}
  handleInput(): void {}
  sendRoundStateSync(client: { sessionId: string }): void {
    this.synced.push(`${client.sessionId}:${this.roundLabel}`);
  }
}

function makeRoom() {
  const state = new RoomState();
  state.gameConfig = new GameConfig();
  state.gameConfig.roundCount = 2;
  const client = { sessionId: "p1", send: vi.fn() };
  return { state, clients: [client], broadcast: vi.fn() } as any;
}

afterEach(() => { vi.useRealTimers(); });

describe("BaseGame.requestRoundStateSync (GX-03)", () => {
  it("holds requests made during countdown and answers once runRound has started", async () => {
    vi.useFakeTimers();
    const room = makeRoom();
    const game = new ProbeGame(room);
    void game.start();

    await vi.advanceTimersByTimeAsync(10);
    // Round 1 countdown: nothing set up yet.
    game.requestRoundStateSync(room.clients[0]);
    expect(game.synced).toEqual([]);

    await vi.advanceTimersByTimeAsync(3000 + 500 + 10);
    expect(game.synced).toEqual(["p1:round-1"]);

    // Mid-round requests are answered immediately.
    game.requestRoundStateSync(room.clients[0]);
    expect(game.synced).toEqual(["p1:round-1", "p1:round-1"]);

    // Round 2 countdown: the held request must see round 2, not round 1.
    await vi.advanceTimersByTimeAsync(1000 + 4000 + 100);
    game.requestRoundStateSync(room.clients[0]);
    expect(game.synced.at(-1)).toBe("p1:round-1");
    expect(game.synced).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3000 + 500 + 10);
    expect(game.synced.at(-1)).toBe("p1:round-2");

    // teardown clears pending timers, so start() never settles — by design.
    game.teardown();
    const before = game.synced.length;
    game.requestRoundStateSync(room.clients[0]);
    expect(game.synced).toHaveLength(before);
  });
});
