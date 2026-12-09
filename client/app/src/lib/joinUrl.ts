/**
 * client/app/src/lib/joinUrl.ts
 *
 * UI-03: the link (and QR code) a TV shows so phones can join a room in one
 * step. Opening it lands on the player join form with the code pre-filled
 * (App.svelte reads `?join=CODE`). Phones also share it as an invite link.
 */

import { Capacitor } from "@capacitor/core";
import { peekResolvedServerUrl } from "../../../shared/colyseusClient";

// `window.__GAMMA_CONFIG__` (incl. `publicUrl`) is declared globally in
// client/shared/colyseusClient.ts.

type LocationLike = Pick<Location, "origin" | "pathname" | "protocol">;

/**
 * Inside the native app the page is served from the app bundle
 * (`capacitor://localhost` on iOS, `https://localhost` on Android), which no
 * other phone can open. The game server's own host serves the web app too
 * (the ingress routes `/ws` to Colyseus and `/` to the client), so the public
 * URL comes from the server the app is connected to:
 *   wss://gammagames.xyz[/ws] → https://gammagames.xyz/
 *   ws://192.168.1.5:2567     → http://192.168.1.5:5173/   (dev: Vite's port)
 */
export function publicUrlFromServerUrl(serverUrl: string | null | undefined): string | null {
  if (!serverUrl) return null;
  try {
    const url = new URL(serverUrl);
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return null;
    if (url.protocol === "wss:") return `https://${url.host}/`;
    if (url.protocol === "ws:") return url.port === "2567" ? `http://${url.hostname}:5173/` : `http://${url.host}/`;
  } catch {
    // Not a URL.
  }
  return null;
}

/**
 * The web origin phones should open. Uses `window.__GAMMA_CONFIG__.publicUrl`
 * when a deployment sets one (needed behind proxies); inside the native app it
 * is derived from the connected game server; otherwise the page's own origin
 * + path. Returns null when there is no reachable web URL.
 */
export function getPublicAppUrl(
  loc: LocationLike = window.location,
  options: { native?: boolean; serverUrl?: string | null } = {},
): string | null {
  const configured = typeof window !== "undefined" ? window.__GAMMA_CONFIG__?.publicUrl : undefined;
  if (configured && /^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, "") + "/";
  const native = options.native ?? Capacitor.isNativePlatform();
  if (native) return publicUrlFromServerUrl(options.serverUrl ?? peekResolvedServerUrl());
  if (loc.protocol !== "http:" && loc.protocol !== "https:") return null;
  return `${loc.origin}${loc.pathname || "/"}`;
}

export function buildJoinUrl(
  roomCode: string,
  loc?: LocationLike,
  options?: { native?: boolean; serverUrl?: string | null },
): string | null {
  const base = getPublicAppUrl(loc, options);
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
