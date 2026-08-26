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
export function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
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

/**
 * Fail-closed origin check shared by HTTP CORS and WebSocket auth (D19).
 *
 * - Requests with no `Origin` header (non-browser clients: curl, health
 *   probes, server-to-server) are always allowed.
 * - An origin appearing in `ALLOWED_ORIGINS` is always allowed (cross-origin
 *   clients like the Capacitor mobile shell `capacitor://localhost`, or any
 *   explicitly trusted domain).
 * - Same-hostname requests are allowed, port-agnostic. This covers two real
 *   topologies that share one property — the client and server are on the same
 *   host, just different ports:
 *     • Dev: the Vite dev server (`:5173`) and the Colyseus server (`:2567`)
 *       run on the same machine. A phone opened via the host's LAN IP opens the
 *       WebSocket with `Origin http://<lan-ip>:5173` and `Host <lan-ip>:2567`.
 *       The previous strict same-origin check (host-with-port equality)
 *       rejected this, forcing every dev machine's LAN IP to be hardcoded in
 *       `ALLOWED_ORIGINS` — which silently breaks the moment DHCP changes the
 *       IP (the phone then gets "Could not reach the game server").
 *     • Production same-origin ingress: `Origin host === Host`.
 *   Safe because originating from the server's own hostname implies control of
 *   that DNS name — an attacker cannot forge that origin without already owning
 *   the host. Arbitrary cross-hostname origins are never allowed.
 */
export function isOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
): boolean {
  if (!origin) return true;
  if (getAllowedOrigins().includes(origin)) return true;
  if (!host) return false;
  try {
    const originHostname = new URL(origin).hostname;
    // `host` is an authority (host[:port]); give it a scheme so URL parses it.
    const serverHostname = new URL(`http://${host}`).hostname;
    return !!originHostname && originHostname === serverHostname;
  } catch {
    return false;
  }
}
