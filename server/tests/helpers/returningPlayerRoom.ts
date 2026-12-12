/**
 * server/tests/helpers/returningPlayerRoom.ts
 *
 * A GammaRoom (no Colyseus runtime) for testing a game with a player who
 * drops out past the reconnect grace and comes back (RES-01 / RES-02): the
 * real parking, return (`onPlayerReturned`, bracket id rewrite) and the
 * `game_input` handler that ignores a sitting-out player.
 */
import { vi } from "vitest";
import { createBareGammaRoom } from "./gammaRoomHarness";
import { RoomState } from "../../src/schema/RoomState";
import { GameConfig } from "../../src/schema/GameConfig";
import { RECONNECT_GRACE_MS } from "../../src/config";

export interface SentMessage {
  type: string;
  payload: any;
}

export interface FakeClient {
  sessionId: string;
  sent: SentMessage[];
  send(type: string, payload: unknown): void;
  leave: ReturnType<typeof vi.fn>;
}

function fakeClient(sessionId: string): FakeClient {
  const client: FakeClient = {
    sessionId,
    sent: [],
    send(type: string, payload: unknown) {
      client.sent.push({ type, payload });
    },
    leave: vi.fn(),
  };
  return client;
}

/** A device key per name, so the same name comes back from the same device. */
function deviceKey(name: string): string {
  return `device_${name}`.padEnd(24, "0");
}

export function createReturningPlayerRoom(roomCode = "BACK") {
  const room = createBareGammaRoom();
  const handlers = new Map<string, (client: unknown, data: unknown) => unknown>();
  const state = new RoomState();
  state.gameConfig = new GameConfig();
  state.roomCode = roomCode;
  room.state = state;
  room.clients = [] as FakeClient[];
  room.broadcast = vi.fn((type: string, payload: unknown) => {
    for (const c of room.clients as FakeClient[]) c.send(type, payload);
  });
  room.clock = { setTimeout: vi.fn(() => ({ clear: vi.fn() })), setInterval: vi.fn() };
  Object.defineProperty(room, "autoDispose", { value: true, writable: true });
  room.onMessage = (type: string, cb: (client: unknown, data: unknown) => unknown) => {
    handlers.set(type, cb);
  };
  room._registerMessages();

  /** Join (or come back) with `name` from that name's device. */
  const join = (sessionId: string, name: string): FakeClient => {
    const client = fakeClient(sessionId);
    const options = { role: "player", name, reclaimKey: deviceKey(name) };
    room.onAuth(client, options, { headers: {} });
    room.onJoin(client, options);
    room.clients.push(client);
    return client;
  };

  /** The phone goes away for longer than the reconnect grace (the slot is parked). */
  const dropPastGrace = (sessionId: string): void => {
    const player = room.state.players.get(sessionId);
    player.isConnected = false;
    player.disconnectedAt = Date.now() - RECONNECT_GRACE_MS - 1;
    room.clients = (room.clients as FakeClient[]).filter((c) => c.sessionId !== sessionId);
    room._cleanupExpiredPlayerSlot(sessionId);
  };

  const client = (sessionId: string): FakeClient => {
    const found = (room.clients as FakeClient[]).find((c) => c.sessionId === sessionId);
    if (!found) throw new Error(`no client ${sessionId}`);
    return found;
  };

  /** A `game_input` from the phone, through the room's handler. */
  const input = (sessionId: string, data: Record<string, unknown>): void => {
    handlers.get("game_input")!(client(sessionId), data);
  };

  /** Hand the room a game instance, as GammaRoom does when the host presses Start. */
  const startGame = <T extends { handleInput: unknown }>(game: T): T => {
    room.game = game;
    room.state.phase = "game_loading";
    return game;
  };

  return { room, state: room.state as RoomState, join, dropPastGrace, client, input, startGame };
}
