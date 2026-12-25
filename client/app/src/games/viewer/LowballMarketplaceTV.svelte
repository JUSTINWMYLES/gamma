<script lang="ts">
  /**
   * TV game component for "Lowball Marketplace" (registry-25).
   *
   * Classic:
   *   - Listing: the fake marketplace ad, clue chips, bidding clock + progress
   *   - Reveal (P1): a $0 → asking price line; each offer drops onto it as a
   *     price tag (one every 800 ms), then the seller's minimum sweeps in as a
   *     red "rejected zone", rejected tags sink and the best deal pops
   *   - Results (P4): SOLD! stamp, cash register + confetti, the offers with
   *     their bonuses labelled
   *
   * Funny Messages:
   *   - Browse: a 4×4 listing grid + an avatar strip with status rings
   *   - Reveal (P5): the ad, "Buyer #n is typing…", then the message as a DM,
   *     and the seller's reply sticker (authors stay anonymous: E). Players'
   *     "Ha!" / "Savage" / "Cheap!" reactions float up over the message
   *     (pooled float layer, anonymous) with a quiet pop, and a running tally
   *     sits in the thread header
   *   - Voting: an anonymous ballot sized to fit 2–16 entries (G)
   *   - Results: winners unmasked; ties shown as ties (F); the crowd
   *     favourite (most reactions) gets a badge — cosmetic, no points
   *
   * Everything is sized in vh/clamp so it fits 1280×720 and 4:3 screens
   * without scrolling (A, G); long lists cap with "+N more".
   *
   * Server messages listened:
   *   Classic: item_listing, bid_count_update, reveal_start,
   *            round_result, round_skipped
   *   Funny:   fm_browse_start, fm_deadline, fm_player_status, fm_write_update,
   *            fm_reveal_entry, fm_reaction, fm_reaction_sync,
   *            fm_voting_start, fm_vote_update, fm_result, round_skipped
   *
   * Display-only (GX-02): this component never sends. When the TV joins or
   * refreshes mid-round the server pushes the current phase snapshot
   * (`fm_browse_start` then carries `statuses` for the dashboard), so every
   * handler must be safe to re-run.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import LowballReactionFloats from "../shared/LowballReactionFloats.svelte";
  import { installLowballAudioUnlock, playReactionPop } from "../shared/lowballFx";
  import {
    FM_REVEAL_MESSAGE_AT_MS,
    FM_SELLER_REPLY_AT_MS,
    FM_TYPING_AT_MS,
    VOTING_SKIPPED_COPY,
    ballotGrid,
    bidsShown,
    classicPointsBreakdown,
    classicTimeline,
    crowdFavouritesOf,
    emojiFor,
    fakeCondition,
    fakeLocation,
    fakeReviewCount,
    fakeSaves,
    fakeSellerName,
    fakeShipping,
    fakeStars,
    fakeTimeAgo,
    fakeViews,
    formatPrice,
    isReactionKind,
    laneCount,
    layoutPriceTags,
    normaliseFmResults,
    phaseClock,
    reactionSummary,
    revealRankings,
    sellerReply,
  } from "../shared/lowballMarketplace";
  import type {
    ClassicRanking,
    ClassicResults,
    ClassicRevealTimeline,
    FmBallotEntry,
    FmItem,
    FmReactionMsg,
    FmReactionSyncMsg,
    FmResultEntry,
    FmResults,
    FmRevealMsg,
    ItemListingMsg,
    ListingItem,
    PhaseClock,
    RevealStartMsg,
    Trait,
  } from "../shared/lowballMarketplace";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  type SubPhase =
    | "waiting"
    // Classic
    | "listing" | "reveal" | "results"
    // Funny Messages
    | "fm_browsing" | "fm_reveal" | "fm_voting" | "fm_results";

  let subPhase: SubPhase = "waiting";

  let innerHeight = 720;
  let innerWidth = 1280;
  /** One clock for every countdown and reveal beat. */
  let now = Date.now();
  let ticker: ReturnType<typeof setInterval> | null = null;

  // ── Sound (TV only) ──────────────────────────────────────────────
  let discoClap: HTMLAudioElement | null = null;
  let cashRegister: HTMLAudioElement | null = null;
  function play(audio: HTMLAudioElement | null) {
    if (!audio) return;
    audio.currentTime = 0;
    audio.play().catch(() => {});
  }

  // ── Classic: listing ────────────────────────────────────────────

  let item: ListingItem | null = null;
  let askingPrice = 0;
  let characteristics: Trait[] = [];
  let biddingClock: PhaseClock | null = null;
  let bidsIn = 0;
  let totalBidders = 0;

  $: biddingLeftMs = biddingClock ? biddingClock.remaining(now) : 0;
  $: biddingShare = biddingClock && biddingClock.durationMs > 0 ? biddingLeftMs / biddingClock.durationMs : 0;
  $: biddingUrgent = biddingLeftMs > 0 && biddingLeftMs < 5_000;

  // ── Classic: reveal (P1) ────────────────────────────────────────

  let reveal: RevealStartMsg | null = null;
  let revealClock: PhaseClock | null = null;
  let revealRanks: ClassicRanking[] = [];
  let timeline: ClassicRevealTimeline = classicTimeline({ bids: [] });
  let stageW = 0;

  $: revealElapsed = revealClock ? revealClock.elapsed(now) : 0;
  $: shownCount = reveal ? bidsShown(revealElapsed, reveal.bids.length, timeline.stepMs) : 0;
  $: reserveShown = !!reveal && revealElapsed >= timeline.reserveAtMs;
  $: verdictShown = !!reveal && revealElapsed >= timeline.verdictAtMs;
  $: bidOrder = new Map<string, number>((reveal?.bids ?? []).map((b, i): [string, number] => [b.playerId, i]));
  $: tagW = Math.round(Math.min(150, Math.max(96, innerHeight * 0.17)));
  $: laneH = Math.round(innerHeight * 0.075);
  $: stemGap = Math.round(innerHeight * 0.035);
  $: tagIcon = Math.round(innerHeight * 0.04);
  $: lanes = reveal ? laneCount(reveal.bids.length) : 1;
  $: lanesH = lanes * laneH + stemGap;
  $: placed = reveal && stageW > 0 ? layoutPriceTags(reveal.bids, reveal.askingPrice, stageW, tagW, 8, lanes) : [];
  $: reservePct = reveal && reveal.askingPrice > 0 ? Math.min(100, Math.max(0, (reveal.reserve / reveal.askingPrice) * 100)) : 0;
  $: revealWinnerId = revealRanks.find((r) => r.accepted && r.rank === 1)?.playerId ?? null;
  $: revealWinner = revealRanks.find((r) => r.playerId === revealWinnerId) ?? null;
  $: markerAlign = reservePct < 14 ? "start" : reservePct > 86 ? "end" : "center";

  // ── Classic: results (P4) ───────────────────────────────────────

  let results: ClassicResults | null = null;
  /** A TV can't scroll: the offers list stops at ten rows. */
  const BIDS_SHOWN = 10;
  $: acceptedRankings = results ? results.rankings.filter((r) => r.accepted) : [];
  $: rejectedRankings = results ? results.rankings.filter((r) => !r.accepted) : [];
  $: acceptedShown = acceptedRankings.slice(0, BIDS_SHOWN);
  $: rejectedShown = rejectedRankings.slice(0, Math.max(0, BIDS_SHOWN - acceptedShown.length));
  $: bidsHidden = acceptedRankings.length + rejectedRankings.length - acceptedShown.length - rejectedShown.length;
  $: resultWinner = acceptedRankings[0] ?? null;
  $: resultIcon = Math.round(innerHeight * 0.034);
  $: winnerIcon = Math.round(innerHeight * 0.09);

  // ── Funny Messages state ────────────────────────────────────────

  let fmItems: FmItem[] = [];
  let fmClock: PhaseClock | null = null;
  let fmRushed = false;
  let fmWrittenIn = 0;
  let fmTotalWriters = 0;

  interface FmPlayerStatus {
    playerId: string;
    playerName: string;
    status: "browsing" | "writing" | "submitted";
  }
  let fmPlayerStatuses: Map<string, FmPlayerStatus> = new Map();
  $: fmStatusList = [...fmPlayerStatuses.values()];
  $: fmLeftMs = fmClock ? fmClock.remaining(now) : 0;
  $: fmShare = fmClock && fmClock.durationMs > 0 ? fmLeftMs / fmClock.durationMs : 0;
  $: fmUrgent = fmLeftMs > 0 && fmLeftMs < 10_000;
  /** 10+ buyers go four across with smaller faces so the strip never outgrows the 4×4 grid (A). */
  $: statusCols = fmStatusList.length > 9 ? 4 : 3;
  $: statusIcon = Math.round(statusCols === 4 ? Math.min(34, innerHeight * 0.036) : Math.min(44, innerHeight * 0.05));

  let fmReveal: FmRevealMsg | null = null;
  let fmRevealClock: PhaseClock | null = null;
  $: fmRevealElapsed = fmRevealClock ? fmRevealClock.elapsed(now) : 0;
  $: fmTypingShown = fmRevealElapsed >= FM_TYPING_AT_MS;
  $: fmMessageShown = fmRevealElapsed >= (fmReveal?.messageAtMs ?? FM_REVEAL_MESSAGE_AT_MS);
  $: fmReplyShown = fmRevealElapsed >= FM_SELLER_REPLY_AT_MS;
  $: fmLongMessage = (fmReveal?.message.length ?? 0) > 110;

  // P5: reactions to the message on screen — floats + a running tally.
  let fmReactTotal = 0;
  let tvFloats: LowballReactionFloats | null = null;
  let removeAudioUnlock: (() => void) | null = null;

  let fmBallot: FmBallotEntry[] = [];
  let fmVotingClock: PhaseClock | null = null;
  let fmVotesIn = 0;
  let fmTotalVoters = 0;
  $: fmVotingLeftMs = fmVotingClock ? fmVotingClock.remaining(now) : 0;
  $: grid = ballotGrid(fmBallot.length);

  let fmResults: FmResults | null = null;
  /** The unmasked list stops at seven messages (fits 600 px-tall 4:3). */
  const FM_SHOWN = 7;
  $: fmWinnerEntries = fmResults ? winnersOf(fmResults) : [];
  $: fmSkipCopy = fmResults && fmResults.votingSkipped ? VOTING_SKIPPED_COPY[fmResults.votingSkipped] : null;
  $: fmListIcon = Math.round(innerHeight * 0.032);
  /** P5: the most-reacted message(s) — a badge, never points. */
  $: fmCrowdIds = fmResults?.crowdFavourites ?? [];
  /** Crowd favourites without a winner card of their own (winner cards carry a corner badge). */
  $: fmCrowdOnly = fmResults
    ? crowdFavouritesOf(fmResults).filter((e) => !(fmWinnerEntries.length <= 2 && fmWinnerEntries.some((w) => w.playerId === e.playerId)))
    : [];
  /** Beside two winner cards the left column is full: the list badge carries it. */
  $: fmShowCrowdCard = fmCrowdOnly.length > 0 && fmWinnerEntries.length !== 2;

  function winnersOf(r: FmResults): FmResultEntry[] {
    return r.entries.filter((e) => r.winners.includes(e.playerId));
  }

  // Round skipped
  let roundSkipped = false;
  let skipReason = "";

  // ── Classic message handlers ─────────────────────────────────────

  function onItemListing(data: ItemListingMsg) {
    subPhase = "listing";
    roundSkipped = false;
    item = data.item;
    askingPrice = data.askingPrice;
    characteristics = data.characteristics ?? [];
    bidsIn = 0;
    totalBidders = 0;
    biddingClock = phaseClock(data.serverTimestamp, data.durationMs);
  }

  function onBidCountUpdate(data: { bidsIn: number; totalBidders: number }) {
    bidsIn = data.bidsIn;
    totalBidders = data.totalBidders;
  }

  function onRevealStart(data: RevealStartMsg) {
    subPhase = "reveal";
    reveal = data;
    item = data.item;
    askingPrice = data.askingPrice;
    revealRanks = revealRankings(data);
    timeline = classicTimeline(data);
    revealClock = phaseClock(data.serverTimestamp, data.durationMs ?? timeline.verdictAtMs + 3_000);
  }

  function onRoundResult(data: ClassicResults) {
    const fresh = subPhase !== "results";
    subPhase = "results";
    results = data;
    if (fresh && data.rankings.some((r) => r.accepted)) play(cashRegister);
  }

  // ── Funny Messages message handlers ──────────────────────────────

  function onFmBrowseStart(data: {
    items: FmItem[];
    durationMs: number;
    serverTimestamp: number;
    rushed?: boolean;
    /** Present only on a resync snapshot (GX-02). */
    statuses?: { playerId: string; playerName: string; status: FmPlayerStatus["status"] }[];
  }) {
    subPhase = "fm_browsing";
    roundSkipped = false;
    fmItems = data.items;
    fmWrittenIn = 0;
    fmTotalWriters = 0;
    fmRushed = !!data.rushed;

    // Everyone starts "browsing"; the snapshot fills in who is further on.
    const next = new Map<string, FmPlayerStatus>();
    for (const p of state.players.values()) {
      if (p.isConnected && !p.isEliminated) {
        next.set(p.id, { playerId: p.id, playerName: p.name, status: "browsing" });
      }
    }
    for (const st of data.statuses ?? []) next.set(st.playerId, { ...st });
    fmPlayerStatuses = next;
    fmClock = phaseClock(data.serverTimestamp, data.durationMs);
  }

  /** C: 75% of the room has sent — the clock drops to 20 s. */
  function onFmDeadline(data: { durationMs: number; serverTimestamp: number; rushed?: boolean }) {
    fmClock = phaseClock(data.serverTimestamp, data.durationMs);
    fmRushed = data.rushed !== false;
  }

  function onFmPlayerStatus(data: { playerId: string; playerName: string; status: string }) {
    const status: FmPlayerStatus["status"] =
      data.status === "submitted" ? "submitted" : data.status === "writing" ? "writing" : "browsing";
    const was = fmPlayerStatuses.get(data.playerId)?.status;
    fmPlayerStatuses.set(data.playerId, { playerId: data.playerId, playerName: data.playerName, status });
    fmPlayerStatuses = fmPlayerStatuses;
    if (status === "submitted" && was !== "submitted") play(discoClap);
  }

  function onFmWriteUpdate(data: { writtenIn: number; totalWriters: number }) {
    fmWrittenIn = data.writtenIn;
    fmTotalWriters = data.totalWriters;
  }

  function onFmRevealEntry(data: FmRevealMsg) {
    if (subPhase !== "fm_reveal" || fmReveal?.index !== data.index) fmReactTotal = 0;
    subPhase = "fm_reveal";
    fmReveal = data;
    fmRevealClock = phaseClock(data.serverTimestamp, data.durationMs ?? 9_500);
  }

  /** P5: float one reaction over the message (dropped when the pool is full). */
  function onFmReaction(data: FmReactionMsg) {
    if (subPhase !== "fm_reveal" || !fmReveal || data?.index !== fmReveal.index || !isReactionKind(data.kind)) return;
    if (Number.isFinite(data.total)) fmReactTotal = Math.max(fmReactTotal, data.total);
    if (tvFloats?.spawn(data.kind)) playReactionPop(data.kind, 0.8);
  }

  /** P5: joined/refreshed mid-reveal — pick the tally up where it is. */
  function onFmReactionSync(data: FmReactionSyncMsg) {
    if (!fmReveal || data?.index !== fmReveal.index) return;
    if (Number.isFinite(data.total)) fmReactTotal = data.total;
  }

  function onFmVotingStart(data: { durationMs: number; serverTimestamp: number; totalVoters: number; entries: FmBallotEntry[] }) {
    subPhase = "fm_voting";
    fmBallot = data.entries;
    fmVotesIn = 0;
    fmTotalVoters = data.totalVoters;
    fmVotingClock = phaseClock(data.serverTimestamp, data.durationMs);
  }

  function onFmVoteUpdate(data: { votesIn: number; totalVoters: number }) {
    fmVotesIn = data.votesIn;
    fmTotalVoters = data.totalVoters;
  }

  function onFmResult(data: FmResults) {
    const fresh = subPhase !== "fm_results";
    subPhase = "fm_results";
    fmResults = normaliseFmResults(data);
    if (fresh && fmResults.winners.length > 0) play(discoClap);
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  onMount(() => {
    // GX-02: display-only — a TV that (re)joins mid-round is pushed the
    // current phase by the server; it never asks for it.
    discoClap = new Audio("/disco_clap.wav");
    discoClap.volume = 0.6;
    cashRegister = new Audio("/cash_register.mp3");
    cashRegister.volume = 0.7;
    removeAudioUnlock = installLowballAudioUnlock();
    ticker = setInterval(() => { now = Date.now(); }, 100);

    unsubs = [
      // Classic listeners
      room.onMessage("item_listing", onItemListing),
      room.onMessage("bid_count_update", onBidCountUpdate),
      room.onMessage("reveal_start", onRevealStart),
      room.onMessage("round_result", onRoundResult),
      // Funny Messages listeners
      room.onMessage("fm_browse_start", onFmBrowseStart),
      room.onMessage("fm_deadline", onFmDeadline),
      room.onMessage("fm_player_status", onFmPlayerStatus),
      room.onMessage("fm_write_update", onFmWriteUpdate),
      room.onMessage("fm_reveal_entry", onFmRevealEntry),
      room.onMessage("fm_reaction", onFmReaction),
      room.onMessage("fm_reaction_sync", onFmReactionSync),
      room.onMessage("fm_voting_start", onFmVotingStart),
      room.onMessage("fm_vote_update", onFmVoteUpdate),
      room.onMessage("fm_result", onFmResult),
      // Shared
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<svelte:window bind:innerHeight bind:innerWidth />

<div class="lb-tv" data-testid="lowball-marketplace-tv">
  <p class="lb-tv-label">
    <span class="lb-tv-brand"><Icon name="mark-lowball-marketplace" /> Lowball Marketplace</span>
    <span>{getRoundProgressLabel(state)}</span>
  </p>

  {#if roundSkipped}
    <div class="lb-tv-center" data-testid="lb-tv-skipped">
      <IconTile name="refresh" size="12vh" />
      <h1 class="lb-tv-display">Round skipped</h1>
      <p class="lb-tv-sub">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="lb-tv-center animate-rise-in">
      <IconTile name="mark-lowball-marketplace" size="16vh" />
      <h1 class="lb-tv-display">Lowball Marketplace</h1>
      <p class="lb-tv-sub">Finding the next listing…</p>
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
    </div>

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- CLASSIC                                                         -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "listing" && item}
    <section class="lb-tv-listing animate-rise-in" data-testid="lb-tv-listing">
      <article class="lb-tv-ad panel">
        <header class="lb-tv-adbar">
          <span class="lb-tv-brand"><Icon name="mark-lowball-marketplace" /> Lowball Marketplace</span>
          <span class="ml-auto text-app-faint">Listed just now</span>
        </header>
        <div class="lb-tv-adbody">
          <span class="lb-tv-photo" aria-hidden="true">{emojiFor(item.imageHint)}</span>
          <div class="min-w-0 flex-1">
            <p class="lb-tv-eyebrow">{item.category}</p>
            <h2 class="lb-tv-name">{item.name}</h2>
            <p class="lb-tv-desc">{item.description}</p>
            {#if characteristics.length > 0}
              <div class="lb-tv-clues">
                {#each characteristics as c}
                  <span class="chip"><span class="text-app-muted">{c.label}</span> <b class="text-app-primary">{c.value}</b></span>
                {/each}
              </div>
            {/if}
          </div>
          <div class="lb-tv-price">
            <p class="lb-tv-eyebrow muted">Asking price</p>
            <p class="lb-tv-asking">{formatPrice(askingPrice)}</p>
            <p class="lb-tv-faint">or best offer</p>
          </div>
        </div>
        <!-- Flavour: left out on short screens. -->
        <footer class="lb-tv-seller">
          <IconTile name="seller" size="5vh" />
          <div>
            <p class="font-semibold text-app-secondary">{fakeSellerName(item.imageHint)}</p>
            <p class="lb-tv-faint">Member since yesterday · {fakeReviewCount(item.imageHint)} reviews · {fakeLocation(item.imageHint)}</p>
          </div>
        </footer>
      </article>

      <div class="lb-tv-bidrow">
        <p class="lb-tv-clock" class:urgent={biddingUrgent} role="timer" data-testid="lb-tv-timer">{Math.ceil(biddingLeftMs / 1000)}</p>
        <div class="min-w-0 flex-1">
          <p class="lb-tv-prompt">Place your lowball offers on your phones!</p>
          <div class="lb-tv-timebar" aria-hidden="true"><span class:urgent={biddingUrgent} style="transform: scaleX({biddingShare})"></span></div>
          {#if totalBidders > 0}
            <p class="lb-tv-faint mt-[0.6vh]">{bidsIn} / {totalBidders} offers in</p>
          {/if}
        </div>
      </div>
    </section>

  {:else if subPhase === "reveal" && reveal}
    <section class="lb-tv-reveal" data-testid="lb-tv-reveal">
      <header class="lb-tv-reveal-head">
        <span class="lb-tv-photo sm" aria-hidden="true">{emojiFor(reveal.item.imageHint)}</span>
        <div class="min-w-0">
          <h1 class="lb-tv-display">The offers are in!</h1>
          <p class="lb-tv-sub">{reveal.item.name} · asking {formatPrice(reveal.askingPrice)}</p>
        </div>
      </header>

      <div class="lb-tv-stage" bind:clientWidth={stageW}>
        <!-- The seller's minimum rides in on top of the line. -->
        <div class="lb-tv-marker-row">
          {#if reserveShown}
            <div class="lb-tv-marker" style="--rx: {reservePct}%" data-testid="lb-tv-reserve">
              <span class="lb-tv-marker-label {markerAlign}">Seller's minimum {formatPrice(reveal.reserve)}</span>
            </div>
          {/if}
        </div>

        <div class="lb-tv-lanes" style="height: {lanesH}px">
          {#if reserveShown}
            <div class="lb-tv-zone" style="width: {reservePct}%" aria-hidden="true"></div>
            <div class="lb-tv-marker-line" style="--rx: {reservePct}%" aria-hidden="true"></div>
          {/if}
          <svg class="lb-tv-stems" width={stageW} height={lanesH} aria-hidden="true">
            {#each placed as tag (tag.playerId)}
              {#if (bidOrder.get(tag.playerId) ?? 0) < shownCount}
                <line
                  x1={tag.left + tagW / 2}
                  y1={lanesH - stemGap - tag.lane * laneH}
                  x2={tag.x}
                  y2={lanesH}
                  class="lb-tv-stem"
                  class:rejected={verdictShown && tag.amount < reveal.reserve}
                />
                <circle cx={tag.x} cy={lanesH - 2} r="4" class="lb-tv-stem-dot" />
              {/if}
            {/each}
          </svg>
          {#each placed as tag (tag.playerId)}
            {#if (bidOrder.get(tag.playerId) ?? 0) < shownCount}
              {@const bid = reveal.bids[bidOrder.get(tag.playerId) ?? 0]}
              <div
                class="lb-tv-tag"
                class:rejected={verdictShown && tag.amount < reveal.reserve}
                class:winner={verdictShown && tag.playerId === revealWinnerId}
                style="left: {tag.left}px; bottom: {stemGap + tag.lane * laneH}px; width: {tagW}px; height: {laneH - 8}px"
                data-testid="lb-tv-tag"
              >
                <PlayerIcon player={state.players.get(tag.playerId)} size={tagIcon} />
                <span class="min-w-0 flex-1">
                  <span class="lb-tv-tag-price">{formatPrice(tag.amount)}</span>
                  <span class="lb-tv-tag-name">{bid?.playerName ?? ""}</span>
                </span>
                {#if verdictShown && tag.playerId === revealWinnerId}
                  <span class="lb-tv-tag-crown"><Icon name="crown" /></span>
                {/if}
              </div>
            {/if}
          {/each}
        </div>

        <div class="lb-tv-axis" aria-hidden="true">
          {#if reserveShown}<span class="lb-tv-axis-zone" style="width: {reservePct}%"></span>{/if}
        </div>
        <div class="lb-tv-ticks" aria-hidden="true">
          <span>$0</span>
          <span>{formatPrice(reveal.askingPrice / 2)}</span>
          <span>Asking {formatPrice(reveal.askingPrice)}</span>
        </div>
      </div>

      <p class="lb-tv-caption" aria-live="polite">
        {#if reveal.bids.length === 0}
          No offers this round — the seller keeps the junk.
        {:else if !reserveShown}
          {shownCount < reveal.bids.length ? "The offers are landing…" : "Where's the seller's minimum?"}
        {:else if !verdictShown}
          Anything left of the line gets rejected…
        {:else if revealWinner}
          <span class="lb-tv-caption-win animate-pop-in">
            <Icon name="crown" /> Best deal: <b>{revealWinner.playerName}</b> at {formatPrice(revealWinner.amount)}
          </span>
        {:else}
          <span class="lb-tv-bad-text animate-shake">Every offer was too low — no sale!</span>
        {/if}
      </p>
    </section>

  {:else if subPhase === "results" && results}
    <section class="lb-tv-results" data-testid="lb-tv-results">
      <h1 class="lb-tv-display text-center">Round results</h1>
      <div class="lb-tv-two">
        <div class="lb-tv-left">
          <article class="lb-tv-itemcard panel">
            <span class="lb-tv-photo sm" aria-hidden="true">{emojiFor(results.item.imageHint)}</span>
            <div class="min-w-0 flex-1">
              <p class="lb-tv-itemname">{results.item.name}</p>
              <p class="lb-tv-faint">
                Asking <b class="text-app-primary">{formatPrice(results.item.askingPrice)}</b> ·
                Minimum <b class="lb-tv-gold-text">{formatPrice(results.reserve)}</b>
              </p>
            </div>
          </article>

          {#if resultWinner}
            <div class="lb-tv-winner panel animate-pop-in" data-testid="lb-tv-winner">
              <span class="lb-tv-sold" aria-hidden="true">Sold!</span>
              <p class="lb-tv-eyebrow">Best deal</p>
              <PlayerIcon player={state.players.get(resultWinner.playerId)} size={winnerIcon} />
              <p class="lb-tv-winner-name">{resultWinner.playerName}</p>
              <p class="lb-tv-sub">Snagged it for <b class="text-app-primary">{formatPrice(resultWinner.amount)}</b></p>
              <p class="lb-tv-faint">saved {formatPrice(Math.max(0, results.item.askingPrice - resultWinner.amount))} off asking</p>
            </div>
          {:else}
            <div class="lb-tv-winner panel nosale animate-pop-in" data-testid="lb-tv-nosale">
              <span class="lb-tv-sold nosale" aria-hidden="true">No sale</span>
              <p class="lb-tv-sub">{results.rankings.length === 0 ? "Nobody made an offer." : "Every offer was below the seller's minimum."}</p>
            </div>
          {/if}
        </div>

        <div class="lb-tv-list panel">
          <p class="lb-tv-eyebrow muted text-center">All offers</p>
          {#each acceptedShown as r, i (r.playerId)}
            <div class="lb-tv-row" class:winner={r.rank === 1} style="animation-delay: {i * 50}ms">
              <span class="lb-tv-rank">#{r.rank}</span>
              <PlayerIcon player={state.players.get(r.playerId)} size={resultIcon} />
              <span class="lb-tv-row-name">{r.playerName}</span>
              <span class="lb-tv-row-amount">{formatPrice(r.amount)}</span>
              <span class="lb-tv-row-bonus">
                {#each classicPointsBreakdown(r).filter((l) => l.kind !== "base") as line}
                  <!-- Icon + points only: a full label would squeeze the name on 4:3. -->
                  <span class="chip lb-tv-bonus" title={line.label} aria-label={`${line.label} +${line.points}`}>
                    <span class="chip-icon"><Icon name={line.kind === "shave" ? "target" : "crown"} /></span>+{line.points}
                  </span>
                {/each}
              </span>
              <span class="lb-tv-row-pts">+{r.pointsEarned}</span>
            </div>
          {/each}
          {#if results.rankings.length > 0}
            <div class="lb-tv-reserve-line" style="animation-delay: {acceptedShown.length * 50}ms">
              <span>Seller's minimum {formatPrice(results.reserve)}</span>
            </div>
          {/if}
          {#each rejectedShown as r, i (r.playerId)}
            <div class="lb-tv-row rejected" style="animation-delay: {(acceptedShown.length + 1 + i) * 50}ms">
              <span class="lb-tv-rank"><Icon name="close" label="Rejected" /></span>
              <PlayerIcon player={state.players.get(r.playerId)} size={resultIcon} />
              <span class="lb-tv-row-name">{r.playerName}</span>
              <span class="lb-tv-row-amount">{formatPrice(r.amount)}</span>
              <span class="lb-tv-row-bonus"></span>
              <span class="lb-tv-row-pts zero">+0</span>
            </div>
          {/each}
          {#if bidsHidden > 0}
            <p class="lb-tv-faint text-center">+{bidsHidden} more</p>
          {/if}
          {#if results.rankings.length === 0}
            <p class="lb-tv-sub text-center">No offers this round.</p>
          {/if}
        </div>
      </div>
    </section>
    {#if resultWinner && !state.isPracticeRound}<Confetti count={80} />{/if}

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- FUNNY MESSAGES                                                  -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "fm_browsing"}
    <section class="lb-tv-fm-browse" data-testid="lb-tv-fm-browse">
      <header class="lb-tv-headrow">
        <div class="min-w-0">
          <h1 class="lb-tv-display">Pick a listing, message the seller</h1>
          <p class="lb-tv-sub">Funniest lowball message wins the vote.</p>
        </div>
        <p class="lb-tv-clock" class:urgent={fmUrgent} role="timer" data-testid="lb-tv-fm-timer">{Math.ceil(fmLeftMs / 1000)}</p>
      </header>

      <div class="lb-tv-browse-main">
        <div class="lb-tv-grid16">
          {#each fmItems as fmItem}
            <div class="lb-tv-tile">
              <span class="lb-tv-tile-photo" aria-hidden="true">{emojiFor(fmItem.imageHint)}</span>
              <span class="lb-tv-tile-name">{fmItem.name}</span>
              <span class="lb-tv-tile-price">{formatPrice(fmItem.askingPrice)}</span>
            </div>
          {/each}
        </div>

        <aside class="lb-tv-statuses panel">
          <p class="lb-tv-eyebrow muted text-center">Buyers</p>
          <div class="lb-tv-avatars" style="grid-template-columns: repeat({statusCols}, minmax(0, 1fr))">
            {#each fmStatusList as ps (ps.playerId)}
              <div class="lb-tv-avatar {ps.status}" title={ps.playerName}>
                <span class="lb-tv-ring">
                  <PlayerIcon player={state.players.get(ps.playerId)} size={statusIcon} />
                  {#if ps.status === "submitted"}
                    <span class="lb-tv-check"><Icon name="check" /></span>
                  {:else if ps.status === "writing"}
                    <span class="lb-tv-pencil"><Icon name="pencil" /></span>
                  {/if}
                </span>
                <span class="lb-tv-avatar-name">{ps.playerName}</span>
              </div>
            {/each}
          </div>
          {#if fmTotalWriters > 0}
            <div class="lb-tv-sentbar">
              <div class="flex justify-between"><span>Sent</span><span>{fmWrittenIn} / {fmTotalWriters}</span></div>
              <div class="lb-tv-timebar"><span style="transform: scaleX({Math.min(1, fmWrittenIn / fmTotalWriters)})"></span></div>
            </div>
          {/if}
        </aside>
      </div>

      <div class="lb-tv-timebar wide" aria-hidden="true"><span class:urgent={fmUrgent} style="transform: scaleX({fmShare})"></span></div>
      {#if fmRushed}
        <p class="lb-tv-rush" data-testid="lb-tv-fm-rush"><Icon name="bolt" /> Most messages are in — {Math.ceil(fmLeftMs / 1000)} seconds for the rest!</p>
      {/if}
    </section>

  {:else if subPhase === "fm_reveal" && fmReveal}
    {#key fmReveal.index}
      <section class="lb-tv-fm-reveal" data-testid="lb-tv-fm-reveal">
        <p class="lb-tv-eyebrow muted text-center">Message {fmReveal.index + 1} of {fmReveal.total}</p>
        <div class="lb-tv-dm">
          <article class="lb-tv-ad panel lb-tv-slide-up">
            <header class="lb-tv-adbar">
              <span class="lb-tv-brand"><Icon name="mark-lowball-marketplace" /> Lowball Marketplace</span>
              <span class="ml-auto text-app-faint">{fakeTimeAgo(fmReveal.item.imageHint)}</span>
            </header>
            <div class="lb-tv-adbody">
              <span class="lb-tv-photo" aria-hidden="true">
                {emojiFor(fmReveal.item.imageHint)}
                <span class="lb-tv-views"><Icon name="eye" /> {fakeViews(fmReveal.item.imageHint)}</span>
              </span>
              <div class="min-w-0 flex-1">
                <p class="lb-tv-eyebrow">{fmReveal.item.category}</p>
                <h2 class="lb-tv-name">{fmReveal.item.name}</h2>
                <p class="lb-tv-asking sm">{formatPrice(fmReveal.item.askingPrice)}</p>
                <p class="lb-tv-faint">or best offer · {fakeSaves(fmReveal.item.imageHint)} saves</p>
                <p class="lb-tv-desc clamp">{fmReveal.item.description}</p>
              </div>
            </div>
            <div class="lb-tv-facts">
              <div><p>Condition</p><b>{fakeCondition(fmReveal.item.imageHint)}</b></div>
              <div><p>Shipping</p><b>{fakeShipping(fmReveal.item.imageHint)}</b></div>
              <div><p>Location</p><b>{fakeLocation(fmReveal.item.imageHint)}</b></div>
            </div>
            <footer class="lb-tv-seller">
              <IconTile name="seller" size="5vh" />
              <div class="min-w-0">
                <p class="font-semibold text-app-secondary">{fakeSellerName(fmReveal.item.imageHint)}</p>
                <p class="lb-tv-stars" aria-label={`${fakeStars(fmReveal.item.imageHint)} out of 5 stars`}>
                  {#each [1, 2, 3, 4, 5] as s}<span class:dim={s > fakeStars(fmReveal.item.imageHint)}><Icon name="star" /></span>{/each}
                  <span class="lb-tv-faint ml-[0.5vh]">({fakeReviewCount(fmReveal.item.imageHint)} reviews)</span>
                </p>
              </div>
            </footer>
          </article>

          <div class="lb-tv-thread panel">
            <p class="lb-tv-thread-head">
              <span class="lb-tv-buyer">#{fmReveal.buyerNo}</span>
              <span class="min-w-0 truncate">Message from <b>Buyer #{fmReveal.buyerNo}</b></span>
              {#if fmReactTotal > 0}
                {#key fmReactTotal}
                  <span class="lb-tv-tally" data-testid="lb-tv-fm-react-tally" aria-label={`${fmReactTotal} reactions`}>
                    <Icon name="party" /> {fmReactTotal}
                  </span>
                {/key}
              {/if}
            </p>
            <div class="lb-tv-thread-body" aria-live="polite">
              <!-- P5: reactions float up over the message (anonymous, pooled). -->
              <div class="lb-tv-floats">
                <LowballReactionFloats
                  bind:this={tvFloats}
                  slots={18}
                  rise="18vh"
                  size="2.5vh"
                  lifeMs={1_200}
                  band={[0.3, 0.9]}
                  testid="lb-tv-fm-floats"
                />
              </div>
              {#if !fmMessageShown && fmTypingShown}
                <div class="lb-tv-bubble typing lb-tv-bubble-in">
                  <span class="dots-loader" aria-label={`Buyer #${fmReveal.buyerNo} is typing`}><span></span><span></span><span></span></span>
                </div>
                <p class="lb-tv-faint">Buyer #{fmReveal.buyerNo} is typing…</p>
              {/if}
              {#if fmMessageShown}
                <p class="lb-tv-bubble lb-tv-bubble-in" class:long={fmLongMessage} data-testid="lb-tv-fm-message">{fmReveal.message}</p>
              {/if}
              {#if fmReplyShown}
                <p class="lb-tv-reply lb-tv-bubble-in">
                  <IconTile name="seller" size="3.6vh" />
                  <span>“{sellerReply(fmReveal.message)}”</span>
                  <span class="lb-tv-seen"><Icon name="check" /> Seen</span>
                </p>
              {/if}
            </div>
          </div>
        </div>
      </section>
    {/key}

  {:else if subPhase === "fm_voting"}
    <section class="lb-tv-fm-vote" data-testid="lb-tv-fm-vote">
      <header class="lb-tv-headrow">
        <div class="min-w-0">
          <h1 class="lb-tv-display">Vote for the funniest!</h1>
          <p class="lb-tv-sub">On your phones · anonymous until the results</p>
        </div>
        <div class="lb-tv-votebox">
          <p class="lb-tv-clock sm" class:urgent={fmVotingLeftMs > 0 && fmVotingLeftMs < 5000} role="timer">{Math.ceil(fmVotingLeftMs / 1000)}</p>
          {#if fmTotalVoters > 0}
            <div class="lb-tv-sentbar">
              <div class="flex justify-between"><span>Votes</span><span>{fmVotesIn} / {fmTotalVoters}</span></div>
              <div class="lb-tv-timebar"><span style="transform: scaleX({Math.min(1, fmVotesIn / fmTotalVoters)})"></span></div>
            </div>
          {/if}
        </div>
      </header>

      <div
        class="lb-tv-ballot rows-{grid.rows}"
        style="grid-template-columns: repeat({grid.cols}, minmax(0, 1fr)); grid-template-rows: repeat({grid.rows}, minmax(0, 1fr));"
      >
        {#each fmBallot as entry, i (entry.playerId)}
          <div class="lb-tv-card panel animate-pop-in" style="animation-delay: {i * 60}ms">
            <p class="lb-tv-card-head">
              <span class="lb-tv-buyer sm">#{entry.buyerNo}</span>
              <span class="lb-tv-card-emoji" aria-hidden="true">{emojiFor(entry.item.imageHint)}</span>
              <span class="lb-tv-card-item">{entry.item.name}</span>
            </p>
            <p class="lb-tv-card-msg">{entry.message}</p>
          </div>
        {/each}
      </div>
    </section>

  {:else if subPhase === "fm_results" && fmResults}
    <section class="lb-tv-fm-results" data-testid="lb-tv-fm-results">
      <h1 class="lb-tv-display text-center">
        {#if fmWinnerEntries.length > 1}<Icon name="tie" /> It's a tie!
        {:else if fmWinnerEntries.length === 1}<Icon name="trophy" /> Funniest message
        {:else if fmSkipCopy}{fmSkipCopy.title}
        {:else}Round results{/if}
      </h1>

      <div class="lb-tv-two">
        <div class="lb-tv-left">
          {#if fmWinnerEntries.length > 0 && fmWinnerEntries.length <= 2}
            {#each fmWinnerEntries as w (w.playerId)}
              <div class="lb-tv-fm-winner panel animate-pop-in" data-testid="lb-tv-fm-winner">
                {#if fmCrowdIds.includes(w.playerId)}
                  <span class="lb-tv-crowd-badge" data-testid="lb-tv-fm-crowd-badge">
                    <Icon name="party" /> Crowd favourite · {w.reactions}
                  </span>
                {/if}
                <div class="flex items-center gap-[1.6vh]">
                  <PlayerIcon player={state.players.get(w.playerId)} size={winnerIcon} />
                  <div class="min-w-0 text-left">
                    <p class="lb-tv-winner-name">{w.playerName}</p>
                    <p class="lb-tv-faint">was Buyer #{w.buyerNo} · {w.voteCount} vote{w.voteCount === 1 ? "" : "s"} · +{w.points}</p>
                  </div>
                </div>
                <p class="lb-tv-quote" class:small={fmWinnerEntries.length > 1}>“{w.message}”</p>
                <p class="lb-tv-faint">Re: {w.itemName}</p>
              </div>
            {/each}
          {:else if fmWinnerEntries.length > 2}
            <div class="lb-tv-fm-winner panel animate-pop-in" data-testid="lb-tv-fm-winner">
              <p class="lb-tv-sub">{fmWinnerEntries.length} buyers tied with {fmWinnerEntries[0]?.voteCount} vote{fmWinnerEntries[0]?.voteCount === 1 ? "" : "s"} — each gets the bonus</p>
              <div class="lb-tv-tied">
                {#each fmWinnerEntries.slice(0, 6) as w (w.playerId)}
                  <span class="lb-tv-tied-one"><PlayerIcon player={state.players.get(w.playerId)} size={resultIcon} /> {w.playerName}</span>
                {/each}
                {#if fmWinnerEntries.length > 6}<span class="lb-tv-faint">+{fmWinnerEntries.length - 6} more</span>{/if}
              </div>
            </div>
          {:else if fmSkipCopy}
            <div class="lb-tv-fm-winner panel" data-testid="lb-tv-fm-skipped">
              <IconTile name="team" size="11vh" />
              <p class="lb-tv-sub">{fmSkipCopy.detail}</p>
            </div>
          {:else}
            <div class="lb-tv-fm-winner panel">
              <IconTile name="vote" size="11vh" />
              <p class="lb-tv-sub">No votes landed this round — everyone keeps their participation points.</p>
            </div>
          {/if}

          {#if fmShowCrowdCard}
            {@const first = fmCrowdOnly[0]}
            <div class="lb-tv-crowd panel animate-pop-in" data-testid="lb-tv-fm-crowd">
              <IconTile name="party" size="6.5vh" />
              <div class="min-w-0 flex-1 text-left">
                <p class="lb-tv-eyebrow lb-tv-crowd-eyebrow">Crowd favourite{fmCrowdOnly.length > 1 ? "s" : ""} · no points</p>
                <p class="lb-tv-crowd-name">
                  {#each fmCrowdOnly.slice(0, 2) as c, i (c.playerId)}{i > 0 ? " & " : ""}{c.playerName} <span class="lb-tv-faint">(#{c.buyerNo})</span>{/each}{#if fmCrowdOnly.length > 2}<span class="lb-tv-faint"> +{fmCrowdOnly.length - 2} more</span>{/if}
                </p>
                {#if fmCrowdOnly.length === 1 && first}
                  <p class="lb-tv-crowd-quote">“{first.message}”</p>
                {/if}
                {#if first}
                  <p class="lb-tv-faint">{first.reactions} reaction{first.reactions === 1 ? "" : "s"}{fmCrowdOnly.length > 1 ? " each" : ` · ${reactionSummary(first.reactionCounts)}`}</p>
                {/if}
              </div>
            </div>
          {/if}
        </div>

        {#if fmResults.entries.length > 0}
          <div class="lb-tv-list panel">
            <p class="lb-tv-eyebrow muted text-center">Unmasked</p>
            {#each fmResults.entries.slice(0, FM_SHOWN) as entry, i (entry.playerId)}
              {@const isWinner = fmResults.winners.includes(entry.playerId)}
              <div class="lb-tv-msgrow" class:winner={isWinner} style="animation-delay: {i * 70}ms">
                <div class="lb-tv-msgrow-top">
                  <span class="lb-tv-buyer sm">#{entry.buyerNo}</span>
                  <span class="lb-tv-unmask" style="animation-delay: {400 + i * 180}ms">
                    <PlayerIcon player={state.players.get(entry.playerId)} size={fmListIcon} />
                    <b>{entry.playerName}</b>
                  </span>
                  {#if isWinner}<Icon name="crown" label="Funniest" />{/if}
                  {#if entry.reactions > 0}
                    <span
                      class="ml-auto lb-tv-reacts"
                      class:crowd={fmCrowdIds.includes(entry.playerId)}
                      aria-label={`${entry.reactions} reactions${fmCrowdIds.includes(entry.playerId) ? ", crowd favourite" : ""}`}
                    ><Icon name="party" /> {entry.reactions}</span>
                  {/if}
                  <span class="lb-tv-faint" class:ml-auto={entry.reactions <= 0}>{entry.voteCount} vote{entry.voteCount === 1 ? "" : "s"}</span>
                  <span class="lb-tv-row-pts">+{entry.points}</span>
                </div>
                <p class="lb-tv-msgrow-text"><span class="text-game-accent">{entry.itemName}:</span> “{entry.message}”</p>
              </div>
            {/each}
            {#if fmResults.entries.length > FM_SHOWN}
              <p class="lb-tv-faint text-center">+{fmResults.entries.length - FM_SHOWN} more</p>
            {/if}
          </div>
        {/if}
      </div>
    </section>
    {#if fmWinnerEntries.length > 0 && !state.isPracticeRound}<Confetti count={80} />{/if}
  {/if}
</div>

<style>
  /* L: every class and keyframe here is component-scoped (lb-tv-*); nothing
     redefines the design system's global animation classes any more. */
  .lb-tv {
    --game-accent: #7ee07e;
    --game-accent-strong: #16a34a;
    --lb-good: #7ee07e;
    --lb-bad: #ff9aa5;
    --lb-gold: #ffd84d;
    --lb-gold-text: #ffd84d;
    --lb-zone: rgba(255, 92, 120, 0.16);
    --lb-zone-strong: rgba(255, 92, 120, 0.75);
    --lb-crowd: var(--pop-pink);
    flex: 1;
    min-height: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2.2vh;
    padding: 2.5vh 4vw;
    overflow: hidden;
  }
  :global(.light) .lb-tv {
    --game-accent: #15803d;
    --game-accent-strong: #166534;
    --lb-good: #15803d;
    --lb-bad: #b91c1c;
    --lb-gold-text: #8a5a00;
    --lb-zone: rgba(220, 38, 38, 0.1);
    --lb-zone-strong: rgba(220, 38, 38, 0.6);
    --lb-crowd: #be185d;
  }

  .lb-tv-label {
    display: flex;
    align-items: center;
    gap: 1.4vh;
    font-size: clamp(0.8rem, 1.9vh, 1.25rem);
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .lb-tv-brand { display: inline-flex; align-items: center; gap: 0.6vh; color: var(--game-accent); }
  .lb-tv-center { display: flex; flex-direction: column; align-items: center; gap: 2vh; text-align: center; }
  .lb-tv-display {
    font-family: var(--font-display);
    font-size: clamp(2rem, 6vh, 4.5rem);
    line-height: 0.95;
    letter-spacing: 0.03em;
    color: var(--text-primary);
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 1.2vh;
  }
  .lb-tv-sub { font-size: clamp(0.95rem, 2.5vh, 1.8rem); color: var(--text-secondary); }
  .lb-tv-faint { font-size: clamp(0.75rem, 1.8vh, 1.3rem); color: var(--text-faint); }
  .lb-tv-eyebrow {
    font-size: clamp(0.7rem, 1.7vh, 1.2rem);
    font-weight: 800;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--game-accent);
  }
  .lb-tv-eyebrow.muted { color: var(--text-muted); }
  .lb-tv-gold-text { color: var(--lb-gold-text); }
  .lb-tv-bad-text { color: var(--lb-bad); display: inline-block; }

  /* ── Listing ad ───────────────────────────────────────────────── */
  .lb-tv-listing { width: min(68rem, 92vw); display: flex; flex-direction: column; gap: 2.4vh; }
  .lb-tv-ad { overflow: hidden; padding: 0; }
  .lb-tv-adbar {
    display: flex;
    align-items: center;
    gap: 1.2vh;
    padding: 1.3vh 2.4vh;
    font-size: clamp(0.75rem, 1.8vh, 1.25rem);
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    background: color-mix(in srgb, var(--game-accent) 12%, transparent);
    border-bottom: 1px solid color-mix(in srgb, var(--game-accent) 35%, var(--border-default));
  }
  .lb-tv-adbody { display: flex; align-items: flex-start; gap: 3vh; padding: 2.6vh 3vh; }
  .lb-tv-photo {
    position: relative;
    flex: none;
    display: grid;
    place-items: center;
    width: 24vh;
    height: 24vh;
    border-radius: 2vh;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-size: 14vh;
    line-height: 1;
  }
  .lb-tv-photo.sm { width: 9vh; height: 9vh; font-size: 5.5vh; border-radius: 1.4vh; }
  .lb-tv-views {
    position: absolute;
    top: 1vh;
    right: 1vh;
    display: inline-flex;
    align-items: center;
    gap: 0.4vh;
    padding: 0.2vh 0.9vh;
    border-radius: 9999px;
    font-size: 1.5vh;
    font-weight: 700;
    color: var(--text-secondary);
    background: var(--bg-overlay);
  }
  .lb-tv-name { font-size: clamp(1.4rem, 4.4vh, 3.2rem); font-weight: 900; line-height: 1.08; color: var(--text-primary); }
  .lb-tv-desc { margin-top: 0.8vh; font-size: clamp(0.9rem, 2.3vh, 1.6rem); line-height: 1.35; color: var(--text-secondary); }
  .lb-tv-desc.clamp { display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .lb-tv-clues { display: flex; flex-wrap: wrap; gap: 0.9vh; margin-top: 1.6vh; }
  .lb-tv-clues .chip { font-size: clamp(0.75rem, 1.9vh, 1.3rem); padding: 0.5vh 1.3vh; }
  .lb-tv-price { flex: none; text-align: right; }
  .lb-tv-asking { font-family: var(--font-display); font-size: clamp(2.4rem, 8vh, 6rem); line-height: 1; color: var(--game-accent); }
  .lb-tv-asking.sm { font-size: clamp(1.8rem, 5vh, 3.8rem); margin-top: 0.6vh; }
  .lb-tv-seller {
    display: flex;
    align-items: center;
    gap: 1.6vh;
    padding: 1.6vh 3vh;
    border-top: 1px solid var(--border-default);
    font-size: clamp(0.8rem, 1.9vh, 1.3rem);
  }
  @media (max-height: 600px) { .lb-tv-listing .lb-tv-seller { display: none; } }
  .lb-tv-seller-avatar {
    flex: none;
    display: grid;
    place-items: center;
    width: 5vh;
    height: 5vh;
    border-radius: 9999px;
    font-weight: 900;
    font-size: 2.2vh;
    color: var(--text-secondary);
    background: var(--bg-surface-dim);
    border: 1px solid var(--border-default);
  }
  .lb-tv-seller-avatar.sm { width: 3.6vh; height: 3.6vh; font-size: 1.6vh; }
  .lb-tv-stars { display: flex; align-items: center; gap: 0.2vh; font-size: 2vh; }
  .lb-tv-stars .dim { opacity: 0.3; filter: grayscale(1); }

  /* ── Clock + progress ─────────────────────────────────────────── */
  .lb-tv-bidrow { display: flex; align-items: center; gap: 3vh; }
  .lb-tv-clock {
    flex: none;
    min-width: 2ch;
    font-family: var(--font-display);
    font-size: clamp(2.6rem, 10vh, 7rem);
    line-height: 1;
    text-align: center;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }
  .lb-tv-clock.sm { font-size: clamp(2rem, 7vh, 5rem); }
  .lb-tv-clock.urgent { color: var(--pop-orange); animation: lb-tv-pulse 0.8s ease-in-out infinite; }
  :global(.light) .lb-tv-clock.urgent { color: #c2410c; }
  .lb-tv-prompt { font-size: clamp(1rem, 2.9vh, 2rem); font-weight: 700; color: var(--text-secondary); }
  .lb-tv-timebar {
    height: 1.1vh;
    margin-top: 1vh;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .lb-tv-timebar.wide { width: min(68rem, 92vw); margin-top: 0; }
  .lb-tv-timebar span {
    display: block;
    height: 100%;
    background: var(--game-accent-strong);
    transform-origin: left;
    transition: transform 150ms linear;
  }
  .lb-tv-timebar span.urgent { background: var(--pop-orange); }

  /* ── Reveal: the price line (P1) ──────────────────────────────── */
  .lb-tv-reveal { width: min(76rem, 92vw); display: flex; flex-direction: column; align-items: center; gap: 2vh; }
  .lb-tv-reveal-head { display: flex; align-items: center; gap: 2vh; align-self: flex-start; }
  .lb-tv-reveal-head .lb-tv-display { justify-content: flex-start; }
  .lb-tv-stage { position: relative; width: 100%; }
  .lb-tv-marker-row { position: relative; height: 4.6vh; }
  .lb-tv-marker {
    position: absolute;
    inset: 0;
    transform: translateX(var(--rx));
    animation: lb-tv-ride 900ms cubic-bezier(0.25, 0.8, 0.3, 1) both;
  }
  .lb-tv-marker-label {
    position: absolute;
    bottom: 0.4vh;
    left: 0;
    white-space: nowrap;
    padding: 0.5vh 1.4vh;
    border-radius: 9999px;
    font-size: clamp(0.8rem, 2.1vh, 1.5rem);
    font-weight: 900;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #2a1f05;
    background: var(--lb-gold);
    box-shadow: 0 0.6vh 1.6vh -0.6vh rgba(0, 0, 0, 0.5);
  }
  .lb-tv-marker-label.center { transform: translateX(-50%); }
  .lb-tv-marker-label.end { transform: translateX(-100%); }
  .lb-tv-lanes { position: relative; width: 100%; }
  .lb-tv-zone {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    background: var(--lb-zone);
    transform-origin: left;
    animation: lb-tv-sweep 900ms cubic-bezier(0.25, 0.8, 0.3, 1) both;
  }
  .lb-tv-marker-line {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 100%;
    pointer-events: none;
    transform: translateX(var(--rx));
    animation: lb-tv-ride 900ms cubic-bezier(0.25, 0.8, 0.3, 1) both;
  }
  .lb-tv-marker-line::before {
    content: "";
    position: absolute;
    left: -2px;
    top: -0.4vh;
    bottom: 0;
    width: 4px;
    border-radius: 2px;
    background: var(--lb-gold);
  }
  .lb-tv-stems { position: absolute; inset: 0; overflow: visible; }
  .lb-tv-stem {
    stroke: var(--text-faint);
    stroke-width: 2;
    stroke-dasharray: 3 4;
    opacity: 0.55;
    transition: opacity 300ms ease;
  }
  .lb-tv-stem.rejected { opacity: 0.2; }
  .lb-tv-stem-dot { fill: var(--text-secondary); }
  .lb-tv-tag {
    position: absolute;
    display: flex;
    align-items: center;
    gap: 0.8vh;
    padding: 0 1vh;
    border-radius: 1.2vh;
    background: var(--bg-surface);
    border: 2px solid var(--border-strong);
    box-shadow: 0 0.8vh 1.8vh -1vh rgba(0, 0, 0, 0.55);
    animation: lb-tv-drop 300ms cubic-bezier(0.2, 0.9, 0.3, 1.35) backwards;
    transition: opacity 400ms ease, border-color 300ms ease;
  }
  .lb-tv-tag-price { display: block; font-size: clamp(0.85rem, 2.5vh, 1.8rem); font-weight: 900; line-height: 1.05; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .lb-tv-tag-name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: clamp(0.65rem, 1.6vh, 1.1rem); font-weight: 700; color: var(--text-muted); }
  /* Entrance animations fill backwards only, so these end states stick. */
  .lb-tv-tag.rejected {
    opacity: 0.35;
    translate: 0 1vh;
    animation: lb-tv-drop 300ms cubic-bezier(0.2, 0.9, 0.3, 1.35) backwards, lb-tv-reject 600ms ease-in-out;
  }
  .lb-tv-tag.winner {
    z-index: 2;
    border-color: var(--lb-gold);
    animation: lb-tv-drop 300ms cubic-bezier(0.2, 0.9, 0.3, 1.35) backwards, lb-tv-win 520ms 200ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .lb-tv-tag.winner::after {
    content: "";
    position: absolute;
    inset: -0.9vh;
    border-radius: 1.8vh;
    box-shadow: 0 0 0 0.5vh color-mix(in srgb, var(--pop-lime) 70%, transparent), 0 0 3vh 0.6vh color-mix(in srgb, var(--pop-lime) 45%, transparent);
    pointer-events: none;
    animation: lb-tv-fade 500ms 300ms ease-out both;
  }
  .lb-tv-tag-crown {
    position: absolute;
    top: -2.6vh;
    left: 50%;
    font-size: 3.4vh;
    translate: -50% 0;
    animation: lb-tv-pop 360ms 260ms ease-out both;
  }
  .lb-tv-axis {
    position: relative;
    height: 1.8vh;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--game-accent) 30%, var(--bg-surface-dim));
    overflow: hidden;
  }
  .lb-tv-axis-zone {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    background: var(--lb-zone-strong);
    transform-origin: left;
    animation: lb-tv-sweep 900ms cubic-bezier(0.25, 0.8, 0.3, 1) both;
  }
  .lb-tv-ticks {
    display: flex;
    justify-content: space-between;
    margin-top: 0.8vh;
    font-size: clamp(0.75rem, 1.9vh, 1.3rem);
    font-weight: 700;
    color: var(--text-muted);
  }
  .lb-tv-caption { min-height: 4.5vh; font-size: clamp(1rem, 3vh, 2.2rem); font-weight: 700; color: var(--text-secondary); text-align: center; }
  .lb-tv-caption-win { display: inline-flex; align-items: center; gap: 1vh; }
  .lb-tv-caption-win b { color: var(--text-primary); }

  /* ── Results (P4) ─────────────────────────────────────────────── */
  .lb-tv-results, .lb-tv-fm-results { width: min(76rem, 92vw); display: flex; flex-direction: column; gap: 2.2vh; }
  .lb-tv-two { display: grid; grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr); align-items: start; gap: 3vh; }
  .lb-tv-left { display: flex; flex-direction: column; gap: 2vh; }
  .lb-tv-itemcard { display: flex; align-items: center; gap: 1.8vh; padding: 1.6vh 2vh; }
  .lb-tv-itemname { font-size: clamp(1rem, 2.8vh, 2rem); font-weight: 900; line-height: 1.15; color: var(--text-primary); }
  .lb-tv-winner {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1vh;
    padding: 3vh 2vh 2.6vh;
    text-align: center;
    border: 2px solid var(--lb-gold);
  }
  .lb-tv-winner.nosale { border-color: var(--lb-bad); }
  .lb-tv-winner-name { font-size: clamp(1.4rem, 4.6vh, 3.4rem); font-weight: 900; line-height: 1.05; color: var(--text-primary); }
  .lb-tv-sold {
    position: absolute;
    top: 1.6vh;
    right: 1.6vh;
    padding: 0.3vh 1.6vh;
    border: 0.5vh solid var(--lb-gold-text);
    border-radius: 1vh;
    font-family: var(--font-display);
    font-size: clamp(1.6rem, 5.5vh, 4rem);
    line-height: 1;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--lb-gold-text);
    animation: lb-tv-stamp 340ms 250ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .lb-tv-sold.nosale { position: static; color: var(--lb-bad); border-color: var(--lb-bad); }
  .lb-tv-list { display: flex; flex-direction: column; gap: 0.8vh; padding: 1.8vh 2vh; }
  .lb-tv-row {
    display: grid;
    grid-template-columns: 4.2vh auto minmax(0, 1fr) auto auto 7vh;
    align-items: center;
    gap: 1.2vh;
    min-height: 4.4vh;
    padding: 0.4vh 1vh;
    border-radius: 1vh;
    font-size: clamp(0.85rem, 2.2vh, 1.6rem);
    animation: lb-tv-slide-x 320ms ease-out backwards;
  }
  .lb-tv-row.winner { background: color-mix(in srgb, var(--lb-gold) 14%, transparent); }
  .lb-tv-row.rejected { opacity: 0.55; }
  .lb-tv-rank { font-weight: 900; color: var(--game-accent); text-align: center; }
  .lb-tv-row-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; color: var(--text-primary); }
  .lb-tv-row-amount { font-weight: 900; font-variant-numeric: tabular-nums; color: var(--text-primary); }
  .lb-tv-row-bonus { display: flex; gap: 0.6vh; }
  .lb-tv-bonus { font-size: clamp(0.65rem, 1.6vh, 1.1rem); padding: 0.2vh 0.9vh; }
  .lb-tv-row-pts { font-weight: 900; text-align: right; color: var(--lb-good); font-variant-numeric: tabular-nums; }
  .lb-tv-row-pts.zero { color: var(--text-faint); }
  .lb-tv-reserve-line {
    display: flex;
    align-items: center;
    gap: 1vh;
    font-size: clamp(0.7rem, 1.8vh, 1.2rem);
    font-weight: 900;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--lb-gold-text);
    animation: lb-tv-slide-x 320ms ease-out backwards;
  }
  .lb-tv-reserve-line::before, .lb-tv-reserve-line::after { content: ""; flex: 1; border-top: 0.3vh dashed var(--lb-gold); }

  /* ── FM browse (P6) ───────────────────────────────────────────── */
  .lb-tv-fm-browse { width: min(80rem, 92vw); display: flex; flex-direction: column; align-items: center; gap: 1.8vh; }
  .lb-tv-headrow { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 3vh; }
  .lb-tv-headrow .lb-tv-display { justify-content: flex-start; font-size: clamp(1.8rem, 5.2vh, 4rem); }
  .lb-tv-browse-main { width: 100%; display: grid; grid-template-columns: minmax(0, 1fr) clamp(10rem, 22vw, 17rem); gap: 2.4vh; }
  .lb-tv-grid16 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); grid-auto-rows: 11vh; gap: 1.2vh; }
  .lb-tv-tile {
    min-width: 0;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-rows: 1fr 1fr;
    column-gap: 1.2vh;
    align-items: center;
    padding: 1vh 1.2vh;
    border-radius: 1.4vh;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .lb-tv-tile-photo { grid-row: span 2; font-size: 5.4vh; line-height: 1; }
  .lb-tv-tile-name { align-self: end; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: clamp(0.7rem, 1.9vh, 1.3rem); font-weight: 800; color: var(--text-primary); }
  .lb-tv-tile-price { align-self: start; font-size: clamp(0.75rem, 2.1vh, 1.5rem); font-weight: 900; color: var(--game-accent); }
  .lb-tv-statuses { display: flex; flex-direction: column; gap: 1.2vh; padding: 1.4vh; min-height: 0; }
  .lb-tv-avatars { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1vh 0.6vh; }
  .lb-tv-avatar { display: flex; flex-direction: column; align-items: center; gap: 0.4vh; min-width: 0; }
  .lb-tv-ring {
    position: relative;
    display: grid;
    place-items: center;
    padding: 0.45vh;
    border-radius: 9999px;
    border: 0.4vh solid var(--border-strong);
    transition: border-color 300ms ease;
  }
  /* P6: writing = a dashed gold ring spinning round the face (the face stays still). */
  .lb-tv-avatar.writing .lb-tv-ring { border-color: transparent; }
  .lb-tv-avatar.writing .lb-tv-ring::before {
    content: "";
    position: absolute;
    inset: -0.4vh;
    border-radius: 9999px;
    border: 0.4vh dashed var(--lb-gold);
    animation: lb-tv-spin 2.4s linear infinite;
  }
  .lb-tv-avatar.submitted .lb-tv-ring { border-color: var(--pop-lime); }
  .lb-tv-avatar.browsing .lb-tv-ring { opacity: 0.75; }
  .lb-tv-check, .lb-tv-pencil {
    position: absolute;
    right: -0.8vh;
    bottom: -0.8vh;
    font-size: 2.6vh;
    line-height: 0;
  }
  .lb-tv-check { animation: lb-tv-pop 360ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both; }
  .lb-tv-pencil { animation: lb-tv-wiggle 1.2s ease-in-out infinite; }
  .lb-tv-avatar-name { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: clamp(0.6rem, 1.4vh, 1rem); font-weight: 700; color: var(--text-muted); }
  .lb-tv-sentbar { font-size: clamp(0.7rem, 1.7vh, 1.2rem); font-weight: 700; color: var(--text-muted); }
  .lb-tv-rush {
    display: inline-flex;
    align-items: center;
    gap: 1vh;
    font-size: clamp(1rem, 2.8vh, 2rem);
    font-weight: 900;
    color: var(--pop-orange);
    animation: lb-tv-pop 360ms ease-out both;
  }
  :global(.light) .lb-tv-rush { color: #c2410c; }

  /* ── FM reveal (P5) ───────────────────────────────────────────── */
  .lb-tv-fm-reveal { width: min(80rem, 92vw); display: flex; flex-direction: column; gap: 1.6vh; }
  .lb-tv-dm { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr); gap: 2.6vh; align-items: stretch; }
  .lb-tv-dm .lb-tv-photo { width: 20vh; height: 20vh; font-size: 12vh; }
  .lb-tv-facts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1.2vh; padding: 0 3vh 2vh; }
  .lb-tv-facts div { padding: 1vh 1.2vh; border-radius: 1vh; background: var(--bg-surface-alt); }
  .lb-tv-facts p { font-size: clamp(0.6rem, 1.4vh, 1rem); font-weight: 800; letter-spacing: 0.1em; text-transform: uppercase; color: var(--text-faint); }
  .lb-tv-facts b { display: block; font-size: clamp(0.75rem, 1.9vh, 1.3rem); color: var(--text-secondary); }
  .lb-tv-thread { display: flex; flex-direction: column; padding: 0; overflow: hidden; }
  .lb-tv-thread-head {
    display: flex;
    align-items: center;
    gap: 1.2vh;
    padding: 1.4vh 2vh;
    font-size: clamp(0.9rem, 2.3vh, 1.6rem);
    color: var(--text-secondary);
    border-bottom: 1px solid var(--border-default);
  }
  .lb-tv-thread-body { position: relative; flex: 1; display: flex; flex-direction: column; align-items: flex-start; justify-content: flex-end; gap: 1.4vh; padding: 2.2vh; }
  /* P5: the float layer's baseline sits over the lower half of the bubble;
     floats rise 18vh and the panel (overflow hidden) clips them at its edge. */
  .lb-tv-floats { position: absolute; left: 0; right: 0; bottom: 6vh; height: 0; z-index: 4; }
  .lb-tv-tally {
    flex: none;
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 0.5vh;
    padding: 0.3vh 1.1vh;
    border-radius: 9999px;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: var(--lb-crowd);
    background: color-mix(in srgb, var(--pop-pink) 14%, var(--bg-surface-alt));
    animation: lb-tv-tick 220ms ease-out both;
  }
  .lb-tv-buyer {
    flex: none;
    display: grid;
    place-items: center;
    width: 5vh;
    height: 5vh;
    border-radius: 9999px;
    font-size: 2.1vh;
    font-weight: 900;
    color: #10240f;
    background: var(--game-accent);
  }
  .lb-tv-buyer.sm { width: 3.4vh; height: 3.4vh; font-size: 1.5vh; }
  .lb-tv-msgrow .lb-tv-buyer.sm { width: 2.8vh; height: 2.8vh; font-size: 1.3vh; }
  :global(.light) .lb-tv-buyer { color: #ffffff; }
  .lb-tv-bubble {
    max-width: 100%;
    padding: 1.8vh 2.2vh;
    border-radius: 2.4vh 2.4vh 2.4vh 0.6vh;
    font-size: clamp(1.1rem, 3.5vh, 2.6rem);
    font-weight: 700;
    line-height: 1.3;
    color: var(--text-primary);
    background: color-mix(in srgb, var(--game-accent) 16%, var(--bg-surface-alt));
    border: 2px solid color-mix(in srgb, var(--game-accent) 45%, var(--border-default));
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .lb-tv-bubble.long { font-size: clamp(0.95rem, 2.8vh, 2.1rem); }
  .lb-tv-bubble.typing { padding: 1.4vh 2vh 1vh; }
  .lb-tv-bubble-in { transform-origin: bottom left; animation: lb-tv-bubble 460ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both; }
  .lb-tv-reply {
    align-self: flex-end;
    display: inline-flex;
    align-items: center;
    gap: 1vh;
    padding: 1vh 1.6vh;
    border-radius: 2vh 2vh 0.6vh 2vh;
    font-size: clamp(0.85rem, 2.2vh, 1.6rem);
    font-weight: 700;
    color: var(--text-secondary);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    transform-origin: bottom right;
  }
  .lb-tv-seen { display: inline-flex; align-items: center; gap: 0.4vh; font-size: 1.6vh; color: var(--text-faint); }
  .lb-tv-slide-up { animation: lb-tv-slide-up 520ms ease-out both; }

  /* ── FM voting (G) ────────────────────────────────────────────── */
  .lb-tv-fm-vote { width: min(84rem, 94vw); display: flex; flex-direction: column; gap: 1.8vh; }
  .lb-tv-votebox { flex: none; display: flex; align-items: center; gap: 2vh; width: clamp(12rem, 26vw, 20rem); }
  .lb-tv-votebox .lb-tv-sentbar { flex: 1; }
  .lb-tv-ballot { display: grid; gap: 1.4vh; height: 56vh; }
  .lb-tv-ballot.rows-1 { height: 30vh; }
  .lb-tv-card { min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: 0.6vh; padding: 1.1vh 1.4vh; overflow: hidden; }
  .lb-tv-card-head { display: flex; align-items: center; gap: 0.9vh; min-width: 0; }
  .lb-tv-card-emoji { font-size: 2.6vh; line-height: 1; }
  .lb-tv-card-item { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: clamp(0.65rem, 1.7vh, 1.2rem); font-weight: 800; color: var(--text-muted); }
  .lb-tv-card-msg {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    font-weight: 700;
    line-height: 1.25;
    color: var(--text-primary);
    font-size: clamp(0.95rem, 3vh, 2.2rem);
    -webkit-line-clamp: 6; line-clamp: 6;
  }
  .rows-2 .lb-tv-card-msg { font-size: clamp(0.9rem, 2.7vh, 2rem); -webkit-line-clamp: 6; line-clamp: 6; }
  .rows-3 .lb-tv-card-msg { font-size: clamp(0.8rem, 2.2vh, 1.6rem); -webkit-line-clamp: 4; line-clamp: 4; }
  .rows-4 .lb-tv-card { padding: 0.9vh 1.2vh; }
  .rows-4 .lb-tv-card-msg { font-size: clamp(0.7rem, 1.75vh, 1.3rem); -webkit-line-clamp: 3; line-clamp: 3; }

  /* ── FM results ───────────────────────────────────────────────── */
  .lb-tv-fm-winner {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.2vh;
    padding: 2.4vh;
    text-align: center;
    border: 2px solid var(--lb-gold);
  }
  .lb-tv-quote {
    font-size: clamp(1.1rem, 3.2vh, 2.4rem);
    font-weight: 700;
    font-style: italic;
    line-height: 1.3;
    color: var(--text-primary);
    display: -webkit-box;
    -webkit-line-clamp: 5; line-clamp: 5;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
  .lb-tv-quote.small { font-size: clamp(0.9rem, 2.5vh, 1.8rem); -webkit-line-clamp: 3; line-clamp: 3; }
  .lb-tv-tied { display: flex; flex-wrap: wrap; justify-content: center; gap: 1vh 2vh; }
  /* P5: crowd favourite — a corner badge on a winner card (no extra height),
     or its own compact card under the left column. */
  .lb-tv-crowd-badge {
    position: absolute;
    top: 0;
    right: 1.6vh;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    gap: 0.5vh;
    padding: 0.35vh 1.2vh;
    border-radius: 9999px;
    font-size: clamp(0.7rem, 1.8vh, 1.3rem);
    font-weight: 900;
    white-space: nowrap;
    color: #1a1033;
    background: var(--pop-pink);
    box-shadow: 0 0.4vh 1.2vh -0.4vh rgba(0, 0, 0, 0.5);
    animation: lb-tv-pop 360ms 500ms ease-out both;
  }
  .lb-tv-crowd {
    display: flex;
    align-items: center;
    gap: 1.6vh;
    padding: 1.6vh 2vh;
    border: 2px solid color-mix(in srgb, var(--pop-pink) 55%, var(--border-default));
    animation-delay: 300ms;
  }
  .lb-tv-crowd-eyebrow { color: var(--lb-crowd); }
  .lb-tv-crowd-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: clamp(1rem, 2.6vh, 1.9rem);
    font-weight: 900;
    line-height: 1.2;
    color: var(--text-primary);
  }
  .lb-tv-crowd-quote {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: clamp(0.8rem, 2vh, 1.45rem);
    font-style: italic;
    color: var(--text-secondary);
  }
  .lb-tv-reacts { display: inline-flex; align-items: center; gap: 0.4vh; font-size: clamp(0.7rem, 1.8vh, 1.3rem); font-weight: 800; color: var(--text-faint); }
  .lb-tv-reacts.crowd { color: var(--lb-crowd); }
  .lb-tv-tied-one { display: inline-flex; align-items: center; gap: 0.8vh; font-size: clamp(0.85rem, 2.2vh, 1.6rem); font-weight: 800; color: var(--text-primary); }
  .lb-tv-msgrow {
    padding: 0.6vh 1.2vh;
    border-radius: 1vh;
    background: var(--bg-surface-alt);
    animation: lb-tv-slide-x 320ms ease-out backwards;
  }
  .lb-tv-msgrow.winner { background: color-mix(in srgb, var(--lb-gold) 14%, var(--bg-surface-alt)); }
  .lb-tv-msgrow-top { display: flex; align-items: center; gap: 1vh; font-size: clamp(0.8rem, 2.1vh, 1.5rem); color: var(--text-primary); }
  .lb-tv-unmask { display: inline-flex; align-items: center; gap: 0.8vh; min-width: 0; animation: lb-tv-unmask 520ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both; }
  .lb-tv-unmask b { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .lb-tv-msgrow-text { margin-top: 0.3vh; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: clamp(0.75rem, 1.9vh, 1.35rem); font-style: italic; color: var(--text-secondary); }

  /* ── Motion: transform/opacity only (reduced motion collapses it globally) */
  @keyframes lb-tv-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  @keyframes lb-tv-drop {
    0% { opacity: 0; transform: translateY(-6vh); }
    70% { opacity: 1; transform: translateY(0.6vh); }
    100% { opacity: 1; transform: translateY(0); }
  }
  @keyframes lb-tv-sweep { from { transform: scaleX(0); } to { transform: scaleX(1); } }
  @keyframes lb-tv-ride { from { transform: translateX(0); } to { transform: translateX(var(--rx)); } }
  /* Shake, then sink — ends where .lb-tv-tag.rejected rests. */
  @keyframes lb-tv-reject {
    0% { translate: 0 0; }
    15% { translate: -0.8vh 0; }
    30% { translate: 0.8vh 0; }
    45% { translate: -0.5vh 0; }
    60% { translate: 0.3vh 0; }
    100% { translate: 0 1vh; }
  }
  @keyframes lb-tv-win {
    0% { scale: 1; }
    55% { scale: 1.25; }
    100% { scale: 1.1; }
  }
  @keyframes lb-tv-fade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes lb-tv-tick { from { transform: scale(1.3); } to { transform: scale(1); } }
  @keyframes lb-tv-pop {
    0% { opacity: 0; transform: scale(0); }
    70% { opacity: 1; transform: scale(1.2); }
    100% { opacity: 1; transform: scale(1); }
  }
  @keyframes lb-tv-stamp {
    0% { opacity: 0; transform: rotate(-8deg) scale(2); }
    100% { opacity: 1; transform: rotate(-8deg) scale(1); }
  }
  @keyframes lb-tv-slide-x {
    from { opacity: 0; transform: translateX(-1.2vw); }
    to { opacity: 1; transform: translateX(0); }
  }
  @keyframes lb-tv-slide-up {
    from { opacity: 0; transform: translateY(4vh); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes lb-tv-bubble {
    0% { opacity: 0; transform: scale(0.6) translateY(2vh); }
    100% { opacity: 1; transform: scale(1) translateY(0); }
  }
  @keyframes lb-tv-spin { to { transform: rotate(360deg); } }
  @keyframes lb-tv-wiggle {
    0%, 100% { transform: rotate(-12deg); }
    50% { transform: rotate(12deg); }
  }
  @keyframes lb-tv-unmask {
    0% { opacity: 0; transform: rotateX(90deg); }
    100% { opacity: 1; transform: rotateX(0deg); }
  }
</style>
