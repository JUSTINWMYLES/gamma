/**
 * client/shared/colyseusClient.ts
 *
 * Shared Colyseus connection helpers used by both TV and phone clients.
 *
 * Server URL resolution — in priority order:
 *   1. VITE_SERVER_URL build define (wss://gammagames.xyz in release builds)
 *   2. window.__GAMMA_CONFIG__.serverUrl (runtime config injected by the
 *      container at deploy time)
 *   3. auto-derive from window.location — so a phone opened via the host
 *      machine's LAN IP (e.g. http://192.168.1.5:5174) resolves the server to
 *      ws://192.168.1.5:2567 with no manual config. In Kubernetes the ingress
 *      exposes Colyseus under /ws.
 *
 * The server address is NOT user-configurable: the app always connects to the
 * server that served it (or the baked-in default in release builds). This
 * removes a whole class of "stale stored override points at the wrong
 * instance" bugs.
 *
 * IMPORTANT: vite.config.ts only injects __SERVER_URL__ when VITE_SERVER_URL
 * is explicitly set, so in dev mode the auto-derive always runs.
 */

import * as Colyseus from "colyseus.js";
import { Capacitor } from "@capacitor/core";
import { ROLE_PLAYER, ROLE_VIEW_SCREEN } from "./types";

const ROOM_CONNECT_TIMEOUT_MS = 8000;

// Production default for native (Capacitor) builds. The iOS/Android WebView
// origin is capacitor://localhost / https://localhost, so auto-deriving from
// window.location would point the phone at itself (LEAD fix). Release builds
// bake this in via VITE_SERVER_URL; this constant is the belt-and-braces
// fallback for any native build that reaches the auto-derive branch.
const DEFAULT_NATIVE_SERVER_URL = "wss://gammagames.xyz";

// __SERVER_URL__ is replaced at build time by Vite only when VITE_SERVER_URL is set.
declare const __SERVER_URL__: string | undefined;

declare global {
  interface Window {
    __GAMMA_CONFIG__?: {
      serverUrl?: string;
    };
  }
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
    // Native WebView guard (LEAD fix): a Capacitor app's origin is
    // capacitor://localhost (iOS) or https://localhost (Android), so deriving
    // from window.location.hostname would resolve to the phone itself. Fall
    // back to the production default instead of ws://localhost/ws.
    if (Capacitor.isNativePlatform()) {
      return DEFAULT_NATIVE_SERVER_URL;
    }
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
 * Resolve the server URL once (cached). There is no user-configurable
 * override: the URL comes from the build-time default, runtime config, or
 * auto-derive from the page origin (see `resolveServerUrl`). All connection
 * helpers await this.
 */
export async function ensureResolved(): Promise<string> {
  if (_resolvedUrl) return _resolvedUrl;
  if (_resolvePromise) return _resolvePromise;

  _resolvePromise = (async () => {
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
  let timedOut = false;

  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("Timed out connecting to the room. Check server ingress and WebSocket routing."));
        }, ROOM_CONNECT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);

    // HIGH fix: when the timeout wins the race, the underlying join/create is
    // still in flight. If it later completes, it resolves a fully-connected
    // Colyseus Room (open WebSocket, server-side player slot) into a promise
    // nobody owns — a zombie that holds the player's name slot forever and
    // makes every retry with the same name fail with "name already taken".
    // Leave it immediately so the slot is freed. (A late rejection needs no
    // handling: Promise.race already observed the loser.)
    if (timedOut) {
      operation
        .then((room) => {
          // Cast through `unknown`: T is the generic room type, which TS
          // narrows to NonNullable<T> after the truthiness check and refuses
          // to overlap with Colyseus.Room directly.
          const colyseusRoom = room as unknown as Colyseus.Room;
          if (room && typeof colyseusRoom.leave === "function") {
            colyseusRoom.leave();
          }
        })
        .catch(() => {
          // The operation rejected after the timeout — nothing to clean up.
        });
    }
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
