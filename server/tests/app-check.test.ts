/**
 * server/tests/app-check.test.ts
 *
 * Unit tests for local Firebase App Check RS256 JWKS verification (issue #47):
 *   - env parsing (disabled by default, fail-fast when misconfigured)
 *   - valid RS256 JWT (array & string aud, allowedAppIds)
 *   - invalid/missing/expired/wrong-iss/wrong-aud/wrong-alg tokens rejected
 *     synchronously with ZERO outbound JWKS fetches
 *   - invalid signature rejection
 *   - JWKS caching, key rotation refresh, and unknown-kid cooldown
 *   - JWKS fetch failure (HTTP 5xx, network error, timeout, empty keys) fails closed
 *   - header extraction & clientOptions fallback + stripping
 */
import { createSign, generateKeyPairSync, type KeyObject } from "crypto";
import type { IncomingMessage } from "http";
import { describe, expect, it, vi } from "vitest";
import {
  APP_CHECK_HEADER,
  APP_CHECK_ISSUER_PREFIX,
  APP_CHECK_JWKS_URL,
  APP_CHECK_MAX_TOKEN_LENGTH,
  AppCheckVerifier,
  appCheckConfigFromEnv,
  extractAppCheckToken,
  stripAppCheckToken,
  type AppCheckConfig,
} from "../src/appCheck";

interface TestKeyPair {
  kid: string;
  privateKey: KeyObject;
  jwk: Record<string, unknown>;
}

function makeRsaKey(kid: string): TestKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid,
    use: "sig",
    alg: "RS256",
  };
  return { kid, privateKey, jwk };
}

function signJwt(
  key: TestKeyPair,
  payload: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = { alg: "RS256", typ: "JWT", kid: key.kid, ...headerOverrides };
  const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const sigB64 = signer.sign(key.privateKey).toString("base64url");
  return `${signingInput}.${sigB64}`;
}

function jwksResponse(keys: TestKeyPair[], cacheControl = "public, max-age=3600"): Response {
  return new Response(JSON.stringify({ keys: keys.map((k) => k.jwk) }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl,
    },
  });
}

const PROJECT_NUMBER = "123456789012";
const NOW_MS = 1_800_000_000_000;
const NOW_SEC = Math.floor(NOW_MS / 1000);

function config(overrides: Partial<AppCheckConfig> = {}): AppCheckConfig {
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

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: `${APP_CHECK_ISSUER_PREFIX}${PROJECT_NUMBER}`,
    aud: [`projects/${PROJECT_NUMBER}`, "projects/gamma-party-prod"],
    sub: "1:123456789012:ios:abcdef123456",
    iat: NOW_SEC - 60,
    exp: NOW_SEC + 3600,
    ...overrides,
  };
}

describe("appCheckConfigFromEnv", () => {
  it("returns null when APP_CHECK_REQUIRED is unset or false", () => {
    expect(appCheckConfigFromEnv({})).toBeNull();
    expect(appCheckConfigFromEnv({ APP_CHECK_REQUIRED: "" })).toBeNull();
    expect(appCheckConfigFromEnv({ APP_CHECK_REQUIRED: "false" })).toBeNull();
    expect(appCheckConfigFromEnv({ APP_CHECK_REQUIRED: "0" })).toBeNull();
  });

  it("throws when APP_CHECK_REQUIRED=true without a valid numeric FIREBASE_PROJECT_NUMBER", () => {
    expect(() => appCheckConfigFromEnv({ APP_CHECK_REQUIRED: "true" })).toThrow(/FIREBASE_PROJECT_NUMBER/);
    expect(() =>
      appCheckConfigFromEnv({ APP_CHECK_REQUIRED: "true", FIREBASE_PROJECT_NUMBER: "my-project-id" }),
    ).toThrow(/FIREBASE_PROJECT_NUMBER/);
  });

  it("parses valid configuration with sensible defaults and overrides", () => {
    expect(
      appCheckConfigFromEnv({
        APP_CHECK_REQUIRED: "true",
        FIREBASE_PROJECT_NUMBER: "987654321",
      }),
    ).toEqual({
      projectNumber: "987654321",
      enforcePlayerJoins: true,
      allowedAppIds: null,
      jwksUrl: APP_CHECK_JWKS_URL,
      jwksTimeoutMs: 5000,
      jwksRefreshCooldownMs: 60_000,
    });

    expect(
      appCheckConfigFromEnv({
        APP_CHECK_REQUIRED: "1",
        FIREBASE_PROJECT_NUMBER: "987654321",
        APP_CHECK_ENFORCE_PLAYER_JOINS: "false",
        APP_CHECK_ALLOWED_APP_IDS: "1:987654321:ios:aaa, 1:987654321:android:bbb",
        APP_CHECK_JWKS_TIMEOUT_MS: "2500",
        APP_CHECK_JWKS_REFRESH_COOLDOWN_MS: "15000",
      }),
    ).toEqual({
      projectNumber: "987654321",
      enforcePlayerJoins: false,
      allowedAppIds: ["1:987654321:ios:aaa", "1:987654321:android:bbb"],
      jwksUrl: APP_CHECK_JWKS_URL,
      jwksTimeoutMs: 2500,
      jwksRefreshCooldownMs: 15_000,
    });
  });
});

describe("extractAppCheckToken & stripAppCheckToken", () => {
  it("prefers X-Firebase-AppCheck header over clientOptions.appCheckToken", () => {
    const req = { headers: { [APP_CHECK_HEADER]: " header-jwt " } } as unknown as IncomingMessage;
    expect(extractAppCheckToken(req, { appCheckToken: "body-jwt" })).toBe("header-jwt");
  });

  it("falls back to clientOptions.appCheckToken when header is missing", () => {
    const req = { headers: {} } as unknown as IncomingMessage;
    expect(extractAppCheckToken(req, { appCheckToken: "body-jwt" })).toBe("body-jwt");
    expect(extractAppCheckToken(undefined, { appCheckToken: "body-jwt" })).toBe("body-jwt");
  });

  it("rejects ambiguous duplicate X-Firebase-AppCheck headers", () => {
    const req = { headers: { [APP_CHECK_HEADER]: ["tok-a", "tok-b"] } } as unknown as IncomingMessage;
    expect(extractAppCheckToken(req, { appCheckToken: "body-jwt" })).toBeUndefined();
  });

  it("strips appCheckToken without mutating the input object", () => {
    const input = { role: "player", name: "Alex", appCheckToken: "jwt-secret" };
    const stripped = stripAppCheckToken(input);
    expect(stripped).toEqual({ role: "player", name: "Alex" });
    expect(input.appCheckToken).toBe("jwt-secret");
  });
});

describe("AppCheckVerifier", () => {
  const key1 = makeRsaKey("kid-1");
  const key2 = makeRsaKey("kid-2");

  it("verifies a valid RS256 App Check JWT and caches JWKS across calls", async () => {
    const fetchMock = vi.fn(async () => jwksResponse([key1]));
    const verifier = new AppCheckVerifier(config(), fetchMock as unknown as typeof fetch);

    const tokenArrayAud = signJwt(key1, validPayload());
    const tokenStringAud = signJwt(key1, validPayload({ aud: `projects/${PROJECT_NUMBER}` }));

    expect(await verifier.verify(tokenArrayAud, NOW_MS)).toBe("ok");
    expect(await verifier.verify(tokenStringAud, NOW_MS + 1000)).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      APP_CHECK_JWKS_URL,
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("rejects missing, malformed, overlong, expired, wrong-iss, wrong-aud, wrong-alg, and disallowed-sub tokens with zero outbound calls", async () => {
    const fetchMock = vi.fn(async () => jwksResponse([key1]));
    const verifier = new AppCheckVerifier(
      config({ allowedAppIds: ["1:123456789012:ios:abcdef123456"] }),
      fetchMock as unknown as typeof fetch,
    );

    const badTokens: unknown[] = [
      undefined,
      null,
      "",
      "   ",
      12345,
      "not-a-jwt",
      "a.b",
      "a.b.c.d",
      "a".repeat(APP_CHECK_MAX_TOKEN_LENGTH + 1),
      signJwt(key1, validPayload({ exp: NOW_SEC })), // expired right now
      signJwt(key1, validPayload({ exp: NOW_SEC - 10 })), // expired
      signJwt(key1, validPayload({ nbf: NOW_SEC + 60 })), // not yet valid
      signJwt(key1, validPayload({ iss: `${APP_CHECK_ISSUER_PREFIX}999999999999` })), // wrong iss
      signJwt(key1, validPayload({ iss: "https://evil.example.com/123456789012" })), // evil iss
      signJwt(key1, validPayload({ aud: ["projects/999999999999"] })), // wrong aud
      signJwt(key1, validPayload({ aud: [] })), // empty aud
      signJwt(key1, validPayload({ sub: "" })), // empty sub
      signJwt(key1, validPayload({ sub: "1:123456789012:ios:other-app" })), // disallowed sub
      signJwt(key1, validPayload(), { alg: "HS256" }), // algorithm confusion
      signJwt(key1, validPayload(), { alg: "none" }), // unsigned alg
      signJwt(key1, validPayload(), { typ: "JWE" }), // wrong typ
      signJwt(key1, validPayload(), { kid: "" }), // missing kid
    ];

    for (const token of badTokens) {
      expect(await verifier.verify(token, NOW_MS)).toBe("invalid");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects tokens with tampered payloads or signatures from another key", async () => {
    const fetchMock = vi.fn(async () => jwksResponse([key1]));
    const verifier = new AppCheckVerifier(config(), fetchMock as unknown as typeof fetch);

    // Signed by key2, but claims kid-1
    const wrongKeyToken = signJwt(key2, validPayload(), { kid: key1.kid });
    expect(await verifier.verify(wrongKeyToken, NOW_MS)).toBe("invalid");

    // Valid token with a tampered payload segment
    const good = signJwt(key1, validPayload());
    const [h, , s] = good.split(".");
    const tamperedPayload = Buffer.from(JSON.stringify(validPayload({ sub: "1:123456789012:ios:tampered" }))).toString("base64url");
    expect(await verifier.verify(`${h}.${tamperedPayload}.${s}`, NOW_MS)).toBe("invalid");
  });

  it("refreshes JWKS on key rotation after cooldown, but blocks rapid unknown-kid floods", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jwksResponse([key1]))
      .mockResolvedValueOnce(jwksResponse([key1, key2]));

    const verifier = new AppCheckVerifier(
      config({ jwksRefreshCooldownMs: 60_000 }),
      fetchMock as unknown as typeof fetch,
    );

    // Warm cache with key1.
    expect(await verifier.verify(signJwt(key1, validPayload()), NOW_MS)).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unknown kid within cooldown does NOT trigger a refetch (anti-flood).
    expect(await verifier.verify(signJwt(key2, validPayload()), NOW_MS + 5_000)).toBe("invalid");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After cooldown elapses, unknown kid triggers key-rotation refresh and succeeds.
    expect(await verifier.verify(signJwt(key2, validPayload({ exp: NOW_SEC + 7200 })), NOW_MS + 65_000)).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails closed with 'unavailable' on JWKS HTTP 5xx, network errors, empty JWKS, and timeouts", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const token = signJwt(key1, validPayload());
    try {
      // HTTP 503
      const v503 = new AppCheckVerifier(
        config(),
        vi.fn(async () => new Response("err", { status: 503 })) as unknown as typeof fetch,
      );
      expect(await v503.verify(token, NOW_MS)).toBe("unavailable");

      // Network failure
      const vNet = new AppCheckVerifier(
        config(),
        vi.fn(async () => {
          throw new Error("ECONNREFUSED");
        }) as unknown as typeof fetch,
      );
      expect(await vNet.verify(token, NOW_MS)).toBe("unavailable");

      // Empty JWKS
      const vEmpty = new AppCheckVerifier(
        config(),
        vi.fn(async () => new Response(JSON.stringify({ keys: [] }), { status: 200 })) as unknown as typeof fetch,
      );
      expect(await vEmpty.verify(token, NOW_MS)).toBe("unavailable");

      // Timeout / abort
      const slowFetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          rej(err);
        });
      }));
      const vTimeout = new AppCheckVerifier(
        config({ jwksTimeoutMs: 25 }),
        slowFetch as unknown as typeof fetch,
      );
      expect(await vTimeout.verify(token, NOW_MS)).toBe("unavailable");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
