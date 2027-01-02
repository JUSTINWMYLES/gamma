/**
 * client/shared/colyseusClient.ts
 *
 * Shared Colyseus connection helpers used by both TV and phone clients.
 *
 * Server URL resolution (mobile-app-design §6.3) — async, first match wins:
 *   1. Stored override — @capacitor/preferences on native, localStorage on
 *      web — set by the Server settings screen (§6.2). The user typed it, so
 *      it is honoured even when it points at localhost (CLI-31).
 *   2. `__SERVER_URL__` build define (only injected when VITE_SERVER_URL is
 *      set at build time; wss://gammagames.xyz in release builds).
 *   3. `import.meta.env.VITE_SERVER_URL`.
 *   4. `window.__GAMMA_CONFIG__.serverUrl` from the container's /config.js.
 *   5. Native app: the hosted server (HOSTED_SERVER_URL). A WebView's own
 *      origin (capacitor://localhost, https://localhost) is not a server.
 *   6. Auto-derive from window.location (web only).
 * Steps 2–4 ignore localhost / in-cluster (`*.svc`) URLs, which a phone on
 * the LAN could never reach.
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
import { CLIENT_VERSION } from "./version";

const ROOM_CONNECT_TIMEOUT_MS = 8000;
const ROOM_LOOKUP_TIMEOUT_MS = 6000;
const CLIENT_CONFIG_TIMEOUT_MS = 5000;

/** Storage key for this device's slot-reclaim secret (SRV-05). */
const RECLAIM_KEY_STORAGE_KEY = "gamma-reclaim-key";

/** Storage key for the user's custom server address (§6.2). */
const SERVER_URL_STORAGE_KEY = "gamma-server-url";

/**
 * The centrally-hosted server the native app talks to by default (§6.1).
 * Release builds also bake it in via VITE_SERVER_URL; this covers a native
 * build made without it, which would otherwise derive "localhost".
 */
export const HOSTED_SERVER_URL = "wss://gammagames.xyz";

// __SERVER_URL__ is replaced at build time by Vite only when VITE_SERVER_URL is set.
declare const __SERVER_URL__: string | undefined;

declare global {
  interface Window {
    __GAMMA_CONFIG__?: {
      serverUrl?: string;
      /** Public web URL phones should open to join (TV QR code, UI-03). */
      publicUrl?: string;
      /** Optional Cloudflare Turnstile site key for room creation (issue #27). */
      turnstileSiteKey?: string;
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

function isUsableStoredServerUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return !(hostname.endsWith(".svc") || hostname.includes(".svc."));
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

  // Native app with nothing configured: the hosted server, never the
  // WebView's own localhost origin.
  if (isNativePlatform()) {
    return HOSTED_SERVER_URL;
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
    // A dev stack (`make dev`, the e2e suite) serves the page on a Vite port
    // and the game server on 2567 of the same host. VITE_DEV_CLIENT_PORT /
    // VITE_DEV_SERVER_PORT name another pair, so a second stack (e.g. e2e
    // next to `make dev`) can run on the same machine.
    const devClientPorts = ["5173", "5174", import.meta.env?.VITE_DEV_CLIENT_PORT as string | undefined];
    const devServerPort = (import.meta.env?.VITE_DEV_SERVER_PORT as string | undefined) || "2567";
    if (window.location.port && devClientPorts.includes(window.location.port)) {
      return `${protocol}://${window.location.hostname}:${devServerPort}`;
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

/** HTTP header used for Firebase App Check attestation tokens (issue #47). */
export const APP_CHECK_HEADER = "X-Firebase-AppCheck";

export type AppCheckTokenProvider = (options?: {
  forceRefresh?: boolean;
  limitedUse?: boolean;
}) => Promise<string | null>;

let _appCheckTokenProvider: AppCheckTokenProvider | null = null;

/**
 * Register the platform-specific Firebase App Check token provider (wired by
 * the app shell at startup). On web, or when unset/unconfigured, returns null
 * and no header is attached.
 */
export function setAppCheckTokenProvider(provider: AppCheckTokenProvider | null): void {
  _appCheckTokenProvider = provider;
}

async function resolveAppCheckHeaders(options?: {
  forceRefresh?: boolean;
  limitedUse?: boolean;
}): Promise<Record<string, string> | undefined> {
  if (!_appCheckTokenProvider) return undefined;
  try {
    const token = await _appCheckTokenProvider(options);
    if (typeof token === "string" && token.trim()) {
      return { [APP_CHECK_HEADER]: token.trim() };
    }
  } catch {
    // Non-fatal: let the server decide whether App Check is required.
  }
  return undefined;
}

/**
 * colyseus.js' `reconnect()` sends only the token; the server also wants this
 * build's version on a reconnect (LAUNCH-04) and, on native builds, an
 * optional `X-Firebase-AppCheck` header (issue #47).
 */
class GammaClient extends Colyseus.Client {
  async matchMakeWithHeaders<T = unknown>(
    method: string,
    roomName: string,
    options: Record<string, unknown> = {},
    extraHeaders?: Record<string, string>,
  ): Promise<Colyseus.Room<T>> {
    if (!extraHeaders || Object.keys(extraHeaders).length === 0) {
      return this.createMatchMakeRequest<T>(method, roomName, options);
    }
    const response = (
      await this.http.post(`matchmake/${method}/${roomName}`, {
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(options),
      })
    ).data;
    if (response?.error) {
      throw new Colyseus.MatchMakeError(response.error, response.code);
    }
    if (method === "reconnect") {
      response.reconnectionToken = options.reconnectionToken;
    }
    return this.consumeSeatReservation<T>(response);
  }

  reconnectWithOptions(
    reconnectionToken: string,
    extra: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<Colyseus.Room> {
    const [roomId, token] = reconnectionToken.split(":");
    if (!roomId || !token) {
      return Promise.reject(new Error("Invalid reconnection token format."));
    }
    return this.matchMakeWithHeaders("reconnect", roomId, { ...extra, reconnectionToken: token }, extraHeaders);
  }
}

let _resolvedUrl: string | null = null;
let _resolvePromise: Promise<string> | null = null;
let _client: GammaClient | null = null;

/**
 * Resolve the server URL once (cached). Reads the stored override first
 * (native Preferences / web localStorage), then falls back to the build-time
 * default and web auto-derive. All connection helpers await this.
 */
export async function ensureResolved(): Promise<string> {
  if (_resolvedUrl) return _resolvedUrl;
  if (_resolvePromise) return _resolvePromise;

  _resolvePromise = (async () => {
    // Phase A: stored override from the Server settings screen. Honoured even
    // for localhost (the user chose it explicitly — CLI-31); only in-cluster
    // DNS names, which no device can resolve, are skipped.
    const stored = await readStoredServerUrl();
    if (stored && isUsableStoredServerUrl(stored)) {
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
 * The server URL if it has already been resolved, else null. Synchronous, for
 * UI that renders after a connection exists (e.g. the invite link inside the
 * native app, whose own page origin is not a URL other phones can open).
 */
export function peekResolvedServerUrl(): string | null {
  return _resolvedUrl;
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
export async function getClient(): Promise<GammaClient> {
  const serverUrl = await ensureResolved();
  if (!_client) _client = new GammaClient(serverUrl);
  return _client;
}

/**
 * LAUNCH-04: this build's version for every create, join and reconnect, so
 * the server can turn away builds older than its MIN_CLIENT_VERSION.
 */
export function withClientVersion<T extends Record<string, unknown>>(options: T): T & { clientVersion?: string } {
  return CLIENT_VERSION ? { ...options, clientVersion: CLIENT_VERSION } : options;
}

/** What the server tells the app before it joins (GET /api/client-config). */
export interface ClientConfigInfo {
  /** Oldest app build the server lets in; null = no minimum. */
  minClientVersion: string | null;
  appStoreUrl: string | null;
  playStoreUrl: string | null;
  /** True when web browsers should only show the TV/Big Screen flow + store links. */
  webViewerOnly?: boolean;
  /** True when the server enforces Firebase App Check for room creation/player joins. */
  appCheckRequired?: boolean;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Read the server's client configuration. Null when the server can't be
 * reached, is too old to have the endpoint, or answers with junk — the app
 * then simply carries on (a join below the minimum is still refused, 4013).
 */
export async function fetchClientConfig(signal?: AbortSignal): Promise<ClientConfigInfo | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_CONFIG_TIMEOUT_MS);
  const forward = () => controller.abort();
  signal?.addEventListener("abort", forward, { once: true });
  try {
    const base = await getServerHttpBaseUrl();
    const res = await fetch(`${base}/api/client-config`, { signal: controller.signal, cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return null;
    return {
      minClientVersion: optionalString(body.minClientVersion),
      appStoreUrl: optionalString(body.appStoreUrl),
      playStoreUrl: optionalString(body.playStoreUrl),
      webViewerOnly: body.webViewerOnly === true,
      appCheckRequired: body.appCheckRequired === true,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  }
}

// ── Device reclaim key (SRV-05) ─────────────────────────────────────────────

let _reclaimKey: string | null = null;

function generateReclaimKey(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A per-device secret sent with every player join. The server ties it to the
 * player's slot (it is never shown to other players), so only this device can
 * reclaim the slot by name after a refresh or a dropped connection.
 */
export async function getReclaimKey(): Promise<string> {
  if (_reclaimKey) return _reclaimKey;
  let stored: string | null = null;
  if (isNativePlatform()) {
    try {
      stored = (await Preferences.get({ key: RECLAIM_KEY_STORAGE_KEY })).value ?? null;
    } catch {
      stored = null;
    }
  } else {
    try {
      stored = localStorage.getItem(RECLAIM_KEY_STORAGE_KEY);
    } catch {
      stored = null;
    }
  }
  if (stored && /^[A-Za-z0-9_-]{16,128}$/.test(stored)) {
    _reclaimKey = stored;
    return stored;
  }
  const key = generateReclaimKey();
  _reclaimKey = key;
  if (isNativePlatform()) {
    try {
      await Preferences.set({ key: RECLAIM_KEY_STORAGE_KEY, value: key });
    } catch {
      /* in-memory key still works for this session */
    }
  } else {
    try {
      localStorage.setItem(RECLAIM_KEY_STORAGE_KEY, key);
    } catch {
      /* private browsing — in-memory key still works for this session */
    }
  }
  return key;
}

// ── Connection helpers ──────────────────────────────────────────────────────

/** Error raised when a join is abandoned (timeout or caller cancellation). */
export class JoinAbortedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JoinAbortedError";
  }
}

/**
 * Race a join against the connect timeout and an optional abort signal.
 * CLI-05 / CLI-04: if the join is abandoned but later succeeds anyway, the
 * late room is left immediately so it can't linger as a ghost player that
 * holds the name.
 *
 * RES-07: only a cancelled join leaves "for good" (consented). A join that
 * merely timed out on a slow network leaves as a drop, so the server keeps
 * the slot and the next attempt reclaims it by name + device key — a
 * consented leave mid-game deleted the slot, and the retry was then turned
 * away with "Game already in progress".
 */
export async function withConnectionTimeout<T extends Colyseus.Room>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let timedOut = false;
  let onAbort: (() => void) | undefined;

  operation.then(
    (room) => {
      if (settled) {
        try {
          void room.leave(!timedOut);
        } catch {
          /* already closed */
        }
      }
    },
    () => {
      /* handled by the race below */
    },
  );

  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new JoinAbortedError("Timed out connecting to the room. Check your connection and try again."));
        }, ROOM_CONNECT_TIMEOUT_MS);
      }),
      new Promise<T>((_, reject) => {
        if (!signal) return;
        onAbort = () => reject(new JoinAbortedError("Join cancelled."));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    settled = true;
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Resolve a room code to its Colyseus roomId via the server's lookup
 * endpoint (SRV-06 / CLI-32) — the public room listing is disabled.
 */
async function lookupRoomId(roomCode: string, signal?: AbortSignal): Promise<string> {
  const code = roomCode.trim().toUpperCase();
  const base = await getServerHttpBaseUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ROOM_LOOKUP_TIMEOUT_MS);
  const forward = () => controller.abort();
  signal?.addEventListener("abort", forward, { once: true });
  try {
    const res = await fetch(`${base}/api/rooms/${encodeURIComponent(code)}`, {
      signal: controller.signal,
      cache: "no-store",
    });
    if (res.status === 404 || res.status === 400) {
      throw new Error(`Room "${code}" not found. Check the code on the TV.`);
    }
    if (!res.ok) throw new Error(`The server couldn't look up room "${code}" (${res.status}).`);
    const body = (await res.json()) as { roomId?: unknown };
    if (typeof body.roomId !== "string" || !body.roomId) {
      throw new Error(`Room "${code}" not found. Check the code on the TV.`);
    }
    return body.roomId;
  } catch (err) {
    if (signal?.aborted) throw new JoinAbortedError("Join cancelled.");
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new JoinAbortedError("Timed out reaching the game server.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  }
}

/**
 * Probe a server address for the Server settings "Test connection" button.
 * Resolves true when the server's health endpoint answers.
 */
export async function testServerConnection(serverUrl: string, timeoutMs = 5000): Promise<boolean> {
  const base = resolveServerHttpBaseUrl(serverUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/health`, { signal: controller.signal, cache: "no-store" });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Join an existing room as a view screen (TV, laptop, projector).
 * The TV joins as a display-only participant — it cannot create rooms.
 *
 * @param roomCode  room code created by a player host
 */
export async function joinAsViewer(roomCode: string, signal?: AbortSignal): Promise<Colyseus.Room> {
  const client = await getClient();
  const roomId = await lookupRoomId(roomCode, signal);
  // The server never version-checks a display; the version is informational.
  return withConnectionTimeout(client.joinById(roomId, withClientVersion({ role: ROLE_VIEW_SCREEN })), signal);
}

/**
 * Create a new room as a player (no view screen required).
 * The creating player becomes the host/admin and drives the setup wizard
 * from their device.
 *
 * @param name            Player display name (max 20 chars)
 * @param signal          Optional abort signal
 * @param turnstileToken  Optional Cloudflare Turnstile response token (issue #27)
 */
export async function createRoom(
  name: string,
  signal?: AbortSignal,
  turnstileToken?: string,
): Promise<Colyseus.Room> {
  const client = await getClient();
  const [reclaimKey, appCheckHeaders] = await Promise.all([
    getReclaimKey(),
    resolveAppCheckHeaders(),
  ]);
  const options: Record<string, unknown> = { role: ROLE_PLAYER, name, reclaimKey };
  if (turnstileToken) {
    options.turnstileToken = turnstileToken;
  }
  const versioned = withClientVersion(options);
  return withConnectionTimeout(
    appCheckHeaders
      ? client.matchMakeWithHeaders("create", "gamma_room", versioned, appCheckHeaders)
      : client.create("gamma_room", versioned),
    signal,
  );
}

/**
 * Join an existing room as a player. Also used to reclaim your own slot after
 * a refresh or dropped connection — the device reclaim key proves ownership.
 *
 * @param roomCode  room code shown on the view screen or host device
 * @param name      Player display name (max 20 chars)
 */
export async function joinRoom(roomCode: string, name: string, signal?: AbortSignal): Promise<Colyseus.Room> {
  const client = await getClient();
  const [reclaimKey, roomId, appCheckHeaders] = await Promise.all([
    getReclaimKey(),
    lookupRoomId(roomCode, signal),
    resolveAppCheckHeaders(),
  ]);
  const versioned = withClientVersion({ role: ROLE_PLAYER, name, reclaimKey });
  return withConnectionTimeout(
    appCheckHeaders
      ? client.matchMakeWithHeaders("joinById", roomId, versioned, appCheckHeaders)
      : client.joinById(roomId, versioned),
    signal,
  );
}

/**
 * Resume a dropped session with Colyseus' reconnection token (CLI-03). This
 * keeps the same sessionId, so no slot migration is needed at all. Callers
 * fall back to `joinRoom` (name + reclaim key) when the token has expired.
 */
export async function reconnectRoom(reconnectionToken: string, signal?: AbortSignal): Promise<Colyseus.Room> {
  const client = await getClient();
  const appCheckHeaders = await resolveAppCheckHeaders();
  return withConnectionTimeout(
    client.reconnectWithOptions(reconnectionToken, withClientVersion({}), appCheckHeaders),
    signal,
  );
}
