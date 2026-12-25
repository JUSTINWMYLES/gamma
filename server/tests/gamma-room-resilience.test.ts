/**
 * server/tests/gamma-room-resilience.test.ts
 *
 * Rainy-day coverage (docs/resilience-audit.md):
 *   RES-01  a player dropped mid-game can come back by name + device key
 *   RES-02  …and sits out until the next round, keeping their score
 *   RES-03  a room whose every player dropped mid-game stays open a while
 *   RES-06  "name taken" says why when the name is kept for someone
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { ServerError } from "@colyseus/core";
import { createBareGammaRoom } from "./helpers/gammaRoomHarness";
import { RoomState } from "../src/schema/RoomState";
import { GameConfig } from "../src/schema/GameConfig";
import { RECONNECT_GRACE_MS, ROOM_EMPTY_KEEPALIVE_MS } from "../src/config";

const loadGameMock = vi.hoisted(() => vi.fn());
vi.mock("../src/games/gameLoader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/games/gameLoader")>();
  return { ...actual, loadGame: loadGameMock };
});
beforeEach(() => loadGameMock.mockReset());

const KEY_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

function fakeClient(sessionId: string) {
  return { sessionId, send: vi.fn(), leave: vi.fn() };
}

function fakeClock() {
  const timers: { at: number; fn: () => void; cleared: boolean }[] = [];
  return {
    timers,
    setTimeout: vi.fn((fn: () => void, ms: number) => {
      const t = { at: ms, fn, cleared: false };
      timers.push(t);
      return { clear: () => (t.cleared = true) };
    }),
    setInterval: vi.fn(),
    fire() {
      for (const t of timers.splice(0)) if (!t.cleared) t.fn();
    },
  };
}

function createRoom() {
  const room = createBareGammaRoom();
  const handlers = new Map<string, (client: any, data: unknown) => unknown>();
  const state = new RoomState();
  state.gameConfig = new GameConfig();
  state.roomCode = "TEST";
  room.state = state;
  room.clients = [] as ReturnType<typeof fakeClient>[];
  room.broadcast = vi.fn();
  room.clock = fakeClock();
  // The real accessor reads a Colyseus private field the bare harness lacks.
  Object.defineProperty(room, "autoDispose", { value: true, writable: true });
  room.onMessage = (type: string, cb: (client: any, data: unknown) => unknown) => {
    handlers.set(type, cb);
  };
  room._registerMessages();

  const join = (sessionId: string, name: string, reclaimKey?: string) => {
    const client = fakeClient(sessionId);
    const options = { role: "player", name, reclaimKey };
    room.onAuth(client, options, { headers: {} });
    room.onJoin(client, options);
    room.clients.push(client);
    return client;
  };
  /** Disconnect `sessionId` and run the grace-expiry cleanup, as the timer would. */
  const dropPastGrace = (sessionId: string) => {
    const p = room.state.players.get(sessionId)!;
    p.isConnected = false;
    p.disconnectedAt = Date.now() - RECONNECT_GRACE_MS - 1;
    room.clients = room.clients.filter((c: { sessionId: string }) => c.sessionId !== sessionId);
    room._cleanupExpiredPlayerSlot(sessionId);
  };
  const game = {
    onPlayerDropped: vi.fn(),
    onPlayerReconnected: vi.fn(),
    handleInput: vi.fn(),
    requestRoundStateSync: vi.fn(),
    teardown: vi.fn(),
  };
  return { room, handlers, join, dropPastGrace, game };
}

describe("RES-01 / RES-02: coming back after the reconnect grace", () => {
  it("a player dropped mid-game comes back with their score and sits out", () => {
    const { room, handlers, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    room.state.players.get("p1")!.score = 120;
    room.state.players.get("p1")!.iconEmoji = "🦊";

    dropPastGrace("p1");
    // Games see exactly what they always saw: the slot is gone, once.
    expect(room.state.players.has("p1")).toBe(false);
    expect(game.onPlayerDropped).toHaveBeenCalledTimes(1);
    expect(game.onPlayerDropped).toHaveBeenCalledWith("p1");
    expect(room.state.hostSessionId).toBe("p2");

    // Used to be "Game already in progress" (4004).
    const back = join("p1b", "alex", KEY_A);
    const slot = room.state.players.get("p1b")!;
    expect(slot.name).toBe("Alex");
    expect(slot.score).toBe(120);
    expect(slot.iconEmoji).toBe("🦊");
    expect(slot.isConnected).toBe(true);
    expect(slot.sittingOut).toBe(true);
    expect(game.onPlayerReconnected).not.toHaveBeenCalled();
    expect(room.state.hostSessionId).toBe("p2");

    // Their game input waits for the next round; resync still works.
    const gameInput = handlers.get("game_input")!;
    gameInput(back, { action: "tap" });
    expect(game.handleInput).not.toHaveBeenCalled();
    gameInput(back, { action: "request_round_state" });
    expect(game.requestRoundStateSync).toHaveBeenCalledTimes(1);

    // A second drop + return works the same way.
    dropPastGrace("p1b");
    join("p1c", "Alex", KEY_A);
    expect(room.state.players.get("p1c")!.score).toBe(120);
  });

  it("another device can't take a parked name while the game runs", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p1");

    expect(() => join("evil", "Alex", KEY_B)).toThrow(/already taken/);
    expect(() => join("evil2", "ALEX")).toThrow(/kept for a player who lost connection/);
    expect(room.state.players.size).toBe(1);
  });

  it("between games a parked name is free again, and its owner comes back playing", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    join("p3", "Casey", "cccccccccccccccccccccccc");
    room.state.phase = "in_round";
    room.game = game;
    room.state.players.get("p3")!.score = 50;
    dropPastGrace("p1");
    dropPastGrace("p3");

    room.state.phase = "game_over";
    join("newAlex", "Alex", KEY_B);
    expect(room.state.players.get("newAlex")!.score).toBe(0);

    join("p3b", "Casey", "cccccccccccccccccccccccc");
    expect(room.state.players.get("p3b")!.score).toBe(50);
    expect(room.state.players.get("p3b")!.sittingOut).toBe(false);
  });

  it("slots without a device key are not parked (no takeover by name alone)", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex");
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p1");
    expect(() => join("p1b", "Alex")).toThrow(/Game already in progress/);
  });

  it("a drop in the lobby removes the slot without parking it", () => {
    const { room, join, dropPastGrace } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    dropPastGrace("p1");
    expect(room.getParkedPlayerCount()).toBe(0);
    join("p1b", "Alex", KEY_B);
    expect(room.state.players.get("p1b")!.sittingOut).toBe(false);
  });

  it("fresh players may join at the results screen but not mid-game", () => {
    const { room, join } = createRoom();
    join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    expect(() => join("p2", "Blair", KEY_B)).toThrow(ServerError);
    room.state.phase = "game_over";
    expect(() => join("p2", "Blair", KEY_B)).not.toThrow();
  });

  it("back in the lobby, players who never came back are forgotten", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p1");
    room.state.players.get("p2")!.sittingOut = true;
    room.state.phase = "lobby";
    room._onBackToLobby();
    expect(room.getParkedPlayerCount()).toBe(0);
    expect(room.state.players.get("p2")!.sittingOut).toBe(false);
  });

  it("parked records are bounded", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("host", "Host", KEY_A);
    room.state.phase = "in_round";
    room.game = game;
    for (let i = 0; i < 40; i++) {
      room.state.phase = "lobby";
      join(`p${i}`, `Player${i}`, `key-${String(i).padStart(20, "0")}`);
      room.state.phase = "in_round";
      dropPastGrace(`p${i}`);
    }
    expect(room.getParkedPlayerCount()).toBeLessThanOrEqual(32);
  });
});

describe("RES-03: everyone dropped mid-game", () => {
  it("holds the room open for the keep-alive window, then lets it close", () => {
    const { room, join, game } = createRoom();
    const a = join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    room.game = game;
    room.clients = room.clients.filter((c: unknown) => c !== a);

    room._maybeHoldEmptyRoom();
    expect(room.autoDispose).toBe(false);
    expect(room.clock.setTimeout).toHaveBeenCalledWith(expect.any(Function), ROOM_EMPTY_KEEPALIVE_MS);

    room.clock.fire();
    expect(room.autoDispose).toBe(true);
  });

  it("anyone joining releases the hold", () => {
    const { room, join, game } = createRoom();
    const a = join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    room.game = game;
    room.clients = [];
    room._maybeHoldEmptyRoom();
    expect(room.autoDispose).toBe(false);

    room.onJoin(a, { role: "player", name: "Alex", reclaimKey: KEY_A });
    expect(room.autoDispose).toBe(true);
  });

  it("keeps the room for parked players even once every slot is gone", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p1");
    expect(room.state.players.size).toBe(0);
    room._maybeHoldEmptyRoom();
    expect(room.autoDispose).toBe(false);
  });

  it("an empty lobby closes as before", () => {
    const { room, join } = createRoom();
    const a = join("p1", "Alex", KEY_A);
    room.clients = room.clients.filter((c: unknown) => c !== a);
    room._maybeHoldEmptyRoom();
    expect(room.autoDispose).toBe(true);
  });
});

describe("RES-06: name-taken message", () => {
  it("says the name is kept for a disconnected player", () => {
    const { room, join } = createRoom();
    join("p1", "Alex", KEY_A);
    room.state.players.get("p1")!.isConnected = false;
    room.state.players.get("p1")!.disconnectedAt = Date.now();
    expect(() => join("p2", "Alex", KEY_B)).toThrow(/kept for a player who lost connection/);
  });

  it("is short for a connected player", () => {
    const { join } = createRoom();
    join("p1", "Alex", KEY_A);
    expect(() => join("p2", "Alex", KEY_B)).toThrow(/already taken in this lobby/);
  });
});
