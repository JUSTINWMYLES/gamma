<script lang="ts">
  /**
   * TV game component for "Tap Speed" (registry-03). Display only.
   *
   * - Bracket overview / between rounds: the left/right tree with a centred
   *   final (TapSpeedBracketTree). Between rounds the tree replays the round
   *   that just ended: winners' stickers travel along the connectors into
   *   their next heats, then the next round lights up (V7).
   * - A round: every heat plays at once, so the TV is a mosaic of live heat
   *   cards — stickers, live counts, "fuel" bars, "+n" bursts, a shared timer,
   *   and a WINNER stamp on each heat as it is decided.
   * - Champion: crown, sticker, confetti.
   *
   * Sized in vh/clamp() for 1280×720 and up; nothing scrolls (16 players =
   * 8 heat cards in a 4×2 grid).
   *
   * Server messages listened:
   *   tap_bracket_init, tap_wave_start, tap_countdown, tap_timer_start,
   *   tap_counts, tap_heat_result, tap_bracket_round_advance,
   *   tap_tournament_complete, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TapSpeedBracketTree from "../shared/TapSpeedBracketTree.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    installTapAudioUnlock,
    playCountBeep,
    playFinishWhistle,
    playWinChime,
    setTapSoundEnabled,
    tapSoundEnabled,
  } from "../shared/tapSpeedFx";
  import {
    advanceRule,
    getTapSpeedTimeRemainingSecs,
    mergeTapCounts,
    waveTitle,
  } from "../tapSpeedRealtime";
  import type {
    TapChampionPayload,
    TapCountTable,
    TapCountsPayload,
    TapHeatResultPayload,
    TapHeatStanding,
    TapTimerStartPayload,
    TapWaveStartPayload,
  } from "../tapSpeedRealtime";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Phase ───────────────────────────────────────────────────────

  type Phase = "waiting" | "overview" | "wave" | "advance" | "champion";
  type WavePhase = "preview" | "countdown" | "live" | "result";
  let phase: Phase = "waiting";
  let wavePhase: WavePhase = "preview";

  let totalPlayers = 0;
  let totalWaves = 0;
  let wave: TapWaveStartPayload | null = null;
  let counts: TapCountTable = {};
  let results: Record<string, TapHeatResultPayload> = {};
  let nextRound = 0;
  let champion: TapChampionPayload | null = null;
  let finalResult: TapHeatResultPayload | null = null;
  let roundSkipped = false;
  let skipReason = "";

  let countdownValue = 0;
  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  let durationMs = 0;
  let endsAt = 0;
  let timeRemaining = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  // "+n" bursts (V1): at most one every 350 ms per player, carrying the sum.
  interface Bump { key: number; n: number }
  let bumps: Record<string, Bump> = {};
  let pendingBump: Record<string, number> = {};
  let lastBumpAt: Record<string, number> = {};
  let bumpSeq = 0;

  let reducedMotion = false;
  let winH = 720;

  // ── Timers ──────────────────────────────────────────────────────

  function startTimer(ms: number, end: number): void {
    clearTimer();
    durationMs = ms;
    endsAt = end;
    timeRemaining = getTapSpeedTimeRemainingSecs(endsAt);
    timerInterval = setInterval(() => {
      timeRemaining = getTapSpeedTimeRemainingSecs(endsAt);
    }, 50);
  }

  function clearTimer(): void {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function clearCountdown(): void {
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  }

  // ── Message handlers ────────────────────────────────────────────

  function onBracketInit(data: { totalPlayers: number; totalWaves: number }): void {
    if (phase === "waiting") phase = "overview";
    totalPlayers = data.totalPlayers;
    totalWaves = data.totalWaves;
  }

  function onWaveStart(data: TapWaveStartPayload): void {
    wave = data;
    if (data.totalWaves) totalWaves = data.totalWaves;
    phase = "wave";
    wavePhase = "preview";
    counts = {};
    results = {};
    bumps = {};
    pendingBump = {};
    lastBumpAt = {};
    timeRemaining = 0;
    durationMs = 0;
    clearTimer();
    clearCountdown();
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setTapSoundEnabled(soundOn);
  }

  function onCountdown(data: { seconds: number }): void {
    wavePhase = "countdown";
    countdownValue = data.seconds;
    if (countdownValue > 0) playCountBeep(false);
    clearCountdown();
    countdownInterval = setInterval(() => {
      countdownValue--;
      if (countdownValue > 0) playCountBeep(false);
      else clearCountdown();
    }, 1000);
  }

  function onTimerStart(data: TapTimerStartPayload): void {
    if (wavePhase === "result") return;
    const fresh = wavePhase !== "live";
    wavePhase = "live";
    clearCountdown();
    countdownValue = 0;
    startTimer(data.durationMs, data.endsAt);
    if (fresh) playCountBeep(true);
  }

  function onTapCounts(data: TapCountsPayload): void {
    const prev = counts;
    counts = mergeTapCounts(counts, data);
    if (reducedMotion) return;
    const now = Date.now();
    let changed = false;
    for (const h of data.heats ?? []) {
      for (const p of h.players) {
        const delta = (counts[h.matchId]?.[p.playerId] ?? 0) - (prev[h.matchId]?.[p.playerId] ?? 0);
        if (delta <= 0) continue;
        pendingBump[p.playerId] = (pendingBump[p.playerId] ?? 0) + delta;
        if (now - (lastBumpAt[p.playerId] ?? 0) >= 350) {
          bumps[p.playerId] = { key: ++bumpSeq, n: pendingBump[p.playerId] };
          pendingBump[p.playerId] = 0;
          lastBumpAt[p.playerId] = now;
          changed = true;
        }
      }
    }
    if (changed) bumps = bumps;
  }

  function onHeatResult(data: TapHeatResultPayload): void {
    const wasResult = wavePhase === "result";
    results = { ...results, [data.matchId]: data };
    counts = { ...counts, [data.matchId]: Object.fromEntries(data.standings.map((s) => [s.playerId, s.taps])) };
    if (data.isFinal && !data.practice) finalResult = data;
    if (wave && wave.heats.every((h) => !!results[h.matchId])) {
      wavePhase = "result";
      clearTimer();
      clearCountdown();
      timeRemaining = 0;
      if (!wasResult) playFinishWhistle();
    }
  }

  function onBracketAdvance(data: { newRound: number }): void {
    phase = "advance";
    nextRound = data.newRound;
    clearTimer();
    clearCountdown();
  }

  function onTournamentComplete(data: TapChampionPayload): void {
    const fresh = phase !== "champion";
    phase = "champion";
    champion = data;
    clearTimer();
    clearCountdown();
    if (fresh) playWinChime();
  }

  function onRoundSkipped(data: { reason: string }): void {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  onMount(() => {
    soundOn = tapSoundEnabled();
    removeAudioUnlock = installTapAudioUnlock();
    reducedMotion = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    unsubs = [
      room.onMessage("tap_bracket_init", onBracketInit),
      room.onMessage("tap_wave_start", onWaveStart),
      room.onMessage("tap_countdown", onCountdown),
      room.onMessage("tap_timer_start", onTimerStart),
      room.onMessage("tap_counts", onTapCounts),
      room.onMessage("tap_heat_result", onHeatResult),
      room.onMessage("tap_bracket_round_advance", onBracketAdvance),
      room.onMessage("tap_tournament_complete", onTournamentComplete),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearTimer();
    clearCountdown();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ─────────────────────────────────────────────────────

  $: heatCount = wave?.heats.length ?? 0;
  $: cols = heatCount <= 3 ? Math.max(1, heatCount) : heatCount === 4 ? 2 : heatCount <= 6 ? 3 : 4;
  $: rows = Math.max(1, Math.ceil(heatCount / cols));
  $: scale = heatCount <= 1 ? 1.9 : heatCount === 2 ? 1.45 : heatCount === 3 ? 1.2 : heatCount === 4 ? 1.1 : heatCount <= 6 ? 1.0 : 0.9;
  $: iconPx = Math.round(Math.min(140, Math.max(24, winH * 0.055 * scale)));
  /** Lanes in the wave's biggest heat: smaller heats get hidden spacer lanes so headers line up. */
  $: maxLanes = wave ? Math.max(0, ...wave.heats.map((h) => h.playerIds.length)) : 0;
  $: allTaps = Object.values(counts).flatMap((row) => Object.values(row));
  $: maxTaps = Math.max(1, ...allTaps);
  $: timerDisplay = Math.ceil(timeRemaining);
  $: timeLeftFrac = durationMs > 0 ? Math.min(1, Math.max(0, timeRemaining / (durationMs / 1000))) : 1;
  $: alive = [...state.players.values()].filter((p) => !p.isEliminated).length;
  $: champPlayer = champion ? state.players.get(champion.championId) : undefined;
  $: finalWinner = finalResult?.standings[0];
  $: finalLoser = finalResult?.standings[1];

  $: headTitle =
    phase === "wave" && wave
      ? waveTitle(wave.wave, wave.totalWaves, wave.practice)
      : phase === "advance"
        ? nextRound >= totalWaves ? "The final is next" : `Round ${nextRound} is next`
        : phase === "champion"
          ? "Champion"
          : "Bracket tournament";
  $: headSub =
    phase === "wave" && wave
      ? wave.practice
        ? "Warm-up — nobody goes out"
        : heatCount === 1 && wave.heats[0]?.isFinal
          ? "Winner takes the crown"
          : `${heatCount} ${heatCount === 1 ? "heat" : "heats"} at once`
      : phase === "advance"
        ? `${alive} ${alive === 1 ? "player" : "players"} left`
        : phase === "champion"
          ? ""
          : totalPlayers > 0
            ? `${totalPlayers} players • ${totalWaves} ${totalWaves === 1 ? "round" : "rounds"}`
            : "";

  function heatMax(matchId: string): number {
    const row = counts[matchId];
    return row ? Math.max(0, ...Object.values(row)) : 0;
  }

  function standingOf(res: TapHeatResultPayload | undefined, pid: string): { st: TapHeatStanding | undefined; place: number } {
    if (!res) return { st: undefined, place: -1 };
    const place = res.standings.findIndex((s) => s.playerId === pid);
    return { st: res.standings[place], place };
  }

  function stampFor(res: TapHeatResultPayload | undefined, pid: string): string {
    const { st, place } = standingOf(res, pid);
    if (!res || !st) return "";
    if (res.practice) return place === 0 ? "Fastest" : "";
    if (!st.advanced) return "";
    return place === 0 ? "Winner" : "Through";
  }

  function laneNote(res: TapHeatResultPayload | undefined, pid: string): string {
    const { st } = standingOf(res, pid);
    if (!res || !st || res.practice) return "";
    if (st.forfeited) return "Left";
    return st.advanced ? "" : "Out";
  }
</script>

<svelte:window bind:innerHeight={winH} />

<div
  class="ts-tv flex-1 min-w-0 min-h-0 flex flex-col"
  style="--game-accent: #ff7a3d; --game-accent-strong: #e8590c;"
  data-testid="tap-speed-tv"
  data-phase={phase}
>
  <header class="tv-head">
    <span class="tv-eyebrow"><Icon name="mark-tap-speed" size="1.3em" /> Tap Speed</span>
    <h1 class="tv-title">{headTitle}</h1>
    {#if headSub}<span class="tv-sub">{headSub}</span>{/if}
  </header>

  {#if roundSkipped}
    <div class="tv-center">
      <h2 class="tv-big">Round skipped</h2>
      <p class="tv-body">{skipReason}</p>
    </div>

  {:else if phase === "waiting" || phase === "overview"}
    <div class="tree-box" data-testid="tap-speed-tv-overview">
      <TapSpeedBracketTree {state} />
    </div>
    <p class="tv-foot">Every heat in a round plays at the same time &mdash; fastest thumbs go through.</p>

  {:else if phase === "wave" && wave}
    <div class="timer-row" class:hurry={wavePhase === "live" && timeRemaining < 3}>
      {#if wavePhase === "live"}
        <span class="timer-num" data-testid="tap-speed-tv-timer"><Icon name="timer" size="0.9em" />{timerDisplay}</span>
      {:else if wavePhase === "result"}
        <span class="timer-label">Time!</span>
      {:else if wavePhase === "countdown"}
        <span class="timer-label">Get ready&hellip;</span>
      {:else}
        <span class="timer-label">{wave.practice ? "Warm-up heats" : "Line-up"}</span>
      {/if}
      <div class="timebar" aria-hidden="true">
        <div
          class="timefill"
          class:warn={wavePhase === "live" && timeRemaining < 7}
          class:hurry={wavePhase === "live" && timeRemaining < 3}
          style="transform: scaleX({wavePhase === 'result' ? 0 : timeLeftFrac})"
        ></div>
      </div>
    </div>

    <div class="mosaic-wrap">
      <div
        class="mosaic"
        class:single={heatCount === 1}
        class:counting={wavePhase === "countdown"}
        style="--cols:{cols}; --rows:{rows}; --s:{scale}"
        data-testid="tap-speed-tv-mosaic"
      >
        {#each wave.heats as heat, hi (heat.matchId)}
          {@const res = results[heat.matchId]}
          {@const hmax = heatMax(heat.matchId)}
          <div
            class="heat"
            class:decided={!!res}
            class:final={heat.isFinal && !wave.practice}
            style="--i:{hi}"
            data-testid="tap-speed-tv-heat"
            data-match-id={heat.matchId}
          >
            <div class="heat-head">
              <span class="heat-name">{heat.isFinal && !wave.practice ? "Final" : `Heat ${hi + 1}`}</span>
              <span class="heat-rule">{wave.practice ? "Warm-up" : res?.walkover ? "Walkover" : advanceRule(heat.advancerCount)}</span>
            </div>
            {#each heat.playerIds as pid, lane (pid)}
              {@const taps = counts[heat.matchId]?.[pid] ?? 0}
              {@const stamp = stampFor(res, pid)}
              {@const note = laneNote(res, pid)}
              <div
                class="lane lane-{lane}"
                class:lead={!res && taps > 0 && taps === hmax}
                class:through={!!stamp}
                class:out={note !== ""}
                style="--from:{lane % 2 === 0 ? -40 : 40}px"
              >
                <span class="lane-icon"><PlayerIcon player={state.players.get(pid)} size={iconPx} /></span>
                <div class="lane-body">
                  <div class="lane-top">
                    <span class="lane-name">{heat.playerNames[lane] ?? "Player"}</span>
                    {#if note}<span class="lane-note">{note}</span>{/if}
                    <span
                      class="lane-count"
                      data-testid={hi === 0 && lane < 2 ? `tap-speed-tv-player${lane + 1}-count` : "tap-speed-tv-count"}
                      data-player-id={pid}
                    >{taps}</span>
                  </div>
                  <div class="bar">
                    <div class="fill" style="transform: scaleX({taps / maxTaps})"></div>
                    {#if bumps[pid] && !res}
                      {#key bumps[pid].key}
                        <span class="plus" style="left:{Math.min(94, (taps / maxTaps) * 100)}%">+{bumps[pid].n}</span>
                      {/key}
                    {/if}
                  </div>
                </div>
                {#if stamp}
                  <span class="stamp" data-testid="tap-speed-tv-stamp">{stamp}</span>
                {/if}
              </div>
            {/each}
            {#each Array.from({ length: Math.max(0, maxLanes - heat.playerIds.length) }, (_, k) => k) as k (k)}
              <div class="lane lane-spacer" aria-hidden="true">
                <span class="lane-icon" style="width:{iconPx}px; height:{iconPx}px"></span>
                <div class="lane-body">
                  <div class="lane-top"><span class="lane-name">&nbsp;</span><span class="lane-count">0</span></div>
                  <div class="bar"></div>
                </div>
              </div>
            {/each}
          </div>
        {/each}

        {#if wavePhase === "countdown"}
          <div class="cd-overlay" aria-live="polite">
            {#if countdownValue > 0}
              <!-- A solid disc, so the digit never lands on a card's numbers. -->
              <span class="cd-disc">
                {#key countdownValue}<span class="cd-num">{countdownValue}</span>{/key}
              </span>
            {:else}
              <span class="cd-num go">GO!</span>
            {/if}
          </div>
        {/if}
      </div>
    </div>

    {#if wave.byeIds.length > 0}
      <div class="byes">
        <Icon name="check" size="1.2em" />
        <span>Already through:</span>
        {#each wave.byeIds.slice(0, 4) as id (id)}
          <span class="bye-chip"><PlayerIcon player={state.players.get(id)} size={Math.round(winH * 0.035)} />{state.players.get(id)?.name ?? "Player"}</span>
        {/each}
        {#if wave.byeIds.length > 4}<span class="bye-more">+{wave.byeIds.length - 4} more</span>{/if}
      </div>
    {/if}

  {:else if phase === "advance"}
    <!-- V7: the wave that just ended replays on the tree — winners travel
         into their next slots, then the next wave lights up. -->
    <div class="tree-box" data-testid="tap-speed-tv-advance">
      <TapSpeedBracketTree {state} replayLevel={Math.max(0, nextRound - 2)} />
    </div>

  {:else if phase === "champion" && champion}
    <Confetti count={120} />
    <div class="tv-center champ-wrap" data-testid="tap-speed-tv-champion">
      <div class="champ">
        <span class="crown-drop"><Icon name="crown" size="9vh" /></span>
        <span class="champ-ring"><PlayerIcon player={champPlayer} size={Math.round(winH * 0.22)} /></span>
      </div>
      <h2 class="champ-name">{champion.championName}</h2>
      <p class="tv-body"><Icon name="trophy" size="1.1em" /> is the Tap Speed champion!</p>
      {#if finalResult && finalWinner && finalLoser && !finalResult.walkover}
        <p class="tv-small">Won the final {finalWinner.taps}&ndash;{finalLoser.taps} against {finalLoser.name}</p>
      {:else if champion.runnerUpName}
        <p class="tv-small">Runner-up: {champion.runnerUpName}</p>
      {/if}
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="ts-tv-sound" on:click={toggleSound} />
</div>

<style>
  .ts-tv {
    --ts-accent: #ff7a3d;
    --ts-accent-text: #ff9a62;
    --ts-good: #4ade80;
    --ts-bad: #f87171;
    --ts-lane-0: #ff7a3d;
    --ts-lane-1: var(--pop-pink);
    --ts-lane-2: var(--pop-teal);
    --ts-stamp: #c2410c;
    position: relative;
    isolation: isolate;
    gap: 1.6vh;
    padding: 2.5vh 2.5vw 2.5vh;
    overflow: hidden;
  }
  :global(.light) .ts-tv {
    --ts-accent-text: #c2410c;
    --ts-good: #15803d;
    --ts-bad: #b91c1c;
  }

  /* ── Header ───────────────────────────────────────────────────────── */
  .tv-head { flex: none; display: flex; align-items: baseline; gap: 1.4vw; min-width: 0; padding-right: 7vw; }
  .tv-eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    font-size: clamp(0.8rem, 2vh, 1.2rem);
    font-weight: 800;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--text-faint);
    white-space: nowrap;
  }
  .tv-title {
    font-family: var(--font-display);
    font-size: clamp(1.8rem, 6vh, 4rem);
    line-height: 1;
    letter-spacing: 0.04em;
    color: var(--text-primary);
    white-space: nowrap;
  }
  .tv-sub { font-size: clamp(0.9rem, 2.4vh, 1.5rem); font-weight: 700; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tv-center { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1.6vh; text-align: center; min-height: 0; }
  .tv-big { font-size: clamp(1.6rem, 5vh, 3rem); font-weight: 900; color: var(--text-primary); }
  .tv-body { font-size: clamp(1rem, 2.8vh, 1.75rem); color: var(--text-secondary); display: inline-flex; align-items: center; gap: 0.4em; }
  .tv-small { font-size: clamp(0.85rem, 2.2vh, 1.3rem); color: var(--text-muted); }
  .tv-foot { flex: none; text-align: center; font-size: clamp(0.85rem, 2.2vh, 1.3rem); color: var(--text-muted); }

  .tree-box { flex: 1; min-height: 0; display: flex; }

  /* ── Timer ────────────────────────────────────────────────────────── */
  .timer-row { flex: none; display: flex; align-items: center; gap: 1.5vw; height: clamp(2.4rem, 7vh, 4.5rem); }
  .timer-num {
    display: inline-flex;
    align-items: center;
    gap: 0.25em;
    min-width: 3.2ch;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: clamp(2rem, 6.5vh, 4.2rem);
    font-weight: 900;
    color: var(--text-primary);
  }
  .timer-row.hurry .timer-num { color: var(--ts-bad); }
  .timer-label { min-width: 3.2ch; font-size: clamp(1rem, 3vh, 1.8rem); font-weight: 800; color: var(--text-muted); white-space: nowrap; }
  .timebar { position: relative; flex: 1; height: clamp(0.6rem, 1.6vh, 1rem); border-radius: 999px; background: var(--bg-surface-dim); overflow: hidden; }
  .timefill {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    transform-origin: left center;
    background: var(--ts-accent);
    transition: transform 100ms linear;
  }
  .timefill.warn { background: #f59e0b; }
  .timefill.hurry { background: #ef4444; }
  .timefill.hurry::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.55), transparent);
    animation: shimmer 600ms linear infinite;
  }
  @keyframes shimmer {
    from { transform: translateX(-100%); }
    to { transform: translateX(100%); }
  }

  /* ── Heat mosaic (V1) ─────────────────────────────────────────────── */
  .mosaic-wrap { flex: 1; min-height: 0; display: flex; justify-content: center; }
  .mosaic {
    position: relative;
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
    grid-template-rows: repeat(var(--rows), minmax(0, 1fr));
    gap: clamp(0.5rem, 1.8vh, 1.3rem);
  }
  .mosaic.single { flex: 0 1 min(100%, 64vw); }
  .heat {
    position: relative;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: calc(var(--s) * 1.1vh);
    min-height: 0;
    min-width: 0;
    padding: calc(var(--s) * 1.3vh) calc(var(--s) * 1.1vw);
    border-radius: clamp(0.8rem, 2.4vh, 1.6rem);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    box-shadow: var(--shadow-panel);
    animation: card-in 420ms cubic-bezier(0.2, 0.8, 0.3, 1.1) backwards;
    animation-delay: calc(var(--i) * 70ms);
    transition: opacity 300ms ease;
  }
  .heat.final { border: 2px solid var(--ts-accent); }
  .mosaic.counting .heat { opacity: 0.55; }
  @keyframes card-in {
    from { opacity: 0; transform: translateY(2vh) scale(0.96); }
    to { opacity: 1; transform: none; }
  }
  .heat-head { display: flex; align-items: baseline; justify-content: space-between; gap: 0.6em; min-width: 0; }
  .heat-name {
    font-size: calc(var(--s) * 1.9vh);
    font-weight: 900;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-faint);
    white-space: nowrap;
  }
  .heat.final .heat-name { color: var(--ts-accent-text); }
  .heat-rule { font-size: calc(var(--s) * 1.7vh); font-weight: 700; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  .lane {
    position: relative;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    gap: calc(var(--s) * 0.8vw);
    animation: lane-in 360ms cubic-bezier(0.2, 0.8, 0.3, 1) backwards;
    animation-delay: calc(var(--i) * 70ms + 80ms);
    transition: opacity 400ms ease, transform 400ms ease;
  }
  @keyframes lane-in {
    from { opacity: 0; transform: translateX(var(--from, 0)); }
    to { opacity: 1; transform: none; }
  }
  .lane-icon { display: inline-flex; border-radius: 999px; box-shadow: 0 0 0 3px var(--ts-lane-0); }
  .lane-1 .lane-icon { box-shadow: 0 0 0 3px var(--ts-lane-1); }
  .lane-2 .lane-icon { box-shadow: 0 0 0 3px var(--ts-lane-2); }
  .lane-body { display: flex; flex-direction: column; gap: calc(var(--s) * 0.6vh); min-width: 0; }
  /* Holds a smaller heat's rows in line with the wave's biggest heat. */
  .lane-spacer { visibility: hidden; animation: none; }
  .lane-top { display: flex; align-items: baseline; gap: 0.5em; min-width: 0; }
  .lane-name {
    flex: 1;
    min-width: 0;
    font-size: calc(var(--s) * 2.5vh);
    font-weight: 800;
    color: var(--text-primary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lane-note { font-size: calc(var(--s) * 1.6vh); font-weight: 900; letter-spacing: 0.1em; text-transform: uppercase; color: var(--ts-bad); }
  .lane-count {
    font-family: var(--font-display);
    font-size: calc(var(--s) * 4.4vh);
    line-height: 0.9;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .lane.lead .lane-count { color: var(--ts-accent-text); }
  .bar { position: relative; height: calc(var(--s) * 1.3vh); border-radius: 999px; background: var(--bg-surface-dim); }
  .fill {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    transform-origin: left center;
    background: var(--ts-lane-0);
    transition: transform 120ms linear;
  }
  .lane-1 .fill { background: var(--ts-lane-1); }
  .lane-2 .fill { background: var(--ts-lane-2); }
  .plus {
    position: absolute;
    bottom: 100%;
    margin-left: -0.6em;
    font-size: calc(var(--s) * 1.8vh);
    font-weight: 900;
    color: var(--ts-accent-text);
    pointer-events: none;
    animation: plus-float 450ms ease-out forwards;
  }
  @keyframes plus-float {
    from { opacity: 1; transform: translateY(0) scale(1.1); }
    to { opacity: 0; transform: translateY(-12px) scale(1); }
  }

  /* Results: winners lift, the rest fade (V5); the stamp lands. */
  .lane.through { transform: scale(1.03); }
  .lane.through .lane-count { color: var(--ts-accent-text); }
  .lane.out { opacity: 0.5; transform: translateY(0.6vh); }
  .stamp {
    position: absolute;
    left: 50%;
    top: 50%;
    padding: 0.1em 0.45em;
    border-radius: 0.35em;
    font-family: var(--font-display);
    font-size: calc(var(--s) * 3.6vh);
    letter-spacing: 0.08em;
    line-height: 1.05;
    color: #ffffff;
    background: var(--ts-stamp);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ts-stamp) 35%, transparent), 0 8px 18px -8px rgba(0, 0, 0, 0.5);
    transform: translate(-50%, -50%) rotate(-8deg);
    pointer-events: none;
    animation: stamp-in 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  @keyframes stamp-in {
    0% { opacity: 0; transform: translate(-50%, -50%) rotate(-8deg) scale(1.8); }
    70% { opacity: 1; transform: translate(-50%, -50%) rotate(-8deg) scale(0.94); }
    100% { opacity: 1; transform: translate(-50%, -50%) rotate(-8deg) scale(1); }
  }

  /* Countdown beats over the line-up (V4). */
  .cd-overlay {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    pointer-events: none;
  }
  .cd-disc {
    display: grid;
    place-items: center;
    width: clamp(8rem, 30vh, 20rem);
    aspect-ratio: 1;
    border-radius: 50%;
    background: var(--bg-surface);
    border: 2px solid var(--border-default);
    box-shadow: var(--shadow-panel);
  }
  .cd-disc .cd-num { font-size: clamp(5rem, 21vh, 13rem); }

  .cd-num {
    font-family: var(--font-display);
    font-size: clamp(6rem, 30vh, 16rem);
    line-height: 1;
    color: var(--ts-accent-text);
    text-shadow: 0 6px 30px rgba(0, 0, 0, 0.35);
    animation: count-pop 420ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  }
  .cd-num.go {
    color: #1a2e05;
    background: var(--pop-lime);
    border-radius: 0.2em;
    padding: 0 0.25em;
    text-shadow: none;
    animation: go-burst 420ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes count-pop {
    from { opacity: 0; transform: scale(1.7); }
    to { opacity: 1; transform: scale(1); }
  }
  @keyframes go-burst {
    0% { opacity: 0; transform: scale(0.6); }
    60% { opacity: 1; transform: scale(1.2); }
    100% { opacity: 1; transform: scale(1); }
  }

  .byes {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.8vw;
    font-size: clamp(0.85rem, 2.2vh, 1.3rem);
    font-weight: 700;
    color: var(--text-muted);
  }
  .bye-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    padding: 0.3vh 0.8vw 0.3vh 0.3vw;
    border-radius: 999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    color: var(--text-primary);
  }
  .bye-more { color: var(--text-faint); }

  /* ── Champion (V6) ────────────────────────────────────────────────── */
  .champ { position: relative; display: inline-flex; padding-top: 8vh; }
  .crown-drop {
    position: absolute;
    top: 0;
    left: 50%;
    transform: translateX(-50%);
    animation: crown-drop 760ms cubic-bezier(0.3, 1.4, 0.5, 1) 250ms both;
  }
  @keyframes crown-drop {
    from { opacity: 0; transform: translate(-50%, -30px); }
    to { opacity: 1; transform: translate(-50%, 0); }
  }
  .champ-ring {
    display: inline-flex;
    border-radius: 999px;
    box-shadow: 0 0 0 6px var(--ts-accent), 0 0 60px color-mix(in srgb, var(--ts-accent) 50%, transparent);
    animation: pop-in 520ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .champ-name {
    font-family: var(--font-display);
    font-size: clamp(2.6rem, 11vh, 7rem);
    line-height: 0.95;
    letter-spacing: 0.04em;
    color: var(--ts-accent-text);
    max-width: 80vw;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (prefers-reduced-motion: reduce) {
    .plus, .timefill.hurry::after { display: none; }
    .lane.through, .lane.out { transform: none; }
  }
</style>
