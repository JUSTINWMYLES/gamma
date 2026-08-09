/**
 * client/shared/version.ts
 *
 * App↔server version handshake (mobile-app-design §14.7). With all app-store
 * users pointed at the centrally-hosted server (wss://gammagames.xyz), the
 * app and server release on different cadences. The server reports its version
 * in room state; the app checks it on connect and shows a readable
 * "server out of date" error instead of a confusing join failure.
 *
 * Bump MIN_SERVER_VERSION whenever a breaking protocol change ships — it lives
 * here so there is exactly one place to change it.
 */

/**
 * Oldest server version this app build supports. Bump when a breaking change
 * lands (protocol, schema field removal, message-shape change).
 */
export const MIN_SERVER_VERSION = "0.1.0";

/** Split "1.2.3" (or "1.2") into numeric parts. Non-numeric → NaN segment. */
function parseVersion(v: string): number[] {
  return v
    .trim()
    .split(".")
    .map((part) => Number.parseInt(part, 10));
}

/**
 * True when `a` >= `b` (numeric, per-segment semver comparison). Handles
 * missing/unknown versions defensively: an empty or unparseable server version
 * is treated as compatible (older servers that predate the field are still
 * usable rather than blocked by an eager guardrail).
 */
export function isServerVersionAtLeast(a: string, b: string): boolean {
  const pa = parseVersion(a);
  const pb = parseVersion(b);

  // If the server version is empty/unparseable, don't block — treat as OK.
  if (pa.length === 0 || pa.some((n) => Number.isNaN(n))) return true;

  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na > nb) return true;
    if (na < nb) return false;
  }
  return true;
}

/** True when the connected server satisfies this app build's minimum version. */
export function isServerVersionCompatible(serverVersion: string | undefined): boolean {
  if (!serverVersion) return true;
  return isServerVersionAtLeast(serverVersion, MIN_SERVER_VERSION);
}
