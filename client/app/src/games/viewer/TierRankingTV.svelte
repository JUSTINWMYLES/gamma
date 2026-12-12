<script lang="ts">
  /**
   * TV/Viewer game component for "S-Tier Ranking" (registry-11).
   *
   * Category pick (the chooser's sticker and a slot machine of suggestions),
   * entries (stickers tick in as people submit), the ranking countdown (who's
   * done), and the results reveal: each item takes centre stage — vote bars
   * grow, the consensus stamp lands (S gets a drum-roll and confetti), the
   * players who matched pop in — then it flies into its row of the tier board.
   * After the last item the board holds for a beat, then the round-score
   * podium takes over.
   *
   * Everything is sized in vh/vw and the board rows are measured, so it fits
   * 1280×720 and 4:3 at 2–16 players: a row that can't fit its items shows
   * the newest ones plus "+N more".
   *
   * Server messages listened:
   *   tr_category_phase, tr_category_chosen, tr_entry_phase, tr_entry_progress,
   *   tr_ranking_phase, tr_ranking_progress, tr_round_result, round_skipped
   *
   * Sounds (`tierRankingFx.ts`): a tick as each stamp lands, a whoosh as a
   * chip flies to its row, a fanfare on the podium. The corner switch is
   * local to this TV.
   *
   * Display-only (GX-02): never sends. A TV that joins/refreshes mid-round is
   * re-synced by the server pushing the current phase snapshot.
   */
  import { onMount, onDestroy } from "svelte";
  import { fade, fly, scale } from "svelte/transition";
  import { backOut, cubicOut } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TierVoteBars from "../shared/TierVoteBars.svelte";
  import TierDoneRow from "../shared/TierDoneRow.svelte";
  import {
    TIERS,
    TIER_POINTS,
    tierVars,
    parseRoundResult,
    revealCursor,
    stampDelayMs,
    matchedIds,
    consensusLabel,
    agreementShare,
    totalVotes,
    boardRows,
    chipCapacity,
    fitChips,
    type RoundResult,
    type TierResult,
  } from "../shared/tierRanking";
  import {
    installTierAudioUnlock,
    playLandWhoosh,
    playPodiumFanfare,
    playRevealTick,
    setTierSoundEnabled,
    tierSoundEnabled,
  } from "../shared/tierRankingFx";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  const reducedMotion =
    typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  // ── Sub-phase state ──────────────────────────────────────────────
  type SubPhase = "waiting" | "category_pick" | "entry_submit" | "tier_rank" | "result";
  let subPhase: SubPhase = "waiting";

  // ── Category phase ───────────────────────────────────────────────
  let chooserId = "";
  let chooserName = "";
  let suggestions: string[] = [];
  let slotIndex = 0;
  let slotTimer: ReturnType<typeof setInterval> | null = null;
  let category = "";
  let categoryAuto = false;

  // ── Entry phase ──────────────────────────────────────────────────
  let currentEntryCount = 0;
  let entrySubmittedIds: string[] = [];
  let entryExpectedIds: string[] = [];

  // ── Ranking phase ────────────────────────────────────────────────
  let rankingItems: string[] = [];
  let rankSubmittedIds: string[] = [];
  let rankExpectedIds: string[] = [];

  // ── Results ──────────────────────────────────────────────────────
  let result: RoundResult | null = null;
  let resultsStartedAt = 0;
  let elapsed = 0;
  let resultTick: ReturnType<typeof setInterval> | null = null;
  /** The full board holds this long after the last item lands, before the podium. */
  const BOARD_HOLD_MS = 3000;
  /** S-tier gold: confetti in `--pop-yellow` with two deeper golds for depth. */
  const TIER_CONFETTI = ["var(--pop-yellow)", "#ffe680", "#f5b700", "#ffc93d"];

  // ── Sounds (local to this TV; never sent anywhere) ───────────────
  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  /** Only events this recent make a sound, so a resync or a remount never replays old ones. */
  const FX_FRESH_MS = 1200;
  /** What has already sounded in this round's reveal (a resync of the same round keeps it). */
  let fx = { key: "", stampIdx: -1, landed: 0, podium: false };

  function toggleSound(): void {
    soundOn = !soundOn;
    setTierSoundEnabled(soundOn);
  }

  /**
   * Called on every results tick: a tick as each item's stamp lands, a whoosh
   * as a chip leaves centre stage for its row, and a fanfare when the podium
   * appears. Each fires once per item/round, and only if it just happened.
   */
  function fxCheck(): void {
    const r = result;
    if (!r) return;
    const key = `${state.currentRound}|${r.category}|${r.revealEndMs}`;
    if (key !== fx.key) fx = { key, stampIdx: -1, landed: 0, podium: false };
    const cur = revealCursor(r.revealAtMs, r.revealEndMs, elapsed);

    if (cur.landed > fx.landed) {
      fx.landed = cur.landed;
      const landedAt = cur.done ? r.revealEndMs : r.revealAtMs[cur.index] ?? 0;
      if (elapsed - landedAt < FX_FRESH_MS) playLandWhoosh();
    }

    if (!cur.done && cur.index >= 0 && cur.index !== fx.stampIdx) {
      const item = r.finalTiers[cur.index];
      const delay = item ? stampDelayMs(item.tier, cur.stepMs) : 0;
      if (item && cur.sinceStepMs >= delay) {
        fx.stampIdx = cur.index;
        if (cur.sinceStepMs - delay < FX_FRESH_MS) playRevealTick(item.tiers.length > 0 ? item.tier : null);
      }
    }

    const podiumAt = r.revealEndMs + BOARD_HOLD_MS;
    if (!fx.podium && elapsed >= podiumAt) {
      fx.podium = true;
      if (elapsed - podiumAt < FX_FRESH_MS && Object.values(r.scores).some((p) => p > 0)) playPodiumFanfare();
    }
  }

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

  function clearSlot() {
    if (slotTimer) {
      clearInterval(slotTimer);
      slotTimer = null;
    }
  }

  function clearResultTick() {
    if (resultTick) {
      clearInterval(resultTick);
      resultTick = null;
    }
  }

  function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  }

  // ── Message handlers ─────────────────────────────────────────────
  function onCategoryPhase(data: {
    chooserId: string;
    chooserName: string;
    suggestions: string[];
    durationMs: number;
  }) {
    chooserId = data.chooserId;
    chooserName = data.chooserName;
    suggestions = strings(data.suggestions);
    category = "";
    categoryAuto = false;
    roundSkipped = false;
    result = null;
    clearResultTick();
    currentEntryCount = 0;
    entrySubmittedIds = [];
    entryExpectedIds = [];
    subPhase = "category_pick";
    startTimer(data.durationMs);
    clearSlot();
    slotIndex = 0;
    if (!reducedMotion && suggestions.length > 1) {
      slotTimer = setInterval(() => {
        slotIndex = (slotIndex + 1) % suggestions.length;
      }, 1400);
    }
  }

  function onCategoryChosen(data: { category: string; chooserId?: string; auto?: boolean }) {
    clearTimer();
    clearSlot();
    category = data.category;
    categoryAuto = data.auto === true;
    if (typeof data.chooserId === "string" && data.chooserId) chooserId = data.chooserId;
  }

  function onEntryPhase(data: {
    category: string;
    durationMs: number;
    currentEntryCount?: number;
    submittedIds?: string[];
    expectedIds?: string[];
  }) {
    clearSlot();
    category = data.category;
    onEntryProgress(data);
    subPhase = "entry_submit";
    startTimer(data.durationMs);
  }

  /** G11-2: broadcast on every accepted entry (the ack only reaches the submitter). */
  function onEntryProgress(data: { currentEntryCount?: number; submittedIds?: string[]; expectedIds?: string[] }) {
    if (typeof data.currentEntryCount === "number") currentEntryCount = data.currentEntryCount;
    if (Array.isArray(data.submittedIds)) entrySubmittedIds = strings(data.submittedIds);
    if (Array.isArray(data.expectedIds)) entryExpectedIds = strings(data.expectedIds);
  }

  function onRankingPhase(data: { items: string[]; category: string; durationMs: number }) {
    rankingItems = strings(data.items);
    category = data.category;
    rankSubmittedIds = [];
    subPhase = "tier_rank";
    startTimer(data.durationMs);
  }

  function onRankingProgress(data: { submittedIds?: string[]; expectedIds?: string[] }) {
    rankSubmittedIds = strings(data?.submittedIds);
    rankExpectedIds = strings(data?.expectedIds);
  }

  function onRoundResult(data: unknown) {
    clearTimer();
    const parsed = parseRoundResult(data);
    result = parsed;
    // A mid-reveal resync (elapsedMs > 0) resumes where the room already is.
    resultsStartedAt = Date.now() - parsed.elapsedMs;
    elapsed = parsed.elapsedMs;
    subPhase = "result";
    clearResultTick();
    resultTick = setInterval(() => {
      elapsed = Date.now() - resultsStartedAt;
      fxCheck();
    }, 100);
    fxCheck();
  }

  function onRoundSkipped(data: { reason: string }) {
    clearTimer();
    clearSlot();
    clearResultTick();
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
      room.onMessage("tr_ranking_progress", onRankingProgress),
      room.onMessage("tr_round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
    soundOn = tierSoundEnabled();
    removeAudioUnlock = installTierAudioUnlock();
  });

  onDestroy(() => {
    clearTimer();
    clearSlot();
    clearResultTick();
    removeAudioUnlock?.();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Layout (vh/vw, measured rows) ────────────────────────────────
  let innerWidth = 1280;
  let innerHeight = 720;
  $: vh = innerHeight / 100;
  $: vw = innerWidth / 100;
  const clampN = (min: number, v: number, max: number) => Math.max(min, Math.min(max, v));
  /** Board chips are a fixed size so the rows' capacity is exact arithmetic. */
  $: chipW = clampN(136, 14.5 * vw, 240);
  $: chipH = clampN(34, 5.2 * vh, 56);
  $: chipGap = 0.8 * vh;
  $: iconPx = Math.round(clampN(22, 5.2 * vh, 56));
  $: bigIconPx = Math.round(clampN(48, 13 * vh, 150));
  $: podiumIconPx = Math.round(clampN(44, 11 * vh, 130));
  $: restChipW = clampN(150, 16 * vw, 260);
  $: layoutVars = `--chip-w:${chipW}px;--chip-h:${chipH}px;--chip-gap:${chipGap}px;--rest-chip-w:${restChipW}px`;

  // ── Derived ──────────────────────────────────────────────────────
  $: timerDisplay = Math.ceil(timeLeft);
  $: urgent = timerDisplay <= 10;

  function rosterOf(ids: readonly string[], s: RoomState) {
    return ids.map((id) => ({ id, player: s.players.get(id) }));
  }
  $: chooser = state.players.get(chooserId);
  $: entryRoster = rosterOf(entryExpectedIds, state);
  $: rankRoster = rosterOf(rankExpectedIds, state);
  $: allRanked = rankExpectedIds.length > 0 && rankSubmittedIds.length >= rankExpectedIds.length;

  // Ranking-phase entry chips: two lines, then "+N more".
  let rankChipsW = 0;
  $: rankChipCap = chipCapacity(rankChipsW, 2 * chipH + chipGap, chipW, chipH, chipGap);
  $: rankChipFit = fitChips(rankingItems, rankChipCap);

  // Results ─────────────────────────────────────────────────────────
  $: items = result?.finalTiers ?? [];
  $: cursor = result ? revealCursor(result.revealAtMs, result.revealEndMs, elapsed) : null;
  $: showPodium = !!result && elapsed >= result.revealEndMs + BOARD_HOLD_MS;
  $: landedCount = cursor ? cursor.landed : 0;
  $: stage = cursor && !cursor.done && cursor.index >= 0 ? items[cursor.index] ?? null : null;
  $: stamped = !!stage && !!cursor && cursor.sinceStepMs >= stampDelayMs(stage.tier, cursor.stepMs);
  $: isS = !!stage && stage.tier === "S" && stage.tiers.length === 1;
  $: rows = boardRows(items);
  $: lastLanded = landedCount > 0 ? items[landedCount - 1] : null;

  let rowW: number[] = [];
  let rowH: number[] = [];
  // clientWidth/Height include the row's padding (0.6vh × 1vw), so take it off.
  $: rowFits = rows.map((row, i) => {
    const inRow = items.slice(0, landedCount).filter((r) => r.tier === row);
    const cap = chipCapacity((rowW[i] ?? 0) - 2 * vw, (rowH[i] ?? 0) - 1.2 * vh, chipW, chipH, chipGap);
    return fitChips(inRow, cap);
  });

  /** Where centre stage is, so a landing chip can fly out of it. */
  let stageLayer: HTMLElement | null = null;

  /** The chip for the item that just left centre stage flies into its row. */
  function landIn(node: HTMLElement, { item }: { item: string }) {
    const fromStage = lastLanded?.item === item && stageLayer && !reducedMotion;
    if (!fromStage || !stageLayer) return { duration: reducedMotion ? 0 : 200, css: (t: number) => `opacity:${t}` };
    const src = stageLayer.getBoundingClientRect();
    const dst = node.getBoundingClientRect();
    const dx = src.left + src.width / 2 - (dst.left + dst.width / 2);
    const dy = src.top + src.height / 2 - (dst.top + dst.height / 2);
    return {
      duration: 560,
      easing: backOut,
      css: (t: number, u: number) =>
        `transform: translate(${u * dx}px, ${u * dy}px) scale(${1 + u * 1.6}); opacity: ${Math.min(1, 0.2 + t * 1.2)}`,
    };
  }

  $: stageMatched = stage && stamped ? matchedIds(stage) : [];
  $: matchedCap = Math.max(1, Math.floor((48 * vw) / (iconPx + 0.8 * vh)) - 1);

  function playerName(id: string): string {
    return state.players.get(id)?.name ?? "Someone";
  }

  // Podium / summary ────────────────────────────────────────────────
  $: standings = result
    ? [...new Set([...Object.keys(result.ranked), ...Object.keys(result.scores)])]
        .map((id) => ({ id, player: state.players.get(id), points: result?.scores[id] ?? 0 }))
        .filter((p) => !!p.player)
        .sort((a, b) => b.points - a.points || (a.player?.name ?? "").localeCompare(b.player?.name ?? ""))
    : [];
  /** Nobody matched the room: no podium, just a line saying so and everyone's +0. */
  $: allZero = standings.length > 0 && standings.every((p) => p.points === 0);
  $: podium = allZero ? [] : standings.slice(0, 3);
  $: rest = allZero ? standings : standings.slice(3);
  let restW = 0;
  $: restCap = chipCapacity(restW, 2 * 5.5 * vh + chipGap, restChipW, 5.5 * vh, chipGap);
  $: restFit = fitChips(rest, restCap);
  $: unfinished = result
    ? Object.keys(result.ranked)
        .filter((id) => !result?.finishedIds.includes(id) && state.players.has(id))
        .map((id) => `${playerName(id)} (${result?.ranked[id] ?? 0}/${result?.itemCount ?? 0})`)
    : [];
  $: agreed = items.filter((r) => r.tiers.length > 0);
  $: mostAgreed = agreed.length ? [...agreed].sort((a, b) => agreementShare(b) - agreementShare(a))[0] : null;
  $: mostSplit = items.length > 1 ? [...items].sort((a, b) => agreementShare(a) - agreementShare(b))[0] : null;

  /** Podium order on screen: 2nd, 1st, 3rd. */
  $: podiumOrder = podium.length >= 2 ? [podium[1], podium[0], ...podium.slice(2)] : podium;
  const PODIUM_H = [20, 14, 10];

  function podiumRank(id: string): number {
    return podium.findIndex((p) => p.id === id);
  }
  /** Competition rank (0-based): tied scores share a place, so 0–0 is never "1st vs 2nd". */
  function sharedRank(points: number): number {
    return standings.findIndex((p) => p.points === points);
  }

  function stageBg(r: TierResult): string {
    return r.tier ? tierVars(r.tier) : "";
  }
</script>

<svelte:window bind:innerWidth bind:innerHeight />

<div
  class="tr-tv flex-1 flex flex-col min-h-0 overflow-hidden bg-app-base text-app-primary"
  style="--game-accent: #f59e0b; --game-accent-strong: #d97706; {layoutVars}"
  data-testid="tier-ranking-tv"
>
  {#if roundSkipped}
    <div class="tv-center" data-testid="tr-tv-skipped">
      <Icon name="refresh" size="12vh" />
      <h2 class="tv-display">Round skipped</h2>
      <p class="tv-sub">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="tv-center">
      <h2 class="tv-display"><span class="pop">S-Tier</span> Ranking</h2>
      <p class="tv-sub">Predict the room's tier list to score.</p>
    </div>

  {:else if subPhase === "category_pick"}
    <div class="tv-center" data-testid="tr-tv-category">
      <p class="tv-eyebrow">Category pick</p>
      <div class="tv-chooser">
        {#if chooser}<span class="tv-bob"><PlayerIcon player={chooser} size={bigIconPx} /></span>{/if}
      </div>
      <p class="tv-headline"><b>{chooserName}</b> is choosing the category…</p>
      {#if suggestions.length > 0}
        <div class="tv-slot" aria-hidden="true">
          <span class="tv-slot-label">Maybe…</span>
          <span class="tv-slot-window">
            {#key slotIndex}
              <span
                class="tv-slot-item"
                in:fly={{ y: reducedMotion ? 0 : 6 * vh, duration: reducedMotion ? 0 : 380, easing: cubicOut }}
                out:fly={{ y: reducedMotion ? 0 : -6 * vh, duration: reducedMotion ? 0 : 380, easing: cubicOut }}
              >{suggestions[slotIndex % suggestions.length]}</span>
            {/key}
          </span>
        </div>
      {/if}
      <p class="tv-timer" class:urgent data-testid="tr-tv-timer">{timerDisplay}</p>
    </div>

  {:else if subPhase === "entry_submit"}
    <div class="tv-center" data-testid="tr-tv-entry">
      <p class="tv-eyebrow">Everyone: submit one entry for</p>
      {#key category}
        <div class="tv-category-card">
          <p class="tv-category" class:long={category.length > 28}>{category}</p>
          <p class="tv-picked-by">
            {#if categoryAuto}
              Auto-picked
            {:else if chooser}
              <PlayerIcon player={chooser} size={Math.round(3.4 * vh)} /> picked by {chooser.name}
            {/if}
          </p>
        </div>
      {/key}
      <p class="tv-timer small" class:urgent data-testid="tr-tv-timer">{timerDisplay}</p>
      <div class="tv-done">
        <TierDoneRow players={entryRoster} doneIds={entrySubmittedIds} size={Math.round(7 * vh)} />
        <p class="tv-sub" data-testid="tr-tv-entry-count">
          <b>{currentEntryCount}</b> / {entryExpectedIds.length || currentEntryCount} entries in · no duplicates
        </p>
      </div>
    </div>

  {:else if subPhase === "tier_rank"}
    <div class="tv-rank" data-testid="tr-tv-ranking">
      <header class="tv-head">
        <div class="min-w-0">
          <p class="tv-eyebrow">Tier rank everything!</p>
          <h2 class="tv-title">{category}</h2>
        </div>
        <p class="tv-timer" class:urgent data-testid="tr-tv-timer">{timerDisplay}</p>
      </header>

      <div class="tv-rank-chips" bind:clientWidth={rankChipsW}>
        {#each rankChipFit.shown as item (item)}
          <span class="tv-chip plain"><span class="name">{item}</span></span>
        {/each}
        {#if rankChipFit.more > 0}<span class="tv-chip more">+{rankChipFit.more} more</span>{/if}
      </div>

      <div class="tv-done">
        {#if allRanked}
          <p class="tv-allin animate-pop-in" data-testid="tr-tv-all-in">Everyone's in!</p>
        {/if}
        <TierDoneRow players={rankRoster} doneIds={rankSubmittedIds} size={iconPx + Math.round(1.2 * vh)} />
        <p class="tv-sub" data-testid="tr-tv-rank-count"><b>{rankSubmittedIds.length}</b> / {rankExpectedIds.length} done</p>
      </div>

      <div class="tv-legend" aria-label="Points per tier">
        {#each TIERS as t}
          <span class="tv-legend-item">
            <span class="tv-tile" style={tierVars(t)}>{t}</span>
            <span class="tv-legend-pts">{TIER_POINTS[t]} pt{TIER_POINTS[t] === 1 ? "" : "s"}</span>
          </span>
        {/each}
        <span class="tv-legend-note">if you match the room</span>
      </div>
    </div>

  {:else if subPhase === "result" && result && cursor}
    <div class="tv-result" data-testid="tr-tv-results">
      <header class="tv-head compact">
        <div class="min-w-0">
          <p class="tv-eyebrow">{showPodium ? "Round scores" : cursor.done ? "The final tier list" : "Consensus tier board"}{result.practice ? " · practice round" : ""}</p>
          <h2 class="tv-title">{result.category}</h2>
        </div>
        {#if !showPodium}
          <p class="tv-count" data-testid="tr-tv-reveal-count">{Math.min(items.length, Math.max(0, cursor.index + 1))} / {items.length}</p>
        {/if}
      </header>

      {#if !showPodium}
        <div class="tv-board-wrap" out:fade={{ duration: reducedMotion ? 0 : 250 }}>
          <div class="tv-board" data-testid="tr-tv-board">
            {#each rows as row, i (row ?? "none")}
              {@const fit = rowFits[i] ?? { shown: [], more: 0 }}
              <div class="tv-row" data-tier={row ?? "none"}>
                <div class="tv-row-tile" class:none={!row} style={row ? tierVars(row) : ""}>
                  <span>{row ?? "?"}</span>
                  {#if row === null}<small>split</small>{/if}
                  {#if lastLanded && lastLanded.tier === row}
                    {#key landedCount}<span class="tv-tile-flash"></span>{/key}
                  {/if}
                </div>
                <div class="tv-row-items" bind:clientWidth={rowW[i]} bind:clientHeight={rowH[i]}>
                  {#if fit.more > 0}<span class="tv-chip more">+{fit.more} more</span>{/if}
                  {#each fit.shown as r (r.item)}
                    <div class="tv-chip" in:landIn={{ item: r.item }} data-testid="tr-tv-chip" data-item={r.item}>
                      <span class="name">{r.item}</span>
                      {#if r.tiers.length > 1}<span class="tie">{r.tiers.join("/")}</span>{/if}
                      <span class="mini" aria-hidden="true">
                        {#each TIERS as t}
                          {#if r.voteCounts[t] > 0}<span style="flex-grow:{r.voteCounts[t]};{tierVars(t)}"></span>{/if}
                        {/each}
                      </span>
                    </div>
                  {/each}
                </div>
              </div>
            {/each}
          </div>

          <!-- Centre stage -->
          <div class="tv-stage-layer" bind:this={stageLayer}>
            {#if cursor.index < 0 && !cursor.done}
              <div class="tv-stage intro" in:scale={{ start: 0.9, duration: reducedMotion ? 0 : 300 }} out:fade={{ duration: reducedMotion ? 0 : 200 }} data-testid="tr-tv-intro">
                <p class="tv-display">{result.endedEarly ? (result.missingCount ? "Let's see it!" : "Everyone's in!") : "Time's up!"}</p>
                <p class="tv-sub">Here's how the room ranked <b>{result.category}</b>…</p>
              </div>
            {:else if stage}
              {#key cursor.index}
                <div
                  class="tv-stage"
                  style={stageBg(stage)}
                  in:scale={{ start: 0.8, duration: reducedMotion ? 0 : 340, easing: backOut }}
                  out:fade={{ duration: reducedMotion ? 0 : 160 }}
                  data-testid="tr-tv-stage"
                  data-item={stage.item}
                >
                  <div class="stamp-col">
                    {#if stamped}
                      {#if stage.tiers.length === 0}
                        <span class="tv-stamp none land">?</span>
                        <span class="stamp-note">No agreement</span>
                      {:else if stage.tiers.length > 1}
                        <span class="tv-stamp-pair land">
                          {#each stage.tiers as t}<span class="tv-stamp half" style={tierVars(t)}>{t}</span>{/each}
                        </span>
                        <span class="stamp-note">Tie!</span>
                      {:else if stage.tier}
                        <span class="tv-stamp land" class:mega={isS} style={tierVars(stage.tier)}>{stage.tier}</span>
                        <span class="stamp-note">{TIER_POINTS[stage.tier]} pts to matchers</span>
                      {/if}
                    {:else}
                      <span class="tv-stamp pending" class:drumroll={stage.tier === "S"}>?</span>
                      <span class="stamp-note">{stage.tier === "S" ? "Drum roll…" : "Counting…"}</span>
                    {/if}
                  </div>
                  <div class="info-col">
                    <p class="tv-eyebrow">Item {cursor.index + 1} of {items.length}</p>
                    <p class="tv-stage-name">{stage.item}</p>
                    <div class="tv-stage-bars"><TierVoteBars counts={stage.voteCounts} highlight={stamped ? stage.tiers : []} stagger={reducedMotion ? 0 : 90} /></div>
                    <div class="tv-agree">
                      <span class="lbl">Agreement</span>
                      <span class="meter"><span style="transform: scaleX({stamped ? agreementShare(stage) : 0})"></span></span>
                      <b>{stamped ? (stage.tiers.length ? `${stage.voteCounts[stage.tiers[0]]} of ${totalVotes(stage.voteCounts)}` : "split") : "…"}</b>
                    </div>
                    {#if stamped}
                      <div class="tv-matched" data-testid="tr-tv-matched">
                        <span class="lbl">{consensusLabel(stage) === "No agreement" ? "Nobody scores" : "Matched the room"}</span>
                        {#if stageMatched.length === 0 && stage.tiers.length > 0}
                          <span class="lbl">nobody!</span>
                        {/if}
                        {#each stageMatched.slice(0, matchedCap) as id, k (id)}
                          <span class="who" style="animation-delay:{reducedMotion ? 0 : 120 + k * 80}ms" title={playerName(id)}>
                            <PlayerIcon player={state.players.get(id)} size={iconPx} />
                          </span>
                        {/each}
                        {#if stageMatched.length > matchedCap}<span class="lbl">+{stageMatched.length - matchedCap}</span>{/if}
                      </div>
                    {/if}
                  </div>
                </div>
                {#if stamped && isS && !reducedMotion}<Confetti count={80} duration={2.8} colors={TIER_CONFETTI} />{/if}
              {/key}
            {/if}
          </div>
        </div>
      {:else}
        <!-- Round-score podium -->
        <div class="tv-summary" in:fade={{ duration: reducedMotion ? 0 : 350, delay: reducedMotion ? 0 : 250 }} data-testid="tr-tv-summary">
          {#if allZero}
            <p class="tv-zero" data-testid="tr-tv-no-scores">Nobody matched the room this round</p>
          {/if}
          <div class="tv-podium">
            {#each podiumOrder as p (p.id)}
              {@const order = podiumRank(p.id)}
              {@const rank = sharedRank(p.points)}
              <div class="tv-podium-spot" style="animation-delay:{reducedMotion ? 0 : (2 - order) * 180}ms" data-testid="tr-tv-podium">
                <PlayerIcon player={p.player} size={podiumIconPx} />
                <p class="tv-podium-name">{p.player?.name}</p>
                <p class="tv-podium-pts">+{p.points}</p>
                <div class="tv-podium-block" class:first={rank === 0} style="height:{PODIUM_H[rank] ?? 8}vh">
                  {#if rank === 0 && p.points > 0}<Icon name="crown" size="5vh" />{:else}<span>{rank + 1}</span>{/if}
                </div>
              </div>
            {/each}
          </div>
          {#if rest.length > 0}
            <div class="tv-rest" bind:clientWidth={restW}>
              {#each restFit.shown as p (p.id)}
                <span class="tv-rest-chip">
                  <PlayerIcon player={p.player} size={Math.round(3.6 * vh)} />
                  <span class="name">{p.player?.name}</span>
                  <b>+{p.points}</b>
                </span>
              {/each}
              {#if restFit.more > 0}<span class="tv-rest-chip more">+{restFit.more} more</span>{/if}
            </div>
          {/if}
          <div class="tv-notes">
            {#if mostAgreed}<span><b>Most agreed:</b> {mostAgreed.item} ({Math.round(agreementShare(mostAgreed) * 100)}%)</span>{/if}
            {#if mostSplit && mostSplit !== mostAgreed}<span><b>Most divisive:</b> {mostSplit.item}</span>{/if}
          </div>
          {#if unfinished.length > 0}
            <p class="tv-unfinished" data-testid="tr-tv-unfinished">
              Ran out of time (placed items still counted): {unfinished.slice(0, 4).join(", ")}{unfinished.length > 4 ? ` and ${unfinished.length - 4} more` : ""}
            </p>
          {/if}
          {#if result.practice}<p class="tv-unfinished">Practice round: these points don't count.</p>{/if}
        </div>
        {#if !reducedMotion && podium[0] && podium[0].points > 0}<Confetti count={60} colors={TIER_CONFETTI} />{/if}
      {/if}
    </div>
  {/if}

  <!-- This TV's sound switch: local only (never sent), tucked in the corner. -->
  <button
    type="button"
    class="tv-sound"
    aria-pressed={soundOn}
    aria-label={soundOn ? "Sound on (click to mute)" : "Sound off (click to unmute)"}
    title={soundOn ? "Sound on" : "Sound off"}
    on:click={toggleSound}
    data-testid="tr-tv-sound-toggle"
    data-sound={soundOn ? "on" : "off"}
  >
    <Icon name={soundOn ? "speaker" : "speaker-off"} size="60%" />
  </button>
</div>

<style>
  .tr-tv {
    position: relative;
    padding: 2.5vh 3vw;
  }

  /* Sound switch: bottom-right, inside the page padding, quiet until hovered. */
  .tv-sound {
    position: absolute;
    right: max(0.6vw, 6px);
    bottom: max(0.8vh, 6px);
    z-index: 45;
    display: grid;
    place-items: center;
    width: clamp(2.25rem, 4.6vh, 3rem);
    height: clamp(2.25rem, 4.6vh, 3rem);
    border-radius: 9999px;
    background: var(--bg-overlay);
    border: 1px solid var(--border-default);
    color: var(--text-muted);
    opacity: 0.55;
    transition: opacity 160ms ease, transform 120ms ease;
  }
  .tv-sound::after { content: ""; position: absolute; inset: -5px; }
  .tv-sound:focus-visible { opacity: 1; }
  @media (hover: hover) and (pointer: fine) {
    .tv-sound:hover { opacity: 1; }
  }
  .tv-sound:focus-visible { outline: none; box-shadow: var(--ring-focus); }
  .tv-sound:active { transform: scale(0.94); }
  .tv-sound[aria-pressed="false"] { opacity: 0.8; }

  /* ── Shared type ─────────────────────────────────────────────── */
  .tv-center {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2.2vh;
    text-align: center;
  }
  .tv-eyebrow {
    font-size: clamp(0.8rem, 2vh, 1.4rem);
    font-weight: 800;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .tv-display {
    font-family: var(--font-display);
    font-size: clamp(2.4rem, 10vh, 7rem);
    line-height: 0.95;
    letter-spacing: 0.03em;
    color: var(--text-primary);
  }
  .tv-display .pop {
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .tv-sub {
    font-size: clamp(1rem, 2.8vh, 1.9rem);
    color: var(--text-secondary);
  }
  .tv-sub b { color: var(--text-primary); }
  .tv-headline {
    font-size: clamp(1.2rem, 4vh, 2.8rem);
    font-weight: 700;
    color: var(--text-secondary);
  }
  .tv-headline b { color: var(--text-primary); font-weight: 900; }
  .tv-title {
    font-size: clamp(1.4rem, 5.6vh, 3.6rem);
    font-weight: 900;
    line-height: 1.05;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tv-timer {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: clamp(2.5rem, 12vh, 8rem);
    font-weight: 900;
    line-height: 1;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }
  .tv-timer.small { font-size: clamp(2rem, 9vh, 6rem); }
  .tv-timer.urgent { color: var(--danger); animation: tv-throb 1s ease-in-out infinite; }
  @keyframes tv-throb { 50% { transform: scale(1.06); } }

  .tv-head {
    flex: none;
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 3vw;
  }
  .tv-head.compact .tv-title { font-size: clamp(1.2rem, 4.4vh, 3rem); }
  .tv-count {
    flex: none;
    font-size: clamp(1rem, 3.4vh, 2.2rem);
    font-weight: 900;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }

  /* ── Category pick ───────────────────────────────────────────── */
  .tv-chooser { min-height: 13vh; display: grid; place-items: center; }
  .tv-bob { display: inline-block; animation: tv-bob 1.8s ease-in-out infinite; }
  @keyframes tv-bob { 50% { transform: translateY(-1.2vh) rotate(-3deg); } }
  .tv-slot {
    display: flex;
    align-items: center;
    gap: 1.2vw;
    font-size: clamp(1.1rem, 3.6vh, 2.4rem);
    color: var(--text-muted);
  }
  .tv-slot-window {
    display: grid;
    height: 6vh;
    min-width: 30vw;
    overflow: hidden;
    padding: 0 1.4vw;
    border-radius: 1.6vh;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .tv-slot-item {
    grid-area: 1 / 1;
    align-self: center;
    font-weight: 900;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* ── Entry ───────────────────────────────────────────────────── */
  .tv-category-card {
    max-width: 80vw;
    padding: 2.4vh 3vw;
    border-radius: 3vh;
    background: var(--bg-surface);
    border: 2px solid var(--game-accent);
    box-shadow: 0 1vh 0 var(--game-accent-strong);
    animation: tv-slam 620ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  }
  @keyframes tv-slam {
    0% { opacity: 0; transform: scale(1.4); }
    100% { opacity: 1; transform: scale(1); }
  }
  .tv-category {
    font-size: clamp(1.8rem, 8vh, 5.5rem);
    font-weight: 900;
    line-height: 1.05;
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }
  .tv-category.long { font-size: clamp(1.4rem, 5.6vh, 4rem); }
  .tv-picked-by {
    margin-top: 1vh;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.8vw;
    font-size: clamp(0.9rem, 2.4vh, 1.6rem);
    color: var(--text-muted);
  }
  .tv-done {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.2vh;
    max-width: 88vw;
  }

  /* ── Ranking ─────────────────────────────────────────────────── */
  .tv-rank {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 3vh;
  }
  .tv-rank-chips {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-content: flex-start;
    gap: var(--chip-gap);
    max-height: calc(2 * var(--chip-h) + var(--chip-gap));
    overflow: hidden;
  }
  .tv-allin {
    font-family: var(--font-display);
    font-size: clamp(1.6rem, 6vh, 4rem);
    color: var(--text-primary);
  }
  .tv-legend {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 2vw;
  }
  .tv-legend-item { display: flex; align-items: center; gap: 0.6vw; }
  .tv-tile {
    width: 6vh;
    height: 6vh;
    display: grid;
    place-items: center;
    border-radius: 1.4vh;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    box-shadow: 0 0.6vh 0 var(--te);
    color: var(--ti);
    font-weight: 900;
    font-size: 3.6vh;
  }
  .tv-legend-pts { font-size: clamp(0.9rem, 2.4vh, 1.6rem); font-weight: 800; color: var(--text-secondary); }
  .tv-legend-note { font-size: clamp(0.8rem, 2.1vh, 1.4rem); color: var(--text-muted); }

  /* ── Chips (ranking list + board) ────────────────────────────── */
  .tv-chip {
    position: relative;
    width: var(--chip-w);
    height: var(--chip-h);
    flex: none;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 0.4vh;
    padding: 0 0.9vw;
    border-radius: 1.2vh;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    box-shadow: 0 0.4vh 0 var(--border-default);
  }
  .tv-chip.plain { align-items: center; }
  .tv-chip .name {
    font-size: clamp(0.8rem, 2.2vh, 1.4rem);
    font-weight: 800;
    line-height: 1.1;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .tv-chip .tie {
    position: absolute;
    top: -0.9vh;
    right: 0.5vw;
    padding: 0 0.5vw;
    border-radius: 9999px;
    background: var(--text-primary);
    color: var(--bg-base);
    font-size: clamp(0.6rem, 1.5vh, 0.95rem);
    font-weight: 900;
  }
  .tv-chip .mini {
    display: flex;
    height: 0.7vh;
    border-radius: 9999px;
    overflow: hidden;
    background: var(--bg-surface-dim);
  }
  .tv-chip .mini > span { background: var(--tf); flex-basis: 0; }
  .tv-chip.more {
    width: auto;
    padding: 0 1vw;
    align-items: center;
    font-size: clamp(0.8rem, 2.1vh, 1.3rem);
    font-weight: 900;
    color: var(--text-secondary);
    background: var(--bg-surface-alt);
  }

  /* ── Results board ───────────────────────────────────────────── */
  .tv-result {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 1.5vh;
  }
  .tv-board-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  .tv-board {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    gap: 0.9vh;
    padding: 1vh;
    border-radius: 2.4vh;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
  }
  .tv-row {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    gap: 0.9vh;
    border-radius: 1.6vh;
    background: var(--bg-surface-alt);
    overflow: hidden;
  }
  .tv-row-tile {
    position: relative;
    flex: none;
    width: 9vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    box-shadow: inset -0.5vh 0 0 var(--te);
    color: var(--ti);
    font-size: 5.4vh;
    font-weight: 900;
    line-height: 1;
    overflow: hidden;
  }
  .tv-row-tile.none { background: var(--bg-surface-dim); box-shadow: none; color: var(--text-muted); }
  .tv-row-tile small { font-size: 1.4vh; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; }
  .tv-tile-flash {
    position: absolute;
    inset: 0;
    background: #fff;
    opacity: 0;
    animation: tv-flash 650ms ease-out both;
  }
  @keyframes tv-flash { 0% { opacity: 0.85; } 100% { opacity: 0; } }
  .tv-row-items {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-content: center;
    align-items: center;
    gap: var(--chip-gap);
    padding: 0.6vh 1vw;
    overflow: hidden;
  }

  /* ── Centre stage ────────────────────────────────────────────── */
  .tv-stage-layer {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    pointer-events: none;
  }
  .tv-stage-layer > :global(*) { grid-area: 1 / 1; }
  .tv-stage {
    width: min(64vw, 60rem);
    max-height: 100%;
    display: flex;
    align-items: center;
    gap: 3vw;
    padding: 3vh 3vw;
    border-radius: 3.2vh;
    background: var(--bg-overlay);
    -webkit-backdrop-filter: blur(14px);
    backdrop-filter: blur(14px);
    border: 2px solid var(--tf, var(--border-default));
    box-shadow: 0 2vh 6vh rgba(0, 0, 0, 0.35), 0 0 0 0.6vh color-mix(in srgb, var(--tf, transparent) 25%, transparent);
  }
  .tv-stage.intro {
    flex-direction: column;
    gap: 1.5vh;
    text-align: center;
    border-color: var(--game-accent);
  }
  .stamp-col {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.2vh;
  }
  .stamp-note {
    font-size: clamp(0.8rem, 2.2vh, 1.4rem);
    font-weight: 800;
    color: var(--text-secondary);
    white-space: nowrap;
  }
  .tv-stamp {
    position: relative;
    width: 17vh;
    height: 17vh;
    display: grid;
    place-items: center;
    overflow: hidden;
    border-radius: 3vh;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    box-shadow: 0 1.2vh 0 var(--te);
    color: var(--ti);
    font-size: 12vh;
    font-weight: 900;
    line-height: 1;
  }
  .tv-stamp.half { width: 11vh; height: 11vh; font-size: 7.5vh; border-radius: 2.2vh; }
  .tv-stamp-pair { display: flex; gap: 1vh; }
  .tv-stamp.none,
  .tv-stamp.pending {
    background: var(--bg-surface-dim);
    box-shadow: 0 1.2vh 0 var(--border-default);
    color: var(--text-muted);
  }
  .tv-stamp.land,
  .tv-stamp-pair.land { animation: tv-stamp 480ms cubic-bezier(0.2, 0.9, 0.3, 1.35) both; }
  @keyframes tv-stamp {
    0% { opacity: 0; transform: scale(1.8) rotate(-8deg); }
    100% { opacity: 1; transform: scale(1) rotate(0); }
  }
  .tv-stamp.mega { box-shadow: 0 1.2vh 0 var(--te), 0 0 5vh color-mix(in srgb, var(--tf) 70%, transparent); }
  /* S drum-roll: a highlight sweeps across the waiting tile */
  .tv-stamp.drumroll::after {
    content: "";
    position: absolute;
    inset: -20%;
    background: linear-gradient(100deg, transparent 35%, rgba(255, 216, 77, 0.65) 50%, transparent 65%);
    transform: translateX(-100%);
    animation: tv-sweep 700ms ease-in-out infinite;
  }
  @keyframes tv-sweep { to { transform: translateX(100%); } }
  .info-col {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1.4vh;
  }
  .tv-stage-name {
    font-size: clamp(1.4rem, 6.4vh, 4.4rem);
    font-weight: 900;
    line-height: 1.05;
    color: var(--text-primary);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .tv-stage-bars { height: 9vh; font-size: clamp(0.8rem, 2.2vh, 1.4rem); }
  .tv-agree {
    display: flex;
    align-items: center;
    gap: 1vw;
    font-size: clamp(0.8rem, 2.2vh, 1.4rem);
    color: var(--text-secondary);
  }
  .tv-agree b { color: var(--text-primary); font-weight: 900; white-space: nowrap; }
  .tv-agree .meter {
    flex: 1;
    height: 1.4vh;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .tv-agree .meter > span {
    display: block;
    height: 100%;
    background: var(--game-accent);
    transform-origin: left;
    transition: transform 600ms cubic-bezier(0.2, 0.9, 0.3, 1);
  }
  .lbl {
    font-size: clamp(0.8rem, 2.2vh, 1.4rem);
    font-weight: 800;
    color: var(--text-secondary);
  }
  .tv-matched {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.8vh;
    min-height: 5.6vh;
  }
  .tv-matched .who { animation: tv-pop 380ms cubic-bezier(0.2, 0.9, 0.3, 1.5) both; }
  @keyframes tv-pop { from { opacity: 0; transform: scale(0.3); } }

  /* ── Podium summary ──────────────────────────────────────────── */
  .tv-summary {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2.4vh;
  }
  .tv-zero {
    font-family: var(--font-display, inherit);
    font-size: clamp(22px, 4.6vh, 56px);
    font-weight: 800;
    text-align: center;
    color: var(--app-text, #fff);
    margin: 0 0 2vh;
  }
  .tv-podium {
    display: flex;
    align-items: flex-end;
    justify-content: center;
    gap: 2vw;
  }
  .tv-podium-spot {
    width: clamp(9rem, 18vw, 18rem);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6vh;
    animation: tv-rise 520ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes tv-rise { from { opacity: 0; transform: translateY(6vh); } }
  .tv-podium-name {
    max-width: 100%;
    font-size: clamp(0.9rem, 2.8vh, 1.8rem);
    font-weight: 900;
    color: var(--text-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tv-podium-pts {
    font-family: var(--font-display);
    font-size: clamp(1.4rem, 5vh, 3.4rem);
    line-height: 1;
    color: var(--text-primary);
  }
  .tv-podium-block {
    width: 100%;
    display: grid;
    place-items: center;
    border-radius: 2vh 2vh 0 0;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    color: var(--text-muted);
    font-family: var(--font-display);
    font-size: 6vh;
  }
  .tv-podium-block.first {
    background: linear-gradient(180deg, #ffd84d, #ffb938);
    border-color: #b77a00;
    color: #3b2600;
  }
  .tv-rest {
    width: 88vw;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--chip-gap);
    max-height: calc(11vh + var(--chip-gap));
    overflow: hidden;
  }
  .tv-rest-chip {
    width: var(--rest-chip-w);
    height: 5.5vh;
    display: flex;
    align-items: center;
    gap: 0.6vw;
    padding: 0 0.8vw;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-size: clamp(0.8rem, 2.2vh, 1.4rem);
  }
  .tv-rest-chip .name {
    flex: 1;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text-secondary);
    font-weight: 700;
  }
  .tv-rest-chip b { color: var(--text-primary); }
  .tv-rest-chip.more { width: auto; justify-content: center; font-weight: 900; color: var(--text-secondary); }
  .tv-notes {
    display: flex;
    gap: 3vw;
    font-size: clamp(0.85rem, 2.4vh, 1.5rem);
    color: var(--text-secondary);
  }
  .tv-notes b { color: var(--text-primary); }
  .tv-unfinished {
    max-width: 80vw;
    text-align: center;
    font-size: clamp(0.8rem, 2.2vh, 1.4rem);
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  @media (prefers-reduced-motion: reduce) {
    .tv-bob,
    .tv-timer.urgent,
    .tv-stamp.drumroll::after { animation: none; }
  }
</style>
