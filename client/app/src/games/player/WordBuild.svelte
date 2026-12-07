<script lang="ts">
  /**
   * Phone game component for "Word Build" (registry-27).
   *
   * Team-based physical phone arrangement word game.
   *
   * Server messages listened:
   *   wb_round_setup, wb_round_go, wb_team_done, wb_round_reveal,
   *   wb_confirm_start, wb_confirm_received, wb_round_result, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";

  export let room: Room;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 8). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────
  type SubPhase =
    | "waiting"
    | "playing"
    | "team_done"
    | "reveal"
    | "confirm"
    | "result";

  let subPhase: SubPhase = "waiting";

  // ── Round data ──────────────────────────────────────────────────
  let myFragment = "";
  let myFragmentIndex = 0;
  let hasDoneButton = false;
  let myTeamId = "";
  let roundDurationMs = 60000;
  let roundStartedAt = 0;

  // ── Team info ───────────────────────────────────────────────────
  interface TeamInfo {
    teamId: string;
    playerNames: string[];
  }

  // ── Timer ───────────────────────────────────────────────────────
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  // ── Done state ──────────────────────────────────────────────────
  let myTeamDone = false;
  let otherTeamDone = false;

  // ── Reveal state ────────────────────────────────────────────────
  let correctWord = "";
  let validWords: string[] = [];

  // ── Confirm state ───────────────────────────────────────────────
  let confirmSent = false;

  // ── Result state ────────────────────────────────────────────────
  interface TeamResultDisplay {
    teamId: string;
    /** G27-3: whether the team pressed Done before time ran out. */
    finished?: boolean;
    completionTimeMs: number | null;
    /** Server-measured time from round start to Done (ms). */
    elapsedMs?: number | null;
    selfReportCorrect: boolean | null;
    playerNames: string[];
  }
  let teamResults: TeamResultDisplay[] = [];
  let roundScores: Record<string, number> = {};

  // ── Round skipped ───────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

  // ── Actions ─────────────────────────────────────────────────────
  function handleDone() {
    if (!hasDoneButton || myTeamDone) return;
    room.send("game_input", { action: "wb_done" });
  }

  function handleConfirm(correct: boolean) {
    if (confirmSent) return;
    confirmSent = true;
    room.send("game_input", { action: "wb_confirm", correct });
  }

  // ── Timer ───────────────────────────────────────────────────────
  // `initialRemainingMs` is supplied by a mid-round state sync so a refreshed
  // phone counts down the ACTUAL remaining time instead of a fresh full round.
  function startTimer(initialRemainingMs?: number) {
    clearTimer();
    roundStartedAt = Date.now();
    const baseMs = initialRemainingMs ?? roundDurationMs;
    timerInterval = setInterval(() => {
      const elapsed = Date.now() - roundStartedAt;
      timeLeft = Math.max(0, (baseMs - elapsed) / 1000);
    }, 100);
  }

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  // ── Message handlers ────────────────────────────────────────────
  function onRoundSetup(data: {
    teams: TeamInfo[];
    myTeamId: string;
    myFragment: string;
    myFragmentIndex: number;
    hasDoneButton: boolean;
    roundDurationMs: number;
    remainingMs?: number;
  }) {
    subPhase = "playing";
    myTeamId = data.myTeamId;
    myFragment = data.myFragment;
    myFragmentIndex = data.myFragmentIndex;
    hasDoneButton = data.hasDoneButton;
    roundDurationMs = data.roundDurationMs;
    myTeamDone = false;
    otherTeamDone = false;
    confirmSent = false;
    roundSkipped = false;
    startTimer(data.remainingMs);
  }

  function onRoundGo() {
    // Timer already started in setup
  }

  function onTeamDone(data: { teamId: string }) {
    if (data.teamId === myTeamId) {
      myTeamDone = true;
      subPhase = "team_done";
    } else {
      otherTeamDone = true;
    }
  }

  function onRoundReveal(data: { correctWord: string; validWords: string[] }) {
    clearTimer();
    subPhase = "reveal";
    correctWord = data.correctWord;
    validWords = data.validWords;
  }

  function onConfirmStart() {
    subPhase = "confirm";
  }

  function onConfirmReceived() {
    // Acknowledged — also replayed by the round-state sync after a refresh,
    // so move into the confirm view showing "Confirmation sent!".
    confirmSent = true;
    if (subPhase === "reveal") subPhase = "confirm";
  }

  function onRoundResult(data: {
    teamResults: TeamResultDisplay[];
    scores: Record<string, number>;
    correctWord: string;
    validWords: string[];
  }) {
    subPhase = "result";
    teamResults = data.teamResults;
    roundScores = data.scores;
    correctWord = data.correctWord;
    validWords = data.validWords;
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ───────────────────────────────────────────────────
  onMount(() => {
    // S52 (theme #1): a refresh mid-round missed the one-shot wb_round_setup;
    // ask the server to replay our assignment so we're not stranded.
    requestRoundState(room);

    unsubs = [
      room.onMessage("wb_round_setup", onRoundSetup),
      room.onMessage("wb_round_go", onRoundGo),
      room.onMessage("wb_team_done", onTeamDone),
      room.onMessage("wb_round_reveal", onRoundReveal),
      room.onMessage("wb_confirm_start", onConfirmStart),
      room.onMessage("wb_confirm_received", onConfirmReceived),
      room.onMessage("wb_round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearTimer();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ─────────────────────────────────────────────────────
  $: timerDisplay = Math.ceil(timeLeft);
  $: myTeamName = myTeamId === "team-a" ? "Team A" : "Team B";
  $: myScore = me ? roundScores[me.id] ?? 0 : 0;
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-6 p-6" style="--game-accent: #3b82f6; --game-accent-strong: #2563eb;" data-testid="word-build">
  {#if roundSkipped}
    <div class="text-center space-y-3">
      <h2 class="text-xl font-black text-yellow-400">Round Skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-4">
      <h2 class="text-3xl font-black text-cyan-300">Word Build</h2>
      <p class="text-app-secondary">Arrange your phones to spell the word!</p>
      <p class="text-app-muted text-sm">Waiting for round to start...</p>
    </div>

  {:else if subPhase === "playing" || subPhase === "team_done"}
    <!-- Main playing interface -->
    <div class="w-full max-w-sm text-center space-y-4">
      <!-- Timer -->
      <p class="text-4xl font-mono font-black {timeLeft < 10 ? 'text-red-400' : 'text-app-primary'}">
        {timerDisplay}
      </p>

      <!-- Team indicator -->
      <p class="text-sm font-bold uppercase tracking-widest
        {myTeamId === 'team-a' ? 'text-cyan-300' : 'text-amber-400'}">
        {myTeamName}
      </p>

      <!-- Letter fragment display -->
      <div class="w-full aspect-[2/1] rounded-2xl flex items-center justify-center
        {myTeamId === 'team-a'
          ? 'bg-gradient-to-br from-cyan-600 to-cyan-800 border-2 border-cyan-400'
          : 'bg-gradient-to-br from-amber-600 to-amber-800 border-2 border-amber-400'}">
        <span class="text-7xl font-black text-white tracking-widest select-none">
          {myFragment}
        </span>
      </div>

      <!-- Fragment index hint -->
      <p class="text-xs text-app-faint">Fragment #{myFragmentIndex + 1}</p>

      {#if myTeamDone}
        <div class="bg-green-900/50 rounded-xl p-4 border border-green-500/30">
          <p class="text-green-400 font-bold">✓ Your team is locked in!</p>
          <p class="text-app-muted text-sm">Waiting for the other team...</p>
        </div>
      {:else if hasDoneButton}
        <!-- Done button -->
        <button
          class="btn btn-success btn-lg btn-block text-xl font-black"
          on:click={handleDone}
        >
          ✓ DONE — We Got It!
        </button>
        <p class="text-xs text-app-faint">Press when your team has arranged the word</p>
      {:else}
        <p class="text-app-muted text-sm">Arrange your phones to spell the word!</p>
        <p class="text-xs text-app-dim">Another teammate has the Done button</p>
      {/if}

      {#if otherTeamDone && !myTeamDone}
        <div class="bg-red-900/30 rounded-xl p-3 border border-red-500/20">
          <p class="text-red-400 text-sm font-bold">⚡ The other team finished! Hurry!</p>
        </div>
      {/if}
    </div>

  {:else if subPhase === "reveal"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">The Word Was</p>
      <h2 class="text-5xl font-black text-cyan-300 tracking-widest">{correctWord}</h2>
      {#if validWords.length > 1}
        <div class="space-y-1">
          <p class="text-xs text-app-faint">Also valid:</p>
          {#each validWords.filter((w) => w !== correctWord) as alt}
            <p class="text-lg text-app-secondary">{alt}</p>
          {/each}
        </div>
      {/if}

      {#if !myTeamDone}
        <p class="text-app-muted text-sm mt-4">Your team didn't lock in before time ran out.</p>
      {:else if hasDoneButton}
        <p class="text-app-muted text-sm mt-4">Did your team get it right?</p>
      {:else}
        <p class="text-app-muted text-sm mt-4">Waiting for confirmation...</p>
      {/if}
    </div>

  {:else if subPhase === "confirm"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">The Word Was</p>
      <h2 class="text-4xl font-black text-cyan-300 tracking-widest">{correctWord}</h2>

      {#if hasDoneButton && !confirmSent}
        <p class="text-app-secondary mt-4">Did your team ({myTeamName}) get it right?</p>
        <div class="flex gap-4 justify-center mt-2">
          <button
            class="btn btn-success btn-lg px-8"
            on:click={() => handleConfirm(true)}
          >
            ✓ Correct
          </button>
          <button
            class="btn btn-danger btn-lg px-8"
            on:click={() => handleConfirm(false)}
          >
            ✕ Wrong
          </button>
        </div>
      {:else if confirmSent}
        <p class="text-green-400 font-bold mt-4">Confirmation sent!</p>
        <p class="text-app-muted text-sm">Waiting for results...</p>
      {:else}
        <p class="text-app-muted text-sm mt-4">Your teammate is confirming...</p>
      {/if}
    </div>

  {:else if subPhase === "result"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">Round Result</p>
      <h2 class="text-3xl font-black tracking-widest text-app-primary">{correctWord}</h2>

      <div class="space-y-3 w-full max-w-sm">
        {#each teamResults as tr}
          <div class="rounded-xl p-3 border
            {tr.teamId === 'team-a'
              ? 'bg-cyan-900/20 border-cyan-500/30'
              : 'bg-amber-900/20 border-amber-500/30'}">
            <p class="font-bold text-sm
              {tr.teamId === 'team-a' ? 'text-cyan-300' : 'text-amber-400'}">
              {tr.teamId === "team-a" ? "Team A" : "Team B"}
            </p>
            <p class="text-app-secondary text-sm">
              {#if tr.finished === false || (tr.finished === undefined && tr.completionTimeMs === null)}
                — Did not finish
              {:else if tr.selfReportCorrect === true}
                ✓ Correct
                {#if typeof tr.elapsedMs === "number"}
                  — {(tr.elapsedMs / 1000).toFixed(1)}s
                {/if}
              {:else if tr.selfReportCorrect === false}
                ✕ Incorrect
              {:else}
                — Not confirmed
              {/if}
            </p>
          </div>
        {/each}
      </div>

      <div class="mt-4">
        <p class="text-sm text-app-faint">Your score this round:</p>
        <p class="text-3xl font-black {myScore > 0 ? 'text-green-400' : 'text-app-muted'}">
          +{myScore}
        </p>
      </div>
    </div>
  {/if}
</div>
