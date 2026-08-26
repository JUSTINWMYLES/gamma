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

import { Room, Client, ServerError } from "@colyseus/core";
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
import { RECONNECT_GRACE_MS, RECONNECT_GRACE_SECONDS, isOriginAllowed } from "../config";

/** Options passed from clients at join time.
 * `role` is typed loosely (string) because a raw-WebSocket client can send any
 * value; it is validated/normalized in `onAuth`. The official client sends
 * `"view_screen"` or `"player"`; `"viewer"` is accepted as a historical alias
 * for a view screen (S60/Q7). */
interface JoinOptions {
  role?: string;
  name?: string;
  /** Reconnect token issued on first join. Present on reconnect. */
  reconnectToken?: string;
}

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

export class GammaRoom extends Room<RoomState> {
  /** The active game plugin instance. Null in lobby. */
  private game: BaseGame | null = null;

  /** Session ID of the connected view screen (TV/projector). */
  private viewScreenSessionId: string | null = null;

  /**
   * All currently-connected view-screen sessionIds (S65). A room may have more
   * than one TV/projector; `viewScreenConnected` must stay true while any of
   * them is live. `viewScreenSessionId` above is kept as a representative for
   * legacy code paths, but membership is tracked here.
   */
  private viewScreenSessionIds = new Set<string>();

  /**
   * Session IDs of clients that self-identified as running inside an in-app
   * browser whose WebSocket drops `ROOM_STATE_PATCH` (code 15) frames after the
   * join snapshot — observed on the Google Search App (GSA) on iOS, whose
   * WKWebView uses Apple's NSURLSession WebSocket backend. The join snapshot
   * (`ROOM_STATE`, code 14 → `setState`) IS delivered, so for these clients we
   * re-send the full state on every patch tick via `sendFullState` (the same
   * `setState` path the join uses) instead of relying on delta patches. Non-GSA
   * clients keep receiving efficient patches. `sendFullState` does NOT clear the
   * schema change tree (`encodeAll=true` skips `discard()`), so other clients'
   * patches are unaffected. See `broadcastPatch()` override below.
   */
  private gsaClientIds = new Set<string>();

  /** Session ids of currently-connected view-screen (TV/projector) clients.
   * Games use this to target TV-only payloads (e.g. Audio Overlay clips). */
  getViewScreenSessionIds(): Set<string> {
    return this.viewScreenSessionIds;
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

  /** Per-session last-accepted timestamp for `customize_player` throttling (S61). */
  private customizeLastAt = new Map<string, number>();

  /** Per-session last full-state send time (ms) for GSA-flagged clients (HIGH
   * fix: throttles the mark_inapp_browser full-state amplification). */
  private gsaLastFullStateAt = new Map<string, number>();

  /** Per-session last-accepted timestamp for `request_round_state` (MEDIUM fix:
   * replaces the full rate-limiter exemption with a generous per-client
   * minimum interval). */
  private roundStateLastAt = new Map<string, number>();

  /** Last time the room-code claim TTL was refreshed (ms epoch). */
  private _lastRoomCodeTtlRefresh = 0;

  /**
   * Tracked slot-cleanup timers (S14). Each is a deferred
   * `_cleanupExpiredPlayerSlot` for a disconnected player. Tracked so
   * `onDispose` clears them and they cannot fire against a torn-down room.
   */
  private _slotCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();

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

  // ── Colyseus lifecycle ────────────────────────────────────────────────────

  async onCreate(_options: unknown): Promise<void> {
    this.setState(new RoomState());
    this.state.roomCode = await this._generateUniqueRoomCode();
    this.state.gameConfig = new GameConfig();
    // §14.7: report the server version so clients can guard against protocol
    // mismatches instead of failing with a confusing join error.
    this.state.serverVersion = SERVER_VERSION;

    // Expose room in Colyseus lobby (visible via monitor endpoint)
    this.setMetadata({ roomCode: this.state.roomCode });

    this._registerMessages();

    // MEDIUM fix: no roomCode label — it is unbounded cardinality that kills
    // the Prometheus TSDB over many rooms. Room code stays on spans/logs.
    GammaRoom.roomsCreated.add(1);
    GammaRoom.activeRooms.add(1);

    console.log(`[GammaRoom] created — code=${this.state.roomCode} id=${this.roomId}`);
  }

  /**
   * Override Colyseus's per-tick patch broadcast to additionally push the full
   * state to GSA (Google Search App / iOS in-app browser) clients. GSA's
   * WKWebView drops `ROOM_STATE_PATCH` binary frames after the join snapshot, so
   * those clients never see state changes via the normal patch path. The full
   * state is sent as `ROOM_STATE` (code 14), which the client decodes via
   * `setState` — the same path the join snapshot uses and the one that DOES work
   * on GSA. `sendFullState` calls `encodeAll(true)`, which does not discard the
   * change tree, so the `super.broadcastPatch()` call still delivers correct
   * patches to every non-GSA client. Runs only when there are changes and at
   * least one GSA client, so non-GSA rooms pay zero overhead.
   */
  broadcastPatch(): boolean {
    const hasChanges = super.broadcastPatch();
    if (hasChanges && this.gsaClientIds.size > 0) {
      const now = Date.now();
      for (const c of this.clients as Iterable<Client>) {
        if (this.gsaClientIds.has(c.sessionId)) {
          // HIGH fix: per-client min-interval resend. Without this ceiling, one
          // unauthenticated `mark_inapp_browser` message turned any client into
          // a per-tick full-state receiver (~20 Hz of multi-MB serialization +
          // egress). 2 Hz keeps the GSA workaround responsive while bounding
          // the amplification.
          const last = this.gsaLastFullStateAt.get(c.sessionId) ?? 0;
          if (now - last < GammaRoom.GSA_FULL_STATE_MIN_INTERVAL_MS) continue;
          this.gsaLastFullStateAt.set(c.sessionId, now);
          try {
            this.sendFullState(c);
          } catch (err) {
            console.error(`[GammaRoom] sendFullState failed for gsa client ${c.sessionId}:`, err);
          }
        }
      }
    }
    // Refresh the room-code claim TTL so a long-lived room never loses its
    // claim (and so onDispose never deletes a re-claimed code). Throttled to
    // once per hour — one presence call per room per hour is negligible.
    const now = Date.now();
    if (now - this._lastRoomCodeTtlRefresh > 60 * 60 * 1000) {
      this._lastRoomCodeTtlRefresh = now;
      try {
        this.presence.setex(
          `roomCode:${this.state.roomCode}`,
          this.roomId,
          GammaRoom.ROOM_CODE_TTL_SECONDS,
        );
      } catch { /* non-critical: claim still has its original TTL */ }
    }
    return hasChanges;
  }

  /**
   * Generate a room code that is unique within this presence scope (S64).
   * `generateRoomCode` draws from a ~332k space, so birthday collisions become
   * likely with a few hundred live rooms; clients join the *first*
   * metadata match, so a duplicate code would silently route players into the
   * wrong room. We claim the code atomically via `presence` (in-memory locally,
   * shared Redis in production) and retry a bounded number of times.
   */
  private async _generateUniqueRoomCode(): Promise<string> {
    const MAX_ATTEMPTS = 12;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const code = generateRoomCode();
      if (await this._claimRoomCode(code)) {
        return code;
      }
    }
    // 12 consecutive collisions over a ~332k space is effectively impossible
    // unless the space is exhausted. Never mint an unjoinable 6-char code (the
    // client join UI hard-rejects anything that isn't exactly 4 chars) — fail
    // room creation with a clear server error instead (MEDIUM fix).
    throw new ServerError(
      5000,
      "Could not allocate a unique room code. Please try again.",
    );
  }

  /**
   * Atomically claim a room code in the presence scope (MEDIUM fix). Returns
   * true if THIS room won the claim. RedisPresence uses the raw ioredis client
   * with SET NX EX — atomic across processes, so two concurrent room creates
   * can never both claim the same code. LocalPresence has no atomic primitive,
   * so claims serialize through a module-level promise chain. The claim carries
   * a TTL so a hard-killed process's stale key self-expires instead of blocking
   * the code forever.
   */
  private async _claimRoomCode(code: string): Promise<boolean> {
    const key = `roomCode:${code}`;
    const ttl = GammaRoom.ROOM_CODE_TTL_SECONDS;
    const redis = (this.presence as unknown as {
      pub?: { set: (k: string, v: string, ...args: string[]) => Promise<unknown> };
    }).pub;
    if (redis) {
      const res = await redis.set(key, this.roomId, "EX", String(ttl), "NX");
      return res === "OK";
    }
    // LocalPresence: serialize claims so exists-then-set cannot interleave.
    const prev = GammaRoom._localClaimQueue;
    const claim = prev.then(async (): Promise<boolean> => {
      const taken = await this.presence.exists(key);
      if (taken) return false;
      this.presence.setex(key, this.roomId, ttl);
      return true;
    });
    // Keep the chain alive regardless of this claim's outcome.
    GammaRoom._localClaimQueue = claim.catch(() => false);
    return claim;
  }

  onJoin(client: Client, options: JoinOptions): void {
    if (VIEW_SCREEN_ROLES.has(options.role ?? "")) {
      this._onViewScreenJoin(client);
      return;
    }
    // After onAuth validation, the only remaining role is "player".
    this._onPlayerJoin(client, options);
  }

  onAuth(client: Client, options: JoinOptions, request?: IncomingMessage): boolean {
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
      console.warn(`[GammaRoom] join rejected — origin not allowed: origin=${origin ?? "<none>"} host=${host ?? "<none>"} code=${this.state.roomCode}`);
      throw new ServerError(4001, "Origin not allowed");
    }

    // S60: validate the role strictly. A raw-WS client can send any string; an
    // unknown role used to fall through to the player path and bypass the
    // duplicate-name check (creating a second live player with a taken name).
    const role = options.role ?? ROLE_PLAYER;
    const isViewScreen = VIEW_SCREEN_ROLES.has(role);
    if (role !== ROLE_PLAYER && !isViewScreen) {
      console.warn(`[GammaRoom] join rejected — unknown role: role=${role} code=${this.state.roomCode}`);
      throw new ServerError(4006, `Unknown join role "${role}".`);
    }

    // View screens never need a name and never collide with players.
    if (isViewScreen) {
      // MEDIUM fix: cap view screens so a raw client can't open thousands of
      // live sockets (each consuming patch bandwidth on every broadcast).
      if (this.viewScreenSessionIds.size >= GammaRoom.MAX_VIEW_SCREENS) {
        console.warn(
          `[GammaRoom] view screen join rejected — cap reached (${GammaRoom.MAX_VIEW_SCREENS}) code=${this.state.roomCode}`,
        );
        throw new ServerError(
          4010,
          `This room already has the maximum number of view screens (${GammaRoom.MAX_VIEW_SCREENS}).`,
        );
      }
      console.log(`[GammaRoom] view screen authed — role=${role} code=${this.state.roomCode}`);
      return true;
    }

    const incomingName = sanitizePlayerName(options.name);

    // S23: a same-name join while the original is mid-grace used to reject with
    // 4003 for the whole window, producing a confusing reject loop on page
    // refresh. Cancel the pending Colyseus reconnection instead and let the
    // name-based reclaim path in _onPlayerJoin take over.
    const pendingReconnect = this._findPendingReconnectByName(incomingName);
    if (pendingReconnect) {
      this.pendingReconnects.delete(pendingReconnect.sessionId);
      try {
        pendingReconnect.client.leave(4007);
      } catch {
        /* client may already be gone */
      }
    }

    if (this._findConnectedPlayerByName(incomingName)) {
      console.warn(`[GammaRoom] join rejected — name taken: name="${incomingName}" code=${this.state.roomCode}`);
      throw new ServerError(4002, `The name "${incomingName}" is already taken in this lobby.`);
    }

    // S17: cap the lobby so state.players cannot grow unbounded. A reconnect
    // (same sessionId or name reclaim) is allowed even at cap; only fresh
    // joins are rejected. The cap is the largest per-game maxPlayers (16).
    const connectedCount = this._connectedPlayerCount();
    if (connectedCount >= GammaRoom.MAX_LOBBY_PLAYERS) {
      console.warn(`[GammaRoom] join rejected — room full: name="${incomingName}" connected=${connectedCount}/${GammaRoom.MAX_LOBBY_PLAYERS} code=${this.state.roomCode}`);
      throw new ServerError(
        4009,
        `This room is full (max ${GammaRoom.MAX_LOBBY_PLAYERS} players).`,
      );
    }

    console.log(`[GammaRoom] player authed — name="${incomingName}" code=${this.state.roomCode}`);
    return true;
  }

  async onLeave(client: Client, consented: boolean): Promise<void> {
    this.gsaClientIds.delete(client.sessionId);
    const player = this.state.players.get(client.sessionId);
    if (player) {
      GammaRoom.playerDisconnects.add(1, {
        consented: String(consented),
      });
      console.log(`[GammaRoom] player disconnected — id=${client.sessionId} consented=${consented}`);

      if (consented) {
        // S59: a voluntary leave must free the slot immediately and migrate the
        // host if the leaver was host. Previously the slot was left with
        // disconnectedAt=0, which neither `_findDisconnectedPlayerByName` nor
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
        this.pendingReconnects.set(client.sessionId, {
          sessionId: client.sessionId,
          name: player.name,
          client,
        });
        try {
          await this.allowReconnection(client, RECONNECT_GRACE_SECONDS);
          // HIGH fix: the reconnect succeeded — clear the pending entry.
          // Previously it persisted (Colyseus resolves the deferred WITHOUT
          // re-invoking onJoin, so the 'existing' branch that clears it never
          // runs), and the stale entry's `client` ref then owned the LIVE
          // socket — a later same-name join would force-close the active
          // player.
          this.pendingReconnects.delete(client.sessionId);
          // Belt-and-braces (HIGH fix): if the player's slot was removed while
          // we were waiting (e.g. the host kicked them mid-grace), do not
          // revive the orphaned PlayerState — close the client instead.
          if (!this.state.players.has(client.sessionId)) {
            console.log(`[GammaRoom] reconnect resolved but slot was removed — closing id=${client.sessionId}`);
            try { client.leave(4001); } catch { /* already gone */ }
            return;
          }
          player.isConnected = true;
          player.disconnectedAt = 0;
          GammaRoom.playerReconnects.add(1);
          console.log(`[GammaRoom] player reconnected — id=${client.sessionId}`);
        } catch {
          console.log(`[GammaRoom] player reconnect timed out — id=${client.sessionId}`);
          // Reconnect failed — the player slot stays disconnected.
          // Remove from pending map so a later name-based reclaim can succeed.
          this.pendingReconnects.delete(client.sessionId);
          // Schedule cleanup: if the player stays disconnected past grace,
          // remove their slot from state.players.
          this._schedulePlayerSlotCleanup(client.sessionId);
        }
      }
    }

    // S65: maintain the set of view screens. The flag must stay true while any
    // TV is still connected; only drop it when the last one leaves.
    if (this.viewScreenSessionIds.delete(client.sessionId)) {
      this.state.viewScreenConnected = this.viewScreenSessionIds.size > 0;
      if (this.viewScreenSessionId === client.sessionId) {
        // Pick a remaining representative, or clear it.
        this.viewScreenSessionId =
          this.viewScreenSessionIds.size > 0
            ? [...this.viewScreenSessionIds][0]
            : null;
      }
      console.log(
        `[GammaRoom] view screen disconnected — remaining=${this.viewScreenSessionIds.size}`,
      );
    }

    // Clean up rate limiting state
    this.messageRateMap.delete(client.sessionId);
    this.customizeLastAt.delete(client.sessionId);
    this.gsaLastFullStateAt.delete(client.sessionId);
    this.roundStateLastAt.delete(client.sessionId);
  }

  async onDispose(): Promise<void> {
    if (this.game) {
      try { this.game.teardown(); } catch { /* best-effort */ }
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
    // HIGH fix: drop any pending reconnects so a stale entry can never reach a
    // live socket after the room is gone.
    this.pendingReconnects.clear();
    this._startInProgress = false;
    // Release the room-code claim so the code can be reused (S64). Only delete
    // the key if we still own it — a re-claimed code (after TTL expiry) must
    // not be deleted by the old room's dispose.
    if (this.state.roomCode) {
      const key = `roomCode:${this.state.roomCode}`;
      try {
        const v = await this.presence.get(key);
        if (v === this.roomId) this.presence.del(key);
      } catch { /* presence may be gone during shutdown */ }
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
    this.viewScreenSessionId = client.sessionId;
    // TV/view screens are display-only — they never become the host.
    // The room creator (phone player) retains all navigation privileges.
    GammaRoom.viewScreensJoined.add(1);
    console.log(`[GammaRoom] view screen joined — sessionId=${client.sessionId} total=${this.viewScreenSessionIds.size}`);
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
      return;
    }

    const incomingName = sanitizePlayerName(options.name);

    // ── Duplicate-player prevention (C1) + refresh reclaim (S23) ───────────
    // A player with this name is mid-grace in a Colyseus allowReconnection
    // window (page refresh). Instead of rejecting with 4003 for the whole
    // grace window — which produced a confusing reject loop — cancel the
    // pending reconnection and reclaim the existing slot below. The old
    // client's allowReconnection await rejects; its catch path schedules a
    // cleanup for the old id, which no-ops once we've migrated the slot.
    const pendingReconnect = this._findPendingReconnectByName(incomingName);
    if (pendingReconnect) {
      this.pendingReconnects.delete(pendingReconnect.sessionId);
      // Closing the old client rejects its allowReconnection() promise so it
      // doesn't leave a zombie pending state.
      try {
        pendingReconnect.client.leave(4007);
      } catch {
        /* client may already be gone */
      }
    }

    // ── Name-based reconnection ──────────────────────────────────────────────
    // When a player refreshes the page they get a new sessionId, so the
    // sessionId-based check above won't match.  If there's a disconnected
    // player with the same name, reclaim that slot — preserving score and
    // all game-specific state.
    const disconnected = this._findDisconnectedPlayerByName(incomingName);

    if (disconnected) {
      const oldId = disconnected.id;

      // Migrate the PlayerState to the new sessionId
      this.state.players.delete(oldId);
      disconnected.id = client.sessionId;
      disconnected.isConnected = true;
      disconnected.disconnectedAt = 0;
      this.state.players.set(client.sessionId, disconnected);

      // If the reconnecting player was the host, update hostSessionId
      if (this.state.hostSessionId === oldId) {
        this.state.hostSessionId = client.sessionId;
      }

      // Update any opponent references that point to the old sessionId
      // (e.g., 1v1 bracket matches in TapSpeed)
      for (const p of this.state.players.values()) {
        if (p.currentMatchOpponentId === oldId) {
          p.currentMatchOpponentId = client.sessionId;
        }
      }

      // Notify the active game plugin so it can update internal state
      if (this.game) {
        this.game.onPlayerReconnected?.(oldId, client.sessionId, client);
      }

      GammaRoom.playerReconnects.add(1);
      console.log(
        `[GammaRoom] player reconnected by name — oldId=${oldId} newId=${client.sessionId} name=${incomingName}`,
      );
      return;
    }

    // ── Fresh join ───────────────────────────────────────────────────────────
    // Block fresh player joins after the room leaves lobby.
    // Reconnects (same sessionId or name-based reclaim) are handled above.
    if (this.state.phase !== "lobby") {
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

    // First player becomes host if no TV. Seed the setup wizard at step 1
    // immediately so the host phone always renders the location/activity/display
    // options. Relying only on the client's onMount left a race where the host
    // UI could render with setupStep === 0 and show only the room code.
    if (!this.state.hostSessionId) {
      this.state.hostSessionId = client.sessionId;
      if (this.state.setupStep === 0) {
        this.state.setupStep = 1;
      }
    }

    GammaRoom.playersJoined.add(1);
    console.log(`[GammaRoom] player joined — id=${client.sessionId} name=${player.name}`);
  }

  /**
   * Find a disconnected player with the given name.
   * Returns the first match, or null if none found.
   */
  private _findDisconnectedPlayerByName(name: string): PlayerState | null {
    for (const player of this.state.players.values()) {
      if (!player.isConnected && this._isWithinReconnectGrace(player) && playerNamesMatch(player.name, name)) {
        return player;
      }
    }
    return null;
  }

  /** Check if any pending reconnect matches the given name.
   * Used to prevent duplicate-player claims (C1). */
  private _findPendingReconnectByName(name: string): PendingReconnect | null {
    for (const pending of this.pendingReconnects.values()) {
      // HIGH fix: only match entries whose player slot is still disconnected.
      // A stale entry (reconnect already succeeded) holds the LIVE socket via
      // its `client` ref; matching it would force-close the active player.
      const p = this.state.players.get(pending.sessionId);
      if (p && p.isConnected) continue;
      if (playerNamesMatch(pending.name, name)) {
        return pending;
      }
    }
    return null;
  }

  private _findConnectedPlayerByName(name: string): PlayerState | null {
    for (const player of this.state.players.values()) {
      if (player.isConnected && playerNamesMatch(player.name, name)) {
        return player;
      }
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
      this._cleanupExpiredPlayerSlot(sessionId);
    }, remainingMs);
    this._slotCleanupTimers.set(sessionId, timer);
  }

  /**
   * Remove a player slot unconditionally: migrate host if the slot was host,
   * notify the active game plugin, then delete the player from state. Used by
   * both consented-leave (S59) and grace-expiry cleanup.
   */
  private _removePlayerSlot(sessionId: string): void {
    const player = this.state.players.get(sessionId);
    if (!player) return;

    console.log(`[GammaRoom] removing player slot — id=${sessionId} name=${player.name}`);

    if (this.state.hostSessionId === sessionId) {
      this._migrateHost(sessionId);
    }
    if (this.game) {
      this.game.onPlayerDropped?.(sessionId);
    }
    this.state.players.delete(sessionId);
  }

  /**
   * Remove a player slot if they are still disconnected and past the
   * reconnect grace window. Migrates host if needed and notifies the
   * active game plugin.
   */
  private _cleanupExpiredPlayerSlot(sessionId: string): void {
    const player = this.state.players.get(sessionId);
    if (!player || player.isConnected) return;

    // Double-check: still past grace?
    if (player.disconnectedAt > 0 && Date.now() - player.disconnectedAt < RECONNECT_GRACE_MS) return;

    this._removePlayerSlot(sessionId);
  }

  /**
   * Migrate host to the first connected, non-eliminated player.
   * If no eligible player exists, clears hostSessionId.
   */
  private _migrateHost(excludeSessionId: string): void {
    for (const p of this.state.players.values()) {
      if (p.id !== excludeSessionId && p.isConnected && !p.isEliminated) {
        this.state.hostSessionId = p.id;
        console.log(`[GammaRoom] host migrated to — id=${p.id} name=${p.name}`);
        return;
      }
    }
    this.state.hostSessionId = "";
    console.log("[GammaRoom] host migrated — no eligible players");
  }

  // ── Message registration ──────────────────────────────────────────────────

  private _registerMessages(): void {
    /**
     * Client self-identifies as running inside an in-app browser (GSA on iOS)
     * whose WebSocket drops `ROOM_STATE_PATCH` frames. The server then pushes
     * the full state to this client on every patch tick (see `broadcastPatch`),
     * using the `ROOM_STATE`/`setState` path that the join snapshot already
     * proved works on that client. Sent once by the client right after join.
     * No auth/role gate: any client may opt into full-state delivery; it only
     * costs that client extra (small) bandwidth, and a malicious opt-in gains
     * nothing.
     */
    this.onMessage("mark_inapp_browser", (client, _data) => {
      if (!this.gsaClientIds.has(client.sessionId)) {
        this.gsaClientIds.add(client.sessionId);
        console.log(`[GammaRoom] in-app-browser client flagged for full-state sync — id=${client.sessionId} code=${this.state.roomCode}`);
      }
    });

    /** Player taps "Ready" in lobby or instructions phase. */
    this.onMessage("player_ready", (client, _data) => {
      if (!this._requirePhase(client, ["lobby", "instructions"])) return;
      const p = this.state.players.get(client.sessionId);
      if (p) {
        p.isReady = true;
        console.log(`[GammaRoom] player ready — name="${p.name}" phase=${this.state.phase} code=${this.state.roomCode}`);
      }
    });

    /** Player cancels their ready state while still in lobby. */
    this.onMessage("player_unready", (client, _data) => {
      const p = this.state.players.get(client.sessionId);
      if (p && this.state.phase === "lobby") {
        p.isReady = false;
        console.log(`[GammaRoom] player unready — name="${p.name}" code=${this.state.roomCode}`);
      }
    });

    /** Player customizes their icon/avatar. */
    this.onMessage(
      "customize_player",
      (
        client,
        data: {
          iconEmoji?: string;
          iconText?: string;
          iconBgColor?: string;
          iconDesign?: string;
        },
      ) => {
        const p = this.state.players.get(client.sessionId);
        if (!p) return;

        // S61: throttle. customize_player was unratelimited while accepting up
        // to ~2 MB of iconDesign per message, all replicated to every client —
        // a malicious client could sustain multi-MB/s egress amplification.
        if (this._isCustomizeRateLimited(client.sessionId)) return;

        // Validate and set emoji (max 4 chars to cover multi-codepoint emoji)
        if (typeof data.iconEmoji === "string") {
          p.iconEmoji = data.iconEmoji.slice(0, 4);
        }
        // Validate and set text (max 3 chars)
        if (typeof data.iconText === "string") {
          p.iconText = data.iconText.slice(0, 3);
        }
        // S21: iconBgColor is rendered as a CSS `background-color` value, so an
        // arbitrary string is a CSS-injection surface (and `javascript:`/`data:`
        // sinks). Restrict to the editor's preset swatches or a strict #rrggbb
        // / #rgb hex. Reject anything else silently (legacy behavior was to
        // accept any ≤20-char string).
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
      },
    );

    this.onMessage(
      "update_permissions",
      (
        client,
        data: Partial<{
          mic: "unknown" | "granted" | "denied";
          motion: "unknown" | "granted" | "denied";
        }>,
      ) => {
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
      },
    );

    /** Host kicks a player from the room (lobby only). */
    this.onMessage("kick_player", (client, data: { targetId: string }) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "lobby") return;
      const targetId = data.targetId;
      if (!targetId || targetId === client.sessionId) return; // can't kick self

      // Remove from state
      this.state.players.delete(targetId);

      // HIGH fix: cancel any pending reconnection for the target. A mid-grace
      // player is NOT in this.clients (Colyseus removes disconnected clients),
      // so the lookup below would find nothing and the pending
      // allowReconnection would resolve on reconnect, reviving the deleted
      // slot as a ghost. Closing the stored client rejects its
      // allowReconnection await; deleting the map entry blocks the name-based
      // reclaim path.
      const pending = this.pendingReconnects.get(targetId);
      if (pending) {
        this.pendingReconnects.delete(targetId);
        try {
          pending.client.leave(4001);
        } catch {
          /* client may already be gone */
        }
      }

      // Disconnect the client
      const targetClient = [...(this.clients as Iterable<Client>)].find(
        (c) => c.sessionId === targetId,
      );
      if (targetClient) {
        targetClient.send("kicked", { message: "You were removed from the room by the host." });
        targetClient.leave(4001); // custom close code for "kicked"
      }

      console.log(`[GammaRoom] host kicked player — target=${targetId}`);
    });

    /** Host selects a game from the list. TV / first player only. */
    this.onMessage("select_game", async (client, data: { gameId: string }) => {
      if (!this._isHost(client)) return;
      if (!this._requirePhase(client, ["lobby"])) return;
      console.log(`[GammaRoom] select_game — gameId=${data.gameId} host=${client.sessionId} code=${this.state.roomCode}`);

      const available = getAvailableGames();
      if (!available.includes(data.gameId)) {
        console.warn(`[GammaRoom] select_game rejected — game not available: gameId=${data.gameId} code=${this.state.roomCode}`);
        client.send("error", { code: 4005, message: `Game "${data.gameId}" is not available.` });
        return;
      }

      this.state.selectedGame = data.gameId;

      try {
        const GameClass = await loadGame(data.gameId);
        this.state.gameConfig.roundCount = GameClass.defaultRoundCount;
        if (typeof GameClass.defaultTimeLimitSecs === "number") {
          this.state.gameConfig.timeLimitSecs = GameClass.defaultTimeLimitSecs;
        }
      } catch (err) {
        console.error(`[GammaRoom] Failed to load game ${data.gameId} for defaults:`, err);
      }

      // Keep game-specific config sane when switching games (S24): if the
      // current gameMode isn't valid for the newly-selected game, reset it to
      // that game's default.
      const allowed = this._allowedGameModesFor(data.gameId);
      if (!allowed.has(this.state.gameConfig.gameMode)) {
        this.state.gameConfig.gameMode = getDefaultGameMode(data.gameId);
      }
    });

    /** Host adjusts game config (round count, time limit, match mode). */
    this.onMessage(
      "update_config",
      (
        client,
        data: Partial<{
          roundCount: number;
          practiceRoundEnabled: boolean;
          timeLimitSecs: number;
          matchMode: string;
          gameMode: string;
        }>,
      ) => {
        if (!this._isHost(client)) return;
        if (!this._requirePhase(client, ["lobby"])) return;
        console.log(
          `[GammaRoom] update_config — host=${client.sessionId} roundCount=${data.roundCount ?? "-"} timeLimitSecs=${data.timeLimitSecs ?? "-"} matchMode=${data.matchMode ?? "-"} gameMode=${data.gameMode ?? "-"} practice=${data.practiceRoundEnabled ?? "-"} code=${this.state.roomCode}`,
        );
        // S62: clamp numerics with a finite-integer guard. msgpack carries
        // NaN/strings directly; Math.max/min on a non-number yields NaN, which
        // writes NaN into replicated Schema and breaks every `round <= n`
        // comparison (games end instantly). Reject non-finite values rather
        // than writing a clamped NaN.
        if (data.roundCount !== undefined) {
          const n = clampInt(data.roundCount, 1, 10);
          if (n !== null) this.state.gameConfig.roundCount = n;
        }
        if (data.practiceRoundEnabled !== undefined) {
          this.state.gameConfig.practiceRoundEnabled = !!data.practiceRoundEnabled;
        }
        if (data.timeLimitSecs !== undefined) {
          const n = clampInt(data.timeLimitSecs, 10, 300);
          if (n !== null) this.state.gameConfig.timeLimitSecs = n;
        }
        if (data.matchMode === "ffa" || data.matchMode === "1v1_bracket") {
          this.state.gameConfig.matchMode = data.matchMode;
        }
        // S24: validate gameMode against the *selected* game's allowed modes,
        // not just the global union — e.g. reject "team" while a non-maze game
        // is selected.
        if (data.gameMode !== undefined) {
          const allowed = this._allowedGameModesFor(this.state.selectedGame);
          if (allowed.has(data.gameMode)) {
            this.state.gameConfig.gameMode = data.gameMode;
          }
        }
      },
    );

    /** Host updates lobby setup criteria (location, activity, display). */
    this.onMessage(
      "update_setup",
      (client, data: Partial<{
        locationMode: string;
        activityLevel: string;
        hasSecondaryDisplay: boolean;
        setupStep: number;
      }>) => {
        if (!this._isHost(client)) return;
        if (!this._requirePhase(client, ["lobby"])) return;
        console.log(
          `[GammaRoom] update_setup — host=${client.sessionId} location=${data.locationMode ?? "-"} activity=${data.activityLevel ?? "-"} secondaryDisplay=${data.hasSecondaryDisplay ?? "-"} setupStep=${data.setupStep ?? "-"} code=${this.state.roomCode}`,
        );
        if (data.locationMode === "same" || data.locationMode === "remote") {
          this.state.locationMode = data.locationMode;
        }
        if (data.activityLevel === "none" || data.activityLevel === "some" || data.activityLevel === "full") {
          this.state.activityLevel = data.activityLevel;
        }
        if (data.hasSecondaryDisplay !== undefined) {
          this.state.hasSecondaryDisplay = !!data.hasSecondaryDisplay;
        }
        if (data.setupStep !== undefined) {
          // S62: finite-integer guard before clamping.
          const n = clampInt(data.setupStep, 0, 4);
          if (n !== null) this.state.setupStep = n;
        }
      },
    );

    /** Host presses Start Game. */
    this.onMessage("start_game", (client, _data) => {
      if (!this._isHost(client)) return;
      this._startGame().catch((err) => {
        console.error("[GammaRoom] start_game error:", err);
      });
    });

    /**
     * In-game player input (movement, hide, etc.).
     * Routed to the active game plugin.
     */
    this.onMessage("game_input", (client, data: unknown) => {
      if (!this._requirePlayer(client)) return;
      if (!this._requirePhase(client, ["game_loading", "instructions", "countdown", "in_round", "round_end", "scoreboard"])) return;

      // Mid-round reconnect convention (theme #1): a client that remounted its
      // game component after a refresh asks for the current round's state. The
      // game's `sendRoundStateSync` re-sends the one-shot broadcast it missed.
      // MEDIUM fix: a reconnecting client needs ONE resend; the old code
      // exempted this action from the rate limiter entirely, letting a client
      // spam full round-state resends at websocket speed. Apply a generous
      // per-client minimum interval instead — reconnects still always succeed
      // within a second.
      const input = data as { action?: string } | null;
      if (input?.action === "request_round_state") {
        const now = Date.now();
        const last = this.roundStateLastAt.get(client.sessionId) ?? 0;
        if (now - last >= GammaRoom.ROUND_STATE_MIN_INTERVAL_MS) {
          this.roundStateLastAt.set(client.sessionId, now);
          if (this.game?.sendRoundStateSync) this.game.sendRoundStateSync(client);
        }
        return;
      }

      if (this._isRateLimited(client.sessionId)) return;
      if (this.game) this.game.handleInput(client, data);
    });

    /** Host presses Play Again — advances queue or resets to lobby. */
    this.onMessage("play_again", (client, _data) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "game_over") return;
      console.log(`[GammaRoom] play_again — host=${client.sessionId} code=${this.state.roomCode}`);
      this._advanceOrResetToLobby();
    });

    /** Host aborts the current game and sends everyone back to the lobby. */
    this.onMessage("end_game_to_lobby", (client, _data) => {
      if (!this._isHost(client)) return;
      if (this.state.phase === "lobby") return;
      console.log(`[GammaRoom] end_game_to_lobby — host=${client.sessionId} phase=${this.state.phase} code=${this.state.roomCode}`);
      this._resetToLobby();
    });

    /**
     * Host sets the game queue (playlist).
     * Expects { queue: string[] } — array of game registry IDs.
     * Clears any prior queue/selection and sets queueIndex to 0.
     */
    this.onMessage("set_queue", (client, data: { queue: string[] }) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "lobby") return;
      if (!Array.isArray(data.queue)) return;

      // S19: cap the queue length so an authed host can't push an arbitrarily
      // long array into the replicated gameQueue state.
      const MAX_QUEUE_LENGTH = 50;
      const cappedQueue = data.queue.slice(0, MAX_QUEUE_LENGTH);

      const available = getAvailableGames();
      const validQueue = cappedQueue.filter((item) => available.includes(item));
      if (validQueue.length !== data.queue.length) {
        const invalid = data.queue.filter((item) => !available.includes(item));
        console.warn(`[GammaRoom] set_queue filtered out invalid items: ${invalid.join(", ")}`);
      }

      // Replace the queue
      this.state.gameQueue = new ArraySchema<string>(...validQueue);
      this.state.queueIndex = 0;

      // Auto-select the first game in the queue
      if (validQueue.length > 0) {
        this.state.selectedGame = validQueue[0];
      } else {
        this.state.selectedGame = "";
      }

      console.log(`[GammaRoom] queue set — ${validQueue.length} games, code=${this.state.roomCode}`);
    });

    /**
     * Host clears the queue and goes back to single-game selection.
     */
    this.onMessage("clear_queue", (client, _data) => {
      if (!this._isHost(client)) return;
      if (this.state.phase !== "lobby") return;
      this.state.gameQueue = new ArraySchema<string>();
      this.state.queueIndex = 0;
      this.state.selectedGame = "";
      console.log(`[GammaRoom] queue cleared — code=${this.state.roomCode}`);
    });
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

    // Reset all players' isReady so instructions phase waitForAllReady() works
    for (const p of this.state.players.values()) {
      p.isReady = false;
    }

    // ── OTEL: start game session span + counter ────────────────────
    const playerCount = this.state.players.size;
    GammaRoom.gamesStarted.add(1, {
      gameId: this.state.selectedGame,
      playerCount: playerCount,
    });

    this.gameSessionSpan = tracer.startSpan("game_session", {
      attributes: {
        "gamma.room_code": this.state.roomCode,
        "gamma.game_id": this.state.selectedGame,
        "gamma.player_count": playerCount,
        "gamma.round_count": this.state.gameConfig.roundCount,
        "gamma.time_limit_secs": this.state.gameConfig.timeLimitSecs,
      },
    });

    this.game = new GameClass(this);
    release(); // the game instance is now the source of truth
    const runId = ++this.activeGameRunId;
    this.game.start()
      .then(() => {
        if (runId !== this.activeGameRunId) return;
        // Game completed successfully
        GammaRoom.gamesCompleted.add(1, {
          gameId: this.state.selectedGame,
        });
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
        // HIGH fix: an unhandled game exception used to leave the room wedged
        // in its current phase — no game_over broadcast, play_again unreachable,
        // TVs/phones frozen on a dead game screen. Reset to lobby so the party
        // can recover. _resetToLobby tears down the game instance (clearing its
        // pending timers) and bumps activeGameRunId.
        this.broadcast("error", {
          message: "The game hit an unexpected error and was stopped.",
        });
        this._resetToLobby();
      });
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

      // Reset player game state (keep scores for cumulative tracking)
      for (const p of this.state.players.values()) {
        p.isReady = false;
        p.isEliminated = false;
        p.bracketSeed = -1;
        p.currentMatchOpponentId = "";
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
        try { this.game.teardown(); } catch { /* best-effort */ }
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
      console.log(`[GammaRoom] queue advance — next=${nextGame} (${nextIdx + 1}/${queue.length}), code=${this.state.roomCode}`);
    } else {
      // Queue exhausted or no queue — full reset to lobby
      this._resetToLobby();
    }
  }

  /** Reset the entire room back to lobby state so everyone can play again. */
  private _resetToLobby(): void {
    // Tear down active game
    if (this.game) {
      try { this.game.teardown(); } catch { /* best-effort */ }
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
      p.score = 0;
      p.isReady = false;
      p.isEliminated = false;
      p.bracketSeed = -1;
      p.currentMatchOpponentId = "";
    }

    // Reset room-level game state
    this.state.selectedGame = "";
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
      console.warn(`[GammaRoom] message rejected — non-player sessionId=${client.sessionId}`);
      return null;
    }
    return p;
  }

  /** Reject a message if the room is not in one of the allowed phases. */
  private _requirePhase(client: Client, allowed: string[]): boolean {
    if (!allowed.includes(this.state.phase)) {
      console.warn(
        `[GammaRoom] message rejected — phase="${this.state.phase}" not in [${allowed.join(", ")}] sessionId=${client.sessionId}`,
      );
      return false;
    }
    return true;
  }

  /** Maximum messages per second per client before rate limiting kicks in. */
  private static readonly MAX_MESSAGES_PER_SECOND = 60;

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

  /**
   * Minimum interval (ms) between full-state resends to a GSA-flagged client
   * (HIGH fix). Without a ceiling, one unauthenticated `mark_inapp_browser`
   * message turned any client into a per-tick full-state receiver (~20 Hz of
   * multi-MB serialization + egress). 2 Hz keeps the GSA workaround responsive
   * while bounding the amplification.
   */
  private static readonly GSA_FULL_STATE_MIN_INTERVAL_MS = 500;

  /**
   * Minimum interval (ms) between `request_round_state` resends per client
   * (MEDIUM fix). A reconnecting client needs ONE resend; the old code
   * exempted this action from the rate limiter entirely.
   */
  private static readonly ROUND_STATE_MIN_INTERVAL_MS = 1000;

  /**
   * Maximum number of connected view screens (TV/projector) per room (MEDIUM
   * fix). View-screen joins were previously uncapped, so a raw client could
   * open thousands of live sockets each consuming patch bandwidth on every
   * broadcast.
   */
  private static readonly MAX_VIEW_SCREENS = 4;

  /**
   * Room-code claim TTL (seconds). Long enough that a hard-killed process's
   * stale claim self-expires (bounded, self-healing) while a live room's claim
   * is refreshed periodically (see broadcastPatch) and deleted in onDispose.
   */
  private static readonly ROOM_CODE_TTL_SECONDS = 7 * 24 * 60 * 60;

  /**
   * Serializes LocalPresence room-code claims (MEDIUM fix). LocalPresence has
   * no atomic SET NX EX primitive, so concurrent room creates in one process
   * serialize through this promise chain; RedisPresence uses the raw ioredis
   * client for a true cross-process atomic claim.
   */
  private static _localClaimQueue: Promise<boolean> = Promise.resolve(false);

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
