/**
 * Room hand-off (INF-10), end to end in one process: a real Colyseus server,
 * real WebSocket clients (two phones and a TV), and a room moved with
 * GammaRoom.tryHandoff. Production moves rooms to another process through
 * Redis; here the hand-off may target the same process
 * (GammaRoom.handoffAllowSameProcess), which exercises everything else — the
 * snapshot, the new room, the code re-pointing, `room_moved`, the old room
 * closing and players reclaiming their slots.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { matchMaker, Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Client, type Room } from "colyseus.js";
import { GammaRoom } from "../src/rooms/GammaRoom";
import { newHandoffToken } from "../src/rooms/roomHandoff";

const PORT = 29_000 + Math.floor(Math.random() * 500);
let server: Server;
const client = new Client(`ws://localhost:${PORT}`);

const KEY_A = "device-key-avery-0001";
const KEY_B = "device-key-blake-0002";

beforeAll(async () => {
  GammaRoom.handoffAllowSameProcess = true;
  server = new Server({
    transport: new WebSocketTransport(),
    greet: false,
    gracefullyShutdown: false,
    selectProcessIdToCreateRoom: async () => matchMaker.processId,
  });
  server.define("gamma_room", GammaRoom);
  await server.listen(PORT);
});

afterAll(async () => {
  GammaRoom.handoffAllowSameProcess = false;
  await server.gracefullyShutdown(false).catch(() => {});
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | null | false, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(25);
  }
}

function serverRoom(roomId: string): GammaRoom {
  const room = matchMaker.getRoomById(roomId) as GammaRoom | undefined;
  if (!room) throw new Error(`room ${roomId} is not on this process`);
  return room;
}

/** What the app does on `room_moved`: leave, look the code up again, rejoin. */
async function follow(code: string, options: Record<string, unknown>): Promise<Room> {
  const roomId = await matchMaker.presence.get(GammaRoom.roomCodeKey(code));
  return client.joinById(String(roomId), options);
}

interface Party {
  host: Room;
  guest: Room;
  tv: Room;
  code: string;
  moved: Map<Room, { roomId: string; interrupted: boolean }>;
}

async function party(): Promise<Party> {
  const host: Room = await client.create("gamma_room", { role: "player", name: "Avery", reclaimKey: KEY_A });
  await until(() => host.state?.roomCode, "room code");
  const code = host.state.roomCode as string;
  const guest = await client.joinById(host.roomId, { role: "player", name: "Blake", reclaimKey: KEY_B });
  const tv = await client.joinById(host.roomId, { role: "view_screen" });
  const moved = new Map<Room, { roomId: string; interrupted: boolean }>();
  for (const r of [host, guest, tv]) {
    r.onMessage("room_moved", (payload) => moved.set(r, payload));
    r.onMessage("*", () => {});
  }
  await until(() => serverRoom(host.roomId).state.players.size === 2 && serverRoom(host.roomId).state.viewScreenConnected, "everyone in");
  return { host, guest, tv, code, moved };
}

describe("GammaRoom hand-off", () => {
  it("moves a lobby with its code, host, settings and scores; players reclaim their slots", async () => {
    const { host, guest, tv, code, moved } = await party();
    const oldId = host.roomId;

    host.send("select_game", { gameId: "registry-03-tap-speed" });
    await until(() => serverRoom(oldId).state.selectedGame === "registry-03-tap-speed", "game selected");
    await wait(200); // let the game's defaults load
    host.send("update_config", { roundCount: 2 });
    await until(() => serverRoom(oldId).state.gameConfig.roundCount === 2, "config");
    const old = serverRoom(oldId);
    old.state.players.get(guest.sessionId)!.score = 42;
    old.state.locationMode = "same";
    old.state.setupStep = 3;

    expect(await old.tryHandoff({ force: false })).toBe("moved");

    // Everyone hears about it…
    await until(() => moved.size === 3, "room_moved for all three");
    const target = moved.get(host)!;
    expect(target.interrupted).toBe(false);
    expect(target.roomId).not.toBe(oldId);

    // …the code now points at the new room, which waits for its players.
    expect(await matchMaker.presence.get(GammaRoom.roomCodeKey(code))).toBe(target.roomId);
    const fresh = serverRoom(target.roomId);
    expect(fresh.state.roomCode).toBe(code);
    expect(fresh.state.phase).toBe("lobby");
    expect([...fresh.state.players.values()].map((p) => [p.name, p.isConnected])).toEqual([
      ["Avery", false],
      ["Blake", false],
    ]);

    // Someone else can't take a waiting slot by name.
    await expect(follow(code, { role: "player", name: "Blake", reclaimKey: "someone-elses-key-999" }))
      .rejects.toThrow(/already taken/);

    // The old room closes; clients follow by code, as the app does.
    await Promise.all([host.leave(), guest.leave(), tv.leave()]);
    const host2 = await follow(code, { role: "player", name: "Avery", reclaimKey: KEY_A });
    const guest2 = await follow(code, { role: "player", name: "Blake", reclaimKey: KEY_B });
    const tv2 = await follow(code, { role: "view_screen" });
    await until(() => !matchMaker.getRoomById(oldId), "old room disposed");

    const st = fresh.state;
    expect(host2.roomId).toBe(target.roomId);
    expect(st.hostSessionId).toBe(host2.sessionId);
    expect(st.players.get(host2.sessionId)?.isConnected).toBe(true);
    expect(st.players.get(guest2.sessionId)?.score).toBe(42);
    expect(st.selectedGame).toBe("registry-03-tap-speed");
    expect(st.gameConfig.roundCount).toBe(2);
    expect(st.locationMode).toBe("same");
    expect(st.setupStep).toBe(3);
    expect(st.viewScreenConnected).toBe(true);

    // The host still runs the room.
    host2.send("update_config", { roundCount: 3 });
    await until(() => st.gameConfig.roundCount === 3, "host config after the move");

    await Promise.all([host2.leave(), guest2.leave(), tv2.leave()]);
  });

  it("waits for a game in progress, and ends it only when forced", async () => {
    const { host, guest, tv, code, moved } = await party();
    const old = serverRoom(host.roomId);
    old.state.phase = "in_round"; // a game is running
    old.state.players.get(host.sessionId)!.score = 7;

    expect(await old.tryHandoff({ force: false })).toBe("waiting");
    expect(moved.size).toBe(0);

    expect(await old.tryHandoff({ force: true })).toBe("moved");
    await until(() => moved.size === 3, "room_moved");
    expect(moved.get(guest)!.interrupted).toBe(true);
    const fresh = serverRoom(moved.get(host)!.roomId);
    expect(fresh.state.phase).toBe("lobby");
    expect([...fresh.state.players.values()].find((p) => p.name === "Avery")?.score).toBe(7);
    expect(fresh.state.roomCode).toBe(code);

    await Promise.all([host.leave(), guest.leave(), tv.leave()]);
  });

  it("lets a results screen settle, then moves it as results", async () => {
    const { host, guest, tv, moved } = await party();
    const old = serverRoom(host.roomId);
    old.state.phase = "game_over";
    old.state.players.get(host.sessionId)!.score = 30;

    expect(await old.tryHandoff({ force: false })).toBe("waiting");
    // Pretend the results have been up for a while.
    (old as unknown as { _handoffPhaseSeen: { phase: string; since: number } })._handoffPhaseSeen.since -= 10_000;
    expect(await old.tryHandoff({ force: false })).toBe("moved");
    await until(() => moved.size === 3, "room_moved");
    const fresh = serverRoom(moved.get(host)!.roomId);
    expect(fresh.state.phase).toBe("game_over");

    // Play Again works on the moved room (no game instance there).
    await Promise.all([host.leave(), guest.leave(), tv.leave()]);
    const host2 = await follow(fresh.state.roomCode, { role: "player", name: "Avery", reclaimKey: KEY_A });
    host2.send("play_again", {});
    await until(() => fresh.state.phase === "lobby", "back to the lobby");
    await host2.leave();
  });

  it("carries players who dropped out of the game; the owner comes back as host", async () => {
    const { host, guest, tv, moved } = await party();
    const old = serverRoom(host.roomId);
    const internals = old as unknown as {
      _cleanupExpiredPlayerSlot(id: string): void;
      _handoffPhaseSeen: { phase: string; since: number };
    };

    // Avery (who made the room) drops out mid-game for longer than the grace.
    old.state.phase = "in_round";
    const avery = old.state.players.get(host.sessionId)!;
    avery.score = 70;
    avery.isConnected = false;
    avery.disconnectedAt = Date.now() - 60_000;
    internals._cleanupExpiredPlayerSlot(host.sessionId);
    expect(old.state.players.has(host.sessionId)).toBe(false);
    expect(old.state.hostSessionId).toBe(guest.sessionId);

    // The game ends and the room moves from the results screen.
    old.state.phase = "game_over";
    expect(await old.tryHandoff({ force: false })).toBe("waiting");
    internals._handoffPhaseSeen.since -= 10_000;
    expect(await old.tryHandoff({ force: false })).toBe("moved");
    await until(() => moved.size === 3, "room_moved");
    const fresh = serverRoom(moved.get(guest)!.roomId);
    expect(fresh.getParkedPlayerCount()).toBe(1);

    await Promise.all([host.leave(), guest.leave(), tv.leave()]);
    const blake = await follow(fresh.state.roomCode, { role: "player", name: "Blake", reclaimKey: KEY_B });
    await until(() => fresh.state.hostSessionId === blake.sessionId, "Blake keeps host meanwhile");

    // Avery comes back to the moved room: their score, and the host role.
    const avery2 = await follow(fresh.state.roomCode, { role: "player", name: "Avery", reclaimKey: KEY_A });
    await until(() => fresh.state.players.get(avery2.sessionId), "Avery back");
    expect(fresh.state.players.get(avery2.sessionId)!.score).toBe(70);
    expect(fresh.state.hostSessionId).toBe(avery2.sessionId);
    expect(fresh.getParkedPlayerCount()).toBe(0);
    await Promise.all([blake.leave(), avery2.leave()]);
  });

  it("refuses a hand-off a client tries to forge", async () => {
    await expect(client.create("gamma_room", { handoff: newHandoffToken() })).rejects.toThrow(/hand-off/);
    await expect(client.create("gamma_room", { handoff: "x" })).rejects.toThrow(/hand-off/);
  });
});
