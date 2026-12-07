<script lang="ts">
  /**
   * Phone game component for "Hot Potato" (registry-07).
   *
   * Redesigned: One physical phone IS the potato for the entire round.
   * The potato phone shows who to pass to. The receiver taps Accept on
   * the potato phone. All other phones show a spectating/waiting screen
   * until the voting phase, when everyone votes from their own phone.
   *
   * Server messages listened:
   *   potato_round_start, potato_show_target, potato_accepted,
   *   potato_exploded, potato_play_sound,
   *   potato_vote_start, potato_vote_confirmed, potato_vote_update,
   *   potato_result, round_skipped
   *
   * Client actions sent:
   *   { action: "potato_accept", passNumber }
   *   { action: "potato_vote", targetId }
   */
  import { onMount, onDestroy } from "svelte";
  import { requestRoundState } from "../roundStateSync";
  import type { Room } from "colyseus.js";
  import type { PlayerState } from "../../../../shared/types";
  import { vibrate } from "../../lib/haptics";

  export let room: Room;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 10). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "i_am_potato"    // My phone is the potato — showing pass target
    | "spectating"     // My phone is NOT the potato — watching
    | "exploded"       // Timer ran out
    | "voting"         // Vote: blame the holder or the target?
    | "results";       // Round results

  let subPhase: SubPhase = "waiting";

  // ── Potato device state ────────────────────────────────────────

  let iAmPotatoDevice = false;
  let potatoDeviceName = "";

  // ── Pass target (only relevant if I am the potato device) ─────

  let targetName = "";
  let passNumber = 0;
  let lastAcceptorName = "";

  // G07-1: when the potato says I took it but I didn't (the holder tapped my
  // name themselves), my own phone can undo the pass for a few seconds.
  let canDispute = false;
  let disputeTimer: ReturnType<typeof setTimeout> | null = null;
  let disputeNotice = "";
  let disputeNoticeTimer: ReturnType<typeof setTimeout> | null = null;

  function setDisputable(ms: number) {
    if (disputeTimer) { clearTimeout(disputeTimer); disputeTimer = null; }
    canDispute = ms > 0;
    if (canDispute) disputeTimer = setTimeout(() => (canDispute = false), ms);
  }

  // G07-1: the server ignores an accept within MIN_PASS_INTERVAL_MS of the
  // target being shown, and one naming a pass that already happened. Mirror
  // that here so a double-tap can't fire a second accept, and re-enable the
  // button if the server didn't move the potato on.
  const MIN_PASS_INTERVAL_MS = 1200;
  const ACCEPT_RETRY_MS = 2000;
  let acceptLocked = false;
  let acceptLockTimer: ReturnType<typeof setTimeout> | null = null;

  function lockAccept(ms: number) {
    acceptLocked = true;
    if (acceptLockTimer) clearTimeout(acceptLockTimer);
    acceptLockTimer = setTimeout(() => {
      acceptLocked = false;
      acceptLockTimer = null;
    }, ms);
  }

  // ── Explosion state ────────────────────────────────────────────

  let explodedHolderName = "";
  let explodedTargetName = "";
  let explodedPassCount = 0;

  // ── Voting state ───────────────────────────────────────────────

  let voteHolderId = "";
  let voteHolderName = "";
  let voteTargetId = "";
  let voteTargetName = "";
  let votingTimeLeft = 0;
  let votingEndTime = 0;
  let votingTimer: ReturnType<typeof setInterval> | null = null;
  let myVote: string | null = null;
  let voteConfirmed = false;
  let votesIn = 0;
  let totalVoters = 0;

  // ── Results state ──────────────────────────────────────────────

  let resultLoserName = "";
  let resultLoserId = "";
  let resultLoserPenalty = 0;
  let resultScores: Record<string, number> = {};
  let resultPassCount = 0;
  let resultPassLeaderName: string | null = null;
  let resultPassLeaderCount = 0;
  let resultHolderVotes = 0;
  let resultTargetVotes = 0;

  // ── Round skipped ──────────────────────────────────────────────

  let roundSkipped = false;
  let skipReason = "";

  // ── Helpers ────────────────────────────────────────────────────

  function clearAllTimers() {
    if (votingTimer) { clearInterval(votingTimer); votingTimer = null; }
    if (acceptLockTimer) { clearTimeout(acceptLockTimer); acceptLockTimer = null; }
    if (disputeTimer) { clearTimeout(disputeTimer); disputeTimer = null; }
    if (disputeNoticeTimer) { clearTimeout(disputeNoticeTimer); disputeNoticeTimer = null; }
  }

  // ── Actions ────────────────────────────────────────────────────

  function acceptPotato() {
    if (subPhase !== "i_am_potato" || acceptLocked) return;
    lockAccept(ACCEPT_RETRY_MS);
    room.send("game_input", { action: "potato_accept", passNumber });
  }

  function disputePass() {
    if (!canDispute) return;
    setDisputable(0);
    room.send("game_input", { action: "potato_not_me" });
  }

  function castVote(tid: string) {
    if (myVote || voteConfirmed) return;
    myVote = tid;
    room.send("game_input", { action: "potato_vote", targetId: tid });
  }

  // ── Message handlers ───────────────────────────────────────────

  function onPotatoRoundStart(data: {
    potatoDeviceId: string;
    potatoDeviceName: string;
  }) {
    // Reset round state
    roundSkipped = false;
    lastAcceptorName = "";
    passNumber = 0;
    myVote = null;
    voteConfirmed = false;
    setDisputable(0);
    disputeNotice = "";

    iAmPotatoDevice = data.potatoDeviceId === me?.id;
    potatoDeviceName = data.potatoDeviceName;

    if (iAmPotatoDevice) {
      subPhase = "i_am_potato";
      // Vibrate to alert: you are the potato! (§8.4 haptics polyfill)
      void vibrate([200, 100, 200, 100, 200]);
    } else {
      subPhase = "spectating";
    }
  }

  function onPotatoShowTarget(data: {
    targetId: string;
    targetName: string;
    passNumber: number;
  }) {
    // Only the potato device receives this
    targetName = data.targetName;
    passNumber = data.passNumber;
    subPhase = "i_am_potato";
    lockAccept(MIN_PASS_INTERVAL_MS + 100);
  }

  function onPotatoAccepted(data: {
    acceptorId?: string;
    acceptorName: string;
    passNumber: number;
    disputeMs?: number;
  }) {
    lastAcceptorName = data.acceptorName;
    passNumber = data.passNumber;
    setDisputable(!iAmPotatoDevice && data.acceptorId === me?.id ? (data.disputeMs ?? 0) : 0);
  }

  function onPassDisputed(data: { disputerName: string; holderName: string; passNumber: number }) {
    setDisputable(0);
    passNumber = data.passNumber;
    lastAcceptorName = data.passNumber > 0 ? data.holderName : "";
    disputeNotice = `${data.disputerName} didn't get it — the potato is still with ${data.holderName}.`;
    if (disputeNoticeTimer) clearTimeout(disputeNoticeTimer);
    disputeNoticeTimer = setTimeout(() => (disputeNotice = ""), 5000);
  }

  function onPotatoExploded(data: {
    holderId: string;
    holderName: string;
    targetId: string;
    targetName: string;
    passCount: number;
  }) {
    subPhase = "exploded";
    clearAllTimers();
    explodedHolderName = data.holderName;
    explodedTargetName = data.targetName;
    explodedPassCount = data.passCount;

    // Vibrate on explosion (§8.4 haptics polyfill)
    void vibrate([500, 200, 500]);
  }

  function onPotatoPlaySound() {
    // SOUND_PLACEHOLDER: Replace with actual explosion/alarm sound
    // Example: new Audio('/sounds/potato-explosion.mp3').play();
    // For now, just trigger a longer vibration pattern as haptic feedback
    void vibrate([100, 50, 100, 50, 300, 100, 500]);
  }

  function onPotatoVoteStart(data: {
    holderId: string;
    holderName: string;
    targetId: string;
    targetName: string;
    durationMs: number;
    serverTimestamp: number;
  }) {
    subPhase = "voting";
    voteHolderId = data.holderId;
    voteHolderName = data.holderName;
    voteTargetId = data.targetId;
    voteTargetName = data.targetName;
    myVote = null;
    voteConfirmed = false;
    votesIn = 0;

    votingEndTime = data.serverTimestamp + data.durationMs;
    votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);

    clearAllTimers();
    votingTimer = setInterval(() => {
      votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onPotatoVoteConfirmed() {
    voteConfirmed = true;
  }

  function onPotatoVoteUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onPotatoResult(data: {
    loserId: string;
    loserName: string;
    loserPenalty: number;
    scores: Record<string, number>;
    passCount: number;
    passLeaderName: string | null;
    passLeaderCount: number;
    holderVotes: number;
    targetVotes: number;
  }) {
    subPhase = "results";
    clearAllTimers();
    resultLoserId = data.loserId;
    resultLoserName = data.loserName;
    resultLoserPenalty = data.loserPenalty;
    resultScores = data.scores;
    resultPassCount = data.passCount;
    resultPassLeaderName = data.passLeaderName;
    resultPassLeaderCount = data.passLeaderCount;
    resultHolderVotes = data.holderVotes;
    resultTargetVotes = data.targetVotes;
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ──────────────────────────────────────────────────

  onMount(() => {
    unsubs = [
      room.onMessage("potato_round_start", onPotatoRoundStart),
      room.onMessage("potato_show_target", onPotatoShowTarget),
      room.onMessage("potato_accepted", onPotatoAccepted),
      room.onMessage("potato_pass_disputed", onPassDisputed),
      room.onMessage("potato_exploded", onPotatoExploded),
      room.onMessage("potato_play_sound", onPotatoPlaySound),
      room.onMessage("potato_vote_start", onPotatoVoteStart),
      room.onMessage("potato_vote_confirmed", onPotatoVoteConfirmed),
      room.onMessage("potato_vote_update", onPotatoVoteUpdate),
      room.onMessage("potato_result", onPotatoResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];

    // M21 (theme #1): if this phone remounted mid-round (page refresh), the
    // one-shot broadcasts already fired. Ask the server to re-send the current
    // sub-phase so we don't sit on "waiting" for the rest of the round.
    requestRoundState(room);
  });

  onDestroy(() => {
    clearAllTimers();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ────────────────────────────────────────────────────

  $: myScore = resultScores[me?.id ?? ""] ?? 0;
  $: iWasLoser = resultLoserId === me?.id;
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-6 p-6" style="--game-accent: #f97316; --game-accent-strong: #ea580c;" data-testid="hot-potato">

  {#if roundSkipped}
    <div class="text-center space-y-3">
      <h2 class="text-xl font-black text-yellow-400">Round Skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-3">
      <p class="text-5xl">🥔</p>
      <p class="text-app-muted">Get ready...</p>
      <p class="text-xs text-app-faint">A phone is about to become the hot potato!</p>
    </div>

  {:else if subPhase === "i_am_potato"}
    <!-- MY PHONE IS THE POTATO -->
    <div class="w-full max-w-sm space-y-5 text-center">
      <!-- Hot potato pulsing visual -->
      <div class="relative mx-auto w-28 h-28">
        <div class="absolute inset-0 bg-red-600/30 rounded-full animate-ping"></div>
        <div class="relative w-28 h-28 bg-gradient-to-br from-orange-500 to-red-600 rounded-full flex items-center justify-center border-4 border-orange-400 shadow-lg shadow-red-500/50">
          <span class="text-5xl">🥔</span>
        </div>
      </div>

      {#if passNumber === 0}
        <!-- First pass: instruct the potato device owner -->
        <div class="space-y-2">
          <p class="text-lg font-black text-red-400">YOUR PHONE IS THE POTATO!</p>
          <p class="text-base text-app-secondary">
            Hand this phone to
          </p>
          <p class="text-3xl font-black text-orange-400">{targetName}</p>
        </div>
      {:else}
        <!-- Subsequent passes: the person now holding the potato phone sees this -->
        <div class="space-y-2">
          <p class="text-lg font-black text-orange-400">PASS THIS PHONE TO:</p>
          <p class="text-3xl font-black text-yellow-300">{targetName}</p>
        </div>
      {/if}

      <button
        class="btn btn-warning btn-lg btn-block py-5 text-xl font-black"
        on:click={acceptPotato}
        disabled={acceptLocked}
        data-testid="potato-accept"
      >
        I'M {targetName.toUpperCase()} — I HAVE IT!
      </button>

      <p class="text-xs text-app-faint">
        {passNumber} pass{passNumber !== 1 ? "es" : ""} so far
      </p>
    </div>

  {:else if subPhase === "spectating"}
    <!-- My phone is NOT the potato — waiting screen -->
    <div class="w-full max-w-sm space-y-5 text-center">
      <div class="mx-auto w-24 h-24 bg-app-surface-alt border-2 border-app rounded-full flex items-center justify-center">
        <span class="text-4xl opacity-50">🥔</span>
      </div>

      <div class="space-y-2">
        <p class="text-lg text-app-muted">The potato is being passed around...</p>
        <p class="text-sm text-app-faint">
          <span class="font-bold text-orange-400">{potatoDeviceName}</span>'s phone is the potato
        </p>
        {#if lastAcceptorName}
          <p class="text-sm text-app-faint">
            Last accepted by <span class="text-app-primary font-semibold">{lastAcceptorName}</span>
          </p>
        {/if}
        <p class="text-xs text-app-dim">{passNumber} pass{passNumber !== 1 ? "es" : ""} so far</p>
      </div>

      {#if canDispute}
        <div class="space-y-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4" role="alert">
          <p class="text-sm text-app-primary">The potato says <strong>you</strong> just took it.</p>
          <button type="button" class="btn btn-secondary btn-block" on:click={disputePass} data-testid="potato-not-me">
            Not me — I don't have it
          </button>
        </div>
      {/if}
      {#if disputeNotice}
        <p class="text-sm font-semibold text-amber-400" role="status">{disputeNotice}</p>
      {/if}

      <p class="text-xs text-app-dim italic">
        Wait for the potato to explode, then you'll vote!
      </p>
    </div>

  {:else if subPhase === "exploded"}
    <!-- BOOM! -->
    <div class="w-full max-w-sm space-y-5 text-center">
      <div class="text-7xl animate-bounce">💥</div>
      <h2 class="text-3xl font-black text-red-400">BOOM!</h2>
      <p class="text-lg text-app-secondary">
        The potato exploded after <span class="font-bold text-orange-400">{explodedPassCount}</span> passes!
      </p>
      <div class="bg-app-surface-alt rounded-xl p-4 space-y-2">
        <p class="text-sm text-app-muted">
          <span class="font-bold text-app-primary">{explodedHolderName}</span> was holding it
        </p>
        <p class="text-sm text-app-muted">
          <span class="font-bold text-app-primary">{explodedTargetName}</span> was supposed to receive it
        </p>
      </div>
      <p class="text-sm text-app-faint">Get ready to vote...</p>
    </div>

  {:else if subPhase === "voting"}
    <!-- Vote: who's to blame? -->
    <div class="w-full max-w-sm space-y-4">
      <div class="text-center">
        <h2 class="text-xl font-black text-orange-400">Who Should Lose Points?</h2>
        <p class="text-sm text-app-muted mt-1">
          Was it the holder's fault or the receiver's?
        </p>
        <p class="text-sm text-app-faint mt-1">
          {Math.ceil(votingTimeLeft)}s remaining
          {#if votesIn > 0}
            <span class="ml-2 text-app-faint">({votesIn}/{totalVoters} voted)</span>
          {/if}
        </p>
      </div>

      {#if voteConfirmed}
        <div class="bg-orange-900 border border-orange-600 rounded-xl p-4 text-center">
          <p class="text-orange-200 font-bold">Vote submitted!</p>
          <p class="text-orange-400 text-sm mt-1">Waiting for others...</p>
        </div>
      {:else}
        <div class="space-y-3">
          <!-- Vote for the holder -->
          <button
            class="w-full text-left px-4 py-4 rounded-lg border transition-colors active:scale-[0.98]
              {myVote === voteHolderId
                ? 'border-red-500 bg-red-900 text-app-primary'
                : 'border-app bg-app-surface-alt text-app-secondary active:border-red-500'}"
            on:click={() => castVote(voteHolderId)}
            disabled={!!myVote}
          >
            <p class="font-semibold text-lg">{voteHolderName}</p>
            <p class="text-xs text-app-muted mt-1">Was holding the potato</p>
          </button>

          <div class="text-center text-xs text-app-dim uppercase tracking-widest">or</div>

          <!-- Vote for the target -->
          <button
            class="w-full text-left px-4 py-4 rounded-lg border transition-colors active:scale-[0.98]
              {myVote === voteTargetId
                ? 'border-yellow-500 bg-yellow-900 text-app-primary'
                : 'border-app bg-app-surface-alt text-app-secondary active:border-yellow-500'}"
            on:click={() => castVote(voteTargetId)}
            disabled={!!myVote}
          >
            <p class="font-semibold text-lg">{voteTargetName}</p>
            <p class="text-xs text-app-muted mt-1">Was supposed to receive it</p>
          </button>
        </div>

        <p class="text-xs text-app-dim text-center">
          The most-voted player loses points
        </p>
      {/if}
    </div>

  {:else if subPhase === "results"}
    <!-- Results -->
    <div class="w-full max-w-sm space-y-4 text-center">
      <h2 class="text-xl font-black text-orange-400">Round Results</h2>

      <!-- Loser -->
      <div class="bg-red-900/40 border border-red-600 rounded-xl p-4">
        <p class="text-xs text-red-400 uppercase tracking-widest mb-1">Voted Out</p>
        <p class="text-2xl font-black text-red-200">{resultLoserName}</p>
        <p class="text-red-400 font-bold text-lg mt-1">-{resultLoserPenalty}</p>
        <p class="text-xs text-app-muted mt-1">
          {resultHolderVotes} voted holder · {resultTargetVotes} voted receiver
        </p>
      </div>

      <!-- My score -->
      <div class="bg-app-surface-alt rounded-xl p-4 space-y-2">
        {#if iWasLoser}
          <p class="text-red-400 font-bold">You were voted out!</p>
        {:else}
          <p class="text-green-400 font-bold">You survived!</p>
        {/if}
        <p class="text-3xl font-black {myScore >= 0 ? 'text-green-400' : 'text-red-400'}">
          {myScore >= 0 ? "+" : ""}{myScore}
        </p>
      </div>

      <!-- Stats -->
      <div class="bg-app-overlay rounded-xl p-3 space-y-1">
        <p class="text-xs text-app-faint">
          {resultPassCount} pass{resultPassCount !== 1 ? "es" : ""} this round
        </p>
        {#if resultPassLeaderName}
          <p class="text-xs text-app-faint">
            Most passes: <span class="text-orange-400 font-bold">{resultPassLeaderName}</span>
            ({resultPassLeaderCount}, +25 bonus)
          </p>
        {/if}
      </div>
    </div>
  {/if}
</div>
