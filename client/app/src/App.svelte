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
    clearSession,
    describeError,
    wireRoom,
    viewerJoinRoom as doViewerJoin,
    onJoin as doJoin,
    onHost as doHost,
    saveSavedPlayerName,
    saveSavedPlayerDrawing,
    loadSavedPlayerProfile,
    applySavedPlayerDrawingToRoom,
  } from "./lib/roomConnector";
  import { MusicManager, type TrackId } from "./lib/musicManager";
  import { vibrate } from "./lib/haptics";
  import { isServerVersionCompatible, MIN_SERVER_VERSION } from "../../shared/version";
  import { isGoogleInAppBrowser, reportDiag } from "./lib/browserEnv";
  import { tap } from "./lib/tapAction";
  import { releaseMicStream } from "./lib/permissions";

  // ── Shared components ─────────────────────────────────────────────
  import FloatingBackground from "./components/FloatingBackground.svelte";
  import ThemeToggle from "./components/ThemeToggle.svelte";
  import { isDark } from "./stores/theme";

  // ── Role selection ────────────────────────────────────────────────
  import RoleSelectScreen from "./screens/RoleSelectScreen.svelte";

  // ── Viewer screens ────────────────────────────────────────────────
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

  // ── App state ─────────────────────────────────────────────────────

  /** UI role: "none" until chosen, then the shared ClientRole (Q7). */
  type Role = "none" | ClientRole;
  type PlayerView = "landing" | "join" | "host" | "room";
  type ViewerView = "join_code" | "room";

  let role: Role = "none";
  let playerView: PlayerView = "landing";
  let viewerView: ViewerView = "join_code";

  let room: Room<RoomState> | null = null;
  let state: RoomState | null = null;
  let phase: Phase = "lobby";
  // DEBUG (lobby-not-advancing): how many server state patches have arrived,
  // and the setupStep/phase the client last saw. Rendered in a dev-only
  // overlay so we can tell on-device whether `onStateChange` fires at all
  // after the host taps a setup option.
  let stateChangeCount = 0;
  let lastSeenSetupStep = 0;
  let lastSeenPhase = "lobby";
  // TEMP DIAG: last values reported to /__diag so the state-echo log only fires
  // on actual setupStep/phase changes (not every patch).
  let lastDiagSetupStep = -1;
  let lastDiagPhase = "";
  // Mirrors `state.setupStep` for the dev overlay above; kept as a separate
  // reactive var so the overlay renders a plain number (no cast inside markup).
  let clientSetupStepForDebug = 0;
  // Dev-only ticker (every 400ms) so the WS-diagnostic overlay re-renders even
  // when onStateChange is NOT firing (the GSA symptom) — without this, the
  // overlay would never refresh to show the latest incoming-message counts.
  let diagTick = 0;
  let diagTimer: ReturnType<typeof setInterval> | null = null;
  // WS-diagnostic counts mirrored from window.__gammaWsDiag (written by the raw
  // WebSocket hook in wireRoom) into plain vars so the template can render them
  // without TS casts in markup. Re-derived each diagTick.
  let wsDiag14 = 0; // ROOM_STATE (join snapshot) frames received
  let wsDiag15 = 0; // ROOM_STATE_PATCH frames received
  let wsDiagN = 0; // total raw WS messages received
  let wsDiagErr = "";
  let myId: string = "";
  let error: string = "";
  let joinError: string = "";
  // §14.7: set when the connected server is older than MIN_SERVER_VERSION.
  let serverVersionError: string = "";
  let connecting = false;
  let leavingVoluntarily = false;
  let showLeaveConfirm = false;
  // 2.5: one automatic name-reclaim rejoin per drop before the error overlay.
  let reconnecting = false;
  let reconnectAttempted = false;
  let viewerRoomCode = "";
  // HIGH fix: join-generation token. Bumped whenever the user backs out of the
  // Join/Host/viewer flow; in-flight onJoin/onHost/viewerJoinRoom capture the
  // token before awaiting and bail (leaving the zombie room) if it changed, so
  // a late-resolving join can never yank the user into a room they left.
  let joinGen = 0;
  // C14: timer for the centralized error-overlay auto-return (see reactive
  // block below). The error overlay says "Returning to start…"; the join/host
  // catch blocks set `error` directly with no timeout, so without this nothing
  // auto-returned and the text was misleading.
  let errorReturnTimer: ReturnType<typeof setTimeout> | undefined;
  let viewerTrackOverride: TrackId | null | undefined = undefined;
  let activeTrackAttribution = "";
  let savedPlayerName = "";
  let savedPlayerDrawing = "";
  let cachedPlayerRoomCode = "";
  let joinRoomCodePrefill = "";

  // ── Music manager ─────────────────────────────────────────────────
  const music = new MusicManager();
  let musicAudio: HTMLAudioElement | null = null;
  const gamesWithViewerMusicOverrides = new Set([
    "registry-26-audio-overlay",
    "registry-45-news-broadcast",
  ]);
  const handleMusicInteraction = () => music.onUserInteraction();

  /** §12.3: distinguish "can't reach the server" from room-level errors. */
  function isConnectionError(message: string): boolean {
    return /could not reach|timed out connecting|failed to fetch|networkerror|websocket.*(closed|error)/i.test(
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
    void saveSession({ roomCode: normalizedRoomCode, name: name.trim(), role: "player" });
  }

  function maybeApplySavedDrawing(roomToCustomize: Room<RoomState>) {
    if (roomToCustomize.state?.phase !== "lobby") return;
    applySavedPlayerDrawingToRoom(roomToCustomize);
  }

  function cleanupConnectedRoom() {
    leavingVoluntarily = true;
    cleanupRoomListeners?.();
    cleanupRoomListeners = null;
    room?.leave();
    room = null;
    state = null;
    phase = "lobby";
    myId = "";
    error = "";
    serverVersionError = "";
    connecting = false;
    showLeaveConfirm = false;
    joinError = "";
    music.pause();
    music.cleanup();
    viewerTrackOverride = null;
    // The cached mic stream is scoped to room membership: it was acquired at
    // lobby consent and is only reused by mic games inside a room. Release it
    // on any explicit leave so the hardware indicator/battery aren't held for
    // the rest of the page session. (Auto-rejoin never passes through here, so
    // the stream survives a reconnect without re-prompting.)
    releaseMicStream();
  }

  function resetToPlayerLanding(options?: { clearSession?: boolean; clearCachedRoomCode?: boolean }) {
    cleanupConnectedRoom();
    joinGen++; // invalidate any in-flight join/host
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
    // TEMP DIAG: log when the server echo changes setupStep/phase, so we can see
    // whether update_setup round-trips on-device and what the server believes.
    if (s.setupStep !== lastDiagSetupStep || p !== lastDiagPhase) {
      lastDiagSetupStep = s.setupStep;
      lastDiagPhase = p;
      reportDiag({ ev: "state", phase: p, setupStep: s.setupStep, stateChangeCount });
    }
    // DEBUG: count onStateChange firings + snapshot the fields the lobby setup
    // depends on, so we can see on-device whether server state patches are
    // actually arriving and what setupStep/phase the client sees.
    stateChangeCount += 1;
    lastSeenSetupStep = s.setupStep;
    lastSeenPhase = p;
    clientSetupStepForDebug = s.setupStep;
    if (!isServerVersionCompatible(s.serverVersion)) {
      serverVersionError =
        `This app requires a newer game server. ` +
        `The server you connected to is running v${s.serverVersion || "unknown"}, ` +
        `but this app build requires v${MIN_SERVER_VERSION} or newer. ` +
        `Please update the game server.`;
    }
  }

  async function viewerJoinRoom(roomCode: string): Promise<boolean> {
    leavingVoluntarily = false;
    connecting = true;
    error = "";
    const gen = joinGen;
    try {
      const r = await doViewerJoin(roomCode);
      if (gen !== joinGen) {
        // User backed out while the join was in flight — leave the zombie room.
        r.leave();
        connecting = false;
        return false;
      }
      viewerRoomCode = roomCode.toUpperCase();
      reconnectAttempted = false;
      cleanupRoomListeners = wireRoom(r, {
        onStateChange: (s, p) => handleRoomState(s, p),
        onError: (err) => void handleUnexpectedDisconnect(err),
        onLeave: (err, kicked) => void handleUnexpectedDisconnect(err, kicked),
      });
      room = r;
      myId = r.sessionId;
      state = r.state;
      phase = state.phase;
      viewerView = "room";
      connecting = false;
      void saveSession({ roomCode: roomCode.toUpperCase(), name: "", role: "viewer" });
      return true;
    } catch (e) {
      if (gen !== joinGen) {
        // User cancelled — stay silent, no error overlay over the landing screen.
        connecting = false;
        return false;
      }
      error = `Could not join room: ${describeError(e)}`;
      connecting = false;
      return false;
    }
  }

  function selectPlayer() {
    refreshSavedPlayerProfile();
    role = "player";
    playerView = "landing";
  }

  // ── Player flow handlers ──────────────────────────────────────────

  async function onJoin(roomCode: string, name: string): Promise<boolean> {
    leavingVoluntarily = false;
    joinError = "";
    error = "";
    connecting = true; // visible feedback while the join is in flight
    const trimmedName = name.trim();
    const normalizedRoomCode = roomCode.toUpperCase();
    const gen = joinGen;
    try {
      const r = await doJoin(normalizedRoomCode, trimmedName);
      if (gen !== joinGen) {
        // User backed out while the join was in flight — leave the zombie room
        // so the name slot is freed and no session is armed for auto-rejoin.
        r.leave();
        connecting = false;
        return false;
      }
      reconnectAttempted = false;
      cleanupRoomListeners = wireRoom(r, {
        onStateChange: (s, p) => handleRoomState(s, p),
        onError: (err) => void handleUnexpectedDisconnect(err),
        onLeave: (err, kicked) => void handleUnexpectedDisconnect(err, kicked),
      });
      room = r;
      myId = r.sessionId;
      state = r.state;
      phase = state.phase;
      playerView = "room";
      connecting = false;
      rememberActivePlayerSession(normalizedRoomCode, trimmedName);
      maybeApplySavedDrawing(r);
      return true;
    } catch (e) {
      connecting = false;
      if (gen !== joinGen) return false; // user cancelled — stay silent
      const message = describeError(e);
      if (playerView === "join") {
        joinError = message;
        return false;
      }
      error = message;
      return false;
    }
  }

  async function onHost(name: string): Promise<boolean> {
    leavingVoluntarily = false;
    error = "";
    const trimmedName = name.trim();
    const gen = joinGen;
    try {
      const r = await doHost(trimmedName);
      if (gen !== joinGen) {
        // User backed out while the host create was in flight — leave the ghost
        // room (as host, this disposes it) and don't apply it.
        r.leave();
        return false;
      }
      reconnectAttempted = false;
      cleanupRoomListeners = wireRoom(r, {
        onStateChange: (s, p) => handleRoomState(s, p),
        onError: (err) => void handleUnexpectedDisconnect(err),
        onLeave: (err, kicked) => void handleUnexpectedDisconnect(err, kicked),
      });
      room = r;
      myId = r.sessionId;
      state = r.state;
      phase = state.phase;
      playerView = "room";
      joinError = "";
      const roomCode = r.state?.roomCode ?? "";
      rememberSavedPlayerProfile(trimmedName);
      if (roomCode) {
        rememberActivePlayerSession(roomCode, trimmedName);
      }
      maybeApplySavedDrawing(r);
      return true;
    } catch (e) {
      if (gen !== joinGen) return false; // user cancelled — stay silent
      error = describeError(e);
      playerView = "landing";
      return false;
    }
  }

  async function rejoinSavedPlayerSession() {
    if (!cachedPlayerRoomCode || !savedPlayerName) {
      playerView = "join";
      return;
    }

    connecting = true;
    playerView = "landing";
    const failedRoomCode = cachedPlayerRoomCode;
    const ok = await onJoin(cachedPlayerRoomCode, savedPlayerName);
    if (!ok) {
      void clearSession();
      resetToPlayerLanding({ clearSession: false, clearCachedRoomCode: true });
      joinRoomCodePrefill = failedRoomCode;
      playerView = "join";
    }
    connecting = false;
  }

  let cleanupRoomListeners: (() => void) | null = null;

  function resetToRoleSelect() {
    cleanupConnectedRoom();
    joinGen++; // invalidate any in-flight join/host/viewer join
    role = "none";
    playerView = "landing";
    viewerView = "join_code";
    clearSession();
    cachedPlayerRoomCode = "";
    joinRoomCodePrefill = "";
    viewerRoomCode = "";
    reconnectAttempted = false;
    reconnecting = false;
    refreshSavedPlayerProfile();
  }

  /**
   * 2.5: a mid-game network drop used to kick straight to role-select. The
   * server holds the slot for `RECONNECT_GRACE_SECONDS` and the name-reclaim
   * path accepts an immediate same-name rejoin, so attempt ONE automatic
   * rejoin (player or viewer) before falling back to the error overlay.
   * Deliberate kicks and voluntary leaves are excluded.
   */
  async function handleUnexpectedDisconnect(message: string, wasKicked = false) {
    if (leavingVoluntarily || reconnecting) return;
    if (wasKicked || reconnectAttempted) {
      // Fall through to the error overlay — a host kick is deliberate, and a
      // second drop in one session gets no further auto-retry.
      error = message;
      return;
    }
    reconnectAttempted = true;

    const canRejoin = role === "player"
      ? Boolean(cachedPlayerRoomCode && savedPlayerName)
      : role === "viewer" && Boolean(viewerRoomCode);
    if (!canRejoin) {
      error = message;
      return;
    }

    // Detach the old (dead) room's listeners before re-wiring a fresh join.
    cleanupRoomListeners?.();
    cleanupRoomListeners = null;
    reconnecting = true;
    let ok = false;
    if (role === "player") {
      ok = await onJoin(cachedPlayerRoomCode, savedPlayerName);
    } else if (role === "viewer") {
      ok = await viewerJoinRoom(viewerRoomCode);
    }
    if (ok) {
      // Success — onJoin/viewerJoinRoom re-wired a fresh room.
      reconnectAttempted = false;
    } else {
      // The room may be gone (host ended it) or the server unreachable.
      error = message;
    }
    reconnecting = false;
  }

  function endGameToLobby() {
    if (!room) return;
    room.send("end_game_to_lobby", {});
    showLeaveConfirm = false;
  }

  onMount(async () => {
    music.bind(musicAudio);

    window.addEventListener("pointerdown", handleMusicInteraction);
    window.addEventListener("keydown", handleMusicInteraction);
    window.addEventListener("touchstart", handleMusicInteraction, { passive: true });

    refreshSavedPlayerProfile();

    if (import.meta.env.DEV) {
      diagTimer = setInterval(() => { diagTick++; }, 400);
    }

    const saved = await loadSession();
    if (saved) {
      if (saved.role === "player" && saved.roomCode && saved.name) {
        const reconnectRoomCode = saved.roomCode.toUpperCase();
        cachedPlayerRoomCode = saved.roomCode.toUpperCase();
        joinRoomCodePrefill = cachedPlayerRoomCode;
        rememberSavedPlayerProfile(saved.name);
        role = "player";
        connecting = true;
        onJoin(saved.roomCode, saved.name).then((ok) => {
          connecting = false;
          if (!ok) {
            clearSession();
            resetToPlayerLanding({ clearSession: false, clearCachedRoomCode: true });
            joinRoomCodePrefill = reconnectRoomCode;
            playerView = "join";
          }
        });
      } else if (saved.role === "viewer" && saved.roomCode) {
        role = "viewer";
        // C17: set connecting before the (async) join so the first viewer render
        // shows "Connecting…" instead of flashing the manual "Join a Room as
        // Display" form for a frame.
        connecting = true;
        viewerJoinRoom(saved.roomCode);
      }
    }
  });

  onDestroy(() => {
    window.removeEventListener("pointerdown", handleMusicInteraction);
    window.removeEventListener("keydown", handleMusicInteraction);
    window.removeEventListener("touchstart", handleMusicInteraction);
    music.cleanup();
    leavingVoluntarily = true;
    cleanupRoomListeners?.();
    room?.leave();
    if (diagTimer) clearInterval(diagTimer);
    // C14 auto-return timer: clear it so it can't fire resetToRoleSelect() →
    // cleanupConnectedRoom() on a torn-down component (HMR app.$destroy, full
    // teardown).
    if (errorReturnTimer) clearTimeout(errorReturnTimer);
  });

  // ── Derived state ─────────────────────────────────────────────────

  $: me = state?.players?.get(myId) as PlayerState | undefined;
  $: typedRoom = room as Room<RoomState>;
  $: typedState = state as RoomState;
  // Mirror the raw-WS diagnostic (written by wireRoom's WS hook) into plain
  // vars each diagTick. Kept separate from the sortedPlayers block so a stale
  // `state` (the GSA symptom) doesn't block the diagnostic from refreshing.
  $: {
    diagTick;
    const d = typeof window !== "undefined"
      ? (window as unknown as { __gammaWsDiag?: { codes: Record<number, number>; err: string; n: number } }).__gammaWsDiag
      : undefined;
    wsDiag14 = d?.codes?.[14] ?? 0;
    wsDiag15 = d?.codes?.[15] ?? 0;
    wsDiagN = d?.n ?? 0;
    wsDiagErr = d?.err ?? "";
  }
  $: sortedPlayers = state
    ? [...state.players.values()].sort((a, b) => b.score - a.score)
    : [];
  $: isPlayerHost = role === "player" && !!me && me.id === state?.hostSessionId;
  $: showHostEndToLobby = isPlayerHost && phase !== "lobby";
  $: themeTogglePositionClass = room && role === "viewer" && viewerView === "room" ? "right-14" : "right-3";
  $: leaveButtonPositionClass = role === "viewer" ? "right-3" : "left-3";
  // The Google app's in-app browser overlays its own toolbar over the top of
  // the page (GSA bug), so fixed buttons near the top sit under an invisible
  // tap-blocking layer. Drop them well below the toolbar and add matching top
  // padding so content clears them. Other browsers keep the tighter inset.
  $: isGoogleApp = isGoogleInAppBrowser();
  $: topControlsOffsetClass = isGoogleApp
    ? "top-[calc(env(safe-area-inset-top)+4rem)]"
    : "top-[calc(env(safe-area-inset-top)+1.5rem)]";
  $: contentTopPadClass = isGoogleApp ? "pt-40" : "pt-28";
  // Reserve a top strip so no TV screen content (lobby, HUDs, bracket panel,
  // scoreboards) ever sits under the fixed leave/theme/room-code buttons.
  $: viewerChromeInsetClass = role === "viewer" && viewerView === "room" ? contentTopPadClass : "";

  $: if (viewerTrackOverride !== undefined && !gamesWithViewerMusicOverrides.has(state?.selectedGame ?? "")) {
    viewerTrackOverride = undefined;
  }

  // C14: every `error` path auto-returns to the start screen after 4s, so the
  // overlay's "Returning to start…" text is accurate for join/host failures
  // too (not only the onError/onLeave paths, which already had their own
  // setTimeout). resetToRoleSelect clears `error`, which cancels future fires.
  $: if (error) {
    clearTimeout(errorReturnTimer);
    errorReturnTimer = setTimeout(() => { if (error) resetToRoleSelect(); }, 4000);
  }

  // Keep viewer music in sync with room phase + selected game.
  $: if (role === "viewer" && !connecting && !error && state) {
    phase;
    viewerTrackOverride;
    void music.sync(role, phase, state.selectedGame, viewerTrackOverride, connecting, error, !!state);
  } else {
    music.pause();
  }

  $: activeTrackAttribution = role === "viewer" && state
    ? music.getAttribution(role, phase, state.selectedGame, viewerTrackOverride)
    : "";

  $: showViewerAttributionBanner = role === "viewer"
    && viewerView === "room"
    && !!state
    && !error
    && !!activeTrackAttribution;

  // Viewer room mode: lock to viewport height to prevent TV scrolling.
  // Players in a room get the same top strip so the fixed leave/theme buttons
  // don't sit over phone HUDs (detection meter, timers, game controls).
  $: appRootClass = role === "viewer" && viewerView === "room" && state && !error
    ? "h-screen overflow-hidden flex flex-col bg-app-base text-app-primary safe-area-top safe-area-x"
    : `min-h-viewport flex flex-col bg-app-base text-app-primary safe-area-top safe-area-x ${
        role === "player" && room && state && !error ? contentTopPadClass : ""
      }`;

  // Show floating background on pre-game screens only (not during active games)
  const gamePhases: Phase[] = ["instructions", "countdown", "in_round", "round_end", "scoreboard", "game_over", "game_loading"];
  $: showBackground = !gamePhases.includes(phase);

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

<div data-testid="app-root" class={appRootClass}>

  <audio bind:this={musicAudio} preload="auto" on:ended={() => music.onMusicEnded(role, phase, state?.selectedGame ?? "", viewerTrackOverride)} />

  {#if showBackground}
    <FloatingBackground dark={$isDark} />
  {/if}

  <!-- Theme toggle — ALWAYS visible, including in-game, so a player stuck in a
       light-broken game can switch back to dark without leaving the room. -->
  <div class={`fixed ${topControlsOffsetClass} ${themeTogglePositionClass} z-50`}>
    <ThemeToggle />
  </div>

  <!-- ── Leave Room button (visible when connected to a room) ──── -->
  {#if room && state && !error}
    <button
      class={`fixed ${topControlsOffsetClass} ${leaveButtonPositionClass} z-50 w-11 h-11 flex items-center justify-center rounded-lg bg-app-overlay border border-app text-app-muted hover:text-app-primary hover:bg-app-dim active:bg-red-900 transition-colors before:content-[''] before:absolute before:-inset-3 before:rounded-lg`}
      title="Leave room"
      aria-label="Leave room"
      use:tap={() => (showLeaveConfirm = true)}
    >
      <svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M3 3a1 1 0 00-1 1v12a1 1 0 001 1h5a1 1 0 100-2H4V5h4a1 1 0 100-2H3z" clip-rule="evenodd"/>
        <path fill-rule="evenodd" d="M13.293 9.293a1 1 0 011.414 0l3 3a1 1 0 010 1.414l-3 3a1 1 0 01-1.414-1.414L14.586 14H7a1 1 0 110-2h7.586l-1.293-1.293a1 1 0 010-1.414z" clip-rule="evenodd"/>
      </svg>
    </button>
  {/if}

  {#if role === "viewer" && state && !error && viewerView === "room"}
    <div class={`fixed ${topControlsOffsetClass} left-3 z-50 rounded-lg bg-black/60 border border-indigo-400/80 px-3 py-1.5 text-left backdrop-blur-sm`}>
      <p class="text-[10px] uppercase tracking-[0.2em] text-indigo-300">Room</p>
      <p class="font-mono text-base font-black tracking-[0.25em] text-yellow-300" data-testid="persistent-room-code">{state.roomCode}</p>
    </div>
  {/if}

  <!-- ── Leave confirmation dialog ─────────────────────────────── -->
  {#if showLeaveConfirm}
    <div class="fixed inset-0 z-[100] flex items-center justify-center bg-black/60"
         role="button"
         tabindex="0"
         on:keydown={(e) => { if (e.key === "Enter" || e.key === " ") showLeaveConfirm = false; }}
         on:click|self={() => (showLeaveConfirm = false)}>
      <div class="bg-app-surface border border-app rounded-2xl p-6 mx-6 max-w-xs w-full text-center space-y-4 shadow-2xl">
        <h3 class="text-lg font-bold text-app-primary">Leave room?</h3>
        <p class="text-sm text-app-muted">
          {#if showHostEndToLobby}
            You can leave by yourself, or end the current game and send everyone in this room back to the lobby.
          {:else}
            You'll be disconnected and sent back to the start screen.
          {/if}
        </p>
        <div class={`grid gap-3 ${showHostEndToLobby ? 'grid-cols-1' : 'grid-cols-2'}`}>
          <button
            class="py-3 rounded-xl text-sm font-semibold bg-app-surface-dim text-app-secondary active:bg-app-dim transition-colors"
            use:tap={() => (showLeaveConfirm = false)}
          >Cancel</button>
          {#if showHostEndToLobby}
            <button
              class="py-3 rounded-xl text-sm font-semibold bg-amber-600 text-app-primary active:bg-amber-500 transition-colors"
              use:tap={endGameToLobby}
            >End Game for Everyone</button>
          {/if}
          <button
            class="py-3 rounded-xl text-sm font-semibold bg-red-600 text-app-primary active:bg-red-500 transition-colors"
            use:tap={() => { showLeaveConfirm = false; resetToRoleSelect(); }}
          >Leave</button>
        </div>
      </div>
    </div>
  {/if}

  <!-- ── Server version mismatch (14.7) ────────────────────────────── -->
  {#if serverVersionError}
    <div class="flex-1 flex items-center justify-center p-6">
      <div class="text-center space-y-4 max-w-sm">
        <p class="text-3xl">🔄</p>
        <p class="text-amber-400 text-xl font-bold">Server out of date</p>
        <p class="text-app-muted text-sm">{serverVersionError}</p>
        <div class="flex justify-center">
          <button
            class="px-6 py-2 bg-app-surface-alt border border-app rounded-lg hover:bg-app-dim"
            on:click={resetToRoleSelect}
          >Back to Start</button>
        </div>
      </div>
    </div>

  <!-- ── Reconnecting overlay (2.5) ────────────────────────────────── -->
  {:else if reconnecting}
    <div class="flex-1 flex items-center justify-center p-6">
      <div class="text-center space-y-4">
        <p class="text-2xl animate-pulse text-indigo-400">Reconnecting...</p>
        <p class="text-app-faint text-sm">Connection lost — reclaiming your spot.</p>
      </div>
    </div>

  <!-- ── Error overlay ─────────────────────────────────────────────── -->
  {:else if error}
    <div class="flex-1 flex items-center justify-center p-6">
      <div class="text-center space-y-4">
        <p class="text-red-400 text-xl">{error}</p>
        <p class="text-app-faint text-sm">Returning to start...</p>
        {#if isConnectionError(error)}
          <p class="text-app-muted text-sm max-w-sm mx-auto">
            Can't reach the game server. Check your connection and that the server is running.
          </p>
          <button
            class="px-6 py-2 bg-indigo-600 rounded-lg hover:bg-indigo-500"
            on:click={resetToRoleSelect}
          >Back to Start</button>
        {:else}
          <button
            class="px-6 py-2 bg-indigo-600 rounded-lg hover:bg-indigo-500"
            on:click={resetToRoleSelect}
          >Back to Start</button>
        {/if}
      </div>
    </div>

  <!-- ── Role selection ────────────────────────────────────────────── -->
  {:else if role === "none"}
    <RoleSelectScreen
      on:selectViewer={selectViewer}
      on:selectPlayer={selectPlayer}
    />

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- VIEWER PATH                                                     -->
  <!-- ═══════════════════════════════════════════════════════════════ -->
  {:else if role === "viewer"}
    {#if viewerView === "join_code" && !state}
      <div class="flex-1 flex flex-col items-center justify-center gap-6 p-8">
        <h2 class="text-2xl font-bold text-app-secondary">Join a Room as Display</h2>
        <p class="text-app-muted text-sm text-center max-w-md">Enter the room code shown on the host's device. A player must create the room first.</p>
        {#if connecting}
          <p class="text-xl animate-pulse text-indigo-400">Connecting...</p>
        {:else}
          <form
            class="flex flex-col items-center gap-4"
            on:submit|preventDefault={(e) => {
              const form = e.currentTarget;
              const input = form.querySelector('input');
              if (input && input.value.trim()) viewerJoinRoom(input.value.trim());
            }}
          >
            <input
              type="text"
              placeholder="ROOM CODE"
              maxlength="4"
              class="text-center text-4xl font-mono tracking-[0.3em] w-56 bg-app-surface-alt border-2 border-app rounded-xl px-4 py-3 text-app-primary uppercase focus:border-indigo-500 focus:outline-none"
            />
            <button
              type="submit"
              class="px-8 py-3 bg-indigo-600 hover:bg-indigo-500 rounded-xl text-lg font-bold transition-colors"
            >Join as Display</button>
          </form>
        {/if}
        <button
          class="text-sm text-app-faint hover:text-app-primary underline mt-4"
          on:click={resetToRoleSelect}
        >Back</button>
      </div>
    {:else if connecting}
      <div class="flex-1 flex items-center justify-center">
        <p class="text-2xl animate-pulse">Connecting to server...</p>
      </div>
    {:else if state}
      <div class={`flex-1 min-h-0 flex flex-col ${viewerChromeInsetClass}`}>
        <div class="flex-1 min-h-0 flex flex-col">
          {#if phase === "lobby"}
            <ViewerLobby room={typedRoom} state={typedState} />
          {:else if phase === "game_loading"}
            <div class="flex-1 flex items-center justify-center">
              <p class="text-3xl animate-pulse">Loading game...</p>
            </div>
          {:else if phase === "instructions"}
            <ViewerInstructions room={typedRoom} state={typedState} />
          {:else if phase === "countdown"}
            <ViewerCountdown state={typedState} />
          {:else if phase === "in_round"}
            <ViewerGame room={typedRoom} state={typedState} on:musictrackchange={onViewerMusicTrackChange} />
          {:else if phase === "round_end"}
            <ViewerRoundEnd state={typedState} {sortedPlayers} />
          {:else if phase === "scoreboard"}
            <ViewerScoreboard state={typedState} {sortedPlayers} />
          {:else if phase === "game_over"}
            <ViewerGameOver room={typedRoom} state={typedState} {sortedPlayers} />
          {/if}
        </div>

        {#if showViewerAttributionBanner}
          <div class="flex-shrink-0 px-3 py-2 text-[11px] text-app-secondary bg-black/30 border-t border-white/10 text-center">
            {activeTrackAttribution} • https://creativecommons.org/licenses/by/4.0/ • Full credit: ATTRIBUTIONS.md
          </div>
        {/if}
      </div>
    {/if}

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- PLAYER PATH                                                     -->
  <!-- ═══════════════════════════════════════════════════════════════ -->
  {:else if role === "player"}
    {#if connecting && playerView === "landing"}
      <div class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
        <p class="text-xs uppercase tracking-[0.3em] text-app-faint">Player</p>
        <p class="text-2xl font-black text-indigo-400 animate-pulse">Rejoining room…</p>
        <p class="max-w-xs text-sm text-app-muted">Trying {savedPlayerName || "your saved profile"}{cachedPlayerRoomCode ? ` in ${cachedPlayerRoomCode}` : ""}.</p>
      </div>

    {:else if playerView === "landing"}
      <LandingScreen
        savedName={savedPlayerName}
        savedDrawing={savedPlayerDrawing}
        cachedRoomCode={cachedPlayerRoomCode}
        on:join={() => { playerView = "join"; error = ""; joinError = ""; }}
        on:host={() => { playerView = "host"; error = ""; joinError = ""; }}
        on:rejoin={rejoinSavedPlayerSession}
        on:saveProfile={(event) => rememberSavedPlayerProfile(event.detail.name, event.detail.drawing)}
      />
      <div class="absolute top-4 left-4 z-50">
        <button
          class="text-sm text-app-faint hover:text-app-primary underline"
          on:click={resetToRoleSelect}
        >Change role</button>
      </div>

    {:else if playerView === "join"}
      <div class="flex flex-col flex-1">
        <JoinScreen
          error={joinError}
          initialRoomCode={joinRoomCodePrefill}
          initialName={savedPlayerName}
          on:join={(e) => onJoin(e.detail.roomCode, e.detail.name)}
        />
        <button
          class="text-app-faint text-sm text-center py-4 underline"
          on:click={() => { joinGen++; playerView = "landing"; error = ""; joinError = ""; }}
        >Back</button>
      </div>

    {:else if playerView === "host"}
      <HostScreen
        initialName={savedPlayerName}
        on:host={(e) => onHost(e.detail.name)}
        on:back={() => { joinGen++; playerView = "landing"; }}
      />

    {:else if playerView === "room" && state && me}
      {#if phase === "lobby"}
        <PlayerLobby room={typedRoom} state={typedState} {me} />
      {:else if phase === "game_loading"}
        <div class="flex-1 flex items-center justify-center">
          <p class="text-xl animate-pulse">Loading...</p>
        </div>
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
    {/if}
  {/if}

  <!-- DEBUG (lobby-not-advancing / GSA patch delivery):
       state#N  = onStateChange firings in App (1 = join snapshot only).
       step/phase = what the client last saw.
       ws14 = ROOM_STATE frames received (join snapshots); ws15 = ROOM_STATE_PATCH
       frames received; wsN = total raw WS messages. If ws15 stays 0 after the
       host taps a setup option, GSA is dropping the binary patch frames before
       they reach onmessage. If ws15 rises but state# doesn't, the patch bytes
       arrive but fail to decode (err is shown). diagTick forces re-render. -->
  {#if import.meta.env.DEV && room}
    <div
      class="fixed bottom-0 right-0 z-[2147483646] bg-black/80 text-emerald-300 font-mono text-[11px] leading-tight px-2 py-1 rounded-tl-lg pointer-events-none whitespace-pre"
    >{diagTick}state#{stateChangeCount} step={lastSeenSetupStep} phase={lastSeenPhase}
{#if state}client.setupStep={clientSetupStepForDebug}{/if}
ws14={wsDiag14} ws15={wsDiag15} n={wsDiagN}{#if wsDiagErr} err={wsDiagErr}{/if}</div>
  {/if}

</div>
