/**
 * client/app/src/lib/joinUrl.ts
 *
 * UI-03: the link (and QR code) a TV shows so phones can join a room in one
 * step. Opening it lands on the player join form with the code pre-filled
 * (App.svelte reads `?join=CODE`).
 */

// `window.__GAMMA_CONFIG__` (incl. `publicUrl`) is declared globally in
// client/shared/colyseusClient.ts.

/**
 * The web origin phones should open. Uses `window.__GAMMA_CONFIG__.publicUrl`
 * when a deployment sets one (needed behind proxies or inside the native
 * app, whose own origin is not reachable by phones); otherwise the page's
 * own origin + path. Returns null when there is no reachable web URL.
 */
export function getPublicAppUrl(loc: Pick<Location, "origin" | "pathname" | "protocol"> = window.location): string | null {
  const configured = typeof window !== "undefined" ? window.__GAMMA_CONFIG__?.publicUrl : undefined;
  if (configured && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, "") + "/";
  if (loc.protocol !== "http:" && loc.protocol !== "https:") return null;
  return `${loc.origin}${loc.pathname || "/"}`;
}

export function buildJoinUrl(roomCode: string, loc?: Pick<Location, "origin" | "pathname" | "protocol">): string | null {
  const base = getPublicAppUrl(loc);
  if (!base) return null;
  const url = new URL(base);
  url.search = "";
  url.hash = "";
  url.searchParams.set("join", roomCode.toUpperCase());
  return url.toString();
}

/** Human-friendly form of the URL for display (no protocol, no trailing slash). */
export function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/\/(\?|$)/, "$1");
}
