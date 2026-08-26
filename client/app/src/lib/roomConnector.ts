/**
 * client/app/src/lib/roomConnector.ts
 *
 * Manages session persistence, room wiring, and connection flows.
 * Extracted from App.svelte (M1).
 */
import type { Room } from "colyseus.js";
import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import type { RoomState, ClientRole } from "../../../shared/types";
import { joinRoom, createRoom, joinAsViewer } from "../../../shared/colyseusClient";
import { isGoogleInAppBrowser } from "./browserEnv";
import {
  DEFAULT_ICON_BG,
  parseIconDesign,
  serializeIconDesign,
} from "../../../shared/playerIconDesign";

const SESSION_KEY = "gamma-session";
const PLAYER_NAME_KEY = "gamma-player-name";
const PLAYER_DRAWING_KEY = "gamma-player-drawing";
const MAX_PLAYER_NAME_LENGTH = 20;

export interface SessionInfo {
  roomCode: string;
  name: string;
  /** Client-side role (Q7). `"viewer"` maps to the wire role `"view_screen"`
   * via `toWireRole` in client/shared/types.ts. */
  role: ClientRole;
}

export interface SavedPlayerProfile {
  name: string;
  drawing: string;
}

function sanitizePlayerName(name: string): string {
  return name.trim().slice(0, MAX_PLAYER_NAME_LENGTH);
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
  if (e instanceof Error) return e.message;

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
    onError: (error: string) => void;
    onLeave: (error: string, wasKicked: boolean) => void;
  },
): () => void {
  r.onStateChange((s) => {
    callbacks.onStateChange(s, s.phase);
  });

  // GSA (Google Search App) on iOS: its WKWebView drops `ROOM_STATE_PATCH`
  // binary frames after the join snapshot, so onStateChange would fire once and
  // never again (the host taps setup options but the lobby never advances).
  // Tell the server to push us the full state on every patch tick instead,
  // using the `ROOM_STATE`/`setState` path the join snapshot already proved
  // works on this client. See GammaRoom.broadcastPatch() / mark_inapp_browser.
  if (isGoogleInAppBrowser()) {
    try {
      r.send("mark_inapp_browser", {});
    } catch { /* non-critical: server falls back to normal patches */ }
  }

  // DEBUG (GSA patch delivery): hook the raw WebSocket to count incoming
  // messages by Colyseus protocol code and catch any decode throw. The live
  // server + colyseus.js probe (scripts/patch-probe.cjs) proved the server
  // broadcasts patches (code 15) and the SDK decodes them fine in node — so
  // on iOS GSA, where onStateChange fires once (join snapshot, code 14) then
  // never again, this counter tells us whether the patch frames reach
  // onmessage at all (code 15 stays 0 → GSA drops the frames) or arrive but
  // fail to decode (code 15 increments + err is set). Rendered in App.svelte's
  // dev overlay. Codes: 14 = ROOM_STATE (join snapshot), 15 = ROOM_STATE_PATCH.
  if (import.meta.env?.DEV && typeof window !== "undefined") {
    try {
      const ws = (r as unknown as {
        connection?: { transport?: { ws?: WebSocket } };
      })?.connection?.transport?.ws;
      if (ws) {
        const w = window as unknown as {
          __gammaWsDiag?: {
            codes: Record<number, number>;
            err: string;
            n: number;
            _hookedWs?: WebSocket;
            _origOnMessage?: ((ev: MessageEvent) => void) | null;
          };
        };
        if (!w.__gammaWsDiag) {
          w.__gammaWsDiag = { codes: {}, err: "", n: 0 };
        }
        const diag = w.__gammaWsDiag;
        // Key the hook to the WebSocket instance, not a one-shot flag: on a
        // reconnect/new room wireRoom hands us a fresh socket, and the old one
        // is dead — leaving the hook on it would freeze ws14/ws15 at exactly
        // the moment the overlay exists to observe. Restore the previous
        // socket's handler, then hook the new one.
        if (diag._hookedWs && diag._hookedWs !== ws) {
          try {
            diag._hookedWs.onmessage = diag._origOnMessage ?? null;
          } catch { /* non-critical */ }
          diag._hookedWs = undefined;
        }
        if (diag._hookedWs !== ws) {
          diag._hookedWs = ws;
          diag._origOnMessage = ws.onmessage as ((ev: MessageEvent) => void) | null;
          ws.onmessage = (ev: MessageEvent) => {
            diag.n++;
            try {
              const d = ev.data;
              if (d instanceof ArrayBuffer && d.byteLength > 0) {
                const code = new Uint8Array(d)[0];
                diag.codes[code] = (diag.codes[code] ?? 0) + 1;
              }
            } catch { /* ignore */ }
            try {
              diag._origOnMessage?.call(ws, ev);
            } catch (e: unknown) {
              diag.err = String((e as Error)?.message ?? e).slice(0, 50);
            }
          };
        }
      }
    } catch { /* non-critical diagnostic */ }
  }

  r.onError((code: number, msg?: string) => {
    const error = `Server error ${code}: ${msg ?? "unknown"}`;
    callbacks.onError(error);
  });

  r.onLeave((code: number) => {
    if (code === 4001) {
      callbacks.onLeave("You were kicked from the room by the host.", true);
    } else {
      callbacks.onLeave("Disconnected from server.", false);
    }
  });

  return () => {
    r.removeAllListeners();
  };
}

export async function viewerJoinRoom(
  roomCode: string,
): Promise<Room<RoomState>> {
  return joinAsViewer(roomCode);
}

export async function onJoin(
  roomCode: string,
  name: string,
): Promise<Room<RoomState>> {
  return joinRoom(roomCode, name);
}

export async function onHost(
  name: string,
): Promise<Room<RoomState>> {
  return createRoom(name);
}
