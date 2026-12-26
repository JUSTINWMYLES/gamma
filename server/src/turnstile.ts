/**
 * server/src/turnstile.ts
 *
 * Optional Cloudflare Turnstile verification for room creation (issue #27).
 *
 * Disabled when TURNSTILE_SECRET_KEY is unset/empty so local development,
 * tests, and self-hosters without Cloudflare work unchanged. When enabled,
 * every `create` / `joinOrCreate` request must carry a valid single-use
 * `turnstileToken` verified against Cloudflare's siteverify API. Outbound
 * failures/timeouts fail closed so a Cloudflare outage never opens a bypass.
 */

export const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const DEFAULT_TURNSTILE_TIMEOUT_MS = 5000;
/** Cloudflare documents Turnstile response tokens as up to 2048 characters. */
export const TURNSTILE_MAX_TOKEN_LENGTH = 2048;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface TurnstileConfig {
  secretKey: string;
  /** When non-null, `siteverify` result.hostname must match (case-insensitive). */
  expectedHostname: string | null;
  /** Outbound timeout for the `siteverify` POST in milliseconds. */
  timeoutMs: number;
  /** Overrideable endpoint URL (defaults to Cloudflare's siteverify URL). */
  verifyUrl: string;
}

export type TurnstileVerifyOutcome = "ok" | "invalid" | "unavailable";

function normalizeHostname(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname.toLowerCase() || null;
    } catch {
      return null;
    }
  }
  const withoutPath = trimmed.split("/")[0] ?? "";
  const withoutPort = withoutPath.replace(/:\d+$/, "").toLowerCase();
  return withoutPort || null;
}

function deriveHostnameFromAllowedOrigins(rawOrigins: string | undefined): string | null {
  if (!rawOrigins) return null;
  for (const entry of rawOrigins.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "https:") continue;
      const host = url.hostname.toLowerCase();
      if (!host || LOOPBACK_HOSTNAMES.has(host)) continue;
      return host;
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return null;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/**
 * Parse Turnstile configuration from environment variables.
 * Returns `null` when TURNSTILE_SECRET_KEY is unset or empty (disabled).
 */
export function turnstileConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): TurnstileConfig | null {
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim() ?? "";
  if (!secretKey) return null;

  const explicitHost = env.TURNSTILE_EXPECTED_HOSTNAME
    ? normalizeHostname(env.TURNSTILE_EXPECTED_HOSTNAME)
    : null;
  const expectedHostname = explicitHost ?? deriveHostnameFromAllowedOrigins(env.ALLOWED_ORIGINS);
  const timeoutMs = parsePositiveInt(env.TURNSTILE_VERIFY_TIMEOUT_MS, DEFAULT_TURNSTILE_TIMEOUT_MS);

  return {
    secretKey,
    expectedHostname,
    timeoutMs,
    verifyUrl: TURNSTILE_SITEVERIFY_URL,
  };
}

/** Read `turnstileToken` from untrusted Colyseus clientOptions. */
export function extractTurnstileToken(clientOptions: unknown): unknown {
  if (!clientOptions || typeof clientOptions !== "object") return undefined;
  return (clientOptions as Record<string, unknown>).turnstileToken;
}

/**
 * Return a shallow copy of `clientOptions` without `turnstileToken` so the
 * single-use verification token is never forwarded into room creation options
 * or logged by downstream handlers.
 */
export function stripTurnstileToken<T>(clientOptions: T): T {
  if (!clientOptions || typeof clientOptions !== "object" || Array.isArray(clientOptions)) {
    return clientOptions;
  }
  const obj = clientOptions as Record<string, unknown>;
  if (!("turnstileToken" in obj)) return clientOptions;
  const copy: Record<string, unknown> = { ...obj };
  delete copy.turnstileToken;
  return copy as T;
}

interface SiteverifyResponse {
  success?: unknown;
  hostname?: unknown;
  "error-codes"?: unknown;
}

/**
 * Verify a Turnstile token against Cloudflare's siteverify endpoint.
 * Rejects missing, non-string, empty, or overlong tokens synchronously before
 * making any outbound request. Network errors, timeouts, and non-2xx HTTP
 * responses return `"unavailable"` (fail closed).
 */
export async function verifyTurnstileToken(
  token: unknown,
  remoteIp: string,
  config: TurnstileConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<TurnstileVerifyOutcome> {
  if (typeof token !== "string") return "invalid";
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > TURNSTILE_MAX_TOKEN_LENGTH) return "invalid";

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  const payload: Record<string, string> = {
    secret: config.secretKey,
    response: trimmed,
  };
  if (remoteIp && remoteIp !== "unknown") {
    payload.remoteip = remoteIp;
  }

  try {
    const res = await fetchImpl(config.verifyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(`[gamma] turnstile siteverify returned HTTP ${res.status}`);
      return "unavailable";
    }
    const body = (await res.json()) as SiteverifyResponse;
    if (body?.success !== true) {
      return "invalid";
    }
    if (config.expectedHostname) {
      const host = typeof body.hostname === "string" ? body.hostname.toLowerCase() : "";
      if (host !== config.expectedHostname.toLowerCase()) {
        return "invalid";
      }
    }
    return "ok";
  } catch (err) {
    const reason = err instanceof Error ? err.name : "error";
    console.warn(`[gamma] turnstile siteverify request failed (${reason})`);
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}
