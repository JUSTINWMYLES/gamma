/**
 * client/app/src/lib/colyseusClient.test.ts
 *
 * Unit coverage for the server-URL normalization used by the Server settings
 * screen (mobile-app-design §6.2). The full resolver is async and touches
 * native Preferences / localStorage, so we test the pure normalization here.
 */

import { describe, expect, it, vi } from "vitest";
import { normalizeServerUrl } from "../../../shared/colyseusClient";

describe("normalizeServerUrl (§6.2)", () => {
  it("leaves an explicit ws:// URL unchanged (strips trailing slash)", () => {
    expect(normalizeServerUrl("ws://192.168.1.5:2567")).toBe("ws://192.168.1.5:2567");
    expect(normalizeServerUrl("ws://192.168.1.5:2567/")).toBe("ws://192.168.1.5:2567");
  });

  it("leaves an explicit wss:// URL unchanged", () => {
    expect(normalizeServerUrl("wss://gammagames.xyz/ws")).toBe("wss://gammagames.xyz/ws");
  });

  it("maps https:// to wss://", () => {
    expect(normalizeServerUrl("https://games.example.com")).toBe("wss://games.example.com");
  });

  it("maps http:// to ws://", () => {
    expect(normalizeServerUrl("http://192.168.1.5:2567")).toBe("ws://192.168.1.5:2567");
  });

  it("turns a bare LAN host:port into ws://host:port", () => {
    expect(normalizeServerUrl("192.168.1.5:2567")).toBe("ws://192.168.1.5:2567");
    expect(normalizeServerUrl("localhost:2567")).toBe("ws://localhost:2567");
  });

  it("turns a bare LAN host without a port into ws://host:2567", () => {
    expect(normalizeServerUrl("192.168.1.5")).toBe("ws://192.168.1.5:2567");
  });

  it("turns a public hostname without a port into wss://host/ws", () => {
    expect(normalizeServerUrl("games.example.com")).toBe("wss://games.example.com/ws");
  });

  it("returns empty string for blank input", () => {
    expect(normalizeServerUrl("   ")).toBe("");
  });
});

describe("RES-07: a join that succeeds after giving up", () => {
  // Imported lazily so the URL tests above don't depend on it.
  async function load() {
    const mod = await import("../../../shared/colyseusClient");
    return mod.withConnectionTimeout;
  }
  function lateRoom() {
    let resolve!: (room: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    const room = { leave: vi.fn(() => Promise.resolve(1000)) };
    return { promise, room, arrive: () => resolve(room) };
  }

  it("leaves without consent after a timeout, so the slot is kept for the retry", async () => {
    vi.useFakeTimers();
    try {
      const withConnectionTimeout = await load();
      const late = lateRoom();
      const attempt = withConnectionTimeout(late.promise as never);
      const settled = attempt.catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(await settled).toMatch(/Timed out/);
      late.arrive();
      await vi.advanceTimersByTimeAsync(0);
      expect(late.room.leave).toHaveBeenCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves for good when the player cancelled", async () => {
    const withConnectionTimeout = await load();
    const late = lateRoom();
    const controller = new AbortController();
    const attempt = withConnectionTimeout(late.promise as never, controller.signal);
    const settled = attempt.catch((e: Error) => e.message);
    controller.abort();
    expect(await settled).toMatch(/cancelled/);
    late.arrive();
    await new Promise((r) => setTimeout(r, 0));
    expect(late.room.leave).toHaveBeenCalledWith(true);
  });
});

describe("fetchClientConfig (issue #47)", () => {
  it("parses webViewerOnly and appCheckRequired flags with false defaults", async () => {
    const { fetchClientConfig } = await import("../../../shared/colyseusClient");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            minClientVersion: "1.5.0",
            appStoreUrl: "https://apps.apple.com/app/id123",
            playStoreUrl: "https://play.google.com/store/apps/details?id=com.gamma.party",
            webViewerOnly: true,
            appCheckRequired: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            minClientVersion: null,
            appStoreUrl: null,
            playStoreUrl: null,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await fetchClientConfig()).toEqual({
        minClientVersion: "1.5.0",
        appStoreUrl: "https://apps.apple.com/app/id123",
        playStoreUrl: "https://play.google.com/store/apps/details?id=com.gamma.party",
        webViewerOnly: true,
        appCheckRequired: true,
      });
      expect(await fetchClientConfig()).toEqual({
        minClientVersion: null,
        appStoreUrl: null,
        playStoreUrl: null,
        webViewerOnly: false,
        appCheckRequired: false,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("App Check header attachment (issue #47)", () => {
  it("attaches X-Firebase-AppCheck header on matchmake POSTs when token provider returns a token", async () => {
    const mod = await import("../../../shared/colyseusClient");
    const client = await mod.getClient();
    const postSpy = vi.spyOn(client.http, "post").mockResolvedValue({
      data: { room: { roomId: "r1", processId: "p1", name: "gamma_room" }, sessionId: "s1" },
    } as never);
    const consumeSpy = vi.spyOn(client, "consumeSeatReservation").mockResolvedValue({ id: "r1" } as never);
    mod.setAppCheckTokenProvider(async () => "fake-app-check-jwt");
    try {
      await mod.createRoom("Alex");
      expect(postSpy).toHaveBeenCalledWith(
        "matchmake/create/gamma_room",
        expect.objectContaining({
          headers: expect.objectContaining({
            [mod.APP_CHECK_HEADER]: "fake-app-check-jwt",
          }),
        }),
      );

      await mod.reconnectRoom("r1:tok123");
      expect(postSpy).toHaveBeenCalledWith(
        "matchmake/reconnect/r1",
        expect.objectContaining({
          headers: expect.objectContaining({
            [mod.APP_CHECK_HEADER]: "fake-app-check-jwt",
          }),
        }),
      );
    } finally {
      mod.setAppCheckTokenProvider(null);
      postSpy.mockRestore();
      consumeSpy.mockRestore();
    }
  });
});
