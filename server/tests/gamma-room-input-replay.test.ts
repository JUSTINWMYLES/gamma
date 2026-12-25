/**
 * server/tests/gamma-room-input-replay.test.ts
 *
 * RES-10: game input lost in a dead connection is resent after a reconnect.
 * Clients number their `game_input` (`_seq`); the room applies each number
 * once and, on `input_resume`, says the highest number it has applied.
 */
import { describe, expect, it, vi } from "vitest";
import { createBareGammaRoom } from "./helpers/gammaRoomHarness";
import { RoomState } from "../src/schema/RoomState";
import { GameConfig } from "../src/schema/GameConfig";
import { RECONNECT_GRACE_MS } from "../src/config";

vi.mock("../src/games/gameLoader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/games/gameLoader")>();
  return { ...actual, loadGame: vi.fn() };
});

const KEY_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

type Handler = (client: unknown, data: unknown) => unknown;

function createRoom() {
  const room = createBareGammaRoom();
  const handlers = new Map<string, Handler>();
  const state = new RoomState();
  state.gameConfig = new GameConfig();
  state.roomCode = "TEST";
  room.state = state;
  room.clients = [];
  room.broadcast = vi.fn();
  room.clock = { setTimeout: vi.fn(() => ({ clear: vi.fn() })), setInterval: vi.fn() };
  Object.defineProperty(room, "autoDispose", { value: true, writable: true });
  room.onMessage = (type: string, cb: Handler) => {
    handlers.set(type, cb);
  };
  room._registerMessages();
  const join = (sessionId: string, name: string, reclaimKey?: string) => {
    const client = { sessionId, send: vi.fn(), leave: vi.fn() };
    const options = { role: "player", name, reclaimKey };
    room.onAuth(client, options, { headers: {} });
    room.onJoin(client, options);
    room.clients.push(client);
    return client;
  };
  const game = {
    onPlayerDropped: vi.fn(),
    onPlayerReconnected: vi.fn(),
    handleInput: vi.fn(),
    requestRoundStateSync: vi.fn(),
    teardown: vi.fn(),
  };
  const input = (client: unknown, data: Record<string, unknown>) => handlers.get("game_input")!(client, data);
  const resume = (client: { send: ReturnType<typeof vi.fn> }) => {
    client.send.mockClear();
    handlers.get("input_resume")!(client, {});
    const call = client.send.mock.calls.find(([type]) => type === "input_ack");
    return call ? (call[1] as { seq: number | null }).seq : undefined;
  };
  return { room, join, game, input, resume };
}

describe("RES-10: numbered game input", () => {
  it("is applied once, and the game never sees the number", () => {
    const { room, join, game, input } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    room.game = game;

    input(alex, { action: "vote", target: "p2", _seq: 1 });
    input(alex, { action: "vote", target: "p2", _seq: 1 }); // resent, already applied
    input(alex, { action: "answer", text: "hi", _seq: 2 });
    expect(game.handleInput).toHaveBeenCalledTimes(2);
    expect(game.handleInput.mock.calls[0][1]).toEqual({ action: "vote", target: "p2" });
    expect(game.handleInput.mock.calls[1][1]).toEqual({ action: "answer", text: "hi" });
  });

  it("drops input older than what was applied (a late resend)", () => {
    const { room, join, game, input } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    room.game = game;
    input(alex, { action: "a", _seq: 5 });
    input(alex, { action: "b", _seq: 3 });
    expect(game.handleInput).toHaveBeenCalledTimes(1);
  });

  it("passes un-numbered input and odd numbers through as before", () => {
    const { room, join, game, input } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    room.game = game;
    input(alex, { action: "tap" });
    input(alex, { action: "tap" });
    input(alex, { action: "tap", _seq: "7" });
    input(alex, { action: "tap", _seq: -1 });
    expect(game.handleInput).toHaveBeenCalledTimes(4);
    expect(game.handleInput.mock.calls[2][1]).toEqual({ action: "tap" });
  });

  it("keeps the round-state request out of the numbering", () => {
    const { room, join, game, input, resume } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    room.game = game;
    input(alex, { action: "request_round_state" });
    expect(game.requestRoundStateSync).toHaveBeenCalledTimes(1);
    expect(resume(alex)).toBeNull();
  });
});

describe("RES-10: input_resume", () => {
  it("answers with the highest number applied for this slot", () => {
    const { room, join, game, input, resume } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    expect(resume(alex)).toBeNull(); // a new slot: nothing of ours to resend into it
    room.state.phase = "in_round";
    room.game = game;
    input(alex, { action: "a", _seq: 4 });
    expect(resume(alex)).toBe(4);
  });

  it("keeps the number when the player takes their slot back from a new session", () => {
    const { room, join, game, input, resume } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    input(alex, { action: "a", _seq: 9 });

    const slot = room.state.players.get("p1")!;
    slot.isConnected = false;
    slot.disconnectedAt = Date.now() - 1000;
    const again = join("p1b", "Alex", KEY_A);
    expect(resume(again)).toBe(9);
    input(again, { action: "a", _seq: 9 });
    expect(game.handleInput).toHaveBeenCalledTimes(1);
  });

  it("answers null for a player back from parking, who resends nothing", () => {
    const { room, join, game, input, resume } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    input(alex, { action: "a", _seq: 2 });

    const slot = room.state.players.get("p1")!;
    slot.isConnected = false;
    slot.disconnectedAt = Date.now() - RECONNECT_GRACE_MS - 1;
    room.clients = room.clients.filter((c: { sessionId: string }) => c.sessionId !== "p1");
    room._cleanupExpiredPlayerSlot("p1");

    const back = join("p1b", "Alex", KEY_A);
    expect(resume(back)).toBeNull();
  });

  it("does not answer a display", () => {
    const { room, resume } = createRoom();
    const tv = { sessionId: "tv", send: vi.fn(), leave: vi.fn() };
    room.clients.push(tv);
    expect(resume(tv)).toBeUndefined();
  });
});
