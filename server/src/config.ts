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
 * RES-03: while a game is running, a room whose every phone and TV has
 * dropped (venue Wi-Fi blip, everyone locked their phone) stays alive this
 * long so people can come back, instead of being disposed ~1 s after the last
 * reconnect window closes. Player slots are kept for the whole game (RES-01),
 * so anyone who returns in this window gets their own slot back.
 */
export const ROOM_EMPTY_KEEPALIVE_SECONDS = parsePositiveIntEnv(
  process.env.ROOM_EMPTY_KEEPALIVE_SECONDS,
  300,
);
export const ROOM_EMPTY_KEEPALIVE_MS = ROOM_EMPTY_KEEPALIVE_SECONDS * 1000;

/**
 * RES-04: every room sends a tiny `hb` message this often. Browsers cannot
 * see WebSocket pings, so this is how a phone or TV notices a connection that
 * died without a close event (Wi-Fi ↔ cellular switch, app resumed from the
 * background) and starts reconnecting. Mirrored by the client watchdog
 * (client/app/src/lib/connectionWatchdog.ts).
 */
export const HEARTBEAT_INTERVAL_MS = 4000;

/**
 * RES-05: WebSocket ping cadence. The server terminates a socket after
 * `WS_PING_MAX_RETRIES` unanswered pings, so a phone that vanished without a
 * close (dead battery, lost network, app killed by the OS) is noticed in
 * ~18–24 s. It was 12 s × 4 (48–60 s), during which everyone else kept
 * waiting on a player who was gone. A phone that is dropped this way simply
 * reconnects on resume (token, or name + device key).
 */
export const WS_PING_INTERVAL_MS = parsePositiveIntEnv(process.env.WS_PING_INTERVAL_MS, 6000);
export const WS_PING_MAX_RETRIES = parsePositiveIntEnv(process.env.WS_PING_MAX_RETRIES, 3);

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
