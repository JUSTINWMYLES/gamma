<script lang="ts">
  /**
   * Paint Match — TV / Viewer component (display-only, never sends).
   *
   * Mixing: the target "drips in", with a playful colour name, the countdown,
   * and a sticker for every player that gets a check when they lock in.
   * Results: cards are revealed last place first, each with a "% match" bar;
   * the closest match lands last with a crown and confetti.
   *
   * Listens for:
   *   "color_target"   — { roundId, targetRGB: [r,g,b], endsInMs }
   *   "submit_count"   — { submitted, total, submittedIds, playerIds }
   *   "round_results"  — { roundId, targetRGB, rankings: [...] }
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    installPaintAudioUnlock,
    paintSoundEnabled,
    playRevealTick,
    playSubmitPop,
    setPaintSoundEnabled,
  } from "../shared/paintMatchFx";
  import { colourName, matchPercent, rgbCss } from "../shared/paintMix";
  import type { RGB } from "../shared/paintMix";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  interface Ranking {
    playerId: string;
    /** Sent with each ranking, so a player who dropped out keeps their name. */
    playerName?: string;
    mixRGB: RGB;
    distance: number;
    score: number;
    rank: number;
    noPaint?: boolean;
  }

  // ── State ──────────────────────────────────────────────────────
  let targetRGB: RGB | null = null;
  /** Bumped per round so the target swatch re-runs its drip-in. */
  let roundKey = 0;
  let submitCount = 0;
  let totalPlayers = 0;
  let submittedIds: string[] = [];
  let playerIds: string[] = [];
  let showResults = false;
  let rankings: Ranking[] = [];
  let showConfetti = false;
  let confettiTimer: ReturnType<typeof setTimeout> | null = null;
  let clap: HTMLAudioElement | null = null;

  $: resultsCompact = rankings.length > 8;
  /** Result-card size tier: up to 4 big cards in a row, 5–8 in two rows of 4, then compact. */
  $: resultsTier = rankings.length <= 4 ? "big" : resultsCompact ? "compact" : "mid";
  /** PlayerIcon takes pixels only: size it from the window height, in step with the vh-based cards. */
  $: resultIconPx = Math.round((innerHeight * (resultsTier === "big" ? 3.6 : resultsTier === "mid" ? 2.8 : 2.2)) / 100);
  $: resultsCols = rankings.length <= 4 ? Math.max(1, rankings.length) : resultsCompact ? 8 : 4;
  /** Gap between card reveals: the whole reveal stays near 2.2 s even for 16. */
  function revealStep(count: number): number {
    return count > 1 ? Math.min(420, Math.round(2200 / (count - 1))) : 0;
  }
  $: revealStepMs = revealStep(rankings.length);

  // Stickers: everyone still in the round (fallback: connected players).
  $: stickerIds = (playerIds.length > 0
    ? playerIds
    : [...state.players.values()].filter((p) => p.isConnected).map((p) => p.id)
  ).filter((id) => state.players.has(id));
  $: manyStickers = stickerIds.length > 8;
  let innerHeight = 720;
  $: stickerSize = Math.round((manyStickers ? 36 : 52) * Math.min(1.6, Math.max(0.75, innerHeight / 720)));

  // ── Timer (P12: counts down on this display's own clock) ──────
  let deadline = 0;
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  function refreshTimer() {
    if (deadline > 0) {
      timeLeft = Math.max(0, (deadline - Date.now()) / 1000);
    } else {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
    }
  }

  /** A ranking's name: the slot's, or the one the server kept for a player who dropped out. */
  function getPlayerName(playerId: string): string {
    const player = state.players.get(playerId);
    return player?.name ?? rankings.find((r) => r.playerId === playerId)?.playerName ?? "Player";
  }

  function rankIcon(rank: number): "medal-1" | "medal-2" | "medal-3" | null {
    if (rank === 1) return "medal-1";
    if (rank === 2) return "medal-2";
    if (rank === 3) return "medal-3";
    return null;
  }

  let revealTimers: Array<ReturnType<typeof setTimeout>> = [];
  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setPaintSoundEnabled(soundOn);
  }

  function clearConfetti() {
    if (confettiTimer) clearTimeout(confettiTimer);
    confettiTimer = null;
    for (const t of revealTimers) clearTimeout(t);
    revealTimers = [];
    showConfetti = false;
  }

  onMount(() => {
    soundOn = paintSoundEnabled();
    removeAudioUnlock = installPaintAudioUnlock();
    timerInterval = setInterval(refreshTimer, 200);
    try {
      clap = new Audio("/disco_clap.wav");
      clap.volume = 0.7;
    } catch {
      clap = null;
    }

    // GX-02: displays never send messages. If this TV (re)joined mid-round,
    // the server pushes the round snapshot (target colour, submit count,
    // results) to it shortly after it joins — handled by the listeners below.

    unsubs.push(room.onMessage("color_target", (msg: { roundId: number; targetRGB: RGB; endsInMs?: number }) => {
      const sameRound = !!targetRGB && targetRGB.join(",") === msg.targetRGB.join(",");
      targetRGB = msg.targetRGB;
      if (typeof msg.endsInMs === "number" && Number.isFinite(msg.endsInMs)) {
        deadline = Date.now() + Math.max(0, msg.endsInMs);
      }
      refreshTimer();
      if (sameRound) return;
      roundKey += 1;
      showResults = false;
      rankings = [];
      submitCount = 0;
      submittedIds = [];
      clearConfetti();
    }));

    unsubs.push(room.onMessage("submit_count", (msg: {
      submitted: number;
      total: number;
      submittedIds?: string[];
      playerIds?: string[];
    }) => {
      const prevSubmitted = submitCount;
      submitCount = msg.submitted;
      totalPlayers = msg.total;
      if (Array.isArray(msg.submittedIds)) submittedIds = msg.submittedIds;
      if (Array.isArray(msg.playerIds)) playerIds = msg.playerIds;
      if (!showResults && msg.submitted > prevSubmitted) playSubmitPop();
    }));

    unsubs.push(room.onMessage("round_results", (msg: {
      roundId: number;
      targetRGB: RGB;
      rankings: Ranking[];
    }) => {
      const firstShow = !showResults;
      rankings = msg.rankings;
      if (msg.targetRGB) targetRGB = msg.targetRGB;
      showResults = true;
      if (!firstShow || rankings.length === 0) return;
      clearConfetti();
      const stepMs = revealStep(rankings.length);
      for (let i = 0; i < rankings.length; i++) {
        const idx = i;
        revealTimers.push(setTimeout(() => playRevealTick(idx, rankings.length), idx * stepMs));
      }
      const winnerScored = rankings.some((r) => r.rank === 1 && !r.noPaint);
      confettiTimer = setTimeout(() => {
        confettiTimer = null;
        if (!winnerScored) return;
        showConfetti = true;
        if (paintSoundEnabled()) clap?.play().catch(() => {});
      }, Math.max(0, rankings.length - 1) * stepMs + 250);
    }));

    return () => {
      if (timerInterval) clearInterval(timerInterval);
    };
  });

  onDestroy(() => {
    if (timerInterval) clearInterval(timerInterval);
    clearConfetti();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    if (clap) {
      clap.pause();
      clap.src = "";
      clap = null;
    }
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<svelte:window bind:innerHeight />

<div class="relative flex-1 min-h-0 overflow-hidden flex flex-col bg-app-base" data-testid="paint-match-tv" style="--game-accent: #f472b6; --game-accent-strong: #ec4899;">
  {#if showResults && rankings.length > 0}
    <!-- ── Results reveal: last place first, the winner lands last ── -->
    {#if showConfetti}
      <Confetti count={40} />
    {/if}
    <!-- A TV can't scroll: the target sits beside the cards, which go four
         across up to eight players and eight across (compact) beyond that. -->
    <div class="flex-1 min-h-0 flex items-center justify-center gap-[4vw] px-8 py-[4vh]" data-testid="pm-tv-results">
      <!-- Target colour reference -->
      <div class="flex flex-none flex-col items-center gap-[1.6vh] text-center">
        <p class="tv-eyebrow text-app-muted">Target</p>
        <div
          class="rounded-3xl target-ring shadow-2xl {resultsTier === 'big' ? 'h-[27vh] w-[27vh]' : 'h-[22vh] w-[22vh]'}"
          style="background:{rgbCss(targetRGB)}"
          data-testid="pm-tv-results-target"
        ></div>
        {#if targetRGB}<p class="tv-caption text-app-secondary">{colourName(targetRGB)}</p>{/if}
        <p class="tv-round font-black text-app-primary">{getRoundProgressLabel(state)}</p>
      </div>

      <!-- Rankings grid (best first; revealed bottom-up) -->
      <div
        class="results-grid tier-{resultsTier} grid min-w-0 flex-1"
        style="grid-template-columns: repeat({resultsCols}, minmax(0, 1fr));"
      >
        {#each rankings as result, index (result.playerId)}
          {@const player = state.players.get(result.playerId)}
          {@const icon = rankIcon(result.rank)}
          {@const pct = result.noPaint ? 0 : matchPercent(result.score)}
          <div
            class="result-card relative flex min-w-0 flex-col items-center rounded-2xl bg-app-surface border-2
              {result.rank === 1 ? 'border-game-accent winner' : 'border-app'}"
            style="--d:{(rankings.length - 1 - index) * revealStepMs}ms;--p:{pct / 100}"
            data-testid="pm-tv-result-card"
            data-rank={result.rank}
          >
            {#if result.rank === 1}
              <span class="crown" aria-hidden="true"><Icon name="crown" size="var(--rc-crown)" /></span>
            {/if}

            <!-- Rank -->
            <span class="rank-slot">
              {#if icon}
                <Icon name={icon} size="var(--rc-rank)" label="Rank {result.rank}" />
              {:else}
                <span class="rank-num font-black text-app-faint">{result.rank}</span>
              {/if}
            </span>

            <!-- Player -->
            <div class="flex w-full min-w-0 items-center justify-center gap-1.5">
              {#if player}<PlayerIcon {player} size={resultIconPx} />{/if}
              <p class="rc-name min-w-0 truncate font-bold text-app-primary">
                {getPlayerName(result.playerId)}
              </p>
            </div>

            <!-- Their mix -->
            <div
              class="mix-swatch rc-swatch"
              style="background:{rgbCss(result.mixRGB)}"
            ></div>

            <!-- % match -->
            <div class="match-track rc-track w-full" aria-hidden="true">
              <div class="match-fill"></div>
            </div>
            <p class="rc-pct font-black tabular-nums text-app-primary">
              {#if result.noPaint}<span class="rc-sub font-semibold text-app-faint">no paint</span>{:else}{pct}% <span class="rc-sub font-semibold text-app-muted">match</span>{/if}
            </p>
            <p class="rc-sub font-bold text-app-muted">+{result.score}</p>
          </div>
        {/each}
      </div>
    </div>

  {:else if targetRGB}
    <!-- ── Target colour display ────────────────────────────────── -->
    <!-- Sized to the screen height so 1280×720 fits without scrolling. -->
    <div class="flex-1 min-h-0 flex flex-col items-center justify-center gap-[2vh] px-8 py-[3.5vh]">
      <p class="tv-eyebrow text-app-muted">Match this colour</p>

      {#key roundKey}
        <div class="target-stage">
          <span class="target-ripple" style="background:{rgbCss(targetRGB)}" aria-hidden="true"></span>
          <div
            class="target-swatch rounded-[2rem] target-ring shadow-2xl"
            style="background:{rgbCss(targetRGB)}"
            data-testid="tv-target-swatch"
          ></div>
        </div>
      {/key}
      <p class="tv-caption text-app-secondary" data-testid="pm-tv-colour-name">{colourName(targetRGB)}</p>

      <p
        class="text-[clamp(2.5rem,8vh,3.75rem)] leading-none font-black font-mono tabular-nums {timeLeft < 10 ? 'text-red-400' : 'text-app-primary'}"
        data-testid="tv-timer"
      >{Math.ceil(timeLeft)}</p>

      <!-- Who's still mixing (P4) -->
      <!-- 16 stickers at 8vh + 1vw gaps fit one row at 1280×720. -->
      <ul class="flex flex-wrap items-start justify-center gap-x-[1vw] gap-y-[1vh] max-w-[92vw]" data-testid="pm-tv-stickers">
        {#each stickerIds as id (id)}
          {@const player = state.players.get(id)}
          {@const done = submittedIds.includes(id)}
          <li class="sticker flex flex-col items-center" class:done style="width:{manyStickers ? '8vh' : '13vh'}" data-testid="pm-tv-sticker" data-done={done}>
            <span class="relative inline-flex">
              <span class="sticker-ring" aria-hidden="true"></span>
              <span class="sticker-avatar inline-flex" class:hop={done}>
                <PlayerIcon {player} size={stickerSize} />
              </span>
              {#if done}
                <span class="check-badge" aria-hidden="true"><Icon name="check" size={manyStickers ? "1rem" : "1.35rem"} /></span>
              {/if}
            </span>
            <span class="sticker-name w-full truncate text-center {done ? 'text-app-primary' : 'text-app-muted'}">{player?.name ?? "Player"}</span>
          </li>
        {/each}
      </ul>
      <p class="tv-small text-app-muted" data-testid="pm-tv-submit-count">
        {submitCount}/{totalPlayers} locked in · {getRoundProgressLabel(state)}
      </p>
    </div>

  {:else}
    <!-- ── Waiting ──────────────────────────────────────────────── -->
    <div class="flex-1 flex flex-col items-center justify-center gap-4">
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
      <p class="text-2xl text-app-faint">Mixing a mystery colour…</p>
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="pm-tv-sound" on:click={toggleSound} />
</div>

<style>
  .tv-eyebrow {
    font-size: clamp(0.8rem, 2vh, 1.1rem);
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.24em;
  }
  .tv-caption {
    font-family: var(--font-display);
    font-size: clamp(1.4rem, 4.2vh, 2.4rem);
    line-height: 1;
    letter-spacing: 0.04em;
  }
  .tv-round {
    font-size: clamp(1rem, 3vh, 1.6rem);
  }
  .tv-small {
    font-size: clamp(0.8rem, 1.9vh, 1.05rem);
  }
  .target-ring {
    border: 4px solid color-mix(in srgb, var(--text-primary) 18%, transparent);
  }

  /* ── Target drips in (V3) ──────────────────────────────────────── */
  .target-stage {
    position: relative;
    display: grid;
    place-items: center;
  }
  .target-swatch {
    width: min(20rem, 38vh);
    height: min(20rem, 38vh);
    animation: target-in 560ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .target-ripple {
    position: absolute;
    inset: 0;
    border-radius: 2rem;
    opacity: 0;
    animation: target-ripple 900ms ease-out 200ms both;
    pointer-events: none;
  }
  @keyframes target-in {
    0% { opacity: 0; transform: translateY(-6vh) scale(0.86, 0.8); }
    55% { opacity: 1; transform: translateY(0) scale(1.04, 0.95); }
    80% { transform: scale(0.99, 1.02); }
    100% { opacity: 1; transform: none; }
  }
  @keyframes target-ripple {
    0% { opacity: 0.5; transform: scale(1); }
    100% { opacity: 0; transform: scale(1.28); }
  }

  /* ── Player stickers (V2) ──────────────────────────────────────── */
  .sticker-name {
    margin-top: 0.4vh;
    font-size: clamp(0.7rem, 1.7vh, 0.95rem);
    font-weight: 700;
  }
  .sticker-avatar {
    border-radius: 9999px;
    opacity: 0.72;
    transition: opacity 250ms ease;
  }
  .sticker.done .sticker-avatar {
    opacity: 1;
  }
  .sticker-avatar.hop {
    animation: sticker-hop 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  .sticker-ring {
    position: absolute;
    inset: -4px;
    border-radius: 9999px;
    border: 3px solid var(--game-accent);
    opacity: 0;
    transform: scale(0.85);
    transition: opacity 250ms ease, transform 300ms cubic-bezier(0.2, 0.9, 0.3, 1.3);
  }
  .sticker.done .sticker-ring {
    opacity: 1;
    transform: scale(1);
  }
  /* The check icon is itself a lime disc; the base-coloured rim lifts it
     off the sticker. */
  .check-badge {
    position: absolute;
    right: -0.4rem;
    bottom: -0.3rem;
    display: grid;
    place-items: center;
    border-radius: 9999px;
    background: var(--bg-base);
    box-shadow: 0 0 0 2px var(--bg-base);
    animation: badge-pop 320ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes sticker-hop {
    0% { transform: translateY(0) scale(1); }
    40% { transform: translateY(-0.9vh) scale(1.08); }
    100% { transform: translateY(0) scale(1); }
  }
  @keyframes badge-pop {
    0% { opacity: 0; transform: scale(0.5) rotate(-20deg); }
    70% { opacity: 1; transform: scale(1.12) rotate(4deg); }
    100% { opacity: 1; transform: scale(1) rotate(0); }
  }

  /* ── Results reveal (V1) ───────────────────────────────────────── */
  .result-card {
    animation: card-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) var(--d) both;
  }
  .result-card.winner {
    animation: winner-in 620ms cubic-bezier(0.2, 0.9, 0.3, 1.3) var(--d) both;
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--game-accent) 28%, transparent), 0 18px 40px -18px rgba(0, 0, 0, 0.6);
  }
  .crown {
    position: absolute;
    top: 0;
    left: 50%;
    transform: translate(-50%, -62%);
    animation: crown-drop 520ms cubic-bezier(0.2, 0.9, 0.3, 1.4) calc(var(--d) + 380ms) both;
    filter: drop-shadow(0 4px 6px rgba(0, 0, 0, 0.35));
  }
  .mix-swatch {
    border: 2px solid color-mix(in srgb, var(--text-primary) 18%, transparent);
  }
  /* Result cards scale with the screen: sizes per tier, in vh. */
  .results-grid {
    --rc-pad: 2.2vh; --rc-crown: 6vh; --rc-rank: 4.8vh; --rc-name: 2.6vh;
    --rc-swatch: 20vh; --rc-track: 1.2vh; --rc-pct: 4vh; --rc-sub: 2vh;
    gap: 2vh;
    max-width: 76vw;
  }
  .results-grid.tier-mid {
    --rc-pad: 1.4vh; --rc-crown: 4.4vh; --rc-rank: 3.4vh; --rc-name: 2.1vh;
    --rc-swatch: 11vh; --rc-track: 0.9vh; --rc-pct: 3vh; --rc-sub: 1.6vh;
    gap: 1.6vh;
  }
  .results-grid.tier-compact {
    --rc-pad: 0.9vh; --rc-crown: 3vh; --rc-rank: 2.6vh; --rc-name: 1.6vh;
    --rc-swatch: 6.5vh; --rc-track: 0.6vh; --rc-pct: 2.1vh; --rc-sub: 1.25vh;
    gap: 1vh;
  }
  .result-card { padding: var(--rc-pad); gap: calc(var(--rc-pad) * 0.55); }
  .rank-slot { display: flex; align-items: center; justify-content: center; height: var(--rc-rank); }
  .rank-num { font-size: calc(var(--rc-rank) * 0.8); line-height: 1; }
  .rc-name { font-size: var(--rc-name); }
  .rc-swatch {
    width: var(--rc-swatch);
    height: var(--rc-swatch);
    max-width: 100%;
    border-radius: calc(var(--rc-swatch) * 0.16);
  }
  .rc-track { height: var(--rc-track); }
  .rc-pct { font-size: var(--rc-pct); line-height: 1.1; }
  .rc-sub { font-size: var(--rc-sub); }
  .match-track {
    border-radius: 9999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .match-fill {
    height: 100%;
    width: 100%;
    border-radius: 9999px;
    background: linear-gradient(90deg, var(--pop-pink), var(--pop-yellow));
    transform-origin: left center;
    transform: scaleX(var(--p));
    animation: bar-grow 700ms cubic-bezier(0.2, 0.8, 0.2, 1) calc(var(--d) + 250ms) both;
  }
  @keyframes card-in {
    from { opacity: 0; transform: translateY(18px) scale(0.96); }
    to { opacity: 1; transform: none; }
  }
  @keyframes winner-in {
    0% { opacity: 0; transform: scale(0.7); }
    60% { opacity: 1; transform: scale(1.08); }
    100% { opacity: 1; transform: scale(1); }
  }
  @keyframes crown-drop {
    0% { opacity: 0; transform: translate(-50%, -160%) rotate(-18deg); }
    100% { opacity: 1; transform: translate(-50%, -62%) rotate(0); }
  }
  @keyframes bar-grow {
    from { transform: scaleX(0); }
    to { transform: scaleX(var(--p)); }
  }

  /* Reduced motion: no stagger, no drip — everything shows its end state. */
  @media (prefers-reduced-motion: reduce) {
    .result-card,
    .result-card.winner,
    .crown,
    .match-fill {
      animation-delay: 0s;
    }
    .target-ripple {
      display: none;
    }
  }
</style>
