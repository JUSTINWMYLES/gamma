/**
 * Room hand-off between two real server processes over Redis (INF-10,
 * ADR-009). gamma-room-handoff.test.ts covers the room logic in one process;
 * this covers what only shows up across processes: the shared room directory,
 * creating the new room on the other process over Redis pub/sub, each
 * process's public address in seat reservations, the draining flag, and a
 * SIGTERM that drains and exits.
 *
 * Needs the built server and a throwaway Redis; `make test-multipod` sets up
 * both. By hand (the test FLUSHES the database in the URL):
 *
 *   npm run build --workspace=server
 *   docker run --rm -d -p 6379:6379 redis:7-alpine
 *   GAMMA_MULTIPOD_REDIS_URL=redis://localhost:6379/0 npm run test:multipod --workspace=server
 *
 * Skipped when GAMMA_MULTIPOD_REDIS_URL is unset. CI runs it in ci.yml
 * ("Multi-pod hand-off"). Server logs go to test-results/multipod/.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, type WriteStream } from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, type Room } from "colyseus.js";

const REDIS_URL = process.env.GAMMA_MULTIPOD_REDIS_URL ?? "";
// CI sets this so a missing Redis URL fails the job instead of skipping it.
if (process.env.GAMMA_MULTIPOD_REQUIRED === "1" && !REDIS_URL) {
  throw new Error("GAMMA_MULTIPOD_REQUIRED=1 but GAMMA_MULTIPOD_REDIS_URL is not set");
}
const SERVER_ENTRY = path.resolve(__dirname, "../../dist/index.js");
const LOG_DIR = path.resolve(__dirname, "../../../test-results/multipod");
// Any game with 2+ players, no TV requirement and a round range.
const GAME = "registry-11-tier-ranking";
const DEFAULT_ROUNDS = 3;

const KEY_A = "device-key-avery-0001";
const KEY_B = "device-key-blake-0002";

// ── Server processes ────────────────────────────────────────────────────────

interface Pod {
  name: string;
  port: number;
  address: string;
  proc: ChildProcess;
  output: string[];
  exit: Promise<number | null>;
}

const pods: Pod[] = [];
let logPrefix = "";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

async function startPod(name: string, drainSeconds: number): Promise<Pod> {
  const port = await freePort();
  const address = `localhost:${port}`;
  const proc = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: path.dirname(SERVER_ENTRY),
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(port),
      STATE_BACKEND: "redis",
      REDIS_URL,
      // What the operator sets on each StatefulSet pod.
      GAMMA_PUBLIC_ADDRESS: address,
      GAMMA_DRAIN_MAX_SECONDS: String(drainSeconds),
      OTEL_ENABLED: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output: string[] = [];
  mkdirSync(LOG_DIR, { recursive: true });
  const file: WriteStream = createWriteStream(path.join(LOG_DIR, `${logPrefix}-${name}.log`));
  const record = (chunk: Buffer) => {
    output.push(chunk.toString());
    file.write(chunk);
  };
  proc.stdout!.on("data", record);
  proc.stderr!.on("data", record);
  const exit = new Promise<number | null>((resolve) =>
    proc.on("exit", (code) => {
      file.end();
      resolve(code);
    }),
  );
  const pod: Pod = { name, port, address, proc, output, exit };
  pods.push(pod);

  // Ready once it answers /health (Colyseus has joined the cluster by then).
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`${name} exited early:\n${output.join("")}`);
    try {
      const res = await fetch(`http://${address}/health`);
      if (res.ok) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) throw new Error(`${name} did not start:\n${output.join("")}`);
    await wait(100);
  }
  return pod;
}

function logOf(pod: Pod): string {
  return pod.output.join("");
}

async function stopAll(): Promise<void> {
  await Promise.all(
    pods.splice(0).map(async (pod) => {
      if (pod.proc.exitCode !== null || pod.proc.signalCode !== null) return;
      pod.proc.kill("SIGINT"); // shut down without draining
      const exited = await Promise.race([pod.exit.then(() => true), wait(8000).then(() => false)]);
      if (!exited) pod.proc.kill("SIGKILL");
    }),
  );
}

/** FLUSHDB on the test Redis, over raw RESP (no client library needed). */
async function flushRedis(url: string): Promise<void> {
  const u = new URL(url);
  const cmds: string[][] = [];
  if (u.password) {
    const pass = decodeURIComponent(u.password);
    cmds.push(u.username ? ["AUTH", decodeURIComponent(u.username), pass] : ["AUTH", pass]);
  }
  cmds.push(["SELECT", u.pathname.replace(/^\//, "") || "0"], ["FLUSHDB"]);
  const payload = cmds
    .map((c) => `*${c.length}\r\n${c.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`)
    .join("");
  await new Promise<void>((resolve, reject) => {
    const sock = net.connect(Number(u.port || 6379), u.hostname);
    let reply = "";
    sock.setTimeout(5000, () => sock.destroy(new Error("Redis did not answer")));
    sock.on("error", reject);
    sock.on("data", (d) => {
      reply += d.toString();
      const lines = reply.split("\r\n").filter(Boolean);
      if (lines.some((l) => l.startsWith("-"))) {
        sock.destroy();
        reject(new Error(`Redis refused: ${reply.trim()}`));
      } else if (lines.length >= cmds.length) {
        sock.end();
        resolve();
      }
    });
    sock.write(payload);
  });
}

// ── Devices (phones and TVs) ────────────────────────────────────────────────

/**
 * One phone or TV. `via` is the server its HTTP requests reach (in a
 * cluster, the shared Service); `socketAddress` is where its room socket
 * actually went, from the seat reservation's public address.
 */
class Device {
  socketAddress = "";
  room?: Room;
  moved?: { roomId: string; interrupted: boolean };

  client(via: Pod): Client {
    return new Client(`ws://${via.address}`, {
      urlBuilder: (url: URL) => {
        if (url.protocol.startsWith("ws")) this.socketAddress = url.host;
        return url.toString();
      },
    });
  }

  private watch(room: Room): Room {
    this.room = room;
    this.moved = undefined;
    room.onMessage("room_moved", (payload) => (this.moved = payload));
    room.onMessage("*", () => {});
    return room;
  }

  async create(via: Pod, options: Record<string, unknown>): Promise<Room> {
    return this.watch(await this.client(via).create("gamma_room", options));
  }

  async join(via: Pod, roomId: string, options: Record<string, unknown>): Promise<Room> {
    return this.watch(await this.client(via).joinById(roomId, options));
  }

  async leave(): Promise<void> {
    await this.room?.leave().catch(() => {});
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}

async function lookup(via: Pod, code: string): Promise<string | null> {
  const res = await fetch(`http://${via.address}/api/rooms/${code}`);
  if (res.status === 404) return null;
  const body = (await res.json()) as { roomId?: string };
  return body.roomId ?? null;
}

type PlayerView = { name: string; isConnected: boolean };

function players(room: Room): Array<[string, boolean]> {
  const list: Array<[string, boolean]> = [];
  room.state.players.forEach((p: PlayerView) => list.push([p.name, p.isConnected]));
  return list.sort();
}

/** A host, a second player and a TV in one room. */
async function party(via: Pod) {
  const host = new Device();
  const guest = new Device();
  const tv = new Device();
  const room = await host.create(via, { role: "player", name: "Avery", reclaimKey: KEY_A });
  const code = await until(() => room.state?.roomCode as string, "room code");
  await guest.join(via, room.roomId, { role: "player", name: "Blake", reclaimKey: KEY_B });
  await tv.join(via, room.roomId, { role: "view_screen" });
  await until(() => room.state.players.size === 2 && room.state.viewScreenConnected, "everyone in");
  room.send("select_game", { gameId: GAME });
  await until(
    () => room.state.selectedGame === GAME && room.state.gameConfig.roundCount === DEFAULT_ROUNDS,
    "game selected and loaded",
  );
  return { host, guest, tv, code, roomId: room.roomId, devices: [host, guest, tv] };
}

/** What the app does on `room_moved`: leave, look the code up, rejoin. */
async function follow(p: Awaited<ReturnType<typeof party>>, via: Pod): Promise<string> {
  await Promise.all(p.devices.map((d) => d.leave()));
  const roomId = await lookup(via, p.code);
  expect(roomId).toBeTruthy();
  await p.host.join(via, roomId!, { role: "player", name: "Avery", reclaimKey: KEY_A });
  await p.guest.join(via, roomId!, { role: "player", name: "Blake", reclaimKey: KEY_B });
  await p.tv.join(via, roomId!, { role: "view_screen" });
  return roomId!;
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe.skipIf(!REDIS_URL)("room hand-off between two server processes (Redis)", () => {
  beforeEach(async (ctx) => {
    if (!existsSync(SERVER_ENTRY)) {
      throw new Error(`${SERVER_ENTRY} is missing: run "npm run build --workspace=server" first`);
    }
    logPrefix = ctx.task.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 40);
    await flushRedis(REDIS_URL);
  });

  afterEach(async (ctx) => {
    if (ctx.task.result?.state === "fail") {
      for (const pod of pods) console.error(`──── ${pod.name} (${pod.address}) ────\n${logOf(pod)}`);
    }
    await stopAll();
  });

  it("moves a lobby to the other server on SIGTERM; everyone follows and the host stays host", async () => {
    const [one, two] = [await startPod("pod-0", 30), await startPod("pod-1", 30)];
    const p = await party(one);
    p.host.room!.send("update_config", { roundCount: 5 });
    await until(() => p.host.room!.state.gameConfig.roundCount === 5, "config");

    // Routing: every device's socket went straight to the server hosting
    // the room, whichever server answered its HTTP request.
    const home = [one, two].find((pod) => pod.address === p.host.socketAddress)!;
    const other = home === one ? two : one;
    expect(home).toBeDefined();
    expect(p.devices.map((d) => d.socketAddress)).toEqual([home.address, home.address, home.address]);
    expect(await lookup(other, p.code)).toBe(p.roomId);

    home.proc.kill("SIGTERM");

    // The lobby moves at once: everyone is told where.
    await until(() => p.devices.every((d) => d.moved), "room_moved on all three devices");
    const target = p.host.moved!;
    expect(target.interrupted).toBe(false);
    expect(target.roomId).not.toBe(p.roomId);
    expect(p.devices.every((d) => d.moved!.roomId === target.roomId)).toBe(true);
    expect(await lookup(other, p.code)).toBe(target.roomId);

    // Nobody else can take a waiting slot by name.
    const stranger = new Device();
    await expect(
      stranger.join(other, target.roomId, { role: "player", name: "Blake", reclaimKey: "someone-elses-key-999" }),
    ).rejects.toThrow(/already taken/);

    // Everyone follows, to the other server, into their own slots.
    expect(await follow(p, other)).toBe(target.roomId);
    expect(p.devices.map((d) => d.socketAddress)).toEqual([other.address, other.address, other.address]);
    const st = p.host.room!.state;
    await until(() => players(p.host.room!).every(([, connected]) => connected) && st.viewScreenConnected, "everyone back");
    expect(players(p.host.room!)).toEqual([
      ["Avery", true],
      ["Blake", true],
    ]);
    expect(st.roomCode).toBe(p.code);
    expect(st.phase).toBe("lobby");
    expect(st.hostSessionId).toBe(p.host.room!.sessionId);
    expect(st.selectedGame).toBe(GAME);
    expect(st.gameConfig.roundCount).toBe(5);

    // The host still runs the room.
    p.host.room!.send("update_config", { roundCount: 6 });
    await until(() => st.gameConfig.roundCount === 6, "host config after the move");

    // The drained server exits cleanly once its room is gone.
    expect(await Promise.race([home.exit, wait(20_000).then(() => "still running")])).toBe(0);
    expect(logOf(home)).toMatch(/drain done — 1 room\(s\) moved, 0 left to close/);
    expect(logOf(home)).toMatch(/\[GammaRoom\] moved — code=/);

    await Promise.all(p.devices.map((d) => d.leave()));
  }, 60_000);

  it("lets a running game finish, keeps new rooms off the draining server, and moves the game at the limit", async () => {
    const DRAIN_SECONDS = 12;
    const [one, two] = [await startPod("pod-0", DRAIN_SECONDS), await startPod("pod-1", DRAIN_SECONDS)];
    const p = await party(one);
    const home = [one, two].find((pod) => pod.address === p.host.socketAddress)!;
    const other = home === one ? two : one;

    // Start a game.
    p.guest.room!.send("player_ready", {});
    await until(() => {
      let ready = false;
      p.host.room!.state.players.forEach((pl: { name: string; isReady: boolean }) => {
        if (pl.name === "Blake") ready = pl.isReady;
      });
      return ready;
    }, "guest ready");
    p.host.room!.send("start_game", {});
    await until(() => p.host.room!.state.phase !== "lobby", "game started");

    const drainStarted = Date.now();
    home.proc.kill("SIGTERM");
    await until(() => /draining \(up to/.test(logOf(home)), "drain to start");

    // The game in progress is left alone…
    await wait(1500);
    expect(p.devices.some((d) => d.moved)).toBe(false);

    // …new rooms go to the other server, even when the draining one answers…
    const lobbies = [new Device(), new Device()];
    for (const d of lobbies) {
      await d.create(home, { role: "player", name: "Casey" });
      expect(d.socketAddress).toBe(other.address);
    }
    // …and when the other server answers while it hosts more rooms than the
    // draining one (it must read the draining server's flag from Redis).
    await wait(1500); // room counts reach Redis once a second
    const third = new Device();
    await third.create(other, { role: "player", name: "Drew" });
    expect(third.socketAddress).toBe(other.address);
    lobbies.push(third);

    // At the limit the game ends (it was interrupted) and the room moves.
    await until(() => p.devices.every((d) => d.moved), "room_moved at the drain limit", (DRAIN_SECONDS + 10) * 1000);
    expect(Date.now() - drainStarted).toBeGreaterThanOrEqual((DRAIN_SECONDS - 1) * 1000);
    expect(p.host.moved!.interrupted).toBe(true);

    await follow(p, other);
    const st = p.host.room!.state;
    await until(() => players(p.host.room!).every(([, connected]) => connected), "everyone back");
    expect(p.host.socketAddress).toBe(other.address);
    // Like any ended game, it is back in the lobby with no game selected.
    expect(st.phase).toBe("lobby");
    expect(st.hostSessionId).toBe(p.host.room!.sessionId);

    expect(await Promise.race([home.exit, wait(20_000).then(() => "still running")])).toBe(0);
    expect(logOf(home)).toMatch(/interrupted=true/);

    await Promise.all([...p.devices, ...lobbies].map((d) => d.leave()));
  }, 90_000);
});
