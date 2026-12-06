/**
 * server/src/config.ts
 *
 * Shared server configuration constants.
 * Centralizes values that are referenced by multiple modules
 * (GammaRoom, BaseGame, game plugins) to prevent drift.
 */

/**
 * Parse a positive-integer env var with a sane fallback.
 * A malformed/empty/whitespace env value (e.g. `RECONNECT_GRACE_SECONDS=` or
 * `=abc`) would otherwise yield NaN/negative, propagating into
 * `allowReconnection(client, NaN)` and `setTimeout(NaN)` and silently breaking
 * reconnection from a config typo (S66). Number.isInteger rejects NaN and
 * non-integers; the lower bound guards negatives/zero.
 */
function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? fallback);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return n;
}

/** Maximum time (seconds) a disconnected player slot remains reclaimable. */
export const RECONNECT_GRACE_SECONDS = parsePositiveIntEnv(
  process.env.RECONNECT_GRACE_SECONDS,
  30,
);

/** Maximum time (ms) a disconnected player slot remains reclaimable. */
export const RECONNECT_GRACE_MS = RECONNECT_GRACE_SECONDS * 1000;

/** Time (seconds) after which a disconnected player no longer blocks waits
 * (voting, submissions, readiness checks). Shorter than RECONNECT_GRACE_SECONDS
 * so the room can progress while still retaining the player's slot. */
export const ACTIVE_WAIT_TOLERANCE_SECONDS = parsePositiveIntEnv(
  process.env.ACTIVE_WAIT_TOLERANCE_SECONDS,
  15,
);

/** Same as above, in milliseconds. */
export const ACTIVE_WAIT_TOLERANCE_MS = ACTIVE_WAIT_TOLERANCE_SECONDS * 1000;

/**
 * Parse allowed origins from the comma-separated `ALLOWED_ORIGINS` env var.
 * Empty/unset means "fail closed" — see `isOriginAllowed` (D19).
 */
export function getAllowedOrigins(): string[] {
  const raw = process.env.ALLOWED_ORIGINS?.trim();
  if (!raw) return [];
  return raw.split(",").map((o) => o.trim()).filter(Boolean);
}

/** True when running a production build (NODE_ENV=production). */
export function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Fail-closed origin check shared by HTTP CORS and WebSocket auth (D19).
 *
 * - Requests with no `Origin` header (non-browser clients: curl, health
 *   probes, server-to-server) are always allowed.
 * - When `ALLOWED_ORIGINS` is set, the origin must appear in the list.
 * - When unset/empty, only same-origin requests pass (Origin host must equal
 *   the request `Host` header). Arbitrary origins are never reflected.
 * - SRV-07: when unset AND not production, the dev setup (Vite on :5173,
 *   server on :2567 — different origins) is allowed out of the box: an
 *   http(s) origin whose *hostname* matches the request host (any port — this
 *   also covers phones on the LAN hitting `http://<lan-ip>:5173`), or any
 *   loopback origin. Production stays strictly fail-closed.
 */
export function isOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
): boolean {
  if (!origin) return true;
  const allowed = getAllowedOrigins();
  if (allowed.length > 0) return allowed.includes(origin);
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  if (host && originUrl.host === host) return true;
  if (isProduction()) return false;
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
  if (LOOPBACK_HOSTNAMES.has(originUrl.hostname)) return true;
  if (!host) return false;
  const requestHostname = host.replace(/:\d+$/, "");
  return originUrl.hostname === requestHostname;
}
