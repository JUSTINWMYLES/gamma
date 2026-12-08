<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  type SubPhase =
    | "setup"
    | "waiting_admin"
    | "waiting"
    | "player_announce"
    | "playing"
    | "turn_complete"
    | "group_results"
    | "round_scores";

  interface PhoneDisplay {
    phoneId: string;
    displayNumber: number;
    color: string;
    groupIndex: number;
    lit: boolean;
    litColor: string;
  }

  interface Lane {
    playerId: string;
    playerName: string;
    color: string | null;
  }

  interface PlayerProgress {
    playerId: string;
    playerName: string;
    tapCount: number;
    totalTaps: number;
    lastTapTimeMs: number;
    completed: boolean;
    completionTimeMs?: number;
    averageTapTimeMs?: number;
    fastestTapTimeMs?: number;
    timedOut?: boolean;
    color?: string | null;
  }

  let subPhase: SubPhase = "setup";
  let phones: PhoneDisplay[] = [];
  let totalTaps = 10;
  let gridLayout = { cols: 2, rows: 1 };
  let currentRound = 0;
  /** Racers per turn: 1 = solo, 2/4 = head-to-head lanes (G10-1). */
  let concurrentPlayers = 1;
  let isPractice = false;
  let announceLanes: Lane[] = [];

  let announcePlayerNames: string[] = [];
  let announceCountdown = 10;
  let announceTimer: ReturnType<typeof setInterval> | null = null;
  let activePlayerNames: string[] = [];
  let playerProgressMap = new Map<string, PlayerProgress>();
  let groupResults: PlayerProgress[] = [];
  let roundScores: Record<string, number> = {};
  let musicPlaying = false;

  $: gridCols = gridLayout.cols;
  $: progressEntries = [...playerProgressMap.values()];
  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  const ROUND_SCORES_SHOWN = 10;

  function clearAnnounceTimer() {
    if (announceTimer) {
      clearInterval(announceTimer);
      announceTimer = null;
    }
  }

  function onSetup(data: {
    phoneAssignments: Array<{
      phoneId: string;
      displayNumber: number;
      color: string;
      groupIndex: number;
    }>;
    totalTaps: number;
    concurrentPlayers?: number;
    gridLayout?: { cols: number; rows: number };
  }) {
    concurrentPlayers = data.concurrentPlayers ?? 1;
    phones = data.phoneAssignments.map((assignment) => ({
      ...assignment,
      lit: false,
      litColor: assignment.color,
    }));
    totalTaps = data.totalTaps;
    if (data.gridLayout) gridLayout = data.gridLayout;
    subPhase = "setup";
  }

  function onWaitingForAdmin() {
    subPhase = "waiting_admin";
  }

  function onRoundStart(data: { round: number; totalTaps: number; practice?: boolean }) {
    currentRound = data.round;
    isPractice = !!data.practice;
    totalTaps = data.totalTaps;
    groupResults = [];
    playerProgressMap = new Map();
    phones = phones.map((phone) => ({ ...phone, lit: false, litColor: phone.color }));
    subPhase = "waiting";
  }

  function onPlayerAnnounce(data: {
    groupIndex: number;
    playerNames: string[];
    lanes?: Lane[];
    readyDurationMs: number;
    gridLayout?: { cols: number; rows: number };
  }) {
    announcePlayerNames = data.playerNames;
    announceLanes = data.lanes ?? [];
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

  function onGroupStart(data: { playerIds: string[]; playerNames: string[]; lanes?: Lane[] }) {
    clearAnnounceTimer();
    activePlayerNames = data.playerNames;
    playerProgressMap = new Map(
      data.playerIds.map((playerId, index) => [
        playerId,
        {
          playerId,
          playerName: data.playerNames[index],
          tapCount: 0,
          totalTaps,
          lastTapTimeMs: 0,
          completed: false,
          color: data.lanes?.find((lane) => lane.playerId === playerId)?.color ?? null,
        },
      ]),
    );
    subPhase = "playing";
  }

  function onPhoneState(data: { phoneIndex: number; color: string; lit: boolean }) {
    if (data.phoneIndex < 0 || data.phoneIndex >= phones.length) return;
    // Only update the phone at data.phoneIndex. The old version blanket-unlit
    // every other phone, so in concurrent (2/4-player) groups the second lit
    // phone turned the first off and the grid could never show both lit at once.
    phones = phones.map((phone, index) => index === data.phoneIndex
      ? { ...phone, lit: data.lit, litColor: data.color }
      : phone);

    if (subPhase === "turn_complete") {
      return;
    }
  }

  function onTapProgress(data: {
    playerId: string;
    playerName: string;
    tapNumber: number;
    totalTaps: number;
    tapTimeMs: number;
  }) {
    const existing = playerProgressMap.get(data.playerId);
    if (!existing) return;
    playerProgressMap = new Map(playerProgressMap).set(data.playerId, {
      ...existing,
      playerName: data.playerName,
      tapCount: data.tapNumber,
      totalTaps: data.totalTaps,
      lastTapTimeMs: data.tapTimeMs,
    });
  }

  function onPlayerComplete(data: {
    playerId: string;
    playerName: string;
    completionTimeMs: number;
    averageTapTimeMs?: number;
    fastestTapTimeMs?: number;
    timedOut?: boolean;
  }) {
    const existing = playerProgressMap.get(data.playerId);
    if (!existing) return;
    playerProgressMap = new Map(playerProgressMap).set(data.playerId, {
      ...existing,
      playerName: data.playerName,
      completed: true,
      completionTimeMs: data.completionTimeMs,
      averageTapTimeMs: data.averageTapTimeMs,
      fastestTapTimeMs: data.fastestTapTimeMs,
      timedOut: data.timedOut,
    });

    const everyoneFinished = [...playerProgressMap.values()].every((progress) => progress.completed);
    if (everyoneFinished) {
      phones = phones.map((phone) => ({ ...phone, lit: false, litColor: phone.color }));
      subPhase = "turn_complete";
    }
  }

  function onGroupResults(data: { results: PlayerProgress[] }) {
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

  onMount(() => {
    unsubs = [
      room.onMessage("grid_setup", onSetup),
      room.onMessage("grid_round_start", onRoundStart),
      room.onMessage("grid_group_start", onGroupStart),
      room.onMessage("grid_phone_state", onPhoneState),
      room.onMessage("grid_tap_progress", onTapProgress),
      room.onMessage("grid_player_complete", onPlayerComplete),
      room.onMessage("grid_group_results", onGroupResults),
      room.onMessage("grid_round_scores", onRoundScores),
      room.onMessage("grid_music", onMusic),
      room.onMessage("grid_player_announce", onPlayerAnnounce),
      room.onMessage("grid_waiting_for_admin", onWaitingForAdmin),
    ];
  });

  onDestroy(() => {
    clearAnnounceTimer();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="flex min-h-0 flex-1 flex-col bg-app-base p-6 pt-16 pl-28 text-app-primary" data-testid="grid-tap-colors-tv" style="--game-accent: #06b6d4; --game-accent-strong: #0891b2;">
  <div class="mb-4 flex items-center justify-between">
    <div>
      <h1 class="text-2xl font-black text-cyan-400">Grid Tap Colors</h1>
      <p class="text-sm text-app-faint">
        {concurrentPlayers > 1 ? "Head-to-head speed round" : "Sequential speed round"}{isPractice ? " • Practice" : currentRound > 0 ? ` • Round ${currentRound}` : ""}
      </p>
    </div>
    {#if musicPlaying}
      <span class="text-xs text-app-dim">♪ Ouroboros</span>
    {/if}
  </div>

  <div class="flex min-h-0 flex-1 gap-6">
    <div class="flex flex-1 items-center justify-center">
      {#if subPhase === "setup" || subPhase === "waiting_admin"}
        <div class="space-y-6 text-center">
          <h2 class="text-3xl font-black text-app-primary">Arrange Phones in This Grid</h2>
          <p class="text-app-muted">{gridLayout.cols} x {gridLayout.rows} grid</p>
          <div class="mx-auto grid gap-3" style="grid-template-columns: repeat({gridCols}, minmax(0, 1fr)); max-width: {gridCols * 110}px">
            {#each phones as phone}
              <div class="aspect-[3/4] rounded-xl border-2" style="border-color: {phone.color}; background: {phone.color}15">
                <div class="flex h-full flex-col items-center justify-center gap-1">
                  <span class="text-3xl font-black" style="color: {phone.color}">{phone.displayNumber}</span>
                </div>
              </div>
            {/each}
          </div>
          {#if subPhase === "waiting_admin"}
            <p class="animate-pulse text-sm text-cyan-400">Waiting for host to confirm phone placement...</p>
          {/if}
        </div>

      {:else if subPhase === "player_announce"}
        <div class="space-y-6 text-center">
          <p class="text-xs uppercase tracking-widest text-app-faint">Up Next</p>
          {#each announcePlayerNames as name, i}
            {@const laneColor = announceLanes[i]?.color}
            {#if laneColor}
              <div class="flex items-center justify-center gap-3 rounded-2xl border-2 bg-app-surface-alt px-8 py-3 text-3xl font-black text-app-primary" style="border-color: {laneColor}">
                <span class="inline-block h-6 w-6 rounded-full" style="background: {laneColor}"></span>
                {name}
              </div>
            {:else}
              <div class="rounded-2xl border-2 border-cyan-500/40 bg-cyan-500/20 px-8 py-3 text-3xl font-black text-cyan-400">{name}</div>
            {/if}
          {/each}
          {#if announceLanes.some((lane) => lane.color)}
            <p class="text-app-secondary">Each racer taps only the phones lit in their colour</p>
          {/if}
          <p class="text-6xl font-black text-app-primary">{announceCountdown}</p>
          <p class="text-app-muted">Get in position at the grid</p>
        </div>

      {:else if subPhase === "turn_complete"}
        <div class="space-y-6 text-center">
          <p class="text-xs uppercase tracking-widest text-emerald-300">Turn Complete</p>
          {#if activePlayerNames.length > 0}
            <div class="space-y-3">
              {#each activePlayerNames as name}
                <div class="rounded-2xl border border-emerald-500/40 bg-emerald-500/15 px-8 py-3 text-3xl font-black text-emerald-300">{name}</div>
              {/each}
            </div>
          {/if}
          <p class="text-5xl font-black text-app-primary">Done</p>
          <p class="text-lg text-app-muted">Showing results next...</p>
        </div>

      {:else}
        <div class="mx-auto grid gap-3" style="grid-template-columns: repeat({gridCols}, minmax(0, 1fr)); max-width: {gridCols * 90}px">
          {#each phones as phone}
            <div
              class="aspect-square rounded-xl border-2 flex items-center justify-center transition-all duration-150"
              style="
                border-color: {phone.color};
                background: {phone.lit ? phone.litColor : phone.color + '10'};
                box-shadow: {phone.lit ? `0 0 20px ${phone.litColor}66` : 'none'};
                transform: {phone.lit ? 'scale(1.05)' : 'scale(1)'};
              "
            >
              <span class="text-2xl font-black" style="color: {phone.lit ? '#0a0a0a' : phone.color}">{phone.displayNumber}</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <!-- A TV can't scroll: turn results are one line each, round scores stop
         at ten (and replace the leaderboard, which would repeat them), and
         the leaderboard shortens to five beside the turn results. -->
    <div class="flex min-h-0 w-72 flex-shrink-0 flex-col gap-4 overflow-hidden">
      {#if subPhase === "playing"}
        <div>
          <p class="mb-2 text-xs uppercase tracking-widest text-app-faint">Now Playing</p>
          {#each progressEntries as progress}
            <div class="mb-2 rounded-lg bg-app-surface-alt p-3">
              <div class="mb-1 flex items-center justify-between">
                <span class="flex items-center gap-2 text-sm font-bold text-app-primary">
                  {#if progress.color}
                    <span class="inline-block h-3 w-3 rounded-full" style="background: {progress.color}"></span>
                  {/if}
                  {progress.playerName}
                </span>
                <span class="text-xs text-app-muted">{progress.tapCount}/{progress.totalTaps}</span>
              </div>
              <div class="h-2 overflow-hidden rounded-full bg-app-surface-dim">
                <div class="h-full rounded-full bg-cyan-500 transition-all duration-150" style="width: {progress.totalTaps > 0 ? (progress.tapCount / progress.totalTaps) * 100 : 0}%; {progress.color ? `background: ${progress.color}` : ''}"></div>
              </div>
              {#if progress.lastTapTimeMs > 0}
                <p class="mt-1 text-xs text-app-faint">Last press: {progress.lastTapTimeMs}ms</p>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      {#if subPhase === "group_results"}
        <div>
          <p class="mb-2 text-xs uppercase tracking-widest text-app-faint">Turn Results</p>
          {#each groupResults as result}
            <div class="mb-1.5 rounded-lg bg-app-surface-alt px-3 py-1.5">
              <div class="flex items-baseline justify-between gap-2">
                <p class="truncate text-sm font-bold text-app-primary">{result.playerName}</p>
                <p class="flex-none text-sm font-bold {result.completed ? 'text-cyan-400' : 'text-app-muted'}">{result.completed ? `${(Number(result.completionTimeMs) / 1000).toFixed(2)}s` : "Timed out"}</p>
              </div>
              <p class="text-xs text-app-muted">Avg {result.averageTapTimeMs ?? "-"} ms · best {result.fastestTapTimeMs ?? "-"} ms</p>
            </div>
          {/each}
        </div>
      {/if}

      {#if subPhase === "round_scores"}
        <div>
          <p class="mb-2 text-xs uppercase tracking-widest text-app-faint">{isPractice ? "Practice — no points" : "Round Scores"}</p>
          {#each sortedPlayers.slice(0, ROUND_SCORES_SHOWN) as player}
            <div class="mb-1 flex items-center justify-between rounded-lg bg-app-surface-alt px-3 py-1">
              <div class="flex min-w-0 items-center gap-2 text-sm text-app-primary">
                <PlayerIcon player={player} size={22} />
                <span class="truncate">{player.name}</span>
              </div>
              <div class="text-right">
                {#if !isPractice && roundScores[player.id] !== undefined}
                  <span class="text-xs font-bold text-cyan-400">+{roundScores[player.id]}</span>
                {/if}
                <span class="ml-2 text-xs text-app-muted">{player.score}</span>
              </div>
            </div>
          {/each}
          {#if sortedPlayers.length > ROUND_SCORES_SHOWN}
            <p class="px-3 text-xs text-app-muted">+{sortedPlayers.length - ROUND_SCORES_SHOWN} more</p>
          {/if}
        </div>
      {/if}

      {#if subPhase !== "round_scores"}
      <div class="mt-auto">
        <p class="mb-2 text-xs uppercase tracking-widest text-app-faint">Leaderboard</p>
        {#each sortedPlayers.slice(0, subPhase === "group_results" ? 5 : 8) as player, index}
          <div class="flex items-center gap-2 px-2 py-1">
            <span class="w-4 font-mono text-xs text-app-faint">{index + 1}.</span>
            <PlayerIcon player={player} size={20} />
            <span class="flex-1 truncate text-sm text-app-secondary">{player.name}</span>
            <span class="font-mono text-xs text-app-muted">{player.score}</span>
          </div>
        {/each}
      </div>
      {/if}
    </div>
  </div>
</div>
