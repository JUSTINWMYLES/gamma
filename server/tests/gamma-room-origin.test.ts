/**
 * server/tests/gamma-room-origin.test.ts
 *
 * Coverage for the D19 WebSocket origin check (mobile-app-design §7.1).
 *
 * The check reads the origin from the third `onAuth` argument (the request),
 * because `client.upgradeReq` is never populated with the installed
 * ws-transport@0.15.3 + ws@7.5.10. These tests pin that behavior:
 *   - a disallowed origin is rejected with ServerError 4001
 *   - a request with no Origin header (non-browser client) is allowed
 *   - a same-origin request is allowed
 *   - an allowed origin passes through to role validation
 */

import { describe, expect, it, vi, afterEach } from "vitest";
import { ServerError } from "@colyseus/core";
import { GammaRoom } from "../src/rooms/GammaRoom";
import { initGammaRoomFields } from "./helpers/gammaRoomHarness";

function createRoomHarness() {
  const room = Object.create(GammaRoom.prototype) as {
    state: any;
    game: any;
    pendingReconnects: Map<string, { sessionId: string; name: string }>;
    messageRateMap: Map<string, { count: number; windowStart: number }>;
    customizeLastAt: Map<string, number>;
    viewScreenSessionId: string | null;
    viewScreenSessionIds: Set<string>;
    _slotCleanupTimers: Map<string, ReturnType<typeof setTimeout>>;
    _findPendingReconnectByName: (name: string) => unknown;
    _findConnectedPlayerByName: (name: string) => unknown;
    _connectedPlayerCount: () => number;
    onAuth: GammaRoom["onAuth"];
  };

  room.state = {
    phase: "lobby",
    roomCode: "TEST",
    hostSessionId: "p1",
    players: new Map(),
  };
  room.game = null;
  room.pendingReconnects = new Map();
  room.messageRateMap = new Map();
  room.customizeLastAt = new Map();
  room.viewScreenSessionId = null;
  room.viewScreenSessionIds = new Set();
  room._slotCleanupTimers = new Map();
  room._findPendingReconnectByName = () => undefined;
  room._findConnectedPlayerByName = () => undefined;
  room._connectedPlayerCount = () => 0;
  initGammaRoomFields(room);

  return room;
}

function fakeRequest(origin?: string, host = "gamma.example.com") {
  return { headers: { origin, host } } as any;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GammaRoom onAuth origin check (D19 / §7.1)", () => {
  it("rejects a disallowed origin with ServerError 4001", () => {
    const room = createRoomHarness();
    const client = { sessionId: "c1" } as any;

    expect(() =>
      room.onAuth(client, { role: "view_screen" }, fakeRequest("https://evil.example")),
    ).toThrow(ServerError);
    try {
      room.onAuth(client, { role: "view_screen" }, fakeRequest("https://evil.example"));
    } catch (err) {
      expect((err as ServerError).code).toBe(4001);
    }
  });

  it("allows a request with no Origin header (non-browser client)", () => {
    const room = createRoomHarness();
    const client = { sessionId: "c1" } as any;

    // No origin → allowed; a view-screen role returns true after validation.
    expect(room.onAuth(client, { role: "view_screen" }, fakeRequest(undefined))).toBe(true);
  });

  it("allows a same-origin request when ALLOWED_ORIGINS is unset", () => {
    const room = createRoomHarness();
    const client = { sessionId: "c1" } as any;

    expect(
      room.onAuth(client, { role: "view_screen" }, fakeRequest("https://gamma.example.com")),
    ).toBe(true);
  });

  it("SRV-07: allows the Vite dev origin (different port, same hostname) outside production", () => {
    const room = createRoomHarness();
    const client = { sessionId: "c1" } as any;
    expect(
      room.onAuth(client, { role: "view_screen" }, fakeRequest("http://localhost:5173", "localhost:2567")),
    ).toBe(true);
    // A phone on the LAN loading the Vite page from the dev machine's IP.
    expect(
      room.onAuth(client, { role: "view_screen" }, fakeRequest("http://192.168.1.20:5173", "192.168.1.20:2567")),
    ).toBe(true);
  });

  it("SRV-07: stays fail-closed for cross-origin requests in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const room = createRoomHarness();
      const client = { sessionId: "c1" } as any;
      expect(() =>
        room.onAuth(client, { role: "view_screen" }, fakeRequest("http://localhost:5173", "localhost:2567")),
      ).toThrow(ServerError);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes an allowed origin through to role validation", () => {
    const room = createRoomHarness();
    const client = { sessionId: "c1" } as any;

    // Unknown role must still be rejected even with a valid origin (S60).
    expect(() =>
      room.onAuth(client, { role: "bogus" }, fakeRequest("https://gamma.example.com")),
    ).toThrow(ServerError);
  });
});
