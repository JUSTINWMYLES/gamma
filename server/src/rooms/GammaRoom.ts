/**
 * server/src/rooms/GammaRoom.ts
 *
 * The single Colyseus room type used for all game sessions.
 *
 * Responsibilities
 * ────────────────
 * • Create and manage RoomState Schema
 * • Handle player/view-screen join and leave (including reconnect)
 * • Process lobby messages (select_game, update_config, start_game, player_ready)
 * • Dynamically load the selected game plugin at start time
 * • Route all in-game input messages to the active game plugin
 *
 * Security notes
 * ──────────────
 * • All game logic executes on the server; clients cannot modify state directly
 * • The host role is a flag (hostSessionId) — not elevated WebSocket permissions
 * • Phase transitions are server-authoritative; client messages only trigger
 *   them after server validation
 */

import { Room, Client, ServerError, matchMaker } from "@colyseus/core";
import type { IncomingMessage } from "http";
import { RoomState } from "../schema/RoomState";
import { PlayerState } from "../schema/PlayerState";
import { GameConfig } from "../schema/GameConfig";
import { BracketState } from "../schema/BracketState";
import { BaseGame } from "../games/BaseGame";
import { SERVER_VERSION } from "../version";
import { loadGame, getAvailableGames } from "../games/gameLoader";
import { generateRoomCode } from "../utils/rng";
import { meter, tracer } from "../telemetry";
import { SpanStatusCode, type Span } from "@opentelemetry/api";
import { ArraySchema } from "@colyseus/schema";
import {
  sanitizePlayerName,
  playerNamesMatch,
} from "./playerNameUtils";
import { sanitizeIconDesignForStorage } from "../utils/playerIconDesign";
import {
  RECONNECT_GRACE_MS,
  RECONNECT_GRACE_SECONDS,
  ROOM_EMPTY_KEEPALIVE_MS,
  HEARTBEAT_INTERVAL_MS,
  isOriginAllowed,
} from "../config";
import { normalizePlayerNameForComparison } from "./playerNameUtils";
import {
  CLOSE_CODE_ROOM_MOVED,
  HANDOFF_OPTION,
  HANDOFF_SNAPSHOT_TTL_SECONDS,
  ROOM_SNAPSHOT_VERSION,
  handoffSnapshotKey,
  isHandoffRequest,
  newHandoffToken,
  parseRoomSnapshot,
  readHandoffToken,
  type RoomSnapshot,
} from "./roomHandoff";
import { trackRoom, untrackRoom, type DrainableRoom, type HandoffOutcome } from "../drain";
import {
  clientAddressConfigFromEnv,
  resolveClientAddress,
  type ClientAddressConfig,
} from "../clientAddress";
import { assertClientVersionAllowed, clientConfigFromEnv, type ClientConfig } from "../clientVersion";

/** Options passed from clients at join time.
 * `role` is typed loosely (string) because a raw-WebSocket client can send any
 * value; it is validated/normalized in `onAuth`. The official client sends
 * `"view_screen"` or `"player"`; `"viewer"` is accepted as a historical alias
 * for a view screen (S60/Q7). */
interface JoinOptions {
  role?: string;
  name?: string;
  /**
   * SRV-05: client-generated per-device secret (random, ≥16 chars) sent with
   * every player join. The server remembers it for the slot (never
   * replicated) and requires it to reclaim that slot by name after a refresh
   * or drop, so another phone can no longer take over a disconnected player's
   * (or the host's) slot just by typing the same name. Slots created by a
   * legacy client without a key keep the old name-only reclaim.
   */
  reclaimKey?: string;
  /**
   * LAUNCH-04: the app build's version (client/app/package.json). Checked
   * against MIN_CLIENT_VERSION; absent on older builds and raw clients.
   */
  clientVersion?: string;
}

/** Valid reclaim keys: 16–128 URL-safe characters. */
const RECLAIM_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
function sanitizeReclaimKey(value: unknown): string | null {
  return typeof value === "string" && RECLAIM_KEY_RE.test(value) ? value : null;
}

/**
 * SRV-01: message payloads arrive straight from msgpack and can be any type
 * (null, number, array…). Handlers read fields off them, so every payload is
 * normalised to a plain object before a handler sees it.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && !(value instanceof Uint8Array);
}

/**
 * Close codes the server sends to players (mirrored in the client's
 * roomConnector). 4001 is the origin-rejection ServerError, so kicks use their
 * own code (SRV-23).
 */
export const CLOSE_CODE_SESSION_REPLACED = 4008;
export const CLOSE_CODE_KICKED = 4010;
export { CLOSE_CODE_ROOM_MOVED };

/** Canonical wire join roles. Mirror of the shared `Role` type in
 * `client/shared/types.ts` — the server cannot import the client package, so
 * keep these two declarations in sync manually (Q7). */
const ROLE_PLAYER = "player";
const ROLE_VIEW_SCREEN = "view_screen";
/** Legacy alias the client app persisted before Q7 unified the type; accepted
 * at the trust boundary and normalized onto the view-screen path. */
const ROLE_VIEWER_ALIAS = "viewer";

/** The set of roles that join as a display-only view screen (TV/projector). */
const VIEW_SCREEN_ROLES = new Set([ROLE_VIEW_SCREEN, ROLE_VIEWER_ALIAS]);

/** Preset icon background colors offered by the client editor (S21).
 * Server-side iconBgColor is restricted to these or a strict hex string. */
const ICON_BG_COLORS = new Set([
  "#6366f1",
  "#ec4899",
  "#f97316",
  "#eab308",
  "#22c55e",
  "#06b6d4",
  "#ffffff",
  "#ef4444",
  "#0f172a",
  "#64748b",
  "#14b8a6",
  "#f43f5e",
]);

/** Tracks players currently in a Colyseus allowReconnection window.
 * Key = sessionId, value = player name. Prevents duplicate-player claims
 * when a page refresh triggers both a Colyseus reconnect and a client-side
 * auto-rejoin via name-based reclaim. The `client` reference is held so a
 * same-name rejoin can cancel the pending reconnection instead of looping a
 * 4003 reject through the whole grace window (S23). */
interface PendingReconnect {
  sessionId: string;
  name: string;
  client: Client;
  /**
   * SRV-12: the Deferred returned by `allowReconnection`. Rejecting it is the
   * only way to really cancel the reservation — `client.leave()` on the
   * already-closed socket was a no-op, so the old reconnection token could
   * still reconnect later as a ghost.
   */
  reconnection?: { reject: (reason?: unknown) => unknown };
}

/**
 * RES-01: what the room remembers about a player who dropped out after a
 * game started, so they can come back (see `GammaRoom._parkedPlayers`).
 */
interface ParkedPlayer {
  reclaimKey: string;
  parkedAt: number;
  /**
   * The session id the player had when they dropped, so the running game can
   * be told who came back (`onPlayerReturned`) and points it awards to the
   * old id still reach them (`creditPoints`). Empty after a room move.
   */
  previousSessionId: string;
  name: string;
  score: number;
  isEliminated: boolean;
  teamName: string;
  iconEmoji: string;
  iconText: string;
  iconBgColor: string;
  iconDesign: string;
  micPermission: PlayerState["micPermission"];
  motionPermission: PlayerState["motionPermission"];
}

function getDefaultGameMode(gameId: string): string {
  if (gameId === "registry-25-lowball-marketplace") return "classic";
  if (gameId === "registry-26-audio-overlay") return "randomized";
  if (gameId === "registry-04-escape-maze") return "individual";
  return "default";
}

/**
 * Clamp a numeric input to `[min, max]`, returning `null` if it is not a
 * finite integer (S62). msgpack carries NaN/strings directly; `Math.max`/
 * `Math.min` on a non-number produce NaN, which would write NaN into the
 * replicated Schema. Rejecting non-finite input keeps state well-formed.
 */
function clampInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  return Math.max(min, Math.min(n, max));
}

export class GammaRoom extends Room<RoomState> implements DrainableRoom {
  /** The active game plugin instance. Null in lobby. */
  private game: BaseGame | null = null;

  /**
   * Hand-off (INF-10): set once this room has moved to another process. It
   * then only waits for its clients to follow and closes.
   */
  private _movedTo: string | null = null;
  /** True while a hand-off is being set up: control messages are ignored. */
  private _handoffInProgress = false;
  /** When the drain first saw the current phase (results settle before moving). */
  private _handoffPhaseSeen: { phase: string; since: number } = { phase: "", since: 0 };

  /**
   * Test seam: allow a hand-off to create the new room on this same process
   * (an in-process test server has no second process). Never set in production.
   */
  static handoffAllowSameProcess = false;

  /**
   * LAUNCH-01/04: how onAuth finds a client's real address and the oldest app
   * build allowed in. index.ts sets this at boot to the same configuration
   * the matchmaking guards use; when unset (tests) it is read from the
   * environment on first use.
   */
  static clientAccess: {
    clientConfig: Pick<ClientConfig, "minClientVersion">;
    addressConfig: ClientAddressConfig;
  } | null = null;

  private static _clientAccess(): NonNullable<typeof GammaRoom.clientAccess> {
    GammaRoom.clientAccess ??= {
      clientConfig: clientConfigFromEnv(),
      addressConfig: clientAddressConfigFromEnv(),
    };
    return GammaRoom.clientAccess;
  }

  /**
   * All currently-connected view-screen sessionIds (S65). A room may have more
   * than one TV/projector; `viewScreenConnected` must stay true while any of
   * them is live.
   */
  private viewScreenSessionIds = new Set<string>();

  /** SRV-05: per-slot reclaim secret (sessionId → key). Server-only, never replicated. */
  private _reclaimKeys = new Map<string, string>();

  /** SRV-23: players the host removed — blocked from rejoining by name or key. */
  private _bannedNames = new Set<string>();
  private _bannedKeys = new Set<string>();

  /** SRV-16: per-session rate tracking for lobby/control messages. */
  private controlRateMap = new Map<string, { count: number; windowStart: number }>();

  /** SRV-16: last accepted `request_round_state` per session. */
  private roundStateRequestAt = new Map<string, number>();

  /** SRV-16: bounded logging of rejected messages (per room). */
  private _rejectLog = { windowStart: 0, count: 0, suppressed: 0 };

  /** GX-04: the host's match mode before the running game started. */
  private _matchModeBeforeGame: GameConfig["matchMode"] | null = null;

  /** SRV-17: round bounds of the currently selected game. */
  private _selectedGameRounds: { min: number; max: number } = { min: 1, max: 10 };
  /** The selected game's class, for a per-mode round range (Lowball Funny Messages: 1–3). */
  private _selectedGameClass: Awaited<ReturnType<typeof loadGame>> | null = null;
  /**
   * What the host changed while the selected game's module was still loading.
   * Those edits win over the game's defaults once it loads (clamped to its
   * bounds) instead of being silently reset.
   */
  private _configEditsDuringLoad: { rounds: boolean; time: boolean } | null = null;

  /** Session ids of currently-connected view-screen (TV/projector) clients.
   * Games use this to target TV-only payloads (e.g. Audio Overlay clips). */
  getViewScreenSessionIds(): Set<string> {
    return this.viewScreenSessionIds;
  }

  /** RES-03: dropped players the room still remembers (BaseGame pauses for them). */
  getParkedPlayerCount(): number {
    return this._parkedPlayers.size;
  }

  /**
   * RES-02: the id a player has now. A player who dropped out and came back
   * during this game has a new session id; games that kept the old id (a
   * submitted bid, a team list) can follow it here. Null when the player is
   * gone (parked, or never came back).
   */
  resolvePlayerId(sessionId: string): string | null {
    const chain = this._idChain(sessionId);
    const last = chain[chain.length - 1];
    return this.state.players.has(last) ? last : null;
  }

  /**
   * Every id a player has had in this game, from `sessionId` on: each
   * drop-and-return adds one (`_returnedIds`). Bounded, so a malformed map
   * can't loop.
   */
  private _idChain(sessionId: string): string[] {
    const chain = [sessionId];
    for (let hops = 0; hops < GammaRoom.MAX_PARKED_PLAYERS; hops++) {
      const next = this._returnedIds.get(chain[chain.length - 1]);
      if (!next || chain.includes(next)) break;
      chain.push(next);
    }
    return chain;
  }

  /**
   * RES-02: give `points` to a player by the id the game knew them by. Lands
   * on their slot when they are here (under their new id if they came back),
   * or on their parked record so they get it when they return. False when
   * nobody matches (the points are dropped, as before).
   */
  creditPoints(sessionId: string, points: number): boolean {
    if (!Number.isFinite(points) || points === 0) return false;
    const chain = this._idChain(sessionId);
    const player = this.state.players.get(chain[chain.length - 1]);
    if (player) {
      player.score += points;
      return true;
    }
    // Away again: the parked record is under the last id they had (a player
    // who dropped, came back and dropped again is parked under the new one).
    for (const rec of this._parkedPlayers.values()) {
      if (chain.includes(rec.previousSessionId)) {
        rec.score += points;
        return true;
      }
    }
    return false;
  }

  /** OTEL span tracking the entire game session (from start_game to game_over/dispose). */
  private gameSessionSpan: Span | null = null;

  /** Monotonic token so stale game promises cannot complete a newer game session. */
  private activeGameRunId = 0;

  /**
   * Re-entrancy guard for `_startGame` (S51). Set synchronously at the top of
   * `_startGame` and cleared on every exit path, so a double-Start or an
   * `end_game_to_lobby` issued during the `await loadGame` cannot orphan a
   * second game instance.
   */
  private _startInProgress = false;

  /** Players currently in a Colyseus allowReconnection window.
   * Guards against duplicate-player claims from page refresh (C1). */
  private pendingReconnects = new Map<string, PendingReconnect>();

  /** Per-session message rate tracking for flood protection. */
  private messageRateMap = new Map<string, { count: number; windowStart: number }>();

  /**
   * RES-10: the highest numbered `game_input` applied per player slot.
   * Clients number their game input (`_seq`) and, after a reconnect, ask for
   * this number (`input_resume` → `input_ack`) to resend only what never
   * arrived; anything at or below it is a duplicate and is dropped. Created
   * by the slot's first numbered input, moved with it on a reclaim, gone with
   * it. A slot without an entry (new, moved in from another server, or back
   * from parking) answers `null`: the client then resends nothing, since
   * whatever it holds was meant for another slot.
   */
  private _inputSeq = new Map<string, number>();

  /** Per-session last-accepted timestamp for `customize_player` throttling (S61). */
  private customizeLastAt = new Map<string, number>();

  /**
   * Tracked slot-cleanup timers (S14). Each is a deferred
   * `_cleanupExpiredPlayerSlot` for a disconnected player. Tracked so
   * `onDispose` clears them and they cannot fire against a torn-down room.
   */
  private _slotCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * RES-01: players whose reconnect grace ran out after a game started. Their
   * slot leaves `state.players` exactly as before (the game is told through
   * `onPlayerDropped` and never sees them again), but name, score, icon and
   * device key are parked here, keyed by normalised name, so the owner can
   * come back later by name + device key instead of being turned away with
   * "Game already in progress". Server-only, never replicated.
   */
  private _parkedPlayers = new Map<string, ParkedPlayer>();

  /**
   * RES-02: old session id → new session id for players who came back from
   * parking during the current game (see `resolvePlayerId`). Cleared in the
   * lobby.
   */
  private _returnedIds = new Map<string, string>();

  /**
   * The device key of the room's owner: the player who created the room (its
   * first host). When the owner drops for longer than the reconnect grace the
   * host role moves to someone else; when they come back they get it back at
   * the next quiet moment — at once in the lobby or on the results screen,
   * otherwise when the running game ends — so the stand-in host is never
   * overruled mid-game. Server-only.
   */
  private _ownerKey: string | null = null;

  /**
   * RES-03: set while a running game's room has no clients at all; keeps the
   * room from auto-disposing for ROOM_EMPTY_KEEPALIVE_MS.
   */
  private _emptyRoomHold: { clear(): void } | null = null;
  /** INF-10: a moved-in room keeps itself open while its players come back. */
  private _handoffRestoreHold = false;

  // ── OTEL metrics ──────────────────────────────────────────────────────────
  private static roomsCreated = meter.createCounter("gamma.rooms.created", {
    description: "Total rooms created",
  });
  private static playersJoined = meter.createCounter("gamma.players.joined", {
    description: "Total player joins (including reconnects)",
  });
  private static viewScreensJoined = meter.createCounter("gamma.view_screens.joined", {
    description: "Total view screen joins",
  });
  private static gamesStarted = meter.createCounter("gamma.games.started", {
    description: "Total games started",
  });
  private static gamesCompleted = meter.createCounter("gamma.games.completed", {
    description: "Total games that ran to completion",
  });
  private static playerDisconnects = meter.createCounter("gamma.players.disconnected", {
    description: "Total player disconnections",
  });
  private static playerReconnects = meter.createCounter("gamma.players.reconnected", {
    description: "Total successful player reconnections",
  });
  private static activeRooms = meter.createUpDownCounter("gamma.rooms.active", {
    description: "Currently active rooms",
  });
  private static roomsHandedOff = meter.createCounter("gamma.rooms.handed_off", {
    description: "Rooms moved to another server process during a drain",
  });

  // ── Colyseus lifecycle ────────────────────────────────────────────────────

  async onCreate(options: unknown): Promise<void> {
    // A room moving here from a draining server (INF-10). Read the snapshot
    // first: a hand-off whose snapshot can't be read must fail (the room then
    // stays on the old server) rather than open as an empty room.
    const snapshot = isHandoffRequest(options) ? await this._takeHandoffSnapshot(options) : null;

    // SRV-21: bound total connections (16 players + their reconnect seats +
    // a few displays) so a raw client can't open unlimited sockets.
    this.maxClients = GammaRoom.MAX_LOBBY_PLAYERS * 2 + GammaRoom.MAX_VIEW_SCREENS;
    this.setState(new RoomState());
    // A moved room keeps its code; the old room points the code here once
    // this room exists.
    this.state.roomCode = snapshot ? snapshot.roomCode : await this._generateUniqueRoomCode();
    // SRV-22: the code claim carries a TTL (so a crashed process can't leak it
    // forever) and is refreshed while the room lives.
    this.clock.setInterval(() => {
      this._claimRefresh();
    }, GammaRoom.ROOM_CODE_REFRESH_MS);
    this.state.gameConfig = new GameConfig();
    // §14.7: report the server version so clients can guard against protocol
    // mismatches instead of failing with a confusing join error.
    this.state.serverVersion = SERVER_VERSION;

    // Expose room in Colyseus lobby (visible via monitor endpoint)
    this.setMetadata({ roomCode: this.state.roomCode });

    this._registerMessages();
    // RES-04: a tiny periodic message lets phones and TVs notice a connection
    // that died without a close event (their watchdog reconnects).
    this.clock.setInterval(() => {
      if (this.clients.length > 0 && !this._movedTo) this.broadcast("hb");
    }, HEARTBEAT_INTERVAL_MS);
    if (snapshot) this._restoreSnapshot(snapshot);
    trackRoom(this);

    GammaRoom.roomsCreated.add(1);
    GammaRoom.activeRooms.add(1);

    console.log(
      `[GammaRoom] ${snapshot ? "moved in" : "created"} — code=${this.state.roomCode} id=${this.roomId}`,
    );
  }

  /**
   * Generate a room code that is unique within this presence scope (S64).
   * `generateRoomCode` draws from a ~332k space, so birthday collisions become
   * likely with a few hundred live rooms; clients join the *first*
   * metadata match, so a duplicate code would silently route players into the
   * wrong room. We claim the code via `presence` (in-memory locally, shared
   * Redis in production) and retry a bounded number of times. `exists` is used
   * (and awaited) because RedisPresence returns a Promise while LocalPresence
   * is synchronous.
   */
  private async _generateUniqueRoomCode(): Promise<string> {
    const MAX_ATTEMPTS = 12;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const code = generateRoomCode();
      if (await this._tryClaimRoomCode(code)) return code;
    }
    // Extremely unlikely after 12 attempts; fall back to a code suffixed with
    // the (unambiguous) tail of the roomId to guarantee uniqueness.
    const fallback = generateRoomCode() + this.roomId.slice(-2).toUpperCase();
    await this._tryClaimRoomCode(fallback);
    return fallback;
  }

  /**
   * SRV-22: claim `roomCode:<code>` atomically. `incr` is atomic in Redis
   * (and LocalPresence), so exactly one room sees `1`; the value is then
   * replaced with this roomId (used by the `/api/rooms/:code` lookup) with a
   * TTL. Previously exists→set raced and the un-awaited set could reject
   * unhandled. Presence failures are treated as "not claimed".
   */
  private async _tryClaimRoomCode(code: string): Promise<boolean> {
    const key = GammaRoom.roomCodeKey(code);
    try {
      const n = await this.presence.incr(key);
      if (n !== 1) return false;
      await this.presence.setex(key, this.roomId, GammaRoom.ROOM_CODE_TTL_SECONDS);
      return true;
    } catch (err) {
      console.warn(`[GammaRoom] room-code claim failed for ${code}:`, err);
      return false;
    }
  }

  private _claimRefresh(): void {
    // A moved room's code belongs to its new room now.
    if (!this.state.roomCode || this._movedTo) return;
    Promise.resolve(
      this.presence.setex(GammaRoom.roomCodeKey(this.state.roomCode), this.roomId, GammaRoom.ROOM_CODE_TTL_SECONDS),
    ).catch((err) => console.warn("[GammaRoom] room-code claim refresh failed:", err));
  }

  /** Presence key mapping a public room code to its roomId. */
  static roomCodeKey(code: string): string {
    return `roomCode:${code}`;
  }

  onJoin(client: Client, rawOptions: JoinOptions): void {
    const options: JoinOptions = isPlainObject(rawOptions) ? rawOptions : {};
    this._releaseEmptyRoomHold();
    if (VIEW_SCREEN_ROLES.has(options.role ?? "")) {
      this._onViewScreenJoin(client);
      return;
    }
    // After onAuth validation, the only remaining role is "player".
    this._onPlayerJoin(client, options);
  }

  /**
   * SRV-01: Colyseus wraps message handlers, clock timers and lifecycle hooks
   * in try/catch only when this hook is defined. Without it, one throwing
   * handler reached Colyseus' process-level `uncaughtException` handler,
   * which disposed EVERY room on the process and exited.
   */
  onUncaughtException(err: Error, methodName: string): void {
    const cause = (err as { cause?: unknown }).cause ?? err;
    console.error(`[GammaRoom] uncaught exception in ${methodName} (room ${this.state?.roomCode ?? "?"}):`, cause);
  }

  onAuth(client: Client, rawOptions: JoinOptions, request?: IncomingMessage): boolean {
    const options: JoinOptions = isPlainObject(rawOptions) ? rawOptions : {};
    // D19: fail-closed origin validation, sharing the HTTP CORS policy. When
    // ALLOWED_ORIGINS is unset, only non-browser clients (no Origin header)
    // and same-origin upgrades pass — arbitrary origins are never allowed.
    //
    // NOTE: `client.upgradeReq` is never populated with the installed
    // ws-transport@0.15.3 + ws@7.5.10, so the origin must be read from the
    // third `onAuth` argument (the supported hook; Room._onJoin forwards it).
    const origin = request?.headers?.origin as string | undefined;
    const host = request?.headers?.host as string | undefined;
    if (!isOriginAllowed(origin, host)) {
      throw new ServerError(4001, "Origin not allowed");
    }

    // S60: validate the role strictly. A raw-WS client can send any string; an
    // unknown role used to fall through to the player path and bypass the
    // duplicate-name check (creating a second live player with a taken name).
    const role = options.role ?? ROLE_PLAYER;
    const isViewScreen = VIEW_SCREEN_ROLES.has(role);
    if (role !== ROLE_PLAYER && !isViewScreen) {
      throw new ServerError(4006, `Unknown join role "${role}".`);
    }

    // LAUNCH-01: the device's real address (a proxy header counts only from a
    // trusted hop), kept server-side with the connection for per-address
    // logic. Never replicated, gone when the client leaves.
    const access = GammaRoom._clientAccess();
    client.userData = {
      ...(isPlainObject(client.userData) ? client.userData : {}),
      address: resolveClientAddress(request, access.addressConfig),
    };
    // LAUNCH-04: an app build below MIN_CLIENT_VERSION is turned away (4013).
    // The matchmaking guard already refused it on the HTTP request (and
    // covers reconnects, which skip onAuth); this covers seats reserved
    // in-process. View screens and clients that send no version pass.
    assertClientVersionAllowed(options, access.clientConfig);

    // View screens never need a name and never collide with players.
    if (isViewScreen) {
      // SRV-21: a handful of displays per room is plenty.
      if (this.viewScreenSessionIds.size >= GammaRoom.MAX_VIEW_SCREENS) {
        throw new ServerError(4011, "Too many displays are connected to this room.");
      }
      return true;
    }

    const incomingName = sanitizePlayerName(options.name);
    const reclaimKey = sanitizeReclaimKey(options.reclaimKey);

    // SRV-23: the host removed this player — keep them out.
    if (
      this._bannedNames.has(normalizePlayerNameForComparison(incomingName)) ||
      (reclaimKey !== null && this._bannedKeys.has(reclaimKey))
    ) {
      throw new ServerError(CLOSE_CODE_KICKED, "You were removed from this room by the host.");
    }

    // A slot with this name already exists: only its owner may take it back
    // (SRV-05). The actual reclaim/migration happens in _onPlayerJoin.
    const existing = this._findPlayerByName(incomingName);
    if (existing) {
      if (!this._mayReclaim(existing, reclaimKey)) {
        throw new ServerError(4002, this._nameTakenMessage(existing, incomingName));
      }
      return true;
    }

    // RES-01: a player parked after dropping out of a game comes back.
    const parked = this._parkedPlayers.get(normalizePlayerNameForComparison(incomingName));
    if (parked) {
      if (reclaimKey !== null && reclaimKey === parked.reclaimKey) return true;
      // Another device wants the name: while a game runs it stays kept for
      // its owner; between games it is free again (see _onPlayerJoin).
      if (!this._acceptsFreshPlayers()) {
        throw new ServerError(4002, this._keptNameMessage(incomingName));
      }
    }

    // Fresh players can only join from the lobby or the results screen
    // (reclaims are handled above).
    if (!this._acceptsFreshPlayers()) {
      throw new ServerError(
        4004,
        "Game already in progress. Rejoin using your previous name or wait for the next lobby.",
      );
    }

    // S17: cap the lobby so state.players cannot grow unbounded. Reclaims
    // returned above; only fresh joins are rejected. The cap is the largest
    // per-game maxPlayers (16).
    const connectedCount = this._connectedPlayerCount();
    if (connectedCount >= GammaRoom.MAX_LOBBY_PLAYERS) {
      throw new ServerError(
        4009,
        `This room is full (max ${GammaRoom.MAX_LOBBY_PLAYERS} players).`,
      );
    }

    return true;
  }

  /**
   * SRV-05 / SRV-14: may a join carrying `reclaimKey` take over `slot`?
   * - A slot with a stored key requires the same key. With a matching key the
   *   owner may take over even a slot that still looks connected — that is the
   *   half-open socket left behind by a phone that lost its network (SRV-14).
   * - A legacy slot without a key keeps the old rule: reclaimable by name
   *   while disconnected within the grace window (or mid-reconnection).
   */
  private _mayReclaim(slot: PlayerState, reclaimKey: string | null): boolean {
    const slotKey = this._reclaimKeys.get(slot.id);
    if (slotKey) return reclaimKey === slotKey;
    if (slot.isConnected) return false;
    return this._isWithinReconnectGrace(slot) || this.pendingReconnects.has(slot.id);
  }

  async onLeave(client: Client, consented: boolean): Promise<void> {
    const player = this.state.players.get(client.sessionId);
    if (player) {
      GammaRoom.playerDisconnects.add(1, { consented: String(consented) });
      console.log(`[GammaRoom] player disconnected — id=${client.sessionId} consented=${consented}`);

      if (consented) {
        // S59: a voluntary leave must free the slot immediately and migrate the
        // host if the leaver was host. Previously the slot was left with
        // disconnectedAt=0, which neither the name-reclaim path nor
        // `_cleanupExpiredPlayerSlot` could ever remove (both require
        // disconnectedAt > 0), so the name was held forever and a consenting
        // host bricked the lobby.
        this._removePlayerSlot(client.sessionId);
        this.pendingReconnects.delete(client.sessionId);
      } else {
        // Allow reconnect within grace window.
        player.isConnected = false;
        player.disconnectedAt = Date.now();
        // Register pending reconnect (with client ref) BEFORE allowing
        // reconnection so name-based reclaim in _onPlayerJoin is blocked while
        // we wait, and so a same-name rejoin can cancel the pending connection
        // instead of looping a 4003 reject (S23).
        const pending: PendingReconnect = {
          sessionId: client.sessionId,
          name: player.name,
          client,
        };
        this.pendingReconnects.set(client.sessionId, pending);
        this._maybeHoldEmptyRoom();
        try {
          const reconnection = this.allowReconnection(client, RECONNECT_GRACE_SECONDS);
          pending.reconnection = {
            reject: (reason?: unknown) => (reconnection.reject as (r?: unknown) => void)(reason),
          };
          await reconnection;
          this._releaseEmptyRoomHold();
          player.isConnected = true;
          player.disconnectedAt = 0;
          this.pendingReconnects.delete(client.sessionId);
          GammaRoom.playerReconnects.add(1);
          console.log(`[GammaRoom] player reconnected — id=${client.sessionId}`);
          this._ensureHost(client.sessionId);
        } catch {
          // Timed out, or cancelled because the player reclaimed the slot from
          // a new session (SRV-12) — in which case the slot has already moved
          // and the cleanup below is a no-op.
          if (this.pendingReconnects.get(client.sessionId) === pending) {
            this.pendingReconnects.delete(client.sessionId);
          }
          if (this.state.players.get(client.sessionId) === player) {
            console.log(`[GammaRoom] player reconnect timed out — id=${client.sessionId}`);
            // Schedule cleanup: if the player stays disconnected past grace,
            // remove their slot from state.players.
            this._schedulePlayerSlotCleanup(client.sessionId);
          }
        }
      }
    }

    // S65: maintain the set of view screens. The flag must stay true while any
    // TV is still connected; only drop it when the last one leaves.
    if (this.viewScreenSessionIds.delete(client.sessionId)) {
      this.state.viewScreenConnected = this.viewScreenSessionIds.size > 0;
      console.log(
        `[GammaRoom] view screen disconnected — remaining=${this.viewScreenSessionIds.size}`,
      );
    }

    // Clean up rate limiting state
    this.messageRateMap.delete(client.sessionId);
    this.controlRateMap.delete(client.sessionId);
    this.roundStateRequestAt.delete(client.sessionId);
    this.customizeLastAt.delete(client.sessionId);

    // RES-03: the last phone or TV just left a running game.
    this._maybeHoldEmptyRoom();
  }

  onDispose(): void {
    untrackRoom(this);
    if (this.game) {
      this.game.teardown();
      this.game = null;
    }
    // End any active game session span
    if (this.gameSessionSpan) {
      this.gameSessionSpan.setStatus({ code: SpanStatusCode.OK });
      this.gameSessionSpan.end();
      this.gameSessionSpan = null;
    }
    // Clear any pending slot-cleanup timers so they cannot fire against the
    // torn-down room (S14).
    for (const t of this._slotCleanupTimers.values()) clearTimeout(t);
    this._slotCleanupTimers.clear();
    this._startInProgress = false;
    // Release the room-code claim so the code can be reused (S64) — only if
    // it is still ours (SRV-22), and never as an unhandled rejection.
    if (this.state.roomCode) {
      const key = GammaRoom.roomCodeKey(this.state.roomCode);
      const roomId = this.roomId;
      void (async () => {
        try {
          if ((await this.presence.get(key)) === roomId) await this.presence.del(key);
        } catch (err) {
          console.warn("[GammaRoom] room-code release failed:", err);
        }
      })();
    }
    GammaRoom.activeRooms.add(-1);
    console.log(`[GammaRoom] disposed — code=${this.state.roomCode}`);
  }

  // ── Join helpers ──────────────────────────────────────────────────────────

  private _onViewScreenJoin(client: Client): void {
    // S65: track every view screen, not just the latest. `viewScreenConnected`
    // must remain true while *any* TV is connected so requiresTV games don't
    // get blocked when an older TV is still live.
    this.viewScreenSessionIds.add(client.sessionId);
    this.state.viewScreenConnected = true;
    // TV/view screens are display-only — they never become the host.
    // The room creator (phone player) retains all navigation privileges.
    GammaRoom.viewScreensJoined.add(1);
    console.log(`[GammaRoom] view screen joined — sessionId=${client.sessionId} total=${this.viewScreenSessionIds.size}`);

    // GX-02: displays must never send messages, so a TV that (re)joins
    // mid-round can't ask for the round state the way phones do. Push it
    // instead, once the TV has had time to receive the first state patch and
    // mount (and lazily load) its game component; the second push covers slow
    // chunk downloads. `sendRoundStateSync` payloads are idempotent snapshots.
    if (this.game?.sendRoundStateSync) {
      const delays = GammaRoom.VIEW_SCREEN_SYNC_DELAYS_MS;
      delays.forEach((delayMs, i) => {
        this.clock.setTimeout(() => {
          const tv = this._findClient(client.sessionId);
          if (tv && this.game && this.state.phase === "in_round") {
            this.game.requestRoundStateSync(tv, { moreToCome: i < delays.length - 1 });
          }
        }, delayMs);
      });
    }
  }

  private _onPlayerJoin(client: Client, options: JoinOptions): void {
    // Reconnect (same sessionId): reuse existing PlayerState slot.
    // This handles Colyseus's built-in allowReconnection() path.
    const existing = this.state.players.get(client.sessionId);
    if (existing) {
      existing.isConnected = true;
      existing.disconnectedAt = 0;
      // Reconnect via Colyseus path clears the pending entry.
      this.pendingReconnects.delete(client.sessionId);
      this._ensureHost(client.sessionId);
      this._returnHostToOwner();
      return;
    }

    const incomingName = sanitizePlayerName(options.name);
    const reclaimKey = sanitizeReclaimKey(options.reclaimKey);

    // ── Reclaim an existing slot (SRV-05 / SRV-12 / SRV-14) ────────────────
    // onAuth already verified ownership, but state may have changed between
    // the seat reservation and this join, so re-check.
    const slot = this._findPlayerByName(incomingName);
    if (slot) {
      if (!this._mayReclaim(slot, reclaimKey)) {
        throw new ServerError(4002, this._nameTakenMessage(slot, incomingName));
      }
      const oldId = slot.id;
      // Cancel the old session's Colyseus reconnection for real (SRV-12).
      const pending = this.pendingReconnects.get(oldId);
      if (pending) {
        this.pendingReconnects.delete(oldId);
        pending.reconnection?.reject(new Error("slot reclaimed by a new session"));
      }
      const staleClient = slot.isConnected ? this._findClient(oldId) : undefined;
      this._migratePlayerSlot(oldId, client);
      if (reclaimKey) this._reclaimKeys.set(client.sessionId, reclaimKey);
      // The owner came back on a new socket while the old one still looked
      // connected (half-open, SRV-14): retire the stale socket. Its onLeave
      // finds no slot under the old id and does nothing.
      if (staleClient) {
        try {
          staleClient.send("session_replaced", { message: "You joined from another tab or device." });
          staleClient.leave(CLOSE_CODE_SESSION_REPLACED);
        } catch {
          /* already gone */
        }
      }
      this._ensureHost(client.sessionId);
      this._returnHostToOwner();
      GammaRoom.playerReconnects.add(1);
      console.log(
        `[GammaRoom] player reclaimed slot — oldId=${oldId} newId=${client.sessionId} name=${incomingName}`,
      );
      return;
    }

    // ── Back after dropping out of a game (RES-01) ─────────────────────────
    const parkedKey = normalizePlayerNameForComparison(incomingName);
    const parked = this._parkedPlayers.get(parkedKey);
    if (parked) {
      if (reclaimKey !== null && reclaimKey === parked.reclaimKey) {
        this._parkedPlayers.delete(parkedKey);
        this._restoreParkedPlayer(client, parked);
        return;
      }
      if (!this._acceptsFreshPlayers()) {
        throw new ServerError(4002, this._keptNameMessage(incomingName));
      }
      // Between games the name is free for anyone again.
      this._parkedPlayers.delete(parkedKey);
    }

    // ── Fresh join ───────────────────────────────────────────────────────────
    // Block fresh player joins while a game is being played.
    if (!this._acceptsFreshPlayers()) {
      throw new ServerError(
        4004,
        "Game already in progress. Rejoin using your previous name or wait for the next lobby.",
      );
    }

    const player = new PlayerState();
    player.id = client.sessionId;
    player.name = incomingName;
    player.disconnectedAt = 0;
    this.state.players.set(client.sessionId, player);
    if (reclaimKey) this._reclaimKeys.set(client.sessionId, reclaimKey);

    // First player (the room creator) becomes host; also re-elects a host if
    // the room lost every player (SRV-03). The owner coming back to the lobby
    // takes the role back.
    this._ensureHost(client.sessionId);
    this._returnHostToOwner();

    GammaRoom.playersJoined.add(1);
    console.log(`[GammaRoom] player joined — id=${client.sessionId} name=${player.name}`);
  }

  /**
   * Move a player slot to a new sessionId and rewrite every reference to the
   * old id (host, 1v1 opponent, bracket tree — SRV-18), then let the active
   * game migrate its own per-session state.
   */
  private _migratePlayerSlot(oldId: string, client: Client): void {
    const slot = this.state.players.get(oldId);
    if (!slot) return;
    const newId = client.sessionId;

    this.state.players.delete(oldId);
    slot.id = newId;
    slot.isConnected = true;
    slot.disconnectedAt = 0;
    this.state.players.set(newId, slot);

    if (this.state.hostSessionId === oldId) this.state.hostSessionId = newId;
    this._remapBracketIds(oldId, newId, { skipHeatsInProgress: false });

    const key = this._reclaimKeys.get(oldId);
    this._reclaimKeys.delete(oldId);
    if (key) this._reclaimKeys.set(newId, key);
    const lastSeq = this._inputSeq.get(oldId);
    this._inputSeq.delete(oldId);
    if (lastSeq !== undefined) this._inputSeq.set(newId, lastSeq);
    const timer = this._slotCleanupTimers.get(oldId);
    if (timer) {
      clearTimeout(timer);
      this._slotCleanupTimers.delete(oldId);
    }

    if (this.game) {
      this.game.onPlayerReconnected?.(oldId, newId, client);
    }
  }

  /**
   * Rewrite a player's session id in the 1v1 opponent links and the
   * replicated bracket tree (SRV-18).
   *
   * For a player coming back from parking (`skipHeatsInProgress`), a heat
   * being played right now keeps the old id: the game set that heat up
   * without them and settles it as a forfeit, as before. Heats not yet played
   * take the new id, so the player plays them (RES-02).
   */
  private _remapBracketIds(oldId: string, newId: string, opts: { skipHeatsInProgress: boolean }): void {
    for (const p of this.state.players.values()) {
      if (p.currentMatchOpponentId === oldId) p.currentMatchOpponentId = newId;
    }
    const bracket = this.state.bracket;
    if (!bracket) return;
    if (bracket.championId === oldId) bracket.championId = newId;
    for (const round of bracket.rounds) {
      if (!round) continue;
      for (const heat of round.heats) {
        if (!heat) continue;
        if (opts.skipHeatsInProgress && heat.status === "in_progress") continue;
        heat.playerIds.forEach((id, i) => {
          if (id === oldId) heat.playerIds.setAt(i, newId);
        });
        heat.advancingIds.forEach((id, i) => {
          if (id === oldId) heat.advancingIds.setAt(i, newId);
        });
      }
    }
  }

  /**
   * SRV-03: make sure the room always has a host while any player is
   * connected. Called whenever a player (re)joins: if there is no host, or
   * the host slot no longer exists, the joining player takes over.
   */
  private _ensureHost(candidateId: string): void {
    const hostId = this.state.hostSessionId;
    if (hostId && this.state.players.has(hostId)) return;
    const candidate = this.state.players.get(candidateId);
    if (!candidate || !candidate.isConnected) return;
    this.state.hostSessionId = candidateId;
    // The first host is the room's owner (see _ownerKey).
    this._ownerKey ??= this._reclaimKeys.get(candidateId) ?? null;
    console.log(`[GammaRoom] host assigned — id=${candidateId} name=${candidate.name}`);
  }

  /**
   * Give the host role back to the room's owner if they are here, connected,
   * and the room is between games. Called when a player (re)joins and when a
   * game ends; a no-op while a game runs (the stand-in host keeps it until
   * the game is over).
   */
  private _returnHostToOwner(): void {
    if (!this._ownerKey) return;
    if (this.state.phase !== "lobby" && this.state.phase !== "game_over") return;
    const hostId = this.state.hostSessionId;
    if (hostId && this._reclaimKeys.get(hostId) === this._ownerKey) return;
    for (const [id, key] of this._reclaimKeys) {
      if (key !== this._ownerKey) continue;
      const owner = this.state.players.get(id);
      if (!owner || !owner.isConnected) continue;
      this.state.hostSessionId = id;
      console.log(`[GammaRoom] host returned to the room's owner — id=${id} name=${owner.name}`);
      return;
    }
  }

  /** Find the live Colyseus client for a sessionId (never cache Client refs). */
  private _findClient(sessionId: string): Client | undefined {
    for (const c of this.clients as Iterable<Client>) {
      if (c.sessionId === sessionId) return c;
    }
    return undefined;
  }

  /** The player slot (any connection state) whose name matches, if any. */
  private _findPlayerByName(name: string): PlayerState | null {
    for (const player of this.state.players.values()) {
      if (playerNamesMatch(player.name, name)) return player;
    }
    return null;
  }

  private _isWithinReconnectGrace(player: PlayerState): boolean {
    return player.disconnectedAt > 0 && Date.now() - player.disconnectedAt < RECONNECT_GRACE_MS;
  }

  /** Count currently-connected players (used for the lobby cap, S17). */
  private _connectedPlayerCount(): number {
    let n = 0;
    for (const p of this.state.players.values()) if (p.isConnected) n++;
    return n;
  }

  /**
   * Brand-new players may join in the lobby and on the results screen (no
   * game logic runs there; they are in from the next game). Everywhere else
   * a game is being played and only reclaims are accepted.
   */
  private _acceptsFreshPlayers(): boolean {
    return this.state.phase === "lobby" || this.state.phase === "game_over";
  }

  /** RES-06: say *why* a name is unavailable when its slot is held for a dropped player. */
  private _nameTakenMessage(slot: PlayerState, name: string): string {
    if (!slot.isConnected) return this._keptNameMessage(name);
    return `The name "${name}" is already taken in this lobby.`;
  }

  private _keptNameMessage(name: string): string {
    return `The name "${name}" is already taken: it's being kept for a player who lost connection. ` +
      "Rejoin from that phone, or pick a different name.";
  }

  /**
   * RES-03: when the last client of a running game leaves, keep the room
   * from auto-disposing for ROOM_EMPTY_KEEPALIVE_MS so people can come back
   * (their slots are kept, RES-01). Idempotent; released by any join.
   */
  private _maybeHoldEmptyRoom(): void {
    if (this._emptyRoomHold || this._movedTo) return;
    if (!this.clients || this.clients.length > 0) return;
    if (this.state.phase === "lobby") return;
    if (this.state.players.size === 0 && this._parkedPlayers.size === 0) return;
    this.autoDispose = false;
    this._emptyRoomHold = this.clock.setTimeout(() => {
      this._emptyRoomHold = null;
      console.log(`[GammaRoom] empty for ${ROOM_EMPTY_KEEPALIVE_MS / 1000}s — letting it close (code=${this.state.roomCode})`);
      if (!this._handoffRestoreHold) this.autoDispose = true;
    }, ROOM_EMPTY_KEEPALIVE_MS);
    console.log(`[GammaRoom] everyone dropped mid-game — holding room open (code=${this.state.roomCode})`);
  }

  private _releaseEmptyRoomHold(): void {
    if (!this._emptyRoomHold) return;
    this._emptyRoomHold.clear();
    this._emptyRoomHold = null;
    if (!this._handoffRestoreHold) this.autoDispose = true;
  }

  /**
   * Schedule removal of a disconnected player's slot if they don't
   * reconnect within the grace window. This keeps state.players accurate
   * and prevents stale entries from accumulating. The timer is tracked so
   * `onDispose` clears it and it cannot fire against a torn-down room (S14).
   */
  private _schedulePlayerSlotCleanup(sessionId: string): void {
    const player = this.state.players.get(sessionId);
    if (!player || player.isConnected) return;

    const elapsedMs = player.disconnectedAt > 0
      ? Math.max(0, Date.now() - player.disconnectedAt)
      : RECONNECT_GRACE_MS;
    const remainingMs = Math.max(0, RECONNECT_GRACE_MS - elapsedMs);

    // Replace any prior pending cleanup timer for this session.
    const existing = this._slotCleanupTimers.get(sessionId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this._slotCleanupTimers.delete(sessionId);
      // Plain timers are not covered by Colyseus' onUncaughtException wrapper.
      try {
        this._cleanupExpiredPlayerSlot(sessionId);
      } catch (err) {
        this.onUncaughtException(err as Error, "slotCleanup");
      }
    }, remainingMs);
    this._slotCleanupTimers.set(sessionId, timer);
  }

  /**
   * Remove a player slot unconditionally: migrate host if the slot was host,
   * notify the active game plugin, then delete the player from state. Used by
   * both consented-leave (S59) and grace-expiry cleanup.
   */
  private _removePlayerSlot(sessionId: string, opts: { park?: boolean } = {}): void {
    const player = this.state.players.get(sessionId);
    if (!player) return;

    console.log(`[GammaRoom] removing player slot — id=${sessionId} name=${player.name}`);

    if (this.state.hostSessionId === sessionId) {
      this._migrateHost(sessionId);
    }
    if (this.game) {
      this.game.onPlayerDropped?.(sessionId);
    }
    // RES-01: park once the game has had its say, so points it gives the
    // player on the way out (`awardPoints` in `onPlayerDropped`) are kept.
    if (opts.park) this._parkPlayerSlot(player);
    this.state.players.delete(sessionId);
    this._reclaimKeys.delete(sessionId);
    this._inputSeq.delete(sessionId);
    const timer = this._slotCleanupTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this._slotCleanupTimers.delete(sessionId);
    }
  }

  /**
   * Remove a player slot if they are still disconnected and past the
   * reconnect grace window. Migrates host if needed and notifies the
   * active game plugin.
   */
  private _cleanupExpiredPlayerSlot(sessionId: string): void {
    const player = this.state.players.get(sessionId);
    if (!player || player.isConnected) return;

    // Not past the grace yet: check again when it is. The timer can fire a
    // few ms early by Date.now() (Node times it from the event loop's cached
    // clock, which lags on a busy server); returning without a new timer
    // left the slot, and its name and host role, held for good.
    if (player.disconnectedAt > 0 && Date.now() - player.disconnectedAt < RECONNECT_GRACE_MS) {
      this._schedulePlayerSlotCleanup(sessionId);
      return;
    }

    // RES-01: once a game has started, park what the player needs to come
    // back (by name + device key); either way the slot goes exactly as before.
    this._removePlayerSlot(sessionId, { park: this.state.phase !== "lobby" });
  }

  /**
   * RES-01: remember a dropped player's name, score, icon and device key so
   * they can come back by name + device key at any later point (they used
   * to be turned away with "Game already in progress" and lose their score).
   * Only slots with a device key are parked: a keyless (legacy) slot could
   * otherwise be taken over by anyone typing the name. Records expire after
   * PARKED_PLAYER_TTL_MS and the oldest go first past MAX_PARKED_PLAYERS.
   */
  private _parkPlayerSlot(player: PlayerState): void {
    const reclaimKey = this._reclaimKeys.get(player.id);
    if (!reclaimKey) return;
    const now = Date.now();
    for (const [name, rec] of this._parkedPlayers) {
      if (now - rec.parkedAt > GammaRoom.PARKED_PLAYER_TTL_MS) this._parkedPlayers.delete(name);
    }
    const key = normalizePlayerNameForComparison(player.name);
    this._parkedPlayers.delete(key); // re-insert so iteration order = age
    this._parkedPlayers.set(key, {
      reclaimKey,
      parkedAt: now,
      previousSessionId: player.id,
      name: player.name,
      score: player.score,
      isEliminated: player.isEliminated,
      teamName: player.teamName,
      iconEmoji: player.iconEmoji,
      iconText: player.iconText,
      iconBgColor: player.iconBgColor,
      iconDesign: player.iconDesign,
      micPermission: player.micPermission,
      motionPermission: player.motionPermission,
    });
    while (this._parkedPlayers.size > GammaRoom.MAX_PARKED_PLAYERS) {
      const oldest = this._parkedPlayers.keys().next().value;
      if (oldest === undefined) break;
      this._parkedPlayers.delete(oldest);
    }
    console.log(`[GammaRoom] player parked — name=${player.name} phase=${this.state.phase}`);
  }

  /**
   * RES-01 / RES-02: bring a parked player back under their new session.
   * The game forgot them when they dropped (`onPlayerDropped`), so to the
   * game this is a new player; while a game is running they sit out until
   * its next round starts (BaseGame clears `sittingOut`) and the room ignores
   * their game input until then. Score, icon and permissions come back.
   */
  private _restoreParkedPlayer(client: Client, parked: ParkedPlayer): void {
    const inGame = this.state.phase !== "lobby" && this.state.phase !== "game_over";
    const player = new PlayerState();
    player.id = client.sessionId;
    player.name = parked.name;
    player.score = parked.score;
    player.isEliminated = this.state.phase === "lobby" ? false : parked.isEliminated;
    player.teamName = this.state.phase === "lobby" ? "" : parked.teamName;
    player.iconEmoji = parked.iconEmoji;
    player.iconText = parked.iconText;
    player.iconBgColor = parked.iconBgColor;
    player.iconDesign = parked.iconDesign;
    player.micPermission = parked.micPermission;
    player.motionPermission = parked.motionPermission;
    player.isConnected = true;
    player.disconnectedAt = 0;
    player.sittingOut = inGame;
    this.state.players.set(client.sessionId, player);
    this._reclaimKeys.set(client.sessionId, parked.reclaimKey);
    this._ensureHost(client.sessionId);
    this._returnHostToOwner();
    GammaRoom.playerReconnects.add(1);
    console.log(
      `[GammaRoom] parked player came back — id=${client.sessionId} name=${player.name} sittingOut=${inGame}`,
    );
    // Tell the running game who this is, so a game that fixes teams or
    // keeps per-player work can take them back in (RES-02).
    const previousId = parked.previousSessionId;
    if (!previousId || previousId === client.sessionId) return;
    this._returnedIds.set(previousId, client.sessionId);
    // A bracket place not yet played is theirs again (BaseGame lets them in
    // when that heat's wave starts); on the results screen the tree shows
    // their name again.
    this._remapBracketIds(previousId, client.sessionId, { skipHeatsInProgress: true });
    if (!inGame || !this.game) return;
    try {
      this.game.onPlayerReturned?.(previousId, client.sessionId);
    } catch (err) {
      console.warn("[GammaRoom] onPlayerReturned failed:", (err as Error)?.message ?? err);
    }
  }

  /**
   * Back in the lobby: nobody sits out any more, players who never came back
   * are forgotten (anyone may join with their name), and an empty room may
   * close.
   */
  private _onBackToLobby(): void {
    this._parkedPlayers.clear();
    this._returnedIds.clear();
    for (const p of this.state.players.values()) {
      if (p.sittingOut) p.sittingOut = false;
    }
    this._returnHostToOwner();
    if (this.clients && this.clients.length === 0) this._releaseEmptyRoomHold();
  }

  /**
   * Migrate host to the first connected, non-eliminated player, falling back
   * to any connected player (SRV-03: when the host-champion leaves and
   * everyone else is eliminated, someone must still be able to press Play
   * Again / End Game). If nobody is connected, hostSessionId is cleared and
   * `_ensureHost` re-elects the next player who (re)joins.
   */
  private _migrateHost(excludeSessionId: string): void {
    let fallback: PlayerState | null = null;
    for (const p of this.state.players.values()) {
      if (p.id === excludeSessionId || !p.isConnected) continue;
      if (!p.isEliminated) {
        this.state.hostSessionId = p.id;
        console.log(`[GammaRoom] host migrated to — id=${p.id} name=${p.name}`);
        return;
      }
      fallback ??= p;
    }
    if (fallback) {
      this.state.hostSessionId = fallback.id;
      console.log(`[GammaRoom] host migrated to eliminated player — id=${fallback.id} name=${fallback.name}`);
      return;
    }
    this.state.hostSessionId = "";
    console.log("[GammaRoom] host migrated — no connected players; next joiner becomes host");
  }

  // ── Message registration ──────────────────────────────────────────────────

  /**
   * Register a lobby/control message handler (SRV-01 / SRV-16).
   * - The payload is normalised to a plain object, so handlers can read
   *   fields without null/primitive checks blowing up.
   * - A per-client budget bounds how fast control messages are processed.
   * - Async handlers have their rejections routed to onUncaughtException.
   */
  private _on(
    type: string,
    handler: (client: Client, data: Record<string, unknown>) => void | Promise<void>,
  ): void {
    this.onMessage(type, (client: Client, raw: unknown): void | Promise<void> => {
      // INF-10: the room is being snapshotted or has moved; a change now
      // would be lost (clients are about to follow the room).
      if (this._handoffInProgress || this._movedTo) return;
      if (this._isControlRateLimited(client.sessionId)) return;
      const data = isPlainObject(raw) ? raw : {};
      const result = handler(client, data);
      if (result && typeof (result as Promise<void>).catch === "function") {
        return (result as Promise<void>).catch((err: unknown) =>
          this.onUncaughtException(err as Error, `onMessage:${type}`),
        );
      }
    });
  }

  private _registerMessages(): void {
    /** Player taps "Ready" in lobby or instructions phase. */
    this._on("player_ready", (client) => {
      if (!this._requirePhase(client, ["lobby", "instructions"])) return;
      const p = this.state.players.get(client.sessionId);
      if (p) p.isReady = true;
    });

    /** Player cancels their ready state while still in lobby. */
    this._on("player_unready", (client) => {
      const p = this.state.players.get(client.sessionId);
      if (p && this.state.phase === "lobby") p.isReady = false;
    });

    /** Player customizes their icon/avatar. */
    this._on("customize_player", (client, data) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;

      // S61: throttle. customize_player carries a replicated payload, so a
      // malicious client could otherwise sustain egress amplification.
      if (this._isCustomizeRateLimited(client.sessionId)) return;

      // Validate and set emoji (max 4 UTF-16 units to cover multi-codepoint emoji)
      if (typeof data.iconEmoji === "string") {
        p.iconEmoji = Array.from(data.iconEmoji).slice(0, 2).join("").slice(0, 8);
      }
      // Validate and set text (max 3 chars)
      if (typeof data.iconText === "string") {
        p.iconText = Array.from(data.iconText).slice(0, 3).join("");
      }
      // S21: iconBgColor is rendered as a CSS `background-color` value, so an
      // arbitrary string is a CSS-injection surface. Restrict to the editor's
      // preset swatches or a strict #rrggbb / #rgb hex.
      if (typeof data.iconBgColor === "string") {
        const color = data.iconBgColor;
        if (
          ICON_BG_COLORS.has(color) ||
          /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color)
        ) {
          p.iconBgColor = color;
        }
      }
      if (typeof data.iconDesign === "string") {
        const sanitizedIconDesign = sanitizeIconDesignForStorage(data.iconDesign);
        if (sanitizedIconDesign !== null) {
          p.iconDesign = sanitizedIconDesign;
        }
      }
    });

    this._on("update_permissions", (client, data) => {
      if (!this._requirePhase(client, ["lobby", "instructions"])) return;
      const p = this.state.players.get(client.sessionId);
      if (!p) return;

      if (data.mic === "unknown" || data.mic === "granted" || data.mic === "denied") {
        p.micPermission = data.mic;
      }
      if (
        data.motion === "unknown" ||
        data.motion === "granted" ||
        data.motion === "denied"
      ) {
        p.motionPermission = data.motion;
      }
    });

    /** Host kicks a player from the room (lobby only). */
    this._on("kick_player", (client, data) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "lobby") return;
      const targetId = data.targetId;
      if (typeof targetId !== "string" || !targetId || targetId === client.sessionId) return; // can't kick self
      const target = this.state.players.get(targetId);
      if (!target) return;

      // SRV-23: remember the kicked player so they can't instantly rejoin
      // (by name, or with their device key under a different name).
      this._bannedNames.add(normalizePlayerNameForComparison(target.name));
      const key = this._reclaimKeys.get(targetId);
      if (key) this._bannedKeys.add(key);

      // Cancel any pending reconnection so the old session can't come back.
      const pending = this.pendingReconnects.get(targetId);
      if (pending) {
        this.pendingReconnects.delete(targetId);
        pending.reconnection?.reject(new Error("kicked"));
      }

      this._removePlayerSlot(targetId);

      const targetClient = this._findClient(targetId);
      if (targetClient) {
        targetClient.send("kicked", { message: "You were removed from the room by the host." });
        targetClient.leave(CLOSE_CODE_KICKED);
      }

      console.log(`[GammaRoom] host kicked player — target=${targetId}`);
    });

    /** Host selects a game from the list. */
    this._on("select_game", async (client, data) => {
      if (!this._isHost(client)) return;
      if (!this._requirePhase(client, ["lobby"])) return;
      const gameId = data.gameId;
      if (typeof gameId !== "string" || !getAvailableGames().includes(gameId)) {
        client.send("error", { code: 4005, message: "That game is not available." });
        return;
      }
      // A manual pick replaces any playlist.
      if (this.state.gameQueue.length > 0) {
        this.state.gameQueue = new ArraySchema<string>();
        this.state.queueIndex = 0;
      }
      const requestedMode = typeof data.gameMode === "string" ? data.gameMode : undefined;
      await this._applyGameSelection(gameId, requestedMode);
    });

    /** Host adjusts game config (round count, time limit, match mode). */
    this._on("update_config", (client, data) => {
      if (!this._isHost(client)) return;
      if (!this._requirePhase(client, ["lobby"])) return;
      // S62: clamp numerics with a finite-integer guard. msgpack carries
      // NaN/strings directly; rejecting non-finite values keeps state sane.
      if (data.roundCount !== undefined) {
        // SRV-17: respect the selected game's own round bounds.
        const { min, max } = this._selectedGameRounds;
        const n = clampInt(data.roundCount, min, max);
        if (n !== null) {
          this.state.gameConfig.roundCount = n;
          if (this._configEditsDuringLoad) this._configEditsDuringLoad.rounds = true;
        }
      }
      if (data.practiceRoundEnabled !== undefined) {
        this.state.gameConfig.practiceRoundEnabled = !!data.practiceRoundEnabled;
      }
      if (data.relaxedTimers !== undefined) {
        this.state.gameConfig.relaxedTimers = !!data.relaxedTimers;
      }
      if (data.timeLimitSecs !== undefined) {
        const n = clampInt(data.timeLimitSecs, 10, 300);
        if (n !== null) {
          this.state.gameConfig.timeLimitSecs = n;
          if (this._configEditsDuringLoad) this._configEditsDuringLoad.time = true;
        }
      }
      if (data.matchMode === "ffa" || data.matchMode === "1v1_bracket") {
        this.state.gameConfig.matchMode = data.matchMode;
      }
      // S24: validate gameMode against the *selected* game's allowed modes.
      if (typeof data.gameMode === "string") {
        const allowed = this._allowedGameModesFor(this.state.selectedGame);
        if (allowed.has(data.gameMode) && data.gameMode !== this.state.gameConfig.gameMode) {
          this.state.gameConfig.gameMode = data.gameMode;
          // A mode can have its own round range (Lowball Funny Messages 1–3,
          // default 2): re-bound the stepper and reset to that mode's default.
          if (this._selectedGameClass) {
            const range = GammaRoom._roundRangeFor(this._selectedGameClass, data.gameMode);
            this._selectedGameRounds = { min: range.min, max: range.max };
            this.state.gameConfig.roundCount = range.default;
          }
        }
      }
    });

    /** Host updates lobby setup criteria (location, activity, display, color-blind filter). */
    this._on("update_setup", (client, data) => {
      if (!this._isHost(client)) return;
      if (!this._requirePhase(client, ["lobby"])) return;
      if (data.locationMode === "same" || data.locationMode === "remote") {
        this.state.locationMode = data.locationMode;
      }
      if (data.activityLevel === "none" || data.activityLevel === "some" || data.activityLevel === "full") {
        this.state.activityLevel = data.activityLevel;
      }
      if (data.hasSecondaryDisplay !== undefined) {
        this.state.hasSecondaryDisplay = !!data.hasSecondaryDisplay;
      }
      if (data.colorBlindFilter !== undefined) {
        this.state.colorBlindFilter = !!data.colorBlindFilter;
      }
      if (data.setupStep !== undefined) {
        // S62: finite-integer guard before clamping.
        const n = clampInt(data.setupStep, 0, 5);
        if (n !== null) this.state.setupStep = n;
      }
    });

    /** Host presses Start Game. */
    this._on("start_game", (client) => {
      if (!this._isHost(client)) return;
      return this._startGame();
    });

    /**
     * In-game player input (movement, hide, etc.).
     * Routed to the active game plugin.
     */
    this.onMessage("game_input", (client: Client, data: unknown) => {
      const sender = this._requirePlayer(client);
      if (!sender) return;
      if (!this._requirePhase(client, ["game_loading", "instructions", "countdown", "in_round", "round_end", "scoreboard"])) return;
      // SRV-01 / GX-01: every game expects an object payload; anything else
      // (null, numbers, arrays, binary) is dropped before it reaches a plugin.
      if (!isPlainObject(data)) return;

      // Mid-round reconnect convention (theme #1): a client that remounted its
      // game component after a refresh asks for the current round's state.
      // Kept out of the gameplay rate limiter, but bounded on its own (SRV-16).
      if (data.action === "request_round_state") {
        if (this._isRoundStateRequestLimited(client.sessionId)) return;
        this.game?.requestRoundStateSync(client);
        return;
      }

      // RES-10: numbered input is applied once. A client resends what was
      // lost in a dead connection after it reconnects; what did arrive the
      // first time is dropped here. Un-numbered input (older clients) passes.
      if ("_seq" in data) {
        const seq = data._seq;
        delete data._seq;
        if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) {
          const last = this._inputSeq.get(client.sessionId) ?? 0;
          if (seq <= last) return;
          this._inputSeq.set(client.sessionId, seq);
        }
      }

      // RES-02: back after dropping out — this round was settled without
      // them; their input waits for the next round.
      if (sender.sittingOut) return;

      if (this._isRateLimited(client.sessionId)) return;
      if (this.game) this.game.handleInput(client, data);
    });

    /**
     * RES-10: a phone that reconnected asks which of its numbered game input
     * arrived, to resend the rest (see `_inputSeq`).
     */
    this._on("input_resume", (client) => {
      if (!this._requirePlayer(client)) return;
      const seq = this._inputSeq.get(client.sessionId);
      client.send("input_ack", { seq: seq ?? null });
    });

    /** Host presses Play Again — advances queue or resets to lobby. */
    this._on("play_again", (client) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "game_over") return;
      this._advanceOrResetToLobby();
    });

    /** Host aborts the current game and sends everyone back to the lobby. */
    this._on("end_game_to_lobby", (client) => {
      if (!this._isHost(client)) return;
      if (this.state.phase === "lobby") return;
      this._resetToLobby();
    });

    /**
     * Host sets the game queue (playlist).
     * Expects { queue: string[] } — array of game registry IDs.
     * Clears any prior queue/selection and sets queueIndex to 0.
     */
    this._on("set_queue", async (client, data) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "lobby") return;
      if (!Array.isArray(data.queue)) return;

      // S19 / SRV-16: cap the queue length BEFORE doing any work on it.
      const MAX_QUEUE_LENGTH = 50;
      const cappedQueue = data.queue.slice(0, MAX_QUEUE_LENGTH);

      const available = getAvailableGames();
      const validQueue = cappedQueue.filter(
        (item): item is string => typeof item === "string" && available.includes(item),
      );
      if (validQueue.length !== data.queue.length) {
        this._logRejected(
          `set_queue dropped ${data.queue.length - validQueue.length} invalid/excess item(s)`,
        );
      }

      // Replace the queue
      this.state.gameQueue = new ArraySchema<string>(...validQueue);
      this.state.queueIndex = 0;

      console.log(`[GammaRoom] queue set — ${validQueue.length} games, code=${this.state.roomCode}`);

      // Auto-select the first game in the queue with its defaults (SRV-17).
      if (validQueue.length > 0) {
        await this._applyGameSelection(validQueue[0]);
      } else {
        this.state.selectedGame = "";
      }
    });

    /**
     * Host clears the queue and goes back to single-game selection.
     */
    this._on("clear_queue", (client) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "lobby") return;
      this.state.gameQueue = new ArraySchema<string>();
      this.state.queueIndex = 0;
      this.state.selectedGame = "";
      console.log(`[GammaRoom] queue cleared — code=${this.state.roomCode}`);
    });
  }

  /**
   * Select a game and bring the shared config in line with it (S24 / SRV-17 /
   * GX-04 / GX-09): round count from the game's default and bounds, time
   * limit from its default (or the global default when it has none, so a
   * previous game's limit doesn't leak), match mode back to free-for-all
   * unless the game supports brackets, a valid game mode, and a cleared
   * `resolvedGameMode`. Used by select_game, set_queue and queue advance.
   */
  private async _applyGameSelection(gameId: string, requestedGameMode?: string): Promise<void> {
    this.state.selectedGame = gameId;
    this.state.resolvedGameMode = "";
    this._selectedGameClass = null;

    const allowed = this._allowedGameModesFor(gameId);
    if (requestedGameMode && allowed.has(requestedGameMode)) {
      this.state.gameConfig.gameMode = requestedGameMode;
    } else if (!allowed.has(this.state.gameConfig.gameMode)) {
      this.state.gameConfig.gameMode = getDefaultGameMode(gameId);
    }
    this.state.gameConfig.practiceRoundEnabled = false;

    const edits = { rounds: false, time: false };
    this._configEditsDuringLoad = edits;
    let GameClass: Awaited<ReturnType<typeof loadGame>>;
    try {
      GameClass = await loadGame(gameId);
    } catch (err) {
      console.error(`[GammaRoom] Failed to load game ${gameId} for defaults:`, err);
      if (this._configEditsDuringLoad === edits) this._configEditsDuringLoad = null;
      return;
    }
    if (this._configEditsDuringLoad === edits) this._configEditsDuringLoad = null;
    // The host may have picked something else while the module loaded.
    if (this.state.selectedGame !== gameId || this.state.phase !== "lobby") return;

    this._selectedGameClass = GameClass;
    const range = GammaRoom._roundRangeFor(GameClass, this.state.gameConfig.gameMode);
    this._selectedGameRounds = { min: range.min, max: range.max };
    // A change the host made while the module loaded is kept (within bounds).
    this.state.gameConfig.roundCount = edits.rounds
      ? Math.max(range.min, Math.min(range.max, this.state.gameConfig.roundCount))
      : range.default;
    if (!edits.time) {
      this.state.gameConfig.timeLimitSecs =
        typeof GameClass.defaultTimeLimitSecs === "number"
          ? GameClass.defaultTimeLimitSecs
          : GammaRoom.DEFAULT_TIME_LIMIT_SECS;
    }
    if (
      this.state.gameConfig.matchMode === "1v1_bracket" &&
      !GameClass.supportsBracket &&
      !GameClass.bracketCapable
    ) {
      this.state.gameConfig.matchMode = "ffa";
    }
  }

  /**
   * A game's round range for a mode: its own static `roundRangeForMode` when
   * it has one (Lowball: classic 3–10 default 5, Funny Messages 1–3 default 2),
   * else the class's min/max/defaultRoundCount.
   */
  private static _roundRangeFor(
    GameClass: Awaited<ReturnType<typeof loadGame>>,
    gameMode: string,
  ): { min: number; max: number; default: number } {
    const perMode: unknown = (GameClass as unknown as Record<string, unknown>).roundRangeForMode;
    const r = typeof perMode === "function"
      ? (perMode.call(GameClass, gameMode) as Partial<Record<"min" | "max" | "default", unknown>> | null)
      : null;
    const num = (v: unknown, fallback: number) =>
      typeof v === "number" && Number.isFinite(v) ? Math.round(v) : fallback;
    const min = Math.max(1, num(r?.min, GameClass.minRounds || 1));
    const max = Math.max(min, num(r?.max, GameClass.maxRounds || 10));
    const def = num(r?.default, GameClass.defaultRoundCount || min);
    return { min, max, default: Math.min(max, Math.max(min, def)) };
  }

  // ── Game start ────────────────────────────────────────────────────────────

  private async _startGame(): Promise<void> {
    // S51: re-entrancy guard. Set synchronously so a second Start (or an
    // `end_game_to_lobby` issued during the `await loadGame` below) cannot
    // enter this method concurrently and orphan a second game instance.
    if (this._startInProgress) {
      console.warn("[GammaRoom] start_game ignored — already starting");
      return;
    }
    if (this.state.phase !== "lobby") {
      console.warn("[GammaRoom] start_game ignored — not in lobby phase");
      return;
    }
    if (!this.state.selectedGame) {
      console.warn("[GammaRoom] start_game ignored — no game selected");
      return;
    }

    this._startInProgress = true;
    const release = (): void => {
      this._startInProgress = false;
    };

    // Enforce all non-host players ready before starting.
    // The host (room creator) doesn't need to ready up — they press Start.
    const allPlayers = [...this.state.players.values()];
    const notReady = allPlayers.filter(
      (p) => p.isConnected && !p.isReady && p.id !== this.state.hostSessionId,
    );
    if (notReady.length > 0) {
      this.broadcast("error", {
        message: `Waiting for ${notReady.length} player${notReady.length > 1 ? "s" : ""} to ready up.`,
      });
      console.warn(`[GammaRoom] start_game blocked — ${notReady.length} players not ready`);
      release();
      return;
    }

    let GameClass;
    try {
      GameClass = await loadGame(this.state.selectedGame);
    } catch (err) {
      console.error("[GammaRoom] start_game failed to load game:", err);
      this.broadcast("error", { message: "Failed to load the selected game." });
      release();
      return;
    }

    // S51: re-check after the async load. A double-Start or an end_game_to_lobby
    // during the await could have moved us out of lobby or torn the game down.
    // `_startInProgress` is cleared by the reset paths, so a reset during the
    // await is detected here and we abort without orphaning a game instance.
    if (this.state.phase !== "lobby" || this.game || !this._startInProgress) {
      console.warn("[GammaRoom] start_game aborted — room state changed during load");
      release();
      return;
    }

    this.state.isPracticeRound = false;

    // S17: enforce the game's per-game min/max player bounds on the connected
    // player count. A host could previously start with 1 player; games then
    // silently no-op round after round.
    const connectedCount = this._connectedPlayerCount();
    if (GameClass.minPlayers > 0 && connectedCount < GameClass.minPlayers) {
      this.broadcast("error", {
        message: `This game needs at least ${GameClass.minPlayers} players.`,
      });
      console.warn(`[GammaRoom] start_game blocked — ${connectedCount} < minPlayers ${GameClass.minPlayers}`);
      release();
      return;
    }
    if (GameClass.maxPlayers > 0 && connectedCount > GameClass.maxPlayers) {
      this.broadcast("error", {
        message: `This game supports at most ${GameClass.maxPlayers} players.`,
      });
      console.warn(`[GammaRoom] start_game blocked — ${connectedCount} > maxPlayers ${GameClass.maxPlayers}`);
      release();
      return;
    }

    // Enforce view screen requirement
    if (GameClass.requiresTV && !this.state.viewScreenConnected) {
      this.broadcast("error", { message: "This game requires a view screen to be connected." });
      release();
      return;
    }

    // SRV-17: enforce the game's own round bounds at start, whatever path
    // set the config.
    const { min: minRounds, max: maxRounds } = GammaRoom._roundRangeFor(GameClass, this.state.gameConfig.gameMode);
    this.state.gameConfig.roundCount = Math.min(maxRounds, Math.max(minRounds, this.state.gameConfig.roundCount));

    // SRV-19: a throwing constructor used to leave `_startInProgress` set
    // forever, so Start never worked again in this room.
    let game: BaseGame;
    try {
      game = new GameClass(this);
    } catch (err) {
      console.error("[GammaRoom] start_game failed to construct game:", err);
      this.broadcast("error", { message: "Failed to start the selected game." });
      release();
      return;
    }

    // GX-04: games may rewrite shared config (Western Standoff forces a
    // bracket); remember the host's choice so the lobby gets it back.
    this._matchModeBeforeGame = this.state.gameConfig.matchMode;

    // Reset all players' isReady so instructions phase waitForAllReady() works
    for (const p of this.state.players.values()) {
      p.isReady = false;
      p.sittingOut = false;
    }

    // ── OTEL: start game session span + counter ────────────────────
    const playerCount = this.state.players.size;
    GammaRoom.gamesStarted.add(1, { gameId: this.state.selectedGame });

    this.gameSessionSpan = tracer.startSpan("game_session", {
      attributes: {
        "gamma.room_code": this.state.roomCode,
        "gamma.game_id": this.state.selectedGame,
        "gamma.player_count": playerCount,
        "gamma.round_count": this.state.gameConfig.roundCount,
        "gamma.time_limit_secs": this.state.gameConfig.timeLimitSecs,
      },
    });

    this.game = game;
    release(); // the game instance is now the source of truth
    const runId = ++this.activeGameRunId;
    this.game.start()
      .then(() => {
        if (runId !== this.activeGameRunId) return;
        // Game completed successfully
        GammaRoom.gamesCompleted.add(1, { gameId: this.state.selectedGame });
        // The owner came back during the game: the results screen is theirs.
        this._returnHostToOwner();
        if (this.gameSessionSpan) {
          this.gameSessionSpan.setStatus({ code: SpanStatusCode.OK });
          this.gameSessionSpan.end();
          this.gameSessionSpan = null;
        }
      })
      .catch((err) => {
        if (runId !== this.activeGameRunId) return;
        console.error("[GammaRoom] game error:", err);
        if (this.gameSessionSpan) {
          this.gameSessionSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: String(err),
          });
          this.gameSessionSpan.end();
          this.gameSessionSpan = null;
        }
        // SRV-13: a failed onLoad/runRound/scoreRound used to leave everyone
        // stuck in `game_loading` / `in_round` forever. Tell the room and go
        // back to the lobby (scores and setup are kept).
        this.broadcast("error", {
          message: "Something went wrong in this game, so it was ended. You're back in the lobby.",
        });
        this._resetToLobby({ keepScores: true });
      });
  }

  // ── Hand-off to another server (INF-10) ──────────────────────────────────

  /** DrainableRoom: true once this room has moved (it closes shortly after). */
  hasMoved(): boolean {
    return this._movedTo !== null;
  }

  /**
   * Is the room at a point where it can move without losing anything? The
   * lobby (not while a game is starting or the selected game is loading), or
   * the results screen once it has been up a few seconds. Mid-game state
   * lives in the running game plugin and cannot move.
   */
  private _isSafeForHandoff(now = Date.now()): boolean {
    const phase = this.state.phase;
    if (this._handoffPhaseSeen.phase !== phase) this._handoffPhaseSeen = { phase, since: now };
    if (phase === "lobby") return !this._startInProgress && this._configEditsDuringLoad === null;
    if (phase === "game_over") return now - this._handoffPhaseSeen.since >= GammaRoom.HANDOFF_RESULTS_SETTLE_MS;
    return false;
  }

  /**
   * DrainableRoom: move this room to another server process if it is at a
   * safe point (see `_isSafeForHandoff`). With `force` (the drain's time
   * limit), a running game ends first — scores kept — and the room moves in
   * the lobby. Never throws: on failure the room stays here and the drain
   * asks again.
   */
  async tryHandoff(opts: { force: boolean }): Promise<HandoffOutcome> {
    if (this._movedTo) return "moved";
    if (this._handoffInProgress) return "waiting";
    const safe = this._isSafeForHandoff();
    if (!safe && !opts.force) return "waiting";

    this._handoffInProgress = true;
    const code = this.state.roomCode;
    let token = "";
    try {
      let interrupted = false;
      if (!safe) {
        if (this.state.phase === "lobby") {
          // A game is starting: cancel the start (S51) and move the lobby.
          this._startInProgress = false;
        } else if (this.state.phase !== "game_over") {
          this._resetToLobby({ keepScores: true });
          interrupted = true;
        }
      }

      token = newHandoffToken();
      await this.presence.setex(
        handoffSnapshotKey(token),
        JSON.stringify(this._snapshot()),
        HANDOFF_SNAPSHOT_TTL_SECONDS,
      );
      const listing = await matchMaker.createRoom(this.roomName, { [HANDOFF_OPTION]: token });
      if (listing.processId === matchMaker.processId && !GammaRoom.handoffAllowSameProcess) {
        // The target process did not answer, so Colyseus created the room
        // here instead. That room is no use: close it and stay put.
        await matchMaker.getRoomById(listing.roomId)?.disconnect();
        console.warn(`[GammaRoom] hand-off of ${code} found no other server; staying`);
        return "failed";
      }

      // Point the code at the new room before telling anyone, so every
      // rejoin — and any late reconnect by code — lands there.
      await this.presence.setex(GammaRoom.roomCodeKey(code), listing.roomId, GammaRoom.ROOM_CODE_TTL_SECONDS);
      this._movedTo = listing.roomId;

      // Players mid-reconnect come back by code; their old seats are void.
      for (const pending of this.pendingReconnects.values()) {
        pending.reconnection?.reject(new Error("room moved"));
      }
      this.pendingReconnects.clear();

      this.broadcast("room_moved", { roomId: listing.roomId, interrupted });
      void this.lock();
      // Clients leave on `room_moved`; close whoever is left after a moment.
      this.clock.setTimeout(() => {
        void this.disconnect(CLOSE_CODE_ROOM_MOVED);
      }, GammaRoom.HANDOFF_CLOSE_DELAY_MS);

      GammaRoom.roomsHandedOff.add(1, { interrupted: String(interrupted) });
      console.log(`[GammaRoom] moved — code=${code} from=${this.roomId} to=${listing.roomId} interrupted=${interrupted}`);
      return "moved";
    } catch (err) {
      console.warn(`[GammaRoom] hand-off of ${code} failed; staying:`, (err as Error)?.message ?? err);
      if (token) {
        Promise.resolve(this.presence.del(handoffSnapshotKey(token))).catch(() => {});
      }
      return "failed";
    } finally {
      this._handoffInProgress = false;
    }
  }

  /** Everything that survives a game boundary (see roomHandoff.ts). */
  private _snapshot(): RoomSnapshot {
    const st = this.state;
    const phase: RoomSnapshot["phase"] = st.phase === "game_over" ? "game_over" : "lobby";
    return {
      version: ROOM_SNAPSHOT_VERSION,
      roomCode: st.roomCode,
      phase,
      selectedGame: st.selectedGame,
      resolvedGameMode: st.resolvedGameMode,
      gameConfig: {
        roundCount: st.gameConfig.roundCount,
        practiceRoundEnabled: st.gameConfig.practiceRoundEnabled,
        relaxedTimers: st.gameConfig.relaxedTimers,
        timeLimitSecs: st.gameConfig.timeLimitSecs,
        matchMode: st.gameConfig.matchMode,
        gameMode: st.gameConfig.gameMode,
      },
      matchModeBeforeGame: this._matchModeBeforeGame,
      gameQueue: Array.from(st.gameQueue).filter((g): g is string => typeof g === "string"),
      queueIndex: st.queueIndex,
      locationMode: st.locationMode,
      activityLevel: st.activityLevel,
      hasSecondaryDisplay: st.hasSecondaryDisplay,
      colorBlindFilter: st.colorBlindFilter,
      setupStep: st.setupStep,
      players: Array.from(st.players.values()).map((p) => ({
        name: p.name,
        score: p.score,
        isReady: p.isReady,
        isEliminated: p.isEliminated,
        teamName: p.teamName,
        iconEmoji: p.iconEmoji,
        iconText: p.iconText,
        iconBgColor: p.iconBgColor,
        iconDesign: p.iconDesign,
        micPermission: p.micPermission,
        motionPermission: p.motionPermission,
        reclaimKey: this._reclaimKeys.get(p.id) ?? null,
        isHost: p.id === st.hostSessionId,
      })),
      // RES-01: only the results screen keeps parked players (the lobby
      // forgets them), and they may still come back there.
      parked: phase === "game_over"
        ? Array.from(this._parkedPlayers.values()).map((rec) => ({
          name: rec.name,
          score: rec.score,
          isEliminated: rec.isEliminated,
          teamName: rec.teamName,
          iconEmoji: rec.iconEmoji,
          iconText: rec.iconText,
          iconBgColor: rec.iconBgColor,
          iconDesign: rec.iconDesign,
          micPermission: rec.micPermission,
          motionPermission: rec.motionPermission,
          reclaimKey: rec.reclaimKey,
          parkedAgoMs: Math.max(0, Date.now() - rec.parkedAt),
        }))
        : [],
      ownerKey: this._ownerKey,
      bannedNames: Array.from(this._bannedNames),
      bannedKeys: Array.from(this._bannedKeys),
    };
  }

  /**
   * Read (and delete — it is single-use) the snapshot a draining server left
   * for this room. Throws when it is missing or unreadable, which fails the
   * room creation and leaves the room on its old server.
   */
  private async _takeHandoffSnapshot(options: unknown): Promise<RoomSnapshot> {
    const token = readHandoffToken(options);
    if (!token) throw new ServerError(4000, "invalid hand-off");
    const key = handoffSnapshotKey(token);
    const raw = await this.presence.get(key);
    Promise.resolve(this.presence.del(key)).catch(() => {});
    const snapshot = parseRoomSnapshot(raw);
    if (!snapshot) throw new ServerError(4000, "hand-off snapshot missing or unreadable");
    return snapshot;
  }

  /**
   * Rebuild a moved room. Every player slot waits, disconnected, for its owner
   * to rejoin by name and device key within the usual reconnect grace; the
   * slot that was host stays host. Slots nobody reclaims are removed as after
   * any drop.
   */
  private _restoreSnapshot(snapshot: RoomSnapshot): void {
    const st = this.state;
    st.phase = snapshot.phase;
    st.selectedGame = snapshot.selectedGame;
    st.resolvedGameMode = snapshot.resolvedGameMode;
    st.gameConfig.roundCount = snapshot.gameConfig.roundCount;
    st.gameConfig.practiceRoundEnabled = snapshot.gameConfig.practiceRoundEnabled;
    st.gameConfig.relaxedTimers = !!snapshot.gameConfig.relaxedTimers;
    st.gameConfig.timeLimitSecs = snapshot.gameConfig.timeLimitSecs;
    st.gameConfig.matchMode = snapshot.gameConfig.matchMode;
    st.gameConfig.gameMode = snapshot.gameConfig.gameMode;
    this._matchModeBeforeGame = snapshot.matchModeBeforeGame;
    st.gameQueue = new ArraySchema<string>(...snapshot.gameQueue);
    st.queueIndex = snapshot.queueIndex;
    st.locationMode = snapshot.locationMode;
    st.activityLevel = snapshot.activityLevel;
    st.hasSecondaryDisplay = snapshot.hasSecondaryDisplay;
    st.colorBlindFilter = !!snapshot.colorBlindFilter;
    st.setupStep = snapshot.setupStep;
    for (const name of snapshot.bannedNames) this._bannedNames.add(name);
    for (const key of snapshot.bannedKeys) this._bannedKeys.add(key);
    this._ownerKey = snapshot.ownerKey;

    const now = Date.now();
    if (snapshot.phase === "game_over") {
      for (const rec of snapshot.parked) {
        if (rec.parkedAgoMs > GammaRoom.PARKED_PLAYER_TTL_MS) continue;
        const key = normalizePlayerNameForComparison(rec.name);
        // A live slot with this name wins (it cannot be both).
        if (snapshot.players.some((p) => normalizePlayerNameForComparison(p.name) === key)) continue;
        this._parkedPlayers.set(key, {
          reclaimKey: rec.reclaimKey,
          parkedAt: now - rec.parkedAgoMs,
          previousSessionId: "",
          name: rec.name,
          score: rec.score,
          isEliminated: rec.isEliminated,
          teamName: rec.teamName,
          iconEmoji: rec.iconEmoji,
          iconText: rec.iconText,
          iconBgColor: rec.iconBgColor,
          iconDesign: rec.iconDesign,
          micPermission: rec.micPermission,
          motionPermission: rec.motionPermission,
        });
        if (this._parkedPlayers.size >= GammaRoom.MAX_PARKED_PLAYERS) break;
      }
    }
    snapshot.players.forEach((p, i) => {
      const slot = new PlayerState();
      // A placeholder id until the owner rejoins (_migratePlayerSlot), never
      // a possible Colyseus sessionId.
      slot.id = `moved-${i}-${this.roomId}`;
      slot.name = p.name;
      slot.score = p.score;
      slot.isReady = p.isReady;
      slot.isEliminated = p.isEliminated;
      slot.teamName = p.teamName;
      slot.iconEmoji = p.iconEmoji;
      slot.iconText = p.iconText;
      slot.iconBgColor = p.iconBgColor;
      slot.iconDesign = p.iconDesign;
      slot.micPermission = p.micPermission;
      slot.motionPermission = p.motionPermission;
      slot.isConnected = false;
      slot.disconnectedAt = now;
      st.players.set(slot.id, slot);
      if (p.reclaimKey) this._reclaimKeys.set(slot.id, p.reclaimKey);
      if (p.isHost) st.hostSessionId = slot.id;
      this._schedulePlayerSlotCleanup(slot.id);
    });

    // The selected game's round bounds (without resetting the host's settings).
    if (snapshot.selectedGame) {
      const gameId = snapshot.selectedGame;
      loadGame(gameId)
        .then((GameClass) => {
          if (this.state.selectedGame !== gameId) return;
          this._selectedGameClass = GameClass;
          const range = GammaRoom._roundRangeFor(GameClass, this.state.gameConfig.gameMode);
          this._selectedGameRounds = { min: range.min, max: range.max };
        })
        .catch((err) => console.warn(`[GammaRoom] moved room could not load ${gameId}:`, err));
    }

    // Nobody is connected yet: keep the room open while its players come
    // back (auto-dispose would close an empty room within seconds).
    this._handoffRestoreHold = true;
    this.autoDispose = false;
    this.clock.setTimeout(() => {
      this._handoffRestoreHold = false;
      if (!this._emptyRoomHold) this.autoDispose = true;
    }, RECONNECT_GRACE_MS);
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /**
   * After a game ends, either advance to the next game in the queue
   * or reset to lobby if the queue is empty/exhausted.
   */
  private _advanceOrResetToLobby(): void {
    const queue = this.state.gameQueue;
    const nextIdx = this.state.queueIndex + 1;

    if (queue.length > 0 && nextIdx < queue.length) {
      // Advance to next game in queue
      this.state.queueIndex = nextIdx;
      const nextGame = queue[nextIdx] ?? "";
      this.state.selectedGame = nextGame;
      this.state.resolvedGameMode = "";
      this._restoreMatchMode();

      // Reset player game state (keep scores for cumulative tracking)
      for (const p of this.state.players.values()) {
        p.isReady = false;
        p.isEliminated = false;
        p.bracketSeed = -1;
        p.currentMatchOpponentId = "";
        p.teamName = "";
      }

      // Reset round-level state
      this.state.currentRound = 0;
      this.state.isPracticeRound = false;
      this.state.phaseStartedAt = 0;
      this.state.roundDurationSecs = 60;
      this.state.mapTiles = "";
      this.state.mapWidth = 0;
      this.state.mapHeight = 0;
      this.state.guards.clear();
      this.state.dgcPlayers.clear();
      // S63: clear the previous game's bracket so it doesn't stay replicated
      // into the lobby / next (possibly non-bracket) game.
      this.state.bracket = new BracketState();

      // Tear down old game
      if (this.game) {
        this.game.teardown();
        this.game = null;
        this.activeGameRunId++;
      }
      // S51: cancel any in-progress start so its post-load re-check aborts.
      this._startInProgress = false;
      if (this.gameSessionSpan) {
        this.gameSessionSpan.setStatus({ code: SpanStatusCode.OK });
        this.gameSessionSpan.end();
        this.gameSessionSpan = null;
      }

      // Return to lobby briefly so host can confirm / adjust config
      this.state.phase = "lobby";
      this._onBackToLobby();
      // SRV-17: apply the next game's defaults and mode validation.
      if (nextGame) {
        this._applyGameSelection(nextGame).catch((err) =>
          this.onUncaughtException(err as Error, "queueAdvance"),
        );
      }
      console.log(`[GammaRoom] queue advance — next=${nextGame} (${nextIdx + 1}/${queue.length}), code=${this.state.roomCode}`);
    } else {
      // Queue exhausted or no queue — full reset to lobby
      this._resetToLobby();
    }
  }

  /** GX-04: put back the match mode the host had before a game rewrote it. */
  private _restoreMatchMode(): void {
    if (this._matchModeBeforeGame) {
      this.state.gameConfig.matchMode = this._matchModeBeforeGame;
      this._matchModeBeforeGame = null;
    }
  }

  /**
   * Reset the entire room back to lobby state so everyone can play again.
   * `keepScores` is used when a game crashed mid-session (SRV-13).
   */
  private _resetToLobby(opts: { keepScores?: boolean } = {}): void {
    // Tear down active game
    if (this.game) {
      this.game.teardown();
      this.game = null;
      this.activeGameRunId++;
    }
    // S51: cancel any in-progress start so its post-load re-check aborts.
    this._startInProgress = false;

    // End active OTEL span
    if (this.gameSessionSpan) {
      this.gameSessionSpan.setStatus({ code: SpanStatusCode.OK });
      this.gameSessionSpan.end();
      this.gameSessionSpan = null;
    }

    // Reset all player states (keep name, id, connection — reset game state)
    for (const p of this.state.players.values()) {
      if (!opts.keepScores) p.score = 0;
      p.isReady = false;
      p.isEliminated = false;
      p.bracketSeed = -1;
      p.currentMatchOpponentId = "";
      p.teamName = "";
    }

    // Reset room-level game state
    this.state.selectedGame = "";
    this.state.resolvedGameMode = "";
    this._restoreMatchMode();
    this._selectedGameRounds = { min: 1, max: 10 };
    this._selectedGameClass = null;
    this.state.currentRound = 0;
    this.state.isPracticeRound = false;
    this.state.phaseStartedAt = 0;
    this.state.roundDurationSecs = 60;
    this.state.mapTiles = "";
    this.state.mapWidth = 0;
    this.state.mapHeight = 0;
    this.state.guards.clear();
    this.state.dgcPlayers.clear();
    // S63: clear the previous game's bracket so it doesn't stay replicated
    // into the lobby / next (possibly non-bracket) game.
    this.state.bracket = new BracketState();

    // Clear playlist queue
    this.state.gameQueue = new ArraySchema<string>();
    this.state.queueIndex = 0;

    // Return to lobby phase — setup is preserved so they skip the wizard
    this.state.phase = "lobby";
    this._onBackToLobby();

    console.log(`[GammaRoom] reset to lobby — code=${this.state.roomCode}`);
  }

  private _isHost(client: Client): boolean {
    return client.sessionId === this.state.hostSessionId;
  }

  /**
   * The set of `gameMode` values valid for the given game (S24). Most games
   * only support "default"; a few have game-specific mode unions. Used by both
   * `select_game` (to reset an invalid inherited mode) and `update_config`
   * (to reject a mode the selected game doesn't support).
   */
  private _allowedGameModesFor(gameId: string): Set<string> {
    if (gameId === "registry-25-lowball-marketplace") {
      return new Set(["classic", "funny_messages"]);
    }
    if (gameId === "registry-26-audio-overlay") {
      return new Set(["randomized", "record_own"]);
    }
    if (gameId === "registry-04-escape-maze") {
      return new Set(["individual", "team"]);
    }
    return new Set(["default"]);
  }

  /** Reject a message if the sender is not a connected player. */
  private _requirePlayer(client: Client): PlayerState | null {
    const p = this.state.players.get(client.sessionId);
    if (!p || !p.isConnected) {
      this._logRejected(`message rejected — non-player sessionId=${client.sessionId}`);
      return null;
    }
    return p;
  }

  /** Reject a message if the room is not in one of the allowed phases. */
  private _requirePhase(client: Client, allowed: string[]): boolean {
    if (!allowed.includes(this.state.phase)) {
      this._logRejected(
        `message rejected — phase="${this.state.phase}" not in [${allowed.join(", ")}] sessionId=${client.sessionId}`,
      );
      return false;
    }
    return true;
  }

  /** Maximum messages per second per client before rate limiting kicks in. */
  private static readonly MAX_MESSAGES_PER_SECOND = 60;

  /** SRV-16: lobby/control messages per second per client. */
  private static readonly MAX_CONTROL_MESSAGES_PER_SECOND = 20;

  /** SRV-16: minimum interval between honoured `request_round_state` calls. */
  private static readonly ROUND_STATE_MIN_INTERVAL_MS = 1000;

  /** RES-01: how long a dropped player's parked slot can be reclaimed, and how many are kept. */
  private static readonly PARKED_PLAYER_TTL_MS = 60 * 60 * 1000;
  private static readonly MAX_PARKED_PLAYERS = 32;

  /** SRV-21: displays (TV/projector) per room. */
  private static readonly MAX_VIEW_SCREENS = 4;

  /** GX-02: when to push round state to a display that joined mid-round. */
  private static readonly VIEW_SCREEN_SYNC_DELAYS_MS = [1500, 4000];

  /** INF-10: a results screen stays up this long before its room may move. */
  private static readonly HANDOFF_RESULTS_SETTLE_MS = 3000;
  /** INF-10: after `room_moved`, close the sockets of clients that haven't left. */
  private static readonly HANDOFF_CLOSE_DELAY_MS = 3000;

  /** SRV-22: room-code claim TTL and refresh cadence. */
  private static readonly ROOM_CODE_TTL_SECONDS = 6 * 60 * 60;
  private static readonly ROOM_CODE_REFRESH_MS = 60 * 60 * 1000;

  /** Global default round length when a game declares none (GX-09). */
  private static readonly DEFAULT_TIME_LIMIT_SECS = 60;

  /**
   * Hard upper bound on connected players in a lobby (S17). Matches the largest
   * per-game maxPlayers; fresh joins at/above this are rejected with 4009.
   */
  private static readonly MAX_LOBBY_PLAYERS = 16;

  /**
   * Minimum interval (ms) between accepted `customize_player` messages per
   * client (S61). Bounds the replicated-state amplification from the ~2 MB
   * iconDesign payload that the unratelimited path allowed.
   */
  private static readonly CUSTOMIZE_MIN_INTERVAL_MS = 500;

  /** SRV-16: budget for lobby/control messages. */
  private _isControlRateLimited(sessionId: string): boolean {
    const now = Date.now();
    const entry = this.controlRateMap.get(sessionId) ?? { count: 0, windowStart: now };
    if (now - entry.windowStart > 1000) {
      entry.count = 0;
      entry.windowStart = now;
    }
    entry.count++;
    this.controlRateMap.set(sessionId, entry);
    return entry.count > GammaRoom.MAX_CONTROL_MESSAGES_PER_SECOND;
  }

  /** SRV-16: `request_round_state` bypasses the gameplay limiter but not this. */
  private _isRoundStateRequestLimited(sessionId: string): boolean {
    const now = Date.now();
    const last = this.roundStateRequestAt.get(sessionId) ?? 0;
    if (now - last < GammaRoom.ROUND_STATE_MIN_INTERVAL_MS) return true;
    this.roundStateRequestAt.set(sessionId, now);
    return false;
  }

  /**
   * SRV-16: rejected-message logging is bounded per room (20 lines / 10 s)
   * so a flooding client can't turn log I/O into the bottleneck.
   */
  private _logRejected(message: string): void {
    const now = Date.now();
    const log = this._rejectLog;
    if (now - log.windowStart > 10_000) {
      if (log.suppressed > 0) {
        console.warn(`[GammaRoom] ${log.suppressed} rejected-message log line(s) suppressed (room ${this.state?.roomCode})`);
      }
      log.windowStart = now;
      log.count = 0;
      log.suppressed = 0;
    }
    if (log.count >= 20) {
      log.suppressed++;
      return;
    }
    log.count++;
    console.warn(`[GammaRoom] ${message}`);
  }

  /** Rate-limit check. Returns true if the client has exceeded the limit. */
  private _isRateLimited(sessionId: string): boolean {
    const now = Date.now();
    const entry = this.messageRateMap.get(sessionId) ?? { count: 0, windowStart: now };
    if (now - entry.windowStart > 1000) {
      entry.count = 0;
      entry.windowStart = now;
    }
    entry.count++;
    this.messageRateMap.set(sessionId, entry);
    return entry.count > GammaRoom.MAX_MESSAGES_PER_SECOND;
  }

  /**
   * Throttle for `customize_player` (S61). Unlike game_input, customize
   * messages carry a large replicated payload, so they get a per-client
   * minimum interval rather than a per-second count. Returns true (drop the
   * message) if the client is sending faster than the allowed interval.
   */
  private _isCustomizeRateLimited(sessionId: string): boolean {
    const now = Date.now();
    const last = this.customizeLastAt.get(sessionId) ?? 0;
    if (now - last < GammaRoom.CUSTOMIZE_MIN_INTERVAL_MS) return true;
    this.customizeLastAt.set(sessionId, now);
    return false;
  }
}
