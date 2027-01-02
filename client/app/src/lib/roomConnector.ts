/**
 * client/app/src/lib/roomConnector.ts
 *
 * Manages session persistence, room wiring, and connection flows.
 * Extracted from App.svelte (M1).
 */
import type { Room } from "colyseus.js";
import { createConnectionWatchdog, type WatchdogOptions } from "./connectionWatchdog";
import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import type { RoomState, ClientRole } from "../../../shared/types";
import {
  joinRoom,
  createRoom,
  joinAsViewer,
  reconnectRoom,
  JoinAbortedError,
} from "../../../shared/colyseusClient";
import {
  DEFAULT_ICON_BG,
  parseIconDesign,
  serializeIconDesign,
} from "../../../shared/playerIconDesign";

const SESSION_KEY = "gamma-session";
/**
 * RES-08: web sessions live in sessionStorage, which dies with the tab. A
 * player who closed the tab by accident used to land on a blank start
 * screen with no way back but retyping the code. This hint (no token: the
 * slot is reclaimed by name + device key) brings back the "Back to CODE"
 * tile for a while.
 */
const LAST_ROOM_KEY = "gamma-last-room";
const LAST_ROOM_TTL_MS = 3 * 60 * 60 * 1000;
const PLAYER_NAME_KEY = "gamma-player-name";
const PLAYER_DRAWING_KEY = "gamma-player-drawing";
const MAX_PLAYER_NAME_LENGTH = 20;

export interface SessionInfo {
  roomCode: string;
  name: string;
  /** Client-side role (Q7). `"viewer"` maps to the wire role `"view_screen"`
   * via `toWireRole` in client/shared/types.ts. */
  role: ClientRole;
  /** Colyseus reconnection token of the last live connection (CLI-03). */
  reconnectionToken?: string;
}

/** Close codes sent by the server (mirrors server/src/rooms/GammaRoom.ts). */
export const CLOSE_CODE_SESSION_REPLACED = 4008;
export const CLOSE_CODE_KICKED = 4010;
/** The room moved to another server (a server is shutting down). */
export const CLOSE_CODE_ROOM_MOVED = 4012;

/**
 * Matchmaking refusals (mirrors server/src/matchmakeRefusals.ts). All of these
 * are final: the reconnect loop stops on them instead of retrying.
 *   4013  this app build is older than the server's MIN_CLIENT_VERSION
 *         (create, join or reconnect) → the "Please update Gamma" screen
 *   4014  this address started too many rooms recently (create only)
 *   4015  every server is at its room cap (create only)
 *   4016  Cloudflare Turnstile verification failed or unavailable (create only)
 *   4017  Firebase App Check verification failed or unavailable
 */
export const ERROR_CODE_UPDATE_REQUIRED = 4013;
export const ERROR_CODE_ROOM_CREATE_LIMITED = 4014;
export const ERROR_CODE_SERVERS_BUSY = 4015;
export const ERROR_CODE_TURNSTILE_FAILED = 4016;
export const ERROR_CODE_APP_CHECK_FAILED = 4017;

export const UPDATE_REQUIRED_MESSAGE =
  "This version of Gamma is out of date. Please update the app (or reload the page) to keep playing.";
export const ROOM_CREATE_LIMITED_MESSAGE = "You've started a lot of rooms — try again in a few minutes.";
export const SERVERS_BUSY_MESSAGE = "Servers are busy — try again shortly.";
export const TURNSTILE_FAILED_MESSAGE =
  "Verification failed — please complete the check and try again.";
export const APP_CHECK_FAILED_WEB_MESSAGE =
  "Playing requires the official Gamma Party mobile app. Use this browser as a Big Screen display instead.";
export const APP_CHECK_FAILED_NATIVE_MESSAGE =
  "App verification failed — please try again or update the Gamma Party app.";

/** Join/close codes that end a connection attempt for good (never retried). */
const FINAL_JOIN_ERROR_CODES = [
  4002, 4004, 4006, 4009, CLOSE_CODE_KICKED, 4011,
  ERROR_CODE_UPDATE_REQUIRED, ERROR_CODE_ROOM_CREATE_LIMITED, ERROR_CODE_SERVERS_BUSY,
  ERROR_CODE_TURNSTILE_FAILED, ERROR_CODE_APP_CHECK_FAILED,
];

/** The numeric code of a Colyseus join/matchmaking error, if it has one. */
export function joinErrorCode(e: unknown): number | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : undefined;
}

/** The server turned this build away as too old (4013). */
export function isUpdateRequiredError(e: unknown): boolean {
  return joinErrorCode(e) === ERROR_CODE_UPDATE_REQUIRED;
}

/** Why a room connection ended, as seen by the app shell. "moved": the room
 *  now lives on another server — rejoin it by code, same name and device key. */
export type LeaveReason = "kicked" | "replaced" | "dropped" | "moved";

/** Shown after following a room that had to end its game to move. */
export const ROOM_MOVED_INTERRUPTED_MESSAGE =
  "The game server restarted for maintenance, so that game ended early. Everyone's still here.";

export interface SavedPlayerProfile {
  name: string;
  drawing: string;
}

function sanitizePlayerName(name: string): string {
  // Code-point aware so emoji are never split (mirrors the server, SRV-24).
  return Array.from(name.trim()).slice(0, MAX_PLAYER_NAME_LENGTH).join("").trim();
}

function normalizePlayerDrawing(raw: string | null | undefined): string {
  if (!raw) return "";

  const parsed = parseIconDesign(raw);
  if (!parsed) return "";

  return serializeIconDesign({
    ...parsed,
    bgColor: parsed.bgColor || DEFAULT_ICON_BG,
  });
}

/**
 * Session persistence (mobile-app-design §8.7). The reconnect token is the
 * most critical persisted value (auto-rejoin), so on native it lives in
 * `@capacitor/preferences` (UserDefaults / SharedPreferences) — WKWebView
 * storage can be evicted by iOS. Web keeps using sessionStorage.
 */
export async function saveSession(info: SessionInfo): Promise<void> {
  const raw = JSON.stringify(info);
  if (Capacitor.isNativePlatform()) {
    try { await Preferences.set({ key: SESSION_KEY, value: raw }); } catch { /* non-critical */ }
    return;
  }
  try {
    sessionStorage.setItem(SESSION_KEY, raw);
  } catch { /* quota exceeded or private browsing — non-critical */ }
  if (info.role !== "player") return;
  try {
    localStorage.setItem(LAST_ROOM_KEY, JSON.stringify({ roomCode: info.roomCode, name: info.name, savedAt: Date.now() }));
  } catch { /* non-critical */ }
}

/** RES-08: the room this browser was last playing in, if recent (web only). */
export function loadLastRoomHint(now = Date.now()): { roomCode: string; name: string } | null {
  if (Capacitor.isNativePlatform()) return null;
  try {
    const raw = localStorage.getItem(LAST_ROOM_KEY);
    if (!raw) return null;
    const hint = JSON.parse(raw) as { roomCode?: unknown; name?: unknown; savedAt?: unknown };
    if (typeof hint.roomCode !== "string" || typeof hint.name !== "string" || typeof hint.savedAt !== "number") return null;
    if (!hint.roomCode || !hint.name || now - hint.savedAt > LAST_ROOM_TTL_MS) return null;
    return { roomCode: hint.roomCode, name: hint.name };
  } catch {
    return null;
  }
}

export async function loadSession(): Promise<SessionInfo | null> {
  if (Capacitor.isNativePlatform()) {
    try {
      const { value } = await Preferences.get({ key: SESSION_KEY });
      if (!value) return null;
      return JSON.parse(value) as SessionInfo;
    } catch { return null; }
  }
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as SessionInfo;
  } catch { return null; }
}

export async function clearSession(): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    try { await Preferences.remove({ key: SESSION_KEY }); } catch { /* non-critical */ }
    return;
  }
  try { sessionStorage.removeItem(SESSION_KEY); } catch { /* non-critical */ }
  try { localStorage.removeItem(LAST_ROOM_KEY); } catch { /* non-critical */ }
}

export function saveSavedPlayerName(name: string): void {
  const sanitized = sanitizePlayerName(name);

  try {
    if (!sanitized) {
      localStorage.removeItem(PLAYER_NAME_KEY);
      return;
    }

    localStorage.setItem(PLAYER_NAME_KEY, sanitized);
  } catch { /* non-critical */ }
}

export function loadSavedPlayerName(): string {
  try {
    return sanitizePlayerName(localStorage.getItem(PLAYER_NAME_KEY) ?? "");
  } catch {
    return "";
  }
}

export function saveSavedPlayerDrawing(iconDesign: string): void {
  const normalized = normalizePlayerDrawing(iconDesign);

  try {
    if (!normalized) {
      localStorage.removeItem(PLAYER_DRAWING_KEY);
      return;
    }

    localStorage.setItem(PLAYER_DRAWING_KEY, normalized);
  } catch { /* non-critical */ }
}

export function loadSavedPlayerDrawing(): string {
  try {
    const normalized = normalizePlayerDrawing(localStorage.getItem(PLAYER_DRAWING_KEY));
    if (!normalized) {
      localStorage.removeItem(PLAYER_DRAWING_KEY);
      return "";
    }

    return normalized;
  } catch {
    return "";
  }
}

export function loadSavedPlayerProfile(): SavedPlayerProfile {
  return {
    name: loadSavedPlayerName(),
    drawing: loadSavedPlayerDrawing(),
  };
}

export function sendPlayerDrawingToRoom(
  room: Room<RoomState>,
  iconDesign: string,
): boolean {
  const normalized = normalizePlayerDrawing(iconDesign);
  const parsed = parseIconDesign(normalized);
  if (!normalized || !parsed) return false;

  room.send("customize_player", {
    iconEmoji: "",
    iconText: "",
    iconBgColor: parsed.bgColor || DEFAULT_ICON_BG,
    iconDesign: normalized,
  });

  return true;
}

export function applySavedPlayerDrawingToRoom(room: Room<RoomState>): boolean {
  return sendPlayerDrawingToRoom(room, loadSavedPlayerDrawing());
}

export function describeError(e: unknown): string {
  // Refusals read the same whatever wording the server used.
  switch (joinErrorCode(e)) {
    case ERROR_CODE_UPDATE_REQUIRED: return UPDATE_REQUIRED_MESSAGE;
    case ERROR_CODE_ROOM_CREATE_LIMITED: return ROOM_CREATE_LIMITED_MESSAGE;
    case ERROR_CODE_SERVERS_BUSY: return SERVERS_BUSY_MESSAGE;
    case ERROR_CODE_TURNSTILE_FAILED: {
      const serverMessage = e instanceof Error
        ? e.message
        : typeof (e as { message?: unknown } | null)?.message === "string"
          ? (e as { message: string }).message
          : "";
      return serverMessage || TURNSTILE_FAILED_MESSAGE;
    }
    case ERROR_CODE_APP_CHECK_FAILED: {
      const serverMessage = e instanceof Error
        ? e.message
        : typeof (e as { message?: unknown } | null)?.message === "string"
          ? (e as { message: string }).message
          : "";
      if (!Capacitor.isNativePlatform()) {
        if (/temporarily unavailable/i.test(serverMessage)) return serverMessage;
        return APP_CHECK_FAILED_WEB_MESSAGE;
      }
      return serverMessage || APP_CHECK_FAILED_NATIVE_MESSAGE;
    }
  }
  if (e instanceof Error) return e.message || "Something went wrong.";

  if (typeof e === "object" && e !== null) {
    const maybeEvent = e as { type?: string; message?: unknown; constructor?: { name?: string } };
    const tag = Object.prototype.toString.call(e);
    if (maybeEvent.type === "error" || maybeEvent.type === "timeout" || maybeEvent.constructor?.name === "ProgressEvent" || tag === "[object ProgressEvent]") {
      return "Could not reach the game server. This browser may not support the required connection features, or the public server URL/WebSocket routing may be blocked.";
    }
    if (typeof maybeEvent.message === "string" && maybeEvent.message.length > 0) {
      return maybeEvent.message;
    }
  }

  return String(e);
}

/**
 * Wire a newly joined/created room to the app's state variables.
 * Returns a cleanup function that removes the Colyseus listeners.
 */
export function wireRoom(
  r: Room<RoomState>,
  callbacks: {
    onStateChange: (state: RoomState, phase: string) => void;
    /** A non-fatal message from the server (e.g. "Waiting for 2 players"). */
    onServerMessage: (message: string) => void;
    onLeave: (message: string, reason: LeaveReason) => void;
  },
  watchdogOptions?: WatchdogOptions,
): () => void {
  // RES-04: a socket that died without a close event (Wi-Fi ↔ cellular,
  // phone slept with the app open) is noticed within ~12 s of silence while
  // the page is visible, instead of whenever the OS gives up on it.
  const watchdog = createConnectionWatchdog(() => {
    console.warn("[gamma] no heartbeat from the game server — treating the connection as lost");
    r.removeAllListeners();
    try {
      // Not consented: the server keeps the slot for the reconnect.
      void r.leave(false);
    } catch {
      /* already closed */
    }
    callbacks.onLeave("Lost connection to the game server.", "dropped");
  }, watchdogOptions);
  r.onMessage("hb", () => watchdog.heard());

  r.onStateChange((s) => {
    watchdog.heard();
    callbacks.onStateChange(s, s.phase);
  });

  // Room-level "error" messages are informational (start blocked, game not
  // available…). They used to have no listener at all.
  r.onMessage("error", (payload: { message?: unknown } | undefined) => {
    if (typeof payload?.message === "string") callbacks.onServerMessage(payload.message);
  });
  // The close code drives the outcome; these just avoid "not registered" noise.
  r.onMessage("kicked", () => {});
  r.onMessage("session_replaced", () => {});
  // The server is shutting down and has moved this room to another server
  // (same code, players, host and scores). Follow it right away instead of
  // waiting for the close. `interrupted`: a game had to end early to move.
  r.onMessage("room_moved", (payload: { interrupted?: unknown } | undefined) => {
    callbacks.onLeave(payload?.interrupted === true ? ROOM_MOVED_INTERRUPTED_MESSAGE : "", "moved");
  });

  // CLI-23: transport errors are always followed by onLeave, which decides
  // whether to reconnect; logging here avoids a misleading
  // "Server error undefined: unknown" overlay racing the reconnect.
  r.onError((code: number, msg?: string) => {
    console.warn(`[gamma] room error ${code ?? "?"}: ${msg ?? "connection error"}`);
  });

  r.onLeave((code: number) => {
    watchdog.stop();
    if (code === CLOSE_CODE_KICKED) {
      callbacks.onLeave("You were removed from the room by the host.", "kicked");
    } else if (code === CLOSE_CODE_SESSION_REPLACED) {
      callbacks.onLeave("You're now playing from another tab or device.", "replaced");
    } else if (code === CLOSE_CODE_ROOM_MOVED) {
      callbacks.onLeave("", "moved");
    } else {
      callbacks.onLeave("Lost connection to the game server.", "dropped");
    }
  });

  return () => {
    watchdog.stop();
    r.removeAllListeners();
  };
}

/**
 * CLI-01: the join promise resolves before the first state patch arrives,
 * so `room.state.roomCode`/`phase` are still defaults at that point (which
 * meant the host's session was never saved). Wait for real state.
 */
export function waitForFirstState(r: Room<RoomState>, timeoutMs = 6000): Promise<RoomState> {
  return new Promise((resolve, reject) => {
    if (r.state?.roomCode) {
      resolve(r.state);
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for the room to respond."));
    }, timeoutMs);
    r.onStateChange.once((s) => {
      clearTimeout(timer);
      resolve(s);
    });
  });
}

/** Errors after which retrying a reconnect is pointless. */
export function isFatalJoinError(e: unknown): boolean {
  if (e instanceof JoinAbortedError) return /cancelled/i.test(e.message);
  const code = joinErrorCode(e);
  if (code !== undefined && FINAL_JOIN_ERROR_CODES.includes(code)) return true;
  const message = describeError(e);
  return /not found|removed from this room|already taken|in progress/i.test(message);
}

export { JoinAbortedError };

export async function viewerJoinRoom(
  roomCode: string,
  signal?: AbortSignal,
): Promise<Room<RoomState>> {
  return joinAsViewer(roomCode, signal) as Promise<Room<RoomState>>;
}

export async function onJoin(
  roomCode: string,
  name: string,
  signal?: AbortSignal,
): Promise<Room<RoomState>> {
  return joinRoom(roomCode, name, signal) as Promise<Room<RoomState>>;
}

export async function onHost(
  name: string,
  signal?: AbortSignal,
  turnstileToken?: string,
): Promise<Room<RoomState>> {
  return createRoom(name, signal, turnstileToken) as Promise<Room<RoomState>>;
}

export async function onReconnect(
  reconnectionToken: string,
  signal?: AbortSignal,
): Promise<Room<RoomState>> {
  return reconnectRoom(reconnectionToken, signal) as Promise<Room<RoomState>>;
}
