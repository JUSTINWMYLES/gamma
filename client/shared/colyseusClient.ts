/**
 * client/shared/colyseusClient.ts
 *
 * Shared Colyseus connection helpers used by both TV and phone clients.
 *
 * Server URL resolution (mobile-app-design §6.3) — async, in priority order:
 *   Phase A (stored override):  @capacitor/preferences on native, localStorage
 *                              on web — set by the Server settings screen (§6.2)
 *   Phase B (default):         VITE_SERVER_URL build define
 *                              (wss://gammagames.xyz in release builds)
 *   Phase C (web fallbacks):   window.__GAMMA_CONFIG__.serverUrl
 *                              → __SERVER_URL__ build define
 *                              → auto-derive from window.location (web only;
 *                                a WebView origin like capacitor://localhost
 *                                would otherwise resolve to the phone itself)
 *
 * The auto-derive strategy (Phase C) means that when a phone opens the page
 * via the host machine's LAN IP (e.g. http://192.168.1.5:5174), the server URL
 * is automatically resolved to ws://192.168.1.5:2567 — no manual config needed.
 *
 * IMPORTANT: vite.config.ts only injects __SERVER_URL__ when VITE_SERVER_URL
 * is explicitly set, so in dev mode the auto-derive always runs.
 */

import * as Colyseus from "colyseus.js";
import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { ROLE_PLAYER, ROLE_VIEW_SCREEN } from "./types";

const ROOM_CONNECT_TIMEOUT_MS = 8000;

/** Storage key for the user's custom server address (§6.2). */
const SERVER_URL_STORAGE_KEY = "gamma-server-url";

// __SERVER_URL__ is replaced at build time by Vite only when VITE_SERVER_URL is set.
declare const __SERVER_URL__: string | undefined;

declare global {
  interface Window {
    __GAMMA_CONFIG__?: {
      serverUrl?: string;
    };
  }
}

// ── Native / web feature detection ──────────────────────────────────────────

function isNativePlatform(): boolean {
  return Capacitor.isNativePlatform();
}

// ── Persistence (native Preferences / web localStorage) ─────────────────────

async function readStoredServerUrl(): Promise<string | null> {
  if (isNativePlatform()) {
    try {
      const { value } = await Preferences.get({ key: SERVER_URL_STORAGE_KEY });
      return value ?? null;
    } catch {
      return null;
    }
  }
  try {
    return localStorage.getItem(SERVER_URL_STORAGE_KEY);
  } catch {
    return null;
  }
}

async function writeStoredServerUrl(url: string): Promise<void> {
  if (isNativePlatform()) {
    try {
      await Preferences.set({ key: SERVER_URL_STORAGE_KEY, value: url });
      return;
    } catch {
      // Ignore — the in-memory value still applies for this session.
    }
  }
  try {
    localStorage.setItem(SERVER_URL_STORAGE_KEY, url);
  } catch {
    // Ignore.
  }
}

// ── URL normalization (§6.2) ────────────────────────────────────────────────

/**
 * Normalize a user-typed server address into a ws(s):// URL.
 *   - `192.168.1.5:2567`            → `ws://192.168.1.5:2567` (LAN)
 *   - `ws://…` / `wss://…`          → unchanged (trailing slash stripped)
 *   - `https://games.example.com`   → `wss://games.example.com` (https→wss)
 *   - `roomserver.local:2567`       → `ws://roomserver.local:2567`
 *   - `games.example.com` (no port)  → `wss://games.example.com/ws` (public)
 */
export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";

  if (/^wss?:\/\//i.test(trimmed)) {
    return trimmed.replace(/\/+$/, "");
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const scheme = /^https:\/\//i.test(trimmed) ? "wss://" : "ws://";
    return scheme + trimmed.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  }

  const isLocal =
    /^(localhost|127\.0\.0\.1|::1|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(
      trimmed,
    );
  const hasPort = /:\d+/.test(trimmed);
  if (hasPort) {
    return `ws://${trimmed}`;
  }
  if (isLocal) {
    // Bare LAN host without a port → assume the default Colyseus port.
    return `ws://${trimmed}:2567`;
  }
  // Public hostname without a port → Colyseus ingress path.
  return `wss://${trimmed}/ws`;
}

// ── Resolution ──────────────────────────────────────────────────────────────

function isBrowserReachableServerUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();

    if (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1") {
      return false;
    }

    // Browsers outside the cluster cannot resolve Kubernetes service DNS names.
    if (hostname.endsWith(".svc") || hostname.includes(".svc.")) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function resolveServerUrl(): string {
  // Phase B: build-time override (only set when VITE_SERVER_URL env var is
  // present at build). wss://gammagames.xyz in release builds.
  if (typeof __SERVER_URL__ !== "undefined" && __SERVER_URL__ && isBrowserReachableServerUrl(__SERVER_URL__)) {
    return __SERVER_URL__;
  }

  // Phase C: explicit runtime env var
  if (import.meta.env?.VITE_SERVER_URL && isBrowserReachableServerUrl(import.meta.env.VITE_SERVER_URL as string)) {
    return import.meta.env.VITE_SERVER_URL as string;
  }

  // Phase C: runtime config injected by the container at deployment time.
  if (typeof window !== "undefined") {
    const runtimeServerUrl = window.__GAMMA_CONFIG__?.serverUrl;
    if (runtimeServerUrl && isBrowserReachableServerUrl(runtimeServerUrl)) {
      return runtimeServerUrl;
    }
  }

  // Phase C: auto-derive from page origin so LAN/dev and public ingress both
  // work. In Kubernetes, the ingress exposes the Colyseus server under /ws.
  if (typeof window !== "undefined") {
    const protocol = window.location.protocol === "https:" ? "wss" : "ws";
    const isDefaultPort =
      (window.location.protocol === "https:" && window.location.port === "443") ||
      (window.location.protocol === "http:" && window.location.port === "80") ||
      window.location.port === "";
    const originPort = isDefaultPort ? "" : `:${window.location.port}`;
    const isViteDevPort = window.location.port === "5173" || window.location.port === "5174";

    if (isViteDevPort) {
      return `${protocol}://${window.location.hostname}:2567`;
    }

    return `${protocol}://${window.location.hostname}${originPort}/ws`;
  }

  // Fallback for SSR / test environments
  return "ws://localhost:2567";
}

function resolveServerHttpBaseUrl(serverUrl: string): string {
  try {
    const parsed = new URL(serverUrl);
    parsed.protocol = parsed.protocol === "wss:" ? "https:" : parsed.protocol === "ws:" ? "http:" : parsed.protocol;
    parsed.search = "";
    parsed.hash = "";
    parsed.pathname = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return parsed.toString().replace(/\/$/, "");
  } catch {
    if (serverUrl.startsWith("wss://")) return serverUrl.replace(/^wss:\/\//, "https://").replace(/\/$/, "");
    if (serverUrl.startsWith("ws://")) return serverUrl.replace(/^ws:\/\//, "http://").replace(/\/$/, "");
    return serverUrl.replace(/\/$/, "");
  }
}

// ── Async lazy resolution ────────────────────────────────────────────────────

let _resolvedUrl: string | null = null;
let _resolvePromise: Promise<string> | null = null;
let _client: Colyseus.Client | null = null;

/**
 * Resolve the server URL once (cached). Reads the stored override first
 * (native Preferences / web localStorage), then falls back to the build-time
 * default and web auto-derive. All connection helpers await this.
 */
export async function ensureResolved(): Promise<string> {
  if (_resolvedUrl) return _resolvedUrl;
  if (_resolvePromise) return _resolvePromise;

  _resolvePromise = (async () => {
    // Phase A: stored override from the Server settings screen.
    const stored = await readStoredServerUrl();
    if (stored && isBrowserReachableServerUrl(stored)) {
      _resolvedUrl = stored;
      return stored;
    }
    // Phase B/C: build-time default + web fallbacks.
    const url = resolveServerUrl();
    _resolvedUrl = url;
    return url;
  })();

  return _resolvePromise;
}

/** The currently resolved server URL (resolves on first call). */
export async function getServerUrl(): Promise<string> {
  return ensureResolved();
}

/**
 * Set a custom server address (Server settings screen, §6.2). Normalizes the
 * input, persists it (Preferences on native, localStorage on web), and
 * updates the in-memory resolution so the next connection uses it.
 */
export async function setServerUrl(input: string): Promise<string> {
  const normalized = normalizeServerUrl(input);
  if (!normalized) return ensureResolved();
  _resolvedUrl = normalized;
  _resolvePromise = null;
  _client = null; // drop any client bound to the old URL
  await writeStoredServerUrl(normalized);
  return normalized;
}

/** Reset to the default server (clears the stored override). */
export async function resetServerUrl(): Promise<string> {
  _resolvedUrl = null;
  _resolvePromise = null;
  _client = null;
  if (isNativePlatform()) {
    try {
      await Preferences.remove({ key: SERVER_URL_STORAGE_KEY });
    } catch {
      // Ignore.
    }
  } else {
    try {
      localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    } catch {
      // Ignore.
    }
  }
  return ensureResolved();
}

/** HTTP base URL derived from the resolved server URL (for the TTS proxy). */
export async function getServerHttpBaseUrl(): Promise<string> {
  const serverUrl = await ensureResolved();
  return resolveServerHttpBaseUrl(serverUrl);
}

/** A Colyseus client bound to the resolved server URL. */
export async function getClient(): Promise<Colyseus.Client> {
  const serverUrl = await ensureResolved();
  if (!_client) _client = new Colyseus.Client(serverUrl);
  return _client;
}

async function withConnectionTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("Timed out connecting to the room. Check server ingress and WebSocket routing."));
        }, ROOM_CONNECT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Create a new room as a view screen (TV, laptop browser, projector).
 * The view screen becomes the host/admin and drives the setup wizard.
 * Returns the Colyseus Room instance.
 *
 * @deprecated TVs should no longer create rooms. Use joinAsViewer() instead.
 */
export async function hostRoom(): Promise<Colyseus.Room> {
  const client = await getClient();
  return withConnectionTimeout(client.create("gamma_room", { role: ROLE_VIEW_SCREEN }));
}

/**
 * Join an existing room as a view screen (TV, laptop, projector).
 * The TV joins as a display-only participant — it cannot create rooms.
 *
 * @param roomCode  4-char room code created by a player host
 */
export async function joinAsViewer(roomCode: string): Promise<Colyseus.Room> {
  const client = await getClient();
  // C25: wrap the whole listing + joinById flow in the connect timeout. The
  // room-listing HTTP call (getAvailableRooms) previously ran unguarded before
  // withConnectionTimeout, so a stalled listing request left the viewer stuck
  // on "Connecting..." indefinitely, defeating ROOM_CONNECT_TIMEOUT_MS.
  return withConnectionTimeout((async () => {
    const available = await client.getAvailableRooms("gamma_room");
    const match = available.find(
      (r) => (r.metadata as { roomCode?: string })?.roomCode === roomCode.toUpperCase(),
    );
    if (!match) throw new Error(`Room "${roomCode}" not found`);
    return client.joinById(match.roomId, { role: ROLE_VIEW_SCREEN });
  })());
}

/**
 * Create a new room as a player (no view screen required).
 * The creating player becomes the host/admin and drives the setup wizard
 * from their device.
 *
 * @param name  Player display name (max 20 chars)
 */
export async function createRoom(name: string): Promise<Colyseus.Room> {
  const client = await getClient();
  return withConnectionTimeout(client.create("gamma_room", { role: ROLE_PLAYER, name }));
}

/**
 * Join an existing room as a player.
 *
 * @param roomCode  4-char room code shown on the view screen or host device
 * @param name      Player display name (max 20 chars)
 */
export async function joinRoom(roomCode: string, name: string): Promise<Colyseus.Room> {
  // Colyseus rooms are identified by their Colyseus room ID.
  // We use filterBy metadata to find the room with a matching code.
  const client = await getClient();
  // C25: wrap the listing + joinById in the connect timeout (see joinAsViewer).
  return withConnectionTimeout((async () => {
    const available = await client.getAvailableRooms("gamma_room");
    const match = available.find(
      (r) => (r.metadata as { roomCode?: string })?.roomCode === roomCode.toUpperCase(),
    );
    if (!match) throw new Error(`Room "${roomCode}" not found`);
    return client.joinById(match.roomId, { role: ROLE_PLAYER, name });
  })());
}
