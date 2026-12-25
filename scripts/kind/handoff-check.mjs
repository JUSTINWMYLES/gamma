#!/usr/bin/env node
/**
 * scripts/kind/handoff-check.mjs
 *
 * Room hand-off in a real cluster (run by scripts/kind/kind-test.sh): what
 * server/tests/multipod does with two local processes, here through the
 * Gateway, the per-pod HTTPRoutes, the operator's StatefulSet and the
 * cluster's Redis.
 *
 *   K1  a host, a guest and a TV make a lobby; every socket goes to the pod
 *       that hosts the room (/ws/p/<n>), whatever answered the HTTP request
 *   K2  deleting that pod (SIGTERM → drain) moves the lobby: every device is
 *       told where (room_moved)
 *   K3  everyone follows by code to the other pod, into their own slots: the
 *       host is still the host, the settings came along
 *   K4  the StatefulSet brings the deleted pod back and its route answers
 *
 * Usage: node scripts/kind/handoff-check.mjs http://localhost:8480
 * Env: KUBECTL, KUBE_CONTEXT, GAMMA_KIND_NAMESPACE (gamma), GAMMA_KIND_INSTANCE (gamma)
 */

import { execFileSync } from "node:child_process";
import { Client } from "colyseus.js";

const base = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
  console.error("usage: node scripts/kind/handoff-check.mjs <http://localhost:8480>");
  process.exit(2);
}
const serverHttp = `${base}/ws`;
const serverWs = serverHttp.replace(/^http/, "ws");
const KUBECTL = process.env.KUBECTL || "kubectl";
const CONTEXT = process.env.KUBE_CONTEXT || "";
const NS = process.env.GAMMA_KIND_NAMESPACE || "gamma";
const INSTANCE = process.env.GAMMA_KIND_INSTANCE || "gamma";
// Any game with 2+ players, no TV requirement and a round range.
const GAME = "registry-11-tier-ranking";
const KEY_A = "kind-device-key-avery-01";
const KEY_B = "kind-device-key-blake-02";

/** @param {number} ms */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** @template T @param {() => T} fn @param {string} what @param {number} [ms] @returns {Promise<NonNullable<T>>} */
async function until(fn, what, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(100);
  }
}

/** @param {...string} args */
function kubectl(...args) {
  const ctx = CONTEXT ? ["--context", CONTEXT] : [];
  return execFileSync(KUBECTL, [...ctx, "-n", NS, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * @param {boolean} ok
 * @param {string} label
 * @param {string} [detail]
 */
function check(ok, label, detail) {
  if (!ok) throw new Error(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`ok    ${label}${detail ? ` (${detail})` : ""}`);
}

/**
 * The server pod a socket URL goes to: /ws/p/<n>/… → n.
 * @param {string} path
 */
function ordinalOf(path) {
  const m = /\/ws\/p\/(\d+)(\/|$)/.exec(path);
  return m ? Number(m[1]) : null;
}

/** @typedef {{ roomId: string, interrupted: boolean }} RoomMovedPayload */
/** @typedef {import("colyseus.js").Room<any>} GammaClientRoom */

/** One phone or TV; remembers which pod its room socket went to. */
class Device {
  /** @param {string} name */
  constructor(name) {
    this.name = name;
    /** @type {number | null} */ this.pod = null;
    /** @type {GammaClientRoom | undefined} */ this.room = undefined;
    /** @type {RoomMovedPayload | undefined} */ this.moved = undefined;
  }

  client() {
    return new Client(serverWs, {
      urlBuilder: (url) => {
        if (url.protocol.startsWith("ws")) this.pod = ordinalOf(url.pathname);
        return url.toString();
      },
    });
  }

  /** @param {GammaClientRoom} room */
  watch(room) {
    this.room = room;
    this.moved = undefined;
    room.onMessage("room_moved", (/** @type {RoomMovedPayload} */ payload) => (this.moved = payload));
    room.onMessage("*", () => {});
    return room;
  }

  /** @param {Record<string, unknown>} options */
  async create(options) {
    return this.watch(await this.client().create("gamma_room", options));
  }

  /**
   * @param {string} roomId
   * @param {Record<string, unknown>} options
   */
  async join(roomId, options) {
    return this.watch(await this.client().joinById(roomId, options));
  }

  async leave() {
    const room = this.room;
    this.room = undefined;
    // leave() settles when the socket closes; don't wait on a dead one.
    await Promise.race([room?.leave().catch(() => {}), wait(3000)]);
  }
}

/**
 * @param {string} code
 * @returns {Promise<string | null>}
 */
async function lookup(code) {
  const res = await fetch(`${serverHttp}/api/rooms/${code}`);
  if (res.status === 404) return null;
  const body = /** @type {{ roomId?: string }} */ (await res.json());
  return body.roomId ?? null;
}

/** @param {GammaClientRoom} room */
function players(room) {
  /** @type {string[]} */
  const list = [];
  room.state.players.forEach((/** @type {{ name: string, isConnected: boolean }} */ p) => list.push(`${p.name}:${p.isConnected ? "in" : "away"}`));
  return list.sort().join(",");
}

const host = new Device("host");
const guest = new Device("guest");
const tv = new Device("tv");
const devices = [host, guest, tv];

async function main() {
  // K1
  const room = await host.create({ role: "player", name: "Avery", reclaimKey: KEY_A });
  const code = await until(() => /** @type {string | undefined} */ (room.state?.roomCode), "room code");
  await guest.join(room.roomId, { role: "player", name: "Blake", reclaimKey: KEY_B });
  await tv.join(room.roomId, { role: "view_screen" });
  await until(() => room.state.players.size === 2 && room.state.viewScreenConnected, "everyone in");
  room.send("select_game", { gameId: GAME });
  await until(() => room.state.selectedGame === GAME, "game selected");
  room.send("update_config", { roundCount: 5 });
  await until(() => room.state.gameConfig.roundCount === 5, "config");
  const home = host.pod;
  check(home === 0 || home === 1, "K1 the lobby's sockets use a per-pod path", `room ${code} on pod ${home}`);
  check(
    devices.every((d) => d.pod === home),
    "K1 every device reached the room's pod",
    devices.map((d) => `${d.name}→${d.pod}`).join(" "),
  );
  check((await lookup(code)) === room.roomId, "K1 the code resolves through the gateway");

  // K2
  const podName = `${INSTANCE}-server-${home}`;
  kubectl("delete", "pod", podName, "--wait=false");
  console.log(`      deleted pod ${podName}`);
  await until(() => devices.every((d) => d.moved), "room_moved on all three devices", 60_000);
  const target = host.moved;
  if (!target) throw new Error("K2 host did not receive room_moved");
  check(
    !target.interrupted && target.roomId !== room.roomId && devices.every((d) => d.moved?.roomId === target.roomId),
    "K2 everyone was told the lobby moved",
    `new room ${target.roomId}`,
  );

  // K3
  await Promise.all(devices.map((d) => d.leave()));
  let roomId = await lookup(code);
  for (let i = 0; i < 50 && roomId !== target.roomId; i++) {
    await wait(200);
    roomId = await lookup(code);
  }
  check(roomId === target.roomId, "K3 the code now resolves to the moved room");
  if (!roomId) throw new Error("K3 moved room lookup returned null");
  const hostRoom = await host.join(roomId, { role: "player", name: "Avery", reclaimKey: KEY_A });
  await guest.join(roomId, { role: "player", name: "Blake", reclaimKey: KEY_B });
  await tv.join(roomId, { role: "view_screen" });
  const st = hostRoom.state;
  await until(() => players(hostRoom) === "Avery:in,Blake:in" && st.viewScreenConnected, "everyone back");
  check(
    devices.every((d) => d.pod !== null && d.pod !== home),
    "K3 everyone followed to the other pod",
    devices.map((d) => `${d.name}→${d.pod}`).join(" "),
  );
  check(st.roomCode === code && st.phase === "lobby", "K3 same code, still the lobby");
  check(st.hostSessionId === hostRoom.sessionId, "K3 the host is still the host");
  check(st.selectedGame === GAME && st.gameConfig.roundCount === 5, "K3 the game and settings came along");
  hostRoom.send("update_config", { roundCount: 6 });
  await until(() => st.gameConfig.roundCount === 6, "host config after the move");
  check(true, "K3 the host still runs the room");
  await Promise.all(devices.map((d) => d.leave()));

  // K4
  const end = Date.now() + 300_000;
  for (;;) {
    let ready = "";
    try {
      ready = kubectl("get", "pod", podName, "-o", "jsonpath={.status.conditions[?(@.type==\"Ready\")].status}");
    } catch {
      /* not recreated yet */
    }
    if (ready === "True") break;
    if (Date.now() > end) throw new Error(`${podName} did not come back Ready`);
    await wait(2000);
  }
  // Ready first, then the Gateway learns the new pod's address: a moment.
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) {
    ok = await fetch(`${serverHttp}/p/${home}/health`).then((r) => r.ok, () => false);
    if (!ok) await wait(1000);
  }
  check(ok, "K4 the deleted pod is back and its route answers", podName);
}

main().then(
  () => process.exit(0),
  async (err) => {
    process.exitCode = 1;
    console.log(`FAIL  ${err instanceof Error ? err.message : String(err)}`);
    await Promise.all(devices.map((d) => d.leave()));
    process.exit(1);
  },
);
