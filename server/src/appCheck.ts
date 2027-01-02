/**
 * server/src/appCheck.ts
 *
 * Optional local Firebase App Check JWT verification (issue #47).
 *
 * Disabled when APP_CHECK_REQUIRED is unset/false so existing deployments,
 * local development, and tests behave unchanged. When enabled, verifies
 * RS256 App Check JWTs locally against Google's cached JWKS endpoint
 * (`https://firebaseappcheck.googleapis.com/v1/jwks`) using Node's built-in
 * `node:crypto` — zero outbound network calls for missing, malformed, wrong
 * issuer/audience, or expired tokens, and fail-closed if JWKS cannot be
 * fetched.
 */

import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "crypto";
import type { IncomingMessage } from "http";

export const APP_CHECK_JWKS_URL = "https://firebaseappcheck.googleapis.com/v1/jwks";
export const APP_CHECK_ISSUER_PREFIX = "https://firebaseappcheck.googleapis.com/";
export const APP_CHECK_HEADER = "x-firebase-appcheck";
/** Generous cap to drop oversized header/body floods before parsing. */
export const APP_CHECK_MAX_TOKEN_LENGTH = 8192;
export const DEFAULT_APP_CHECK_JWKS_TIMEOUT_MS = 5000;
/** Firebase docs recommend caching App Check public keys for up to 6 hours. */
export const DEFAULT_APP_CHECK_JWKS_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MIN_APP_CHECK_JWKS_CACHE_TTL_MS = 60 * 1000;
/** Minimum interval between unknown-kid refresh attempts to prevent JWKS floods. */
export const DEFAULT_APP_CHECK_JWKS_REFRESH_COOLDOWN_MS = 60 * 1000;
const APP_CHECK_NBF_CLOCK_SKEW_SECONDS = 5;

const BASE64URL_PART_RE = /^[A-Za-z0-9_-]+$/;
const PROJECT_NUMBER_RE = /^\d+$/;

export interface AppCheckConfig {
  /** Numeric Firebase project number (used for `iss` and `aud` validation). */
  projectNumber: string;
  /**
   * When true (default), require App Check on non-creating player joins and
   * reconnects as well as room creation. `view_screen` `joinById` is always
   * exempt so TV/laptop browsers can connect by room code.
   */
  enforcePlayerJoins: boolean;
  /** Optional allowlist of Firebase App IDs (`sub` claim); null = any app in project. */
  allowedAppIds: string[] | null;
  /** JWKS endpoint URL (defaults to Firebase App Check JWKS). */
  jwksUrl: string;
  /** Outbound timeout for fetching the JWKS document in milliseconds. */
  jwksTimeoutMs: number;
  /** Cooldown in milliseconds between unknown-kid JWKS refresh attempts. */
  jwksRefreshCooldownMs: number;
}

export type AppCheckVerifyOutcome = "ok" | "invalid" | "unavailable";

function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed) return fallback;
  if (trimmed === "true" || trimmed === "1") return true;
  if (trimmed === "false" || trimmed === "0") return false;
  return fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

function parseAllowedAppIds(raw: string | undefined): string[] | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const ids = trimmed
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length > 0 ? ids : null;
}

/**
 * Parse Firebase App Check configuration from environment variables.
 * Returns `null` when `APP_CHECK_REQUIRED` is unset or false (disabled).
 * Throws when `APP_CHECK_REQUIRED=true` without a valid numeric
 * `FIREBASE_PROJECT_NUMBER` so misconfigured pods fail fast at boot.
 */
export function appCheckConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AppCheckConfig | null {
  if (!parseBooleanFlag(env.APP_CHECK_REQUIRED, false)) return null;

  const projectNumber = env.FIREBASE_PROJECT_NUMBER?.trim() ?? "";
  if (!PROJECT_NUMBER_RE.test(projectNumber)) {
    throw new Error(
      "[gamma] APP_CHECK_REQUIRED is true, but FIREBASE_PROJECT_NUMBER is missing or not a numeric project number",
    );
  }

  return {
    projectNumber,
    enforcePlayerJoins: parseBooleanFlag(env.APP_CHECK_ENFORCE_PLAYER_JOINS, true),
    allowedAppIds: parseAllowedAppIds(env.APP_CHECK_ALLOWED_APP_IDS),
    jwksUrl: APP_CHECK_JWKS_URL,
    jwksTimeoutMs: parsePositiveInt(env.APP_CHECK_JWKS_TIMEOUT_MS, DEFAULT_APP_CHECK_JWKS_TIMEOUT_MS),
    jwksRefreshCooldownMs: parseNonNegativeInt(
      env.APP_CHECK_JWKS_REFRESH_COOLDOWN_MS,
      DEFAULT_APP_CHECK_JWKS_REFRESH_COOLDOWN_MS,
    ),
  };
}

/**
 * Read the App Check token from the preferred `X-Firebase-AppCheck` HTTP
 * header, falling back to `clientOptions.appCheckToken` when the header is
 * absent.
 */
export function extractAppCheckToken(
  request: IncomingMessage | undefined,
  clientOptions: unknown,
): unknown {
  const headerValue = request?.headers?.[APP_CHECK_HEADER];
  if (typeof headerValue === "string" && headerValue.trim()) {
    return headerValue.trim();
  }
  if (Array.isArray(headerValue)) {
    const nonEmpty = headerValue.map((v) => v.trim()).filter(Boolean);
    if (nonEmpty.length === 1) return nonEmpty[0];
    if (nonEmpty.length > 1) return undefined; // Ambiguous duplicate header → fail closed.
  }
  if (!clientOptions || typeof clientOptions !== "object") return undefined;
  return (clientOptions as Record<string, unknown>).appCheckToken;
}

/**
 * Return a shallow copy of `clientOptions` without `appCheckToken` so the
 * attestation token is never forwarded into room creation options or logged.
 */
export function stripAppCheckToken<T>(clientOptions: T): T {
  if (!clientOptions || typeof clientOptions !== "object" || Array.isArray(clientOptions)) {
    return clientOptions;
  }
  const obj = clientOptions as Record<string, unknown>;
  if (!("appCheckToken" in obj)) return clientOptions;
  const copy: Record<string, unknown> = { ...obj };
  delete copy.appCheckToken;
  return copy as T;
}

interface ParsedAppCheckJwt {
  kid: string;
  signingInput: string;
  signature: Buffer;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Parse and validate all non-cryptographic JWT claims synchronously before
 * touching the JWKS cache or network. Any malformed, expired, wrong-alg,
 * wrong-iss, or wrong-aud token is rejected here with zero outbound calls.
 */
function parseAndValidateClaims(
  token: unknown,
  config: AppCheckConfig,
  nowSeconds: number,
): ParsedAppCheckJwt | null {
  if (typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > APP_CHECK_MAX_TOKEN_LENGTH) return null;

  const parts = trimmed.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (
    !headerB64 ||
    !payloadB64 ||
    !sigB64 ||
    !BASE64URL_PART_RE.test(headerB64) ||
    !BASE64URL_PART_RE.test(payloadB64) ||
    !BASE64URL_PART_RE.test(sigB64)
  ) {
    return null;
  }

  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) return null;

  // Enforce RS256 + JWT type + non-empty kid (guards against alg=none / HMAC confusion).
  if (header.alg !== "RS256") return null;
  if (header.typ !== "JWT") return null;
  if (typeof header.kid !== "string" || !header.kid.trim() || header.kid.length > 128) return null;

  // Issuer must match Firebase App Check for this exact project number.
  const expectedIss = `${APP_CHECK_ISSUER_PREFIX}${config.projectNumber}`;
  if (payload.iss !== expectedIss) return null;

  // Audience in Firebase App Check tokens is an array containing `projects/<projectNumber>`.
  const expectedAud = `projects/${config.projectNumber}`;
  const aud = payload.aud;
  const audMatches = Array.isArray(aud)
    ? aud.includes(expectedAud)
    : typeof aud === "string" && aud === expectedAud;
  if (!audMatches) return null;

  // Subject is the Firebase App ID and must be a non-empty string.
  if (typeof payload.sub !== "string" || !payload.sub.trim()) return null;
  if (config.allowedAppIds && !config.allowedAppIds.includes(payload.sub)) return null;

  // Expiration is mandatory and must be strictly in the future.
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSeconds) {
    return null;
  }

  if (payload.nbf !== undefined) {
    if (
      typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf > nowSeconds + APP_CHECK_NBF_CLOCK_SKEW_SECONDS
    ) {
      return null;
    }
  }

  if (payload.iat !== undefined) {
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
      return null;
    }
  }

  let signature: Buffer;
  try {
    signature = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }
  if (signature.length === 0) return null;

  return {
    kid: header.kid,
    signingInput: `${headerB64}.${payloadB64}`,
    signature,
  };
}

function parseMaxAgeMs(cacheControl: string | null): number {
  if (!cacheControl) return DEFAULT_APP_CHECK_JWKS_CACHE_TTL_MS;
  const match = /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl);
  if (!match) return DEFAULT_APP_CHECK_JWKS_CACHE_TTL_MS;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return MIN_APP_CHECK_JWKS_CACHE_TTL_MS;
  const ms = seconds * 1000;
  return Math.max(MIN_APP_CHECK_JWKS_CACHE_TTL_MS, Math.min(DEFAULT_APP_CHECK_JWKS_CACHE_TTL_MS, ms));
}

interface JwksResponse {
  keys?: unknown;
}

function parseJwks(body: unknown): Map<string, KeyObject> {
  const keys = new Map<string, KeyObject>();
  if (!isPlainObject(body)) return keys;
  const rawKeys = (body as JwksResponse).keys;
  if (!Array.isArray(rawKeys)) return keys;

  for (const entry of rawKeys) {
    if (!isPlainObject(entry)) continue;
    if (entry.kty !== "RSA") continue;
    if (typeof entry.kid !== "string" || !entry.kid.trim()) continue;
    if (entry.use !== undefined && entry.use !== "sig") continue;
    if (entry.alg !== undefined && entry.alg !== "RS256") continue;
    try {
      const publicKey = createPublicKey({ key: entry as unknown as JsonWebKey, format: "jwk" });
      keys.set(entry.kid, publicKey);
    } catch {
      // Ignore malformed JWK entry.
    }
  }
  return keys;
}

interface CachedJwks {
  keys: Map<string, KeyObject>;
  fetchedAtMs: number;
  expiresAtMs: number;
}

/**
 * Stateful verifier with an in-memory JWKS cache, in-flight fetch deduplication,
 * and cooldown-gated key-rotation refresh.
 */
export class AppCheckVerifier {
  private cache: CachedJwks | null = null;
  private inFlight: Promise<CachedJwks | null> | null = null;
  private lastFetchAttemptMs = 0;

  constructor(
    public readonly config: AppCheckConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  clearCache(): void {
    this.cache = null;
    this.inFlight = null;
    this.lastFetchAttemptMs = 0;
  }

  private async fetchJwks(nowMs: number): Promise<CachedJwks | null> {
    if (this.inFlight) return this.inFlight;
    this.lastFetchAttemptMs = nowMs;

    const task = (async (): Promise<CachedJwks | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.config.jwksTimeoutMs);
      try {
        const res = await this.fetchImpl(this.config.jwksUrl, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!res.ok) {
          console.warn(`[gamma] app check JWKS fetch returned HTTP ${res.status}`);
          return null;
        }
        const body: unknown = await res.json();
        const keys = parseJwks(body);
        if (keys.size === 0) {
          console.warn("[gamma] app check JWKS response contained no usable RSA keys");
          return null;
        }
        const ttlMs = parseMaxAgeMs(res.headers.get("cache-control"));
        const updated: CachedJwks = {
          keys,
          fetchedAtMs: nowMs,
          expiresAtMs: nowMs + ttlMs,
        };
        this.cache = updated;
        return updated;
      } catch (err) {
        const reason = err instanceof Error ? err.name : "error";
        console.warn(`[gamma] app check JWKS fetch failed (${reason})`);
        return null;
      } finally {
        clearTimeout(timer);
        this.inFlight = null;
      }
    })();

    this.inFlight = task;
    return task;
  }

  private async resolveKey(kid: string, nowMs: number): Promise<{ key: KeyObject | null; unavailable: boolean }> {
    const cacheValid = this.cache !== null && nowMs < this.cache.expiresAtMs;
    if (cacheValid) {
      const cachedKey = this.cache!.keys.get(kid);
      if (cachedKey) return { key: cachedKey, unavailable: false };

      // Unknown kid against a fresh cache: allow a single refresh if the
      // cooldown has elapsed (handles real Google key rotation while blocking
      // forged-kid JWKS fetch floods).
      if (nowMs - this.lastFetchAttemptMs < this.config.jwksRefreshCooldownMs) {
        return { key: null, unavailable: false };
      }
      const refreshed = await this.fetchJwks(nowMs);
      if (!refreshed) return { key: null, unavailable: true };
      return { key: refreshed.keys.get(kid) ?? null, unavailable: false };
    }

    const fetched = await this.fetchJwks(nowMs);
    if (!fetched) return { key: null, unavailable: true };
    return { key: fetched.keys.get(kid) ?? null, unavailable: false };
  }

  /**
   * Verify a Firebase App Check JWT locally.
   *
   * - `"ok"`          valid signature and claims for `config.projectNumber`
   * - `"invalid"`     missing, malformed, expired, wrong claims, unknown kid, or bad signature
   * - `"unavailable"` JWKS could not be fetched/parsed (fail closed)
   */
  async verify(token: unknown, nowMs: number = Date.now()): Promise<AppCheckVerifyOutcome> {
    const parsed = parseAndValidateClaims(token, this.config, Math.floor(nowMs / 1000));
    if (!parsed) return "invalid";

    const { key, unavailable } = await this.resolveKey(parsed.kid, nowMs);
    if (unavailable) return "unavailable";
    if (!key) return "invalid";

    try {
      const valid = verify(
        "RSA-SHA256",
        Buffer.from(parsed.signingInput, "ascii"),
        key,
        parsed.signature,
      );
      return valid ? "ok" : "invalid";
    } catch {
      return "invalid";
    }
  }
}
