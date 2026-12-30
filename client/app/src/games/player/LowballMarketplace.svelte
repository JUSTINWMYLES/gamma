<script lang="ts">
  /**
   * Phone game component for "Lowball Marketplace" (registry-25).
   *
   * Classic: bidding → reveal → results
   * Funny Messages (FM): browse → write → reveal → vote → results
   *
   * B: with no TV connected (`state.viewScreenConnected` false) the phone
   * plays the reveal itself — classic bids land in price order and the
   * seller's minimum splits them; FM messages are read out one by one. With
   * a TV, the phone shows a compact "your offer / your message" card that
   * follows the TV's pace instead of dead air.
   *
   * Server messages listened:
   *   Classic: item_listing, bid_confirmed, bid_count_update,
   *            reveal_start, round_result, round_skipped
   *   Funny:   fm_browse_start, fm_deadline, fm_pick_confirmed, fm_pick_update,
   *            fm_write_start, fm_write_confirmed, fm_write_update,
   *            fm_reveal_entry, fm_reaction, fm_reaction_sync,
   *            fm_voting_start, fm_vote_confirmed, fm_vote_rejected,
   *            fm_vote_update, fm_result, round_skipped
   *
   * P5 reactions: while an FM message is up (not your own), the phone shows
   * "Ha!" / "Savage" / "Cheap!" buttons. Each tap sends
   * `fm_react {kind, index}` (throttled like the server: one per 450 ms here,
   * 400 ms there, at most 10 per message) and floats a pill up from the
   * button. With no TV the phone also floats everyone else's reactions and
   * pops quietly for its own (lowballFx, with an on/off switch).
   *
   * On a mid-round refresh the server's round-state sync replays the current
   * phase AND this player's own status (bid placed / item picked / message
   * sent / vote cast), so every handler below must be safe to re-run.
   *
   * Unsent work survives that remount (lib/drafts.ts), this round only: the
   * offer on the slider and the FM message being written. The replayed
   * `item_listing` / `fm_write_start` puts them back (same listing only);
   * `bid_confirmed` / `fm_write_confirmed` and the reveal clear them.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import LowballReactionFloats from "../shared/LowballReactionFloats.svelte";
  import { errorHaptic, impactHaptic, selectionHaptic, successHaptic, warningHaptic } from "../../lib/haptics";
  import { isRecord, openDrafts, roundKey, textField } from "../../lib/drafts";
  import {
    lowballSoundEnabled,
    playReactionPop,
    setLowballSoundEnabled,
    unlockLowballAudio,
  } from "../shared/lowballFx";
  import {
    FM_REACTIONS,
    FM_REACTION_CAP_PER_ENTRY,
    FM_REVEAL_MESSAGE_AT_MS,
    FM_SELLER_REPLY_AT_MS,
    FM_TYPING_AT_MS,
    VOTING_SKIPPED_COPY,
    bidsShown,
    canReact,
    classicPointsBreakdown,
    classicTimeline,
    classicVerdict,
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
    fmOutcome,
    fmPointsBreakdown,
    formatPrice,
    isReactionKind,
    normaliseFmResults,
    nudgeStep,
    offerBounds,
    percentOfAsking,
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
    FmReactionKind,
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
    Verdict,
  } from "../shared/lowballMarketplace";

  export let room: Room;
  export let me: PlayerState | undefined;
  export let state: RoomState | undefined = undefined;

  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  const draftRound = roundKey(state);
  const drafts = openDrafts(() => ({ roomCode: state?.roomCode, player: me?.name, game: "lowball_marketplace", round: draftRound }));
  const MAX_FM_MESSAGE_LENGTH = 200;

  type SubPhase =
    | "waiting"
    // Classic
    | "bidding" | "reveal" | "results"
    // Funny Messages
    | "fm_browsing" | "fm_writing" | "fm_written"
    | "fm_reveal" | "fm_voting" | "fm_results";

  let subPhase: SubPhase = "waiting";

  /** One clock for every countdown and reveal beat on this screen. */
  let now = Date.now();
  let ticker: ReturnType<typeof setInterval> | null = null;

  $: tvConnected = !!state?.viewScreenConnected;
  $: practice = !!state?.isPracticeRound;

  // ── Classic: bidding ────────────────────────────────────────────

  let item: ListingItem | null = null;
  let askingPrice = 0;
  let characteristics: Trait[] = [];
  let biddingClock: PhaseClock | null = null;
  let offer = 0;
  let bidConfirmed = false;
  let confirmedBidAmount = 0;
  let bidSending = false;
  let bidSendTimer: ReturnType<typeof setTimeout> | null = null;
  let bidsIn = 0;
  let totalBidders = 0;
  let lastBucket = -1;
  let warnedLowTime = false;

  $: bounds = offerBounds(askingPrice);
  $: step = nudgeStep(askingPrice);
  $: offerPct = percentOfAsking(offer, askingPrice);
  $: biddingLeftMs = biddingClock ? biddingClock.remaining(now) : 0;
  $: biddingSecs = Math.ceil(biddingLeftMs / 1000);
  $: biddingUrgent = biddingLeftMs > 0 && biddingLeftMs < 5_000;
  $: if (subPhase === "bidding" && !bidConfirmed && biddingUrgent && !warnedLowTime) {
    warnedLowTime = true;
    warningHaptic();
  }
  $: offerTick(offer);

  function setOffer(value: number) {
    offer = Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
  }

  function nudge(dir: 1 | -1) {
    setOffer(offer + dir * step);
  }

  /** A tick every 5% of asking while dragging (P2). */
  function offerTick(value: number) {
    if (!(askingPrice > 0)) return;
    const bucket = Math.floor((value / askingPrice) * 20);
    if (lastBucket >= 0 && bucket !== lastBucket) selectionHaptic();
    lastBucket = bucket;
  }

  function placeBid() {
    if (bidConfirmed || bidSending || !item) return;
    const amount = Math.round(offer);
    if (amount < 1) return;
    bidSending = true;
    room.send("game_input", { action: "place_bid", amount });
    if (bidSendTimer) clearTimeout(bidSendTimer);
    // If the ack never comes (bidding closed in flight), let them try again.
    bidSendTimer = setTimeout(() => { bidSending = false; bidSendTimer = null; }, 3_000);
  }

  // ── Classic: reveal ─────────────────────────────────────────────

  let reveal: RevealStartMsg | null = null;
  let revealClock: PhaseClock | null = null;
  let revealRanks: ClassicRanking[] = [];
  let timeline: ClassicRevealTimeline = classicTimeline({ bids: [] });
  let verdictBuzzed = false;

  $: revealElapsed = revealClock ? revealClock.elapsed(now) : 0;
  $: shownCount = reveal ? bidsShown(revealElapsed, reveal.bids.length, timeline.stepMs) : 0;
  $: reserveShown = !!reveal && revealElapsed >= timeline.reserveAtMs;
  $: verdictShown = !!reveal && revealElapsed >= timeline.verdictAtMs;
  $: myVerdict = classicVerdict(revealRanks, me?.id);
  $: myRevealBid = reveal?.bids.find((b) => b.playerId === me?.id) ?? null;
  $: firstAcceptedIndex = reveal ? reveal.bids.findIndex((b) => b.amount >= (reveal?.reserve ?? 0)) : -1;
  $: winnerId = revealRanks.find((r) => r.accepted && r.rank === 1)?.playerId ?? null;
  $: if (subPhase === "reveal" && verdictShown && !verdictBuzzed) {
    verdictBuzzed = true;
    buzzVerdict(myVerdict.kind);
  }

  function buzzVerdict(kind: Verdict["kind"]) {
    if (kind === "best") successHaptic();
    else if (kind === "accepted") impactHaptic("light");
    else if (kind === "rejected") errorHaptic();
  }

  // ── Classic: results ────────────────────────────────────────────

  let results: ClassicResults | null = null;
  $: resultVerdict = results ? classicVerdict(results.rankings, me?.id) : null;
  $: resultPoints = results && me ? results.scores[me.id] ?? 0 : 0;
  $: resultAccepted = results ? results.rankings.filter((r) => r.accepted) : [];
  $: resultRejected = results ? results.rankings.filter((r) => !r.accepted) : [];

  // ── Funny Messages state ────────────────────────────────────────

  let fmItems: FmItem[] = [];
  let fmClock: PhaseClock | null = null;
  let fmRushed = false;
  let fmDetailIndex: number | null = null;
  let fmPicksIn = 0;
  let fmTotalPickers = 0;
  let fmPickSending = false;
  let fmPickTimer: ReturnType<typeof setTimeout> | null = null;

  let fmWriteItem: FmItem | null = null;
  let fmMessageText = "";
  let fmSentText = "";
  let fmSending = false;
  let fmSendTimer: ReturnType<typeof setTimeout> | null = null;
  let fmWrittenIn = 0;
  let fmTotalWriters = 0;

  $: fmLeftMs = fmClock ? fmClock.remaining(now) : 0;
  $: fmSecs = Math.ceil(fmLeftMs / 1000);
  $: fmUrgent = fmLeftMs > 0 && fmLeftMs < 10_000;

  let fmReveal: FmRevealMsg | null = null;
  let fmRevealClock: PhaseClock | null = null;
  $: fmRevealElapsed = fmRevealClock ? fmRevealClock.elapsed(now) : 0;
  $: fmTypingShown = fmRevealElapsed >= FM_TYPING_AT_MS;
  $: fmMessageShown = fmRevealElapsed >= (fmReveal?.messageAtMs ?? FM_REVEAL_MESSAGE_AT_MS);
  $: fmReplyShown = fmRevealElapsed >= FM_SELLER_REPLY_AT_MS;
  $: fmRevealIsMine = !!fmReveal && fmReveal.playerId === me?.id;

  // ── FM reactions (P5) ───────────────────────────────────────────

  /** My accepted-or-sent reactions on the message on screen (cap 10). */
  let fmReactUsed = 0;
  let fmReactLastAt = -Infinity;
  /** Everyone's reactions on the message on screen. */
  let fmReactTotal = 0;
  let fmFloats: LowballReactionFloats | null = null;
  let fmSoundOn = true;
  /** Which button just fired (a quick bump). */
  let fmReactBump: { kind: FmReactionKind; n: number } | null = null;

  $: fmReactOpen = subPhase === "fm_reveal" && !!fmReveal && !fmRevealIsMine && fmMessageShown;
  $: fmReactLeft = Math.max(0, FM_REACTION_CAP_PER_ENTRY - fmReactUsed);

  function fmReact(kind: FmReactionKind, slot: number) {
    if (!fmReveal) return;
    const t = Date.now();
    if (!canReact({ open: fmReactOpen, used: fmReactUsed, lastAtMs: fmReactLastAt, nowMs: t })) return;
    fmReactLastAt = t;
    fmReactUsed += 1;
    fmReactTotal += 1;
    room.send("game_input", { action: "fm_react", kind, index: fmReveal.index });
    fmFloats?.spawn(kind, (slot * 2 + 1) / (FM_REACTIONS.length * 2));
    fmReactBump = { kind, n: (fmReactBump?.n ?? 0) + 1 };
    selectionHaptic();
    // The tap is the user gesture that unlocks audio; with a TV the room
    // hears the TV's pop, so the phone stays quiet.
    if (!tvConnected) {
      unlockLowballAudio();
      playReactionPop(kind);
    }
  }

  function toggleSound() {
    fmSoundOn = !fmSoundOn;
    setLowballSoundEnabled(fmSoundOn);
  }

  /** Re-keys a button's face on each of its taps (replays the bump). */
  function bumpKey(kind: FmReactionKind): number {
    return fmReactBump && fmReactBump.kind === kind ? fmReactBump.n : 0;
  }

  let fmBallot: FmBallotEntry[] = [];
  let fmVotingClock: PhaseClock | null = null;
  let fmSelected: string | null = null;
  let fmVoteSending = false;
  let fmVoteTimer: ReturnType<typeof setTimeout> | null = null;
  let fmVotedFor: string | null = null;
  let fmVoteError = "";
  let fmVotesIn = 0;
  let fmTotalVoters = 0;
  $: fmVotingLeftMs = fmVotingClock ? fmVotingClock.remaining(now) : 0;
  $: fmSelectedEntry = fmBallot.find((e) => e.playerId === fmSelected) ?? null;
  $: fmVotedEntry = fmBallot.find((e) => e.playerId === fmVotedFor) ?? null;

  let fmResults: FmResults | null = null;
  $: fmMine = fmResults ? fmOutcome(fmResults, me?.id) : null;
  $: fmWinnerEntries = fmResults ? winnersOf(fmResults) : [];
  /** P5: crowd favourites (most reactions) — a badge, never points. */
  $: fmCrowdIds = fmResults?.crowdFavourites ?? [];
  $: fmCrowdOnly = fmResults ? crowdFavouritesOf(fmResults).filter((e) => !fmResults?.winners.includes(e.playerId)) : [];
  $: fmMineIsCrowd = !!me && fmCrowdIds.includes(me.id);
  $: fmSkipCopy = fmResults && fmResults.votingSkipped ? VOTING_SKIPPED_COPY[fmResults.votingSkipped] : null;

  function winnersOf(r: FmResults): FmResultEntry[] {
    return r.entries.filter((e) => r.winners.includes(e.playerId));
  }

  // Round skipped
  let roundSkipped = false;
  let skipReason = "";

  // ── Helpers ──────────────────────────────────────────────────────

  function clearSendTimers() {
    for (const t of [bidSendTimer, fmPickTimer, fmSendTimer, fmVoteTimer]) if (t) clearTimeout(t);
    bidSendTimer = fmPickTimer = fmSendTimer = fmVoteTimer = null;
  }

  function playerFor(id: string): PlayerState | undefined {
    return state?.players.get(id);
  }

  // ── Funny Messages actions ──────────────────────────────────────

  function fmOpenListing(index: number) {
    fmDetailIndex = index;
    selectionHaptic();
  }

  function fmBackToGrid() {
    fmDetailIndex = null;
  }

  function fmConfirmPick() {
    if (fmDetailIndex == null || fmPickSending) return;
    fmPickSending = true;
    room.send("game_input", { action: "fm_pick_item", itemIndex: fmDetailIndex });
    if (fmPickTimer) clearTimeout(fmPickTimer);
    fmPickTimer = setTimeout(() => { fmPickSending = false; fmPickTimer = null; }, 3_000);
  }

  function fmSubmitMessage() {
    const text = fmMessageText.trim();
    if (!text || fmSending || subPhase !== "fm_writing") return;
    fmSending = true;
    fmSentText = text;
    room.send("game_input", { action: "fm_submit_message", message: text });
    if (fmSendTimer) clearTimeout(fmSendTimer);
    fmSendTimer = setTimeout(() => { fmSending = false; fmSendTimer = null; }, 3_000);
  }

  /** J-f: Enter sends (Shift+Enter is a new line), like a chat app. */
  function onComposerKey(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      fmSubmitMessage();
    }
  }

  function fmBackToBrowsing() {
    // Pick a different listing (the draft is kept if they come back to it).
    subPhase = "fm_browsing";
    fmDetailIndex = null;
  }

  function fmSelect(targetId: string) {
    if (fmVotedFor || fmVoteSending || targetId === me?.id) return;
    fmSelected = targetId;
    fmVoteError = "";
    selectionHaptic();
  }

  function fmLockVote() {
    if (!fmSelected || fmVotedFor || fmVoteSending) return;
    fmVoteSending = true;
    room.send("game_input", { action: "fm_vote", targetId: fmSelected });
    if (fmVoteTimer) clearTimeout(fmVoteTimer);
    fmVoteTimer = setTimeout(() => { fmVoteSending = false; fmVoteTimer = null; }, 3_000);
  }

  // ── Classic message handlers ────────────────────────────────────

  function onItemListing(data: ItemListingMsg) {
    subPhase = "bidding";
    roundSkipped = false;
    item = data.item;
    askingPrice = data.askingPrice;
    characteristics = data.characteristics ?? [];
    bidConfirmed = false;
    bidSending = false;
    bidsIn = 0;
    totalBidders = 0;
    warnedLowTime = false;
    const b = offerBounds(askingPrice);
    lastBucket = -1;
    offer = Math.min(b.max, Math.max(b.min, Math.round(askingPrice * 0.5)));
    // The offer this phone had dialled in before a reconnect, for this listing.
    const saved = drafts.load("offer", isRecord);
    if (saved && textField(saved, "item", 200) === data.item?.name && Number.isFinite(saved.amount)) {
      offer = Math.min(b.max, Math.max(b.min, Math.round(Number(saved.amount))));
    }
    biddingClock = phaseClock(data.serverTimestamp, data.durationMs);
  }

  function onBidConfirmed(data: { amount: number }) {
    drafts.clear("offer");
    const fresh = !bidConfirmed;
    bidConfirmed = true;
    bidSending = false;
    confirmedBidAmount = data.amount;
    if (fresh) impactHaptic("light");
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
    // A refresh after the verdict landed shouldn't buzz again.
    verdictBuzzed = revealClock.elapsed(Date.now()) >= timeline.verdictAtMs;
  }

  function onRoundResult(data: ClassicResults) {
    subPhase = "results";
    results = data;
  }

  // ── Funny Messages message handlers ─────────────────────────────

  function onFmBrowseStart(data: { items: FmItem[]; durationMs: number; serverTimestamp: number; rushed?: boolean }) {
    const sameRound =
      fmItems.length === data.items.length && fmItems.every((it, i) => it.name === data.items[i]?.name);
    subPhase = "fm_browsing";
    roundSkipped = false;
    if (!sameRound) {
      fmDetailIndex = null;
      fmWriteItem = null;
      fmMessageText = "";
      fmSentText = "";
      fmPicksIn = 0;
      fmWrittenIn = 0;
    }
    fmItems = data.items;
    fmRushed = !!data.rushed;
    fmPickSending = false;
    fmSending = false;
    fmClock = phaseClock(data.serverTimestamp, data.durationMs);
  }

  /** C: 75% of the room has sent — the clock drops to 20 s. */
  function onFmDeadline(data: { durationMs: number; serverTimestamp: number; rushed?: boolean }) {
    fmClock = phaseClock(data.serverTimestamp, data.durationMs);
    const wasRushed = fmRushed;
    fmRushed = data.rushed !== false;
    if (!wasRushed && (subPhase === "fm_browsing" || subPhase === "fm_writing")) warningHaptic();
  }

  function onFmPickConfirmed() {
    fmPickSending = false;
  }

  function onFmPickUpdate(data: { picksIn: number; totalPickers: number }) {
    fmPicksIn = data.picksIn;
    fmTotalPickers = data.totalPickers;
  }

  function onFmWriteStart(data: { item: FmItem; itemIndex: number; durationMs: number; serverTimestamp: number; rushed?: boolean }) {
    subPhase = "fm_writing";
    // Keep a draft if this is the same pick (refresh / coming back to it).
    if (fmWriteItem?.name !== data.item?.name) fmMessageText = "";
    // After a remount the text lives only in this phone's draft copy.
    const saved = fmMessageText ? null : drafts.load("fm_message", isRecord);
    if (saved && textField(saved, "item", 200) === data.item?.name) {
      fmMessageText = textField(saved, "text", MAX_FM_MESSAGE_LENGTH);
    }
    fmWriteItem = data.item;
    fmDetailIndex = typeof data.itemIndex === "number" ? data.itemIndex : null;
    fmPickSending = false;
    fmSending = false;
    if (data.rushed) fmRushed = true;
    fmClock = phaseClock(data.serverTimestamp, data.durationMs);
  }

  function onFmWriteConfirmed() {
    drafts.clear("fm_message");
    const fresh = subPhase !== "fm_written";
    subPhase = "fm_written";
    fmSending = false;
    if (!fmSentText) fmSentText = fmMessageText.trim();
    if (fresh) successHaptic();
  }

  function onFmWriteUpdate(data: { writtenIn: number; totalWriters: number }) {
    fmWrittenIn = data.writtenIn;
    fmTotalWriters = data.totalWriters;
  }

  function onFmRevealEntry(data: FmRevealMsg) {
    // A new message starts a fresh reaction count (a resync of the same one
    // keeps it; `fm_reaction_sync` follows with the server's numbers).
    if (subPhase !== "fm_reveal" || fmReveal?.index !== data.index) {
      fmReactUsed = 0;
      fmReactTotal = 0;
      fmReactBump = null;
    }
    subPhase = "fm_reveal";
    fmReveal = data;
    fmRevealClock = phaseClock(data.serverTimestamp, data.durationMs ?? 9_500);
  }

  /** P5: a reaction landed (mine echoed back, or someone else's). */
  function onFmReaction(data: FmReactionMsg) {
    if (subPhase !== "fm_reveal" || !fmReveal || data?.index !== fmReveal.index || !isReactionKind(data.kind)) return;
    if (Number.isFinite(data.total)) fmReactTotal = Math.max(fmReactTotal, data.total);
    if (data.playerId === me?.id) {
      fmReactUsed = Math.max(fmReactUsed, data.used);
      return;
    }
    // With a TV the floats play there; without one this phone is the screen.
    if (!tvConnected) fmFloats?.spawn(data.kind);
  }

  /** P5: refreshed mid-reveal — the server's tally and my own count. */
  function onFmReactionSync(data: FmReactionSyncMsg) {
    if (!fmReveal || data?.index !== fmReveal.index) return;
    fmReactTotal = Number.isFinite(data.total) ? data.total : fmReactTotal;
    fmReactUsed = Number.isFinite(data.used) ? data.used : fmReactUsed;
  }

  function onFmVotingStart(data: { durationMs: number; serverTimestamp: number; totalVoters: number; entries: FmBallotEntry[] }) {
    const ballot = data.entries.filter((e) => e.playerId !== me?.id);
    // A resync of the same ballot keeps the player's selection.
    const sameBallot =
      subPhase === "fm_voting" && ballot.map((e) => e.playerId).join("|") === fmBallot.map((e) => e.playerId).join("|");
    subPhase = "fm_voting";
    fmBallot = ballot;
    fmVotingClock = phaseClock(data.serverTimestamp, data.durationMs);
    if (!sameBallot) {
      fmSelected = null;
      fmVotedFor = null;
      fmVoteError = "";
    }
    fmVoteSending = false;
    fmVotesIn = 0;
    fmTotalVoters = data.totalVoters;
  }

  function onFmVoteConfirmed(data: { targetId?: string }) {
    const fresh = !fmVotedFor;
    fmVoteSending = false;
    fmVotedFor = data?.targetId ?? fmSelected;
    if (fmVotedFor) fmSelected = fmVotedFor;
    if (fresh) successHaptic();
  }

  /** The server refused the ballot (target left / stale) — let the player pick again. */
  function onFmVoteRejected() {
    fmVoteSending = false;
    fmVotedFor = null;
    fmSelected = null;
    fmVoteError = "Unavailable — pick another message.";
    errorHaptic();
  }

  function onFmVoteUpdate(data: { votesIn: number; totalVoters: number }) {
    fmVotesIn = data.votesIn;
    fmTotalVoters = data.totalVoters;
  }

  function onFmResult(data: FmResults) {
    subPhase = "fm_results";
    fmResults = normaliseFmResults(data);
    const kind = fmOutcome(fmResults, me?.id).kind;
    if (kind === "won" || kind === "tied") successHaptic();
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Drafts ───────────────────────────────────────────────────────

  $: if (subPhase === "bidding" && !bidConfirmed && item) drafts.save("offer", { item: item.name, amount: offer });
  $: if (subPhase === "fm_writing" && fmWriteItem) {
    drafts.save("fm_message", fmMessageText ? { item: fmWriteItem.name, text: fmMessageText } : null);
  }
  // Once the round reveals, nothing unsent is wanted any more.
  $: if (["reveal", "results", "fm_reveal", "fm_voting", "fm_results"].includes(subPhase)) drafts.clear();

  // ── Lifecycle ────────────────────────────────────────────────────

  onMount(() => {
    ticker = setInterval(() => { now = Date.now(); }, 200);
    fmSoundOn = lowballSoundEnabled();
    unsubs = [
      // Classic listeners
      room.onMessage("item_listing", onItemListing),
      room.onMessage("bid_confirmed", onBidConfirmed),
      room.onMessage("bid_count_update", onBidCountUpdate),
      room.onMessage("reveal_start", onRevealStart),
      room.onMessage("round_result", onRoundResult),
      // Funny Messages listeners
      room.onMessage("fm_browse_start", onFmBrowseStart),
      room.onMessage("fm_deadline", onFmDeadline),
      room.onMessage("fm_pick_confirmed", onFmPickConfirmed),
      room.onMessage("fm_pick_update", onFmPickUpdate),
      room.onMessage("fm_write_start", onFmWriteStart),
      room.onMessage("fm_write_confirmed", onFmWriteConfirmed),
      room.onMessage("fm_write_update", onFmWriteUpdate),
      room.onMessage("fm_reveal_entry", onFmRevealEntry),
      room.onMessage("fm_reaction", onFmReaction),
      room.onMessage("fm_reaction_sync", onFmReactionSync),
      room.onMessage("fm_voting_start", onFmVotingStart),
      room.onMessage("fm_vote_confirmed", onFmVoteConfirmed),
      room.onMessage("fm_vote_rejected", onFmVoteRejected),
      room.onMessage("fm_vote_update", onFmVoteUpdate),
      room.onMessage("fm_result", onFmResult),
      // Shared
      room.onMessage("round_skipped", onRoundSkipped),
    ];

    // M21 (theme #1): a refresh mid-round missed the one-shot phase
    // broadcasts; ask the server to re-send the current phase. Sent after the
    // handlers are registered so the reply can't arrive before them.
    requestRoundState(room);
  });

  onDestroy(() => {
    drafts.close();
    if (ticker) clearInterval(ticker);
    clearSendTimers();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="lb-phone" data-testid="lowball-marketplace">
  <div class="lb-body">

  {#if roundSkipped}
    <div class="lb-col text-center" data-testid="lb-skipped">
      <IconTile name="refresh" size="3.5rem" />
      <h2 class="lb-title">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="lb-col items-center text-center animate-rise-in" data-testid="lb-waiting">
      <IconTile name="mark-lowball-marketplace" size="4rem" />
      <p class="font-semibold text-app-secondary">Browsing the marketplace…</p>
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
    </div>

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- CLASSIC MODE                                                    -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "bidding" && item}
    {#if !bidConfirmed}
      <section class="lb-col" data-testid="lb-bidding">
        <article class="lb-ad panel-solid">
          <span class="lb-photo" aria-hidden="true">{emojiFor(item.imageHint)}</span>
          <div class="min-w-0 flex-1">
            <p class="lb-eyebrow">{item.category}</p>
            <h2 class="lb-item-name">{item.name}</h2>
            <p class="lb-asking"><span>Asking</span> {formatPrice(askingPrice)}</p>
          </div>
        </article>
        <p class="text-sm text-app-muted">{item.description}</p>

        {#if characteristics.length > 0}
          <div class="flex flex-wrap gap-1.5" aria-label="Clues">
            {#each characteristics as trait}
              <span class="chip lb-clue"><span class="text-app-muted">{trait.label}</span> <b>{trait.value}</b></span>
            {/each}
          </div>
        {/if}

        <div class="flex items-center justify-between gap-3">
          <span class="chip lb-timer" class:urgent={biddingUrgent} data-testid="lb-timer" role="timer">
            <span class="chip-icon"><Icon name="timer" /></span>{biddingSecs}s
          </span>
          {#if bidsIn > 0}
            <span class="text-xs font-semibold text-app-faint">{bidsIn}/{totalBidders} in</span>
          {/if}
        </div>

        <div class="lb-offer panel-solid">
          <div class="flex items-baseline justify-between">
            <p class="eyebrow">Your offer</p>
            <p class="text-xs font-bold text-game-accent">{offerPct}% of asking</p>
          </div>
          {#key offer}
            <p class="lb-offer-amount" data-testid="lb-offer-amount">{formatPrice(offer)}</p>
          {/key}
          <div class="lb-slider-row">
            <button
              type="button"
              class="lb-nudge"
              aria-label={`Lower offer by ${formatPrice(step)}`}
              on:click={() => nudge(-1)}
              disabled={offer <= bounds.min}
              data-testid="lb-offer-lower"
            ><Icon name="price-down" /><span>−{formatPrice(step)}</span></button>
            <input
              type="range"
              class="lb-range"
              min={bounds.min}
              max={bounds.max}
              step="1"
              bind:value={offer}
              aria-label="Offer amount"
              data-testid="lb-offer-slider"
            />
            <button
              type="button"
              class="lb-nudge"
              aria-label={`Raise offer by ${formatPrice(step)}`}
              on:click={() => nudge(1)}
              disabled={offer >= bounds.max}
              data-testid="lb-offer-raise"
            ><Icon name="coin" /><span>+{formatPrice(step)}</span></button>
          </div>
          <div class="flex justify-between text-xs text-app-faint">
            <span>{formatPrice(bounds.min)}</span>
            <span>{formatPrice(bounds.max)}</span>
          </div>
        </div>

        <button
          type="button"
          class="btn btn-success btn-lg btn-block"
          on:click={placeBid}
          disabled={bidSending}
          data-testid="lb-place-bid"
        >Offer {formatPrice(offer)}</button>

        <p class="text-center text-xs text-app-faint">Lowest accepted offer wins.</p>
      </section>
    {:else}
      <section class="lb-col items-center text-center" data-testid="lb-bid-placed">
        <div class="lb-locked panel-solid animate-pop-in">
          <span class="lb-sent-chip"><Icon name="check" /> Offer sent</span>
          <p class="lb-big-amount">{formatPrice(confirmedBidAmount)}</p>
          <p class="text-sm text-app-muted">{item.name} · asking {formatPrice(askingPrice)}</p>
        </div>
        {#if totalBidders > 0}
          <div class="lb-progress" aria-label="Offers in">
            <div class="flex justify-between text-xs font-semibold text-app-muted">
              <span>Offers in</span><span>{bidsIn}/{totalBidders}</span>
            </div>
            <div class="lb-bar"><span style="transform: scaleX({Math.min(1, bidsIn / totalBidders)})"></span></div>
          </div>
        {/if}
        <p class="text-sm text-app-muted">Waiting for others… {biddingSecs}s</p>
      </section>
    {/if}

  {:else if subPhase === "reveal" && reveal}
    {#if tvConnected}
      <!-- B: the TV plays the reveal; the phone follows its pace. -->
      <section class="lb-col items-center text-center" data-testid="lb-reveal-compact">
        <p class="eyebrow lb-eyebrow-icon"><Icon name="tv" /> The reveal is on the TV</p>
        <div class="lb-yourbid panel-solid">
          <p class="eyebrow">Your offer</p>
          <p class="lb-big-amount" class:muted={!myRevealBid}>{myRevealBid ? formatPrice(myRevealBid.amount) : "No offer"}</p>
          {#if !reserveShown}
            <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
            <p class="text-sm text-app-muted">Showing offers ({shownCount}/{reveal.bids.length})…</p>
          {:else}
            <p class="text-sm text-app-secondary">Seller's minimum <b class="lb-gold-text">{formatPrice(reveal.reserve)}</b></p>
          {/if}
          {#if verdictShown && myVerdict.kind !== "none"}
            <div class="lb-stamp {myVerdict.kind}" data-testid="lb-verdict-stamp">
              {#if myVerdict.kind === "best"}<Icon name="crown" /> Best deal!
              {:else if myVerdict.kind === "accepted"}<Icon name="check" /> Accepted · #{myVerdict.ranking?.rank}
              {:else}<Icon name="close" /> Rejected{/if}
            </div>
          {/if}
        </div>
      </section>
    {:else}
      <!-- B: no TV — the phone shows the whole reveal. -->
      <section class="lb-col" data-testid="lb-reveal">
        <header class="lb-reveal-head">
          <span class="lb-photo sm" aria-hidden="true">{emojiFor(reveal.item.imageHint)}</span>
          <div class="min-w-0">
            <h2 class="lb-title">The offers are in!</h2>
            <p class="truncate text-xs text-app-muted">{reveal.item.name} · asking {formatPrice(reveal.askingPrice)}</p>
          </div>
        </header>

        {#if verdictShown && myVerdict.kind !== "none"}
          <div class="lb-stamp {myVerdict.kind} self-center" data-testid="lb-verdict-stamp">
            {#if myVerdict.kind === "best"}<Icon name="crown" /> Best deal!
            {:else if myVerdict.kind === "accepted"}<Icon name="check" /> Accepted · #{myVerdict.ranking?.rank}
            {:else}<Icon name="close" /> Rejected{/if}
          </div>
        {/if}

        {#if reveal.bids.length === 0}
          <p class="panel-solid p-4 text-center text-app-secondary">No offers this round.</p>
        {/if}

        <ol class="lb-bid-list" data-testid="lb-reveal-list">
          {#each reveal.bids.slice(0, shownCount) as bid, i (bid.playerId)}
            {#if reserveShown && i === firstAcceptedIndex}
              <li class="lb-reserve-line" data-testid="lb-reserve-line"><span>Seller's minimum {formatPrice(reveal.reserve)}</span></li>
            {/if}
            <li
              class="lb-bid-row"
              class:mine={bid.playerId === me?.id}
              class:rejected={verdictShown && bid.amount < reveal.reserve}
              class:winner={verdictShown && bid.playerId === winnerId}
            >
              <PlayerIcon player={playerFor(bid.playerId)} size={28} />
              <span class="min-w-0 flex-1 truncate font-semibold text-app-primary">{bid.playerName}</span>
              <span class="lb-bid-amount">{formatPrice(bid.amount)}</span>
              {#if verdictShown}
                <span class="lb-verdict-icon">
                  {#if bid.playerId === winnerId}<Icon name="crown" label="Best deal" />
                  {:else if bid.amount >= reveal.reserve}<Icon name="check" label="Accepted" />
                  {:else}<Icon name="close" label="Rejected" />{/if}
                </span>
              {/if}
            </li>
          {/each}
          {#if reserveShown && shownCount === reveal.bids.length && firstAcceptedIndex === -1}
            <li class="lb-reserve-line" data-testid="lb-reserve-line"><span>Seller's minimum {formatPrice(reveal.reserve)}</span></li>
          {/if}
          {#if shownCount < reveal.bids.length}
            <li class="flex justify-center py-2"><span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span></li>
          {/if}
        </ol>
        {#if reserveShown && reveal.bids.length > 0 && firstAcceptedIndex === -1}
          <p class="text-center text-sm font-semibold lb-bad-text">All offers too low — no sale.</p>
        {/if}
      </section>
    {/if}

  {:else if subPhase === "results" && results}
    <section class="lb-col" data-testid="lb-results">
      {#if practice}<span class="chip self-center" data-testid="lb-practice">Practice round — no points</span>{/if}

      {#if resultVerdict}
        <div
          class="lb-headline panel-solid {resultVerdict.kind}"
          class:animate-pop-in={resultVerdict.kind !== "rejected"}
          class:animate-shake={resultVerdict.kind === "rejected"}
          data-testid="lb-result-card"
        >
          {#if resultVerdict.kind === "best"}
            <IconTile name="crown" size="3.25rem" />
            <p class="lb-headline-title">Best deal!</p>
            <p class="text-sm text-app-secondary">You snagged it for {formatPrice(resultVerdict.ranking?.amount ?? 0)}</p>
          {:else if resultVerdict.kind === "accepted"}
            <IconTile name="check" size="3.25rem" />
            <p class="lb-headline-title">Accepted · #{resultVerdict.ranking?.rank}</p>
            <p class="text-sm text-app-secondary">{formatPrice(resultVerdict.ranking?.amount ?? 0)} cleared the {formatPrice(results.reserve)} minimum</p>
          {:else if resultVerdict.kind === "rejected"}
            <IconTile name="close" size="3.25rem" />
            <p class="lb-headline-title">Too low!</p>
            <p class="text-sm text-app-secondary">Seller minimum: {formatPrice(results.reserve)}</p>
          {:else}
            <IconTile name="timer" size="3.25rem" />
            <p class="lb-headline-title">No offer</p>
            <p class="text-sm text-app-secondary">You didn't bid this round</p>
          {/if}
          <p class="lb-points" class:zero={resultPoints === 0} data-testid="lb-result-points">+{resultPoints}</p>
          {#if resultVerdict.ranking && resultVerdict.ranking.accepted}
            <div class="flex flex-wrap justify-center gap-1.5">
              {#each classicPointsBreakdown(resultVerdict.ranking) as line}
                <span class="chip lb-bonus {line.kind}">
                  {#if line.kind === "shave"}<span class="chip-icon"><Icon name="target" /></span>
                  {:else if line.kind === "rank"}<span class="chip-icon"><Icon name="crown" /></span>{/if}
                  {line.label} +{line.points}
                </span>
              {/each}
            </div>
          {/if}
        </div>
      {/if}

      {#if tvConnected}
        <p class="eyebrow lb-eyebrow-icon self-center"><Icon name="tv" /> Full offers on the TV</p>
      {:else}
        <article class="lb-ad panel-solid">
          <span class="lb-photo sm" aria-hidden="true">{emojiFor(results.item.imageHint)}</span>
          <div class="min-w-0 flex-1">
            <p class="truncate font-black text-app-primary">{results.item.name}</p>
            <p class="text-xs text-app-muted">
              Asking <b class="text-app-primary">{formatPrice(results.item.askingPrice)}</b> ·
              Minimum <b class="lb-gold-text">{formatPrice(results.reserve)}</b>
            </p>
          </div>
        </article>

        {#if results.rankings.length > 0}
          <ol class="lb-bid-list" aria-label="All offers">
            {#each resultAccepted as r, i (r.playerId)}
              <li class="lb-bid-row lb-row-in" class:mine={r.playerId === me?.id} class:winner={r.rank === 1} style="animation-delay: {i * 50}ms">
                <span class="lb-rank">#{r.rank}</span>
                <PlayerIcon player={playerFor(r.playerId)} size={26} />
                <span class="min-w-0 flex-1 truncate font-semibold text-app-primary">{r.playerName}</span>
                {#if r.rank === 1}<Icon name="crown" label="Best deal" />{/if}
                {#if r.closeShave}<Icon name="target" label="Close shave" />{/if}
                <span class="lb-bid-amount">{formatPrice(r.amount)}</span>
                <span class="lb-row-pts">+{r.pointsEarned}</span>
              </li>
            {/each}
            <li class="lb-reserve-line"><span>Seller's minimum {formatPrice(results.reserve)}</span></li>
            {#each resultRejected as r, i (r.playerId)}
              <li class="lb-bid-row lb-row-in rejected" class:mine={r.playerId === me?.id} style="animation-delay: {(resultAccepted.length + i) * 50}ms">
                <span class="lb-rank"><Icon name="close" label="Rejected" /></span>
                <PlayerIcon player={playerFor(r.playerId)} size={26} />
                <span class="min-w-0 flex-1 truncate text-app-secondary">{r.playerName}</span>
                <span class="lb-bid-amount">{formatPrice(r.amount)}</span>
                <span class="lb-row-pts zero">+0</span>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="text-center text-sm text-app-muted">No offers this round.</p>
        {/if}
      {/if}
    </section>
    {#if resultVerdict?.kind === "best" && !practice}<Confetti count={50} />{/if}

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- FUNNY MESSAGES MODE                                             -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "fm_browsing"}
    <section class="lb-col wide" data-testid="lb-fm-browse">
      <header class="lb-sticky">
        <div class="flex items-center justify-between gap-3">
          <h2 class="lb-title">Pick a listing</h2>
          <span class="chip lb-timer" class:urgent={fmUrgent} role="timer" data-testid="lb-fm-timer">
            <span class="chip-icon"><Icon name="timer" /></span>{fmSecs}s
          </span>
        </div>
        {#if fmRushed}
          <p class="lb-rush" data-testid="lb-fm-rush"><Icon name="bolt" /> Hurry — finish up!</p>
        {:else if fmTotalPickers > 0}
          <p class="text-xs text-app-faint">{fmPicksIn}/{fmTotalPickers} picked</p>
        {/if}
      </header>

      {#if fmDetailIndex == null}
        <div class="grid grid-cols-2 gap-3">
          {#each fmItems as fmItem, i}
            <button type="button" class="lb-tile" on:click={() => fmOpenListing(i)} data-testid="lb-fm-item">
              <span class="lb-tile-photo" aria-hidden="true">{emojiFor(fmItem.imageHint)}</span>
              <span class="lb-tile-name">{fmItem.name}</span>
              <span class="lb-tile-price">{formatPrice(fmItem.askingPrice)}</span>
            </button>
          {/each}
        </div>
      {:else}
        {@const listing = fmItems[fmDetailIndex]}
        {#if listing}
          <article class="lb-detail panel-solid animate-rise-in" data-testid="lb-fm-detail">
            <div class="lb-hero">
              <span class="lb-hero-emoji" aria-hidden="true">{emojiFor(listing.imageHint)}</span>
              <span class="lb-hero-chip left">{fakeTimeAgo(listing.imageHint)}</span>
              <span class="lb-hero-chip right"><Icon name="eye" /> {fakeViews(listing.imageHint)}</span>
            </div>
            <div class="space-y-3 p-4">
              <div>
                <p class="lb-eyebrow">{listing.category}</p>
                <h3 class="text-xl font-black text-app-primary">{listing.name}</h3>
                <p class="lb-asking big">{formatPrice(listing.askingPrice)}</p>
                <p class="text-xs text-app-faint">or best offer · {fakeSaves(listing.imageHint)} saves</p>
              </div>
              <p class="text-sm text-app-muted">{listing.description}</p>
              <div class="grid grid-cols-2 gap-2 text-xs">
                <div class="lb-fact"><p>Condition</p><b>{fakeCondition(listing.imageHint)}</b></div>
                <div class="lb-fact"><p>Shipping</p><b>{fakeShipping(listing.imageHint)}</b></div>
                <div class="lb-fact col-span-2"><p>Location</p><b>{fakeLocation(listing.imageHint)}</b></div>
              </div>
              <div class="flex items-center gap-3 border-t border-app pt-3">
                <IconTile name="seller" size="2.4rem" />
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm font-semibold text-app-secondary">{fakeSellerName(listing.imageHint)}</p>
                  <p class="lb-stars text-xs text-app-faint" aria-label={`${fakeStars(listing.imageHint)} out of 5 stars`}>
                    {#each [1, 2, 3, 4, 5] as s}<span class:dim={s > fakeStars(listing.imageHint)}><Icon name="star" /></span>{/each}
                    <span class="ml-1">({fakeReviewCount(listing.imageHint)} reviews)</span>
                  </p>
                </div>
              </div>
              <div class="grid grid-cols-2 gap-2 pt-1">
                <button type="button" class="btn btn-secondary" on:click={fmBackToGrid}>Back</button>
                <button
                  type="button"
                  class="btn btn-success"
                  on:click={fmConfirmPick}
                  disabled={fmPickSending}
                  data-testid="lb-fm-pick-btn"
                ><Icon name="chat" mono /> Write to seller</button>
              </div>
            </div>
          </article>
        {/if}
      {/if}
    </section>

  {:else if subPhase === "fm_writing"}
    <section class="lb-col" data-testid="lb-fm-write">
      <div class="flex items-center justify-between gap-3">
        <h2 class="lb-title">Message the seller</h2>
        <span class="chip lb-timer" class:urgent={fmUrgent} role="timer" data-testid="lb-fm-timer">
          <span class="chip-icon"><Icon name="timer" /></span>{fmSecs}s
        </span>
      </div>
      {#if fmRushed}
        <p class="lb-rush" data-testid="lb-fm-rush"><Icon name="bolt" /> Hurry — finish up!</p>
      {/if}

      {#if fmWriteItem}
        <div class="lb-ad panel-solid">
          <span class="lb-photo sm" aria-hidden="true">{emojiFor(fmWriteItem.imageHint)}</span>
          <div class="min-w-0 flex-1">
            <p class="truncate font-bold text-app-primary">{fmWriteItem.name}</p>
            <p class="lb-asking">{formatPrice(fmWriteItem.askingPrice)}</p>
          </div>
          <button type="button" class="btn btn-ghost btn-sm min-h-[44px] flex-shrink-0" on:click={fmBackToBrowsing}>Change</button>
        </div>
      {/if}

      <!-- J-f: the Send button sits beside the box, so the iOS keyboard can't hide it. -->
      <form class="lb-composer" on:submit|preventDefault={fmSubmitMessage}>
        <textarea
          class="field lb-textarea"
          rows="3"
          maxlength="200"
          enterkeyhint="send"
          placeholder="Hi, is this still available? I can do $3 and a sandwich."
          aria-label="Message to the seller"
          bind:value={fmMessageText}
          on:keydown={onComposerKey}
          data-testid="lb-fm-textarea"
        ></textarea>
        <button
          type="submit"
          class="btn btn-success lb-send"
          disabled={!fmMessageText.trim() || fmSending}
          data-testid="lb-fm-send"
        ><Icon name="chat" mono /><span>Send</span></button>
      </form>
      <div class="flex justify-between text-xs text-app-faint">
        <span>{fmMessageText.length}/200</span>
        {#if fmTotalWriters > 0}<span>{fmWrittenIn}/{fmTotalWriters} sent</span>{/if}
      </div>
    </section>

  {:else if subPhase === "fm_written"}
    <section class="lb-col items-center text-center" data-testid="lb-fm-sent">
      <div class="lb-locked panel-solid animate-pop-in">
        <span class="lb-sent-chip"><Icon name="check" /> Message sent</span>
        {#if fmWriteItem}<p class="text-xs text-app-muted">Re: {fmWriteItem.name}</p>{/if}
        {#if fmSentText}<p class="lb-bubble mine">{fmSentText}</p>{/if}
      </div>
      {#if fmTotalWriters > 0}
        <div class="lb-progress">
          <div class="flex justify-between text-xs font-semibold text-app-muted">
            <span>Messages in</span><span>{fmWrittenIn}/{fmTotalWriters}</span>
          </div>
          <div class="lb-bar"><span style="transform: scaleX({Math.min(1, fmWrittenIn / fmTotalWriters)})"></span></div>
        </div>
      {/if}
      {#if fmRushed}<p class="lb-rush"><Icon name="bolt" /> {fmSecs}s left</p>
      {:else}<p class="text-sm text-app-muted">Waiting for others… {fmSecs}s</p>{/if}
    </section>

  {:else if subPhase === "fm_reveal" && fmReveal}
    {#if tvConnected}
      <section class="lb-col items-center text-center" data-testid="lb-fm-reveal-compact">
        <p class="eyebrow lb-eyebrow-icon"><Icon name="tv" /> Read it on the TV</p>
        <div class="lb-yourbid panel-solid">
          <p class="eyebrow">Message {fmReveal.index + 1} of {fmReveal.total}</p>
          <p class="lb-headline-title">Buyer #{fmReveal.buyerNo}</p>
          {#if fmRevealIsMine}
            <p class="lb-mine-note animate-pop-in"><Icon name="eye" /> Yours — keep a straight face!</p>
          {:else}
            <p class="text-sm text-app-muted">Vote comes next.</p>
          {/if}
        </div>
        {#if fmSentText}
          <div class="lb-bubble mine small"><span class="eyebrow">Your message</span>{fmSentText}</div>
        {/if}
      </section>
    {:else}
      <section class="lb-col" data-testid="lb-fm-reveal">
        <p class="eyebrow text-center">Message {fmReveal.index + 1} of {fmReveal.total}</p>
        {#key fmReveal.index}
          <article class="lb-ad panel-solid lb-slide-up">
            <span class="lb-photo" aria-hidden="true">{emojiFor(fmReveal.item.imageHint)}</span>
            <div class="min-w-0 flex-1">
              <p class="lb-eyebrow">{fmReveal.item.category}</p>
              <h2 class="lb-item-name">{fmReveal.item.name}</h2>
              <p class="lb-asking">{formatPrice(fmReveal.item.askingPrice)}</p>
              <p class="line-clamp-2 text-xs text-app-muted">{fmReveal.item.description}</p>
            </div>
          </article>
          <div class="lb-thread" aria-live="polite">
            <p class="lb-thread-from">
              <span class="lb-buyer-badge">#{fmReveal.buyerNo}</span>
              Buyer #{fmReveal.buyerNo}
              {#if fmRevealIsMine}<span class="chip">yours</span>{/if}
            </p>
            {#if !fmMessageShown && fmTypingShown}
              <div class="lb-bubble typing" aria-label="Typing"><span class="dots-loader"><span></span><span></span><span></span></span></div>
            {/if}
            {#if fmMessageShown}
              <p class="lb-bubble lb-bubble-in" data-testid="lb-fm-message">{fmReveal.message}</p>
            {/if}
            {#if fmReplyShown}
              <p class="lb-reply lb-bubble-in"><Icon name="check" /> Seen · “{sellerReply(fmReveal.message)}”</p>
            {/if}
          </div>
        {/key}
      </section>
    {/if}

    <!-- P5: "Ha!" reactions. Floats rise from here over the card above. -->
    <section class="lb-col lb-react-zone" data-testid="lb-fm-reactions" aria-label="React to this message">
      <div class="lb-react-floats">
        <LowballReactionFloats
          bind:this={fmFloats}
          slots={tvConnected ? 8 : 12}
          rise="7rem"
          size="0.95rem"
          lifeMs={1_100}
          band={[0.12, 0.88]}
          testid="lb-fm-floats"
        />
      </div>
      {#if fmRevealIsMine}
        <p class="lb-react-mine panel-solid" data-testid="lb-fm-react-mine">
          <Icon name="party" size="1.4rem" />
          <span>Your message — {tvConnected ? "eyes on the TV" : "watch reactions roll in"}.</span>
        </p>
      {:else}
        <div class="lb-react-row">
          {#each FM_REACTIONS as r, i (r.kind)}
            <button
              type="button"
              class="btn btn-secondary lb-react {r.kind}"
              disabled={!fmReactOpen || fmReactLeft === 0}
              on:click={() => fmReact(r.kind, i)}
              data-testid="lb-fm-react"
              data-kind={r.kind}
            >
              {#key bumpKey(r.kind)}
                <span class="lb-react-face"><Icon name={r.icon} size="1.7rem" /></span>
              {/key}
              <span>{r.label}</span>
            </button>
          {/each}
        </div>
      {/if}
      <div class="lb-react-meta">
        <p class="min-w-0 flex-1 text-xs font-semibold text-app-muted" data-testid="lb-fm-react-hint">
          {#if fmRevealIsMine}Reactions so far
          {:else if !fmMessageShown}Wait for the message…
          {:else if fmReactLeft === 0}All {FM_REACTION_CAP_PER_ENTRY} used
          {:else}Tap to react · {fmReactLeft} left{/if}
        </p>
        {#if fmReactTotal > 0}
          {#key fmReactTotal}
            <span class="chip lb-react-total" data-testid="lb-fm-react-total" aria-label={`${fmReactTotal} reactions`}>
              <span class="chip-icon"><Icon name="party" /></span>{fmReactTotal}
            </span>
          {/key}
        {/if}
        {#if !tvConnected}
          <button
            type="button"
            class="icon-btn icon-btn-sm"
            aria-pressed={fmSoundOn}
            aria-label={fmSoundOn ? "Reaction sounds on" : "Reaction sounds off"}
            on:click={toggleSound}
            data-testid="lb-fx-toggle"
          ><Icon name={fmSoundOn ? "speaker" : "speaker-off"} /></button>
        {/if}
      </div>
    </section>

  {:else if subPhase === "fm_voting"}
    <section class="lb-col" data-testid="lb-fm-vote">
      <div class="flex items-center justify-between gap-3">
        <h2 class="lb-title">Vote for the funniest</h2>
        <span class="chip lb-timer" class:urgent={fmVotingLeftMs > 0 && fmVotingLeftMs < 5000} role="timer">
          <span class="chip-icon"><Icon name="timer" /></span>{Math.ceil(fmVotingLeftMs / 1000)}s
        </span>
      </div>
      <p class="text-xs text-app-faint">{fmVotesIn > 0 ? `${fmVotesIn}/${fmTotalVoters} voted` : "Anonymous vote"}</p>

      {#if fmVotedFor}
        <div class="lb-voted panel-solid animate-pop-in" data-testid="lb-fm-vote-locked">
          <IconTile name="vote" size="2.75rem" />
          <div class="min-w-0 flex-1 text-left">
            <p class="eyebrow">Vote locked</p>
            <p class="truncate font-bold text-app-primary">{fmVotedEntry ? `Buyer #${fmVotedEntry.buyerNo}` : "Thanks!"}</p>
            {#if fmVotedEntry}<p class="line-clamp-2 text-xs text-app-muted">{fmVotedEntry.message}</p>{/if}
          </div>
          <Icon name="check" size={26} />
        </div>
      {:else}
        {#if fmVoteError}<p class="form-error" role="alert">{fmVoteError}</p>{/if}
        <div class="space-y-2">
          {#each fmBallot as entry (entry.playerId)}
            <button
              type="button"
              class="lb-ballot"
              class:selected={fmSelected === entry.playerId}
              aria-pressed={fmSelected === entry.playerId}
              disabled={fmVoteSending}
              on:click={() => fmSelect(entry.playerId)}
              data-testid="lb-fm-ballot-option"
              data-player-id={entry.playerId}
            >
              <span class="lb-ballot-photo" aria-hidden="true">{emojiFor(entry.item.imageHint)}</span>
              <span class="min-w-0 flex-1">
                <span class="lb-ballot-who">Buyer #{entry.buyerNo} · {entry.item.name}</span>
                <span class="lb-ballot-msg">{entry.message}</span>
              </span>
              {#if fmSelected === entry.playerId}<Icon name="check" size={22} />{/if}
            </button>
          {/each}
        </div>
        <div class="lb-lock-wrap">
          <button
            type="button"
            class="btn btn-success btn-lg btn-block"
            disabled={!fmSelected || fmVoteSending}
            on:click={fmLockVote}
            data-testid="lb-fm-lock-vote"
          ><Icon name="vote" mono /> {fmSelectedEntry ? `Lock in Buyer #${fmSelectedEntry.buyerNo}` : "Tap a message"}</button>
        </div>
      {/if}
    </section>

  {:else if subPhase === "fm_results" && fmResults}
    <section class="lb-col" data-testid="lb-fm-results">
      {#if practice}<span class="chip self-center" data-testid="lb-practice">Practice round — no points</span>{/if}

      {#if fmSkipCopy}
        <div class="lb-note panel-solid" data-testid="lb-fm-skipped">
          <IconTile name="team" size="2.75rem" />
          <div class="min-w-0 flex-1 text-left">
            <p class="font-bold text-app-primary">{fmSkipCopy.title}</p>
            <p class="text-xs text-app-muted">{fmSkipCopy.detail}</p>
          </div>
        </div>
      {/if}

      {#if fmWinnerEntries.length > 0}
        <div class="lb-winners panel-solid animate-pop-in" data-testid={fmWinnerEntries.length > 1 ? "lb-fm-tie" : "lb-fm-winner"}>
          <p class="lb-headline-title">
            {#if fmWinnerEntries.length > 1}<Icon name="tie" /> It's a tie!{:else}<Icon name="trophy" /> Funniest message{/if}
          </p>
          {#if tvConnected}
            <div class="flex flex-wrap items-center justify-center gap-2">
              {#each fmWinnerEntries as w (w.playerId)}
                <span class="chip">
                  <PlayerIcon player={playerFor(w.playerId)} size={22} />
                  <span class="font-bold text-app-primary">{w.playerName}</span>
                </span>
              {/each}
            </div>
          {:else}
            {#each fmWinnerEntries as w (w.playerId)}
              <div class="lb-winner-row">
                <PlayerIcon player={playerFor(w.playerId)} size={34} />
                <div class="min-w-0 flex-1 text-left">
                  <p class="truncate font-black text-app-primary">{w.playerName} <span class="text-xs font-semibold text-app-muted">was Buyer #{w.buyerNo}</span></p>
                  <p class="text-sm italic text-app-secondary">“{w.message}”</p>
                  <p class="text-xs font-bold lb-gold-text">{w.voteCount} vote{w.voteCount === 1 ? "" : "s"} · re: {w.itemName}</p>
                  {#if fmCrowdIds.includes(w.playerId)}
                    <span class="chip lb-crowd-chip mt-1" data-testid="lb-fm-crowd-badge">
                      <span class="chip-icon"><Icon name="party" /></span>Crowd favourite · {w.reactions} reaction{w.reactions === 1 ? "" : "s"}
                    </span>
                  {/if}
                </div>
              </div>
            {/each}
          {/if}
        </div>
      {:else if !fmSkipCopy && fmResults.entries.length > 0}
        <p class="lb-note panel-solid text-sm text-app-secondary">No votes this round.</p>
      {/if}

      {#if !tvConnected && fmCrowdOnly.length > 0}
        <div class="lb-crowd panel-solid animate-pop-in" data-testid="lb-fm-crowd">
          <p class="lb-crowd-title"><Icon name="party" /> Crowd favourite{fmCrowdOnly.length > 1 ? "s" : ""}</p>
          {#each fmCrowdOnly as c (c.playerId)}
            <div class="lb-winner-row">
              <PlayerIcon player={playerFor(c.playerId)} size={30} />
              <div class="min-w-0 flex-1 text-left">
                <p class="truncate font-black text-app-primary">{c.playerName} <span class="text-xs font-semibold text-app-muted">was Buyer #{c.buyerNo}</span></p>
                <p class="text-sm italic text-app-secondary">“{c.message}”</p>
                <p class="text-xs font-bold lb-crowd-text">{c.reactions} reaction{c.reactions === 1 ? "" : "s"} · {reactionSummary(c.reactionCounts)}</p>
              </div>
            </div>
          {/each}
          <p class="text-xs text-app-faint">Most reactions · bragging rights only.</p>
        </div>
      {/if}

      {#if fmMine}
        <div class="lb-headline panel-solid {fmMine.kind}" data-testid="lb-fm-my-score">
          <p class="eyebrow">
            {#if fmMine.kind === "won"}You won!
            {:else if fmMine.kind === "tied"}Tied for funniest!
            {:else}Your score{/if}
          </p>
          <p class="lb-points" class:zero={fmMine.points === 0}>+{fmMine.points}</p>
          {#if fmMine.entry}
            <div class="flex flex-wrap justify-center gap-1.5">
              {#each fmPointsBreakdown(fmMine.entry, fmMine.kind === "won" || fmMine.kind === "tied") as line}
                <span class="chip lb-bonus {line.kind}">
                  {#if line.kind === "rank"}<span class="chip-icon"><Icon name="vote" /></span>
                  {:else if line.kind === "shave"}<span class="chip-icon"><Icon name="trophy" /></span>{/if}
                  {line.label} +{line.points}
                </span>
              {/each}
              {#if fmMine.entry.reactions > 0}
                <span class="chip lb-crowd-chip" data-testid="lb-fm-my-reactions">
                  <span class="chip-icon"><Icon name="party" /></span>{fmMineIsCrowd ? "Crowd favourite · " : ""}{fmMine.entry.reactions} reaction{fmMine.entry.reactions === 1 ? "" : "s"}
                </span>
              {/if}
            </div>
          {:else}
            <p class="text-xs text-app-muted">No message this round.</p>
          {/if}
        </div>
      {/if}

      {#if tvConnected}
        <p class="eyebrow lb-eyebrow-icon self-center"><Icon name="tv" /> Full messages on the TV</p>
      {:else if fmResults.entries.length > 0}
        <ol class="space-y-2" aria-label="All messages">
          {#each fmResults.entries as entry, i (entry.playerId)}
            <li class="lb-msg-row lb-row-in" class:mine={entry.playerId === me?.id} style="animation-delay: {i * 60}ms">
              <div class="flex items-center gap-2">
                <PlayerIcon player={playerFor(entry.playerId)} size={24} />
                <span class="min-w-0 flex-1 truncate text-sm font-bold text-app-primary">
                  {entry.playerName} <span class="font-semibold text-app-faint">· Buyer #{entry.buyerNo}</span>
                </span>
                {#if fmResults.winners.includes(entry.playerId)}<Icon name="crown" label="Funniest" />{/if}
                {#if entry.reactions > 0}
                  <span
                    class="lb-react-count"
                    class:crowd={fmCrowdIds.includes(entry.playerId)}
                    aria-label={`${entry.reactions} reactions${fmCrowdIds.includes(entry.playerId) ? ", crowd favourite" : ""}`}
                  ><Icon name="party" /> {entry.reactions}</span>
                {/if}
                <span class="text-xs font-bold text-game-accent">{entry.voteCount} vote{entry.voteCount === 1 ? "" : "s"}</span>
                <span class="lb-row-pts">+{entry.points}</span>
              </div>
              <p class="mt-1 text-xs text-app-muted">{entry.itemName}</p>
              <p class="text-sm italic text-app-secondary">“{entry.message}”</p>
            </li>
          {/each}
        </ol>
      {/if}
    </section>
    {#if fmMine && (fmMine.kind === "won" || fmMine.kind === "tied") && !practice}<Confetti count={50} />{/if}
  {/if}
  </div>
</div>

<style>
  .lb-phone {
    --game-accent: #7ee07e;
    --game-accent-strong: #16a34a;
    --lb-good: #7ee07e;
    --lb-bad: #ff9aa5;
    --lb-gold: #ffd84d;
    --lb-gold-text: #ffd84d;
    --lb-orange: var(--pop-orange);
    --lb-crowd: var(--pop-pink);
    flex: 1;
    min-height: 0;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    overflow-y: auto;
    padding: 1.25rem 1rem 1.5rem;
  }
  :global(.light) .lb-phone {
    --game-accent: #15803d;
    --game-accent-strong: #166534;
    --lb-good: #15803d;
    --lb-bad: #b91c1c;
    --lb-gold-text: #8a5a00;
    --lb-orange: #c2410c;
    --lb-crowd: #be185d;
  }
  /* Centred when short, scrolls from the top when long. */
  .lb-body {
    margin-block: auto;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .lb-col {
    width: 100%;
    max-width: 24rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }
  .lb-col.wide { max-width: 28rem; }
  .lb-title {
    font-family: var(--font-display);
    font-size: 1.9rem;
    line-height: 1;
    letter-spacing: 0.03em;
    color: var(--text-primary);
  }
  .lb-eyebrow {
    font-size: 0.7rem;
    font-weight: 800;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--game-accent);
  }
  .lb-eyebrow-icon { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.75rem; }
  .lb-gold-text { color: var(--lb-gold-text); }
  .lb-bad-text { color: var(--lb-bad); }

  /* ── Listing card ─────────────────────────────────────────────── */
  .lb-ad {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    padding: 0.85rem;
  }
  .lb-photo {
    flex: none;
    display: grid;
    place-items: center;
    width: 5.5rem;
    height: 5.5rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-size: 3.4rem;
    line-height: 1;
  }
  .lb-photo.sm { width: 3.25rem; height: 3.25rem; font-size: 2rem; border-radius: var(--radius-sm); }
  .lb-item-name { font-size: 1.15rem; font-weight: 900; line-height: 1.15; color: var(--text-primary); }
  .lb-asking { margin-top: 0.15rem; font-size: 1.3rem; font-weight: 900; color: var(--game-accent); }
  .lb-asking.big { font-size: 1.6rem; }
  .lb-asking span { font-size: 0.7rem; font-weight: 700; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.1em; }
  .lb-clue { white-space: normal; }
  .lb-clue b { color: var(--text-primary); }

  /* ── Timer chip (P2: orange + pulse under 5 s) ────────────────── */
  .lb-timer { font-variant-numeric: tabular-nums; font-weight: 800; color: var(--text-primary); }
  .lb-timer.urgent {
    color: #1c0d02;
    background: var(--pop-orange);
    border-color: transparent;
    animation: lb-pulse 0.8s ease-in-out infinite;
  }

  /* ── Offer ────────────────────────────────────────────────────── */
  .lb-offer { display: flex; flex-direction: column; gap: 0.55rem; padding: 0.9rem; }
  .lb-offer-amount {
    font-family: var(--font-display);
    font-size: 3rem;
    line-height: 1;
    letter-spacing: 0.02em;
    text-align: center;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
    animation: lb-bump 140ms ease-out both;
  }
  .lb-slider-row { display: flex; align-items: center; gap: 0.6rem; }
  .lb-nudge {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.1rem;
    min-width: 3.25rem;
    min-height: 3.25rem;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-default);
    background: var(--bg-surface-alt);
    color: var(--text-secondary);
    font-size: 1.25rem;
    transition: transform 90ms ease;
  }
  .lb-nudge span { font-size: 0.65rem; font-weight: 800; }
  .lb-nudge:active:not(:disabled) { transform: scale(0.94); }
  .lb-nudge:disabled { opacity: 0.4; }
  .lb-range {
    flex: 1;
    min-width: 0;
    height: 2.75rem;
    accent-color: var(--game-accent-strong);
    cursor: pointer;
  }

  /* ── Locked offer / sent message ──────────────────────────────── */
  .lb-locked, .lb-yourbid {
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding: 1.25rem 1rem;
  }
  .lb-sent-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.3rem 0.75rem;
    border-radius: 9999px;
    font-size: 0.8rem;
    font-weight: 800;
    color: var(--text-primary);
    background: color-mix(in srgb, var(--game-accent) 18%, transparent);
    border: 1px solid color-mix(in srgb, var(--game-accent) 45%, transparent);
  }
  .lb-big-amount {
    font-family: var(--font-display);
    font-size: 3.25rem;
    line-height: 1;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }
  .lb-big-amount.muted { color: var(--text-faint); font-size: 2.4rem; }
  .lb-progress { width: 100%; display: flex; flex-direction: column; gap: 0.35rem; }
  .lb-bar { height: 0.6rem; border-radius: 9999px; background: var(--bg-surface-dim); overflow: hidden; }
  .lb-bar span {
    display: block;
    height: 100%;
    background: var(--game-accent-strong);
    transform-origin: left;
    transition: transform 300ms ease-out;
  }

  /* ── Verdict stamp (P3) ───────────────────────────────────────── */
  .lb-stamp {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 1rem;
    border: 3px solid currentColor;
    border-radius: 0.6rem;
    font-family: var(--font-display);
    font-size: 1.9rem;
    line-height: 1.1;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    transform: rotate(-6deg);
    animation: lb-stamp 340ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .lb-stamp.best { color: var(--lb-gold-text); }
  .lb-stamp.accepted { color: var(--lb-good); }
  .lb-stamp.rejected { color: var(--lb-bad); animation: lb-stamp 340ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both, lb-shake 380ms 340ms ease-in-out both; }

  /* ── Bid list (reveal + results) ──────────────────────────────── */
  .lb-reveal-head { display: flex; align-items: center; gap: 0.75rem; }
  .lb-bid-list { display: flex; flex-direction: column; gap: 0.4rem; }
  .lb-bid-row {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    min-height: 2.75rem;
    padding: 0.35rem 0.65rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    animation: lb-drop-row 260ms cubic-bezier(0.2, 0.9, 0.3, 1.25) backwards;
    transition: opacity 300ms ease, transform 300ms ease, border-color 300ms ease;
  }
  .lb-bid-row.mine { border: 2px solid var(--game-accent); }
  .lb-bid-row.rejected { opacity: 0.5; }
  .lb-bid-row.winner {
    border-color: var(--lb-gold);
    background: color-mix(in srgb, var(--lb-gold) 14%, var(--bg-surface-alt));
  }
  .lb-row-in { animation: lb-slide-x 280ms ease-out backwards; }
  .lb-bid-amount { font-weight: 900; font-variant-numeric: tabular-nums; color: var(--text-primary); }
  .lb-verdict-icon { display: inline-flex; font-size: 1.25rem; animation: lb-pop 260ms ease-out both; }
  .lb-rank { width: 1.75rem; flex: none; font-size: 0.8rem; font-weight: 800; color: var(--game-accent); text-align: center; }
  .lb-row-pts { font-size: 0.8rem; font-weight: 800; color: var(--lb-good); font-variant-numeric: tabular-nums; }
  .lb-row-pts.zero { color: var(--text-faint); }
  .lb-reserve-line {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.15rem 0;
    font-size: 0.72rem;
    font-weight: 900;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--lb-gold-text);
    animation: lb-sweep-in 500ms ease-out backwards;
    transform-origin: left;
  }
  .lb-reserve-line::before,
  .lb-reserve-line::after {
    content: "";
    flex: 1;
    border-top: 2px dashed var(--lb-gold);
  }

  /* ── Results headline (P4) ────────────────────────────────────── */
  .lb-headline {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 1.2rem 1rem;
    text-align: center;
    border-width: 2px;
  }
  .lb-headline.best, .lb-headline.won, .lb-headline.tied { border-color: var(--lb-gold); }
  .lb-headline.accepted, .lb-headline.voted { border-color: var(--lb-good); }
  .lb-headline.rejected { border-color: var(--lb-bad); }
  .lb-headline-title {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-family: var(--font-display);
    font-size: 2.2rem;
    line-height: 1;
    letter-spacing: 0.03em;
    color: var(--text-primary);
  }
  .lb-points {
    font-family: var(--font-display);
    font-size: 3.4rem;
    line-height: 1;
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .lb-points.zero { background: none; color: var(--text-faint); }
  .lb-bonus.shave { border-color: color-mix(in srgb, var(--pop-pink) 45%, var(--border-default)); }
  .lb-bonus.rank { border-color: color-mix(in srgb, var(--lb-gold) 55%, var(--border-default)); }

  /* ── FM browse ────────────────────────────────────────────────── */
  .lb-sticky {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0.5rem 0 0.6rem;
    background: var(--bg-base);
  }
  .lb-rush {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.85rem;
    font-weight: 800;
    color: var(--lb-orange);
    animation: lb-pop 300ms ease-out both;
  }
  .lb-tile {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-height: 44px;
    padding: 0.5rem;
    border-radius: var(--radius-md);
    border: 1px solid var(--border-default);
    background: var(--bg-surface-alt);
    text-align: left;
    transition: transform 100ms ease, border-color 160ms ease;
  }
  .lb-tile:active { transform: scale(0.97); border-color: var(--game-accent); }
  .lb-tile-photo {
    display: grid;
    place-items: center;
    height: 5.5rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-dim);
    font-size: 2.6rem;
  }
  .lb-tile-name {
    font-size: 0.85rem;
    font-weight: 800;
    line-height: 1.2;
    color: var(--text-primary);
    display: -webkit-box;
    -webkit-line-clamp: 2; line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .lb-tile-price { font-size: 0.85rem; font-weight: 900; color: var(--game-accent); }
  .lb-detail { overflow: hidden; padding: 0; }
  .lb-hero {
    position: relative;
    display: grid;
    place-items: center;
    height: 10rem;
    background: var(--bg-surface-alt);
    border-bottom: 1px solid var(--border-default);
  }
  .lb-hero-emoji { font-size: 5rem; line-height: 1; }
  .lb-hero-chip {
    position: absolute;
    top: 0.5rem;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.15rem 0.55rem;
    border-radius: 9999px;
    font-size: 0.7rem;
    font-weight: 700;
    color: var(--text-secondary);
    background: var(--bg-overlay);
    border: 1px solid var(--border-default);
  }
  .lb-hero-chip.left { left: 0.5rem; }
  .lb-hero-chip.right { right: 0.5rem; }
  .lb-fact { padding: 0.5rem; border-radius: var(--radius-sm); background: var(--bg-surface-alt); }
  .lb-fact p { font-size: 0.65rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-faint); }
  .lb-fact b { display: block; margin-top: 0.1rem; color: var(--text-secondary); }
  .lb-stars { display: flex; align-items: center; gap: 0.05rem; }
  .lb-stars .dim { opacity: 0.3; filter: grayscale(1); }

  /* ── FM writing (J-f) ─────────────────────────────────────────── */
  .lb-composer { display: flex; align-items: stretch; gap: 0.5rem; }
  .lb-textarea { flex: 1; min-width: 0; resize: none; min-height: 6.5rem; }
  .lb-send { flex: none; flex-direction: column; gap: 0.2rem; min-width: 4.5rem; padding-inline: 0.75rem; }

  /* ── FM chat bubbles (P5) ─────────────────────────────────────── */
  .lb-thread { display: flex; flex-direction: column; align-items: flex-start; gap: 0.5rem; }
  .lb-thread-from { display: flex; align-items: center; gap: 0.5rem; font-size: 0.85rem; font-weight: 800; color: var(--text-secondary); }
  .lb-buyer-badge {
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 900;
    color: #10240f;
    background: var(--game-accent);
  }
  :global(.light) .lb-buyer-badge { color: #ffffff; }
  .lb-bubble {
    max-width: 92%;
    padding: 0.75rem 0.95rem;
    border-radius: 1.1rem 1.1rem 1.1rem 0.3rem;
    font-size: 1.05rem;
    font-weight: 600;
    line-height: 1.35;
    color: var(--text-primary);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .lb-bubble.typing { padding: 0.6rem 0.9rem 0.5rem; }
  .lb-bubble.mine {
    align-self: center;
    border-radius: 1.1rem 1.1rem 0.3rem 1.1rem;
    background: color-mix(in srgb, var(--game-accent) 16%, var(--bg-surface-alt));
    border-color: color-mix(in srgb, var(--game-accent) 40%, var(--border-default));
  }
  .lb-bubble.small { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.9rem; }
  .lb-bubble-in { transform-origin: bottom left; animation: lb-bubble 420ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both; }
  .lb-reply {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.8rem;
    font-weight: 700;
    color: var(--text-muted);
  }
  .lb-mine-note { display: inline-flex; align-items: center; gap: 0.4rem; font-weight: 800; color: var(--game-accent); }
  .lb-slide-up { animation: lb-slide-up 420ms ease-out both; }

  /* ── FM ballot (E / P7) ───────────────────────────────────────── */
  .lb-ballot {
    width: 100%;
    display: flex;
    align-items: flex-start;
    gap: 0.7rem;
    min-height: 44px;
    padding: 0.7rem 0.8rem;
    border-radius: var(--radius-md);
    border: 2px solid var(--border-default);
    background: var(--bg-surface-alt);
    text-align: left;
    transition: transform 120ms ease, border-color 160ms ease, background-color 160ms ease;
  }
  .lb-ballot:active:not(:disabled) { transform: scale(0.98); }
  .lb-ballot.selected {
    border-color: var(--game-accent);
    background: color-mix(in srgb, var(--game-accent) 14%, var(--bg-surface-alt));
  }
  .lb-ballot-photo {
    flex: none;
    display: grid;
    place-items: center;
    width: 3rem;
    height: 3rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-dim);
    font-size: 1.8rem;
  }
  .lb-ballot-who { display: block; font-size: 0.72rem; font-weight: 800; color: var(--game-accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .lb-ballot-msg {
    display: -webkit-box;
    -webkit-line-clamp: 4; line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
    margin-top: 0.15rem;
    font-size: 0.95rem;
    font-weight: 600;
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }
  .lb-lock-wrap { position: sticky; bottom: 0.5rem; z-index: 1; }
  .lb-voted, .lb-note {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 0.85rem;
  }
  .lb-voted { border-color: color-mix(in srgb, var(--game-accent) 45%, var(--border-default)); }

  /* ── FM results ───────────────────────────────────────────────── */
  .lb-winners {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    padding: 1rem;
    border-width: 2px;
    border-color: var(--lb-gold);
  }
  .lb-winner-row { width: 100%; display: flex; align-items: flex-start; gap: 0.65rem; }
  .lb-msg-row {
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .lb-msg-row.mine { border: 2px solid var(--game-accent); }

  /* ── FM reactions (P5) ────────────────────────────────────────── */
  .lb-react-zone { position: relative; margin-top: 1rem; gap: 0.5rem; }
  /* Floats start two-thirds up the buttons and rise over the card above. */
  .lb-react-floats { position: absolute; left: 0; right: 0; top: 1.4rem; height: 0; z-index: 3; }
  .lb-react-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.6rem; }
  .lb-react {
    flex-direction: column;
    gap: 0.2rem;
    min-height: 4.5rem;
    padding: 0.55rem 0.4rem;
    font-size: 0.95rem;
    touch-action: manipulation;
  }
  .lb-react.ha {
    background-color: color-mix(in srgb, var(--pop-pink) 16%, var(--bg-surface-alt));
    border-color: color-mix(in srgb, var(--pop-pink) 50%, var(--border-default));
  }
  .lb-react.savage {
    background-color: color-mix(in srgb, var(--pop-orange) 16%, var(--bg-surface-alt));
    border-color: color-mix(in srgb, var(--pop-orange) 50%, var(--border-default));
  }
  .lb-react.cheap {
    background-color: color-mix(in srgb, var(--pop-teal) 16%, var(--bg-surface-alt));
    border-color: color-mix(in srgb, var(--pop-teal) 50%, var(--border-default));
  }
  .lb-react-face { display: inline-flex; animation: lb-react-bump 260ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both; }
  .lb-react-mine {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 4.5rem;
    padding: 0.75rem 1rem;
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-secondary);
  }
  .lb-react-meta { display: flex; align-items: center; gap: 0.5rem; min-height: 2.75rem; }
  .lb-react-total { color: var(--lb-crowd); font-weight: 800; animation: lb-react-bump 220ms ease-out both; }
  .lb-react-count { display: inline-flex; align-items: center; gap: 0.2rem; font-size: 0.75rem; font-weight: 800; color: var(--text-muted); }
  .lb-react-count.crowd { color: var(--lb-crowd); }
  .lb-crowd {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    padding: 1rem;
    border-width: 2px;
    border-color: color-mix(in srgb, var(--pop-pink) 55%, var(--border-default));
  }
  .lb-crowd-title {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-family: var(--font-display);
    font-size: 1.6rem;
    line-height: 1;
    letter-spacing: 0.03em;
    color: var(--text-primary);
  }
  .lb-crowd-text { color: var(--lb-crowd); }
  .lb-crowd-chip { border-color: color-mix(in srgb, var(--pop-pink) 45%, var(--border-default)); }

  /* ── Motion (transform/opacity only; reduced motion collapses it globally) */
  @keyframes lb-react-bump {
    0% { transform: scale(1.3); }
    100% { transform: scale(1); }
  }
  @keyframes lb-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
  @keyframes lb-bump { from { transform: scale(1.06); } to { transform: scale(1); } }
  @keyframes lb-stamp {
    0% { opacity: 0; transform: rotate(-6deg) scale(1.6); }
    100% { opacity: 1; transform: rotate(-6deg) scale(1); }
  }
  @keyframes lb-shake {
    0%, 100% { translate: 0 0; }
    25% { translate: -6px 0; }
    50% { translate: 5px 0; }
    75% { translate: -3px 0; }
  }
  @keyframes lb-drop-row {
    from { opacity: 0; transform: translateY(-0.75rem); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes lb-slide-x {
    from { opacity: 0; transform: translateX(-0.75rem); }
    to { opacity: 1; transform: translateX(0); }
  }
  @keyframes lb-slide-up {
    from { opacity: 0; transform: translateY(1.25rem); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes lb-pop {
    0% { opacity: 0; transform: scale(0.6); }
    70% { opacity: 1; transform: scale(1.12); }
    100% { opacity: 1; transform: scale(1); }
  }
  @keyframes lb-bubble {
    0% { opacity: 0; transform: scale(0.7) translateY(0.5rem); }
    100% { opacity: 1; transform: scale(1) translateY(0); }
  }
  @keyframes lb-sweep-in {
    from { opacity: 0; transform: scaleX(0.2); }
    to { opacity: 1; transform: scaleX(1); }
  }
</style>
