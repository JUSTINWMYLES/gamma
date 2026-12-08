<script lang="ts">
  /**
   * TV game component for "Odd One Out" (registry-20).
   *
   * Displays the shared-screen view: sub-phase info, observation timer with
   * live vote progress, final voting countdown, and round results with scores.
   *
   * Server messages listened:
   *   phase_info, voting_open, window_start, window_pause,
   *   voting_final, vote_count_update, round_result, round_skipped
   *
   * Display-only (GX-02): never sends. A TV that joins/refreshes mid-round is
   * re-synced by the server pushing the current sub-phase snapshot.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Local state ────────────────────────────────────────────────────

  type SubPhase = "waiting" | "prompts" | "observing" | "paused" | "voting_final" | "results";
  let subPhase: SubPhase = "waiting";

  // Observation windows
  let currentWindow = 0;
  let totalWindows = 0;
  let windowTimeLeft = 0;
  let windowEndTime = 0;
  let windowTimer: ReturnType<typeof setInterval> | null = null;

  // Pause
  let pauseTimeLeft = 0;
  let pauseEndTime = 0;
  let pauseTimer: ReturnType<typeof setInterval> | null = null;

  // Voting (open during observation)
  let votingOpen = false;
  let votesIn = 0;
  let totalVoters = 0;

  // Final voting timer
  let votingTimeLeft = 0;
  let votingEndTime = 0;
  let votingTimer: ReturnType<typeof setInterval> | null = null;

  // Results
  let results: {
    oddPlayerIds: string[];
    votes: Record<string, string>;
    scores: Record<string, number>;
    promptPair: { normal: string; odd: string };
  } | null = null;

  // Round skipped
  let roundSkipped = false;
  let skipReason = "";

  // ── Message handlers ──────────────────────────────────────────────

  function onPhaseInfo(data: { subPhase: string }) {
    if (data.subPhase === "prompt_acknowledge") {
      subPhase = "prompts";
    }
  }

  function onVotingOpen(data: {
    serverTimestamp: number;
    playerIds: { id: string; name: string }[];
    voterCount: number;
  }) {
    votingOpen = true;
    votesIn = 0;
    totalVoters = data.voterCount;
  }

  function onWindowStart(data: { windowNumber: number; totalWindows: number; durationMs: number; serverTimestamp: number }) {
    subPhase = "observing";
    currentWindow = data.windowNumber;
    totalWindows = data.totalWindows;

    windowEndTime = data.serverTimestamp + data.durationMs;
    windowTimeLeft = Math.max(0, (windowEndTime - Date.now()) / 1000);

    clearTimer("window");
    windowTimer = setInterval(() => {
      windowTimeLeft = Math.max(0, (windowEndTime - Date.now()) / 1000);
    }, 100);
  }

  function onWindowPause(data: { nextWindowIn: number; serverTimestamp: number }) {
    subPhase = "paused";
    clearTimer("window");

    pauseEndTime = data.serverTimestamp + data.nextWindowIn;
    pauseTimeLeft = Math.max(0, (pauseEndTime - Date.now()) / 1000);

    clearTimer("pause");
    pauseTimer = setInterval(() => {
      pauseTimeLeft = Math.max(0, (pauseEndTime - Date.now()) / 1000);
    }, 100);
  }

  function onVotingFinal(data: { durationMs: number; serverTimestamp: number; playerIds: { id: string; name: string }[] }) {
    subPhase = "voting_final";
    clearTimer("window");
    clearTimer("pause");

    votingEndTime = data.serverTimestamp + data.durationMs;
    votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);

    clearTimer("voting");
    votingTimer = setInterval(() => {
      votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);
    }, 100);
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onRoundResult(data: typeof results) {
    subPhase = "results";
    results = data;
    votingOpen = false;
    clearTimer("window");
    clearTimer("pause");
    clearTimer("voting");
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Helpers ────────────────────────────────────────────────────────

  function clearTimer(which: "window" | "pause" | "voting") {
    if (which === "window" && windowTimer) { clearInterval(windowTimer); windowTimer = null; }
    if (which === "pause" && pauseTimer) { clearInterval(pauseTimer); pauseTimer = null; }
    if (which === "voting" && votingTimer) { clearInterval(votingTimer); votingTimer = null; }
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  onMount(() => {
    unsubs = [
      room.onMessage("phase_info", onPhaseInfo),
      room.onMessage("voting_open", onVotingOpen),
      room.onMessage("window_start", onWindowStart),
      room.onMessage("window_pause", onWindowPause),
      room.onMessage("voting_final", onVotingFinal),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearTimer("window");
    clearTimer("pause");
    clearTimer("voting");
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
</script>

<div class="flex-1 min-h-0 flex flex-col items-center justify-center gap-[3vh] px-10 py-[4vh]" data-testid="odd-one-out-tv" style="--game-accent: #d946ef; --game-accent-strong: #c026d3;">

  <!-- Round header -->
  <p class="text-sm text-app-muted uppercase tracking-widest">
    Odd One Out — {getRoundProgressLabel(state)}
  </p>

  {#if roundSkipped}
    <!-- Round was skipped (e.g. not enough players) -->
    <div class="text-center space-y-4">
      <h1 class="text-3xl font-black text-yellow-400">Round Skipped</h1>
      <p class="text-xl text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting" || subPhase === "prompts"}
    <!-- Prompts being distributed -->
    <div class="text-center space-y-4">
      <h1 class="text-4xl font-black text-game-accent">Check your phones!</h1>
      <p class="text-xl text-app-secondary">Each player is receiving their role...</p>
      <div class="flex gap-3 justify-center flex-wrap mt-4">
        {#each [...state.players.values()] as p}
          <div class="px-4 py-2 bg-app-surface-alt rounded-lg text-center min-w-[100px]">
            <p class="font-semibold text-app-primary">{p.name}</p>
            <p class="text-xs {p.isReady ? 'text-green-400' : 'text-app-faint'}">
              {p.isReady ? 'Ready' : 'Reading...'}
            </p>
          </div>
        {/each}
      </div>
    </div>

  {:else if subPhase === "observing"}
    <!-- Observation window -->
    <div class="text-center space-y-6">
      <h1 class="text-3xl font-bold text-app-primary">Observe!</h1>
      <p class="text-app-muted">Window {currentWindow} of {totalWindows}</p>
      <p class="text-8xl font-mono font-black text-app-primary" data-testid="tv-window-timer">
        {Math.ceil(windowTimeLeft)}
      </p>
      <!-- 2.10: the odd player's action is NOT shown on the TV anymore — it
           leaked the secret to everyone and gutted the deduction loop. -->
      <p class="text-lg text-app-secondary">Watch each other carefully... vote on your phones when ready!</p>

      <!-- Live vote progress during observation -->
      {#if votingOpen && totalVoters > 0}
        <div class="w-full max-w-md mx-auto">
          <div class="flex justify-between text-sm text-app-muted mb-1">
            <span>Votes in</span>
            <span>{votesIn} / {totalVoters}</span>
          </div>
          <div class="h-4 bg-app-surface-dim rounded-full overflow-hidden">
            <div
              class="h-full bg-game-accent rounded-full transition-all"
              style="width:{totalVoters > 0 ? (votesIn / totalVoters) * 100 : 0}%"
            ></div>
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "paused"}
    <!-- Between windows -->
    <div class="text-center space-y-4">
      <p class="text-2xl text-app-secondary">Next window in...</p>
      <p class="text-6xl font-mono font-black text-game-accent">
        {Math.ceil(pauseTimeLeft)}
      </p>

      <!-- Vote progress during pause -->
      {#if votingOpen && totalVoters > 0}
        <div class="w-full max-w-md mx-auto">
          <div class="flex justify-between text-sm text-app-muted mb-1">
            <span>Votes in</span>
            <span>{votesIn} / {totalVoters}</span>
          </div>
          <div class="h-4 bg-app-surface-dim rounded-full overflow-hidden">
            <div
              class="h-full bg-game-accent rounded-full transition-all"
              style="width:{totalVoters > 0 ? (votesIn / totalVoters) * 100 : 0}%"
            ></div>
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "voting_final"}
    <!-- Final voting window (last chance) -->
    <div class="text-center space-y-6">
      <h1 class="text-3xl font-bold text-game-accent">Last Chance to Vote!</h1>
      <p class="text-6xl font-mono font-black {votingTimeLeft < 5 ? 'text-red-400' : 'text-app-primary'}" data-testid="tv-voting-timer">
        {Math.ceil(votingTimeLeft)}
      </p>
      <p class="text-xl text-app-secondary">Who is the odd one out?</p>

      <!-- Vote progress bar -->
      <div class="w-full max-w-md mx-auto">
        <div class="flex justify-between text-sm text-app-muted mb-1">
          <span>Votes in</span>
          <span>{votesIn} / {totalVoters}</span>
        </div>
        <div class="h-4 bg-app-surface-dim rounded-full overflow-hidden">
          <div
            class="h-full bg-game-accent rounded-full transition-all"
            style="width:{totalVoters > 0 ? (votesIn / totalVoters) * 100 : 0}%"
          ></div>
        </div>
      </div>
    </div>

  {:else if subPhase === "results"}
    <!-- Results -->
    <!-- A TV can't scroll: the reveal sits beside the round scores, which go
         to two columns past six players (up to 12). -->
    <div class="flex w-full max-w-6xl flex-col gap-[2.5vh]">
      <h1 class="text-3xl font-bold text-center text-game-accent">Results</h1>

      {#if results}
        <div class="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] items-start gap-6">
        <div class="space-y-[2.5vh]">
        <!-- Who was odd -->
        <div class="text-center">
          <p class="text-sm text-app-muted uppercase tracking-widest mb-3">The odd one(s) out:</p>
          <div class="flex gap-3 justify-center flex-wrap">
            {#each results.oddPlayerIds as oddId}
              {@const oddPlayer = state.players.get(oddId)}
              <span class="flex items-center gap-3 px-5 py-2 bg-indigo-900 border-2 border-game-accent rounded-xl text-xl font-black text-app-primary">
                {#if oddPlayer}<PlayerIcon player={oddPlayer} size={30} />{/if}
                <span>{oddPlayer?.name ?? oddId}</span>
              </span>
            {/each}
          </div>
        </div>

        <!-- Prompts revealed -->
        <div class="grid grid-cols-2 gap-4 max-w-lg mx-auto">
          <div class="bg-app-surface-alt rounded-xl p-4 text-center">
            <p class="text-xs text-app-muted uppercase tracking-widest mb-2">Normal players</p>
            <p class="text-app-primary font-medium">(no action — just observe)</p>
          </div>
          <div class="bg-indigo-900 rounded-xl p-4 text-center border border-indigo-600">
            <p class="text-xs text-game-accent uppercase tracking-widest mb-2">Odd action</p>
            <p class="text-app-primary font-medium">{results.promptPair.odd}</p>
          </div>
        </div>

        </div>

        <!-- Scores this round -->
        <div class="bg-app-surface-alt rounded-xl p-4">
          <p class="text-xs text-app-muted uppercase tracking-widest mb-3 text-center">Round Scores</p>
          <div class="grid gap-y-[1vh] {sortedPlayers.length > 6 ? 'grid-cols-2 gap-x-6' : ''}">
            {#each sortedPlayers as p}
              {@const roundScore = results.scores[p.id] ?? 0}
              {@const isOdd = results.oddPlayerIds.includes(p.id)}
              <div class="flex min-w-0 items-center gap-3">
                <div class="flex w-36 min-w-0 items-center gap-2 truncate font-semibold text-app-primary">
                  <PlayerIcon player={p} size={24} />
                  <span class="truncate">{p.name}</span>
                  {#if isOdd}
                    <span class="text-game-accent text-xs ml-1">(odd)</span>
                  {/if}
                </div>
                <div class="flex-1 h-6 bg-app-surface-dim rounded-full overflow-hidden">
                  <div
                    class="h-full rounded-full transition-all {roundScore > 0 ? 'bg-green-500' : 'bg-app-surface-dim'}"
                    style="width:{roundScore > 0 ? Math.min(100, (roundScore / 150) * 100) : 0}%"
                  ></div>
                </div>
                <span class="w-16 text-right font-mono {roundScore > 0 ? 'text-green-400' : 'text-app-faint'}">
                  +{roundScore}
                </span>
              </div>
            {/each}
          </div>
        </div>
        </div>
      {/if}
    </div>
  {/if}
</div>
