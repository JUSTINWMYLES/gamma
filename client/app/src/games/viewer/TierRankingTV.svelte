<script lang="ts">
  /**
   * TV/Viewer game component for "S-Tier Ranking" (registry-11).
   *
   * Displays the category-pick prompt, entry count during submission,
   * tier-ranking countdown, and the animated results reveal.
   *
   * Server messages listened:
   *   tr_category_phase, tr_category_chosen, tr_entry_phase, tr_entry_progress,
   *   tr_ranking_phase, tr_round_result, round_skipped
   *
   * Display-only (GX-02): never sends. A TV that joins/refreshes mid-round is
   * re-synced by the server pushing the current phase snapshot.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────
  type SubPhase =
    | "waiting"
    | "category_pick"
    | "entry_submit"
    | "tier_rank"
    | "result";

  let subPhase: SubPhase = "waiting";

  // ── Category phase ───────────────────────────────────────────────
  let chooserName = "";
  let categoryDurationMs = 30000;
  let categoryStartedAt = 0;
  let category = "";

  // ── Entry phase ──────────────────────────────────────────────────
  let currentEntryCount = 0;
  let totalPlayers = 0;
  let entryDurationMs = 30000;
  let entryStartedAt = 0;

  // ── Ranking phase ────────────────────────────────────────────────
  let rankingItems: string[] = [];
  let rankingDurationMs = 90000;
  let rankingStartedAt = 0;

  // ── Results ──────────────────────────────────────────────────────
  const TIERS = ["S", "A", "B", "C", "D"] as const;
  type Tier = (typeof TIERS)[number];
  const REVEAL_TIERS = ["D", "C", "B", "A", "S"] as const;

  interface FinalTier {
    item: string;
    tier: Tier;
    voteCounts: Record<Tier, number>;
  }
  let finalTiers: FinalTier[] = [];
  let roundScores: Record<string, number> = {};
  let resultCategory = "";
  let revealedCount = 0;
  let revealStepMs = 5000;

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

  // ── Results reveal animation ─────────────────────────────────────
  let revealInterval: ReturnType<typeof setInterval> | null = null;

  function startReveal(tiers: FinalTier[], elapsedMs = 0) {
    // A mid-reveal resync (elapsedMs > 0) resumes where the room already is.
    revealedCount = Math.min(tiers.length, Math.max(0, Math.floor(elapsedMs / revealStepMs)));
    finalTiers = tiers;
    if (revealInterval) clearInterval(revealInterval);
    revealInterval = setInterval(() => {
      if (revealedCount < finalTiers.length) {
        revealedCount++;
      } else {
        if (revealInterval) clearInterval(revealInterval);
      }
    }, revealStepMs);
  }

  // ── Message handlers ─────────────────────────────────────────────
  function onCategoryPhase(data: {
    chooserId: string;
    chooserName: string;
    suggestions: string[];
    durationMs: number;
  }) {
    chooserName = data.chooserName;
    categoryDurationMs = data.durationMs;
    categoryStartedAt = Date.now();
    category = "";
    roundSkipped = false;
    currentEntryCount = 0;
    totalPlayers = state.players.size;
    subPhase = "category_pick";
    startTimer(categoryStartedAt, categoryDurationMs);
  }

  function onCategoryChosen(data: { category: string }) {
    clearTimer();
    category = data.category;
  }

  function onEntryPhase(data: {
    category: string;
    durationMs: number;
    currentEntryCount?: number;
    expectedCount?: number;
  }) {
    category = data.category;
    entryDurationMs = data.durationMs;
    entryStartedAt = Date.now();
    currentEntryCount = data.currentEntryCount ?? 0;
    totalPlayers = data.expectedCount ?? state.players.size;
    subPhase = "entry_submit";
    startTimer(entryStartedAt, entryDurationMs);
  }

  /** G11-2: broadcast on every accepted entry (the ack only reaches the submitter). */
  function onEntryProgress(data: { currentEntryCount: number; expectedCount?: number }) {
    if (typeof data.currentEntryCount === "number") currentEntryCount = data.currentEntryCount;
    if (typeof data.expectedCount === "number") totalPlayers = data.expectedCount;
  }

  function onRankingPhase(data: { items: string[]; category: string; durationMs: number }) {
    clearTimer();
    rankingItems = data.items;
    category = data.category;
    rankingDurationMs = data.durationMs;
    rankingStartedAt = Date.now();
    subPhase = "tier_rank";
    startTimer(rankingStartedAt, rankingDurationMs);
  }

  function onRoundResult(data: {
    finalTiers: FinalTier[];
    scores: Record<string, number>;
    category: string;
    revealStepMs?: number;
    elapsedMs?: number;
  }) {
    clearTimer();
    roundScores = data.scores;
    resultCategory = data.category;
    revealStepMs = data.revealStepMs ?? 5000;
    subPhase = "result";
    startReveal(data.finalTiers, data.elapsedMs ?? 0);
  }

  function onRoundSkipped(data: { reason: string }) {
    clearTimer();
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ────────────────────────────────────────────────────
  onMount(() => {
    // GX-02: a TV that remounted mid-round is re-synced by the server's push
    // (displays never call room.send).
    unsubs = [
      room.onMessage("tr_category_phase", onCategoryPhase),
      room.onMessage("tr_category_chosen", onCategoryChosen),
      room.onMessage("tr_entry_phase", onEntryPhase),
      room.onMessage("tr_entry_progress", onEntryProgress),
      room.onMessage("tr_ranking_phase", onRankingPhase),
      room.onMessage("tr_round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearTimer();
    if (revealInterval) clearInterval(revealInterval);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ──────────────────────────────────────────────────────
  $: timerDisplay = Math.ceil(timeLeft);
  $: sortedPlayers = [...state.players.values()].sort(
    (a, b) => (roundScores[b.id] ?? 0) - (roundScores[a.id] ?? 0),
  );
  $: revealedItems = finalTiers.slice(0, revealedCount);
  $: currentlyRevealedItem = revealedItems[revealedItems.length - 1] ?? null;
  $: tierBoard = REVEAL_TIERS.map((tier) => ({
    tier,
    items: revealedItems.filter((entry) => entry.tier === tier),
  }));

  const TIER_BG: Record<Tier, string> = {
    S: "bg-gradient-to-r from-amber-300 via-yellow-400 to-orange-400",
    A: "bg-gradient-to-r from-emerald-400 to-green-500",
    B: "bg-gradient-to-r from-sky-400 to-blue-500",
    C: "bg-gradient-to-r from-violet-400 to-purple-500",
    D: "bg-gradient-to-r from-slate-500 to-gray-600",
  };

  const TIER_TEXT: Record<Tier, string> = {
    S: "text-amber-950",
    A: "text-emerald-950",
    B: "text-blue-950",
    C: "text-violet-950",
    // M19: the D tier keeps a dark slate→gray tile; `text-app-primary` turns
    // dark in light mode (dark-on-dark). `tier-d-text` stays white in both.
    D: "tier-d-text",
  };
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-8 bg-app-base p-12 text-app-primary" style="--game-accent: #f59e0b; --game-accent-strong: #d97706;" data-testid="tier-ranking-tv">
  {#if roundSkipped}
    <h2 class="text-3xl font-black text-yellow-400">Round Skipped</h2>
    <p class="text-xl text-app-secondary">{skipReason}</p>

  {:else if subPhase === "waiting"}
    <h2 class="text-6xl font-black text-yellow-400">S-Tier Ranking</h2>
    <p class="text-2xl text-app-secondary">Predict the group's consensus to score!</p>
    <p class="text-app-muted">Waiting for round to start...</p>

  {:else if subPhase === "category_pick"}
    <div class="text-center space-y-6">
      <p class="text-xl text-app-muted uppercase tracking-widest">Category Pick</p>
      <p class="text-7xl font-mono font-black {timerDisplay < 10 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
        {timerDisplay}
      </p>
      <div class="space-y-2">
        <p class="text-3xl font-black text-yellow-400">{chooserName}</p>
        <p class="text-xl text-app-secondary">is choosing the category...</p>
      </div>
      {#if category}
        <div class="mt-4 bg-app-surface-alt rounded-2xl px-8 py-4 border border-yellow-500/40">
          <p class="text-3xl font-black text-app-primary">{category}</p>
        </div>
      {/if}
    </div>

  {:else if subPhase === "entry_submit"}
    <div class="text-center space-y-6">
      <p class="text-xl text-app-muted uppercase tracking-widest">Submit Your Entry</p>
      <p class="text-7xl font-mono font-black {timerDisplay < 10 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
        {timerDisplay}
      </p>
      <div class="bg-app-surface-alt rounded-2xl px-8 py-4">
        <p class="text-3xl font-black text-teal-400">{category}</p>
      </div>
      <!-- Entry count progress -->
      <div class="space-y-2">
        <p class="text-app-muted">
          <span class="text-2xl font-black text-app-primary">{currentEntryCount}</span>
          <span class="text-lg"> / {totalPlayers} entries submitted</span>
        </p>
        <div class="w-64 h-3 bg-app-surface-dim rounded-full overflow-hidden">
          <div
            class="h-full bg-teal-500 rounded-full transition-all duration-500"
            style="width:{totalPlayers > 0 ? (currentEntryCount / totalPlayers) * 100 : 0}%"
          ></div>
        </div>
      </div>
    </div>

  {:else if subPhase === "tier_rank"}
    <div class="text-center space-y-6">
      <p class="text-xl text-app-muted uppercase tracking-widest">Tier Rank Everything!</p>
      <p class="text-9xl font-mono font-black {timerDisplay < 10 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
        {timerDisplay}
      </p>
      <div class="bg-app-surface-alt rounded-2xl px-8 py-4">
        <p class="text-2xl font-black text-rose-400">{category}</p>
      </div>
      <!-- Items list -->
      <div class="flex flex-wrap gap-3 justify-center max-w-2xl">
        {#each rankingItems as item}
          <span class="bg-app-surface-dim rounded-lg px-4 py-2 text-app-primary font-bold">{item}</span>
        {/each}
      </div>
      <!-- Tier legend -->
      <div class="flex gap-4 justify-center mt-2">
        {#each TIERS as tier}
          <div class="flex items-center gap-1">
            <span class="w-6 h-6 rounded font-black text-sm flex items-center justify-center {TIER_BG[tier]} {TIER_TEXT[tier]}">{tier}</span>
          </div>
        {/each}
      </div>
    </div>

  {:else if subPhase === "result"}
    <div class="w-full max-w-[1200px] space-y-6">
      <div class="grid items-stretch gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div class="space-y-2">
          <p class="text-sm uppercase tracking-[0.4em] text-amber-300">Consensus Tier Board</p>
          <p class="text-5xl font-black text-app-primary">{resultCategory}</p>
          <p class="text-lg text-app-secondary">Revealing one item every 5 seconds, from the basement tiers up to the all-time greats.</p>
        </div>

        <div class="min-h-[150px] rounded-3xl border border-white/10 bg-app-surface p-5 shadow-[0_24px_60px_rgba(0,0,0,0.35)]">
          <p class="text-xs uppercase tracking-[0.3em] text-app-secondary">Latest Reveal</p>
          {#if currentlyRevealedItem}
            <div class="mt-3 flex items-center gap-4">
              <div class={`flex h-16 w-16 items-center justify-center rounded-2xl text-3xl font-black ${TIER_BG[currentlyRevealedItem.tier]} ${TIER_TEXT[currentlyRevealedItem.tier]}`}>
                {currentlyRevealedItem.tier}
              </div>
              <div class="min-w-0 flex-1">
                <p class="truncate text-2xl font-black text-app-primary">{currentlyRevealedItem.item}</p>
                <div class="mt-2 flex gap-3 text-sm">
                  {#each REVEAL_TIERS.slice().reverse() as t}
                    <span class={t === currentlyRevealedItem.tier ? 'font-black text-app-primary' : 'text-app-secondary'}>{t}:{currentlyRevealedItem.voteCounts[t]}</span>
                  {/each}
                </div>
              </div>
            </div>
          {:else}
            <div class="mt-4 flex h-[88px] items-center justify-center rounded-2xl border border-dashed border-white/10 bg-black/20 text-sm uppercase tracking-[0.3em] text-app-muted">
              Waiting for first reveal
            </div>
          {/if}
        </div>
      </div>

      <div class="space-y-3 rounded-[32px] border border-white/10 bg-app-surface p-5 shadow-[0_30px_80px_rgba(0,0,0,0.45)]">
        {#each tierBoard.slice().reverse() as row}
          <div class="grid min-h-[92px] grid-cols-[110px_1fr] overflow-hidden rounded-3xl border border-white/10 bg-app-overlay">
            <div class={`flex items-center justify-center text-5xl font-black ${TIER_BG[row.tier]} ${TIER_TEXT[row.tier]}`}>
              {row.tier}
            </div>
            <div class="flex min-h-[92px] flex-wrap items-center gap-3 px-4 py-3">
              {#if row.items.length > 0}
                {#each row.items as item}
                  <div class="max-w-[220px] rounded-2xl border border-white/10 bg-app-surface-alt px-4 py-3 shadow-[0_14px_30px_rgba(0,0,0,0.25)]">
                    <p class="text-lg font-black text-app-primary leading-tight">{item.item}</p>
                    <p class="mt-2 text-xs uppercase tracking-[0.2em] text-app-secondary">
                      {#each REVEAL_TIERS.slice().reverse() as t, index}
                        <span class={t === item.tier ? 'font-black text-app-primary' : 'text-app-secondary'}>{t}:{item.voteCounts[t]}</span>{index < REVEAL_TIERS.length - 1 ? ' ' : ''}
                      {/each}
                    </p>
                  </div>
                {/each}
              {:else}
                <p class="text-sm uppercase tracking-[0.3em] text-app-muted">Waiting for reveal...</p>
              {/if}
            </div>
          </div>
        {/each}
      </div>

      {#if revealedCount >= finalTiers.length}
        <div class="mt-2 space-y-3">
          <p class="text-center text-sm uppercase tracking-[0.35em] text-app-faint">Round Scores</p>
          <div class="flex flex-wrap justify-center gap-3">
            {#each sortedPlayers as p}
              <div class="flex min-w-[220px] items-center gap-3 rounded-2xl border border-white/10 bg-app-surface-alt px-4 py-3">
                <PlayerIcon player={p} size={24} />
                <p class="flex-1 truncate text-sm text-app-secondary">{p.name}</p>
                <p class={`text-2xl font-black ${(roundScores[p.id] ?? 0) > 0 ? 'text-amber-300' : 'text-app-secondary'}`}>
                  +{roundScores[p.id] ?? 0}
                </p>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>
