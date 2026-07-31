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

/** Parse allowed WebSocket origins from comma-separated env var. Empty = allow all (dev). */
export function getAllowedOrigins(): string[] {
  const raw = process.env.ALLOWED_ORIGINS?.trim();
  if (!raw) return [];
  return raw.split(",").map((o) => o.trim()).filter(Boolean);
}
