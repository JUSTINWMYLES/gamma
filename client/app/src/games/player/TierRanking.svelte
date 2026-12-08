<script lang="ts">
  /**
   * Phone game component for "S-Tier Ranking" (registry-11).
   *
   * Server messages listened:
   *   tr_category_phase, tr_category_chosen, tr_entry_phase, tr_entry_ack,
   *   tr_entry_progress, tr_ranking_phase, tr_rankings_ack, tr_round_result,
   *   round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";

  export let room: Room;
  // Passed by GameScreen to every game; this one reads everything it needs
  // from its own messages, so the prop is accepted but unused.
  export const state: RoomState | undefined = undefined;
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
    | "category_pick_chooser"
    | "category_pick_waiting"
    | "entry_submit"
    | "tier_rank"
    | "result";

  let subPhase: SubPhase = "waiting";

  /** G11-1: server-issued token for the current round, echoed on submit
   * (the practice round's `state.currentRound` is 0, which the server never
   * accepted). */
  let roundToken: number | null = null;

  // ── Category phase ───────────────────────────────────────────────
  let chooserId = "";
  let chooserName = "";
  let suggestions: string[] = [];
  let categoryInput = "";
  let categoryDurationMs = 30000;
  let categoryStartedAt = 0;

  // ── Entry phase ──────────────────────────────────────────────────
  let category = "";
  let entryInput = "";
  let entrySubmitted = false;
  let entryAccepted = false;
  let entryRejectedReason = "";
  let currentEntryCount = 0;
  let entryDurationMs = 30000;
  let entryStartedAt = 0;

  // ── Ranking phase ────────────────────────────────────────────────
  const TIERS = ["S", "A", "B", "C", "D"] as const;
  type Tier = (typeof TIERS)[number];

  let rankingItems: string[] = [];
  let playerTierChoices: Record<string, Tier | ""> = {};
  let rankingsSubmitted = false;
  let rankingDurationMs = 90000;
  let rankingStartedAt = 0;

  // ── Results ──────────────────────────────────────────────────────
  interface FinalTier {
    item: string;
    tier: Tier;
    voteCounts: Record<Tier, number>;
  }
  let finalTiers: FinalTier[] = [];
  let roundScores: Record<string, number> = {};
  let resultCategory = "";

  // ── Round skipped ────────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

  // ── Timer ────────────────────────────────────────────────────────
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  function startTimer(startedAt: number, durationMs: number) {
    clearTimer();
    timerInterval = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      timeLeft = Math.max(0, (durationMs - elapsed) / 1000);
    }, 100);
  }

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  // ── Actions ──────────────────────────────────────────────────────
  function submitCategory(cat: string) {
    const trimmed = cat.trim();
    if (!trimmed) return;
    room.send("game_input", { action: "tr_set_category", category: trimmed });
  }

  function submitEntry() {
    const trimmed = entryInput.trim();
    if (!trimmed || entrySubmitted) return;
    entrySubmitted = true;
    entryRejectedReason = "";
    // M4/S28 / G11-1: echo the server's round token so a stale submission is rejected.
    room.send("game_input", { action: "tr_submit_entry", entry: trimmed, roundToken });
  }

  function setTier(item: string, tier: Tier) {
    if (rankingsSubmitted) return;
    playerTierChoices = { ...playerTierChoices, [item]: tier };
  }

  function submitRankings() {
    if (rankingsSubmitted) return;
    const allRanked = rankingItems.every((item) => playerTierChoices[item]);
    if (!allRanked) return;

    rankingsSubmitted = true;
    const rankings = rankingItems.map((item) => ({
      item,
      tier: playerTierChoices[item] as Tier,
    }));
    // M4/S28 / G11-1: echo the server's round token so a stale submission is rejected.
    room.send("game_input", { action: "tr_submit_rankings", rankings, roundToken });
  }

  // ── Message handlers ─────────────────────────────────────────────
  function takeRoundToken(token: unknown) {
    if (typeof token === "number") roundToken = token;
  }

  function onCategoryPhase(data: {
    chooserId: string;
    chooserName: string;
    suggestions: string[];
    durationMs: number;
    roundToken?: number;
  }) {
    takeRoundToken(data.roundToken);
    chooserId = data.chooserId;
    chooserName = data.chooserName;
    suggestions = data.suggestions;
    categoryDurationMs = data.durationMs;
    categoryStartedAt = Date.now();
    roundSkipped = false;

    subPhase = me?.id === chooserId ? "category_pick_chooser" : "category_pick_waiting";
    startTimer(categoryStartedAt, categoryDurationMs);
  }

  function onCategoryChosen(data: { category: string }) {
    clearTimer();
    category = data.category;
    // Move to entry phase next
  }

  function onEntryPhase(data: {
    category: string;
    durationMs: number;
    roundToken?: number;
    currentEntryCount?: number;
  }) {
    takeRoundToken(data.roundToken);
    category = data.category;
    entryDurationMs = data.durationMs;
    entryStartedAt = Date.now();
    entryInput = "";
    entrySubmitted = false;
    entryAccepted = false;
    entryRejectedReason = "";
    currentEntryCount = data.currentEntryCount ?? 0;
    subPhase = "entry_submit";
    startTimer(entryStartedAt, entryDurationMs);
  }

  function onEntryAck(data: { accepted: boolean; reason?: string; currentEntryCount?: number; entry?: string }) {
    if (typeof data.currentEntryCount === "number") currentEntryCount = data.currentEntryCount;
    if (data.accepted) {
      entryAccepted = true;
      entrySubmitted = true;
      // G11-4: after a resync the input is empty — show the entry the server holds.
      if (typeof data.entry === "string" && data.entry) entryInput = data.entry;
    } else {
      entrySubmitted = false;
      entryRejectedReason = data.reason ?? "That entry was not accepted.";
    }
  }

  function onEntryProgress(data: { currentEntryCount: number }) {
    if (typeof data.currentEntryCount === "number") currentEntryCount = data.currentEntryCount;
  }

  function onRankingPhase(data: { items: string[]; category: string; durationMs: number; roundToken?: number }) {
    takeRoundToken(data.roundToken);
    clearTimer();
    rankingItems = data.items;
    category = data.category;
    rankingDurationMs = data.durationMs;
    rankingStartedAt = Date.now();
    rankingsSubmitted = false;
    // Reset choices
    playerTierChoices = {};
    for (const item of rankingItems) {
      playerTierChoices[item] = "";
    }
    subPhase = "tier_rank";
    startTimer(rankingStartedAt, rankingDurationMs);
  }

  function onRankingsAck(data: { rankings?: { item: string; tier: Tier }[] } | undefined) {
    // G11-4: also sent on a mid-round resync — restore the submitted screen
    // and this phone's own choices (used for the ✓/✕ marks on the results).
    rankingsSubmitted = true;
    if (data && Array.isArray(data.rankings) && data.rankings.length > 0) {
      const restored: Record<string, Tier | ""> = { ...playerTierChoices };
      for (const r of data.rankings) {
        if (r && typeof r.item === "string" && (TIERS as readonly string[]).includes(r.tier)) {
          restored[r.item] = r.tier;
        }
      }
      playerTierChoices = restored;
    }
  }

  function onRoundResult(data: {
    finalTiers: FinalTier[];
    scores: Record<string, number>;
    category: string;
  }) {
    clearTimer();
    finalTiers = data.finalTiers;
    roundScores = data.scores;
    resultCategory = data.category;
    subPhase = "result";
  }

  function onRoundSkipped(data: { reason: string }) {
    clearTimer();
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ────────────────────────────────────────────────────
  onMount(() => {
    // M21 (theme #1): if this phone remounted mid-round (page refresh), the
    // one-shot phase broadcasts already fired. Ask the server to re-send the
    // current phase so we don't sit on a stale "waiting" screen.
    requestRoundState(room);

    unsubs = [
      room.onMessage("tr_category_phase", onCategoryPhase),
      room.onMessage("tr_category_chosen", onCategoryChosen),
      room.onMessage("tr_entry_phase", onEntryPhase),
      room.onMessage("tr_entry_ack", onEntryAck),
      room.onMessage("tr_entry_progress", onEntryProgress),
      room.onMessage("tr_ranking_phase", onRankingPhase),
      room.onMessage("tr_rankings_ack", onRankingsAck),
      room.onMessage("tr_round_result", onRoundResult),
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

  // ── Derived ──────────────────────────────────────────────────────
  $: timerDisplay = Math.ceil(timeLeft);
  $: allRanked = rankingItems.length > 0 && rankingItems.every((item) => playerTierChoices[item]);
  $: myRoundScore = me ? roundScores[me.id] ?? 0 : 0;

  /**
   * G11-3: mirrors the server's scoring — a pick scores when it is one of the
   * most popular tiers among the OTHER players' votes (own vote excluded,
   * ties count for every tied tier).
   */
  function matchesOthers(voteCounts: Record<Tier, number>, myVote: Tier | "" | undefined): boolean {
    if (!myVote) return false;
    const others: Record<Tier, number> = { ...voteCounts };
    if ((others[myVote] ?? 0) > 0) others[myVote] -= 1;
    let best = 0;
    for (const t of TIERS) best = Math.max(best, others[t] ?? 0);
    return best > 0 && others[myVote] === best;
  }

  const TIER_COLORS: Record<string, string> = {
    S: "bg-yellow-500 hover:bg-yellow-400",
    A: "bg-green-600 hover:bg-green-500",
    B: "bg-blue-600 hover:bg-blue-500",
    C: "bg-purple-600 hover:bg-purple-500",
    D: "bg-gray-600 hover:bg-gray-500",
  };

  /** Solid tier colours keep fixed label colours so both themes stay legible. */
  const TIER_BUTTON_TEXT: Record<string, string> = {
    S: "text-amber-950",
    A: "text-white",
    B: "text-white",
    C: "text-white",
    D: "text-white",
  };

  const TIER_SELECTED_COLORS: Record<string, string> = {
    S: "bg-yellow-500 ring-2 ring-yellow-300",
    A: "bg-green-600 ring-2 ring-green-300",
    B: "bg-blue-600 ring-2 ring-blue-300",
    C: "bg-purple-600 ring-2 ring-purple-300",
    D: "bg-gray-600 ring-2 ring-gray-300",
  };
</script>

<div class="flex-1 flex flex-col gap-4 overflow-y-auto rounded-[28px] border border-app-strong bg-app-base p-4" style="--game-accent: #f59e0b; --game-accent-strong: #d97706;" data-testid="tier-ranking">
  {#if roundSkipped}
    <div class="text-center space-y-3 mt-8">
      <h2 class="text-xl font-black text-yellow-400">Round Skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-4 mt-8">
      <h2 class="text-3xl font-black text-yellow-400">S-Tier Ranking</h2>
      <p class="text-app-secondary">Predict the group's consensus to score!</p>
      <p class="text-app-muted text-sm">Waiting for round to start...</p>
    </div>

  {:else if subPhase === "category_pick_chooser"}
    <!-- ── Chooser: pick a category ──────────────────────────── -->
    <div class="space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-xl font-black text-yellow-400">You're the Chooser!</h2>
        <p class="text-2xl font-mono font-bold {timerDisplay < 10 ? 'text-red-400' : 'text-app-primary'}">{timerDisplay}</p>
      </div>
      <p class="text-app-secondary text-sm">Pick a category or type your own:</p>

      <!-- Free text input -->
      <div class="flex gap-2">
        <input
          type="text"
          placeholder="Type your own category..."
          bind:value={categoryInput}
          maxlength={60}
          class="field flex-1 min-w-0"
          on:keydown={(e) => e.key === "Enter" && submitCategory(categoryInput)}
        />
        <button
          class="btn btn-warning"
          on:click={() => submitCategory(categoryInput)}
        >Go</button>
      </div>

      <!-- Suggestions -->
      <div class="space-y-1">
        <p class="text-xs text-app-faint uppercase tracking-widest">Suggestions</p>
        <div class="grid grid-cols-2 gap-2">
          {#each suggestions as suggestion}
            <button
              class="min-h-[44px] px-3 py-2 rounded-xl bg-app-surface-alt border border-app text-app-secondary text-sm text-left
                hover:border-yellow-500 hover:bg-app-dim active:scale-95 transition-all"
              on:click={() => submitCategory(suggestion)}
            >{suggestion}</button>
          {/each}
        </div>
      </div>
    </div>

  {:else if subPhase === "category_pick_waiting"}
    <!-- ── Non-chooser: waiting ───────────────────────────────── -->
    <div class="text-center space-y-4 mt-8">
      <p class="text-xs text-app-faint uppercase tracking-widest">Category Pick</p>
      <p class="text-2xl font-mono font-bold {timerDisplay < 10 ? 'text-red-400' : 'text-app-primary'}">{timerDisplay}</p>
      <div class="bg-app-surface-alt rounded-2xl p-6 space-y-2">
        <p class="text-4xl">🎲</p>
        <p class="text-lg font-bold text-yellow-400">{chooserName}</p>
        <p class="text-app-muted text-sm">is choosing the category...</p>
      </div>
    </div>

  {:else if subPhase === "entry_submit"}
    <!-- ── Entry submission ───────────────────────────────────── -->
    <div class="space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-black text-teal-400">Submit Your Entry</h2>
        <p class="text-2xl font-mono font-bold {timerDisplay < 10 ? 'text-red-400' : 'text-app-primary'}">{timerDisplay}</p>
      </div>

      <div class="bg-app-surface-alt rounded-xl px-4 py-3">
        <p class="text-xs text-app-faint uppercase tracking-widest">Category</p>
        <p class="text-lg font-bold text-app-primary">{category}</p>
      </div>

      {#if entryAccepted}
        <div class="bg-green-900/40 rounded-xl p-4 border border-green-500/30 text-center">
          <p class="text-green-400 font-bold text-lg">✓ Entry submitted!</p>
          <p class="text-app-muted text-sm mt-1">"{entryInput}" is locked in.</p>
          <p class="text-app-faint text-xs mt-2">{currentEntryCount} submission{currentEntryCount !== 1 ? "s" : ""} so far</p>
        </div>
      {:else}
        <div class="space-y-3">
          <input
            type="text"
            placeholder="Your entry for this category..."
            bind:value={entryInput}
            maxlength={60}
            disabled={entrySubmitted}
            class="field disabled:opacity-50"
            on:keydown={(e) => e.key === "Enter" && submitEntry()}
          />

          {#if entryRejectedReason}
            <p class="text-red-400 text-sm">{entryRejectedReason}</p>
          {/if}

          <button
            class="btn btn-primary btn-block"
            disabled={!entryInput.trim() || entrySubmitted}
            on:click={submitEntry}
          >Submit Entry</button>

          <p class="text-xs text-app-faint text-center">{currentEntryCount} submission{currentEntryCount !== 1 ? "s" : ""} so far</p>
        </div>
      {/if}
    </div>

  {:else if subPhase === "tier_rank"}
    <!-- ── Tier ranking ───────────────────────────────────────── -->
    <div class="space-y-3">
      <div class="flex items-center justify-between">
        <h2 class="text-lg font-black text-rose-400">Rank Everything!</h2>
        <p class="text-2xl font-mono font-bold {timerDisplay < 10 ? 'text-red-400' : 'text-app-primary'}">{timerDisplay}</p>
      </div>

      <div class="bg-app-surface-alt rounded-xl px-4 py-2">
        <p class="text-xs text-app-faint uppercase tracking-widest">Category</p>
        <p class="font-bold text-app-primary">{category}</p>
      </div>

      {#if rankingsSubmitted}
        <div class="bg-green-900/40 rounded-xl p-4 border border-green-500/30 text-center">
          <p class="text-green-400 font-bold">✓ Rankings submitted!</p>
          <p class="text-app-muted text-sm">Waiting for results...</p>
        </div>
      {:else}
        <div class="space-y-3">
          {#each rankingItems as item}
            <div class="bg-app-surface-alt rounded-xl p-3 space-y-2">
              <p class="font-bold text-app-primary text-sm">{item}</p>
              <div class="flex gap-1">
                {#each TIERS as tier}
                  <button
                    class="flex-1 min-h-[44px] py-2 rounded-lg text-base font-black transition-all active:scale-95 {TIER_BUTTON_TEXT[tier]}
                      {playerTierChoices[item] === tier
                        ? TIER_SELECTED_COLORS[tier]
                        : TIER_COLORS[tier] + ' opacity-60'}"
                    aria-pressed={playerTierChoices[item] === tier}
                    on:click={() => setTier(item, tier)}
                  >{tier}</button>
                {/each}
              </div>
            </div>
          {/each}

          <button
            class="btn btn-block {allRanked ? 'btn-primary' : 'btn-secondary'}"
            disabled={!allRanked}
            on:click={submitRankings}
          >
            {allRanked ? "Submit Rankings!" : `Rank all ${rankingItems.length} items to submit`}
          </button>
        </div>
      {/if}
    </div>

  {:else if subPhase === "result"}
    <!-- ── Results ────────────────────────────────────────────── -->
    <div class="space-y-3">
      <div class="text-center space-y-1">
        <p class="text-xs text-app-secondary uppercase tracking-widest">Results</p>
        <p class="font-bold text-app-secondary">{resultCategory}</p>
      </div>

      <div class="space-y-2">
        {#each finalTiers as { item, tier, voteCounts }}
          {@const myVote = playerTierChoices[item]}
          {@const didMatch = matchesOthers(voteCounts, myVote)}
          <div class="bg-app-surface-alt rounded-xl p-3 space-y-1 border
            {didMatch ? 'border-green-500/40' : 'border-app'}">
            <div class="flex items-center justify-between">
              <p class="text-sm font-bold text-app-primary truncate">{item}</p>
              <span class="text-lg font-black ml-2
                {tier === 'S' ? 'text-yellow-400' :
                 tier === 'A' ? 'text-green-400' :
                 tier === 'B' ? 'text-blue-400' :
                 tier === 'C' ? 'text-purple-400' : 'text-app-muted'}">
                {tier}
              </span>
            </div>
            <div class="flex gap-1 text-xs text-app-secondary">
              {#each TIERS as t}
                <span class="{t === tier ? 'text-app-primary font-bold' : ''}">{t}:{voteCounts[t]}</span>
              {/each}
              {#if myVote}
                <span class="ml-2 {didMatch ? 'text-green-400' : 'text-red-400'}">
                  (you: {myVote}{didMatch ? ' ✓' : ' ✕'})
                </span>
              {/if}
            </div>
          </div>
        {/each}
      </div>

      <div class="text-center mt-4">
        <p class="text-sm text-app-secondary">Your score this round:</p>
        <p class="text-4xl font-black {myRoundScore > 0 ? 'text-yellow-400' : 'text-app-muted'}">
          +{myRoundScore}
        </p>
      </div>
    </div>
  {/if}
</div>
