/**
 * server/tests/gamma-room-display-sync.test.ts
 *
 * GX-02: a TV that joins mid-round is pushed the round state twice (the
 * second covers a slow first load). The earlier push is marked `moreToCome`,
 * so a game can leave bulky extras (Audio Overlay's dub backlog) to the last.
 */
import { describe, expect, it, vi } from "vitest";
import { createBareGammaRoom } from "./helpers/gammaRoomHarness";
import { RoomState } from "../src/schema/RoomState";
import { GameConfig } from "../src/schema/GameConfig";

vi.mock("../src/games/gameLoader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/games/gameLoader")>();
  return { ...actual, loadGame: vi.fn() };
});

describe("Round-state pushes to a TV joining mid-round", () => {
  it("are two, and only the last is final", () => {
    const room = createBareGammaRoom();
    const state = new RoomState();
    state.gameConfig = new GameConfig();
    state.roomCode = "TEST";
    room.state = state;
    room.clients = [];
    room.broadcast = vi.fn();
    const timers: (() => void)[] = [];
    room.clock = {
      setTimeout: vi.fn((fn: () => void) => {
        timers.push(fn);
        return { clear: vi.fn() };
      }),
      setInterval: vi.fn(),
    };
    Object.defineProperty(room, "autoDispose", { value: true, writable: true });
    const game = { sendRoundStateSync: vi.fn(), requestRoundStateSync: vi.fn(), teardown: vi.fn() };
    room.game = game;
    state.phase = "in_round";

    const tv = { sessionId: "tv", send: vi.fn(), leave: vi.fn() };
    const options = { role: "view_screen" };
    room.onAuth(tv, options, { headers: {} });
    room.onJoin(tv, options);
    room.clients.push(tv);

    for (const fire of timers.splice(0)) fire();
    const pushes = game.requestRoundStateSync.mock.calls.filter(([c]) => c === tv);
    expect(pushes.map(([, opts]) => opts)).toEqual([{ moreToCome: true }, { moreToCome: false }]);
  });
});
