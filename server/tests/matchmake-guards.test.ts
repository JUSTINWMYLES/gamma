/**
 * server/tests/matchmake-guards.test.ts
 *
 * LAUNCH-02/04: the checks wrapped around Colyseus' matchmaking controller —
 * which methods are version-checked, which count as creating a room, and
 * that a failed creation gives its count back. The real-server path is in
 * launch-guards.test.ts.
 */
import { createSign, generateKeyPairSync } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchMaker } from "@colyseus/core";
import type { IncomingMessage } from "http";
import {
  APP_CHECK_HEADER,
  APP_CHECK_ISSUER_PREFIX,
  APP_CHECK_JWKS_URL,
  AppCheckVerifier,
  type AppCheckConfig,
} from "../src/appCheck";
import { createCidrMatcher, DEFAULT_TRUSTED_PROXY_CIDRS } from "../src/clientAddress";
import {
  createLimiterFromEnv,
  guardMatchmakeRequest,
  installMatchmakeGuards,
  matchmakeGuardOptionsFromEnv,
  type MatchmakeGuardOptions,
} from "../src/matchmakeGuards";
import {
  APP_CHECK_FAILED_MESSAGE,
  APP_CHECK_UNAVAILABLE_MESSAGE,
  ERROR_CODE_APP_CHECK_FAILED,
  ERROR_CODE_ROOM_CREATE_LIMITED,
  ERROR_CODE_TURNSTILE_FAILED,
  ERROR_CODE_UPDATE_REQUIRED,
  ROOM_CREATE_LIMITED_MESSAGE,
  TURNSTILE_FAILED_MESSAGE,
  TURNSTILE_UNAVAILABLE_MESSAGE,
} from "../src/matchmakeRefusals";
import { MemoryCreationCountStore, RoomCreationLimiter } from "../src/roomCreationLimit";
import {
  TURNSTILE_MAX_TOKEN_LENGTH,
  TURNSTILE_SITEVERIFY_URL,
  turnstileConfigFromEnv,
  type TurnstileConfig,
} from "../src/turnstile";

function request(peer: string, headers: Record<string, string> = {}): IncomingMessage {
  return { socket: { remoteAddress: peer }, headers } as unknown as IncomingMessage;
}

function options(
  limit: number,
  header: "x-forwarded-for" | "cf-connecting-ip" | null = null,
  extra: Partial<MatchmakeGuardOptions> = {},
): MatchmakeGuardOptions {
  return {
    clientConfig: { minClientVersion: "2.0.0" },
    addressConfig: { header, trusted: createCidrMatcher(DEFAULT_TRUSTED_PROXY_CIDRS) },
    createLimiter: new RoomCreationLimiter({ limit, windowSeconds: 600 }, new MemoryCreationCountStore()),
    ...extra,
  };
}

function turnstileConfig(overrides: Partial<TurnstileConfig> = {}): TurnstileConfig {
  return {
    secretKey: "test-secret-key",
    expectedHostname: "gammagames.xyz",
    timeoutMs: 200,
    verifyUrl: TURNSTILE_SITEVERIFY_URL,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function codeOf(p: Promise<unknown>): Promise<number | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return (err as { code?: number }).code;
  }
}

async function errorOf(p: Promise<unknown>): Promise<{ code?: number; message?: string } | undefined> {
  try {
    await p;
    return undefined;
  } catch (err) {
    return err as { code?: number; message?: string };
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

  describe("Turnstile verification", () => {
    it("is completely disabled when turnstile config is null/undefined", async () => {
      const fetchMock = vi.fn();
      const opts = options(0, null, { turnstile: null, turnstileFetch: fetchMock as unknown as typeof fetch });
      expect(await guardMatchmakeRequest("create", {}, request("198.51.100.1"), opts)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("verifies valid tokens on create and joinOrCreate with resolved remoteip and skips joins/reconnects", async () => {
      const fetchMock = vi.fn(async () => jsonResponse({ success: true, hostname: "gammagames.xyz" }));
      const opts = options(0, "cf-connecting-ip", {
        turnstile: turnstileConfig(),
        turnstileFetch: fetchMock as unknown as typeof fetch,
      });
      const viaCf = request("10.0.0.5", { "cf-connecting-ip": "203.0.113.42" });

      expect(await guardMatchmakeRequest("create", { turnstileToken: "valid-token-1" }, viaCf, opts)).toBeNull();
      expect(await guardMatchmakeRequest("joinOrCreate", { turnstileToken: "valid-token-2" }, viaCf, opts)).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(TURNSTILE_SITEVERIFY_URL);
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        secret: "test-secret-key",
        response: "valid-token-1",
        remoteip: "203.0.113.42",
      });

      // Joins and reconnects never require Turnstile.
      expect(await guardMatchmakeRequest("join", {}, viaCf, opts)).toBeNull();
      expect(await guardMatchmakeRequest("joinById", {}, viaCf, opts)).toBeNull();
      expect(await guardMatchmakeRequest("reconnect", {}, viaCf, opts)).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("rejects missing, empty, non-string, or overlong tokens without calling siteverify or burning a limiter ticket", async () => {
      const fetchMock = vi.fn(async () => jsonResponse({ success: true, hostname: "gammagames.xyz" }));
      const opts = options(1, null, {
        turnstile: turnstileConfig(),
        turnstileFetch: fetchMock as unknown as typeof fetch,
      });

      for (const bad of [{}, { turnstileToken: "" }, { turnstileToken: "   " }, { turnstileToken: 123 }, { turnstileToken: "a".repeat(TURNSTILE_MAX_TOKEN_LENGTH + 1) }]) {
        const err = await errorOf(guardMatchmakeRequest("create", bad, request("198.51.100.1"), opts));
        expect(err?.code).toBe(ERROR_CODE_TURNSTILE_FAILED);
        expect(err?.message).toBe(TURNSTILE_FAILED_MESSAGE);
      }
      expect(fetchMock).not.toHaveBeenCalled();

      // The single room-creation allowance is still intact.
      expect(await guardMatchmakeRequest("create", { turnstileToken: "good-token" }, request("198.51.100.1"), opts)).not.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("refuses when siteverify returns success=false without burning a limiter ticket", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ success: false, "error-codes": ["invalid-input-response"] }))
        .mockResolvedValueOnce(jsonResponse({ success: true, hostname: "gammagames.xyz" }));
      const opts = options(1, null, {
        turnstile: turnstileConfig(),
        turnstileFetch: fetchMock as unknown as typeof fetch,
      });

      const err = await errorOf(guardMatchmakeRequest("create", { turnstileToken: "bad-token" }, request("198.51.100.1"), opts));
      expect(err?.code).toBe(ERROR_CODE_TURNSTILE_FAILED);
      expect(err?.message).toBe(TURNSTILE_FAILED_MESSAGE);

      // Next request with a valid token still gets the room-creation ticket.
      expect(await guardMatchmakeRequest("create", { turnstileToken: "good-token" }, request("198.51.100.1"), opts)).not.toBeNull();
    });

    it("refuses when siteverify hostname does not match expectedHostname", async () => {
      const fetchMock = vi.fn(async () => jsonResponse({ success: true, hostname: "evil.example.com" }));
      const opts = options(0, null, {
        turnstile: turnstileConfig({ expectedHostname: "gammagames.xyz" }),
        turnstileFetch: fetchMock as unknown as typeof fetch,
      });

      const err = await errorOf(guardMatchmakeRequest("create", { turnstileToken: "other-site-token" }, request("198.51.100.1"), opts));
      expect(err?.code).toBe(ERROR_CODE_TURNSTILE_FAILED);
      expect(err?.message).toBe(TURNSTILE_FAILED_MESSAGE);
    });

    it("fails closed on siteverify HTTP 5xx, network errors, and timeouts", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // HTTP 500
        const err500 = await errorOf(
          guardMatchmakeRequest(
            "create",
            { turnstileToken: "tok" },
            request("198.51.100.1"),
            options(1, null, {
              turnstile: turnstileConfig(),
              turnstileFetch: vi.fn(async () => new Response("err", { status: 503 })) as unknown as typeof fetch,
            }),
          ),
        );
        expect(err500?.code).toBe(ERROR_CODE_TURNSTILE_FAILED);
        expect(err500?.message).toBe(TURNSTILE_UNAVAILABLE_MESSAGE);

        // Network failure
        const errNet = await errorOf(
          guardMatchmakeRequest(
            "create",
            { turnstileToken: "tok" },
            request("198.51.100.1"),
            options(1, null, {
              turnstile: turnstileConfig(),
              turnstileFetch: vi.fn(async () => {
                throw new Error("ECONNRESET");
              }) as unknown as typeof fetch,
            }),
          ),
        );
        expect(errNet?.code).toBe(ERROR_CODE_TURNSTILE_FAILED);
        expect(errNet?.message).toBe(TURNSTILE_UNAVAILABLE_MESSAGE);

        // Abort/timeout
        const slowFetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("aborted");
            abortErr.name = "AbortError";
            rej(abortErr);
          });
        }));
        const errTimeout = await errorOf(
          guardMatchmakeRequest(
            "create",
            { turnstileToken: "tok" },
            request("198.51.100.1"),
            options(1, null, {
              turnstile: turnstileConfig({ timeoutMs: 25 }),
              turnstileFetch: slowFetch as unknown as typeof fetch,
            }),
          ),
        );
        expect(errTimeout?.code).toBe(ERROR_CODE_TURNSTILE_FAILED);
        expect(errTimeout?.message).toBe(TURNSTILE_UNAVAILABLE_MESSAGE);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe("Firebase App Check verification", () => {
    const PROJECT_NUMBER = "424242424242";
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = {
      ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid: "guard-kid-1",
      use: "sig",
      alg: "RS256",
    };

    function makeValidToken(): string {
      const now = Math.floor(Date.now() / 1000);
      const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "guard-kid-1" })).toString("base64url");
      const payloadB64 = Buffer.from(JSON.stringify({
        iss: `${APP_CHECK_ISSUER_PREFIX}${PROJECT_NUMBER}`,
        aud: [`projects/${PROJECT_NUMBER}`],
        sub: "1:424242424242:ios:app1",
        iat: now - 30,
        exp: now + 3600,
      })).toString("base64url");
      const input = `${headerB64}.${payloadB64}`;
      const signer = createSign("RSA-SHA256");
      signer.update(input);
      signer.end();
      return `${input}.${signer.sign(privateKey).toString("base64url")}`;
    }

    function appCheckConfig(overrides: Partial<AppCheckConfig> = {}): AppCheckConfig {
      return {
        projectNumber: PROJECT_NUMBER,
        enforcePlayerJoins: true,
        allowedAppIds: null,
        jwksUrl: APP_CHECK_JWKS_URL,
        jwksTimeoutMs: 200,
        jwksRefreshCooldownMs: 60_000,
        ...overrides,
      };
    }

    function jwksFetch() {
      return vi.fn(async () => jsonResponse({ keys: [jwk] }));
    }

    it("is completely disabled when appCheck config is null/undefined", async () => {
      const fetchMock = jwksFetch();
      const opts = options(0, null, { appCheck: null, appCheckFetch: fetchMock as unknown as typeof fetch });
      expect(await guardMatchmakeRequest("create", { role: "player" }, request("198.51.100.1"), opts)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects create and joinOrCreate without a valid token (4017) before burning a limiter ticket", async () => {
      const fetchMock = jwksFetch();
      const cfg = appCheckConfig();
      const verifier = new AppCheckVerifier(cfg, fetchMock as unknown as typeof fetch);
      const opts = options(1, null, { appCheck: cfg, appCheckVerifier: verifier });

      for (const method of ["create", "joinOrCreate"]) {
        const err = await errorOf(guardMatchmakeRequest(method, { role: "player" }, request("198.51.100.1"), opts));
        expect(err?.code).toBe(ERROR_CODE_APP_CHECK_FAILED);
        expect(err?.message).toBe(APP_CHECK_FAILED_MESSAGE);
      }
      expect(fetchMock).not.toHaveBeenCalled();

      // View screens can never invoke creating methods even with a valid token.
      const valid = makeValidToken();
      const viewerCreate = await errorOf(
        guardMatchmakeRequest(
          "create",
          { role: "view_screen" },
          request("198.51.100.1", { [APP_CHECK_HEADER]: valid }),
          opts,
        ),
      );
      expect(viewerCreate?.code).toBe(ERROR_CODE_APP_CHECK_FAILED);

      // The single room-creation allowance is still intact for a valid player create.
      const ticket = await guardMatchmakeRequest(
        "create",
        { role: "player" },
        request("198.51.100.1", { [APP_CHECK_HEADER]: valid }),
        opts,
      );
      expect(ticket).not.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("enforces App Check on player joinById and reconnect, while exempting view_screen joinById", async () => {
      const fetchMock = jwksFetch();
      const cfg = appCheckConfig({ enforcePlayerJoins: true });
      const verifier = new AppCheckVerifier(cfg, fetchMock as unknown as typeof fetch);
      const opts = options(0, null, { appCheck: cfg, appCheckVerifier: verifier });
      const valid = makeValidToken();

      // View screens (both canonical and legacy alias) join existing rooms without App Check.
      expect(await guardMatchmakeRequest("joinById", { role: "view_screen" }, request("198.51.100.1"), opts)).toBeNull();
      expect(await guardMatchmakeRequest("joinById", { role: "viewer" }, request("198.51.100.1"), opts)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();

      // Player joins and reconnects require a valid token.
      expect(await codeOf(guardMatchmakeRequest("joinById", { role: "player" }, request("198.51.100.1"), opts)))
        .toBe(ERROR_CODE_APP_CHECK_FAILED);
      expect(await codeOf(guardMatchmakeRequest("reconnect", { reconnectionToken: "t" }, request("198.51.100.1"), opts)))
        .toBe(ERROR_CODE_APP_CHECK_FAILED);

      // With valid X-Firebase-AppCheck header they succeed.
      expect(
        await guardMatchmakeRequest(
          "joinById",
          { role: "player" },
          request("198.51.100.1", { [APP_CHECK_HEADER]: valid }),
          opts,
        ),
      ).toBeNull();
      expect(
        await guardMatchmakeRequest(
          "reconnect",
          { reconnectionToken: "t" },
          request("198.51.100.1", { [APP_CHECK_HEADER]: valid }),
          opts,
        ),
      ).toBeNull();
    });

    it("allows player joins without App Check when enforcePlayerJoins=false", async () => {
      const cfg = appCheckConfig({ enforcePlayerJoins: false });
      const verifier = new AppCheckVerifier(cfg, jwksFetch() as unknown as typeof fetch);
      const opts = options(0, null, { appCheck: cfg, appCheckVerifier: verifier });

      expect(await guardMatchmakeRequest("joinById", { role: "player" }, request("198.51.100.1"), opts)).toBeNull();
      expect(await codeOf(guardMatchmakeRequest("create", { role: "player" }, request("198.51.100.1"), opts)))
        .toBe(ERROR_CODE_APP_CHECK_FAILED);
    });

    it("coexists with Turnstile: valid App Check satisfies bot check without calling siteverify", async () => {
      const turnstileFetch = vi.fn(async () => jsonResponse({ success: true, hostname: "gammagames.xyz" }));
      const cfg = appCheckConfig();
      const verifier = new AppCheckVerifier(cfg, jwksFetch() as unknown as typeof fetch);
      const opts = options(0, null, {
        appCheck: cfg,
        appCheckVerifier: verifier,
        turnstile: turnstileConfig(),
        turnstileFetch: turnstileFetch as unknown as typeof fetch,
      });

      const valid = makeValidToken();
      expect(
        await guardMatchmakeRequest(
          "create",
          { role: "player" },
          request("198.51.100.1", { [APP_CHECK_HEADER]: valid }),
          opts,
        ),
      ).toBeNull();
      expect(turnstileFetch).not.toHaveBeenCalled();
    });

    it("fails closed with 4017 unavailable message when JWKS fetch fails", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const cfg = appCheckConfig();
        const verifier = new AppCheckVerifier(
          cfg,
          vi.fn(async () => new Response("err", { status: 503 })) as unknown as typeof fetch,
        );
        const opts = options(0, null, { appCheck: cfg, appCheckVerifier: verifier });
        const err = await errorOf(
          guardMatchmakeRequest(
            "create",
            { role: "player" },
            request("198.51.100.1", { [APP_CHECK_HEADER]: makeValidToken() }),
            opts,
          ),
        );
        expect(err?.code).toBe(ERROR_CODE_APP_CHECK_FAILED);
        expect(err?.message).toBe(APP_CHECK_UNAVAILABLE_MESSAGE);
      } finally {
        warnSpy.mockRestore();
      }
    });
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

  it("strips turnstileToken and appCheckToken before forwarding clientOptions to Colyseus", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ success: true, hostname: "gammagames.xyz" }));
    uninstall = installMatchmakeGuards(
      options(0, null, {
        turnstile: turnstileConfig(),
        turnstileFetch: fetchMock as unknown as typeof fetch,
      }),
    );
    await call("create", {
      role: "player",
      name: "A",
      turnstileToken: "secret-single-use-token",
      appCheckToken: "app-check-jwt",
    });
    expect(inner).toHaveBeenCalledWith("create", "gamma_room", { role: "player", name: "A" }, expect.anything());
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
    expect(opts.turnstile).toBeNull();
    expect(opts.appCheck).toBeNull();
  });

  it("parses Turnstile config and skips loopback origins when deriving expectedHostname", () => {
    expect(turnstileConfigFromEnv({})).toBeNull();
    expect(turnstileConfigFromEnv({ TURNSTILE_SECRET_KEY: "   " })).toBeNull();

    const derived = turnstileConfigFromEnv({
      TURNSTILE_SECRET_KEY: "sec-123",
      ALLOWED_ORIGINS: "capacitor://localhost,https://localhost,http://gamma.local,https://gammagames.xyz",
    });
    expect(derived).toEqual({
      secretKey: "sec-123",
      expectedHostname: "gammagames.xyz",
      timeoutMs: 5000,
      verifyUrl: TURNSTILE_SITEVERIFY_URL,
    });

    const explicit = turnstileConfigFromEnv({
      TURNSTILE_SECRET_KEY: "sec-123",
      TURNSTILE_EXPECTED_HOSTNAME: "https://Play.GammaGames.xyz:443/path",
      ALLOWED_ORIGINS: "https://other.example.com",
      TURNSTILE_VERIFY_TIMEOUT_MS: "2500",
    });
    expect(explicit).toEqual({
      secretKey: "sec-123",
      expectedHostname: "play.gammagames.xyz",
      timeoutMs: 2500,
      verifyUrl: TURNSTILE_SITEVERIFY_URL,
    });
  });
});
