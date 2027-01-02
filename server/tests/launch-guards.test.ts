/**
 * server/tests/launch-guards.test.ts
 *
 * The launch guards over a real Colyseus server and colyseus.js clients,
 * wired the way index.ts wires them (drain.ts placement + matchmaking
 * guards):
 *   LAUNCH-03  the room cap refuses the (N+1)th room (4015) but not joins or
 *              reconnects
 *   LAUNCH-02  the per-address limit refuses creation (4014), per forwarded
 *              address, but never joins
 *   LAUNCH-04  a build below MIN_CLIENT_VERSION is refused (4013) on create,
 *              join and reconnect; a no-version client and a TV get in
 */
import { vi } from "vitest";

// Short reconnect grace so rooms left behind by one test are gone before the next.
vi.hoisted(() => {
  process.env.RECONNECT_GRACE_SECONDS = "1";
});

import { createSign, generateKeyPairSync } from "crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi as vitestVi } from "vitest";
import { matchMaker, Server } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { Client, type Room } from "colyseus.js";
import { GammaRoom } from "../src/rooms/GammaRoom";
import { selectProcessIdToCreateRoom } from "../src/drain";
import { createCidrMatcher, DEFAULT_TRUSTED_PROXY_CIDRS } from "../src/clientAddress";
import {
  APP_CHECK_ISSUER_PREFIX,
  APP_CHECK_JWKS_URL,
  AppCheckVerifier,
} from "../src/appCheck";
import { installMatchmakeGuards, type MatchmakeGuardOptions } from "../src/matchmakeGuards";
import { MemoryCreationCountStore, RoomCreationLimiter } from "../src/roomCreationLimit";
import {
  APP_CHECK_FAILED_MESSAGE,
  ERROR_CODE_APP_CHECK_FAILED,
  ERROR_CODE_ROOM_CREATE_LIMITED,
  ERROR_CODE_SERVERS_BUSY,
  ERROR_CODE_UPDATE_REQUIRED,
  ROOM_CREATE_LIMITED_MESSAGE,
  SERVERS_BUSY_MESSAGE,
  UPDATE_REQUIRED_MESSAGE,
} from "../src/matchmakeRefusals";

// Ports 2800-2899 are free for this suite on shared dev machines (no
// Math.random: the pid spreads parallel runs).
const PORT = 2800 + (process.pid % 100);
const URL = `ws://localhost:${PORT}`;
let server: Server;

beforeAll(async () => {
  server = new Server({
    transport: new WebSocketTransport(),
    greet: false,
    gracefullyShutdown: false,
    selectProcessIdToCreateRoom: selectProcessIdToCreateRoom as NonNullable<
      ConstructorParameters<typeof Server>[0]
    >["selectProcessIdToCreateRoom"],
  });
  server.define("gamma_room", GammaRoom);
  await server.listen(PORT);
});

afterAll(async () => {
  await server.gracefullyShutdown(false).catch(() => {});
});

let uninstall: (() => void) | null = null;
const open: Room[] = [];

function guard(opts: Partial<MatchmakeGuardOptions>): void {
  const full: MatchmakeGuardOptions = {
    clientConfig: { minClientVersion: null },
    addressConfig: { header: null, trusted: createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS) },
    createLimiter: null,
    ...opts,
  };
  uninstall = installMatchmakeGuards(full);
  GammaRoom.clientAccess = full;
}

afterEach(async () => {
  uninstall?.();
  uninstall = null;
  GammaRoom.clientAccess = null;
  delete process.env.MAX_ROOMS_PER_PROCESS;
  // leave() on a connection that already closed never settles.
  await Promise.all(open.splice(0).filter((r) => r.connection.isOpen).map((r) => r.leave(true).catch(() => {})));
  await until(() => matchMaker.stats.local.roomCount === 0, "rooms disposed", 15_000);
}, 20_000);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(25);
  }
}

/** Drop a client without consent and wait until the server holds its seat. */
async function drop(r: Room): Promise<void> {
  const i = open.indexOf(r);
  if (i !== -1) open.splice(i, 1);
  const room = matchMaker.getRoomById(r.roomId) as GammaRoom;
  await r.leave(false);
  await until(() => room.state.players.get(r.sessionId)?.isConnected === false, "the server to see the drop");
}

function keep(r: Room): Room {
  r.onMessage("*", () => {});
  open.push(r);
  return r;
}

async function refusal(p: Promise<unknown>): Promise<{ code?: number; message?: string }> {
  try {
    const room = await p;
    keep(room as Room);
  } catch (err) {
    return { code: (err as { code?: number }).code, message: (err as Error).message };
  }
  throw new Error("expected the request to be refused");
}

let keyN = 0;
const host = (name: string, extra: Record<string, unknown> = {}) => ({
  role: "player",
  name,
  reclaimKey: `device-key-launch-${String(++keyN).padStart(4, "0")}`,
  ...extra,
});

describe("LAUNCH-03 room cap per process", () => {
  it("refuses the (N+1)th room with 4015, but joins and reconnects still get in", async () => {
    guard({});
    process.env.MAX_ROOMS_PER_PROCESS = "2";
    const client = new Client(URL);
    const first = keep(await client.create("gamma_room", host("Avery")));
    keep(await client.create("gamma_room", host("Blake")));
    await until(() => matchMaker.stats.local.roomCount === 2, "two rooms");

    const busy = await refusal(client.create("gamma_room", host("Casey")));
    expect(busy).toEqual({ code: ERROR_CODE_SERVERS_BUSY, message: SERVERS_BUSY_MESSAGE });
    expect(matchMaker.stats.local.roomCount).toBe(2);

    // Joining an existing room is never refused by the cap…
    const guest = await client.joinById(first.roomId, host("Drew"));
    keep(guest);
    const tv = keep(await client.joinById(first.roomId, { role: "view_screen" }));
    expect(tv.roomId).toBe(first.roomId);

    // …and neither is a reconnect.
    const token = guest.reconnectionToken;
    await drop(guest);
    const back = keep(await client.reconnect(token));
    expect(back.roomId).toBe(first.roomId);

    // A room closing frees its place.
    await first.leave(true);
    await back.leave(true);
    await tv.leave(true);
    await until(() => matchMaker.stats.local.roomCount === 1, "a room closed");
    keep(await client.create("gamma_room", host("Casey")));
  }, 30_000);
});

describe("LAUNCH-02 per-address room-creation limit", () => {
  it("refuses a third room from one forwarded address (4014), never a join", async () => {
    guard({
      addressConfig: { header: "x-forwarded-for", trusted: createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS) },
      createLimiter: new RoomCreationLimiter({ limit: 2, windowSeconds: 600 }, new MemoryCreationCountStore()),
    });
    // Every request reaches the server from loopback (a trusted proxy here),
    // so the forwarded address is the one that counts.
    const alice = new Client(URL, { headers: { "X-Forwarded-For": "198.51.100.10" } });
    const bob = new Client(URL, { headers: { "X-Forwarded-For": "198.51.100.20" } });

    const roomA = keep(await alice.create("gamma_room", host("Alice 1")));
    keep(await alice.create("gamma_room", host("Alice 2")));
    const limited = await refusal(alice.create("gamma_room", host("Alice 3")));
    expect(limited).toEqual({ code: ERROR_CODE_ROOM_CREATE_LIMITED, message: ROOM_CREATE_LIMITED_MESSAGE });

    // Another address has its own allowance.
    const roomB = keep(await bob.create("gamma_room", host("Bob 1")));

    // The limited address can still join as many rooms as it likes.
    keep(await alice.joinById(roomB.roomId, host("Alice joins B")));
    keep(await alice.joinById(roomA.roomId, host("Alice again")));
    keep(await alice.joinById(roomB.roomId, { role: "view_screen" }));
    expect(matchMaker.stats.local.roomCount).toBe(3);
  }, 30_000);
});

describe("LAUNCH-04 minimum app version", () => {
  it("refuses an old build with 4013 on create, join and reconnect; a no-version client and a TV get in", async () => {
    guard({ clientConfig: { minClientVersion: "2.0.0" } });
    const client = new Client(URL);

    const oldCreate = await refusal(client.create("gamma_room", host("Old", { clientVersion: "1.9.9" })));
    expect(oldCreate).toEqual({ code: ERROR_CODE_UPDATE_REQUIRED, message: UPDATE_REQUIRED_MESSAGE });
    expect(matchMaker.stats.local.roomCount).toBe(0);

    // No version (a build from before this check, or a raw client): accepted.
    const room = keep(await client.create("gamma_room", host("NoVersion")));
    keep(await client.joinById(room.roomId, host("Current", { clientVersion: "2.0.0" })));
    keep(await client.joinById(room.roomId, host("Newer", { clientVersion: "2.3.1" })));

    const oldJoin = await refusal(client.joinById(room.roomId, host("OldJoin", { clientVersion: "1.0.0" })));
    expect(oldJoin.code).toBe(ERROR_CODE_UPDATE_REQUIRED);

    // TVs are never version-checked.
    keep(await client.joinById(room.roomId, { role: "view_screen", clientVersion: "0.0.1" }));

    // Reconnect: the app sends its version with the token.
    const guest = await client.joinById(room.roomId, host("Guest"));
    const [roomId, token] = guest.reconnectionToken.split(":");
    await drop(guest);
    const reconnect = (options: Record<string, unknown>) =>
      (client as unknown as {
        createMatchMakeRequest(method: string, roomName: string, options: Record<string, unknown>): Promise<Room>;
      }).createMatchMakeRequest("reconnect", roomId, options);
    const oldReconnect = await refusal(reconnect({ reconnectionToken: token, clientVersion: "1.2.3" }));
    expect(oldReconnect.code).toBe(ERROR_CODE_UPDATE_REQUIRED);
    const back = keep(await reconnect({ reconnectionToken: token, clientVersion: "2.0.0" }));
    expect(back.roomId).toBe(room.roomId);
  }, 30_000);
});

describe("Firebase App Check (issue #47)", () => {
  it("refuses unattested create/player join/reconnect with 4017 while allowing attested clients and view_screen joins", async () => {
    const projectNumber = "555000111222";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = {
      ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid: "launch-kid-1",
      use: "sig",
      alg: "RS256",
    };
    const now = Math.floor(Date.now() / 1000);
    const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "launch-kid-1" })).toString("base64url");
    const payloadB64 = Buffer.from(JSON.stringify({
      iss: `${APP_CHECK_ISSUER_PREFIX}${projectNumber}`,
      aud: [`projects/${projectNumber}`],
      sub: "1:555000111222:android:abc123",
      iat: now - 30,
      exp: now + 3600,
    })).toString("base64url");
    const signingInput = `${headerB64}.${payloadB64}`;
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    const validJwt = `${signingInput}.${signer.sign(privateKey).toString("base64url")}`;

    const jwksFetch = vitestVi.fn(async () => new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    const appCheck = {
      projectNumber,
      enforcePlayerJoins: true,
      allowedAppIds: null,
      jwksUrl: APP_CHECK_JWKS_URL,
      jwksTimeoutMs: 500,
      jwksRefreshCooldownMs: 60_000,
    };
    guard({ appCheck, appCheckVerifier: new AppCheckVerifier(appCheck, jwksFetch as unknown as typeof fetch) });

    const webClient = new Client(URL);
    const mobileClient = new Client(URL, { headers: { "X-Firebase-AppCheck": validJwt } });

    // Unattested web client cannot create a room (4017) and triggers zero JWKS fetches.
    const webCreate = await refusal(webClient.create("gamma_room", host("WebHost")));
    expect(webCreate).toEqual({ code: ERROR_CODE_APP_CHECK_FAILED, message: APP_CHECK_FAILED_MESSAGE });
    expect(matchMaker.stats.local.roomCount).toBe(0);
    expect(jwksFetch).not.toHaveBeenCalled();

    // Attested mobile client creates the room.
    const room = keep(await mobileClient.create("gamma_room", host("MobileHost")));
    expect(jwksFetch).toHaveBeenCalledTimes(1);

    // Unattested player join is refused with 4017; attested player join succeeds.
    const webPlayerJoin = await refusal(webClient.joinById(room.roomId, host("WebGuest")));
    expect(webPlayerJoin.code).toBe(ERROR_CODE_APP_CHECK_FAILED);
    const guest = keep(await mobileClient.joinById(room.roomId, host("MobileGuest")));

    // Unattested TV/Big Screen view_screen join succeeds!
    const tv = keep(await webClient.joinById(room.roomId, { role: "view_screen" }));
    expect(tv.roomId).toBe(room.roomId);

    // Unattested reconnect is refused (4017); attested reconnect succeeds.
    const token = guest.reconnectionToken;
    await drop(guest);
    const webReconnect = await refusal(webClient.reconnect(token));
    expect(webReconnect.code).toBe(ERROR_CODE_APP_CHECK_FAILED);
    const back = keep(await mobileClient.reconnect(token));
    expect(back.roomId).toBe(room.roomId);
  }, 30_000);
});
