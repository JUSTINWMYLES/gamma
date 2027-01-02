/**
 * client/app/src/lib/clientConfig.test.ts
 *
 * LAUNCH-04 on the wire: every create, join and reconnect carries this
 * build's version, and GET /api/client-config is read defensively.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Colyseus from "colyseus.js";
import {
  createRoom,
  fetchClientConfig,
  joinAsViewer,
  joinRoom,
  reconnectRoom,
  withClientVersion,
} from "../../../shared/colyseusClient";
import { CLIENT_VERSION } from "../../../shared/version";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const fakeRoom = () => ({ leave: vi.fn(async () => 1000) }) as unknown as Colyseus.Room;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("withClientVersion", () => {
  it("adds this build's version to join options", () => {
    expect(CLIENT_VERSION).not.toBe("");
    expect(withClientVersion({ role: "player" })).toEqual({ role: "player", clientVersion: CLIENT_VERSION });
  });
});

describe("the version goes with every create, join and reconnect", () => {
  it("create", async () => {
    const create = vi.spyOn(Colyseus.Client.prototype, "create").mockResolvedValue(fakeRoom());
    await createRoom("Avery");
    expect(create).toHaveBeenCalledWith("gamma_room", expect.objectContaining({ role: "player", name: "Avery", clientVersion: CLIENT_VERSION }));
    expect((create.mock.calls[0]?.[1] as Record<string, unknown>)?.turnstileToken).toBeUndefined();

    await createRoom("Avery", undefined, "turnstile-token-xyz");
    expect(create).toHaveBeenLastCalledWith(
      "gamma_room",
      expect.objectContaining({ role: "player", name: "Avery", clientVersion: CLIENT_VERSION, turnstileToken: "turnstile-token-xyz" }),
    );
  });

  it("join (player and display)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ roomId: "room-1" })));
    const joinById = vi.spyOn(Colyseus.Client.prototype, "joinById").mockResolvedValue(fakeRoom());
    await joinRoom("ABCD", "Blake");
    expect(joinById).toHaveBeenLastCalledWith("room-1", expect.objectContaining({ role: "player", clientVersion: CLIENT_VERSION }));
    await joinAsViewer("ABCD");
    expect(joinById).toHaveBeenLastCalledWith("room-1", expect.objectContaining({ role: "view_screen" }));
  });

  it("reconnect, alongside the token", async () => {
    const request = vi
      .spyOn(Colyseus.Client.prototype as unknown as { createMatchMakeRequest: (...a: unknown[]) => Promise<unknown> }, "createMatchMakeRequest")
      .mockResolvedValue(fakeRoom());
    await reconnectRoom("room-1:token-abc");
    expect(request).toHaveBeenCalledWith("reconnect", "room-1", { reconnectionToken: "token-abc", clientVersion: CLIENT_VERSION });
  });

  it("refuses a malformed reconnection token", async () => {
    await expect(reconnectRoom("no-colon")).rejects.toThrow(/reconnection token/i);
  });
});

describe("fetchClientConfig", () => {
  it("reads the minimum and the store links", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ minClientVersion: "1.2.0", appStoreUrl: "https://apps.apple.com/app/id1", playStoreUrl: null, serverVersion: "1.2.0" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchClientConfig()).resolves.toEqual({
      minClientVersion: "1.2.0",
      appStoreUrl: "https://apps.apple.com/app/id1",
      playStoreUrl: null,
      webViewerOnly: false,
      appCheckRequired: false,
    });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(/\/api\/client-config$/);
  });

  it("is null when the server is unreachable, too old for the endpoint, or answers junk", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await expect(fetchClientConfig()).resolves.toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "not found" }, 404)));
    await expect(fetchClientConfig()).resolves.toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 200 })));
    await expect(fetchClientConfig()).resolves.toBeNull();
  });

  it("ignores fields of the wrong type", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ minClientVersion: 5, appStoreUrl: "", playStoreUrl: ["x"], webViewerOnly: "yes", appCheckRequired: 1 })));
    await expect(fetchClientConfig()).resolves.toEqual({
      minClientVersion: null,
      appStoreUrl: null,
      playStoreUrl: null,
      webViewerOnly: false,
      appCheckRequired: false,
    });
  });
});
