/**
 * server/src/rooms/roomHandoff.ts
 *
 * Moving a room to another server process while this one drains (INF-10).
 *
 * When a server pod shuts down (rollout, node drain, scale-down) it moves each
 * room to another pod at a safe point — the lobby or the results screen —
 * instead of ending it:
 *
 *  1. The old room writes a snapshot of everything that survives a game
 *     boundary (code, players with their device keys, host, scores, setup,
 *     selected game, playlist, and players who dropped out of the last game
 *     and may still come back) to presence under a one-time random key.
 *  2. It asks the matchmaker for a room on another process, passing only that
 *     key (`{ handoff: <key> }`); the new room reads and deletes the snapshot
 *     in `onCreate` and restores it with every player slot waiting for its
 *     owner, inside the usual reconnect grace window.
 *  3. The old room points the room code at the new room, tells its clients
 *     `room_moved`, and closes with CLOSE_CODE_ROOM_MOVED.
 *  4. Phones and TVs rejoin by code — players with their name and device
 *     reclaim key, so they get their own slot back (and the host stays host).
 *
 * A client cannot forge a hand-off: `create` options come from the network,
 * but a snapshot can only be read with its random key, and the key only ever
 * travels between servers.
 */
import { randomBytes } from "node:crypto";
import type { GameConfig } from "../schema/GameConfig";

/** Join/create option carrying the snapshot key. */
export const HANDOFF_OPTION = "handoff";

/** How long a snapshot waits in presence for its new room. */
export const HANDOFF_SNAPSHOT_TTL_SECONDS = 120;

/** Close code for the clients of a room that moved (mirrored in the client's roomConnector). */
export const CLOSE_CODE_ROOM_MOVED = 4012;

/** Snapshot format version; a server that can't read it refuses the hand-off. */
export const ROOM_SNAPSHOT_VERSION = 1;

const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const MAX_PLAYERS = 64;
const MAX_QUEUE = 50;
const MAX_BANNED = 256;

type Permission = "unknown" | "granted" | "denied";

export interface PlayerSnapshot {
  name: string;
  score: number;
  isReady: boolean;
  isEliminated: boolean;
  teamName: string;
  iconEmoji: string;
  iconText: string;
  iconBgColor: string;
  iconDesign: string;
  micPermission: Permission;
  motionPermission: Permission;
  /** SRV-05 device reclaim key. Never replicated; only in this short-lived snapshot. */
  reclaimKey: string | null;
  isHost: boolean;
}

/**
 * RES-01: a player who dropped out of the last game and has not come back
 * yet. Their slot is gone, but they may still return by name and device key
 * until the room is back in the lobby.
 */
export interface ParkedPlayerSnapshot {
  name: string;
  score: number;
  isEliminated: boolean;
  teamName: string;
  iconEmoji: string;
  iconText: string;
  iconBgColor: string;
  iconDesign: string;
  micPermission: Permission;
  motionPermission: Permission;
  reclaimKey: string;
  /** How long ago they were parked, so the new room keeps the same expiry. */
  parkedAgoMs: number;
}

export interface RoomSnapshot {
  version: typeof ROOM_SNAPSHOT_VERSION;
  roomCode: string;
  /** The only phases a room moves in: no game is running. */
  phase: "lobby" | "game_over";
  selectedGame: string;
  resolvedGameMode: string;
  gameConfig: {
    roundCount: number;
    practiceRoundEnabled: boolean;
    relaxedTimers?: boolean;
    timeLimitSecs: number;
    matchMode: GameConfig["matchMode"];
    gameMode: string;
  };
  /** GX-04: the host's match mode before the last game rewrote it. */
  matchModeBeforeGame: GameConfig["matchMode"] | null;
  gameQueue: string[];
  queueIndex: number;
  locationMode: "same" | "remote" | "";
  activityLevel: "none" | "some" | "full" | "";
  hasSecondaryDisplay: boolean;
  colorBlindFilter?: boolean;
  setupStep: number;
  players: PlayerSnapshot[];
  /**
   * Added after version 1 without a version bump: a server that does not
   * know these fields ignores them, and a snapshot without them reads as
   * "nobody parked, no owner".
   */
  parked: ParkedPlayerSnapshot[];
  /** Device key of the player who should be host when present (see GammaRoom._ownerKey). */
  ownerKey: string | null;
  bannedNames: string[];
  bannedKeys: string[];
}

/** A one-time key for a snapshot (192 bits, URL-safe). */
export function newHandoffToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Presence key holding a snapshot. */
export function handoffSnapshotKey(token: string): string {
  return `gamma:handoff:${token}`;
}

/** The snapshot key from room-create options, or null when this is no hand-off. */
export function readHandoffToken(options: unknown): string | null {
  if (typeof options !== "object" || options === null) return null;
  const value = (options as Record<string, unknown>)[HANDOFF_OPTION];
  return typeof value === "string" && TOKEN_RE.test(value) ? value : null;
}

/** True when room-create options ask for a hand-off at all (even a malformed one). */
export function isHandoffRequest(options: unknown): boolean {
  return typeof options === "object" && options !== null && HANDOFF_OPTION in options;
}

// ── Parsing ────────────────────────────────────────────────────────────────
// The snapshot comes from another server through Redis, but it is still read
// defensively: a corrupt or newer-format snapshot must fail the hand-off (the
// room stays where it is), never crash the new room or inject odd state.

function str(v: unknown, max = 200): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function bool(v: unknown): boolean {
  return v === true;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(v as T) ? (v as T) : fallback;
}

function strings(v: unknown, maxItems: number, maxLen = 200): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string").slice(0, maxItems).map((s) => s.slice(0, maxLen)) : [];
}

const PERMISSIONS = ["unknown", "granted", "denied"] as const;
const RECLAIM_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;

function reclaimKeyOrNull(v: unknown): string | null {
  return typeof v === "string" && RECLAIM_KEY_RE.test(v) ? v : null;
}
const MATCH_MODES = ["ffa", "1v1_bracket"] as const;

function parsePlayer(raw: unknown): PlayerSnapshot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  const name = str(p.name, 64);
  if (!name) return null;
  const key = p.reclaimKey;
  return {
    name,
    score: num(p.score),
    isReady: bool(p.isReady),
    isEliminated: bool(p.isEliminated),
    teamName: str(p.teamName, 64),
    iconEmoji: str(p.iconEmoji, 32),
    iconText: str(p.iconText, 32),
    iconBgColor: str(p.iconBgColor, 32),
    // Same bound as the customize_player icon cap.
    iconDesign: str(p.iconDesign, 32 * 1024),
    micPermission: oneOf(p.micPermission, PERMISSIONS, "unknown"),
    motionPermission: oneOf(p.motionPermission, PERMISSIONS, "unknown"),
    reclaimKey: reclaimKeyOrNull(key),
    isHost: bool(p.isHost),
  };
}

function parseParked(raw: unknown): ParkedPlayerSnapshot | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  const name = str(p.name, 64);
  const reclaimKey = reclaimKeyOrNull(p.reclaimKey);
  // A parked slot without a key could be taken by anyone typing the name.
  if (!name || !reclaimKey) return null;
  return {
    name,
    score: num(p.score),
    isEliminated: bool(p.isEliminated),
    teamName: str(p.teamName, 64),
    iconEmoji: str(p.iconEmoji, 32),
    iconText: str(p.iconText, 32),
    iconBgColor: str(p.iconBgColor, 32),
    iconDesign: str(p.iconDesign, 32 * 1024),
    micPermission: oneOf(p.micPermission, PERMISSIONS, "unknown"),
    motionPermission: oneOf(p.motionPermission, PERMISSIONS, "unknown"),
    reclaimKey,
    parkedAgoMs: Math.max(0, num(p.parkedAgoMs)),
  };
}

/** Parse a snapshot read from presence; null when it is missing, corrupt or of another version. */
export function parseRoomSnapshot(raw: unknown): RoomSnapshot | null {
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof data !== "object" || data === null) return null;
  const s = data as Record<string, unknown>;
  if (s.version !== ROOM_SNAPSHOT_VERSION) return null;
  const roomCode = str(s.roomCode, 16);
  if (!/^[A-Z0-9]{4,10}$/.test(roomCode)) return null;
  if (s.phase !== "lobby" && s.phase !== "game_over") return null;
  if (!Array.isArray(s.players)) return null;

  const config = (typeof s.gameConfig === "object" && s.gameConfig !== null ? s.gameConfig : {}) as Record<string, unknown>;
  const players = s.players.slice(0, MAX_PLAYERS).map(parsePlayer).filter((p): p is PlayerSnapshot => p !== null);
  const parked = Array.isArray(s.parked)
    ? s.parked.slice(0, MAX_PLAYERS).map(parseParked).filter((p): p is ParkedPlayerSnapshot => p !== null)
    : [];
  const queue = strings(s.gameQueue, MAX_QUEUE, 100);
  return {
    version: ROOM_SNAPSHOT_VERSION,
    roomCode,
    phase: s.phase,
    selectedGame: str(s.selectedGame, 100),
    resolvedGameMode: str(s.resolvedGameMode, 64),
    gameConfig: {
      roundCount: Math.max(1, Math.round(num(config.roundCount, 1))),
      practiceRoundEnabled: bool(config.practiceRoundEnabled),
      relaxedTimers: bool(config.relaxedTimers),
      timeLimitSecs: Math.max(1, Math.round(num(config.timeLimitSecs, 60))),
      matchMode: oneOf(config.matchMode, MATCH_MODES, "ffa"),
      gameMode: str(config.gameMode, 64) || "default",
    },
    matchModeBeforeGame: s.matchModeBeforeGame === null ? null : oneOf(s.matchModeBeforeGame, MATCH_MODES, "ffa"),
    gameQueue: queue,
    queueIndex: Math.min(Math.max(0, Math.round(num(s.queueIndex))), Math.max(0, queue.length - 1)),
    locationMode: oneOf(s.locationMode, ["same", "remote", ""] as const, ""),
    activityLevel: oneOf(s.activityLevel, ["none", "some", "full", ""] as const, ""),
    hasSecondaryDisplay: bool(s.hasSecondaryDisplay),
    colorBlindFilter: bool(s.colorBlindFilter),
    setupStep: Math.max(0, Math.round(num(s.setupStep))),
    players,
    parked,
    ownerKey: reclaimKeyOrNull(s.ownerKey),
    bannedNames: strings(s.bannedNames, MAX_BANNED, 64),
    bannedKeys: strings(s.bannedKeys, MAX_BANNED, 128),
  };
}
