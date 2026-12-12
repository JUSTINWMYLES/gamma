/**
 * server/tests/gamma-room-rainy-day.test.ts
 *
 * End-to-end over a real Colyseus server and colyseus.js clients, with the
 * reconnect grace cut to 1 s (docs/resilience-audit.md):
 *   RES-04  every client hears a heartbeat ("hb") so it can spot a dead socket
 *   RES-01  a player whose phone was away past the grace comes back mid-game
 *   RES-03  a room whose every player dropped mid-game is still there for them
 */
import { vi } from "vitest";

vi.hoisted(() => {
  process.env.RECONNECT_GRACE_SECONDS = "1";
  process.env.ACTIVE_WAIT_TOLERANCE_SECONDS = "1";
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { matchMaker, Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Client, type Room } from "colyseus.js";
import { GammaRoom } from "../src/rooms/GammaRoom";
import { HEARTBEAT_INTERVAL_MS } from "../src/config";

// Ports 2700-2799 are free for this suite on shared dev machines.
const PORT = 2700 + Math.floor(Math.random() * 100);
let server: Server;
const client = new Client(`ws://localhost:${PORT}`);

const KEY_A = "device-key-avery-0001";
const KEY_B = "device-key-blake-0002";

beforeAll(async () => {
  server = new Server({
    transport: new WebSocketTransport(),
    greet: false,
    gracefullyShutdown: false,
  });
  server.define("gamma_room", GammaRoom);
  await server.listen(PORT);
});

afterAll(async () => {
  await server.gracefullyShutdown(false).catch(() => {});
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | null | false, what: string, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(25);
  }
}

function serverRoom(roomId: string): GammaRoom | undefined {
  return matchMaker.getRoomById(roomId) as GammaRoom | undefined;
}

function quiet(r: Room): Room {
  r.onMessage("*", () => {});
  return r;
}

describe("rainy day over a real socket", () => {
  it("sends a heartbeat to every client", async () => {
    const host = quiet(await client.create("gamma_room", { role: "player", name: "Avery", reclaimKey: KEY_A }));
    let beats = 0;
    host.onMessage("hb", () => beats++);
    await until(() => beats > 0, "a heartbeat", HEARTBEAT_INTERVAL_MS + 3000);
    await host.leave(true);
  }, 15_000);

  it("a player away past the grace comes back mid-game, and an empty room waits for them", async () => {
    const host = quiet(await client.create("gamma_room", { role: "player", name: "Avery", reclaimKey: KEY_A }));
    const roomId = host.roomId;
    const guest = quiet(await client.joinById(roomId, { role: "player", name: "Blake", reclaimKey: KEY_B }));
    await until(() => serverRoom(roomId)?.state.players.size === 2, "both players in");

    const room = serverRoom(roomId)!;
    room.state.phase = "in_round"; // a game is running
    room.state.players.get(guest.sessionId)!.score = 77;

    // Blake's phone goes away without saying goodbye (tab killed, Wi-Fi gone).
    await guest.leave(false);
    await until(() => room.getParkedPlayerCount() === 1 && room.state.players.size === 1, "Blake parked", 10_000);

    // Blake comes back by name + device key: no "Game already in progress".
    const back = quiet(await client.joinById(roomId, { role: "player", name: "Blake", reclaimKey: KEY_B }));
    const slot = await until(() => room.state.players.get(back.sessionId), "Blake's slot");
    expect(slot.score).toBe(77);
    expect(slot.sittingOut).toBe(true);
    await until(() => (back.state as { players?: Map<string, unknown> }).players?.size === 2, "client state");

    // Now the whole venue's Wi-Fi drops.
    await back.leave(false);
    await host.leave(false);
    await until(() => room.clients.length === 0, "everyone gone");
    await wait(4000); // well past the 1 s grace and Colyseus' 1 s auto-dispose
    expect(serverRoom(roomId)).toBeDefined();
    expect(room.autoDispose).toBe(false);

    // …and comes back.
    const hostBack = quiet(await client.joinById(roomId, { role: "player", name: "Avery", reclaimKey: KEY_A }));
    await until(() => room.state.players.get(hostBack.sessionId), "Avery back");
    expect(room.autoDispose).toBe(true);
    await hostBack.leave(true);
  }, 40_000);
});

describe("RES-10: input lost in a dead connection, over a real socket", () => {
  it("after a reconnect, the room says what it applied and drops a repeat", async () => {
    const host = quiet(await client.create("gamma_room", { role: "player", name: "Avery", reclaimKey: KEY_A }));
    const roomId = host.roomId;
    const guest = quiet(await client.joinById(roomId, { role: "player", name: "Blake", reclaimKey: KEY_B }));
    const room = await until(() => serverRoom(roomId)?.state.players.size === 2 && serverRoom(roomId), "both players in");
    const applied: unknown[] = [];
    (room as unknown as { game: unknown }).game = {
      handleInput: (_c: unknown, data: unknown) => applied.push(data),
      requestRoundStateSync: () => {},
      teardown: () => {},
    };
    room.state.phase = "in_round";

    host.send("game_input", { action: "first", _seq: 1 });
    await until(() => applied.length === 1, "first input applied");

    // The phone loses its connection (not a goodbye) and comes back.
    const token = host.reconnectionToken;
    await host.leave(false);
    await until(() => room.state.players.get(host.sessionId)?.isConnected === false, "slot waiting");
    const back = quiet(await client.reconnect(token));
    expect(back.sessionId).toBe(host.sessionId);

    let ack: unknown;
    back.onMessage("input_ack", (payload) => (ack = payload));
    back.send("input_resume", {});
    await until(() => ack !== undefined, "input_ack");
    expect(ack).toEqual({ seq: 1 });

    // A resend of what did arrive is dropped; what didn't is applied once.
    back.send("game_input", { action: "first", _seq: 1 });
    back.send("game_input", { action: "second", _seq: 2 });
    back.send("game_input", { action: "second", _seq: 2 });
    await until(() => applied.length >= 2, "second input applied");
    await wait(200);
    expect(applied).toEqual([{ action: "first" }, { action: "second" }]);

    room.state.phase = "lobby";
    (room as unknown as { game: unknown }).game = null;
    await Promise.all([back.leave(true), guest.leave(true)]);
  }, 20_000);
});
