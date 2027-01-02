<script lang="ts">
  /**
   * client/app/src/App.svelte
   *
   * Unified root component for the Gamma client.
   *
   * Flow:
   *   1. RoleSelectScreen — user picks "Display" or "Player"
   *   2a. Viewer path: auto-creates room as view_screen, shows TV screens
   *   2b. Player path: Landing → Join/Host → room screens
   *
   * Extracted modules (M1):
   *   - lib/roomConnector.ts: session persistence, room wiring, connection flows
   *   - lib/musicManager.ts: viewer background music management
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState, Phase, PlayerState, ClientRole } from "../../shared/types";

  // ── Extracted modules ─────────────────────────────────────────────
  import {
    saveSession,
    loadSession,
    loadLastRoomHint,
    clearSession,
    describeError,
    wireRoom,
    waitForFirstState,
    isFatalJoinError,
    viewerJoinRoom as doViewerJoin,
    onJoin as doJoin,
    onHost as doHost,
    onReconnect as doReconnect,
    saveSavedPlayerName,
    saveSavedPlayerDrawing,
    loadSavedPlayerProfile,
    applySavedPlayerDrawingToRoom,
    isUpdateRequiredError,
    type LeaveReason,
  } from "./lib/roomConnector";
  import { fetchClientConfig, type ClientConfigInfo } from "../../shared/colyseusClient";
  import { buildUpdatePrompt, type ClientUpdatePrompt } from "./lib/clientUpdate";
  import { MusicManager, type TrackId } from "./lib/musicManager";
  import { vibrate, errorHaptic, successHaptic, tapHaptic } from "./lib/haptics";
  import {
    pushBackHandler,
    onJoinLink,
    onAppResume,
    syncSystemBars,
    setPortraitLock,
    nativePlatform,
    isNativeApp,
    copyText,
  } from "./lib/native";
  import { setZoomLock } from "./lib/deviceLockdown";
  import { releaseMicStream } from "./lib/permissions";
  import { inputOutbox } from "./lib/inputOutbox";
  import { prefetchPlayerGame } from "./games/player/registry";
  import { prefetchViewerGame } from "./games/viewer/registry";
  import {
    CLIENT_VERSION,
    isClientUpdateRequired,
    isServerVersionCompatible,
    MIN_SERVER_VERSION,
  } from "../../shared/version";

  // ── Shared components ─────────────────────────────────────────────
  import FloatingBackground from "./components/FloatingBackground.svelte";
  import ThemeToggle from "./components/ThemeToggle.svelte";
  import Modal from "./components/Modal.svelte";
  import ToastHost from "./components/ToastHost.svelte";
  import StatusPanel from "./components/StatusPanel.svelte";
  import { isDark } from "./stores/theme";
  import { showToast } from "./stores/toast";

  // ── Role selection ────────────────────────────────────────────────
  import RoleSelectScreen from "./screens/RoleSelectScreen.svelte";
  import ServerSettingsScreen from "./screens/ServerSettingsScreen.svelte";
  import UpdateRequiredScreen from "./screens/UpdateRequiredScreen.svelte";

  // ── Viewer screens ────────────────────────────────────────────────
  import ViewerJoinCode from "./screens/viewer/JoinCodeScreen.svelte";
  import ViewerLobby from "./screens/viewer/LobbyScreen.svelte";
  import ViewerInstructions from "./screens/viewer/InstructionsScreen.svelte";
  import ViewerCountdown from "./screens/viewer/CountdownScreen.svelte";
  import ViewerGame from "./screens/viewer/GameScreen.svelte";
  import ViewerRoundEnd from "./screens/viewer/RoundEndScreen.svelte";
  import ViewerScoreboard from "./screens/viewer/ScoreboardScreen.svelte";
  import ViewerGameOver from "./screens/viewer/GameOverScreen.svelte";

  // ── Player screens ────────────────────────────────────────────────
  import LandingScreen from "./screens/player/LandingScreen.svelte";
  import HostScreen from "./screens/player/HostScreen.svelte";
  import JoinScreen from "./screens/player/JoinScreen.svelte";
  import PlayerLobby from "./screens/player/LobbyScreen.svelte";
  import PlayerInstructions from "./screens/player/InstructionsScreen.svelte";
  import PlayerCountdown from "./screens/player/CountdownScreen.svelte";
  import PlayerGame from "./screens/player/GameScreen.svelte";
  import PlayerRoundEnd from "./screens/player/RoundEndScreen.svelte";
  import PlayerScoreboard from "./screens/player/ScoreboardScreen.svelte";
  import PlayerGameOver from "./screens/player/GameOverScreen.svelte";
  import Icon from "./components/Icon.svelte";

  // ── App state ─────────────────────────────────────────────────────

  /** UI role: "none" until chosen, then the shared ClientRole (Q7). */
  type Role = "none" | ClientRole;
  type PlayerView = "landing" | "join" | "host" | "room";
  type ViewerView = "join_code" | "room";

  /** RES-09: how long a phone keeps trying to get back in after a drop.
   *  Past the server's 30 s reconnect grace the slot is parked, so a return
   *  by name + device key still works; the first 25 s also try the token.
   *  A TV keeps trying until it is told the room is gone. */
  const PLAYER_RECONNECT_WINDOW_MS = 180_000;
  const VIEWER_RECONNECT_WINDOW_MS = Number.POSITIVE_INFINITY;
  /** Back online / in the foreground while reconnecting: allow at least this long more. */
  const RECONNECT_NUDGE_MS = 30_000;
  /** "Room not found" only ends the reconnect after this many in a row (restart, pod move). */
  const NOT_FOUND_LIMIT = 2;
  /** Fatal errors return to the start screen after this long (C14). */
  const ERROR_AUTO_RETURN_MS = 6_000;

  let role: Role = "none";
  let playerView: PlayerView = "landing";
  let viewerView: ViewerView = "join_code";

  let room: Room<RoomState> | null = null;
  let state: RoomState | null = null;
  let phase: Phase = "lobby";
  let myId: string = "";
  /** Fatal error (overlay). Recoverable problems use inline errors/toasts. */
  let error: string = "";
  let joinError: string = "";
  let hostError: string = "";
  let viewerJoinError: string = "";
  // §14.7: set when the connected server is older than MIN_SERVER_VERSION.
  let serverVersionError: string = "";
  // LAUNCH-04: the reverse — this build is older than the server's
  // MIN_CLIENT_VERSION ("Please update Gamma"). Never shown on a display.
  let updatePrompt: ClientUpdatePrompt | null = null;
  /** GET /api/client-config, once read (minimum version + store links). */
  let clientConfig: ClientConfigInfo | null = null;
  let connecting = false;
  let joinBusy = false;
  let hostBusy = false;
  let leavingVoluntarily = false;
  let showLeaveConfirm = false;
  let reconnecting = false;
  /** "moved": following a room to another server rather than recovering a drop. */
  let reconnectReason: "dropped" | "moved" = "dropped";
  let reconnectAttempt = 0;
  /** RES-09: the device is offline; the reconnect waits for the network. */
  let reconnectOffline = false;
  /** RES-09: reconnecting gave up for now — "Try again" / "Leave", session kept. */
  let reconnectFailed = "";
  let reconnectDeadline = 0;
  let reconnectWake: (() => void) | null = null;
  /** Why the last reconnect stopped for good (room gone, name taken…), if it did. */
  let reconnectFatal: unknown = null;
  let reconnectionToken = "";
  let viewerRoomCode = "";
  let errorReturnTimer: ReturnType<typeof setTimeout> | undefined;
  let viewerTrackOverride: TrackId | null | undefined = undefined;
  let activeTrackAttribution = "";
  let savedPlayerName = "";
  let savedPlayerDrawing = "";
  let cachedPlayerRoomCode = "";
  let joinRoomCodePrefill = "";
  let webJoinHintCode = "";
  // §6.2: advanced server-address settings (native + web dev).
  let showServerSettings = false;
  let cleanupRoomListeners: (() => void) | null = null;
  /** CLI-04: the in-flight join/host/reconnect, cancellable from Back/Leave. */
  let connectionController: AbortController | null = null;

  // ── Music manager ─────────────────────────────────────────────────
  const music = new MusicManager();
  let musicAudio: HTMLAudioElement | null = null;
  const gamesWithViewerMusicOverrides = new Set([
    "registry-26-audio-overlay",
    "registry-44-western-standoff",
    "registry-45-news-broadcast",
  ]);
  const handleMusicInteraction = () => music.onUserInteraction();

  /** §12.3: distinguish "can't reach the server" from room-level errors. */
  function isConnectionError(message: string): boolean {
    return /could not reach|timed out|failed to fetch|networkerror|lost connection|websocket.*(closed|error)/i.test(
      message,
    );
  }

  function refreshSavedPlayerProfile() {
    const savedProfile = loadSavedPlayerProfile();
    savedPlayerName = savedProfile.name;
    savedPlayerDrawing = savedProfile.drawing;
  }

  function rememberSavedPlayerProfile(name: string, drawing: string = savedPlayerDrawing) {
    saveSavedPlayerName(name);
    saveSavedPlayerDrawing(drawing);
    refreshSavedPlayerProfile();
  }

  function rememberActivePlayerSession(roomCode: string, name: string) {
    const normalizedRoomCode = roomCode.toUpperCase();
    saveSavedPlayerName(name);
    refreshSavedPlayerProfile();
    cachedPlayerRoomCode = normalizedRoomCode;
    joinRoomCodePrefill = normalizedRoomCode;
    void saveSession({
      roomCode: normalizedRoomCode,
      name: name.trim(),
      role: "player",
      reconnectionToken: reconnectionToken || undefined,
    });
  }

  function rememberViewerSession(roomCode: string) {
    viewerRoomCode = roomCode.toUpperCase();
    void saveSession({
      roomCode: viewerRoomCode,
      name: "",
      role: "viewer",
      reconnectionToken: reconnectionToken || undefined,
    });
  }

  function maybeApplySavedDrawing(roomToCustomize: Room<RoomState>) {
    if (roomToCustomize.state?.phase !== "lobby") return;
    // A reclaimed slot keeps its icon on the server — don't overwrite it.
    const mine = roomToCustomize.state.players?.get(roomToCustomize.sessionId);
    if (mine?.iconDesign) return;
    applySavedPlayerDrawingToRoom(roomToCustomize);
  }

  // ── Connection lifecycle ──────────────────────────────────────────

  /** Start a new connection attempt, cancelling any previous one. */
  function beginConnection(): AbortSignal {
    connectionController?.abort();
    connectionController = new AbortController();
    return connectionController.signal;
  }

  /** CLI-04: Back / Leave during connect or reconnect really cancels it. */
  function cancelPendingConnection() {
    connectionController?.abort();
    connectionController = null;
    connecting = false;
    reconnecting = false;
    joinBusy = false;
    hostBusy = false;
  }

  /**
   * Wire a freshly joined room and wait for its first real state (CLI-01).
   * Returns false (and leaves the room) when the attempt was cancelled.
   */
  async function attachRoom(r: Room<RoomState>, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) {
      void r.leave(true);
      return false;
    }
    const cleanup = wireRoom(r, {
      onStateChange: (s, p) => { if (room === r) handleRoomState(s, p); },
      onServerMessage: (message) => { if (room === r) showToast(message, "error"); },
      onLeave: (message, reason) => { if (room === r) void handleRoomLeave(message, reason); },
    });
    let first: RoomState;
    try {
      first = await waitForFirstState(r);
    } catch (e) {
      cleanup();
      // RES-07: not consented — mid-game a consented leave deletes the slot
      // and the next attempt is refused ("Game already in progress").
      void r.leave(false);
      throw e;
    }
    if (signal.aborted) {
      cleanup();
      void r.leave(true);
      return false;
    }
    cleanupRoomListeners?.();
    cleanupRoomListeners = cleanup;
    leavingVoluntarily = false;
    // RES-10: number this player's game input, and resend what a dead
    // connection swallowed before this (re)join.
    const me = first.players?.get(r.sessionId);
    if (me) {
      inputOutbox.attach(r, `${first.roomCode}|${me.name.trim().toLowerCase()}`);
      inputOutbox.resume(r);
    }
    room = r;
    myId = r.sessionId;
    reconnectionToken = r.reconnectionToken ?? "";
    error = "";
    reconnectFailed = "";
    handleRoomState(first, first.phase);
    return true;
  }

  function cleanupConnectedRoom() {
    leavingVoluntarily = true;
    cancelPendingConnection();
    cleanupRoomListeners?.();
    cleanupRoomListeners = null;
    void room?.leave();
    room = null;
    state = null;
    phase = "lobby";
    myId = "";
    error = "";
    serverVersionError = "";
    showLeaveConfirm = false;
    joinError = "";
    hostError = "";
    viewerJoinError = "";
    reconnectionToken = "";
    inputOutbox.reset();
    music.cleanup();
    viewerTrackOverride = null;
  }

  function resetToPlayerLanding(options?: { clearSession?: boolean; clearCachedRoomCode?: boolean }) {
    cleanupConnectedRoom();
    role = "player";
    playerView = "landing";
    viewerView = "join_code";
    refreshSavedPlayerProfile();

    if (options?.clearSession !== false) {
      void clearSession();
    }
    if (options?.clearCachedRoomCode !== false) {
      cachedPlayerRoomCode = "";
      joinRoomCodePrefill = "";
    }
  }

  function onViewerMusicTrackChange(event: CustomEvent<{ trackId: TrackId | null }>) {
    viewerTrackOverride = event.detail.trackId;
  }

  // ── Role selection handlers ───────────────────────────────────────

  function selectViewer() {
    role = "viewer";
    viewerView = "join_code";
    viewerJoinError = "";
  }

  function selectPlayer() {
    if (webViewerOnly) {
      selectViewer();
      return;
    }
    refreshSavedPlayerProfile();
    role = "player";
    playerView = "landing";
  }

  /**
   * Shared onStateChange handler. Stores the room state and enforces the
   * §14.7 app↔server version handshake: if the server is older than this
   * app build's minimum, surface a readable error instead of a confusing
   * join failure.
   */
  function handleRoomState(s: RoomState, p: string) {
    state = s;
    phase = p as Phase;
    if (!isServerVersionCompatible(s.serverVersion)) {
      serverVersionError =
        `This app requires a newer game server. ` +
        `The server you connected to is running v${s.serverVersion || "unknown"}, ` +
        `but this app build requires v${MIN_SERVER_VERSION} or newer. ` +
        `Please update the game server.`;
    }
  }

  // ── App update required (LAUNCH-04) ──────────────────────────────

  /** "Please update Gamma": store button in the app, Reload on the web. */
  function showUpdatePrompt() {
    if (role === "viewer") return; // displays are never version-checked
    updatePrompt = buildUpdatePrompt(nativePlatform, clientConfig, CLIENT_VERSION);
    // Fresh store links (the server may have changed since start-up).
    void fetchClientConfig().then((cfg) => {
      if (!cfg) return;
      clientConfig = cfg;
      if (updatePrompt) updatePrompt = buildUpdatePrompt(nativePlatform, cfg, CLIENT_VERSION);
    });
  }

  /** "Not now". After a refused rejoin the session is kept, so the player
   *  can get back into the room once the app is updated. */
  function dismissUpdatePrompt() {
    updatePrompt = null;
    if (!room && role === "player" && playerView === "room") {
      resetToPlayerLanding({ clearSession: false, clearCachedRoomCode: false });
    }
  }

  /** On start-up: check minimum client version and optional TV-only web mode. */
  async function checkClientVersionAtStart() {
    const cfg = await fetchClientConfig();
    if (!cfg) return;
    clientConfig = cfg;
    if (!isNativeApp && cfg.webViewerOnly === true) {
      if (role !== "viewer" && !inRoom) {
        cancelPendingConnection();
        error = "";
        joinError = "";
        hostError = "";
        role = "viewer";
        viewerView = "join_code";
      }
      return;
    }
    // Already in a room: the server let this build in, so don't cover it.
    if (!updatePrompt && !room && isClientUpdateRequired(cfg.minClientVersion)) showUpdatePrompt();
  }

  // ── Viewer flow ───────────────────────────────────────────────────

  async function viewerJoinRoom(roomCode: string) {
    const signal = beginConnection();
    const code = roomCode.trim().toUpperCase();
    connecting = true;
    error = "";
    viewerJoinError = "";
    try {
      const r = await doViewerJoin(code, signal);
      if (!(await attachRoom(r, signal))) return;
      viewerView = "room";
      rememberViewerSession(code);
    } catch (e) {
      if (signal.aborted) return;
      viewerJoinError = describeError(e);
      viewerView = "join_code";
      void clearSession();
    } finally {
      if (!signal.aborted) connecting = false;
    }
  }

  // ── Player flow ───────────────────────────────────────────────────

  async function onJoin(roomCode: string, name: string): Promise<boolean> {
    const signal = beginConnection();
    joinError = "";
    error = "";
    joinBusy = true;
    const trimmedName = name.trim();
    const code = roomCode.toUpperCase();
    try {
      const r = await doJoin(code, trimmedName, signal);
      if (!(await attachRoom(r, signal))) return false;
      playerView = "room";
      rememberActivePlayerSession(code, trimmedName);
      maybeApplySavedDrawing(r);
      successHaptic();
      return true;
    } catch (e) {
      if (!signal.aborted) {
        if (isUpdateRequiredError(e)) showUpdatePrompt();
        else joinError = describeError(e);
        errorHaptic();
      }
      return false;
    } finally {
      if (!signal.aborted) joinBusy = false;
    }
  }

  let hostTurnstileResetNonce = 0;

  async function onHost(name: string, turnstileToken?: string) {
    const signal = beginConnection();
    error = "";
    hostError = "";
    hostBusy = true;
    const trimmedName = name.trim();
    try {
      const r = await doHost(trimmedName, signal, turnstileToken);
      if (!(await attachRoom(r, signal))) return;
      playerView = "room";
      joinError = "";
      rememberSavedPlayerProfile(trimmedName);
      // CLI-01: state is real now, so the host's session is actually saved.
      rememberActivePlayerSession(r.state.roomCode, trimmedName);
      maybeApplySavedDrawing(r);
      successHaptic();
    } catch (e) {
      // CLI-24: stay on the host screen with the reason, instead of bouncing.
      // 4014 / 4015 / 4016 stay on HostScreen; always reset Turnstile since
      // tokens are single-use.
      if (!signal.aborted) {
        hostTurnstileResetNonce += 1;
        if (isUpdateRequiredError(e)) showUpdatePrompt();
        else hostError = describeError(e);
        errorHaptic();
      }
    } finally {
      if (!signal.aborted) hostBusy = false;
    }
  }

  /** Reconnection token first (same session, CLI-03), then name + device key. */
  async function connectPlayer(code: string, name: string, token: string, signal: AbortSignal) {
    if (token) {
      try {
        return await doReconnect(token, signal);
      } catch (e) {
        if (signal.aborted) throw e;
      }
    }
    return doJoin(code, name, signal);
  }

  async function rejoinSavedPlayerSession(token = "") {
    const code = cachedPlayerRoomCode;
    const name = savedPlayerName;
    if (!code || !name) {
      playerView = "join";
      return;
    }
    const signal = beginConnection();
    role = "player";
    connecting = true;
    playerView = "landing";
    joinError = "";
    try {
      const r = await connectPlayer(code, name, token, signal);
      if (!(await attachRoom(r, signal))) return;
      playerView = "room";
      rememberActivePlayerSession(code, name);
    } catch (e) {
      if (signal.aborted) return;
      if (isUpdateRequiredError(e)) {
        // Keep the session: once the app is updated it can still get back in.
        showUpdatePrompt();
        return;
      }
      // CLI-24: say why, on the join screen, with the code ready to retry.
      void clearSession();
      cachedPlayerRoomCode = "";
      joinRoomCodePrefill = code;
      joinError = `Couldn't rejoin ${code}: ${describeError(e)}`;
      playerView = "join";
    } finally {
      if (!signal.aborted) connecting = false;
    }
  }

  function resetToRoleSelect() {
    reconnectFailed = "";
    cleanupConnectedRoom();
    role = webViewerOnly ? "viewer" : "none";
    playerView = "landing";
    viewerView = "join_code";
    void clearSession();
    cachedPlayerRoomCode = "";
    joinRoomCodePrefill = "";
    viewerRoomCode = "";
    refreshSavedPlayerProfile();
  }

  function showFatalError(message: string) {
    errorHaptic();
    cancelPendingConnection();
    cleanupRoomListeners?.();
    cleanupRoomListeners = null;
    room = null;
    error = message;
  }

  /**
   * The room connection ended without us asking. Kicks and "opened
   * elsewhere" are final; anything else is a network drop, so keep trying
   * to get back in (CLI-03) — first with the reconnection token, then by
   * name + device key, with backoff — for most of the server's grace window.
   */
  async function handleRoomLeave(message: string, reason: LeaveReason) {
    if (leavingVoluntarily) return;
    cleanupRoomListeners?.();
    cleanupRoomListeners = null;
    const previous = room;
    room = null;

    if (reason === "moved") {
      // The server is shutting down and has already moved the room to another
      // server under the same code: drop the old connection and rejoin there.
      void previous?.leave(true);
      await recoverConnection("moved", message);
      return;
    }

    if (reason !== "dropped") {
      // CLI-24: clear the session right away so a refresh doesn't rejoin.
      void clearSession();
      cachedPlayerRoomCode = "";
      joinRoomCodePrefill = "";
      viewerRoomCode = "";
      showFatalError(message);
      return;
    }

    await recoverConnection("dropped", message);
  }

  /**
   * Run the reconnect loop and settle the outcome: back in, a definite end
   * (room gone, kicked, name taken) on the error panel, or "Couldn't get back
   * in" with Try again / Leave — keeping the session and room code (RES-09).
   */
  async function recoverConnection(reason: "dropped" | "moved", message = "") {
    reconnectFailed = "";
    if (reason === "moved") {
      const recovered = await runReconnectLoop("moved");
      if (recovered && message) showToast(message, "info", 7000);
      if (!recovered && !leavingVoluntarily && !error) {
        if (isUpdateRequiredError(reconnectFatal)) showUpdatePrompt();
        else if (reconnectFatal) showFatalError("The game server restarted and we couldn't get you back into the room.");
        else reconnectFailed = "The game server restarted and we couldn't get you back into the room yet.";
      }
      return;
    }
    const recovered = await runReconnectLoop();
    if (!recovered && !leavingVoluntarily && !error) {
      if (isUpdateRequiredError(reconnectFatal)) showUpdatePrompt();
      else if (reconnectFatal) showFatalError(describeReconnectEnd(reconnectFatal));
      else reconnectFailed = message ? `${message} We couldn't get you back in yet.` : "We couldn't get you back in yet.";
    }
  }

  function describeReconnectEnd(e: unknown): string {
    if (isRoomNotFound(e)) return "This room has closed. The game may have ended, or the server restarted.";
    return describeError(e);
  }

  function isRoomNotFound(e: unknown): boolean {
    return /not found/i.test(describeError(e));
  }

  function isOffline(): boolean {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  /** Wait `ms`, or less if aborted or nudged (back online / foreground). */
  function waitOrWake(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (reconnectWake === done) reconnectWake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      reconnectWake = done;
    });
  }

  /** RES-09: the network or the app came back: retry now, with more time. */
  function nudgeReconnect() {
    reconnectDeadline = Math.max(reconnectDeadline, Date.now() + RECONNECT_NUDGE_MS);
    reconnectWake?.();
  }

  /** "Try again" on the Couldn't-get-back-in panel (also on resume / back online). */
  function retryReconnect() {
    if (reconnecting || error) return;
    void recoverConnection("dropped");
  }

  /**
   * Get back into the room: after a drop (token first, then name + device
   * key), or after the room moved to another server ("moved": by code only —
   * the token belongs to the old server's copy of the room). RES-09: waits
   * for the network while offline, retries at once when nudged, and treats
   * "room not found" as final only when it repeats.
   */
  async function runReconnectLoop(reason: "dropped" | "moved" = "dropped"): Promise<boolean> {
    const isPlayer = role === "player";
    const canRejoin = isPlayer
      ? Boolean(cachedPlayerRoomCode && savedPlayerName)
      : role === "viewer" && Boolean(viewerRoomCode);
    if (!canRejoin) return false;

    const signal = beginConnection();
    const token = reason === "moved" ? "" : reconnectionToken;
    const startedAt = Date.now();
    reconnectDeadline = startedAt + (isPlayer ? PLAYER_RECONNECT_WINDOW_MS : VIEWER_RECONNECT_WINDOW_MS);
    reconnecting = true;
    reconnectReason = reason;
    reconnectAttempt = 0;
    reconnectFatal = null;
    let notFoundInARow = 0;
    try {
      while (!signal.aborted && Date.now() < reconnectDeadline) {
        if (isOffline()) {
          reconnectOffline = true;
          await waitOrWake(5000, signal);
          continue;
        }
        reconnectOffline = false;
        reconnectAttempt += 1;
        try {
          const r = isPlayer
            ? await connectPlayer(cachedPlayerRoomCode, savedPlayerName, reconnectAttempt <= 2 ? token : "", signal)
            : await doViewerJoin(viewerRoomCode, signal);
          if (!(await attachRoom(r, signal))) return false;
          if (isPlayer) rememberActivePlayerSession(cachedPlayerRoomCode, savedPlayerName);
          else rememberViewerSession(viewerRoomCode);
          if (reason === "dropped") showToast("Reconnected", "success", 2500);
          return true;
        } catch (e) {
          if (signal.aborted) return false;
          // LAUNCH-04: this build is too old for the server — no retry helps.
          if (isUpdateRequiredError(e)) {
            reconnectFatal = e;
            return false;
          }
          // A moving room is briefly in neither place, and a restarting
          // server briefly knows no rooms: "not found" is only final once it
          // repeats (and, for a move, after a few seconds to appear).
          const settling = reason === "moved" && Date.now() - startedAt < 6000;
          if (isFatalJoinError(e) && !settling) {
            notFoundInARow = isRoomNotFound(e) ? notFoundInARow + 1 : NOT_FOUND_LIMIT;
            if (notFoundInARow >= NOT_FOUND_LIMIT) {
              reconnectFatal = e;
              return false;
            }
          } else {
            notFoundInARow = 0;
          }
          await waitOrWake(Math.min((reason === "moved" ? 400 : 1000) * reconnectAttempt, 5000), signal);
        }
      }
      return false;
    } finally {
      reconnecting = false;
      reconnectOffline = false;
    }
  }

  function endGameToLobby() {
    if (!room) return;
    room.send("end_game_to_lobby", {});
    showLeaveConfirm = false;
  }

  /** `?join=CODE` deep link (TV lobby QR code) → player join, code filled in. */
  function readJoinDeepLink(): string {
    try {
      const params = new URLSearchParams(window.location.search);
      const raw = (params.get("join") ?? "").replace(/[^a-z0-9]/gi, "").toUpperCase();
      if (params.has("join")) {
        params.delete("join");
        const query = params.toString();
        history.replaceState(history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
      }
      return raw.length >= 4 && raw.length <= 8 ? raw : "";
    } catch {
      return "";
    }
  }

  // ── Native shell (lib/native.ts — all no-ops on the web) ─────────

  /**
   * Android back button, after any open dialog has had its turn: step back
   * through the app's own screens. In a room it asks before leaving; on the
   * start screen it falls through and the app is minimised.
   */
  function handleAppBack(): boolean {
    if (showServerSettings) { showServerSettings = false; return true; }
    if (updatePrompt && role !== "viewer") { dismissUpdatePrompt(); return true; }
    if (showLeaveConfirm) { showLeaveConfirm = false; return true; }
    if (serverVersionError || error || reconnectFailed) { resetToRoleSelect(); return true; }
    if (reconnecting) return true; // the panel's own "Give up" button decides
    if (role === "player") {
      if (inRoom) { showLeaveConfirm = true; return true; }
      if (connecting) { resetToPlayerLanding(); return true; }
      if (playerView === "join" || playerView === "host") {
        cancelPendingConnection();
        playerView = "landing";
        joinError = "";
        hostError = "";
        return true;
      }
      resetToRoleSelect();
      return true;
    }
    if (role === "viewer") {
      if (inViewerRoom) { showLeaveConfirm = true; return true; }
      if (webViewerOnly) return false;
      resetToRoleSelect();
      return true;
    }
    return false;
  }

  /** The app was opened from a join link (QR code, invite, gammaparty://). */
  function handleJoinLink(code: string) {
    if (state?.roomCode?.toUpperCase() === code && (inRoom || reconnecting)) return;
    if (inRoom || reconnecting) {
      showToast(`Leave room ${state?.roomCode ?? ""} first, then join ${code}.`, "info");
      return;
    }
    cancelPendingConnection();
    error = "";
    joinError = "";
    if (webViewerOnly) {
      webJoinHintCode = code;
      role = "viewer";
      viewerView = "join_code";
      return;
    }
    role = "player";
    playerView = "join";
    joinRoomCodePrefill = code;
  }

  /**
   * Back from the background: if the OS closed the socket while the app was
   * suspended and no close event has reached us yet, start the reconnect flow
   * now instead of waiting for the next message to fail.
   */
  function handleAppResume() {
    if (leavingVoluntarily) return;
    // RES-09: mid-reconnect, retry now instead of finishing a long backoff
    // (and don't let time spent asleep use up the window).
    if (reconnecting) { nudgeReconnect(); return; }
    if (reconnectFailed) { retryReconnect(); return; }
    if (!room) return;
    if (room.connection && !room.connection.isOpen) {
      void handleRoomLeave("Connection lost.", "dropped");
    }
  }

  // ── Browser back-swipe guard (web) ────────────────────────────────
  // On Android/Chrome, an OS-level edge swipe fires `popstate` even when DOM
  // touch events are bypassed. Keep a sentinel history entry while in a room
  // so accidental edge swipes cannot eject a player mid-lobby or mid-game.
  let historyGuardArmed = false;

  function armHistoryGuard(): void {
    if (isNativeApp || historyGuardArmed || typeof window === "undefined") return;
    try {
      history.pushState({ gammaGuard: true }, "");
      historyGuardArmed = true;
    } catch {
      // Ignore restricted history contexts.
    }
  }

  function handleBrowserPopState(): void {
    if (isNativeApp) return;
    if (inRoom || reconnecting) {
      historyGuardArmed = false;
      armHistoryGuard();
      if (phase !== "lobby") {
        showToast("Use the Leave button to exit the room.", "info", 2000);
      }
      return;
    }
    historyGuardArmed = false;
    if (role !== null || showServerSettings || error || reconnectFailed || serverVersionError) {
      handleAppBack();
      if (role !== null) armHistoryGuard();
    }
  }

  async function copyRoomCode(): Promise<void> {
    const code = state?.roomCode;
    if (!code) return;
    tapHaptic();
    const ok = await copyText(code);
    showToast(ok ? `Room code ${code} copied` : `Room code: ${code}`, ok ? "success" : "info", 2200);
  }

  const releaseBackHandler = pushBackHandler(handleAppBack);
  const releaseJoinLinks = onJoinLink(handleJoinLink);
  const releaseResume = onAppResume(handleAppResume);

  onMount(async () => {
    music.bind(musicAudio);

    window.addEventListener("pointerdown", handleMusicInteraction);
    window.addEventListener("keydown", handleMusicInteraction);
    window.addEventListener("touchstart", handleMusicInteraction, { passive: true });
    // RES-09: back online is as good a moment to retry as back in the foreground.
    window.addEventListener("online", handleAppResume);
    window.addEventListener("popstate", handleBrowserPopState);

    refreshSavedPlayerProfile();

    const deepLinkCode = readJoinDeepLink();
    if (!isNativeApp && deepLinkCode) {
      webJoinHintCode = deepLinkCode;
    }
    const saved = await loadSession();
    if (saved?.role === "player" && saved.roomCode && saved.name && (!deepLinkCode || deepLinkCode === saved.roomCode.toUpperCase())) {
      cachedPlayerRoomCode = saved.roomCode.toUpperCase();
      joinRoomCodePrefill = cachedPlayerRoomCode;
      rememberSavedPlayerProfile(saved.name);
      void rejoinSavedPlayerSession(saved.reconnectionToken ?? "");
    } else if (deepLinkCode) {
      role = "player";
      playerView = "join";
      joinRoomCodePrefill = deepLinkCode;
    } else if (saved?.role === "viewer" && saved.roomCode) {
      role = "viewer";
      // C17: set connecting before the (async) join so the first viewer render
      // shows "Connecting…" instead of flashing the manual join form.
      connecting = true;
      void viewerJoinRoom(saved.roomCode);
    } else if (!saved) {
      // RES-08: the tab was closed (sessionStorage gone) — offer "Back to CODE".
      const hint = loadLastRoomHint();
      if (hint) {
        cachedPlayerRoomCode = hint.roomCode.toUpperCase();
        joinRoomCodePrefill = cachedPlayerRoomCode;
        rememberSavedPlayerProfile(hint.name);
      }
    }
    // LAUNCH-04: tell an outdated build to update before anyone tries to join.
    void checkClientVersionAtStart();
  });

  onDestroy(() => {
    releaseBackHandler();
    releaseJoinLinks();
    releaseResume();
    clearTimeout(tvChromeTimer);
    window.removeEventListener("pointerdown", handleMusicInteraction);
    window.removeEventListener("keydown", handleMusicInteraction);
    window.removeEventListener("touchstart", handleMusicInteraction);
    window.removeEventListener("online", handleAppResume);
    window.removeEventListener("popstate", handleBrowserPopState);
    clearTimeout(errorReturnTimer);
    music.cleanup();
    leavingVoluntarily = true;
    connectionController?.abort();
    cleanupRoomListeners?.();
    void room?.leave();
  });

  // ── Derived state ─────────────────────────────────────────────────

  $: me = state?.players?.get(myId) as PlayerState | undefined;
  $: typedRoom = room as Room<RoomState>;
  $: typedState = state as RoomState;
  $: sortedPlayers = state
    ? [...state.players.values()].sort((a, b) => b.score - a.score)
    : [];
  $: isPlayerHost = role === "player" && !!me && me.id === state?.hostSessionId;

  // Say so when the host role moves while everyone is in the room: a host who
  // dropped out hands it on, and the room's owner gets it back on return.
  // The first host seen on each joined room is just noted.
  // Compared by name: a host who takes their slot back under a new session
  // id is still the same host.
  let hostSeen: { room: Room<RoomState> | null; name: string } = { room: null, name: "" };
  $: noteHostChange(room, state?.hostSessionId ? (state.players?.get(state.hostSessionId)?.name ?? "") : "");
  function noteHostChange(r: Room<RoomState> | null, hostName: string) {
    if (role !== "player" || !r || !hostName) return;
    if (hostSeen.room !== r) {
      hostSeen = { room: r, name: hostName };
      return;
    }
    if (hostSeen.name === hostName) return;
    hostSeen = { room: r, name: hostName };
    if (state?.hostSessionId === myId) showToast("You're the host now.", "info", 3500);
    else showToast(`${hostName} is the host now.`, "info", 3500);
  }
  $: webViewerOnly = !isNativeApp && clientConfig?.webViewerOnly === true;
  $: showHostEndToLobby = isPlayerHost && phase !== "lobby";
  $: inRoom = !!room && !!state && !error && !reconnecting && !reconnectFailed;
  $: inViewerRoom = role === "viewer" && viewerView === "room" && inRoom;
  $: if (!isNativeApp && (inRoom || reconnecting || role !== null)) {
    armHistoryGuard();
  }

  $: if (viewerTrackOverride !== undefined && !gamesWithViewerMusicOverrides.has(state?.selectedGame ?? "")) {
    viewerTrackOverride = undefined;
  }

  // C14: fatal errors return to the start screen automatically. Clearing
  // `error` (Back to Start) cancels the pending return.
  $: {
    clearTimeout(errorReturnTimer);
    if (error) {
      errorReturnTimer = setTimeout(() => { if (error) resetToRoleSelect(); }, ERROR_AUTO_RETURN_MS);
    }
  }

  // Keep viewer music in sync with room phase + selected game. CLI-21: on an
  // error / non-viewer screen the track is dropped entirely (not just
  // paused), so a later tap can't resume stale music.
  //
  // CLI-27: every server patch reassigns `state`, so the decision is reduced
  // to a primitive key first — Svelte skips reactive blocks whose string
  // inputs didn't change, so music only re-syncs on real transitions.
  let musicStopped = true;
  $: selectedGameId = state?.selectedGame ?? "";
  $: musicKey =
    role === "viewer" && state && !connecting && !reconnecting && !error
      ? `play|${phase}|${selectedGameId}|${viewerTrackOverride ?? ""}`
      : reconnecting ? "pause" : "stop";
  $: applyMusic(musicKey);

  function applyMusic(key: string): void {
    if (key.startsWith("play|")) {
      musicStopped = false;
      void music.sync(role, phase, selectedGameId, viewerTrackOverride, connecting, error, true);
    } else if (key === "pause") {
      music.pause();
    } else if (!musicStopped) {
      musicStopped = true;
      music.cleanup();
    }
  }

  $: activeTrackAttribution = musicKey.startsWith("play|")
    ? music.getAttribution(role, phase, selectedGameId, viewerTrackOverride)
    : "";

  $: showViewerAttributionBanner = inViewerRoom && !!activeTrackAttribution;

  // Viewer room mode: lock to viewport height to prevent TV scrolling.
  // Players in a room get a top strip so the fixed chrome buttons never sit
  // over phone HUDs (detection meter, timers, game controls).
  // Everything before a room (role select, landing, join, host, status panels)
  // is a fixed page too: no document scroll on the start screens.
  $: appRootClass = inViewerRoom || !inRoom
    ? "h-[100dvh] overflow-hidden flex flex-col bg-app-base text-app-primary safe-area-x"
    : `min-h-[100dvh] flex flex-col bg-app-base text-app-primary safe-area-x ${
        role === "player" && inRoom ? "pt-[calc(env(safe-area-inset-top)+4rem)]" : ""
      }`;

  // Show floating background on pre-game screens only (not during active games)
  const gamePhases: Phase[] = ["instructions", "countdown", "in_round", "round_end", "scoreboard", "game_over", "game_loading"];
  $: showBackground = !inRoom || !gamePhases.includes(phase);

  // CLI-08/09: download the selected game's chunk while instructions show.
  $: prefetchKey = inRoom && selectedGameId && (phase === "game_loading" || phase === "instructions" || phase === "countdown")
    ? `${role}|${selectedGameId}` : "";
  $: if (prefetchKey) {
    if (role === "viewer") prefetchViewerGame(selectedGameId);
    else prefetchPlayerGame(selectedGameId);
  }

  // Native: status-bar icons follow the app theme; phone controllers stay
  // in portrait (tilt games read the sensors, not the screen rotation).
  $: syncSystemBars($isDark);
  $: setPortraitLock(role === "player");

  // CLI-19: pinch-zoom is blocked only while a phone is actually playing.
  $: setZoomLock(role === "player" && inRoom && (phase === "countdown" || phase === "in_round"));

  // CLI-13 + mic continuity: keep a cached mic stream alive across rounds of a
  // mic game (so the browser never re-prompts mid-stage), and release it as
  // soon as the player is back in the lobby, on game_over, or out of a room.
  $: if (!inRoom || phase === "lobby" || phase === "game_over") {
    releaseMicStream();
  }

  // On a TV the floating chrome (room badge, theme, disconnect) sat on top of
  // the game — over the map corner, the timer and every game's top-left
  // title. Nobody is at a TV's controls mid-round, so the chrome fades out as
  // a round starts and only comes back, for a few idle seconds, on mouse/
  // remote/keyboard input.
  const TV_CHROME_IDLE_MS = 3000;
  let tvChromeIdle = false;
  let tvChromeTimer: ReturnType<typeof setTimeout> | undefined;
  $: tvChromeAutoHide = inViewerRoom && phase === "in_round";
  $: if (tvChromeAutoHide) hideTvChrome();
  else resetTvChrome();
  function hideTvChrome() {
    clearTimeout(tvChromeTimer);
    tvChromeIdle = true;
  }
  function wakeTvChrome() {
    tvChromeIdle = false;
    clearTimeout(tvChromeTimer);
    if (tvChromeAutoHide) tvChromeTimer = setTimeout(() => (tvChromeIdle = true), TV_CHROME_IDLE_MS);
  }
  function resetTvChrome() {
    clearTimeout(tvChromeTimer);
    tvChromeIdle = false;
  }

  // §12.6: subtle haptics on round start/end (native + web vibrate). A single
  // tap when a round begins, a triple tap when it ends. Fires only on phase
  // transitions, so reconnects that restore an in-progress phase are silent.
  let prevHapticPhase: Phase = "lobby";
  $: {
    if (phase !== prevHapticPhase) {
      if (phase === "in_round") void vibrate([30]);
      else if (phase === "round_end") void vibrate([30, 30, 30]);
      prevHapticPhase = phase;
    }
  }

</script>

<!-- ═══════════════════════════════════════════════════════════════════ -->
<!-- Template                                                           -->
<!-- ═══════════════════════════════════════════════════════════════════ -->

<svelte:window
  on:pointermove={() => tvChromeAutoHide && wakeTvChrome()}
  on:keydown={() => tvChromeAutoHide && wakeTvChrome()}
/>

<div data-testid="app-root" class={appRootClass}>

  <audio bind:this={musicAudio} preload="auto" on:ended={() => music.onMusicEnded(role, phase, state?.selectedGame ?? "", viewerTrackOverride)} />

  {#if showBackground}
    <FloatingBackground dark={$isDark} />
  {/if}

  <!-- ── App chrome (UI-09) ─────────────────────────────────────────
       44px controls, safe-area aware. The theme toggle is ALWAYS visible,
       including in-game, so nobody is stuck in a theme that doesn't suit
       the room's lighting. -->
  {#if inRoom && role === "player"}
    <!-- Behind the phone's floating buttons: scrolled content passes under
         a solid strip that fades out, instead of showing between buttons. -->
    <div class="phone-chrome-scrim" aria-hidden="true"></div>
  {/if}
  <div class="app-chrome app-chrome-left" class:chrome-hidden={tvChromeIdle}>
    {#if inRoom && role === "player"}
      <button type="button" class="icon-btn icon-btn-danger" aria-label="Leave room" title="Leave room" on:click={() => (showLeaveConfirm = true)} data-testid="leave-room-btn">
        <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path fill-rule="evenodd" d="M3 4.25A2.25 2.25 0 0 1 5.25 2h5.5A2.25 2.25 0 0 1 13 4.25v2a.75.75 0 0 1-1.5 0v-2a.75.75 0 0 0-.75-.75h-5.5a.75.75 0 0 0-.75.75v11.5c0 .414.336.75.75.75h5.5a.75.75 0 0 0 .75-.75v-2a.75.75 0 0 1 1.5 0v2A2.25 2.25 0 0 1 10.75 18h-5.5A2.25 2.25 0 0 1 3 15.75V4.25Z" clip-rule="evenodd"/><path fill-rule="evenodd" d="M6 10a.75.75 0 0 1 .75-.75h9.546l-1.048-.943a.75.75 0 1 1 1.004-1.114l2.5 2.25a.75.75 0 0 1 0 1.114l-2.5 2.25a.75.75 0 1 1-1.004-1.114l1.048-.943H6.75A.75.75 0 0 1 6 10Z" clip-rule="evenodd"/></svg>
      </button>
      {#if state?.roomCode}
        <button
          type="button"
          class="chip chip-room chip-room-btn"
          aria-label={`Copy room code ${state.roomCode}`}
          title="Tap to copy room code"
          on:click={copyRoomCode}
          data-testid="player-room-code-btn"
        >
          <span class="eyebrow !text-[10px]">Room</span>
          <span class="wordmark text-lg tracking-[0.18em] text-app-primary" data-testid="player-room-code-chip">{state.roomCode}</span>
          <svg viewBox="0 0 20 20" fill="currentColor" class="h-3.5 w-3.5 text-app-muted" aria-hidden="true"><path d="M7 3.5A1.5 1.5 0 0 1 8.5 2h3.879a1.5 1.5 0 0 1 1.06.44l3.122 3.12A1.5 1.5 0 0 1 17 6.622V12.5a1.5 1.5 0 0 1-1.5 1.5h-1v-3.379a3 3 0 0 0-.879-2.121L10.5 5.379A3 3 0 0 0 8.379 4.5H7v-1Z"/><path d="M4.5 6A1.5 1.5 0 0 0 3 7.5v9A1.5 1.5 0 0 0 4.5 18h7a1.5 1.5 0 0 0 1.5-1.5v-5.879a1.5 1.5 0 0 0-.44-1.06L9.44 6.439A1.5 1.5 0 0 0 8.378 6H4.5Z"/></svg>
        </button>
      {/if}
    {:else if inViewerRoom && state}
      <div class="room-badge panel" data-testid="viewer-room-badge">
        <span class="eyebrow">Room</span>
        <span class="wordmark room-badge-code" data-testid="persistent-room-code">{state.roomCode}</span>
      </div>
    {:else if role === "player" && playerView === "landing" && !connecting && !error}
      <button type="button" class="icon-btn" aria-label="Change role" title="Change role" on:click={resetToRoleSelect} data-testid="change-role-btn">
        <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path fill-rule="evenodd" d="M12.79 5.23a.75.75 0 0 1-.02 1.06L8.83 10l3.94 3.71a.75.75 0 1 1-1.04 1.08l-4.5-4.25a.75.75 0 0 1 0-1.08l4.5-4.25a.75.75 0 0 1 1.06.02Z" clip-rule="evenodd"/></svg>
      </button>
    {/if}
  </div>

  <div class="app-chrome app-chrome-right" class:chrome-hidden={tvChromeIdle}>
    <ThemeToggle />
    {#if inViewerRoom}
      <button type="button" class="icon-btn icon-btn-danger" aria-label="Disconnect this display" title="Disconnect display" on:click={() => (showLeaveConfirm = true)} data-testid="leave-room-btn">
        <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" /></svg>
      </button>
    {/if}
  </div>

  <!-- ── Leave confirmation (CLI-11: accessible dialog) ─────────── -->
  {#if showLeaveConfirm}
    <Modal
      title={role === "viewer" ? "Disconnect this display?" : "Leave room?"}
      description={showHostEndToLobby
        ? "You can leave on your own, or end the current game and send everyone back to the lobby."
        : role === "viewer"
          ? "Players stay in the room. You can reconnect this screen with the same code."
          : "You'll be disconnected and sent back to the start screen."}
      testId="leave-dialog"
      on:close={() => (showLeaveConfirm = false)}
    >
      <svelte:fragment slot="actions">
        <button type="button" class="btn btn-secondary" data-autofocus on:click={() => (showLeaveConfirm = false)}>Stay</button>
        {#if showHostEndToLobby}
          <button type="button" class="btn btn-warning" on:click={endGameToLobby} data-testid="end-game-btn">End game for everyone</button>
        {/if}
        <button type="button" class="btn btn-danger" on:click={() => { showLeaveConfirm = false; resetToRoleSelect(); }} data-testid="confirm-leave-btn">
          {role === "viewer" ? "Disconnect" : "Leave"}
        </button>
      </svelte:fragment>
    </Modal>
  {/if}

  <!-- ── This app build is too old for the server (LAUNCH-04) ──────── -->
  {#if updatePrompt && role !== "viewer"}
    <UpdateRequiredScreen prompt={updatePrompt} on:dismiss={dismissUpdatePrompt} />

  <!-- ── Server version mismatch (14.7) ────────────────────────────── -->
  {:else if serverVersionError}
    <StatusPanel tone="error" title="Server out of date" message={serverVersionError}>
      <svelte:fragment slot="actions">
        <button type="button" class="btn btn-primary" on:click={() => (showServerSettings = true)}>Change server</button>
        <button type="button" class="btn btn-secondary" on:click={resetToRoleSelect}>Back to start</button>
      </svelte:fragment>
    </StatusPanel>

  <!-- ── Reconnecting (CLI-03) ─────────────────────────────────────── -->
  {:else if reconnecting}
    <StatusPanel
      tone="loading"
      title={reconnectReason === "moved" ? "Switching servers…" : "Reconnecting…"}
      message={reconnectReason === "moved"
        ? "The game server is restarting — moving your room. One moment."
        : reconnectOffline
          ? "This device is offline. We'll reconnect as soon as it's back on Wi-Fi or mobile data."
          : role === "viewer" ? "Connection lost — reconnecting this display." : "Connection lost — getting your spot back."}
      testId="reconnecting-panel"
    >
      {#if reconnectAttempt > 1 && !reconnectOffline}<p class="mt-3 text-xs font-semibold text-app-faint">Attempt {reconnectAttempt}</p>{/if}
      <svelte:fragment slot="actions">
        <button type="button" class="btn btn-ghost btn-sm" on:click={resetToRoleSelect}>Give up and leave</button>
      </svelte:fragment>
    </StatusPanel>

  <!-- ── Couldn't reconnect yet (RES-09): no auto-return, session kept ── -->
  {:else if reconnectFailed}
    <StatusPanel tone="error" title="Couldn't get back in" message={reconnectFailed} testId="reconnect-failed-panel">
      <p class="mt-2 text-sm text-app-muted">
        {role === "viewer"
          ? "Check this display's connection, then try again."
          : "Your spot and score are kept. Check your Wi-Fi or mobile data, then try again."}
      </p>
      <svelte:fragment slot="actions">
        <button type="button" class="btn btn-primary" on:click={retryReconnect} data-testid="reconnect-retry-btn">Try again</button>
        <button type="button" class="btn btn-secondary" on:click={resetToRoleSelect}>Leave</button>
      </svelte:fragment>
    </StatusPanel>

  <!-- ── Fatal error ───────────────────────────────────────────────── -->
  {:else if error}
    <StatusPanel tone="error" title={isConnectionError(error) ? "Can't reach the game" : "You're out of the room"} message={error} testId="error-panel">
      {#if isConnectionError(error)}
        <p class="mt-2 text-sm text-app-muted">Check your connection, or point this device at a different server.</p>
      {/if}
      <p class="mt-3 text-xs font-semibold text-app-faint">Returning to the start screen shortly…</p>
      <svelte:fragment slot="actions">
        {#if isConnectionError(error)}
          <button type="button" class="btn btn-secondary" on:click={() => (showServerSettings = true)}>Change server</button>
        {/if}
        <button type="button" class="btn btn-primary" on:click={resetToRoleSelect}>Back to start</button>
      </svelte:fragment>
    </StatusPanel>

  <!-- ── Role selection ────────────────────────────────────────────── -->
  {:else if role === "none"}
    <RoleSelectScreen
      {webViewerOnly}
      appStoreUrl={clientConfig?.appStoreUrl ?? null}
      playStoreUrl={clientConfig?.playStoreUrl ?? null}
      on:selectViewer={selectViewer}
      on:selectPlayer={selectPlayer}
    />

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- VIEWER PATH                                                     -->
  <!-- ═══════════════════════════════════════════════════════════════ -->
  {:else if role === "viewer"}
    {#if viewerView === "join_code" && !state}
      {#if connecting && !viewerJoinError && !viewerRoomCode}
        <StatusPanel tone="loading" title="Connecting…" message="Reconnecting this display to its room.">
          <svelte:fragment slot="actions">
            <button type="button" class="btn btn-ghost btn-sm" on:click={resetToRoleSelect}>Cancel</button>
          </svelte:fragment>
        </StatusPanel>
      {:else}
        <ViewerJoinCode
          error={viewerJoinError}
          busy={connecting}
          {webViewerOnly}
          appStoreUrl={clientConfig?.appStoreUrl ?? null}
          playStoreUrl={clientConfig?.playStoreUrl ?? null}
          joinHintCode={webJoinHintCode}
          on:join={(e) => viewerJoinRoom(e.detail.roomCode)}
          on:back={resetToRoleSelect}
        />
      {/if}
    {:else if connecting}
      <StatusPanel tone="loading" title="Connecting…" />
    {:else if state}
      <div class="flex-1 min-h-0 flex flex-col">
        <div class="flex-1 min-h-0 flex flex-col">
          {#if phase === "lobby"}
            <ViewerLobby state={typedState} />
          {:else if phase === "game_loading"}
            <StatusPanel tone="loading" title="Loading game…" />
          {:else if phase === "instructions"}
            <ViewerInstructions state={typedState} />
          {:else if phase === "countdown"}
            <ViewerCountdown state={typedState} />
          {:else if phase === "in_round"}
            <ViewerGame room={typedRoom} state={typedState} on:musictrackchange={onViewerMusicTrackChange} />
          {:else if phase === "round_end"}
            <ViewerRoundEnd state={typedState} {sortedPlayers} />
          {:else if phase === "scoreboard"}
            <ViewerScoreboard {sortedPlayers} />
          {:else if phase === "game_over"}
            <ViewerGameOver {sortedPlayers} />
          {/if}
        </div>

        {#if showViewerAttributionBanner}
          <div class="flex-shrink-0 px-3 py-2 text-[11px] text-app-muted bg-app-overlay border-t border-app text-center">
            <Icon name="music" size="1.1em" /> {activeTrackAttribution.replace(/^Music:\s*/, "")}
          </div>
        {/if}
      </div>
    {/if}

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- PLAYER PATH                                                     -->
  <!-- ═══════════════════════════════════════════════════════════════ -->
  {:else if role === "player"}
    {#if connecting && playerView === "landing"}
      <StatusPanel
        tone="loading"
        title="Rejoining room…"
        message={`Getting ${savedPlayerName || "you"} back${cachedPlayerRoomCode ? ` into ${cachedPlayerRoomCode}` : ""}.`}
        testId="rejoining-panel"
      >
        <svelte:fragment slot="actions">
          <button type="button" class="btn btn-ghost btn-sm" on:click={() => resetToPlayerLanding()}>Cancel</button>
        </svelte:fragment>
      </StatusPanel>

    {:else if playerView === "landing"}
      <LandingScreen
        savedName={savedPlayerName}
        savedDrawing={savedPlayerDrawing}
        cachedRoomCode={cachedPlayerRoomCode}
        on:join={() => { playerView = "join"; error = ""; joinError = ""; }}
        on:host={() => { playerView = "host"; error = ""; hostError = ""; }}
        on:rejoin={() => rejoinSavedPlayerSession()}
        on:saveProfile={(event) => rememberSavedPlayerProfile(event.detail.name, event.detail.drawing)}
      />

    {:else if playerView === "join"}
      <JoinScreen
        error={joinError}
        busy={joinBusy}
        initialRoomCode={joinRoomCodePrefill}
        initialName={savedPlayerName}
        on:join={(e) => onJoin(e.detail.roomCode, e.detail.name)}
        on:back={() => { cancelPendingConnection(); playerView = "landing"; error = ""; joinError = ""; }}
      />

    {:else if playerView === "host"}
      <HostScreen
        error={hostError}
        busy={hostBusy}
        resetNonce={hostTurnstileResetNonce}
        initialName={savedPlayerName}
        on:host={(e) => onHost(e.detail.name, e.detail.turnstileToken)}
        on:back={() => { cancelPendingConnection(); playerView = "landing"; hostError = ""; }}
      />

    {:else if playerView === "room" && state && me}
      {#if phase === "lobby"}
        <PlayerLobby room={typedRoom} state={typedState} {me} />
      {:else if phase === "game_loading"}
        <StatusPanel tone="loading" title="Loading game…" />
      {:else if phase === "instructions"}
        <PlayerInstructions room={typedRoom} state={typedState} {me} />
      {:else if phase === "countdown"}
        <PlayerCountdown state={typedState} />
      {:else if phase === "in_round"}
        <PlayerGame room={typedRoom} state={typedState} {me} {myId} />
      {:else if phase === "round_end"}
        <PlayerRoundEnd state={typedState} {me} />
      {:else if phase === "scoreboard"}
        <PlayerScoreboard state={typedState} {me} />
      {:else if phase === "game_over"}
        <PlayerGameOver room={typedRoom} state={typedState} {me} />
      {/if}
    {:else if playerView === "room"}
      <StatusPanel tone="loading" title="Joining…" />
    {/if}
  {/if}

  <!-- ── Server settings (§6.2). CLI-02: `onClose` is a prop, not an event. -->
  {#if showServerSettings}
    <ServerSettingsScreen onClose={() => (showServerSettings = false)} />
  {/if}

  <ToastHost />
</div>

<style>
  .app-chrome {
    position: fixed;
    top: calc(env(safe-area-inset-top) + 0.75rem);
    z-index: 50;
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .app-chrome-left { left: calc(env(safe-area-inset-left) + 0.75rem); }
  .app-chrome-right { right: calc(env(safe-area-inset-right) + 0.75rem); }
  .app-chrome:empty { display: none; }
  .phone-chrome-scrim {
    position: fixed;
    inset: 0 0 auto 0;
    /* Same height as the root's top strip, so it only shows once the page
       has scrolled; solid behind the buttons, fading below them. */
    height: calc(env(safe-area-inset-top) + 4rem);
    z-index: 40;
    pointer-events: none;
    background: linear-gradient(to bottom, var(--bg-base) 85%, transparent);
  }
  .app-chrome { transition: opacity 400ms ease; }
  .app-chrome.chrome-hidden { opacity: 0; pointer-events: none; }

  .chip-room {
    height: 2.75rem;
    padding: 0 0.875rem;
    gap: 0.5rem;
    background-color: var(--bg-overlay);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
  }
  .chip-room-btn {
    cursor: pointer;
    transition: transform 120ms ease, border-color 140ms ease;
    -webkit-tap-highlight-color: transparent;
  }
  .chip-room-btn:active {
    transform: scale(0.96);
  }
  @media (hover: hover) and (pointer: fine) {
    .chip-room-btn:hover {
      border-color: var(--border-accent);
    }
  }

  .room-badge {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.1rem;
    padding: 0.45rem 0.9rem 0.35rem;
    border-radius: var(--radius-md);
  }
  .room-badge-code {
    font-size: 1.75rem;
    letter-spacing: 0.2em;
    background-image: var(--brand-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
</style>
