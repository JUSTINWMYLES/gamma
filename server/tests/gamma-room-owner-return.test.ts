/**
 * server/tests/gamma-room-owner-return.test.ts
 *
 * Coming back after the reconnect grace, part two (docs/resilience-audit.md):
 *   - the room's owner (its first host) gets the host role back at the next
 *     quiet moment: at once between games, otherwise when the game ends;
 *   - the running game is told who came back (`onPlayerReturned`), and points
 *     it gives to the old id still reach the player (`creditPoints`).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { createBareGammaRoom } from "./helpers/gammaRoomHarness";
import { RoomState } from "../src/schema/RoomState";
import { GameConfig } from "../src/schema/GameConfig";
import { RECONNECT_GRACE_MS } from "../src/config";
import { BracketRound, BracketState, Heat } from "../src/schema/BracketState";

const loadGameMock = vi.hoisted(() => vi.fn());
vi.mock("../src/games/gameLoader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/games/gameLoader")>();
  return { ...actual, loadGame: loadGameMock };
});
beforeEach(() => loadGameMock.mockReset());

const KEY_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "bbbbbbbbbbbbbbbbbbbbbbbb";
const KEY_C = "cccccccccccccccccccccccc";

function fakeClient(sessionId: string) {
  return { sessionId, send: vi.fn(), leave: vi.fn() };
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
  room.clock = { setTimeout: vi.fn(() => ({ clear: vi.fn() })), setInterval: vi.fn() };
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
    onPlayerReturned: vi.fn(),
    handleInput: vi.fn(),
    requestRoundStateSync: vi.fn(),
    teardown: vi.fn(),
  };
  return { room, handlers, join, dropPastGrace, game };
}

describe("the room's owner gets the host role back", () => {
  it("at once when they come back to the lobby", () => {
    const { room, join, dropPastGrace } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    expect(room.state.hostSessionId).toBe("p1");

    dropPastGrace("p1");
    expect(room.state.hostSessionId).toBe("p2");

    join("p1b", "Alex", KEY_A);
    expect(room.state.hostSessionId).toBe("p1b");
  });

  it("even under another name, since the device is what counts", () => {
    const { room, join, dropPastGrace } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    dropPastGrace("p1");
    join("p1b", "Alexandra", KEY_A);
    expect(room.state.hostSessionId).toBe("p1b");
  });

  it("not mid-game: the stand-in keeps it until the game ends", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;

    dropPastGrace("p1");
    expect(room.state.hostSessionId).toBe("p2");
    join("p1b", "Alex", KEY_A);
    expect(room.state.hostSessionId).toBe("p2");

    // The game ends: the results screen is the owner's.
    room.state.phase = "game_over";
    room._returnHostToOwner();
    expect(room.state.hostSessionId).toBe("p1b");
  });

  it("when the stand-in sends everyone back to the lobby", () => {
    const { room, handlers, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    const blair = join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p1");
    join("p1b", "Alex", KEY_A);

    handlers.get("end_game_to_lobby")!(blair, {});
    expect(room.state.phase).toBe("lobby");
    expect(room.state.hostSessionId).toBe("p1b");
  });

  it("never to someone else coming back", () => {
    const { room, join, dropPastGrace } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    join("p3", "Casey", KEY_C);
    dropPastGrace("p2");
    join("p2b", "Blair", KEY_B);
    expect(room.state.hostSessionId).toBe("p1");
  });

  it("does nothing for an owner without a device key", () => {
    const { room, join, dropPastGrace } = createRoom();
    join("p1", "Alex");
    join("p2", "Blair", KEY_B);
    dropPastGrace("p1");
    join("p1b", "Alex");
    expect(room.state.hostSessionId).toBe("p2");
  });
});

describe("a player coming back mid-game", () => {
  it("is announced to the game with their old and new id", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;

    dropPastGrace("p2");
    join("p2b", "Blair", KEY_B);
    expect(game.onPlayerReturned).toHaveBeenCalledWith("p2", "p2b");
    expect(room.resolvePlayerId("p2")).toBe("p2b");
    expect(room.resolvePlayerId("p2b")).toBe("p2b");
    expect(room.resolvePlayerId("ghost")).toBeNull();
  });

  it("follows more than one drop", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p2");
    join("p2b", "Blair", KEY_B);
    dropPastGrace("p2b");
    expect(room.resolvePlayerId("p2")).toBeNull();
    join("p2c", "Blair", KEY_B);
    expect(room.resolvePlayerId("p2")).toBe("p2c");
  });

  it("is not announced between games", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p2");
    room.state.phase = "game_over"; // the game instance is still there
    join("p2b", "Blair", KEY_B);
    expect(game.onPlayerReturned).not.toHaveBeenCalled();
    expect(room.resolvePlayerId("p2")).toBe("p2b");
  });

  it("gets points the game gives to their old id, parked or back", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    room.state.players.get("p2")!.score = 10;

    dropPastGrace("p2");
    expect(room.creditPoints("p2", 5)).toBe(true); // parked
    join("p2b", "Blair", KEY_B);
    expect(room.state.players.get("p2b")!.score).toBe(15);
    expect(room.creditPoints("p2", 7)).toBe(true); // back, under a new id
    expect(room.state.players.get("p2b")!.score).toBe(22);
    expect(room.creditPoints("ghost", 3)).toBe(false);
    expect(room.creditPoints("p1", Number.NaN)).toBe(false);
  });

  it("gets back a bracket place not yet played, but not one being played", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    join("p3", "Casey", KEY_C);
    const heat = (id: string, ids: string[], status: Heat["status"]) => {
      const h = new Heat();
      h.id = id;
      h.status = status;
      for (const pid of ids) h.playerIds.push(pid);
      return h;
    };
    const bracket = new BracketState();
    const wave1 = new BracketRound();
    wave1.heats.push(heat("now", ["p2", "p3"], "in_progress"));
    const wave2 = new BracketRound();
    wave2.heats.push(heat("final", ["p1", "p2"], "pending"));
    bracket.rounds.push(wave1, wave2);
    room.state.bracket = bracket;
    room.state.phase = "in_round";
    room.game = game;

    dropPastGrace("p2");
    join("p2b", "Blair", KEY_B);
    expect([...wave1.heats[0]!.playerIds]).toEqual(["p2", "p3"]);
    expect([...wave2.heats[0]!.playerIds]).toEqual(["p1", "p2b"]);
  });

  it("gets points given to their first id after dropping a second time", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p2");
    join("p2b", "Blair", KEY_B);
    dropPastGrace("p2b"); // parked under p2b now
    expect(room.creditPoints("p2", 12)).toBe(true);
    join("p2c", "Blair", KEY_B);
    expect(room.state.players.get("p2c")!.score).toBe(12);
  });

  it("keeps points the game gives while it lets the player go", () => {
    const { room, join, dropPastGrace, game } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    game.onPlayerDropped.mockImplementation((id: string) => room.creditPoints(id, 30));
    dropPastGrace("p2");
    join("p2b", "Blair", KEY_B);
    expect(room.state.players.get("p2b")!.score).toBe(30);
  });

  it("forgets the old ids back in the lobby", () => {
    const { room, handlers, join, dropPastGrace, game } = createRoom();
    const alex = join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    room.state.phase = "in_round";
    room.game = game;
    dropPastGrace("p2");
    join("p2b", "Blair", KEY_B);
    handlers.get("end_game_to_lobby")!(alex, {});
    expect(room.resolvePlayerId("p2")).toBeNull();
  });
});
