<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { backOut, cubicIn } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import WantedPosterCard, { type WantedPosterViewData } from "../../components/WantedPosterCard.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import type { IconName } from "../../lib/icons";
  import WantedMiniPoster from "../shared/WantedMiniPoster.svelte";
  import WantedPosterFit from "../shared/WantedPosterFit.svelte";
  import WantedStamp from "../shared/WantedStamp.svelte";
  import {
    carouselStepMs,
    fitGrid,
    joinNames,
    outlawPortrait,
    phaseEndsAtLocal,
    planRows,
    posterNumber,
    prefersReducedMotion,
    shareLeft,
    timerLabel,
  } from "../shared/wantedAd";
  import {
    createCueGate,
    createCueTimers,
    cueDelayMs,
    installWantedAudioUnlock,
    playPinThunk,
    playStamp,
    playWinnerSting,
    setWantedSoundEnabled,
    wantedSoundEnabled,
  } from "../shared/wantedAdFx";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  type SubPhase = "waiting" | "character_creation" | "submission" | "reveal" | "voting" | "result";
  type PosterData = WantedPosterViewData & { submittedAt: number };

  let subPhase: SubPhase = "waiting";
  let roundSkipped = false;
  let skipReason = "";

  let submittedCount = 0;
  let totalPlayers = 0;
  // Who has turned in this phase (sent with the progress count), so each tile
  // can say "Turned in" instead of every tile saying "Sketching outlaw".
  let submittedIds = new Set<string>();
  /** Who this phase waits for; anyone else is sitting it out. Null = unknown (everyone). */
  let expectedIds: Set<string> | null = null;
  let redeal = false;

  let revealPoster: PosterData | null = null;
  let revealIndex = 0;
  let revealTotal = 0;

  let votingPosters: PosterData[] = [];
  let votesIn = 0;
  let totalVoters = 0;
  let highlightIndex = 0;
  let highlightTimer: ReturnType<typeof setInterval> | null = null;

  let resultPosters: PosterData[] = [];
  let roundScores: Record<string, number> = {};
  let totalVotes = 0;
  let showConfetti = false;

  let timeLeft = 0;
  let phaseTotalSecs = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  let innerHeight = 720;
  let voteBoxW = 0;
  let voteBoxH = 0;
  let thumbsH = 0;

  const reduceMotion = prefersReducedMotion();

  // ── Sound: the TV plays the room's shared cues (each poster pinned to the
  // wall, the CAPTURED stamp, the winner's harmonica sting), timed to land
  // with the animations. Phones only add their own player's confirm. ──
  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  const cueOnce = createCueGate();
  const cues = createCueTimers();

  /** This round, for the replay guard (the practice round runs as round 1). */
  function roundCueKey(): string {
    return `${state.isPracticeRound ? "practice" : "round"}:${state.currentRound}`;
  }

  function toggleSound() {
    soundOn = !soundOn;
    setWantedSoundEnabled(soundOn);
  }

  /** Reveal: the new poster drops onto the wall, tilted, and settles. */
  function pinDrop(_node: Element, { duration = 420 }: { duration?: number } = {}) {
    return {
      duration: reduceMotion ? 0 : duration,
      easing: backOut,
      css: (t: number) => `opacity:${Math.min(1, t * 2)};transform:translateY(${((1 - t) * -6).toFixed(2)}vh) rotate(${(-4 + 3 * t).toFixed(2)}deg)`,
    };
  }

  /** …and the previous one slides off to the left. */
  function slideOff(_node: Element, { duration = 320 }: { duration?: number } = {}) {
    return {
      duration: reduceMotion ? 0 : duration,
      easing: cubicIn,
      css: (t: number) => `opacity:${t};transform:translateX(${((1 - t) * -8).toFixed(2)}vw) rotate(-1deg)`,
    };
  }

  /** Skew-safe: the server timestamp is only trusted while it agrees with this TV's clock. */
  function startTimer(serverTimestamp: number, durationMs: number) {
    clearTimer();
    const endsAt = phaseEndsAtLocal(Date.now(), serverTimestamp, durationMs);
    phaseTotalSecs = Math.max(0, durationMs) / 1000;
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

  function clearHighlight() {
    if (highlightTimer) {
      clearInterval(highlightTimer);
      highlightTimer = null;
    }
    highlightIndex = 0;
  }

  function readExpected(ids: unknown) {
    if (Array.isArray(ids)) expectedIds = new Set(ids.filter((id): id is string => typeof id === "string"));
  }

  function onCharacterCreationStart(data: { totalPlayers: number; durationMs: number; serverTimestamp: number; expectedIds?: string[] }) {
    subPhase = "character_creation";
    roundSkipped = false;
    skipReason = "";
    redeal = false;
    submittedCount = 0;
    submittedIds = new Set();
    expectedIds = null;
    readExpected(data.expectedIds);
    totalPlayers = data.totalPlayers;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onProgress(data: { submittedCount: number; submittedIds?: string[]; totalPlayers: number; expectedIds?: string[] }) {
    submittedCount = data.submittedCount;
    if (Array.isArray(data.submittedIds)) submittedIds = new Set(data.submittedIds);
    readExpected(data.expectedIds);
    totalPlayers = data.totalPlayers;
  }

  function onSubmissionStart(data: { totalPlayers: number; durationMs: number; serverTimestamp: number; expectedIds?: string[]; redeal?: boolean }) {
    subPhase = "submission";
    roundSkipped = false;
    skipReason = "";
    redeal = data.redeal === true;
    submittedCount = 0;
    submittedIds = new Set();
    expectedIds = null;
    readExpected(data.expectedIds);
    totalPlayers = data.totalPlayers;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onRevealStart(data: { totalPosters: number }) {
    clearTimer();
    clearHighlight();
    subPhase = "reveal";
    revealPoster = null;
    revealIndex = 0;
    revealTotal = data.totalPosters;
  }

  function onRevealPoster(data: { poster: PosterData; index: number; totalPosters: number; displayMs: number; serverTimestamp: number }) {
    subPhase = "reveal";
    revealPoster = data.poster;
    revealIndex = data.index + 1;
    revealTotal = data.totalPosters;
    startTimer(data.serverTimestamp, data.displayMs);
    // A resync replays the current poster: pin it (and thunk) only once.
    if (cueOnce(`${roundCueKey()}:pin:${data.index}`)) cues.after(cueDelayMs("pin", reduceMotion), playPinThunk);
  }

  function onVotingStart(data: { posters: PosterData[]; durationMs: number; serverTimestamp: number; totalVoters: number }) {
    clearHighlight();
    subPhase = "voting";
    votingPosters = data.posters;
    votesIn = 0;
    totalVoters = data.totalVoters;
    startTimer(data.serverTimestamp, data.durationMs);

    // The highlight walks the grid so every poster gets a turn in the window.
    const stepMs = carouselStepMs(votingPosters.length, data.durationMs);
    if (stepMs > 0) {
      highlightTimer = setInterval(() => {
        highlightIndex = (highlightIndex + 1) % Math.max(1, votingPosters.length);
      }, stepMs);
    }
  }

  function onVoteUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onRoundResult(data: { posters: PosterData[]; winnerAuthorIds: string[]; scores: Record<string, number>; totalVotes: number }) {
    clearTimer();
    clearHighlight();
    subPhase = "result";
    resultPosters = data.posters;
    roundScores = data.scores;
    totalVotes = data.totalVotes;
    const top = data.posters[0];
    showConfetti = !!top && top.isWinner === true && (top.voteCount ?? 0) > 0;
    // CAPTURED thumps on, then the harmonica: only for a poster that got votes.
    if (showConfetti && cueOnce(`${roundCueKey()}:result`)) {
      cues.after(cueDelayMs("stamp", reduceMotion), playStamp);
      cues.after(cueDelayMs("sting", reduceMotion), playWinnerSting);
    }
  }

  function onRoundSkipped(data: { reason: string }) {
    clearTimer();
    clearHighlight();
    cues.clear();
    roundSkipped = true;
    skipReason = data.reason;
  }

  onMount(() => {
    soundOn = wantedSoundEnabled();
    removeAudioUnlock = installWantedAudioUnlock();
    // GX-02: displays are read-only. A TV that (re)joins mid-round gets the
    // current sub-phase (with remaining time and progress counts) pushed by the
    // server's round-state sync, so it only has to listen.
    unsubs = [
      room.onMessage("wa_character_creation_start", onCharacterCreationStart),
      room.onMessage("wa_character_progress", onProgress),
      room.onMessage("wa_submission_start", onSubmissionStart),
      room.onMessage("wa_submission_progress", onProgress),
      room.onMessage("wa_reveal_start", onRevealStart),
      room.onMessage("wa_reveal_poster", onRevealPoster),
      room.onMessage("wa_voting_start", onVotingStart),
      room.onMessage("wa_vote_update", onVoteUpdate),
      room.onMessage("wa_round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearTimer();
    clearHighlight();
    cues.clear();
    removeAudioUnlock?.();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  function nameOf(id: string): string {
    return state.players.get(id)?.name ?? "a departed deputy";
  }

  type TileStatus = "done" | "working" | "out";
  function tileStatus(id: string, done: Set<string>, expected: Set<string> | null): TileStatus {
    if (done.has(id)) return "done";
    if (expected && !expected.has(id)) return "out";
    return "working";
  }

  $: roundLabel = getRoundProgressLabel(state);
  $: timerDisplay = timerLabel(timeLeft);
  $: timeShare = shareLeft(timeLeft, phaseTotalSecs);
  $: progressShare = totalPlayers > 0 ? Math.min(1, submittedCount / totalPlayers) : 0;
  $: practice = state.isPracticeRound;

  // ── Writing phases ──
  $: playerCards = [...state.players.values()];
  $: tileCols = playerCards.length <= 4 ? Math.max(1, playerCards.length) : playerCards.length <= 6 ? 3 : 4;
  $: tileIconPx = Math.round(innerHeight * (playerCards.length > 8 ? 0.045 : 0.06));
  $: writing = subPhase === "character_creation"
    ? {
        tone: "#f87171",
        eyebrow: roundLabel,
        title: "Invent your outlaws",
        blurb: "Name them, draw them, describe them. Each outlaw is handed to another player to write up — and they stay in town all game.",
        countLabel: "Outlaws turned in",
        working: "Sketching",
        steps: [
          { icon: "pencil", label: "Name them" },
          { icon: "palette", label: "Draw them" },
          { icon: "chat", label: "Describe them" },
        ] as { icon: IconName; label: string }[],
      }
    : {
        tone: "#fbbf24",
        eyebrow: `${roundLabel} · ${redeal ? "New deal" : "Poster writing"}`,
        title: redeal ? "Same outlaws, new bounties" : "Put a price on their head",
        blurb: redeal
          ? "The outlaws are back, reshuffled: everyone is writing up a different one this time."
          : "Everyone got somebody else's outlaw. They keep the portrait and write the condition, the bounty and the crime.",
        countLabel: "Posters turned in",
        working: "Writing",
        steps: [
          { icon: "flag", label: "The condition" },
          { icon: "coin", label: "The bounty" },
          { icon: "poster", label: "The crime" },
        ] as { icon: IconName; label: string }[],
      };

  // ── Reveal ──
  $: revealNumber = revealPoster ? posterNumber(revealPoster, revealIndex - 1) : revealIndex;

  // ── Voting: one numbered grid of mini posters, sized to fit (no scroll) ──
  $: voteGap = Math.round(innerHeight * 0.024);
  // A little headroom for the highlight's scale(1.04) and the number badges.
  $: voteFit = fitGrid(votingPosters.length, voteBoxW * 0.96, voteBoxH * 0.94, voteGap, 4 / 3, 3);
  $: highlighted = votingPosters.length > 0 ? votingPosters[Math.min(highlightIndex, votingPosters.length - 1)] : null;
  $: highlightedNumber = highlighted ? posterNumber(highlighted, Math.min(highlightIndex, votingPosters.length - 1)) : 0;
  $: votesShare = totalVoters > 0 ? Math.min(1, votesIn / totalVoters) : 0;

  // ── Results: winner large, the rest as rows ending in "+N more" ──
  $: topPoster = resultPosters[0] ?? null;
  $: topNumber = topPoster ? posterNumber(topPoster, 0) : 0;
  $: capturedWin = !!topPoster && topPoster.isWinner === true && (topPoster.voteCount ?? 0) > 0;
  $: winners = resultPosters.filter((poster) => poster.isWinner);
  $: others = resultPosters.slice(1).map((poster, index) => ({ poster, number: posterNumber(poster, index + 1) }));
  $: thumbRowH = innerHeight * 0.078;
  $: thumbGap = innerHeight * 0.012;
  $: thumbPlan = planRows(others.length, thumbsH, thumbRowH, thumbGap, 1);
  $: thumbIconPx = Math.round(innerHeight * 0.052);
  $: resultHeadline = winners.length === 0
    ? "No votes this round"
    : winners.length > 1
      ? `Tie! Posters ${joinNames(winners.map((poster, index) => `#${posterNumber(poster, index)}`))} share the bounty`
      : resultPosters.length === 1
        ? `Poster #${topNumber} takes it unopposed`
        : `Poster #${topNumber} wins the town vote`;
  // G28-2: round points and running totals are shown separately. Scores are
  // applied after the result screen, so the projected total is score + round
  // points (practice rounds award nothing).
  $: projectedTotal = (player: { id: string; score: number }) =>
    player.score + (practice ? 0 : roundScores[player.id] ?? 0);
  $: leaderboard = [...state.players.values()].sort((a, b) => projectedTotal(b) - projectedTotal(a)).slice(0, 5);
  $: boardIconPx = Math.round(innerHeight * 0.042);
</script>

<svelte:window bind:innerHeight />

<div class="wanted-tv-shell theme-dark" data-testid="wanted-ad-tv" style="--game-accent: #d97706; --game-accent-strong: #b45309;">
  {#if roundSkipped}
    <div class="tv-center text-center">
      <p class="tv-eyebrow">Sheriff's Office</p>
      <h2 class="tv-h2 ink">Round skipped</h2>
      <p class="tv-body ink-soft">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="tv-center text-center">
      <p class="tv-eyebrow">Sheriff's Office</p>
      <h2 class="tv-display ink">WANTED AD</h2>
      <p class="tv-body ink-soft max-w-[60vw]">Players invent outlaws, swap them around the room, write the posters, then vote for the funniest bounty on the board.</p>
    </div>

  {:else if subPhase === "character_creation" || subPhase === "submission"}
    <div class="tv-writing" style="--tone:{writing.tone}" data-testid={subPhase === "character_creation" ? "wa-tv-character" : "wa-tv-poster"}>
      <header class="tv-head">
        <div class="min-w-0">
          <p class="tv-eyebrow">{writing.eyebrow}</p>
          <h2 class="tv-h2 ink">{writing.title}</h2>
          <p class="tv-body ink-soft">{writing.blurb}</p>
        </div>
        <div class="tv-timer-box">
          <p class="tv-timer" class:low={timeLeft < 10}>{timerDisplay}</p>
          <p class="tv-small ink-faint">seconds left</p>
        </div>
      </header>

      <div class="tv-progress">
        <div class="flex items-baseline justify-between">
          <span class="tv-small uppercase tracking-[0.25em] ink-soft">{writing.countLabel}</span>
          <span class="tv-count ink tabular-nums">{submittedCount} / {totalPlayers}</span>
        </div>
        <div class="tv-bar" aria-hidden="true"><span style="transform:scaleX({progressShare})"></span></div>
      </div>

      <!-- A TV can't scroll: tiles go up to four across and shrink past eight players. -->
      <ul class="tv-tiles" style="grid-template-columns:repeat({tileCols}, minmax(0, 1fr))">
        {#each playerCards as player (player.id)}
          {@const status = tileStatus(player.id, submittedIds, expectedIds)}
          <li class="tv-tile status-{status}" class:animate-pop-in={status === "done"} data-testid="wa-tv-tile" data-status={status}>
            <PlayerIcon {player} size={tileIconPx} />
            <div class="min-w-0">
              <p class="tv-tile-name truncate">{player.name}</p>
              <p class="tv-tile-status truncate">
                {#if status === "done"}
                  <Icon name="check" /> Turned in
                {:else if status === "out"}
                  Sitting out
                {:else}
                  <span class="working-dot" aria-hidden="true"></span> {writing.working}
                {/if}
              </p>
            </div>
          </li>
        {/each}
      </ul>

      <ul class="tv-steps" aria-label="What to write">
        {#each writing.steps as step, i}
          <li class="tv-step"><span class="tv-step-num">{i + 1}</span><Icon name={step.icon} /> {step.label}</li>
        {/each}
      </ul>
    </div>

  {:else if subPhase === "reveal"}
    <div class="tv-reveal" data-testid="wa-tv-reveal">
      <aside class="reveal-aside">
        <p class="tv-eyebrow">{roundLabel} · Wanted wall</p>
        <h2 class="reveal-number ink" data-testid="wa-tv-reveal-number">Poster <span class="ink-gold">#{revealNumber}</span></h2>
        <p class="tv-body ink-soft tabular-nums">{revealIndex} of {revealTotal}</p>
        <ol class="reveal-pips" aria-hidden="true">
          {#each Array.from({ length: Math.max(0, revealTotal) }, (_, i) => i) as i}
            <li class:past={i < revealIndex - 1} class:current={i === revealIndex - 1}></li>
          {/each}
        </ol>
        <p class="tv-small ink-faint">Who wrote it stays secret until the results. Votes open after the last poster.</p>
      </aside>

      <div class="reveal-stage">
        {#if revealPoster}
          {#key revealIndex}
            <div class="reveal-pin" in:pinDrop|global out:slideOff>
              <WantedPosterFit width={540}>
                <div class="relative pt-3">
                  <span class="tack" aria-hidden="true"></span>
                  <WantedPosterCard poster={revealPoster} emphasis="showcase" />
                </div>
              </WantedPosterFit>
            </div>
          {/key}
        {/if}
        <div class="stage-bar" aria-hidden="true"><span style="transform:scaleX({timeShare})"></span></div>
      </div>
    </div>

  {:else if subPhase === "voting"}
    <div class="tv-voting" style="--tone:#e879f9" data-testid="wa-tv-voting">
      <header class="tv-head items-center">
        <div class="min-w-0">
          <p class="tv-eyebrow">{roundLabel} · Town vote</p>
          <h2 class="vote-title ink">Which poster steals the show?</h2>
        </div>
        <div class="flex items-center gap-[2vw] shrink-0">
          <div class="text-right">
            <p class="tv-small uppercase tracking-[0.25em] ink-soft">Votes in</p>
            <p class="tv-count ink tabular-nums" data-testid="wa-tv-votes-in">{votesIn} / {totalVoters}</p>
            <div class="tv-bar tv-bar-sm" aria-hidden="true" style="--tone:#e879f9"><span style="transform:scaleX({votesShare})"></span></div>
          </div>
          <p class="tv-timer" class:low={timeLeft < 10}>{timerDisplay}</p>
        </div>
      </header>

      <div class="vote-box" bind:clientWidth={voteBoxW} bind:clientHeight={voteBoxH}>
        {#if voteFit.tileW > 0}
          <ol class="vote-grid" style="grid-template-columns:repeat({voteFit.cols}, {voteFit.tileW}px);gap:{voteGap}px" data-testid="wa-tv-vote-grid">
            {#each votingPosters as poster, index (poster.authorId)}
              <li>
                <WantedMiniPoster
                  {poster}
                  number={posterNumber(poster, index)}
                  width={voteFit.tileW}
                  highlight={votingPosters.length > 1 && index === highlightIndex}
                  dim={votingPosters.length > 1 && index !== highlightIndex}
                />
              </li>
            {/each}
          </ol>
        {/if}
      </div>

      {#if highlighted}
        {#key highlightIndex}
          <p class="vote-caption animate-rise-in" data-testid="wa-tv-vote-caption">
            <span class="caption-num">#{highlightedNumber}</span>
            <span class="font-black uppercase tracking-wide">{highlighted.characterName || "Unknown Outlaw"}</span>
            {#if highlighted.condition}<span class="ink-gold"> · {highlighted.condition}</span>{/if}
            {#if highlighted.reason}<span class="ink-soft"> · Wanted for {highlighted.reason}</span>{/if}
          </p>
        {/key}
      {/if}
    </div>

  {:else if subPhase === "result"}
    {#if showConfetti}
      <Confetti count={70} />
    {/if}
    <div class="tv-results" style="--tone:#34d399" data-testid="wa-tv-results">
      <div class="winner-stage" data-testid="wa-tv-winner">
        {#if topPoster}
          <WantedPosterFit width={520}>
            <div class="relative">
              <WantedPosterCard
                poster={topPoster}
                emphasis="showcase"
                featuredLabel={`#${topNumber}`}
                showVoteCount
                showWinnerStamp={!capturedWin}
              />
              {#if capturedWin}
                <WantedStamp text="CAPTURED" size="4.2rem" testId="wa-tv-captured" />
              {/if}
            </div>
          </WantedPosterFit>
        {/if}
      </div>

      <div class="results-side">
        <header class="space-y-[1vh]">
          <p class="tv-eyebrow">{roundLabel} · Results</p>
          <h2 class="results-title ink">{resultHeadline}</h2>
          {#if topPoster && winners.length > 0}
            <div class="credit-line" data-testid="wa-tv-credit">
              {#if winners.length > 1}<span class="credit"><b>#{topNumber}</b></span>{/if}
              <span class="credit">
                <Icon name="villain" />
                Outlaw by
                <PlayerIcon player={state.players.get(topPoster.characterCreatorId) ?? null} size={boardIconPx} />
                <b>{nameOf(topPoster.characterCreatorId)}</b>
              </span>
              <span class="credit">
                <Icon name="pencil" />
                Poster by
                <PlayerIcon player={state.players.get(topPoster.authorId) ?? null} size={boardIconPx} />
                <b>{nameOf(topPoster.authorId)}</b>
              </span>
            </div>
          {/if}
          <p class="tv-small ink-faint">
            Total votes cast: {totalVotes}{practice ? " · Practice round: points don't count" : ""}
          </p>
        </header>

        <div class="results-body">
          <div class="thumbs" bind:clientHeight={thumbsH}>
            {#each others.slice(0, thumbPlan.shown) as entry, i (entry.poster.authorId)}
              <div class="thumb animate-rise-in" style="height:{thumbRowH}px;animation-delay:{i * 60}ms" data-testid="wa-tv-thumb">
                <span class="thumb-num">{entry.number}</span>
                <PlayerIcon player={outlawPortrait(entry.poster.characterName, entry.poster.characterCreatorId, entry.poster.portraitDesign)} size={thumbIconPx} />
                <div class="min-w-0 flex-1">
                  <p class="thumb-name truncate">{entry.poster.characterName || "Unknown Outlaw"}</p>
                  <p class="thumb-credit truncate">Poster by {nameOf(entry.poster.authorId)} · Outlaw by {nameOf(entry.poster.characterCreatorId)}</p>
                </div>
                <span class="pips" aria-label={`${entry.poster.voteCount ?? 0} votes`}>
                  {#each Array.from({ length: Math.min(entry.poster.voteCount ?? 0, 5) }, (_, i) => i) as pip (pip)}
                    <span class="pip"></span>
                  {/each}
                  {#if (entry.poster.voteCount ?? 0) > 5}<span class="pip-more">+{(entry.poster.voteCount ?? 0) - 5}</span>{/if}
                  {#if (entry.poster.voteCount ?? 0) === 0}<span class="pip-none">no votes</span>{/if}
                </span>
              </div>
            {/each}
            {#if thumbPlan.more > 0}
              <div class="thumb thumb-more" style="height:{thumbRowH}px" data-testid="wa-tv-thumbs-more">+{thumbPlan.more} more</div>
            {/if}
          </div>

          <div class="board">
            <p class="tv-small uppercase tracking-[0.25em] ink-soft mb-[1vh]">Scoreboard</p>
            <ol class="space-y-[1vh]">
              {#each leaderboard as player, i (player.id)}
                <li class="board-row">
                  <PlayerIcon {player} size={boardIconPx} />
                  <span class="flex-1 truncate font-semibold text-app-primary">{player.name}</span>
                  {#if !practice && (roundScores[player.id] ?? 0) > 0}
                    <span class="board-delta animate-pop-in" style="animation-delay:{300 + i * 90}ms">+{roundScores[player.id]}</span>
                  {/if}
                  <span class="board-total tabular-nums">{projectedTotal(player)}</span>
                </li>
              {/each}
            </ol>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Local only: mutes this TV's sound effects (never sent to the room). -->
  <button
    type="button"
    class="tv-sound"
    aria-pressed={soundOn}
    aria-label={soundOn ? "Sound effects on" : "Sound effects off"}
    title={soundOn ? "Sound effects on" : "Sound effects off"}
    on:click={toggleSound}
    data-testid="wanted-tv-sound-toggle"
  >
    <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.35em" />
  </button>
</div>

<style>
  .wanted-tv-shell {
    position: relative;
    flex: 1;
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    padding: 3.2vh 3vw;
    overflow: hidden;
    background:
      radial-gradient(circle at top, rgba(255, 205, 120, 0.16), transparent 30%),
      linear-gradient(180deg, #3b1808 0%, #1c0904 65%, #120603 100%);
  }

  /* Sound switch: tucked into the bottom-right corner, mostly in the shell's
     padding, quiet until hovered or focused. */
  .tv-sound {
    position: absolute;
    right: 0.5vw;
    bottom: 0.5vh;
    z-index: 6;
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    padding: 0;
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    background: rgba(0, 0, 0, 0.28);
    opacity: 0.55;
    transition: opacity 160ms ease;
  }
  .tv-sound:focus-visible {
    opacity: 1;
  }
  @media (hover: hover) and (pointer: fine) {
    .tv-sound:hover {
      opacity: 1;
    }
  }
  .tv-sound[aria-pressed="false"] {
    opacity: 0.8;
  }

  /* ── Type scale (vh so 1280×720 and 4:3 both fit) ── */
  .tv-eyebrow {
    margin: 0;
    font-size: clamp(0.8rem, 2.1vh, 1.2rem);
    font-weight: 800;
    letter-spacing: 0.3em;
    text-transform: uppercase;
    color: color-mix(in srgb, var(--tone, #fbbf24) 70%, #fff7ed);
  }
  /* Fixed inks: the shell stays dark in light mode (theme-dark), and the
     global .light accent overrides (text-amber-*, text-emerald-*, …) would
     turn Tailwind accent text dark-on-dark here. */
  .ink { color: #fff7ed; }
  .ink-soft { color: rgba(255, 247, 237, 0.84); }
  .ink-faint { color: rgba(255, 237, 213, 0.7); }
  .ink-gold { color: #fde047; }
  .tv-h2 {
    margin: 0.4vh 0 0;
    font-size: clamp(2rem, 7vh, 4rem);
    font-weight: 900;
    line-height: 1.02;
    letter-spacing: 0.04em;
  }
  .tv-display {
    margin: 0;
    font-family: var(--font-display);
    font-size: clamp(3.5rem, 16vh, 9rem);
    line-height: 0.9;
    letter-spacing: 0.16em;
  }
  .tv-body {
    margin: 1vh 0 0;
    font-size: clamp(1rem, 2.6vh, 1.5rem);
    line-height: 1.35;
  }
  .tv-small {
    margin: 0;
    font-size: clamp(0.75rem, 1.8vh, 1.05rem);
  }
  .tv-count {
    font-size: clamp(1.2rem, 3.6vh, 2.2rem);
    font-weight: 900;
    line-height: 1.1;
  }
  .tv-center {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1.5vh;
  }

  .tv-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 3vw;
  }
  .tv-timer-box {
    flex: none;
    text-align: right;
  }
  .tv-timer {
    margin: 0;
    min-width: 2.2ch;
    text-align: right;
    font-size: clamp(3rem, 11vh, 6rem);
    font-weight: 900;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    color: #fde047;
  }
  .tv-timer.low {
    color: #f87171;
    animation: tv-pulse 1s ease-in-out infinite;
  }
  @keyframes tv-pulse {
    50% { opacity: 0.55; }
  }

  .tv-bar {
    height: 1.4vh;
    margin-top: 0.8vh;
    border-radius: 999px;
    overflow: hidden;
    background: rgba(0, 0, 0, 0.35);
  }
  .tv-bar > span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--tone, #fbbf24);
    transform-origin: left center;
    transition: transform 500ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .tv-bar-sm {
    width: 12vw;
    height: 0.9vh;
  }

  /* ── Writing phases ── */
  .tv-writing {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 3vh;
    width: 100%;
    max-width: 1500px;
    margin: 0 auto;
  }
  .tv-progress {
    padding: 2vh 2vw;
    border-radius: 2.4vh;
    background: color-mix(in srgb, var(--tone) 12%, rgba(0, 0, 0, 0.3));
    border: 1px solid color-mix(in srgb, var(--tone) 35%, transparent);
  }
  .tv-tiles {
    display: grid;
    gap: 1.4vh 1.2vw;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .tv-tile {
    display: flex;
    align-items: center;
    gap: 1vw;
    min-width: 0;
    padding: 1.2vh 1vw;
    border-radius: 1.8vh;
    background: rgba(0, 0, 0, 0.25);
    border: 1px solid rgba(255, 255, 255, 0.1);
    transition: opacity 300ms ease, border-color 300ms ease;
  }
  .tv-tile.status-done {
    border-color: rgba(74, 222, 128, 0.55);
    background: rgba(22, 101, 52, 0.25);
  }
  .tv-tile.status-out {
    opacity: 0.5;
  }
  .tv-tile-name {
    margin: 0;
    font-size: clamp(0.95rem, 2.5vh, 1.45rem);
    font-weight: 900;
    color: #fde68a;
  }
  .tv-tile-status {
    display: flex;
    align-items: center;
    gap: 0.4em;
    margin: 0;
    font-size: clamp(0.7rem, 1.7vh, 1rem);
    font-weight: 700;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: rgba(255, 237, 213, 0.6);
  }
  .status-done .tv-tile-status {
    color: #86efac;
  }
  .working-dot {
    width: 0.6em;
    height: 0.6em;
    border-radius: 999px;
    background: var(--tone);
    animation: tv-pulse 1.4s ease-in-out infinite;
  }
  .tv-steps {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 1.2vh 2vw;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .tv-step {
    display: inline-flex;
    align-items: center;
    gap: 0.6em;
    padding: 1vh 1.4vw;
    border-radius: 999px;
    font-size: clamp(0.9rem, 2.3vh, 1.3rem);
    font-weight: 800;
    color: #fff7ed;
    background: rgba(0, 0, 0, 0.3);
    border: 1px solid rgba(255, 255, 255, 0.12);
  }
  .tv-step :global(.ic) {
    font-size: 1.3em;
  }
  .tv-step-num {
    display: grid;
    place-items: center;
    width: 1.6em;
    height: 1.6em;
    border-radius: 999px;
    font-size: 0.8em;
    color: #1c0904;
    background: var(--tone);
  }

  /* ── Reveal: pinned to the wanted wall ── */
  .tv-reveal {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 0.75fr) minmax(0, 1.25fr);
    grid-template-rows: minmax(0, 1fr);
    gap: 4vw;
    align-items: stretch;
  }
  .reveal-aside {
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 1.6vh;
    min-width: 0;
  }
  .reveal-number {
    margin: 0;
    font-family: var(--font-display);
    font-size: clamp(3rem, 15vh, 8.5rem);
    line-height: 0.9;
    letter-spacing: 0.04em;
  }
  .reveal-pips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.9vh;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .reveal-pips li {
    width: 1.6vh;
    height: 1.6vh;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.16);
    transition: transform 300ms ease, background-color 300ms ease;
  }
  .reveal-pips li.past {
    background: rgba(253, 224, 71, 0.55);
  }
  .reveal-pips li.current {
    background: #fde047;
    transform: scale(1.35);
  }
  .reveal-stage {
    position: relative;
    min-width: 0;
    min-height: 0;
    border-radius: 3vh;
    background:
      repeating-linear-gradient(90deg, rgba(0, 0, 0, 0.12) 0 2px, transparent 2px 9vh),
      linear-gradient(180deg, rgba(120, 60, 20, 0.35), rgba(60, 25, 8, 0.45));
    border: 1px solid rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }
  .reveal-pin {
    position: absolute;
    inset: 2.5vh 2vw 4vh;
  }
  .tack {
    position: absolute;
    top: 0;
    left: 50%;
    z-index: 5;
    width: 26px;
    height: 26px;
    margin-left: -13px;
    border-radius: 999px;
    background: radial-gradient(circle at 35% 30%, #ff9b8f, #d32f2f 55%, #7f1010);
    box-shadow: 0 4px 6px rgba(0, 0, 0, 0.5);
    animation: tack-pop 220ms 330ms cubic-bezier(0.2, 0.9, 0.3, 1.5) both;
  }
  @keyframes tack-pop {
    from { transform: scale(0); }
    to { transform: scale(1); }
  }
  .stage-bar {
    position: absolute;
    left: 2vw;
    right: 2vw;
    bottom: 1.6vh;
    height: 0.8vh;
    border-radius: 999px;
    overflow: hidden;
    background: rgba(0, 0, 0, 0.35);
  }
  .stage-bar > span {
    display: block;
    height: 100%;
    background: #fde047;
    transform-origin: left center;
    transition: transform 120ms linear;
  }

  /* ── Voting: numbered grid, highlight walks it ── */
  .tv-voting {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 2.2vh;
  }
  .vote-title {
    margin: 0.4vh 0 0;
    font-size: clamp(1.8rem, 5vh, 3rem);
    font-weight: 900;
    line-height: 1.05;
  }
  .vote-box {
    flex: 1;
    min-height: 0;
    display: grid;
    place-items: center;
  }
  .vote-grid {
    display: grid;
    justify-content: center;
    align-content: center;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .vote-caption {
    margin: 0;
    min-height: 6.4vh;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    text-align: center;
    font-size: clamp(0.95rem, 2.5vh, 1.45rem);
    line-height: 1.3;
    color: #fff7ed;
  }
  .caption-num {
    display: inline-block;
    margin-right: 0.5em;
    padding: 0 0.45em;
    border-radius: 999px;
    font-family: var(--font-display);
    color: #fff8ea;
    background: #8a2a10;
  }

  /* ── Results ── */
  .tv-results {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 0.85fr) minmax(0, 1.15fr);
    grid-template-rows: minmax(0, 1fr);
    gap: 3vw;
  }
  .winner-stage {
    position: relative;
    min-width: 0;
    min-height: 0;
  }
  .results-side {
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 2.4vh;
  }
  .results-title {
    margin: 0;
    font-size: clamp(1.8rem, 6vh, 3.4rem);
    font-weight: 900;
    line-height: 1.05;
  }
  .credit-line {
    display: flex;
    flex-wrap: wrap;
    gap: 1vh 2vw;
  }
  .credit {
    display: inline-flex;
    align-items: center;
    gap: 0.5em;
    font-size: clamp(0.95rem, 2.4vh, 1.4rem);
    color: #d1fae5;
  }
  .credit b {
    color: #fff;
  }
  .credit :global(.ic) {
    font-size: 1.25em;
  }
  .results-body {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    gap: 1.6vw;
  }
  .thumbs {
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 1.2vh;
    overflow: hidden;
  }
  .thumb {
    flex: none;
    display: flex;
    align-items: center;
    gap: 0.9vw;
    padding: 0 1vw;
    border-radius: 1.6vh;
    background: rgba(243, 227, 186, 0.1);
    border: 1px solid rgba(243, 227, 186, 0.22);
  }
  .thumb-num {
    display: grid;
    place-items: center;
    flex: none;
    min-width: 4vh;
    height: 4vh;
    border-radius: 999px;
    font-family: var(--font-display);
    font-size: 2.6vh;
    line-height: 1;
    color: #fff8ea;
    background: #8a2a10;
  }
  .thumb-name {
    margin: 0;
    font-size: clamp(0.85rem, 2.3vh, 1.35rem);
    font-weight: 900;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: #fef3c7;
  }
  .thumb-credit {
    margin: 0;
    font-size: clamp(0.7rem, 1.7vh, 1rem);
    color: rgba(254, 243, 199, 0.72);
  }
  .thumb-more {
    justify-content: center;
    font-size: clamp(0.9rem, 2.3vh, 1.35rem);
    font-weight: 800;
    color: #fde68a;
    border-style: dashed;
  }
  .pips {
    display: inline-flex;
    align-items: center;
    gap: 0.5vh;
    flex: none;
  }
  .pip {
    width: 1.5vh;
    height: 1.5vh;
    border-radius: 999px;
    background: #fde047;
    box-shadow: 0 0 0.6vh rgba(253, 224, 71, 0.6);
  }
  .pip-more,
  .pip-none {
    font-size: clamp(0.7rem, 1.7vh, 1rem);
    font-weight: 800;
    color: rgba(254, 243, 199, 0.75);
  }
  .board {
    min-height: 0;
    overflow: hidden;
    padding: 1.8vh 1.2vw;
    border-radius: 2.4vh;
    background: rgba(0, 0, 0, 0.28);
    border: 1px solid rgba(255, 255, 255, 0.1);
  }
  .board-row {
    display: flex;
    align-items: center;
    gap: 0.8vw;
    font-size: clamp(0.85rem, 2.2vh, 1.3rem);
  }
  .board-delta {
    font-size: 0.85em;
    font-weight: 800;
    color: #6ee7b7;
  }
  .board-total {
    min-width: 3ch;
    text-align: right;
    font-weight: 900;
    color: #ecfdf5;
  }
</style>
