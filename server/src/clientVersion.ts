/**
 * server/src/clientVersion.ts
 *
 * Telling old app builds to update (LAUNCH-04) — the reverse of the app's own
 * MIN_SERVER_VERSION check (client/shared/version.ts).
 *
 *   MIN_CLIENT_VERSION  semver; unset = no minimum
 *   APP_STORE_URL       where an iOS build is sent to update
 *   PLAY_STORE_URL      where an Android build is sent to update
 *
 * The app sends `clientVersion` (its client/app/package.json version, which
 * release-please keeps equal to the release tag) with every create, join and
 * reconnect, and reads the minimum and store links from GET /api/client-config
 * before it joins.
 *
 * A request WITHOUT a version is accepted: builds from before this check (and
 * any raw client) never send one, and refusing them would lock out everyone
 * testing a pre-launch build the day a minimum is first set. An unreadable
 * version is treated the same way. View screens (TVs) are never checked: they
 * are web builds served with the server, so always current.
 */
import { matchmakeRefusal } from "./matchmakeRefusals";

// ── Semver ─────────────────────────────────────────────────────────────────

interface Semver {
  core: [number, number, number];
  pre: string[];
}

const SEMVER_RE = /^v?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** "1.2.3", "v1.2", "1.2.3-rc.1+build" → parts; null when unreadable. */
export function parseSemver(raw: unknown): Semver | null {
  if (typeof raw !== "string") return null;
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)],
    pre: m[4] ? m[4].split(".") : [],
  };
}

/** Semver precedence: <0 when a < b, 0 when equal, >0 when a > b. */
export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  }
  // A pre-release sorts before its release (1.2.0-rc.1 < 1.2.0).
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) - Number(y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

// ── Configuration ──────────────────────────────────────────────────────────

export interface ClientConfig {
  /** Oldest app build allowed in, or null for no minimum. */
  minClientVersion: string | null;
  appStoreUrl: string | null;
  playStoreUrl: string | null;
  /** When true, web browsers show TV/Big Screen viewer mode + app store links only. */
  webViewerOnly: boolean;
}

function parseBoolEnv(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "true" || value === "1";
}

/** Store links must be https (or the stores' own schemes); anything else is dropped. */
function storeUrl(raw: string | undefined, name: string, warn: (m: string) => void): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (["https:", "itms-apps:", "market:"].includes(url.protocol)) return url.toString();
  } catch {
    /* fall through */
  }
  warn(`[gamma] ${name} is not an https:// link — ignored`);
  return null;
}

/**
 * MIN_CLIENT_VERSION, APP_STORE_URL, PLAY_STORE_URL, WEB_VIEWER_ONLY. A
 * minimum that is not a version is ignored with a warning rather than crashing
 * the pod: the safe failure is "nobody is turned away".
 */
export function clientConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (m) => console.warn(m),
): ClientConfig {
  const rawMin = (env.MIN_CLIENT_VERSION ?? "").trim();
  let minClientVersion: string | null = null;
  if (rawMin) {
    if (parseSemver(rawMin)) minClientVersion = rawMin.replace(/^v/, "");
    else warn(`[gamma] MIN_CLIENT_VERSION "${rawMin}" is not a version — no minimum enforced`);
  }
  return {
    minClientVersion,
    appStoreUrl: storeUrl(env.APP_STORE_URL, "APP_STORE_URL", warn),
    playStoreUrl: storeUrl(env.PLAY_STORE_URL, "PLAY_STORE_URL", warn),
    webViewerOnly: parseBoolEnv(env.WEB_VIEWER_ONLY),
  };
}

// ── The check ──────────────────────────────────────────────────────────────

/** Join roles that are never version-checked (TVs; mirrors GammaRoom). */
const VIEW_SCREEN_ROLES = new Set(["view_screen", "viewer"]);

/** The `clientVersion` a request carries, or null. */
export function clientVersionFromOptions(options: unknown): string | null {
  if (typeof options !== "object" || options === null) return null;
  const value = (options as { clientVersion?: unknown }).clientVersion;
  return typeof value === "string" && value.length > 0 && value.length <= 64 ? value : null;
}

/** True when the request asks to join as a view screen. */
export function isViewScreenRequest(options: unknown): boolean {
  if (typeof options !== "object" || options === null) return false;
  const role = (options as { role?: unknown }).role;
  return typeof role === "string" && VIEW_SCREEN_ROLES.has(role);
}

/**
 * May a client reporting `clientVersion` in? Yes with no minimum, with no
 * (or an unreadable) version, or at/above the minimum.
 */
export function isClientVersionAllowed(clientVersion: string | null | undefined, minClientVersion: string | null): boolean {
  if (!minClientVersion) return true;
  const min = parseSemver(minClientVersion);
  const have = parseSemver(clientVersion);
  if (!min || !have) return true;
  return compareSemver(have, min) >= 0;
}

/** Throw the 4013 refusal for a player build below the minimum. */
export function assertClientVersionAllowed(options: unknown, config: Pick<ClientConfig, "minClientVersion">): void {
  if (!config.minClientVersion || isViewScreenRequest(options)) return;
  if (!isClientVersionAllowed(clientVersionFromOptions(options), config.minClientVersion)) {
    throw matchmakeRefusal("update_required");
  }
}
