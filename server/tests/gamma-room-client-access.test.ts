/**
 * server/tests/gamma-room-client-access.test.ts
 *
 * LAUNCH-01/04 in GammaRoom.onAuth: the client's real address is resolved
 * from the WebSocket upgrade request (proxy header only from a trusted hop)
 * and kept server-side, and an app build below MIN_CLIENT_VERSION is refused
 * with 4013 — never a view screen, never a client that sends no version.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ServerError } from "@colyseus/core";
import { GammaRoom } from "../src/rooms/GammaRoom";
import { createCidrMatcher, DEFAULT_TRUSTED_PROXY_CIDRS } from "../src/clientAddress";
import { ERROR_CODE_UPDATE_REQUIRED } from "../src/matchmakeRefusals";
import { createBareGammaRoom } from "./helpers/gammaRoomHarness";

function room() {
  const r = createBareGammaRoom();
  r.state = { phase: "lobby", roomCode: "TEST", hostSessionId: "", players: new Map() };
  return r as GammaRoom & { onAuth: GammaRoom["onAuth"] };
}

function upgrade(peer: string, headers: Record<string, string> = {}) {
  return { socket: { remoteAddress: peer }, headers } as never;
}

afterEach(() => {
  GammaRoom.clientAccess = null;
});

describe("GammaRoom onAuth client access", () => {
  it("keeps the socket address with the connection when no proxy header is configured", () => {
    GammaRoom.clientAccess = {
      clientConfig: { minClientVersion: null },
      addressConfig: { header: null, trusted: createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS) },
    };
    const client = { sessionId: "c1" } as { sessionId: string; userData?: { address?: string } };
    expect(room().onAuth(client as never, { role: "view_screen" }, upgrade("::ffff:198.51.100.7"))).toBe(true);
    expect(client.userData?.address).toBe("198.51.100.7");
  });

  it("uses Cloudflare's header from a trusted hop and keeps other userData", () => {
    GammaRoom.clientAccess = {
      clientConfig: { minClientVersion: null },
      addressConfig: { header: "cf-connecting-ip", trusted: createCidrMatcher("10.0.0.0/8") },
    };
    const client = { sessionId: "c1", userData: { other: 1 } } as { sessionId: string; userData?: Record<string, unknown> };
    room().onAuth(client as never, { role: "player", name: "Avery" }, upgrade("10.244.0.5", { "cf-connecting-ip": "203.0.113.50" }));
    expect(client.userData).toEqual({ other: 1, address: "203.0.113.50" });

    const forged = { sessionId: "c2" } as { sessionId: string; userData?: { address?: string } };
    room().onAuth(forged as never, { role: "player", name: "Blake" }, upgrade("198.51.100.9", { "cf-connecting-ip": "203.0.113.50" }));
    expect(forged.userData?.address).toBe("198.51.100.9");
  });

  it("refuses a player build below MIN_CLIENT_VERSION with 4013", () => {
    GammaRoom.clientAccess = {
      clientConfig: { minClientVersion: "1.5.0" },
      addressConfig: { header: null, trusted: createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS) },
    };
    let error: unknown;
    try {
      room().onAuth({ sessionId: "c1" } as never, { role: "player", name: "Avery", clientVersion: "1.4.9" }, upgrade("127.0.0.1"));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ServerError);
    expect((error as ServerError).code).toBe(ERROR_CODE_UPDATE_REQUIRED);
  });

  it("admits a current build, a no-version client and any view screen", () => {
    GammaRoom.clientAccess = {
      clientConfig: { minClientVersion: "1.5.0" },
      addressConfig: { header: null, trusted: createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS) },
    };
    expect(room().onAuth({ sessionId: "c1" } as never, { role: "player", name: "A", clientVersion: "1.5.0" }, upgrade("127.0.0.1"))).toBe(true);
    expect(room().onAuth({ sessionId: "c2" } as never, { role: "player", name: "B" }, upgrade("127.0.0.1"))).toBe(true);
    expect(room().onAuth({ sessionId: "c3" } as never, { role: "view_screen", clientVersion: "0.0.1" }, upgrade("127.0.0.1"))).toBe(true);
  });

  it("reads its configuration from the environment when not set at boot", () => {
    expect(GammaRoom.clientAccess).toBeNull();
    const client = { sessionId: "c1" } as { sessionId: string; userData?: { address?: string } };
    room().onAuth(client as never, { role: "view_screen" }, upgrade("127.0.0.1"));
    expect(client.userData?.address).toBe("127.0.0.1");
    expect(GammaRoom.clientAccess).not.toBeNull();
  });

  it("copes with a request that has no socket (tests, closed sockets)", () => {
    const client = { sessionId: "c1" } as { sessionId: string; userData?: { address?: string } };
    room().onAuth(client as never, { role: "view_screen" }, { headers: {} } as never);
    expect(client.userData?.address).toBe("");
  });
});
