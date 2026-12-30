<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState, DevicePermissionState, GameMeta } from "../../../../shared/types";
  import { GAME_REGISTRY, getGameUnavailableReason } from "../../../../shared/types";
  import { onDestroy, onMount } from "svelte";
  import GameCardGrid from "../../components/GameCardGrid.svelte";
  import GameDetailView from "../../components/GameDetailView.svelte";
  import { getGameCardTheme } from "../../lib/gameCardThemes";
  import PlayerCustomizer from "../../components/PlayerCustomizer.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import { activityChip, colorBlindChip, displayChip, locationChip } from "../../lib/roomSetupChips";
  import Modal from "../../components/Modal.svelte";
  import {
    clearMicPermissionDenied,
    gameUsesMic,
    markMotionPermissionGranted,
    isMotionPermissionGrantedThisSession,
  } from "../../lib/permissions";
  import { ensureMicStream } from "../../lib/mediaResume";
  import { buildJoinUrl } from "../../lib/joinUrl";
  import { copyText, shareInvite } from "../../lib/native";
  import { tapHaptic } from "../../lib/haptics";
  import { showToast } from "../../stores/toast";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  let lobbyEl: HTMLDivElement | undefined;

  // ── Invite & copy room code ──────────────────────────────────────────────
  let sharing = false;
  async function invite() {
    if (sharing) return;
    sharing = true;
    const code = state.roomCode;
    const url = buildJoinUrl(code);
    const result = await shareInvite({
      title: "Join my Gamma party",
      text: url ? `Join my Gamma party — room code ${code}` : `Join my Gamma party — open Gamma and enter room code ${code}`,
      url,
    });
    sharing = false;
    if (result === "copied") showToast(url ? "Invite link copied" : `Room code ${code} copied`, "success", 2500);
    else if (result === "failed") showToast(`Share the room code: ${code}`, "info");
  }

  async function copyRoomCode() {
    const code = state.roomCode;
    if (!code) return;
    tapHaptic();
    const ok = await copyText(code);
    showToast(ok ? `Room code ${code} copied` : `Room code: ${code}`, ok ? "success" : "info", 2200);
  }

  // ── Player customization panel ───────────────────────────────────────────
  let showCustomizer = false;
  $: hasCustomIcon = !!(me?.iconDesign || me?.iconEmoji || me?.iconText || me?.iconBgColor);

  // ── Device permission consent ────────────────────────────────────────────
  const CONSENT_KEY = "gamma-device-consent";
  let showConsent = false;

  interface PermissionResult {
    mic: "granted" | "denied" | "skipped";
    motion: "granted" | "denied" | "skipped" | "not_needed";
  }
  let permResult: PermissionResult | null = null;
  let permissionMessage = "";
  let pendingSetupChoice: string | null = null;
  let setupChoiceTimer: ReturnType<typeof setTimeout> | null = null;

  type PermissionRequester = {
    requestPermission?: () => Promise<string>;
  };

  function getSensorPermissionRequesters(): Array<() => Promise<string>> {
    const requesters: Array<() => Promise<string>> = [];
    const motion = DeviceMotionEvent as unknown as PermissionRequester;
    const orientation = DeviceOrientationEvent as unknown as PermissionRequester;

    if (typeof motion.requestPermission === "function") {
      requesters.push(() => motion.requestPermission!());
    }
    if (typeof orientation.requestPermission === "function") {
      requesters.push(() => orientation.requestPermission!());
    }

    return requesters;
  }

  function needsMotionPermission(): boolean {
    return getSensorPermissionRequesters().length > 0;
  }

  async function requestMotionPermissions(): Promise<PermissionResult["motion"]> {
    const requesters = getSensorPermissionRequesters();
    if (requesters.length === 0) {
      markMotionPermissionGranted();
      return "not_needed";
    }

    // Kick off all Safari sensor permission requests from the same tap before
    // yielding, otherwise later requests can lose transient activation.
    const permissionPromises = requesters.map((requestPermission) => {
      try {
        return requestPermission();
      } catch {
        return Promise.resolve("denied");
      }
    });

    const permissions = await Promise.all(permissionPromises.map(async (permissionPromise) => {
      try {
        return await permissionPromise;
      } catch {
        return "denied";
      }
    }));

    if (permissions.some((permission) => permission !== "granted")) {
      return "denied";
    }

    markMotionPermissionGranted();
    return "granted";
  }

  function motionDeniedHelpText(): string {
    const isIPhoneSafari = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (!isIPhoneSafari) {
      return "Motion access was denied. Check browser permissions and make sure you are using HTTPS.";
    }

    return "Motion access was denied. On iPhone Safari, motion must be allowed from the tap itself. If it still fails, check Safari's Motion & Orientation Access setting for this device, then close and reopen Safari and try again.";
  }

  async function requestAllPermissions() {
    const result: PermissionResult = { mic: "skipped", motion: "not_needed" };
    permissionMessage = "";

    // Safari on iPhone requires motion/orientation permission to be requested
    // directly from the original tap. Request it before any awaited mic prompt.
    result.motion = await requestMotionPermissions();

    if (result.motion === "denied") {
      permissionMessage = motionDeniedHelpText();
    }

    // ── Microphone ──
    // CLI-13: this only obtains the *permission*. The stream is stopped
    // straight away so the mic indicator isn't lit for the whole session —
    // mic games warm and cache a stream on the Ready/Start/Instructions tap
    // so there is never a prompt or error mid-stage.
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        clearMicPermissionDenied();
        result.mic = "granted";
      }
    } catch {
      result.mic = "denied";
    }

    permResult = result;
    syncPermissionsToServer(result);
    try {
      localStorage.setItem(CONSENT_KEY, JSON.stringify(result));
    } catch { /* storage unavailable — non-critical */ }
    // CLI-26: keep the dialog open when motion was denied so the help text
    // is actually readable; the player dismisses it with "Continue".
    if (!permissionMessage) showConsent = false;
  }

  /**
   * CLI-13: a "granted" mic answer stored in localStorage may be stale (iOS
   * resets grants per page session; the user may have revoked it). Ask the
   * Permissions API where available before telling the server it's granted.
   */
  async function verifyStoredMicGrant(saved: PermissionResult): Promise<{ result: PermissionResult; needsReconsent: boolean }> {
    if (saved.mic !== "granted") return { result: saved, needsReconsent: false };
    try {
      // "microphone" isn't in every lib.dom PermissionName union yet.
      const status = await navigator.permissions?.query({ name: "microphone" } as unknown as PermissionDescriptor);
      if (status) {
        if (status.state === "granted") {
          clearMicPermissionDenied();
          return { result: saved, needsReconsent: false };
        }
        return {
          result: { ...saved, mic: status.state === "denied" ? "denied" : "skipped" },
          needsReconsent: status.state === "prompt",
        };
      }
    } catch { /* Permissions API unsupported for microphone — trust the stored answer */ }
    return { result: saved, needsReconsent: false };
  }

  function skipConsent() {
    permResult = { mic: "skipped", motion: needsMotionPermission() ? "skipped" : "not_needed" };
    permissionMessage = "";
    syncPermissionsToServer(permResult);
    try {
      localStorage.setItem(CONSENT_KEY, "skipped");
    } catch { /* storage unavailable — non-critical */ }
    showConsent = false;
  }

  function syncPermissionsToServer(result: PermissionResult | null) {
    if (!result) return;
    room.send("update_permissions", {
      mic: toPermissionState(result.mic),
      motion: result.motion === "not_needed" ? "granted" : toPermissionState(result.motion),
    });
  }

  function toPermissionState(
    value: "granted" | "denied" | "skipped",
  ): DevicePermissionState {
    return value === "granted" ? "granted" : value === "denied" ? "denied" : "unknown";
  }

  function permissionSummary(value: DevicePermissionState): string {
    return value === "granted"
      ? "Enabled"
      : value === "denied"
        ? "Denied"
        : "Not enabled";
  }

  // ── Game detail overlay & mode picker ───────────────────────────────────
  let detailGameId: string | null = null;
  $: detailGame = detailGameId ? GAME_REGISTRY.find((g) => g.id === detailGameId) ?? null : null;
  let modePickerGame: GameMeta | null = null;

  function openDetail(gameId: string) {
    detailGameId = gameId;
  }

  function closeDetail() {
    detailGameId = null;
  }

  // ── Selection mode: single game or playlist ──────────────────────────────
  type SelectionMode = "single" | "playlist";
  let selectionMode: SelectionMode = "single";

  // ── Derived state ─────────────────────────────────────────────────────────

  $: isHost = me?.id === state.hostSessionId;
  $: setupStep = state.setupStep ?? 0;
  $: setupDone = setupStep >= 5;
  $: selectedGameMeta = setupDone
    ? GAME_REGISTRY.find((g) => g.id === state.selectedGame)
    : null;
  $: selectedGameUnavailable = selectedGameMeta
    ? getGameUnavailableReason(selectedGameMeta, state)
    : null;
  $: allPlayersReady = [...state.players.values()].every(
    (p) => !p.isConnected || p.isReady || p.id === state.hostSessionId,
  );
  $: canStart = !!state.selectedGame && !selectedGameUnavailable && state.players.size >= 1 && allPlayersReady;
  $: hasQueue = (state.gameQueue?.length ?? 0) > 0;
  $: availableGames = GAME_REGISTRY.filter((g) => !getGameUnavailableReason(g, state));
  $: selectedModeMeta = selectedGameMeta?.modes?.find((m) => m.id === state.gameConfig.gameMode)
    ?? selectedGameMeta?.modes?.[0]
    ?? null;
  // Escape Maze P8: mirrors EscapeMazeGame.onLoad: teams need 4/8/12/16
  // connected players, every one with motion granted; otherwise it plays solo.
  $: mazeTeamIssue = (() => {
    const active = [...state.players.values()].filter((p) => p.isConnected);
    if (active.length < 4 || active.length % 4 !== 0) {
      return `Teams need 4, 8, 12 or 16 players (now ${active.length}).`;
    }
    const noMotion = active.filter((p) => p.motionPermission !== "granted").length;
    if (noMotion > 0) {
      return `${noMotion} ${noMotion === 1 ? "player needs" : "players need"} motion turned on for teams.`;
    }
    return "";
  })();

  const SETUP_STEP_LABELS: Record<number, string> = {
    1: "Host is choosing location…",
    2: "Host is choosing activity level…",
    3: "Host is choosing display setup…",
    4: "Host is choosing color-blind filter…",
  };

  // ── Actions ───────────────────────────────────────────────────────────────

  function warmMicForSelectedGame() {
    if (gameUsesMic(state.selectedGame) && me?.micPermission === "granted") {
      void ensureMicStream({ cache: true, fromGesture: true });
    }
  }

  function ready() {
    warmMicForSelectedGame();
    room.send("player_ready", {});
  }

  function unready() {
    room.send("player_unready", {});
  }

  // Host setup actions
  function sendSetup(patch: Record<string, unknown>) {
    room.send("update_setup", patch);
  }

  function selectLocation(mode: "same" | "remote") {
    sendSetup({ locationMode: mode, setupStep: 2 });
  }

  function selectActivity(level: "none" | "some" | "full") {
    sendSetup({ activityLevel: level, setupStep: 3 });
  }

  function selectDisplay(has: boolean) {
    sendSetup({ hasSecondaryDisplay: has, setupStep: 4 });
  }

  function selectColorBlind(enabled: boolean) {
    sendSetup({ colorBlindFilter: enabled, setupStep: 5 });
  }

  function chooseSetupOption(choiceId: string, apply: () => void) {
    if (setupChoiceTimer) {
      clearTimeout(setupChoiceTimer);
      setupChoiceTimer = null;
    }

    pendingSetupChoice = choiceId;
    setupChoiceTimer = setTimeout(() => {
      pendingSetupChoice = null;
      setupChoiceTimer = null;
      apply();
    }, 150);
  }

  function setupOptionClass(choiceId: string): string {
    return pendingSetupChoice === choiceId ? "is-pending" : "";
  }

  function resetSetup() {
    sendSetup({
      locationMode: "",
      activityLevel: "",
      hasSecondaryDisplay: false,
      colorBlindFilter: false,
      setupStep: 1,
    });
  }

  function applyGameSelection(id: string, gameMode?: string) {
    // If selecting a single game, clear any existing queue
    if (selectionMode === "single") {
      room.send("clear_queue", {});
    }
    room.send("select_game", gameMode ? { gameId: id, gameMode } : { gameId: id });
    modePickerGame = null;
    lobbyEl?.scrollTo({ top: 0, behavior: "smooth" });
  }

  function selectGame(id: string) {
    const meta = GAME_REGISTRY.find((g) => g.id === id);
    if (meta?.modes && meta.modes.length > 1) {
      modePickerGame = meta;
      return;
    }
    applyGameSelection(id);
  }

  function start() {
    warmMicForSelectedGame();
    room.send("start_game", {});
  }

  // CLI-16: kicking is destructive — confirm first.
  let kickTarget: PlayerState | null = null;
  function confirmKick() {
    if (kickTarget) room.send("kick_player", { targetId: kickTarget.id });
    kickTarget = null;
  }

  function updateConfig(patch: Record<string, unknown>) {
    room.send("update_config", patch);
  }

  // CLI-25: steppers send relative changes; the server clamps to the selected
  // game's real bounds and the displayed value always comes from state.
  // Only the round count is host-adjustable; every other game setting is fixed.
  const ROUNDS_UI_MAX = 10;
  $: roundsUiMin = selectedModeMeta?.minRounds ?? selectedGameMeta?.minRounds ?? 1;
  $: roundsUiMax = selectedModeMeta?.maxRounds ?? selectedGameMeta?.maxRounds ?? ROUNDS_UI_MAX;
  $: recommendedRounds = selectedModeMeta?.defaultRounds ?? selectedGameMeta?.defaultRounds ?? roundsUiMin;
  $: canAdjustRounds = roundsUiMax > roundsUiMin;
  function stepRounds(delta: number) {
    const next = Math.max(roundsUiMin, Math.min(roundsUiMax, state.gameConfig.roundCount + delta));
    if (next !== state.gameConfig.roundCount) updateConfig({ roundCount: next });
  }

  /**
   * Build a random playlist of `count` games from the available pool.
   * Shuffles and picks up to `count` games that match the current setup + player count.
   */
  function buildRandomPlaylist(count: number) {
    const pool = [...availableGames];
    // Fisher-Yates shuffle
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    const selected = pool.slice(0, Math.min(count, pool.length));
    const queue = selected.map((g) => g.id);
    room.send("set_queue", { queue });
    selectionMode = "playlist";
  }

  function clearQueue() {
    room.send("clear_queue", {});
    selectionMode = "single";
  }

  // Start setup on first render if host and not yet started
  onMount(() => {
    if (isHost && setupStep === 0) {
      sendSetup({ setupStep: 1 });
    }

    // Show device consent dialog if we haven't asked before.
    // On iOS Safari, motion/orientation permissions are per-page-session
    // (they reset on reload), so we must re-request even if localStorage
    // says "granted" when the actual browser permission wasn't obtained
    // in this session.
    try {
      const saved = localStorage.getItem(CONSENT_KEY);
      if (!saved) {
        showConsent = true;
      } else if (saved === "skipped") {
        permResult = { mic: "skipped", motion: needsMotionPermission() ? "skipped" : "not_needed" };
        syncPermissionsToServer(permResult);
      } else {
        const parsed = JSON.parse(saved) as PermissionResult;
        if (!parsed || typeof parsed !== "object") throw new Error("bad consent record");

        // If cached result claims motion was granted but we're on a
        // platform that gates it behind requestPermission (iOS) and
        // the permission hasn't been obtained this page session, we
        // must re-prompt so motion events actually fire.
        const motionNeedsRerequest =
          parsed.motion === "granted" &&
          needsMotionPermission() &&
          !isMotionPermissionGrantedThisSession();

        if (motionNeedsRerequest) {
          showConsent = true;
        } else {
          void verifyStoredMicGrant(parsed).then(({ result: verified, needsReconsent }) => {
            permResult = verified;
            syncPermissionsToServer(verified);
            if (needsReconsent) showConsent = true;
          });
        }
      }
    } catch {
      showConsent = true;
    }
  });

  onDestroy(() => {
    if (setupChoiceTimer) {
      clearTimeout(setupChoiceTimer);
      setupChoiceTimer = null;
    }
  });
</script>

<div bind:this={lobbyEl} class="lobby relative z-10 flex flex-1 flex-col items-center gap-5 overflow-y-auto px-4 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] pt-4 touch-manipulation" data-testid="phone-lobby">

  <!-- ── Device permission consent (CLI-11 accessible dialog) ───────── -->
  {#if showConsent}
    <Modal
      title="Enable game features"
      description="Some games use your microphone and your phone's motion sensors. Allow them once here — games only switch them on while they're actually in use."
      testId="consent-dialog"
      on:close={skipConsent}
    >
      <ul class="space-y-2 text-sm text-app-secondary">
        <li class="flex items-start gap-2"><Icon name="mic" size={20} class="shrink-0" /><span><strong class="text-app-primary">Microphone</strong> — singing, sound and voice games.</span></li>
        <li class="flex items-start gap-2"><Icon name="motion" size={20} class="shrink-0" /><span><strong class="text-app-primary">Motion</strong> — shake, tilt and quick-draw games.</span></li>
      </ul>
      {#if permissionMessage}
        <p class="form-error mt-4" role="alert">{permissionMessage}</p>
      {/if}
      <svelte:fragment slot="actions">
        {#if permissionMessage}
          <button type="button" class="btn btn-secondary" on:click={() => (showConsent = false)}>Continue</button>
          <button type="button" class="btn btn-primary" on:click={requestAllPermissions}>Try again</button>
        {:else}
          <button type="button" class="btn btn-ghost" on:click={skipConsent}>Skip for now</button>
          <button type="button" class="btn btn-primary" data-autofocus on:click={requestAllPermissions}>Enable Permissions</button>
        {/if}
      </svelte:fragment>
    </Modal>
  {/if}

  <!-- ── Kick confirmation (CLI-16) ─────────────────────────────────── -->
  {#if kickTarget}
    <Modal
      title={`Remove ${kickTarget.name}?`}
      description="They'll be disconnected and can't rejoin this room with the same name."
      testId="kick-dialog"
      on:close={() => (kickTarget = null)}
    >
      <svelte:fragment slot="actions">
        <button type="button" class="btn btn-secondary" data-autofocus on:click={() => (kickTarget = null)}>Cancel</button>
        <button type="button" class="btn btn-danger" on:click={confirmKick} data-testid="confirm-kick-btn">Remove</button>
      </svelte:fragment>
    </Modal>
  {/if}

  <!-- ── Multi-mode picker popup ────────────────────────────────────── -->
  {#if modePickerGame && modePickerGame.modes}
    <Modal
      title={`Choose ${modePickerGame.label} mode`}
      description="This game has multiple ways to play. Pick a mode to continue."
      testId="mode-picker-dialog"
      on:close={() => (modePickerGame = null)}
    >
      <div class="space-y-3">
        {#each modePickerGame.modes as mode (mode.id)}
          {@const activeMode = state.selectedGame === modePickerGame.id && state.gameConfig.gameMode === mode.id}
          <button
            type="button"
            class="setup-option mode-option"
            class:is-pending={activeMode}
            data-testid={`mode-option-${mode.id}`}
            on:click={() => modePickerGame && applyGameSelection(modePickerGame.id, mode.id)}
          >
            <span class="text-left">
              <span class="setup-title">{mode.label}</span>
              <span class="setup-desc">{mode.description}</span>
              {#if modePickerGame.id === "registry-04-escape-maze" && mode.id === "team" && mazeTeamIssue}
                <span class="mt-1 block text-xs text-app-faint">{mazeTeamIssue} Until then it plays solo.</span>
              {/if}
            </span>
          </button>
        {/each}
      </div>
      <svelte:fragment slot="actions">
        <button type="button" class="btn btn-ghost" on:click={() => (modePickerGame = null)}>Cancel</button>
      </svelte:fragment>
    </Modal>
  {/if}

  <!-- ── Game detail overlay ─────────────────────────────────────────── -->
  {#if detailGame}
    {@const dTheme = getGameCardTheme(detailGame.id)}
    {@const dUnavailable = getGameUnavailableReason(detailGame, state)}
    <GameDetailView
      game={detailGame}
      accent={dTheme.accent}
      artBg={dTheme.bg}
      artBgLight={dTheme.bgLight}
      {isHost}
      isSelected={state.selectedGame === detailGame.id}
      unavailableReason={dUnavailable}
      on:back={closeDetail}
      on:select={(e) => { closeDetail(); selectGame(e.detail.gameId); }}
    />
  {/if}

  <!-- ── Room code ───────────────────────────────────────────────────── -->
  <header class="code-ticket animate-pop-in">
    <button
      type="button"
      class="code-copy-btn min-w-0 flex-1 text-left"
      on:click={copyRoomCode}
      aria-label={`Copy room code ${state.roomCode}`}
      title="Tap to copy room code"
      data-testid="lobby-room-code-btn"
    >
      <span class="eyebrow block">Room code · tap to copy</span>
      <span class="wordmark room-code block" data-testid="lobby-room-code">{state.roomCode}</span>
    </button>
    <button type="button" class="btn btn-secondary btn-sm invite-btn" on:click={invite} disabled={sharing} data-testid="invite-btn">
      <svg viewBox="0 0 20 20" fill="currentColor" class="h-4 w-4" aria-hidden="true"><path d="M13 4.5a2.5 2.5 0 1 1 .7 1.74L7.94 9.12a2.52 2.52 0 0 1 0 1.76l5.76 2.88a2.5 2.5 0 1 1-.67 1.34l-5.76-2.88a2.5 2.5 0 1 1 0-4.44l5.76-2.88A2.5 2.5 0 0 1 13 4.5Z"/></svg>
      Invite
    </button>
  </header>

  {#if !setupDone}
    <!-- ── Setup in progress ───────────────────────────────────────── -->
    {#if isHost}
      <section class="w-full max-w-sm" aria-labelledby="setup-heading">
        <div class="mb-4 flex items-center justify-center gap-1.5" aria-hidden="true">
          {#each [1, 2, 3, 4] as step}
            <span class="h-1.5 rounded-full transition-all {step === setupStep ? 'w-8 bg-[var(--accent)]' : step < setupStep ? 'w-4 bg-[var(--accent)] opacity-60' : 'w-4 bg-app-surface-dim'}"></span>
          {/each}
        </div>
        <p class="eyebrow text-center">Step {setupStep} of 4</p>
        {#if setupStep === 1}
          <h2 id="setup-heading" class="setup-heading">Are you all in the same room?</h2>
          <div class="space-y-3">
            <button type="button" class={`setup-option ${setupOptionClass("location-same")}`} on:click={() => chooseSetupOption("location-same", () => selectLocation("same"))}>
              <IconTile name="home" />
              <span class="text-left">
                <span class="setup-title">Together</span>
                <span class="setup-desc">Everyone is in the same physical room</span>
              </span>
            </button>
            <button type="button" class={`setup-option ${setupOptionClass("location-remote")}`} on:click={() => chooseSetupOption("location-remote", () => selectLocation("remote"))}>
              <IconTile name="globe" />
              <span class="text-left">
                <span class="setup-title">Remote</span>
                <span class="setup-desc">Players are in different locations</span>
              </span>
            </button>
          </div>

        {:else if setupStep === 2}
          <h2 id="setup-heading" class="setup-heading">How active?</h2>
          <div class="space-y-3">
            <button type="button" data-testid="setup-activity-none" class={`setup-option ${setupOptionClass("activity-none")}`} on:click={() => chooseSetupOption("activity-none", () => selectActivity("none"))}>
              <IconTile name="sofa" />
              <span class="text-left">
                <span class="setup-title">None</span>
                <span class="setup-desc">Stay seated — all phone-based games</span>
              </span>
            </button>
            <button type="button" class={`setup-option ${setupOptionClass("activity-some")}`} on:click={() => chooseSetupOption("activity-some", () => selectActivity("some"))}>
              <IconTile name="walk" />
              <span class="text-left">
                <span class="setup-title">Some</span>
                <span class="setup-desc">Light movement — passing phones, standing up</span>
              </span>
            </button>
            <button type="button" class={`setup-option ${setupOptionClass("activity-full")}`} on:click={() => chooseSetupOption("activity-full", () => selectActivity("full"))}>
              <IconTile name="run" />
              <span class="text-left">
                <span class="setup-title">Full</span>
                <span class="setup-desc">Running, shaking, physical challenges</span>
              </span>
            </button>
          </div>

        {:else if setupStep === 3}
          <h2 id="setup-heading" class="setup-heading">Using a shared screen?</h2>
          <div class="space-y-3">
            <button type="button" class={`setup-option ${setupOptionClass("display-yes")}`} on:click={() => chooseSetupOption("display-yes", () => selectDisplay(true))}>
              <IconTile name="tv" />
              <span class="text-left">
                <span class="setup-title">Yes</span>
                <span class="setup-desc">TV, laptop, or projector as a shared display</span>
              </span>
            </button>
            <button type="button" class={`setup-option ${setupOptionClass("display-no")}`} on:click={() => chooseSetupOption("display-no", () => selectDisplay(false))}>
              <IconTile name="phone" />
              <span class="text-left">
                <span class="setup-title">Phone only</span>
                <span class="setup-desc">Everyone plays on their own phone — no shared screen</span>
              </span>
            </button>
          </div>

        {:else if setupStep === 4}
          <h2 id="setup-heading" class="setup-heading">Color-blind friendly filter?</h2>
          <div class="space-y-3">
            <button type="button" data-testid="setup-colorblind-off" class={`setup-option ${setupOptionClass("colorblind-off")}`} on:click={() => chooseSetupOption("colorblind-off", () => selectColorBlind(false))}>
              <IconTile name="dice" />
              <span class="text-left">
                <span class="setup-title">All games</span>
                <span class="setup-desc">Include every game, including color-matching games</span>
              </span>
            </button>
            <button type="button" data-testid="setup-colorblind-on" class={`setup-option ${setupOptionClass("colorblind-on")}`} on:click={() => chooseSetupOption("colorblind-on", () => selectColorBlind(true))}>
              <IconTile name="eye" />
              <span class="text-left">
                <span class="setup-title">Color-blind friendly</span>
                <span class="setup-desc">Omit color-based games like Paint Match & Grid Tap Colors</span>
              </span>
            </button>
          </div>
        {/if}
      </section>
    {:else}
      <div class="panel w-full max-w-sm p-6 text-center">
        <span class="spinner mx-auto block" aria-hidden="true"></span>
        <h1 class="mt-4 text-xl font-extrabold text-app-primary">Setting up…</h1>
        <p class="mt-1 text-sm text-app-muted" role="status">
          {SETUP_STEP_LABELS[state.setupStep ?? 1] ?? "Host is completing setup…"}
        </p>
      </div>
    {/if}

  {:else}
    <!-- ── Setup done — lobby ──────────────────────────────────────── -->
    <div class="w-full max-w-sm text-center">
      <h1 class="text-2xl font-extrabold tracking-tight text-app-primary">
        {isHost ? "Pick a game" : "Waiting for host…"}
      </h1>
      <div class="mt-2 flex flex-wrap items-center justify-center gap-1.5">
        {#each [locationChip(state.locationMode), activityChip(state.activityLevel), displayChip(state.hasSecondaryDisplay)] as chip (chip.icon)}
          <span class="chip"><Icon name={chip.icon} class="chip-icon" />{chip.label}</span>
        {/each}
        {#if state.colorBlindFilter}
          {@const cbChip = colorBlindChip(true)}
          <span class="chip chip-accent" data-testid="chip-colorblind"><Icon name={cbChip.icon} class="chip-icon" />{cbChip.label}</span>
        {/if}
        {#if isHost}
          <button type="button" class="btn btn-ghost btn-sm !min-h-[2.25rem] !px-3" on:click={resetSetup}>Change</button>
        {/if}
      </div>
    </div>

    {#if showCustomizer}
      <div class="panel w-full max-w-sm p-5">
        <PlayerCustomizer {room} {me} on:done={() => (showCustomizer = false)} />
      </div>
    {/if}

    <!-- Player list (before game selection so it's visible on phones) -->
    <section class="panel w-full max-w-sm p-4" aria-labelledby="players-heading">
      <div class="mb-2 flex items-center justify-between gap-2">
        <h2 id="players-heading" class="text-sm font-bold text-app-primary">Players <span class="text-app-muted">({state.players.size})</span></h2>
        <button
          type="button"
          class="btn btn-sm {showCustomizer ? 'btn-primary' : 'btn-secondary'}"
          aria-expanded={showCustomizer}
          on:click={() => (showCustomizer = !showCustomizer)}
        >{hasCustomIcon ? "Edit icon" : "Set icon"}</button>
      </div>
      <ul class="divide-y divide-app">
        {#each [...state.players.values()] as p (p.id)}
          <li class="flex min-h-[3.25rem] items-center justify-between gap-2 py-1.5">
            <span class="flex min-w-0 items-center gap-2.5">
              <span class="relative">
                <PlayerIcon player={p} size={36} />
                {#if !p.isConnected}<span class="status-dot is-away absolute -bottom-0.5 -right-0.5" title="Reconnecting"></span>{/if}
              </span>
              <span class="truncate text-sm {p.id === me?.id ? 'font-bold text-app-accent' : 'font-semibold text-app-secondary'}">
                {p.name}{p.id === me?.id ? " (you)" : ""}
              </span>
            </span>
            <span class="flex shrink-0 items-center gap-1.5">
              {#if p.id === state.hostSessionId}
                <span class="chip chip-accent"><Icon name="crown" class="chip-icon" />Host</span>
              {:else if p.isReady}
                <span class="chip chip-success">Ready</span>
              {:else}
                <span class="text-xs font-semibold text-app-faint">Not ready</span>
              {/if}
              {#if isHost && p.id !== me?.id}
                <button
                  type="button"
                  class="icon-btn icon-btn-sm icon-btn-danger"
                  aria-label={`Remove ${p.name}`}
                  title="Remove player"
                  on:click={() => (kickTarget = p)}
                  data-testid="kick-btn"
                >
                  <svg viewBox="0 0 20 20" fill="currentColor" class="h-4 w-4" aria-hidden="true"><path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z"/></svg>
                </button>
              {/if}
            </span>
          </li>
        {/each}
      </ul>

      {#if me}
        <div class="mt-3 flex items-center justify-between gap-2 border-t border-app pt-3 text-xs">
          <span class="flex flex-wrap gap-1.5">
            <span class="chip {me.micPermission === 'granted' ? 'chip-success' : ''}"><Icon name="mic" class="chip-icon" />Mic: {permissionSummary(me.micPermission)}</span>
            <span class="chip {me.motionPermission === 'granted' ? 'chip-success' : ''}"><Icon name="motion" class="chip-icon" />Motion: {permissionSummary(me.motionPermission)}</span>
          </span>
          {#if me.micPermission !== "granted" || me.motionPermission !== "granted"}
            <button type="button" class="btn btn-ghost btn-sm shrink-0" on:click={() => (showConsent = true)}>Enable</button>
          {/if}
        </div>
      {/if}
    </section>

    <!-- Host: selected game options (near top, rounds-only) + start button. Others: ready. -->
    {#if isHost}
      {#if state.selectedGame && selectedGameMeta}
        <section class="panel w-full max-w-sm space-y-3 p-4" style="border-color: var(--border-accent)" aria-label="Selected game settings" data-testid="selected-game-panel">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="eyebrow">Selected game</p>
              <p class="truncate text-lg font-extrabold text-app-primary">{selectedGameMeta.label}</p>
            </div>
            {#if selectedModeMeta && selectedGameMeta.modes && selectedGameMeta.modes.length > 1}
              <button
                type="button"
                class="btn btn-secondary btn-sm shrink-0"
                data-testid="change-mode-btn"
                on:click={() => (modePickerGame = selectedGameMeta ?? null)}
              >{selectedModeMeta.label}</button>
            {/if}
          </div>

          {#if state.selectedGame === "registry-04-escape-maze" && state.gameConfig.gameMode === "team" && mazeTeamIssue}
            <p class="text-xs text-app-muted" data-testid="maze-team-hint">{mazeTeamIssue} Until then it plays solo.</p>
          {/if}

          {#if canAdjustRounds}
            <div class="config-row border-t border-app pt-2">
              <span class="text-left" id="cfg-rounds">
                <span class="block text-sm font-semibold text-app-secondary">Rounds</span>
                <span class="block text-xs text-app-faint">Recommended: {recommendedRounds}</span>
              </span>
              <span class="stepper" role="group" aria-labelledby="cfg-rounds">
                <button type="button" class="icon-btn icon-btn-sm" aria-label="Fewer rounds" on:click={() => stepRounds(-1)} disabled={state.gameConfig.roundCount <= roundsUiMin}>−</button>
                <output class="stepper-value" aria-live="polite" data-testid="config-rounds">{state.gameConfig.roundCount}</output>
                <button type="button" class="icon-btn icon-btn-sm" aria-label="More rounds" on:click={() => stepRounds(1)} disabled={state.gameConfig.roundCount >= roundsUiMax}>+</button>
              </span>
            </div>
          {/if}

          <div class="config-row border-t border-app pt-2">
            <span class="text-left" id="cfg-relaxed-timers">
              <span class="block text-sm font-semibold text-app-secondary">Relaxed timers</span>
              <span class="block text-xs text-app-faint">1.5× time to write, draw &amp; vote</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={!!state.gameConfig.relaxedTimers}
              aria-labelledby="cfg-relaxed-timers"
              class="btn btn-sm {state.gameConfig.relaxedTimers ? 'btn-primary' : 'btn-secondary'}"
              data-testid="config-relaxed-timers"
              on:click={() => updateConfig({ relaxedTimers: !state.gameConfig.relaxedTimers })}
            >
              {state.gameConfig.relaxedTimers ? "On (1.5×)" : "Off"}
            </button>
          </div>

          <button
            type="button"
            class="btn btn-lg btn-block {canStart ? 'btn-primary' : 'btn-secondary'}"
            disabled={!canStart}
            on:click={start}
            data-testid="start-btn"
          >{canStart ? `Start ${selectedGameMeta.label}` : selectedGameUnavailable ? selectedGameUnavailable : !allPlayersReady ? "Waiting for players to ready up…" : "Start game"}</button>
        </section>
      {/if}
    {:else}
      <div class="w-full max-w-sm">
        <button
          type="button"
          class="btn btn-lg btn-block {me?.isReady ? 'btn-success' : 'btn-primary'}"
          aria-pressed={!!me?.isReady}
          on:click={me?.isReady ? unready : ready}
          data-testid="ready-btn"
        >{#if me?.isReady}<Icon name="check" mono size={20} />Ready (tap to undo){:else}Ready Up{/if}</button>
      </div>
    {/if}

    <!-- Game selection -->
    {#if isHost}
      <div class="segmented" role="group" aria-label="Selection mode">
        <button type="button" class:active={selectionMode === "single"} aria-pressed={selectionMode === "single"} on:click={() => { selectionMode = "single"; clearQueue(); }}>Single Game</button>
        <button type="button" class:active={selectionMode === "playlist"} aria-pressed={selectionMode === "playlist"} on:click={() => (selectionMode = "playlist")}>Playlist</button>
      </div>

      {#if selectionMode === "playlist"}
        <section class="w-full max-w-sm space-y-3">
          <p class="text-center text-sm text-app-muted">
            Random games that fit your setup ({availableGames.length} available)
          </p>
          <div class="grid grid-cols-3 gap-2">
            {#each [[4, "Quick 4"], [8, "Party 8"], [12, "Marathon 12"]] as [count, label]}
              {@const active = hasQueue && (state.gameQueue?.length ?? 0) === count}
              <button
                type="button"
                class="btn {active ? 'btn-primary' : 'btn-secondary'} !px-2"
                aria-pressed={active}
                on:click={() => buildRandomPlaylist(Number(count))}
                disabled={availableGames.length === 0}
              >{label}</button>
            {/each}
          </div>

          {#if hasQueue}
            <div class="panel p-3">
              <div class="mb-1 flex items-center justify-between">
                <p class="eyebrow">Queue · {state.gameQueue?.length ?? 0} games</p>
                <button type="button" class="btn btn-ghost btn-sm !min-h-[2.25rem]" on:click={clearQueue}>Clear</button>
              </div>
              <ol class="space-y-1">
                {#each (state.gameQueue ?? []) as gameId, i}
                  {@const meta = GAME_REGISTRY.find((g) => g.id === gameId)}
                  <li class="flex items-center gap-2 text-sm {i === (state.queueIndex ?? 0) ? 'font-bold text-app-primary' : 'text-app-muted'}">
                    <span class="w-5 text-right font-mono text-xs text-app-faint">{i + 1}.</span>
                    <span class="truncate">{meta?.label ?? gameId}</span>
                    {#if i === (state.queueIndex ?? 0)}<span class="chip chip-accent ml-auto">Up next</span>{/if}
                  </li>
                {/each}
              </ol>
            </div>
          {/if}
        </section>
      {:else}
        <div class="w-full max-w-3xl">
          <GameCardGrid {state} on:select={(e) => selectGame(e.detail.gameId)} on:detail={(e) => openDetail(e.detail.gameId)} />
        </div>
      {/if}
    {:else}
      <!-- Non-host view -->
      {#if hasQueue}
        <section class="panel w-full max-w-sm p-3">
          <p class="eyebrow mb-1">Playlist · {state.gameQueue?.length ?? 0} games</p>
          <ol class="space-y-1">
            {#each (state.gameQueue ?? []) as gameId, i}
              {@const meta = GAME_REGISTRY.find((g) => g.id === gameId)}
              <li class="flex items-center gap-2 text-sm {i === (state.queueIndex ?? 0) ? 'font-bold text-app-primary' : 'text-app-muted'}">
                <span class="w-5 text-right font-mono text-xs text-app-faint">{i + 1}.</span>
                <span class="truncate">{meta?.label ?? gameId}</span>
                {#if i === (state.queueIndex ?? 0)}<span class="chip chip-accent ml-auto">Up next</span>{/if}
              </li>
            {/each}
          </ol>
        </section>
      {:else}
        {#if selectedGameMeta}
          <div class="panel w-full max-w-sm p-4 text-center" style="border-color: var(--border-accent)">
            <p class="eyebrow">Selected game</p>
            <p class="mt-1 text-lg font-extrabold text-app-primary">{selectedGameMeta.label}</p>
          </div>
        {:else}
          <p class="text-center text-sm text-app-muted" role="status">Host is picking a game…</p>
        {/if}

        <div class="w-full max-w-3xl">
          <GameCardGrid {state} readonly={true} on:detail={(e) => openDetail(e.detail.gameId)} />
        </div>
      {/if}
    {/if}
  {/if}
</div>

<style>
  /* Room code "ticket": the code in big gradient type + an invite button. */
  .code-ticket {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    width: 100%;
    max-width: 24rem;
    padding: 0.85rem 0.9rem 0.85rem 1.25rem;
    border-radius: var(--radius-lg);
    background:
      radial-gradient(120% 140% at 0% 0%, color-mix(in srgb, var(--accent) 22%, transparent), transparent 60%),
      var(--bg-surface);
    border: 1px dashed color-mix(in srgb, var(--accent) 45%, var(--border-default));
  }
  .code-copy-btn {
    background: transparent;
    border: 0;
    padding: 0;
    cursor: pointer;
    border-radius: var(--radius-sm);
    transition: transform 120ms ease, opacity 120ms ease;
    -webkit-tap-highlight-color: transparent;
  }
  .code-copy-btn:active {
    transform: scale(0.97);
    opacity: 0.85;
  }
  .room-code {
    font-size: 3rem;
    line-height: 0.95;
    letter-spacing: 0.16em;
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .invite-btn { flex: none; }

  .setup-heading {
    margin: 0.25rem 0 1rem;
    text-align: center;
    font-size: 1.35rem;
    font-weight: 800;
    letter-spacing: -0.01em;
    color: var(--text-primary);
  }

  .setup-option {
    display: flex;
    align-items: center;
    gap: 1rem;
    width: 100%;
    min-height: 96px;
    padding: 1.1rem 1.25rem;
    border-radius: var(--radius-lg, 16px);
    border: 2px solid var(--border-default);
    background: var(--bg-surface);
    color: var(--text-primary);
    transition: border-color 150ms ease, background-color 150ms ease, transform 120ms ease, box-shadow 150ms ease;
  }
  @media (hover: hover) and (pointer: fine) {
    .setup-option:hover { border-color: var(--accent); }
  }
  .setup-option:focus-visible { outline: none; box-shadow: var(--ring-focus); }
  .setup-option:active,
  .setup-option.is-pending {
    border-color: var(--accent);
    background: var(--accent-glow);
    transform: scale(0.99);
  }
  .setup-title { display: block; font-size: 1.1rem; font-weight: 800; }
  .setup-desc { display: block; font-size: 0.875rem; color: var(--text-muted); }
  .setup-option.is-pending .setup-desc { color: var(--accent-text); }

  .segmented {
    display: inline-flex;
    gap: 0.25rem;
    padding: 0.25rem;
    border-radius: 999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .segmented button {
    min-height: 2.5rem;
    padding: 0 1.1rem;
    border-radius: 999px;
    font-size: 0.875rem;
    font-weight: 700;
    color: var(--text-muted);
    transition: background-color 150ms ease, color 150ms ease;
  }
  .segmented button.active { background: var(--accent-strong); color: #fff; }
  .segmented button:focus-visible { outline: none; box-shadow: var(--ring-focus); }

  .mode-option {
    min-height: 76px;
    padding: 0.9rem 1.05rem;
  }

  .config-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    min-height: 3.25rem;
  }
  .stepper { display: inline-flex; align-items: center; gap: 0.5rem; }
  .stepper-value { min-width: 3rem; text-align: center; font-weight: 800; font-variant-numeric: tabular-nums; color: var(--text-primary); }
  .stepper :global(.icon-btn) { font-size: 1.25rem; font-weight: 700; }
</style>
