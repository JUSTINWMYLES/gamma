<script lang="ts">
  /**
   * Phone game component for "S-Tier Ranking" (registry-11).
   *
   * Server messages listened:
   *   tr_category_phase, tr_category_rejected, tr_category_chosen,
   *   tr_entry_phase, tr_entry_ack, tr_entry_progress, tr_ranking_phase,
   *   tr_ranking_progress, tr_rankings_ack, tr_round_result, round_skipped
   *
   * Ranking is one item at a time (P8): a big card with five tactile tier
   * buttons, and the player's own tier list building up underneath (tap a
   * placed item to move it). Picks are sent as a debounced draft (P2), so
   * whatever is placed when the clock hits 0 still counts.
   *
   * Results (P3): with a TV connected the phone follows the TV's reveal clock
   * (the server sends it) — "the room vs you" for the item on screen — and
   * only shows the full list once the TV has revealed everything. Without a
   * TV the full list shows at once.
   *
   * Sound: a soft thunk per tier drop (`tierRankingFx.ts`), with an on/off
   * switch in the ranking header.
   *
   * Unsent work survives a reconnect (lib/drafts.ts), this round only: the
   * chooser's category, the entry being typed and the tier picks (newer than
   * the server's ranking draft). The replayed phase message puts them back;
   * `tr_category_chosen`, an accepted `tr_entry_ack` and `tr_rankings_ack`
   * clear them.
   */
  import { onMount, onDestroy } from "svelte";
  import { fade, fly } from "svelte/transition";
  import { flip } from "svelte/animate";
  import { cubicOut } from "svelte/easing";
  import { tweened } from "svelte/motion";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import TierVoteBars from "../shared/TierVoteBars.svelte";
  import TierDoneRow from "../shared/TierDoneRow.svelte";
  import { impactHaptic, successHaptic, warningHaptic } from "../../lib/haptics";
  import { isString, openDrafts, roundKey } from "../../lib/drafts";
  import { playTierDrop, setTierSoundEnabled, tierSoundEnabled, unlockTierAudio } from "../shared/tierRankingFx";
  import {
    TIERS,
    TIER_POINTS,
    isTier,
    tierVars,
    parseRoundResult,
    revealCursor,
    stampDelayMs,
    itemOutcome,
    consensusLabel,
    type Tier,
    type RoundResult,
    type ItemOutcome,
  } from "../shared/tierRanking";

  export let room: Room;
  /** Read for `viewScreenConnected` (follow the TV reveal) and player stickers. */
  export let state: RoomState | undefined = undefined;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  const MAX_TEXT_LENGTH = 60;
  const draftRound = roundKey(state);
  const drafts = openDrafts(() => ({ roomCode: state?.roomCode, player: me?.name, game: "tier_ranking", round: draftRound }));

  const reducedMotion =
    typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  /** The ranking card's item name, measured as the take-off point for its chip. */
  let nameEl: HTMLElement | null = null;
  let flyFrom: { item: string; rect: DOMRect } | null = null;

  /**
   * A placed chip flies in from the card's item name (uniform scale, so the
   * text never stretches); other chips just fade in.
   */
  function chipIn(node: HTMLElement, { item }: { item: string }) {
    const src = flyFrom && flyFrom.item === item ? flyFrom.rect : null;
    if (reducedMotion || !src) return { duration: reducedMotion ? 0 : 180, css: (t: number) => `opacity:${t}` };
    const dst = node.getBoundingClientRect();
    const dx = src.left + src.width / 2 - (dst.left + dst.width / 2);
    const dy = src.top + src.height / 2 - (dst.top + dst.height / 2);
    const s = Math.min(2.2, Math.max(1, src.height / Math.max(1, dst.height)));
    return {
      duration: 420,
      easing: cubicOut,
      css: (t: number, u: number) =>
        `transform: translate(${u * dx}px, ${u * dy}px) scale(${1 + u * (s - 1)}); opacity: ${Math.min(1, 0.35 + t)}`,
    };
  }

  // ── Sub-phase state ──────────────────────────────────────────────
  type SubPhase =
    | "waiting"
    | "category_pick_chooser"
    | "category_pick_waiting"
    | "entry_submit"
    | "tier_rank"
    | "result";

  let subPhase: SubPhase = "waiting";

  /** G11-1: server-issued token for the current round, echoed on submit. */
  let roundToken: number | null = null;

  // ── Category phase ───────────────────────────────────────────────
  let chooserId = "";
  let chooserName = "";
  let suggestions: string[] = [];
  let categoryInput = "";
  let categoryError = "";
  let categoryErrorKey = 0;
  let categorySent = false;

  // ── Entry phase ──────────────────────────────────────────────────
  let category = "";
  let categoryAuto = false;
  let entryInput = "";
  let entrySubmitted = false;
  let entryAccepted = false;
  let entryRejectedReason = "";
  let entryErrorKey = 0;
  let entrySubmittedIds: string[] = [];
  let entryExpectedIds: string[] = [];
  let currentEntryCount = 0;

  // ── Ranking phase ────────────────────────────────────────────────
  let rankingItems: string[] = [];
  /** item → tier. A Map: item names are player-typed (e.g. "__proto__"). */
  let choices = new Map<string, Tier>();
  /** The item on the big card; null once everything is ranked. */
  let currentItem: string | null = null;
  let rankingsSubmitted = false;
  let rankSubmittedIds: string[] = [];
  let rankExpectedIds: string[] = [];
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  let draftDirty = false;
  let finalFlushDone = false;
  let warnedLowTime = false;

  // ── Results ──────────────────────────────────────────────────────
  let result: RoundResult | null = null;
  let resultsStartedAt = 0;
  let resultElapsed = 0;
  let resultTick: ReturnType<typeof setInterval> | null = null;
  let lastBuzzedIndex = -2;

  // ── Round skipped ────────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

  // ── Timer ────────────────────────────────────────────────────────
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  function startTimer(durationMs: number) {
    clearTimer();
    const endsAt = Date.now() + Math.max(0, durationMs);
    const tick = () => {
      timeLeft = Math.max(0, (endsAt - Date.now()) / 1000);
      if (subPhase === "tier_rank") onRankingTick();
    };
    tick();
    timerInterval = setInterval(tick, 100);
  }

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function clearResultTick() {
    if (resultTick) {
      clearInterval(resultTick);
      resultTick = null;
    }
  }

  // ── Actions ──────────────────────────────────────────────────────
  function submitCategory(cat: string) {
    const trimmed = cat.trim();
    if (!trimmed || categorySent) return;
    categorySent = true;
    categoryError = "";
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

  function currentRankings(): { item: string; tier: Tier }[] {
    const out: { item: string; tier: Tier }[] = [];
    for (const item of rankingItems) {
      const tier = choices.get(item);
      if (tier) out.push({ item, tier });
    }
    return out;
  }

  /** The next unranked item after `after` (wrapping), or null when all are placed. */
  function nextUnranked(after: string | null, skipSelf = false): string | null {
    const start = after ? rankingItems.indexOf(after) : -1;
    for (let k = 1; k <= rankingItems.length; k++) {
      const cand = rankingItems[(start + k + rankingItems.length) % rankingItems.length];
      if (skipSelf && cand === after) continue;
      if (!choices.has(cand)) return cand;
    }
    return null;
  }

  /** Swallows a double-tap that would otherwise rank the next card by accident. */
  let lastTierAt = 0;

  function setTier(tier: Tier) {
    if (rankingsSubmitted || !currentItem) return;
    const now = Date.now();
    if (now - lastTierAt < 220) return;
    lastTierAt = now;
    const item = currentItem;
    flyFrom = nameEl ? { item, rect: nameEl.getBoundingClientRect() } : null;
    const next = new Map(choices);
    next.set(item, tier);
    choices = next;
    playTierDrop(tier);
    currentItem = nextUnranked(item);
    scheduleDraft();
    drafts.save("ranks", currentRankings());
  }

  /** This phone's sound switch (persisted; shared with the TV page on the same device). */
  let soundOn = true;
  function toggleSound(): void {
    soundOn = !soundOn;
    setTierSoundEnabled(soundOn);
  }

  function skipItem() {
    if (!currentItem) return;
    const next = nextUnranked(currentItem, true);
    if (next) currentItem = next;
  }

  /** Leave a placed item where it is and go back to the unranked ones. */
  function keepItem() {
    if (!currentItem) return;
    currentItem = nextUnranked(currentItem, true);
  }

  function editItem(item: string) {
    if (rankingsSubmitted) return;
    currentItem = item;
  }

  /** P2: send the picks so far — debounced, immediate in the last seconds. */
  function scheduleDraft() {
    draftDirty = true;
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(flushDraft, timeLeft > 0 && timeLeft < 4 ? 0 : 350);
  }

  function flushDraft() {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    if (!draftDirty || rankingsSubmitted || subPhase !== "tier_rank") return;
    draftDirty = false;
    room.send("game_input", { action: "tr_ranking_draft", rankings: currentRankings(), roundToken });
  }

  function onRankingTick() {
    if (rankingsSubmitted) return;
    // Make sure the last picks reach the server before its clock closes.
    if (!finalFlushDone && timeLeft > 0 && timeLeft <= 1.5) {
      finalFlushDone = true;
      flushDraft();
    }
    if (!warnedLowTime && timeLeft > 0 && timeLeft <= 10 && rankingItems.length > 0) {
      warnedLowTime = true;
      warningHaptic();
    }
  }

  function submitRankings() {
    if (rankingsSubmitted || !allRanked) return;
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    draftDirty = false;
    rankingsSubmitted = true;
    currentItem = null;
    impactHaptic("medium");
    // M4/S28 / G11-1: echo the server's round token so a stale submission is rejected.
    room.send("game_input", { action: "tr_submit_rankings", rankings: currentRankings(), roundToken });
  }

  // ── Message handlers ─────────────────────────────────────────────
  function takeRoundToken(token: unknown) {
    if (typeof token === "number") roundToken = token;
  }

  function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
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
    suggestions = strings(data.suggestions);
    categoryInput = "";
    categoryError = "";
    categorySent = false;
    if (me?.id === data.chooserId) categoryInput = (drafts.load("category", isString) ?? "").slice(0, MAX_TEXT_LENGTH);
    category = "";
    roundSkipped = false;
    result = null;
    clearResultTick();
    subPhase = me?.id === chooserId ? "category_pick_chooser" : "category_pick_waiting";
    startTimer(data.durationMs);
  }

  function onCategoryRejected(data: { reason?: string }) {
    categorySent = false;
    categoryError = data?.reason ?? "Try a different category.";
    categoryErrorKey++;
    warningHaptic();
  }

  function onCategoryChosen(data: { category: string; auto?: boolean }) {
    clearTimer();
    drafts.clear("category");
    category = data.category;
    categoryAuto = data.auto === true;
  }

  function onEntryPhase(data: {
    category: string;
    durationMs: number;
    roundToken?: number;
    currentEntryCount?: number;
    submittedIds?: string[];
    expectedIds?: string[];
  }) {
    takeRoundToken(data.roundToken);
    category = data.category;
    entryInput = (drafts.load("entry", isString) ?? "").slice(0, MAX_TEXT_LENGTH);
    entrySubmitted = false;
    entryAccepted = false;
    entryRejectedReason = "";
    onEntryProgress(data);
    subPhase = "entry_submit";
    startTimer(data.durationMs);
  }

  function onEntryAck(data: { accepted: boolean; reason?: string; currentEntryCount?: number; entry?: string }) {
    if (typeof data.currentEntryCount === "number") currentEntryCount = data.currentEntryCount;
    if (data.accepted) {
      entryAccepted = true;
      entrySubmitted = true;
      drafts.clear("entry");
      // G11-4: after a resync the input is empty — show the entry the server holds.
      if (typeof data.entry === "string" && data.entry) entryInput = data.entry;
      successHaptic();
    } else {
      entrySubmitted = false;
      entryRejectedReason = data.reason ?? "That entry was not accepted.";
      entryErrorKey++;
      warningHaptic();
    }
  }

  function onEntryProgress(data: { currentEntryCount?: number; submittedIds?: string[]; expectedIds?: string[] }) {
    if (typeof data.currentEntryCount === "number") currentEntryCount = data.currentEntryCount;
    if (Array.isArray(data.submittedIds)) entrySubmittedIds = strings(data.submittedIds);
    if (Array.isArray(data.expectedIds)) entryExpectedIds = strings(data.expectedIds);
  }

  function onRankingPhase(data: {
    items: string[];
    category: string;
    durationMs: number;
    roundToken?: number;
    draft?: { item: string; tier: string }[];
  }) {
    takeRoundToken(data.roundToken);
    rankingItems = strings(data.items);
    category = data.category;
    rankingsSubmitted = false;
    rankSubmittedIds = [];
    finalFlushDone = false;
    warnedLowTime = false;
    draftDirty = false;
    // P2: a resync returns the picks this phone had already placed.
    const restored = new Map<string, Tier>();
    if (Array.isArray(data.draft)) {
      for (const r of data.draft) {
        if (r && typeof r.item === "string" && rankingItems.includes(r.item) && isTier(r.tier)) restored.set(r.item, r.tier);
      }
    }
    // This phone's own copy is newer still (picks that never reached the
    // server before a drop): it wins, and goes back to the server.
    const local = drafts.load("ranks", isRankingList);
    if (local) {
      restored.clear();
      for (const r of local) if (rankingItems.includes(r.item)) restored.set(r.item, r.tier);
    }
    choices = restored;
    currentItem = rankingItems.find((i) => !restored.has(i)) ?? null;
    subPhase = "tier_rank";
    startTimer(data.durationMs);
    if (local) scheduleDraft();
  }

  function isRankingList(value: unknown): value is { item: string; tier: Tier }[] {
    return Array.isArray(value) && value.every((r) => !!r && typeof r.item === "string" && isTier(r.tier));
  }

  function onRankingProgress(data: { submittedIds?: string[]; expectedIds?: string[] }) {
    rankSubmittedIds = strings(data?.submittedIds);
    rankExpectedIds = strings(data?.expectedIds);
  }

  function onRankingsAck(data: { rankings?: { item: string; tier: string }[] } | undefined) {
    // G11-4: also sent on a mid-round resync — restore the submitted screen
    // and this phone's own choices.
    rankingsSubmitted = true;
    currentItem = null;
    drafts.clear("ranks");
    if (data && Array.isArray(data.rankings) && data.rankings.length > 0) {
      const restored = new Map(choices);
      for (const r of data.rankings) {
        if (r && typeof r.item === "string" && isTier(r.tier)) restored.set(r.item, r.tier);
      }
      choices = restored;
    }
  }

  function onRoundResult(data: unknown) {
    clearTimer();
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    const parsed = parseRoundResult(data);
    result = parsed;
    resultsStartedAt = Date.now() - parsed.elapsedMs;
    resultElapsed = parsed.elapsedMs;
    lastBuzzedIndex = -2;
    subPhase = "result";
    clearResultTick();
    resultTick = setInterval(() => {
      resultElapsed = Date.now() - resultsStartedAt;
    }, 100);
  }

  function onRoundSkipped(data: { reason: string }) {
    clearTimer();
    clearResultTick();
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ────────────────────────────────────────────────────
  onMount(() => {
    // M21 (theme #1): if this phone remounted mid-round (page refresh), the
    // one-shot phase broadcasts already fired. Ask the server to re-send the
    // current phase so we don't sit on a stale "waiting" screen.
    requestRoundState(room);

    // Sounds: browsers keep audio locked until a gesture; any tap unlocks it.
    soundOn = tierSoundEnabled();
    document.addEventListener("pointerdown", unlockTierAudio, { passive: true });

    unsubs = [
      room.onMessage("tr_category_phase", onCategoryPhase),
      room.onMessage("tr_category_rejected", onCategoryRejected),
      room.onMessage("tr_category_chosen", onCategoryChosen),
      room.onMessage("tr_entry_phase", onEntryPhase),
      room.onMessage("tr_entry_ack", onEntryAck),
      room.onMessage("tr_entry_progress", onEntryProgress),
      room.onMessage("tr_ranking_phase", onRankingPhase),
      room.onMessage("tr_ranking_progress", onRankingProgress),
      room.onMessage("tr_rankings_ack", onRankingsAck),
      room.onMessage("tr_round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    drafts.close();
    clearTimer();
    clearResultTick();
    if (draftTimer) clearTimeout(draftTimer);
    if (typeof document !== "undefined") document.removeEventListener("pointerdown", unlockTierAudio);
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Drafts ───────────────────────────────────────────────────────
  $: if (subPhase === "category_pick_chooser" && !categorySent) drafts.save("category", categoryInput || null);
  $: if (subPhase === "entry_submit" && !entrySubmitted) drafts.save("entry", entryInput || null);
  // A later phase ends the earlier parts (a resync replays only the current one).
  $: if (subPhase === "entry_submit" || subPhase === "tier_rank") drafts.clear("category");
  $: if (subPhase === "tier_rank") drafts.clear("entry");
  $: if (subPhase === "result") drafts.clear();

  // ── Derived ──────────────────────────────────────────────────────
  $: timerDisplay = Math.ceil(timeLeft);
  $: urgent = timerDisplay <= 10;
  $: myId = me?.id ?? "";
  $: chooserPlayer = state?.players.get(chooserId);

  function rosterOf(ids: readonly string[], s: RoomState | undefined) {
    return ids.map((id) => ({ id, player: s?.players.get(id) }));
  }
  $: entryRoster = rosterOf(entryExpectedIds, state);
  $: rankRoster = rosterOf(rankExpectedIds, state);

  $: rankedCount = rankingItems.filter((i) => choices.has(i)).length;
  $: allRanked = rankingItems.length > 0 && rankedCount === rankingItems.length;
  $: rankedFrac = rankingItems.length > 0 ? rankedCount / rankingItems.length : 0;
  $: currentIndex = currentItem ? rankingItems.indexOf(currentItem) : -1;
  $: currentPick = currentItem ? choices.get(currentItem) ?? null : null;
  $: placed = Object.fromEntries(TIERS.map((t) => [t, rankingItems.filter((i) => choices.get(i) === t)])) as Record<Tier, string[]>;
  $: waitingOn = Math.max(0, rankExpectedIds.length - rankSubmittedIds.length);

  // Results ─────────────────────────────────────────────────────────
  $: tvConnected = !!state?.viewScreenConnected;
  $: cursor = result ? revealCursor(result.revealAtMs, result.revealEndMs, resultElapsed) : null;
  /** P3: follow the TV's reveal instead of spoiling it. */
  $: following = !!result && !!cursor && tvConnected && !cursor.done;
  $: stageResult = result && cursor && cursor.index >= 0 ? result.finalTiers[cursor.index] ?? null : null;
  $: stamped =
    !!stageResult && !!cursor && cursor.sinceStepMs >= stampDelayMs(stageResult.tier, cursor.stepMs);
  $: stageOutcome = stageResult ? itemOutcome(stageResult, myId) : null;
  $: outcomes = result ? result.finalTiers.map((r) => ({ r, o: itemOutcome(r, myId) })) : [];
  /** Points revealed so far (the follow-mode counter), or the round total. */
  $: runningPoints = following && cursor
    ? outcomes.slice(0, cursor.landed).reduce((s, x) => s + x.o.points, 0) + (stamped && stageOutcome ? stageOutcome.points : 0)
    : result ? result.scores[myId] ?? outcomes.reduce((s, x) => s + x.o.points, 0) : 0;
  /** Summary list: best tier first. */
  $: summaryOutcomes = [...outcomes].reverse();
  $: myRanked = result ? result.ranked[myId] ?? 0 : 0;
  $: myFinished = result ? result.finishedIds.includes(myId) : false;
  $: unfinishedOthers = result
    ? Object.keys(result.ranked).filter((id) => id !== myId && !result?.finishedIds.includes(id)).length
    : 0;
  $: matchCount = outcomes.filter((x) => x.o.status === "match").length;

  const shownPoints = tweened(0, { duration: reducedMotion ? 0 : 650, easing: cubicOut });
  $: shownPoints.set(runningPoints);

  // Buzz once when each verdict lands on the item the TV is showing.
  $: if (following && stamped && cursor && stageOutcome && cursor.index !== lastBuzzedIndex) {
    lastBuzzedIndex = cursor.index;
    if (stageOutcome.status === "match") successHaptic();
    else if (stageOutcome.status === "miss") impactHaptic("light");
  }

  function verdictText(o: ItemOutcome): string {
    if (o.status === "match") return `Matched! +${o.points}`;
    if (o.status === "miss") return "Missed";
    return "Not ranked";
  }

</script>

<div
  class="tr-root flex-1 flex flex-col overflow-y-auto overscroll-contain rounded-[28px] border border-app-strong bg-app-base p-4"
  style="--game-accent: #f59e0b; --game-accent-strong: #d97706;"
  data-testid="tier-ranking"
>
  {#if roundSkipped}
    <div class="m-auto max-w-xs text-center space-y-3" data-testid="tr-skipped">
      <IconTile name="refresh" size="4rem" />
      <h2 class="display-title" style="font-size: 2.4rem">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="m-auto text-center space-y-4">
      <h2 class="display-title"><span class="pop">S-Tier</span> Ranking</h2>
      <p class="text-app-secondary">Match the room's tier list.</p>
      <div class="dots-loader justify-center" aria-label="Waiting for the round"><span></span><span></span><span></span></div>
    </div>

  {:else if subPhase === "category_pick_chooser"}
    <!-- ── Chooser: pick a category ──────────────────────────── -->
    <div class="space-y-4" data-testid="tr-chooser">
      <div class="flex items-start justify-between gap-3">
        <div>
          <p class="eyebrow">You're the chooser</p>
          <h2 class="display-title" style="font-size: 2.2rem">Pick a category</h2>
        </div>
        <p class="tr-timer" class:urgent data-testid="tr-timer">{timerDisplay}</p>
      </div>

      <form class="flex gap-2" on:submit|preventDefault={() => submitCategory(categoryInput)}>
        <input
          type="text"
          placeholder="Type your own category..."
          bind:value={categoryInput}
          maxlength={60}
          class="field flex-1 min-w-0"
          data-testid="tr-category-input"
          aria-label="Your own category"
        />
        <button type="submit" class="btn btn-warning" disabled={!categoryInput.trim() || categorySent} data-testid="tr-category-go">Go</button>
      </form>
      {#if categoryError}
        {#key categoryErrorKey}
          <p class="form-error animate-shake" role="alert" data-testid="tr-category-error">{categoryError}</p>
        {/key}
      {/if}

      <div class="space-y-2">
        <p class="eyebrow">Or tap a suggestion</p>
        <div class="grid grid-cols-2 gap-2">
          {#each suggestions as suggestion, i (suggestion)}
            <button
              type="button"
              class="tr-suggestion"
              style="animation-delay: {i * 45}ms"
              disabled={categorySent}
              data-testid="tr-suggestion-{i}"
              on:click={() => submitCategory(suggestion)}
            >{suggestion}</button>
          {/each}
        </div>
      </div>
    </div>

  {:else if subPhase === "category_pick_waiting"}
    <!-- ── Non-chooser: waiting ───────────────────────────────── -->
    <div class="m-auto w-full max-w-xs text-center space-y-5" data-testid="tr-category-wait">
      <p class="eyebrow">Category pick</p>
      <div class="relative mx-auto w-fit">
        <span class="tr-wobble inline-block"><IconTile name="dice" size="4.5rem" /></span>
        {#if chooserPlayer}
          <span class="absolute -bottom-2 -right-3"><PlayerIcon player={chooserPlayer} size={40} /></span>
        {/if}
      </div>
      <div>
        <p class="text-xl font-black text-app-primary">{chooserName}</p>
        <p class="text-app-muted text-sm">picking a category…</p>
      </div>
      <p class="tr-timer mx-auto" class:urgent data-testid="tr-timer">{timerDisplay}</p>
    </div>

  {:else if subPhase === "entry_submit"}
    <!-- ── Entry submission ───────────────────────────────────── -->
    <div class="space-y-4" data-testid="tr-entry">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <p class="eyebrow">Add an entry{categoryAuto ? " · auto" : ""}</p>
          {#key category}
            <h2 class="tr-category-slam text-2xl font-black text-app-primary break-words">{category}</h2>
          {/key}
        </div>
        <p class="tr-timer" class:urgent data-testid="tr-timer">{timerDisplay}</p>
      </div>

      {#if entryAccepted}
        <div class="panel p-4 text-center space-y-2 animate-pop-in" data-testid="tr-entry-accepted">
          <p class="flex items-center justify-center gap-2 text-lg font-black text-app-primary">
            <Icon name="check" size={24} /> Entry locked in
          </p>
          <p class="chip mx-auto max-w-full"><span class="truncate">{entryInput}</span></p>
        </div>
      {:else}
        <form class="space-y-3" on:submit|preventDefault={submitEntry}>
          <input
            type="text"
            placeholder="Add something to rank..."
            bind:value={entryInput}
            maxlength={60}
            disabled={entrySubmitted}
            class="field disabled:opacity-50"
            data-testid="tr-entry-input"
            aria-label="Your entry"
          />
          {#if entryRejectedReason}
            {#key entryErrorKey}
              <p class="form-error animate-shake" role="alert" data-testid="tr-entry-error">{entryRejectedReason}</p>
            {/key}
          {/if}
          <button
            type="submit"
            class="btn btn-primary btn-block"
            disabled={!entryInput.trim() || entrySubmitted}
            data-testid="tr-entry-submit"
          >Submit Entry</button>
        </form>
      {/if}

      <div class="space-y-2 pt-1">
        <p class="text-center text-xs font-bold text-app-muted" data-testid="tr-entry-count">
          {currentEntryCount} / {entryExpectedIds.length || currentEntryCount} entries in
        </p>
        {#if entryRoster.length > 0}
          <TierDoneRow players={entryRoster} doneIds={entrySubmittedIds} size={30} />
        {/if}
      </div>
    </div>

  {:else if subPhase === "tier_rank"}
    <!-- ── Tier ranking (P8: one item at a time) ──────────────── -->
    <div class="tr-sticky" data-testid="tr-rank-header">
      <div class="flex items-center gap-3">
        <div class="min-w-0 flex-1">
          <p class="eyebrow">Rank everything</p>
          <p class="truncate text-lg font-black text-app-primary">{category}</p>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-sm tr-sound-btn"
          aria-pressed={soundOn}
          aria-label={soundOn ? "Sound on (tap to mute)" : "Sound off (tap to unmute)"}
          title={soundOn ? "Sound on" : "Sound off"}
          on:click={toggleSound}
          data-testid="tr-sound-toggle"
          data-sound={soundOn ? "on" : "off"}
        >
          <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.3em" />
        </button>
        <p class="tr-timer" class:urgent data-testid="tr-timer">{timerDisplay}</p>
      </div>
      <div class="mt-2 flex items-center gap-2 text-xs font-bold text-app-secondary">
        <span data-testid="tr-ranked-count">{rankedCount} / {rankingItems.length} ranked</span>
        <span class="ml-auto" data-testid="tr-players-done">{rankSubmittedIds.length} / {rankExpectedIds.length} players done</span>
      </div>
      <div class="tr-progress" aria-hidden="true"><span style="transform: scaleX({rankedFrac})"></span></div>
    </div>

    <div class="mt-3 space-y-4">
      {#if rankingsSubmitted}
        <div class="panel p-4 text-center space-y-3 animate-pop-in" data-testid="tr-rankings-submitted">
          <p class="flex items-center justify-center gap-2 text-lg font-black text-app-primary">
            <Icon name="check" size={24} /> Rankings locked in
          </p>
          <p class="text-sm text-app-muted">
            {waitingOn > 0 ? `Waiting on ${waitingOn}…` : "Everyone's in!"}
          </p>
          {#if rankRoster.length > 0}
            <TierDoneRow players={rankRoster} doneIds={rankSubmittedIds} size={30} />
          {/if}
        </div>
      {:else}
        <div class="tr-stage">
          {#if currentItem}
            {#key currentItem}
              <section
                class="panel tr-card"
                data-testid="tr-current-item"
                data-item={currentItem}
                in:fly={{ y: reducedMotion ? 0 : 16, duration: reducedMotion ? 0 : 240, delay: reducedMotion ? 0 : 80 }}
                out:fade={{ duration: reducedMotion ? 0 : 140 }}
              >
                <p class="eyebrow">Item {currentIndex + 1} of {rankingItems.length}{currentPick ? " · moving" : ""}</p>
                <p class="tr-item-name" bind:this={nameEl}>{currentItem}</p>
                <div class="grid grid-cols-5 gap-2" role="group" aria-label="Pick a tier">
                  {#each TIERS as t}
                    <button
                      type="button"
                      class="tr-tier-btn"
                      class:picked={currentPick === t}
                      style={tierVars(t)}
                      aria-pressed={currentPick === t}
                      aria-label="{t} tier ({TIER_POINTS[t]} points)"
                      data-haptic
                      data-testid="tr-tier-{t}"
                      on:click={() => setTier(t)}
                    >
                      <span class="letter">{t}</span>
                      <span class="pts">{TIER_POINTS[t]}</span>
                    </button>
                  {/each}
                </div>
                {#if currentPick}
                  <button type="button" class="btn btn-ghost btn-sm" on:click={keepItem} data-testid="tr-keep">Keep in {currentPick}</button>
                {:else if rankingItems.length - rankedCount > 1}
                  <button type="button" class="btn btn-ghost btn-sm" on:click={skipItem} data-testid="tr-skip">Skip</button>
                {/if}
              </section>
            {/key}
          {:else}
            <section class="panel tr-card text-center" data-testid="tr-all-ranked" in:fly={{ y: reducedMotion ? 0 : 16, duration: reducedMotion ? 0 : 240 }}>
              <p class="text-lg font-black text-app-primary">All {rankingItems.length} ranked!</p>
              <p class="text-sm text-app-muted">Tap any item below to edit.</p>
            </section>
          {/if}
        </div>

        {#if allRanked}
          <button
            type="button"
            class="btn btn-primary btn-lg btn-block animate-pop-in"
            on:click={submitRankings}
            data-testid="tr-rankings-submit"
          >Submit Rankings!</button>
        {/if}
      {/if}

      <!-- Your tier list, building up as you go -->
      <section class="tr-mylist" aria-label="Your tier list" data-testid="tr-my-list">
        <p class="eyebrow mb-1">Your tier list</p>
        {#each TIERS as t}
          <div class="tr-row">
            <span class="tr-row-tile" style={tierVars(t)}>{t}</span>
            <div class="tr-row-items">
              {#each placed[t] as item (item)}
                <button
                  type="button"
                  class="tr-chip"
                  class:editing={item === currentItem}
                  disabled={rankingsSubmitted}
                  data-testid="tr-placed"
                  data-item={item}
                  data-tier={t}
                  title={rankingsSubmitted ? item : `Move ${item}`}
                  on:click={() => editItem(item)}
                  in:chipIn={{ item }}
                  out:fade={{ duration: reducedMotion ? 0 : 120 }}
                  animate:flip={{ duration: reducedMotion ? 0 : 220 }}
                >{item}</button>
              {/each}
            </div>
          </div>
        {/each}
        {#if rankingItems.length - rankedCount > 0}
          <p class="mt-1 text-xs text-app-faint">{rankingItems.length - rankedCount} left · drafts auto-save</p>
        {/if}
      </section>
    </div>

  {:else if subPhase === "result" && result}
    <!-- ── Results ────────────────────────────────────────────── -->
    {#if following && cursor}
      <!-- P3: a TV is revealing — crisp personal card, full breakdown on TV -->
      <div class="space-y-4" data-testid="tr-follow">
        <div class="flex items-end justify-between gap-3">
          <div class="min-w-0">
            <p class="eyebrow">Your round</p>
            <p class="truncate text-lg font-black text-app-primary">{result.category}</p>
          </div>
          <div class="text-right">
            <p class="eyebrow">{result.practice ? "Practice" : "Your points"}</p>
            <p class="text-3xl font-black text-app-primary tabular-nums" data-testid="tr-running-score">+{Math.round($shownPoints)}</p>
          </div>
        </div>

        <section class="panel tr-follow-card" data-testid="tr-follow-card">
          {#if cursor.index < 0 || !stageResult}
            <div class="text-center space-y-3 py-4" in:fade={{ duration: reducedMotion ? 0 : 200 }}>
              <IconTile name="tv" size="4rem" />
              <p class="text-2xl font-black text-app-primary">{result.endedEarly ? (result.missingCount ? "Let's see it!" : "Everyone's in!") : "Time's up!"}</p>
              <p class="text-sm text-app-muted">Eyes on the TV!</p>
            </div>
          {:else}
            {#key cursor.index}
              <div class="space-y-4 text-center" in:fly={{ y: reducedMotion ? 0 : 24, duration: reducedMotion ? 0 : 280 }}>
                <p class="eyebrow">Item {cursor.index + 1} of {result.finalTiers.length}</p>
                <p class="tr-item-name">{stageResult.item}</p>
                <div class="tr-compare">
                  <span class="tr-compare-side">
                    <span class="text-xs font-bold text-app-muted">You said</span>
                    {#if stageOutcome?.pick}
                      <span class="tr-stamp" style={tierVars(stageOutcome.pick)}>{stageOutcome.pick}</span>
                    {:else}
                      <span class="tr-stamp none">–</span>
                    {/if}
                  </span>
                  <span class="text-app-faint font-black" aria-hidden="true">·</span>
                  <span class="tr-compare-side">
                    <span class="text-xs font-bold text-app-muted">Room said</span>
                    {#if stamped}
                      <span class="tr-stamps animate-pop-in" data-testid="tr-room-tier">
                        {#if stageResult.tiers.length === 0}
                          <span class="tr-stamp none">?</span>
                        {:else}
                          {#each stageResult.tiers as t}<span class="tr-stamp" style={tierVars(t)}>{t}</span>{/each}
                        {/if}
                      </span>
                    {:else}
                      <span class="tr-stamps"><span class="tr-stamp pending" class:drumroll={stageResult.tier === "S"}>…</span></span>
                    {/if}
                  </span>
                </div>
                {#if stamped && stageOutcome}
                  <p
                    class="tr-verdict animate-pop-in"
                    class:match={stageOutcome.status === "match"}
                    data-testid="tr-verdict"
                    data-status={stageOutcome.status}
                  >
                    {#if stageOutcome.status === "match"}<Icon name="check" size={22} />{:else if stageOutcome.status === "miss"}<Icon name="close" size={22} />{/if}
                    {verdictText(stageOutcome)}
                  </p>
                {/if}
              </div>
            {/key}
          {/if}
        </section>

        <p class="eyebrow text-center inline-flex items-center justify-center gap-1.5 w-full">
          <Icon name="tv" /> Full breakdown on the TV
        </p>
      </div>
    {:else}
      <!-- Summary: compact personal card when TV is connected; full breakdown without TV -->
      <div class="space-y-4" data-testid="tr-results-summary">
        <div class="text-center space-y-1">
          <p class="eyebrow">{result.practice ? "Practice · no points" : "Your score"}</p>
          <p class="tr-big-score" class:zero={runningPoints === 0} data-testid="tr-my-score">+{Math.round($shownPoints)}</p>
          <p class="text-sm font-bold text-app-secondary">{result.category} · matched {matchCount} of {result.finalTiers.length}</p>
          {#if !myFinished}
            <p class="text-xs text-app-muted" data-testid="tr-unfinished-note">
              {myRanked > 0
                ? `Time's up — your ${myRanked}/${result.itemCount} placed items counted.`
                : "No items ranked this round."}
            </p>
          {/if}
          {#if !tvConnected && unfinishedOthers > 0}
            <p class="text-xs text-app-faint">{unfinishedOthers} ran out of time.</p>
          {/if}
        </div>

        {#if tvConnected}
          <p class="eyebrow text-center inline-flex items-center justify-center gap-1.5 w-full">
            <Icon name="tv" /> Full breakdown on the TV
          </p>
          <details class="tr-tv-recap">
            <summary class="tr-tv-recap-toggle">Your picks ({summaryOutcomes.length})</summary>
            <ul class="mt-2 space-y-1.5">
              {#each summaryOutcomes as { r, o } (r.item)}
                <li
                  class="tr-result-row"
                  class:match={o.status === "match"}
                  data-testid="tr-result-row"
                  data-item={r.item}
                  data-status={o.status}
                >
                  <div class="min-w-0 flex-1">
                    <p class="truncate text-sm font-bold text-app-primary">{r.item}</p>
                    <p class="text-xs text-app-muted">
                      Room: {consensusLabel(r)} ·
                      {#if o.pick}you: {o.pick}{:else}not ranked{/if}
                    </p>
                  </div>
                  <span class="w-12 flex items-center justify-end gap-1 text-sm font-black text-app-primary">
                    {#if o.status === "match"}+{o.points}<Icon name="check" size={18} />
                    {:else if o.status === "miss"}<Icon name="close" size={18} />
                    {:else}<span class="text-app-faint">–</span>{/if}
                  </span>
                </li>
              {/each}
            </ul>
          </details>
        {:else}
          <ul class="space-y-2">
            {#each summaryOutcomes as { r, o }, i (r.item)}
              <li
                class="tr-result-row"
                class:match={o.status === "match"}
                style="animation-delay: {i * 60}ms"
                data-testid="tr-result-row"
                data-item={r.item}
                data-status={o.status}
              >
                <span class="tr-mini-tile" style={r.tier ? tierVars(r.tier) : ""} class:none={!r.tier}>{r.tiers.length ? r.tiers.join("/") : "?"}</span>
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-bold text-app-primary">{r.item}</p>
                  <p class="text-xs text-app-muted">
                    Room: {consensusLabel(r)} ·
                    {#if o.pick}you: {o.pick}{:else}not ranked{/if}
                  </p>
                </div>
                <div class="tr-row-bars"><TierVoteBars counts={r.voteCounts} highlight={r.tiers} stagger={0} /></div>
                <span class="w-12 flex items-center justify-end gap-1 text-sm font-black text-app-primary">
                  {#if o.status === "match"}+{o.points}<Icon name="check" size={18} />
                  {:else if o.status === "miss"}<Icon name="close" size={18} />
                  {:else}<span class="text-app-faint">–</span>{/if}
                </span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .tr-timer {
    flex: none;
    min-width: 3.2rem;
    padding: 0.2rem 0.6rem;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 1.5rem;
    font-weight: 800;
    line-height: 1.2;
    text-align: center;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }
  .tr-timer.urgent {
    color: #fff;
    background: var(--danger);
    border-color: transparent;
    animation: tr-throb 1s ease-in-out infinite;
  }
  @keyframes tr-throb {
    50% { transform: scale(1.08); }
  }

  .tr-suggestion {
    min-height: 48px;
    padding: 0.55rem 0.8rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-alt);
    border: 1.5px solid var(--border-default);
    box-shadow: 0 3px 0 var(--border-default);
    color: var(--text-primary);
    font-size: 0.9rem;
    font-weight: 700;
    text-align: left;
    animation: pop-in 360ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
    transition: transform 120ms ease, box-shadow 120ms ease, border-color 160ms ease;
  }
  @media (hover: hover) and (pointer: fine) {
    .tr-suggestion:hover:not(:disabled) { border-color: var(--game-accent); }
  }
  .tr-suggestion:active:not(:disabled) { transform: translateY(3px); box-shadow: 0 0 0 var(--border-default); }
  .tr-suggestion:disabled { opacity: 0.5; }

  .tr-wobble { animation: tr-wobble 1.6s ease-in-out infinite; }
  @keyframes tr-wobble {
    0%, 100% { transform: rotate(-8deg); }
    50% { transform: rotate(8deg) translateY(-4px); }
  }

  .tr-category-slam { animation: tr-slam 520ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both; }
  @keyframes tr-slam {
    0% { opacity: 0; transform: scale(1.4); }
    100% { opacity: 1; transform: scale(1); }
  }

  /* Sticky ranking header: category, timer, progress */
  .tr-sticky {
    position: sticky;
    top: 0;
    z-index: 5;
    margin: -1rem -1rem 0;
    padding: 0.85rem 1rem 0.7rem;
    background: var(--bg-base);
    border-bottom: 1px solid var(--border-default);
  }
  /* Icon-only sound switch: a full 44 px target. */
  .tr-sound-btn {
    flex: none;
    min-width: 2.75rem;
    min-height: 2.75rem;
    padding: 0;
  }
  .tr-progress {
    margin-top: 0.4rem;
    height: 0.45rem;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .tr-progress span {
    display: block;
    height: 100%;
    background: var(--game-accent);
    transform-origin: left;
    transition: transform 260ms cubic-bezier(0.2, 0.9, 0.3, 1);
  }

  /* The current item: stacked in one grid cell so the swap never jumps */
  .tr-stage { display: grid; }
  .tr-stage > :global(*) { grid-area: 1 / 1; }
  .tr-card {
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .tr-item-name {
    font-size: 1.75rem;
    line-height: 1.1;
    font-weight: 900;
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }

  /* Tactile tier buttons: a coloured face on a darker edge (like .btn) */
  .tr-tier-btn {
    position: relative;
    min-height: 64px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.1rem;
    border-radius: 14px;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    color: var(--ti);
    box-shadow: 0 5px 0 var(--te);
    transform: translateY(0);
    transition: transform 90ms ease, box-shadow 90ms ease;
  }
  .tr-tier-btn:active { transform: translateY(4px); box-shadow: 0 1px 0 var(--te); }
  .tr-tier-btn.picked { outline: 3px solid var(--text-primary); outline-offset: 2px; }
  .tr-tier-btn .letter { font-size: 1.7rem; font-weight: 900; line-height: 1; }
  .tr-tier-btn .pts { font-size: 0.65rem; font-weight: 800; opacity: 0.8; }

  /* Your tier list */
  .tr-mylist {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }
  .tr-row {
    display: flex;
    align-items: stretch;
    gap: 0.4rem;
    min-height: 2.6rem;
    padding: 0.25rem;
    border-radius: 12px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .tr-row-tile {
    flex: none;
    width: 2.2rem;
    display: grid;
    place-items: center;
    border-radius: 9px;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    color: var(--ti);
    font-weight: 900;
    font-size: 1.1rem;
  }
  .tr-row-items {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.3rem;
  }
  .tr-chip {
    max-width: 100%;
    min-height: 2.1rem;
    padding: 0.25rem 0.6rem;
    border-radius: 9999px;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    color: var(--text-primary);
    font-size: 0.8rem;
    font-weight: 700;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tr-chip.editing { outline: 2px solid var(--game-accent); outline-offset: 1px; }
  .tr-chip:disabled { opacity: 1; }

  /* Results */
  .tr-follow-card { padding: 1.15rem 1rem; min-height: 15rem; }
  .tr-compare {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.9rem;
    padding: 0.75rem;
    border-radius: 14px;
    background: var(--bg-surface-alt);
  }
  .tr-compare-side {
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 0.35rem;
  }
  .tr-stamps { display: inline-flex; gap: 0.3rem; }
  .tr-stamp {
    width: 3.1rem;
    height: 3.1rem;
    display: grid;
    place-items: center;
    border-radius: 12px;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    box-shadow: 0 4px 0 var(--te);
    color: var(--ti);
    font-size: 1.75rem;
    font-weight: 900;
  }
  .tr-stamp.none,
  .tr-stamp.pending {
    background: var(--bg-surface-dim);
    box-shadow: 0 4px 0 var(--border-default);
    color: var(--text-muted);
  }
  .tr-stamp.drumroll { animation: tr-throb 0.5s ease-in-out infinite; }
  .tr-verdict {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    padding: 0.6rem;
    border-radius: 14px;
    background: var(--bg-surface-alt);
    color: var(--text-secondary);
    font-weight: 900;
  }
  .tr-verdict.match {
    background: rgba(34, 197, 94, 0.14);
    color: var(--text-primary);
  }

  .tr-mini-tile {
    flex: none;
    min-width: 2rem;
    height: 2rem;
    padding: 0 0.3rem;
    display: grid;
    place-items: center;
    border-radius: 8px;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    color: var(--ti);
    font-size: 0.85rem;
    font-weight: 900;
  }
  .tr-mini-tile.none { background: var(--bg-surface-dim); color: var(--text-muted); }

  .tr-big-score {
    font-family: var(--font-display);
    font-size: 4.5rem;
    line-height: 0.95;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }
  .tr-big-score.zero { color: var(--text-muted); }
  .tr-tv-recap {
    border-radius: 14px;
    border: 1px solid var(--border-default);
    background: var(--bg-surface-alt);
    padding: 0.5rem 0.75rem;
  }
  .tr-tv-recap-toggle {
    cursor: pointer;
    min-height: 2.25rem;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.8rem;
    font-weight: 800;
    color: var(--text-secondary);
    list-style: none;
  }
  .tr-tv-recap-toggle::-webkit-details-marker { display: none; }
  .tr-result-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.55rem 0.6rem;
    border-radius: 14px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    animation: pop-in 380ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .tr-result-row.match { border-color: rgba(34, 197, 94, 0.45); }
  .tr-row-bars { width: 4.6rem; height: 2.4rem; font-size: 0.6rem; flex: none; }
</style>
