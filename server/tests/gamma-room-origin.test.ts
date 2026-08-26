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

  it("allows same-hostname different-port (dev: Vite :5173 → server :2567 over LAN IP)", () => {
    // The phone loads http://192.168.0.135:5173 from the host's LAN IP and opens
    // the WS to 192.168.0.135:2567. Same hostname, different port must be
    // allowed so dev works without hardcoding the LAN IP in ALLOWED_ORIGINS.
    const room = createRoomHarness();
    const client = { sessionId: "c1" } as any;

    expect(
      room.onAuth(
        client,
        { role: "view_screen" },
        fakeRequest("http://192.168.0.135:5173", "192.168.0.135:2567"),
      ),
    ).toBe(true);
  });

  it("allows same-hostname different-port even when ALLOWED_ORIGINS is set", () => {
    // ALLOWED_ORIGINS may list localhost + capacitor, but NOT the LAN IP. The
    // phone's LAN-IP origin must still pass via the same-hostname rule, or dev
    // breaks every time DHCP changes the host's IP.
    vi.stubEnv("ALLOWED_ORIGINS", "http://localhost:5173,capacitor://localhost");
    try {
      const room = createRoomHarness();
      const client = { sessionId: "c1" } as any;

      expect(
        room.onAuth(
          client,
          { role: "view_screen" },
          fakeRequest("http://192.168.0.135:5173", "192.168.0.135:2567"),
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects a different-hostname origin even when the port matches the server", () => {
    // Same-hostname is the trust boundary: a different hostname is rejected
    // regardless of port, so an attacker on evil.example can't reach the server
    // even if they mimic the server's port.
    vi.stubEnv("ALLOWED_ORIGINS", "http://localhost:5173");
    try {
      const room = createRoomHarness();
      const client = { sessionId: "c1" } as any;

      expect(() =>
        room.onAuth(
          client,
          { role: "view_screen" },
          fakeRequest("http://evil.example:2567", "192.168.0.135:2567"),
        ),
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
