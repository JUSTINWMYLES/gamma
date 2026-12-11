#!/usr/bin/env node
/**
 * scripts/uptime-check.mjs
 *
 * Outside-in check of a deployed Gamma, run by hand after a deploy or when
 * something looks wrong (docs/launch-runbook.md, "Uptime alerts"; the alerts
 * themselves come from an external monitor). It goes through the public
 * address exactly as a player does (Cloudflare,
 * the tunnel or gateway, the Services, matchmaking and the WebSocket):
 *
 *   U1  the game server answers GET /ws/health with {"status":"ok"}
 *   U2  the web app is served at /
 *   U3  a room can be created over the WebSocket and its code arrives
 *       (with two server pods this also exercises Redis and the per-pod path)
 *
 * Usage:
 *   node scripts/uptime-check.mjs https://gammagames.xyz
 *   node scripts/uptime-check.mjs http://localhost:2567 --no-web   (a bare game server)
 *
 * Exit code 0 = all checks passed, 1 = something failed. "Servers are busy"
 * on room creation counts as up (the cap is doing its job) but is printed.
 */

import { Client } from "colyseus.js";

const TIMEOUT_MS = 15_000;

const args = process.argv.slice(2);
const base = (args.find((a) => !a.startsWith("--")) ?? process.env.GAMMA_PUBLIC_URL ?? "").replace(/\/+$/, "");
const checkWeb = !args.includes("--no-web");
if (!/^https?:\/\//.test(base)) {
  console.error("usage: node scripts/uptime-check.mjs <https://your-host> [--no-web]");
  process.exit(2);
}
const serverHttp = `${base}/ws`;
const serverWs = serverHttp.replace(/^http/, "ws");

let failed = 0;

/** @param {string} label @param {string} [detail] */
function pass(label, detail) {
  console.log(`ok    ${label}${detail ? ` (${detail})` : ""}`);
}

/** @param {string} label @param {unknown} reason */
function fail(label, reason) {
  failed++;
  console.log(`FAIL  ${label}: ${reason instanceof Error ? reason.message : String(reason)}`);
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {string} what
 * @returns {Promise<T>}
 */
function withTimeout(promise, what) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${TIMEOUT_MS / 1000}s`)), TIMEOUT_MS);
    }),
  ]);
}

/** @param {string} url */
async function get(url) {
  const started = Date.now();
  const res = await withTimeout(fetch(url, { redirect: "follow", headers: { "User-Agent": "gamma-uptime-check" } }), `GET ${url}`);
  return { res, body: await res.text(), ms: Date.now() - started };
}

// U1: the game server.
try {
  const { res, body, ms } = await get(`${serverHttp}/health`);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  if (JSON.parse(body).status !== "ok") throw new Error(`unexpected body ${body.slice(0, 80)}`);
  pass("U1 game server health", `${ms} ms`);
} catch (error) {
  fail("U1 game server health", error);
}

// U2: the web app.
if (checkWeb) {
  try {
    const { res, body, ms } = await get(`${base}/`);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    if (!/<html/i.test(body)) throw new Error("no HTML in the response");
    pass("U2 web app", `${ms} ms`);
  } catch (error) {
    fail("U2 web app", error);
  }
}

// U3: create a room, wait for its code, leave (a lobby with nobody in it
// closes at once).
try {
  const started = Date.now();
  const client = new Client(serverWs);
  /** @type {import("colyseus.js").Room | undefined} */
  let room;
  try {
    room = await withTimeout(client.create("gamma_room", { role: "player", name: "Uptime check" }), "creating a room");
    const joined = /** @type {import("colyseus.js").Room} */ (room);
    const code = await withTimeout(
      /** @type {Promise<string>} */ (
        new Promise((resolve) => {
          const read = () => {
            const value = /** @type {{ roomCode?: string } | undefined} */ (joined.state)?.roomCode;
            if (value) resolve(value);
          };
          joined.onStateChange(read);
          read();
        })
      ),
      "waiting for the room code",
    );
    pass("U3 create a room", `code ${code}, ${Date.now() - started} ms`);
  } finally {
    await room?.leave(true).catch(() => {});
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/busy/i.test(message)) {
    pass("U3 create a room", `refused as busy: ${message}`);
  } else {
    fail("U3 create a room", error);
  }
}

process.exit(failed > 0 ? 1 : 0);
