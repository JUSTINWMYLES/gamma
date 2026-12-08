<script lang="ts">
  import { onDestroy, onMount, createEventDispatcher } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  // M21: GameScreen wires on:musictrackchange (GameScreen.svelte:349) but this
  // component never dispatched, so GameMeta musicTrack "le_grand_chase" never
  // played. Mirror the AudioOverlayTV/NewsBroadcastTV dispatcher pattern.
  const dispatch = createEventDispatcher<{
    musictrackchange: { trackId: "le_grand_chase" | null };
  }>();

  type SubPhase = "waiting" | "preview" | "calibrating" | "countdown" | "draw" | "result" | "between_rounds" | "skipped" | "champion";

  interface Unsubscribe {
    (): void;
  }

  // The TV can't scroll: two columns of four, then "+N more" (up to 16 duelists).
  const STANDINGS_SHOWN = 8;
  let subPhase: SubPhase = "waiting";
  let player1Id = "";
  let player2Id = "";
  let player1Name = "";
  let player2Name = "";
  let bracketRound = 0;
  let totalPlayers = 0;
  let totalRounds = 0;
  let remainingPlayers = 0;
  let readyCount = 0;
  let totalCount = 2;
  let countdownValue = 0;
  let timeRemaining = 0;
  let championId = "";
  let championName = "";
  let runnerUpName = "";
  let resultWinnerName = "";
  let resultLoserName = "";
  let resultReason = "";
  let reactionMs = 0;
  let lastWinnerName = "";
  let isPractice = false;
  let skipReason = "";
  let interRoundMessage = "";

  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let drawEndsAt = 0;
  let unsubs: Unsubscribe[] = [];

  function clearCountdown() {
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  }

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function clearAllTimers() {
    clearCountdown();
    clearTimer();
  }

  function handleBracketInit(data: { totalPlayers: number; totalRounds: number }) {
    clearAllTimers();
    subPhase = "waiting";
    totalPlayers = data.totalPlayers;
    totalRounds = data.totalRounds;
    remainingPlayers = data.totalPlayers;
    bracketRound = 0;
    isPractice = false;
    skipReason = "";
    interRoundMessage = "";
  }

  function handlePreview(data: {
    player1Id: string;
    player1Name: string;
    player2Id: string;
    player2Name: string;
    bracketRound: number;
    isPractice: boolean;
  }) {
    clearAllTimers();
    subPhase = "preview";
    player1Id = data.player1Id;
    player2Id = data.player2Id;
    player1Name = data.player1Name;
    player2Name = data.player2Name;
    bracketRound = data.bracketRound;
    isPractice = data.isPractice;
    skipReason = "";
    interRoundMessage = "";
    resultWinnerName = "";
    resultLoserName = "";
    resultReason = "";
    reactionMs = 0;
    lastWinnerName = "";
  }

  function handleCalibrating() {
    clearAllTimers();
    subPhase = "calibrating";
    readyCount = 0;
    totalCount = 2;
  }

  function handleReady(data: { readyCount: number; totalCount: number }) {
    readyCount = data.readyCount;
    totalCount = data.totalCount;
  }

  function handleCountdown(data: { seconds: number }) {
    clearTimer();
    subPhase = "countdown";
    countdownValue = data.seconds;
    clearCountdown();
    countdownInterval = setInterval(() => {
      countdownValue = Math.max(0, countdownValue - 1);
      if (countdownValue <= 0) clearCountdown();
    }, 1000);
  }

  function handleDraw(data: { timeoutMs: number }) {
    clearCountdown();
    subPhase = "draw";
    drawEndsAt = Date.now() + data.timeoutMs;
    timeRemaining = data.timeoutMs / 1000;
    clearTimer();
    timerInterval = setInterval(() => {
      const remaining = Math.max(0, drawEndsAt - Date.now());
      timeRemaining = remaining / 1000;
      if (remaining <= 0) clearTimer();
    }, 50);
  }

  function handleResult(data: {
    winnerId: string;
    winnerName: string;
    loserName: string;
    reason: string;
    reactionMs: number;
  }) {
    clearCountdown();
    clearTimer();
    subPhase = "result";
    resultWinnerName = data.winnerName;
    resultLoserName = data.loserName;
    resultReason = data.reason;
    reactionMs = data.reactionMs;
    lastWinnerName = data.winnerName;
  }

  function handleRoundAdvance(data: { newRound: number; remainingPlayers: number }) {
    clearAllTimers();
    subPhase = "between_rounds";
    bracketRound = data.newRound;
    remainingPlayers = data.remainingPlayers;
    isPractice = false;
    skipReason = "";
    interRoundMessage = `Round ${data.newRound} is forming. ${data.remainingPlayers} duelists remain in contention.`;
  }

  function handleRoundSkipped(data: { reason: string }) {
    clearAllTimers();
    subPhase = "skipped";
    skipReason = data.reason;
    interRoundMessage = "";
    isPractice = false;
  }

  function handleChampion(data: {
    championId: string;
    championName: string;
    runnerUpName: string;
  }) {
    clearAllTimers();
    clearTimer();
    subPhase = "champion";
    championId = data.championId;
    championName = data.championName;
    runnerUpName = data.runnerUpName;
  }

  onMount(() => {
    unsubs = [
      room.onMessage("standoff_bracket_init", handleBracketInit),
      room.onMessage("standoff_match_preview", handlePreview),
      room.onMessage("standoff_calibrate_start", handleCalibrating),
      room.onMessage("standoff_ready", handleReady),
      room.onMessage("standoff_paces_countdown", handleCountdown),
      room.onMessage("standoff_draw", handleDraw),
      room.onMessage("standoff_match_result", handleResult),
      room.onMessage("standoff_bracket_round_advance", handleRoundAdvance),
      room.onMessage("standoff_tournament_complete", handleChampion),
      room.onMessage("round_skipped", handleRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearAllTimers();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: player1 = state.players.get(player1Id);
  $: player2 = state.players.get(player2Id);

  let activeMusicTrack: "le_grand_chase" | null = null;

  $: {
    const nextMusicTrack = !skipReason && (
      subPhase === "waiting" ||
      subPhase === "preview" ||
      subPhase === "calibrating" ||
      subPhase === "countdown" ||
      subPhase === "draw" ||
      subPhase === "result"
    )
      ? "le_grand_chase"
      : null;
    if (nextMusicTrack !== activeMusicTrack) {
      activeMusicTrack = nextMusicTrack;
      dispatch("musictrackchange", { trackId: nextMusicTrack });
    }
  }
</script>

<div class="western-standoff-theme flex min-h-0 flex-1 flex-col overflow-hidden bg-[radial-gradient(circle_at_top,rgba(251,191,36,0.18),transparent_35%),linear-gradient(180deg,#1c0f07_0%,#09090b_100%)] px-[3vw] py-[3vh] text-white" data-testid="western-standoff-tv" style="--game-accent: #f59e0b; --game-accent-strong: #d97706;">
  <div class="mb-[2vh] flex flex-none items-start justify-between gap-6">
    <div>
      <p class="text-sm uppercase tracking-[0.4em] text-amber-300">Western Standoff</p>
      <h1 class="mt-1 text-[clamp(1.75rem,6vh,3rem)] font-black leading-tight text-white">Bracket Showdown</h1>
      {#if totalPlayers > 0}
        <p class="mt-1 text-base font-medium text-amber-50/95">{totalPlayers} duelists • {Math.max(1, totalRounds)} rounds • TV follows the full bracket live</p>
      {/if}
    </div>
    <div class="flex gap-3 text-right">
      <div class="rounded-2xl border border-amber-400/25 bg-black/45 px-5 py-3">
        <p class="text-xs uppercase tracking-widest text-amber-200">Stage</p>
        <p class="text-2xl font-black text-white">{isPractice ? "Practice" : bracketRound || "Waiting"}</p>
      </div>
      {#if remainingPlayers > 0 && !isPractice}
        <div class="rounded-2xl border border-white/10 bg-black/35 px-5 py-3">
          <p class="text-xs uppercase tracking-widest text-amber-200">Still standing</p>
          <p class="text-2xl font-black text-white">{remainingPlayers}</p>
        </div>
      {/if}
    </div>
  </div>

  {#if subPhase === "waiting"}
    <div class="flex flex-1 items-center justify-center text-center">
      <div class="space-y-4 rounded-[2.5rem] border border-amber-400/30 bg-black/45 px-12 py-10 shadow-2xl">
        <h2 class="text-5xl font-black text-amber-300">Awaiting Duelists</h2>
        <p class="text-xl text-amber-50/95">Phones load the standoff while the bracket prepares the next duel.</p>
        {#if totalPlayers > 0}
          <p class="text-base text-amber-100/90">The showdown is ready for {totalPlayers} players across {Math.max(1, totalRounds)} rounds.</p>
        {/if}
      </div>
    </div>

  {:else if subPhase === "preview" || subPhase === "calibrating" || subPhase === "countdown" || subPhase === "draw" || subPhase === "result"}
    <div class="grid min-h-0 flex-1 grid-cols-[1fr_auto_1fr] items-center gap-10">
      <div class="rounded-[2rem] border border-cyan-300/30 bg-black/45 p-[3vh] text-center shadow-2xl">
        {#if player1}
          <div class="mb-[1.5vh] flex justify-center"><PlayerIcon player={player1} size={64} /></div>
        {/if}
        <p class="text-4xl font-black text-cyan-200">{player1Name}</p>
      </div>

      <div class="text-center">
        {#if subPhase === "preview"}
          <p class="text-sm uppercase tracking-[0.4em] text-amber-200">{isPractice ? "Practice Duel" : "Up Next"}</p>
          <p class="mt-[1.5vh] text-7xl font-black text-white">VS</p>
          <p class="mt-[1.5vh] text-xl text-amber-50/95">Stand back-to-back and get set.</p>
        {:else if subPhase === "calibrating"}
          <p class="text-sm uppercase tracking-[0.4em] text-amber-200">Calibrating</p>
          <p class="mt-[1.5vh] text-7xl font-black text-white">{readyCount}/{totalCount}</p>
          <p class="mt-[1.5vh] text-xl text-amber-50/95">Lock your facing direction</p>
        {:else if subPhase === "countdown"}
          <p class="text-sm uppercase tracking-[0.4em] text-amber-200">Take Three Paces</p>
          <p class="mt-[1.5vh] text-8xl font-black text-white">{countdownValue > 0 ? countdownValue : "DRAW"}</p>
        {:else if subPhase === "draw"}
          <p class="text-sm uppercase tracking-[0.4em] text-red-300">Draw!</p>
          <p class="mt-[1.5vh] text-8xl font-black {timeRemaining < 2 ? 'text-red-400' : 'text-white'}">{Math.ceil(timeRemaining)}</p>
          <p class="mt-[1.5vh] text-xl text-amber-50/95">Turn, aim, fire</p>
        {:else if subPhase === "result"}
          <p class="text-sm uppercase tracking-[0.4em] text-green-300">Winner</p>
          <p class="mt-[1.5vh] text-5xl font-black text-white">{resultWinnerName}</p>
          <!-- A timeout carries the full draw window as reactionMs, not a real time. -->
          {#if resultReason === "shot" && reactionMs > 0}
            <p class="mt-[1.5vh] text-xl text-amber-100">Reaction {(reactionMs / 1000).toFixed(2)}s</p>
          {/if}
          <p class="mt-[1.5vh] text-sm uppercase tracking-widest text-amber-300">{resultReason}</p>
        {/if}
      </div>

      <div class="rounded-[2rem] border border-orange-300/30 bg-black/45 p-[3vh] text-center shadow-2xl">
        {#if player2}
          <div class="mb-[1.5vh] flex justify-center"><PlayerIcon player={player2} size={64} /></div>
        {/if}
        <p class="text-4xl font-black text-orange-200">{player2Name}</p>
      </div>
    </div>

    {#if subPhase === "result"}
      <div class="mt-[1.5vh] flex-none text-center text-lg text-amber-50/95">{resultLoserName} is out of this duel.</div>
    {/if}

  {:else if subPhase === "between_rounds"}
    <div class="flex flex-1 items-center justify-center text-center">
      <div class="max-w-4xl space-y-6 rounded-[2.5rem] border border-amber-400/30 bg-black/50 px-12 py-10 shadow-2xl">
        <p class="text-sm uppercase tracking-[0.45em] text-amber-200">Intermission</p>
        <h2 class="text-6xl font-black text-white">Round {bracketRound}</h2>
        <p class="text-2xl text-amber-50/95">{interRoundMessage}</p>
        {#if lastWinnerName}
          <div class="inline-flex rounded-full border border-green-400/30 bg-green-500/15 px-5 py-2 text-base font-semibold text-green-100">
            Last duel winner: {lastWinnerName}
          </div>
        {/if}
      </div>
    </div>

  {:else if subPhase === "skipped"}
    <div class="flex flex-1 items-center justify-center text-center">
      <div class="max-w-4xl space-y-6 rounded-[2.5rem] border border-amber-300/35 bg-black/55 px-12 py-10 shadow-2xl">
        <p class="text-sm uppercase tracking-[0.45em] text-amber-200">Town Notice</p>
        <h2 class="text-6xl font-black text-amber-100">Round Skipped</h2>
        <p class="text-2xl text-amber-50/95">{skipReason}</p>
      </div>
    </div>

  {:else if subPhase === "champion"}
    <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-[1.5vh] text-center">
      <p class="text-sm uppercase tracking-[0.5em] text-yellow-300">Champion</p>
      <h2 class="text-[clamp(2.5rem,10vh,4.5rem)] font-black leading-tight text-yellow-200">{championName}</h2>
      {#if runnerUpName}
        <p class="text-2xl text-amber-50/95">Runner-up: {runnerUpName}</p>
      {/if}
      <div class="mt-[1vh] w-full {sortedPlayers.length > 4 ? 'max-w-4xl' : 'max-w-xl'} rounded-[2rem] border border-amber-500/25 bg-black/45 p-[2.5vh]">
        <p class="mb-[1.5vh] text-xs uppercase tracking-widest text-amber-300">Final standings</p>
        <div class="grid gap-x-4 gap-y-[1vh] {sortedPlayers.length > 4 ? 'grid-cols-2' : ''}">
          {#each sortedPlayers.slice(0, STANDINGS_SHOWN) as player, index}
            <div class="flex items-center gap-4 rounded-2xl bg-white/5 px-4 py-[1vh]">
              <span class="w-8 text-center font-mono text-sm text-amber-200">{index + 1}.</span>
              <PlayerIcon player={player} size={28} />
              <span class="flex-1 truncate text-left text-lg {player.id === championId ? 'font-black text-yellow-200' : 'text-white'}">{player.name}</span>
              <span class="font-mono text-lg text-amber-100">{player.score}</span>
            </div>
          {/each}
        </div>
        {#if sortedPlayers.length > STANDINGS_SHOWN}
          <p class="mt-[1vh] text-sm text-amber-100/80">+{sortedPlayers.length - STANDINGS_SHOWN} more — full standings on everyone's phone</p>
        {/if}
      </div>
    </div>
  {/if}

  {#if subPhase !== "champion"}
    <div class="mt-[2vh] grid flex-none grid-cols-2 gap-6">
      <div class="rounded-3xl border border-amber-500/20 bg-black/35 px-5 py-[2vh]">
        <p class="mb-[1vh] text-xs uppercase tracking-widest text-amber-300">Leaderboard</p>
        <div class="grid grid-cols-2 gap-x-3 gap-y-[0.8vh]">
          {#each sortedPlayers.slice(0, 6) as player, index}
            <div class="flex min-w-0 items-center gap-2 rounded-2xl bg-white/5 px-3 py-[0.8vh]">
              <span class="w-6 text-center font-mono text-xs text-amber-200">{index + 1}.</span>
              <PlayerIcon player={player} size={24} />
              <span class="flex-1 truncate text-sm text-white">{player.name}</span>
              <span class="font-mono text-sm text-amber-100">{player.score}</span>
            </div>
          {/each}
        </div>
      </div>

      <div class="rounded-3xl border border-amber-500/20 bg-black/35 px-5 py-[2vh]">
        <p class="mb-[1vh] text-xs uppercase tracking-widest text-amber-300">Town bulletin</p>
        <div class="space-y-[1vh] text-left text-amber-50/95">
          <p><span class="font-black text-white">Arena:</span> Face away, take three paces, then turn on the draw.</p>
          <p><span class="font-black text-white">Shot rules:</span> Only fully turned, landscape draw poses count.</p>
          {#if subPhase === "between_rounds" && interRoundMessage}
            <p><span class="font-black text-white">Bracket:</span> {interRoundMessage}</p>
          {/if}
          {#if subPhase === "skipped" && skipReason}
            <p><span class="font-black text-white">Notice:</span> {skipReason}</p>
          {/if}
          {#if lastWinnerName}
            <p><span class="font-black text-white">Last duel:</span> {lastWinnerName} won the draw.</p>
          {/if}
        </div>
      </div>
    </div>
  {/if}
</div>

<style>
  /* Light-mode contrast: global `.light .text-<colour>-<50..300>` rules
     (!important) darken these tints for light surfaces, but this game keeps
     its dark western palette in light mode, so they ended up dark-on-dark.
     Restore the light tints inside the game root (higher specificity wins). */
  :global(.light) .western-standoff-theme :global(.text-amber-50) { color: #fffbeb !important; }
  :global(.light) .western-standoff-theme :global(.text-amber-100) { color: #fef3c7 !important; }
  :global(.light) .western-standoff-theme :global(.text-amber-200) { color: #fde68a !important; }
  :global(.light) .western-standoff-theme :global(.text-amber-300) { color: #fcd34d !important; }
  :global(.light) .western-standoff-theme :global(.text-yellow-100) { color: #fef9c3 !important; }
  :global(.light) .western-standoff-theme :global(.text-yellow-200) { color: #fef08a !important; }
  :global(.light) .western-standoff-theme :global(.text-yellow-300) { color: #fde047 !important; }
  :global(.light) .western-standoff-theme :global(.text-green-100) { color: #dcfce7 !important; }
  :global(.light) .western-standoff-theme :global(.text-green-200) { color: #bbf7d0 !important; }
  :global(.light) .western-standoff-theme :global(.text-green-300) { color: #86efac !important; }
  :global(.light) .western-standoff-theme :global(.text-red-200) { color: #fecaca !important; }
  :global(.light) .western-standoff-theme :global(.text-red-300) { color: #fca5a5 !important; }
  :global(.light) .western-standoff-theme :global(.text-red-400) { color: #f87171 !important; }
  :global(.light) .western-standoff-theme :global(.text-orange-200) { color: #fed7aa !important; }
  :global(.light) .western-standoff-theme :global(.text-cyan-200) { color: #a5f3fc !important; }
</style>
