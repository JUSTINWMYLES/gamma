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

  // ── Shared components ─────────────────────────────────────────────
  import FloatingBackground from "./components/FloatingBackground.svelte";
  import ThemeToggle from "./components/ThemeToggle.svelte";
  import { isDark } from "./stores/theme";

  // ── Role selection ────────────────────────────────────────────────
  import RoleSelectScreen from "./screens/RoleSelectScreen.svelte";
  import ServerSettingsScreen from "./screens/ServerSettingsScreen.svelte";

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
  // §6.2: advanced server-address settings (native + web dev).
  let showServerSettings = false;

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

  async function viewerJoinRoom(roomCode: string) {
    leavingVoluntarily = false;
    connecting = true;
    error = "";
    try {
      const r = await doViewerJoin(roomCode);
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
    } catch (e) {
      error = `Could not join room: ${describeError(e)}`;
      connecting = false;
    }
  }

  function selectPlayer() {
    refreshSavedPlayerProfile();
    role = "player";
    playerView = "landing";
  }

  // ── Player flow handlers ──────────────────────────────────────────

  async function onJoin(roomCode: string, name: string) {
    leavingVoluntarily = false;
    joinError = "";
    error = "";
    const trimmedName = name.trim();
    const normalizedRoomCode = roomCode.toUpperCase();
    try {
      const r = await doJoin(normalizedRoomCode, trimmedName);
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
      rememberActivePlayerSession(normalizedRoomCode, trimmedName);
      maybeApplySavedDrawing(r);
    } catch (e) {
      const message = describeError(e);
      if (playerView === "join") {
        joinError = message;
        return;
      }
      error = message;
      throw e;
    }
  }

  async function onHost(name: string) {
    leavingVoluntarily = false;
    error = "";
    const trimmedName = name.trim();
    try {
      const r = await doHost(trimmedName);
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
    } catch (e) {
      error = describeError(e);
      playerView = "landing";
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
    try {
      await onJoin(cachedPlayerRoomCode, savedPlayerName);
    } catch {
      void clearSession();
      resetToPlayerLanding({ clearSession: false, clearCachedRoomCode: true });
      joinRoomCodePrefill = failedRoomCode;
      playerView = "join";
    } finally {
      connecting = false;
    }
  }

  let cleanupRoomListeners: (() => void) | null = null;

  function resetToRoleSelect() {
    cleanupConnectedRoom();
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
    try {
      if (role === "player") {
        await onJoin(cachedPlayerRoomCode, savedPlayerName);
      } else if (role === "viewer") {
        await viewerJoinRoom(viewerRoomCode);
      }
      // Success — onJoin/viewerJoinRoom re-wired a fresh room.
      reconnectAttempted = false;
      reconnecting = false;
    } catch {
      // The room may be gone (host ended it) or the server unreachable.
      reconnecting = false;
      error = message;
    }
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

    const saved = await loadSession();
    if (saved) {
      if (saved.role === "player" && saved.roomCode && saved.name) {
        const reconnectRoomCode = saved.roomCode.toUpperCase();
        cachedPlayerRoomCode = saved.roomCode.toUpperCase();
        joinRoomCodePrefill = cachedPlayerRoomCode;
        rememberSavedPlayerProfile(saved.name);
        role = "player";
        connecting = true;
        onJoin(saved.roomCode, saved.name)
          .then(() => { connecting = false; })
          .catch(() => {
            clearSession();
            resetToPlayerLanding({ clearSession: false, clearCachedRoomCode: true });
            joinRoomCodePrefill = reconnectRoomCode;
            playerView = "join";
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
  });

  // ── Derived state ─────────────────────────────────────────────────

  $: me = state?.players?.get(myId) as PlayerState | undefined;
  $: typedRoom = room as Room<RoomState>;
  $: typedState = state as RoomState;
  $: sortedPlayers = state
    ? [...state.players.values()].sort((a, b) => b.score - a.score)
    : [];
  $: isPlayerHost = role === "player" && !!me && me.id === state?.hostSessionId;
  $: showHostEndToLobby = isPlayerHost && phase !== "lobby";
  $: themeTogglePositionClass = room && role === "viewer" && viewerView === "room" ? "right-14" : "right-3";
  $: leaveButtonPositionClass = role === "viewer" ? "right-3" : "left-3";
  // Reserve a top strip so no TV screen content (lobby, HUDs, bracket panel,
  // scoreboards) ever sits under the fixed leave/theme/room-code buttons.
  $: viewerChromeInsetClass = role === "viewer" && viewerView === "room" ? "pt-16" : "";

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
    : `min-h-screen flex flex-col bg-app-base text-app-primary safe-area-top safe-area-x ${
        role === "player" && room && state && !error ? "pt-16" : ""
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
  <div class={`fixed top-[calc(env(safe-area-inset-top)+0.75rem)] ${themeTogglePositionClass} z-50`}>
    <ThemeToggle />
  </div>

  <!-- ── Leave Room button (visible when connected to a room) ──── -->
  {#if room && state && !error}
    <button
      class={`fixed top-[calc(env(safe-area-inset-top)+0.75rem)] ${leaveButtonPositionClass} z-50 w-9 h-9 flex items-center justify-center rounded-lg bg-app-overlay border border-app text-app-muted hover:text-app-primary hover:bg-app-dim active:bg-red-900 transition-colors`}
      title="Leave room"
      aria-label="Leave room"
      on:click={() => (showLeaveConfirm = true)}
    >
      <svg xmlns="http://www.w3.org/2000/svg" class="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M3 3a1 1 0 00-1 1v12a1 1 0 001 1h5a1 1 0 100-2H4V5h4a1 1 0 100-2H3z" clip-rule="evenodd"/>
        <path fill-rule="evenodd" d="M13.293 9.293a1 1 0 011.414 0l3 3a1 1 0 010 1.414l-3 3a1 1 0 01-1.414-1.414L14.586 14H7a1 1 0 110-2h7.586l-1.293-1.293a1 1 0 010-1.414z" clip-rule="evenodd"/>
      </svg>
    </button>
  {/if}

  {#if role === "viewer" && state && !error && viewerView === "room"}
    <div class="fixed top-[calc(env(safe-area-inset-top)+0.75rem)] left-3 z-50 rounded-lg bg-black/60 border border-indigo-400/80 px-3 py-1.5 text-left backdrop-blur-sm">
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
            on:click={() => (showLeaveConfirm = false)}
          >Cancel</button>
          {#if showHostEndToLobby}
            <button
              class="py-3 rounded-xl text-sm font-semibold bg-amber-600 text-app-primary active:bg-amber-500 transition-colors"
              on:click={endGameToLobby}
            >End Game for Everyone</button>
          {/if}
          <button
            class="py-3 rounded-xl text-sm font-semibold bg-red-600 text-app-primary active:bg-red-500 transition-colors"
            on:click={() => { showLeaveConfirm = false; resetToRoleSelect(); }}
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
        <div class="flex justify-center gap-3">
          <button
            class="px-6 py-2 bg-indigo-600 rounded-lg hover:bg-indigo-500"
            on:click={() => { showServerSettings = true; }}
          >Change Server</button>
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
            Can't reach the game server. Check your connection, or point this device at a different server.
          </p>
          <div class="flex justify-center gap-3">
            <button
              class="px-6 py-2 bg-indigo-600 rounded-lg hover:bg-indigo-500"
              on:click={() => { showServerSettings = true; }}
            >Change Server</button>
            <button
              class="px-6 py-2 bg-app-surface-alt border border-app rounded-lg hover:bg-app-dim"
              on:click={resetToRoleSelect}
            >Back to Start</button>
          </div>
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
      on:server={() => (showServerSettings = true)}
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
        on:server={() => (showServerSettings = true)}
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
          on:click={() => { playerView = "landing"; error = ""; joinError = ""; }}
        >Back</button>
      </div>

    {:else if playerView === "host"}
      <HostScreen
        initialName={savedPlayerName}
        on:host={(e) => onHost(e.detail.name)}
        on:back={() => { playerView = "landing"; }}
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

  <!-- ── Server settings overlay (§6.2) ─────────────────────────────── -->
  {#if showServerSettings}
    <ServerSettingsScreen on:onClose={() => (showServerSettings = false)} />
  {/if}

</div>
