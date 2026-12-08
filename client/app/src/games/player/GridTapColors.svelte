<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 12). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  type SubPhase =
    | "setup"
    | "waiting_admin"
    | "white_ready"
    | "player_announce"
    | "countdown"
    | "waiting"
    | "speed_tap"
    | "group_results"
    | "round_scores";

  interface Lane {
    playerId: string;
    playerName: string;
    color: string | null;
  }

  interface GroupResult {
    playerId: string;
    playerName: string;
    completionTimeMs?: number;
    averageTapTimeMs?: number;
    fastestTapTimeMs?: number;
    tapCount?: number;
    completed?: boolean;
    timedOut?: boolean;
  }

  let subPhase: SubPhase = "setup";
  let displayNumber = 0;
  let myColor = "";
  let totalTaps = 10;
  let gridLayout = { cols: 2, rows: 1 };
  let isLit = false;
  let litColor = "";
  /** G10-5: the lit phone shows the ACTIVE racer's progress, not its owner's. */
  let litPlayerName = "";
  let litTapCount = 0;
  let litTotalTaps = 0;
  let litLastTapMs = 0;
  let myTapCount = 0;
  let lastTapTimeMs = 0;
  let isMyTurn = false;
  /** Head-to-head: the colour my lights are shown in (null in solo play). */
  let myLaneColor: string | null = null;
  let isPractice = false;
  let tapLockedUntil = 0;
  let announcePlayerNames: string[] = [];
  let announceCountdown = 10;
  let announceTimer: ReturnType<typeof setInterval> | null = null;
  let groupResults: GroupResult[] = [];
  let roundScores: Record<string, number> = {};
  let musicPlaying = false;

  $: isHost = me?.id === state.hostSessionId;
  $: tapProgressPct = litTotalTaps > 0 ? (litTapCount / litTotalTaps) * 100 : 0;
  $: myProgressPct = totalTaps > 0 ? (myTapCount / totalTaps) * 100 : 0;

  function clearAnnounceTimer() {
    if (announceTimer) {
      clearInterval(announceTimer);
      announceTimer = null;
    }
  }

  function onSetup(data: {
    totalTaps: number;
    gridLayout?: { cols: number; rows: number };
  }) {
    totalTaps = data.totalTaps;
    if (data.gridLayout) gridLayout = data.gridLayout;
    subPhase = "setup";
  }

  function onPhoneAssignment(data: {
    displayNumber: number;
    color: string;
    gridLayout?: { cols: number; rows: number };
  }) {
    displayNumber = data.displayNumber;
    myColor = data.color;
    if (data.gridLayout) gridLayout = data.gridLayout;
    subPhase = "setup";
  }

  function onWaitingForAdmin() {
    subPhase = "waiting_admin";
  }

  function onRoundStart(data: { totalTaps: number; practice?: boolean }) {
    totalTaps = data.totalTaps;
    isPractice = !!data.practice;
    myTapCount = 0;
    lastTapTimeMs = 0;
    isLit = false;
    litColor = "";
    groupResults = [];
    subPhase = "white_ready";
  }

  function laneColorFor(lanes: Lane[] | undefined): string | null {
    return lanes?.find((lane) => lane.playerId === me?.id)?.color ?? null;
  }

  function onPlayerAnnounce(data: {
    playerIds: string[];
    playerNames: string[];
    lanes?: Lane[];
    readyDurationMs: number;
    gridLayout?: { cols: number; rows: number };
  }) {
    announcePlayerNames = data.playerNames;
    isMyTurn = data.playerIds.includes(me?.id ?? "");
    myLaneColor = laneColorFor(data.lanes);
    if (data.gridLayout) gridLayout = data.gridLayout;
    announceCountdown = Math.ceil(data.readyDurationMs / 1000);
    clearAnnounceTimer();
    announceTimer = setInterval(() => {
      announceCountdown = Math.max(0, announceCountdown - 1);
      if (announceCountdown <= 0) {
        clearAnnounceTimer();
      }
    }, 1000);
    subPhase = "player_announce";
  }

  function onGroupStart(data: { playerIds: string[]; lanes?: Lane[] }) {
    isMyTurn = data.playerIds.includes(me?.id ?? "");
    myLaneColor = laneColorFor(data.lanes);
    myTapCount = 0;
    lastTapTimeMs = 0;
    isLit = false;
    litColor = "";
    clearAnnounceTimer();
    subPhase = isMyTurn ? "countdown" : "waiting";
  }

  function onPhoneLight(data: {
    color: string;
    lit: boolean;
    playerName?: string;
    tapNumber?: number;
    totalTaps?: number;
    lastTapTimeMs?: number;
  }) {
    isLit = data.lit;
    litColor = data.color;
    if (data.lit) {
      litPlayerName = data.playerName ?? "";
      litTapCount = data.tapNumber ?? 0;
      litTotalTaps = data.totalTaps ?? totalTaps;
      litLastTapMs = data.lastTapTimeMs ?? 0;
      tapLockedUntil = 0;
      subPhase = "speed_tap";
    } else if (isMyTurn) {
      subPhase = "waiting";
    }
  }

  function onTapConfirmed(data: {
    playerId: string;
    tapNumber: number;
    tapTimeMs: number;
    totalTaps: number;
  }) {
    // Only my own tap confirmations should advance my progress. Previously the
    // gate was `data.playerId !== activePlayerIds[0]`, which made every player
    // except the first in a concurrent group ignore their own confirmations.
    if (data.playerId !== me?.id) return;
    totalTaps = data.totalTaps;
    lastTapTimeMs = data.tapTimeMs;
    myTapCount = data.tapNumber;
  }

  function onPlayerComplete(data: { playerId: string }) {
    // G10-1: leave `isLit` alone. The server unlights the finishing tap's
    // phone with its own grid_phone_light; THIS phone may be another racer's
    // current target, and blanking it here stranded that racer until the cap.
    if (data.playerId === me?.id && !isLit) subPhase = "waiting";
  }

  function onGroupResults(data: { results: GroupResult[] }) {
    groupResults = data.results;
    subPhase = "group_results";
  }

  function onRoundScores(data: { scores: Record<string, number>; practice?: boolean }) {
    roundScores = data.scores;
    isPractice = !!data.practice;
    subPhase = "round_scores";
  }

  function onMusic(data: { action: string }) {
    musicPlaying = data.action === "play";
  }

  function handlePhoneTap() {
    if (!isLit) return;
    // One tap per light: ignore the burst a single press can produce until the
    // server answers (it unlights this phone and lights the next target).
    const now = Date.now();
    if (now < tapLockedUntil) return;
    tapLockedUntil = now + 250;
    room.send("game_input", {
      action: "tap",
      phoneIndex: displayNumber - 1,
    });
  }

  function handleAdminGridReady() {
    room.send("game_input", { action: "admin_grid_ready" });
  }

  onMount(() => {
    unsubs = [
      room.onMessage("grid_setup", onSetup),
      room.onMessage("grid_phone_assignment", onPhoneAssignment),
      room.onMessage("grid_round_start", onRoundStart),
      room.onMessage("grid_phone_light", onPhoneLight),
      room.onMessage("grid_tap_confirmed", onTapConfirmed),
      room.onMessage("grid_player_complete", onPlayerComplete),
      room.onMessage("grid_group_start", onGroupStart),
      room.onMessage("grid_group_results", onGroupResults),
      room.onMessage("grid_round_scores", onRoundScores),
      room.onMessage("grid_music", onMusic),
      room.onMessage("grid_player_announce", onPlayerAnnounce),
      room.onMessage("grid_waiting_for_admin", onWaitingForAdmin),
    ];
    // G10-2: a phone remounted mid-round (refresh/reconnect) gets its grid
    // number, the current turn and any light it is showing re-sent.
    requestRoundState(room);
  });

  onDestroy(() => {
    clearAnnounceTimer();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-4 p-4 select-none" style="--game-accent: #06b6d4; --game-accent-strong: #0891b2;" data-testid="grid-tap-colors">
  {#if subPhase === "setup"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">Place this phone in the grid</p>
      <div
        class="mx-auto flex h-44 w-44 items-center justify-center rounded-3xl border-4 shadow-2xl"
        style="background: {myColor}22; border-color: {myColor}"
      >
        <p class="text-8xl font-black" style="color: {myColor}">{displayNumber || "?"}</p>
      </div>
      <p class="text-sm text-app-muted">
        Position <strong style="color: {myColor}">{displayNumber}</strong> in the {gridLayout.cols}x{gridLayout.rows} grid
      </p>
    </div>

  {:else if subPhase === "waiting_admin"}
    <div class="text-center space-y-4">
      <p class="text-sm text-app-muted">Phone placed in position <strong style="color: {myColor}">{displayNumber}</strong></p>
      {#if isHost}
        <button
          class="btn btn-primary btn-lg"
          on:click={handleAdminGridReady}
        >
          Phones Are Ready
        </button>
      {:else}
        <p class="text-sm text-app-faint animate-pulse">Waiting for host to confirm...</p>
      {/if}
    </div>

  {:else if subPhase === "white_ready"}
    <div class="flex h-full w-full flex-1 items-center justify-center rounded-2xl bg-app-inverse">
      <p class="animate-pulse text-sm font-medium text-app-dim">Get Ready...</p>
    </div>

  {:else if subPhase === "player_announce"}
    <div class="text-center space-y-4">
      {#if isMyTurn}
        <p class="text-xs font-bold uppercase tracking-widest text-cyan-400">Your Turn Next</p>
        <p class="text-5xl font-black text-cyan-400">{announceCountdown}s</p>
        <p class="text-sm text-app-muted">Get in position at the grid</p>
        {#if myLaneColor}
          <div class="mx-auto flex items-center justify-center gap-2 text-sm text-app-secondary" data-testid="grid-lane-color">
            <span class="inline-block h-5 w-5 rounded-full border border-app" style="background: {myLaneColor}"></span>
            Your lights glow this colour
          </div>
        {/if}
      {:else}
        <p class="text-xs uppercase tracking-widest text-app-faint">Up Next</p>
        {#each announcePlayerNames as name}
          <p class="text-2xl font-black text-app-primary">{name}</p>
        {/each}
        <p class="text-xl font-bold text-app-muted">{announceCountdown}s</p>
      {/if}
    </div>

  {:else if subPhase === "countdown"}
    <div class="text-center space-y-4">
      <p class="text-xs uppercase tracking-widest text-app-faint">Your turn</p>
      <p class="animate-pulse text-6xl font-black text-cyan-400">Stand By</p>
      <p class="text-sm text-app-muted">
        {#if myLaneColor}
          Run to the phones glowing
          <span class="inline-block h-3 w-3 rounded-full align-middle" style="background: {myLaneColor}"></span>
          in your lane
        {:else}
          Run to the grid and tap each lit phone
        {/if}
      </p>
    </div>

  {:else if subPhase === "speed_tap" || subPhase === "waiting"}
    <!-- svelte-ignore a11y-no-static-element-interactions -->
    <div
      class="flex h-full w-full flex-1 flex-col items-center justify-center rounded-2xl transition-colors duration-100"
      style="background: {isLit ? litColor : 'transparent'}"
      on:touchstart|preventDefault={handlePhoneTap}
      on:mousedown={handlePhoneTap}
    >
      {#if isLit}
        <div class="pointer-events-none space-y-4 text-center">
          <div
            class="mx-auto flex h-32 w-32 items-center justify-center rounded-full animate-pulse"
            style="background: {litColor}; box-shadow: 0 0 60px {litColor}"
          >
            <!-- M18: text-app-primary (white in dark mode) was invisible on
                 bright lit tiles. Dark text contrasts with every grid color. -->
            <p class="text-5xl font-black text-gray-950">TAP!</p>
          </div>
          {#if litPlayerName}
            <p class="text-lg font-black text-gray-950">{litPlayerName}</p>
          {/if}
          <div class="mx-auto w-48">
            <div class="h-2 overflow-hidden rounded-full bg-black/30">
              <div class="h-full rounded-full bg-white transition-all duration-150" style="width: {tapProgressPct}%"></div>
            </div>
            <p class="mt-1 text-sm text-gray-950">{litTapCount} / {litTotalTaps || totalTaps}</p>
          </div>
          {#if litLastTapMs > 0}
            <p class="text-xs text-gray-950">{litLastTapMs}ms</p>
          {/if}
        </div>
      {:else}
        <div class="space-y-2 text-center">
          <p class="text-lg text-app-muted">{isMyTurn ? "Find your next lit phone!" : "Watch the TV"}</p>
          {#if isMyTurn && myTapCount > 0}
            <div class="mx-auto w-48">
              <div class="h-2 overflow-hidden rounded-full bg-app-surface-alt">
                <div class="h-full rounded-full bg-game-accent transition-all duration-150" style="width: {myProgressPct}%"></div>
              </div>
              <p class="mt-1 text-sm text-app-secondary">{myTapCount} / {totalTaps}{lastTapTimeMs > 0 ? ` · ${lastTapTimeMs}ms` : ""}</p>
            </div>
          {/if}
          {#if musicPlaying}
            <p class="text-xs text-app-dim">♪ Music playing...</p>
          {/if}
        </div>
      {/if}
    </div>

  {:else if subPhase === "group_results"}
    <div class="w-full max-w-sm space-y-4 text-center">
      <p class="text-xs uppercase tracking-widest text-app-faint">Turn Results</p>
      <ul class="space-y-2">
        {#each groupResults as result}
          <li class="rounded-lg bg-app-surface-alt px-4 py-3 text-left">
            <p class="text-sm font-medium text-app-primary">{result.playerName}</p>
            <p class="text-xs text-app-muted">
              {#if result.completed}
                Overall {(Number(result.completionTimeMs) / 1000).toFixed(2)}s
              {:else}
                Timed out
              {/if}
            </p>
            <p class="text-xs text-app-muted">Avg {result.averageTapTimeMs ?? "-"}ms</p>
            <p class="text-xs text-app-muted">Fastest {result.fastestTapTimeMs ?? "-"}ms</p>
          </li>
        {/each}
      </ul>
    </div>

  {:else if subPhase === "round_scores"}
    <div class="w-full max-w-sm space-y-4 text-center">
      <p class="text-xs uppercase tracking-widest text-app-faint">{isPractice ? "Practice Round" : "Round Score"}</p>
      <div class="rounded-xl bg-app-surface-alt p-4">
        {#if isPractice}
          <p class="text-2xl font-black text-cyan-400">No points</p>
          <p class="mt-1 text-sm text-app-muted">practice only — the real rounds count</p>
        {:else}
          <p class="text-3xl font-black text-cyan-400">+{roundScores[me?.id ?? ""] ?? 0}</p>
          <p class="mt-1 text-sm text-app-muted">points this round</p>
        {/if}
      </div>
      <p class="text-sm text-app-faint">Total: {me?.score ?? 0}</p>
    </div>
  {/if}
</div>
