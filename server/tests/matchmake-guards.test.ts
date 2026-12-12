/**
 * server/tests/matchmake-guards.test.ts
 *
 * LAUNCH-02/04: the checks wrapped around Colyseus' matchmaking controller —
 * which methods are version-checked, which count as creating a room, and
 * that a failed creation gives its count back. The real-server path is in
 * launch-guards.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchMaker } from "@colyseus/core";
import type { IncomingMessage } from "http";
import { createCidrMatcher, DEFAULT_TRUSTED_PROXY_CIDRS } from "../src/clientAddress";
import {
  createLimiterFromEnv,
  guardMatchmakeRequest,
  installMatchmakeGuards,
  matchmakeGuardOptionsFromEnv,
  type MatchmakeGuardOptions,
} from "../src/matchmakeGuards";
import {
  ERROR_CODE_ROOM_CREATE_LIMITED,
  ERROR_CODE_UPDATE_REQUIRED,
  ROOM_CREATE_LIMITED_MESSAGE,
} from "../src/matchmakeRefusals";
import { MemoryCreationCountStore, RoomCreationLimiter } from "../src/roomCreationLimit";

function request(peer: string, headers: Record<string, string> = {}): IncomingMessage {
  return { socket: { remoteAddress: peer }, headers } as unknown as IncomingMessage;
}

function options(limit: number, header: "x-forwarded-for" | null = null): MatchmakeGuardOptions {
  return {
    clientConfig: { minClientVersion: "2.0.0" },
    addressConfig: { header, trusted: createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS) },
    createLimiter: new RoomCreationLimiter({ limit, windowSeconds: 600 }, new MemoryCreationCountStore()),
  };
}

async function codeOf(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return (err as { code?: number }).code;
  }
}

describe("guardMatchmakeRequest", () => {
  it("refuses an old build on every client method, but never a view screen", async () => {
    const opts = options(0);
    for (const method of ["create", "joinOrCreate", "join", "joinById", "reconnect"]) {
      expect(await codeOf(guardMatchmakeRequest(method, { clientVersion: "1.9.0" }, request("1.2.3.4"), opts)), method)
        .toBe(ERROR_CODE_UPDATE_REQUIRED);
    }
    expect(await codeOf(guardMatchmakeRequest("joinById", { role: "view_screen", clientVersion: "1.0.0" }, request("1.2.3.4"), opts)))
      .toBeUndefined();
    expect(await codeOf(guardMatchmakeRequest("create", { role: "player" }, request("1.2.3.4"), opts))).toBeUndefined();
    expect(await codeOf(guardMatchmakeRequest("create", { clientVersion: "2.0.0" }, request("1.2.3.4"), opts))).toBeUndefined();
  });

  it("counts creation per address, never joins or reconnects", async () => {
    const opts = options(1);
    expect(await guardMatchmakeRequest("create", {}, request("198.51.100.1"), opts)).not.toBeNull();
    for (let i = 0; i < 5; i++) {
      expect(await guardMatchmakeRequest("joinById", {}, request("198.51.100.1"), opts)).toBeNull();
      expect(await guardMatchmakeRequest("reconnect", {}, request("198.51.100.1"), opts)).toBeNull();
    }
    expect(await codeOf(guardMatchmakeRequest("create", {}, request("198.51.100.1"), opts))).toBe(ERROR_CODE_ROOM_CREATE_LIMITED);
    expect(await codeOf(guardMatchmakeRequest("joinOrCreate", {}, request("198.51.100.1"), opts))).toBe(ERROR_CODE_ROOM_CREATE_LIMITED);
    // Another address has its own allowance.
    expect(await codeOf(guardMatchmakeRequest("create", {}, request("198.51.100.2"), opts))).toBeUndefined();
  });

  it("counts the forwarded address from a trusted proxy", async () => {
    const opts = options(1, "x-forwarded-for");
    const viaProxy = (client: string) => request("10.0.0.3", { "x-forwarded-for": client });
    expect(await codeOf(guardMatchmakeRequest("create", {}, viaProxy("198.51.100.1"), opts))).toBeUndefined();
    expect(await codeOf(guardMatchmakeRequest("create", {}, viaProxy("198.51.100.2"), opts))).toBeUndefined();
    expect(await codeOf(guardMatchmakeRequest("create", {}, viaProxy("198.51.100.1"), opts))).toBe(ERROR_CODE_ROOM_CREATE_LIMITED);
  });

  it("checks the version before counting a room", async () => {
    const opts = options(1);
    expect(await codeOf(guardMatchmakeRequest("create", { clientVersion: "1.0.0" }, request("198.51.100.1"), opts)))
      .toBe(ERROR_CODE_UPDATE_REQUIRED);
    expect(await codeOf(guardMatchmakeRequest("create", {}, request("198.51.100.1"), opts))).toBeUndefined();
  });
});

describe("installMatchmakeGuards", () => {
  const realInvoke = matchMaker.controller.invokeMethod;
  let inner: ReturnType<typeof vi.fn<unknown[], Promise<unknown>>>;
  let uninstall: (() => void) | null = null;

  beforeEach(() => {
    inner = vi.fn<unknown[], Promise<unknown>>(async () => ({ room: { roomId: "r1" }, sessionId: "s1" }));
    matchMaker.controller.invokeMethod = inner as unknown as typeof realInvoke;
  });

  afterEach(() => {
    uninstall?.();
    uninstall = null;
    matchMaker.controller.invokeMethod = realInvoke;
  });

  const call = (method: string, opts: unknown, peer = "198.51.100.1") =>
    matchMaker.controller.invokeMethod(method, "gamma_room", opts as never, { token: undefined, request: request(peer) } as never);

  it("refuses before Colyseus sees the request, with code and message intact", async () => {
    uninstall = installMatchmakeGuards(options(1));
    await call("create", {});
    let error: { code?: number; message?: string } | undefined;
    try {
      await call("create", {});
    } catch (err) {
      error = err as typeof error;
    }
    expect(error?.code).toBe(ERROR_CODE_ROOM_CREATE_LIMITED);
    expect(error?.message).toBe(ROOM_CREATE_LIMITED_MESSAGE);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("gives the count back when the room could not be created", async () => {
    uninstall = installMatchmakeGuards(options(1));
    inner.mockRejectedValueOnce(Object.assign(new Error("Servers are busy"), { code: 4015 }));
    expect(await codeOf(call("create", {}))).toBe(4015);
    expect(await codeOf(call("create", {}))).toBeUndefined();
    expect(inner).toHaveBeenCalledTimes(2);
  });

  it("passes everything else through unchanged", async () => {
    uninstall = installMatchmakeGuards(options(1));
    await call("joinById", { role: "player", name: "A" });
    expect(inner).toHaveBeenCalledWith("joinById", "gamma_room", { role: "player", name: "A" }, expect.anything());
  });

  it("can be replaced and removed", async () => {
    installMatchmakeGuards(options(0));
    uninstall = installMatchmakeGuards(options(1));
    await call("create", {});
    expect(await codeOf(call("create", {}))).toBe(ERROR_CODE_ROOM_CREATE_LIMITED);
    uninstall();
    uninstall = null;
    expect(matchMaker.controller.invokeMethod).toBe(inner);
  });
});

describe("configuration", () => {
  it("has no limiter unless a limit is set", () => {
    expect(createLimiterFromEnv(undefined, {})).toBeNull();
    expect(createLimiterFromEnv(undefined, { ROOM_CREATE_PER_ADDRESS_LIMIT: "0" })).toBeNull();
  });

  it("counts in Redis when the presence can, otherwise in memory", async () => {
    const incrWithExpiry = vi.fn(async () => 1);
    const redisLike = { incrWithExpiry, decrIfPresent: vi.fn(async () => {}) };
    const shared = createLimiterFromEnv(redisLike, { ROOM_CREATE_PER_ADDRESS_LIMIT: "3", ROOM_CREATE_WINDOW_SECONDS: "90" });
    await shared!.tryCreate("198.51.100.1");
    expect(incrWithExpiry).toHaveBeenCalledWith("gamma:roomcreate:198.51.100.1", 90);

    const local = createLimiterFromEnv({}, { ROOM_CREATE_PER_ADDRESS_LIMIT: "3" });
    expect(local?.config).toEqual({ limit: 3, windowSeconds: 600 });
  });

  it("builds every guard from the environment", () => {
    const opts = matchmakeGuardOptionsFromEnv(undefined, { MIN_CLIENT_VERSION: "1.2.0", CLIENT_IP_HEADER: "cf-connecting-ip" });
    expect(opts.clientConfig.minClientVersion).toBe("1.2.0");
    expect(opts.addressConfig.header).toBe("cf-connecting-ip");
    expect(opts.createLimiter).toBeNull();
  });
});
