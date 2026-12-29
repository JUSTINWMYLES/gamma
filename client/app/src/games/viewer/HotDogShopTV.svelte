<script lang="ts">
  /**
   * TV game component for "Hot Dog Shop" (registry-41). Display only — never
   * sends.
   *
   * - Bracket overview / between rounds: the left/right tree with a centred
   *   final (TapSpeedBracketTree, shared). Between rounds it replays the round
   *   that just ended.
   * - A round: every heat serves at once, so the TV is a mosaic of live heat
   *   cards: per player the dogs served, heat points, the current dog's fill
   *   meter (with the fill line) and average neatness; a SPLAT! when someone
   *   drowns a dog; a WINNER stamp as each heat is decided.
   * - The sloppiest-dog moment after each round: the messiest dog served,
   *   drawn as it was (ketchup, mustard, drips), with who made it.
   * - Champion: crown, sticker, the night's awards (most dogs, sloppiest dog).
   *
   * Sized in vh/clamp() for 1280×720 and 4:3 screens; nothing scrolls (16
   * players = 8 heat cards in a 4×2 grid).
   *
   * Server messages listened:
   *   hds_bracket_init, hds_wave_start, hds_countdown, hds_timer_start,
   *   hds_live, hds_splat, hds_heat_result, hds_sloppiest,
   *   hds_bracket_round_advance, hds_tournament_complete, round_skipped
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TapSpeedBracketTree from "../shared/TapSpeedBracketTree.svelte";
  import HotDogSvg from "../shared/HotDogSvg.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    hotDogSoundEnabled,
    installHotDogAudioUnlock,
    playCountBeep,
    playSplat,
    playWinChime,
    setHotDogSoundEnabled,
  } from "../shared/hotDogShopFx";
  import {
    METER_LINE_FRAC,
    SIZE_LABEL,
    advanceRule,
    liveFromResult,
    localEndsAt,
    meterFrac,
    mergeLive,
    messCaption,
    secondsLeft,
    waveTitle,
  } from "../shared/hotDogShop";
  import type {
    HdsBracketInitPayload,
    HdsChampionPayload,
    HdsHeatResultPayload,
    HdsHeatStanding,
    HdsLivePayload,
    HdsLiveTable,
    HdsSloppiestPayload,
    HdsSloppyDog,
    HdsTimerStartPayload,
    HdsWaveStartPayload,
  } from "../shared/hotDogShop";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Phase ─────────────────────────────────────────────────────────────

  type Phase = "waiting" | "overview" | "wave" | "sloppiest" | "advance" | "champion";
  type WavePhase = "preview" | "countdown" | "live" | "result";
  let phase: Phase = "waiting";
  let wavePhase: WavePhase = "preview";

  let totalPlayers = 0;
  let totalWaves = 0;
  let heatSecs = 0;
  let wave: HdsWaveStartPayload | null = null;
  let live: HdsLiveTable = {};
  let results: Record<string, HdsHeatResultPayload> = {};
  let sloppiest: HdsSloppiestPayload | null = null;
  let nextRound = 0;
  let champion: HdsChampionPayload | null = null;
  let finalResult: HdsHeatResultPayload | null = null;
  let roundSkipped = false;
  let skipReason = "";

  let countdownValue = 0;
  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  let durationMs = 0;
  let endsAt = 0;
  let timeRemaining = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  /** playerId → key: a fresh SPLAT! on that lane. */
  let laneSplat: Record<string, number> = {};
  interface SplatNote { key: number; dog: HdsSloppyDog }
  let splatFeed: SplatNote[] = [];
  let splatSeq = 0;
  const splatTimers = new Set<ReturnType<typeof setTimeout>>();

  let reducedMotion = false;
  let winH = 720;

  // ── Timers ────────────────────────────────────────────────────────────

  function startTimer(ms: number, end: number): void {
    clearTimer();
    durationMs = ms;
    endsAt = end;
    timeRemaining = secondsLeft(endsAt);
    timerInterval = setInterval(() => {
      timeRemaining = secondsLeft(endsAt);
      if (timeRemaining <= 0) clearTimer();
    }, 100);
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

  // ── Message handlers ──────────────────────────────────────────────────

  function onBracketInit(data: HdsBracketInitPayload): void {
    if (phase === "waiting") phase = "overview";
    totalPlayers = data.totalPlayers;
    totalWaves = data.totalWaves;
    heatSecs = data.heatSecs;
  }

  function onWaveStart(data: HdsWaveStartPayload): void {
    wave = data;
    if (data.totalWaves) totalWaves = data.totalWaves;
    heatSecs = data.heatSecs;
    phase = "wave";
    wavePhase = "preview";
    live = {};
    results = {};
    sloppiest = null;
    laneSplat = {};
    splatFeed = [];
    timeRemaining = 0;
    durationMs = 0;
    clearTimer();
    clearCountdown();
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setHotDogSoundEnabled(soundOn);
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

  function onTimerStart(data: HdsTimerStartPayload): void {
    if (wavePhase === "result") return;
    const fresh = wavePhase !== "live";
    wavePhase = "live";
    clearCountdown();
    countdownValue = 0;
    startTimer(data.durationMs, localEndsAt(data.remainingMs, data.endsAt));
    if (fresh) playCountBeep(true);
  }

  function onLive(data: HdsLivePayload): void {
    live = mergeLive(live, data);
  }

  function onSplat(dog: HdsSloppyDog): void {
    laneSplat = { ...laneSplat, [dog.playerId]: ++splatSeq };
    playSplat();
    const note: SplatNote = { key: splatSeq, dog };
    splatFeed = [...splatFeed.slice(-2), note];
    const t = setTimeout(() => {
      splatTimers.delete(t);
      splatFeed = splatFeed.filter((n) => n.key !== note.key);
    }, 3200);
    splatTimers.add(t);
  }

  function onHeatResult(data: HdsHeatResultPayload): void {
    const wasResult = wavePhase === "result";
    results = { ...results, [data.matchId]: data };
    live = liveFromResult(live, data);
    if (data.isFinal && !data.practice) finalResult = data;
    if (wave && wave.heats.every((h) => !!results[h.matchId])) {
      wavePhase = "result";
      clearTimer();
      clearCountdown();
      timeRemaining = 0;
      if (!wasResult) playWinChime();
    }
  }

  function onSloppiest(data: HdsSloppiestPayload): void {
    const fresh = phase !== "sloppiest";
    sloppiest = data;
    if (data.dog) {
      phase = "sloppiest";
      if (fresh) playSplat();
    }
  }

  function onBracketAdvance(data: { newRound: number }): void {
    phase = "advance";
    nextRound = data.newRound;
    clearTimer();
    clearCountdown();
  }

  function onTournamentComplete(data: HdsChampionPayload): void {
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

  // ── Lifecycle ─────────────────────────────────────────────────────────

  onMount(() => {
    soundOn = hotDogSoundEnabled();
    removeAudioUnlock = installHotDogAudioUnlock();
    reducedMotion = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    unsubs = [
      room.onMessage("hds_bracket_init", onBracketInit),
      room.onMessage("hds_wave_start", onWaveStart),
      room.onMessage("hds_countdown", onCountdown),
      room.onMessage("hds_timer_start", onTimerStart),
      room.onMessage("hds_live", onLive),
      room.onMessage("hds_splat", onSplat),
      room.onMessage("hds_heat_result", onHeatResult),
      room.onMessage("hds_sloppiest", onSloppiest),
      room.onMessage("hds_bracket_round_advance", onBracketAdvance),
      room.onMessage("hds_tournament_complete", onTournamentComplete),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearTimer();
    clearCountdown();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const t of splatTimers) clearTimeout(t);
    splatTimers.clear();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ───────────────────────────────────────────────────────────

  $: heatCount = wave?.heats.length ?? 0;
  $: cols = heatCount <= 3 ? Math.max(1, heatCount) : heatCount === 4 ? 2 : heatCount <= 6 ? 3 : 4;
  $: rows = Math.max(1, Math.ceil(heatCount / cols));
  $: scale = heatCount <= 1 ? 1.8 : heatCount === 2 ? 1.35 : heatCount === 3 ? 1.15 : heatCount === 4 ? 1.05 : heatCount <= 6 ? 0.95 : 0.85;
  $: iconPx = Math.round(Math.min(130, Math.max(22, winH * 0.05 * scale)));
  /** Lanes in the wave's biggest heat: smaller heats get hidden spacer lanes so headers line up. */
  $: maxLanes = wave ? Math.max(0, ...wave.heats.map((h) => h.playerIds.length)) : 0;
  $: timerDisplay = Math.ceil(timeRemaining);
  $: timeLeftFrac = durationMs > 0 ? Math.min(1, Math.max(0, timeRemaining / (durationMs / 1000))) : 1;
  $: alive = [...state.players.values()].filter((p) => !p.isEliminated).length;
  $: champPlayer = champion ? state.players.get(champion.championId) : undefined;
  $: finalWinner = finalResult?.standings[0];
  $: finalLoser = finalResult?.standings[1];
  $: slopDog = sloppiest?.dog ?? null;

  $: headTitle =
    phase === "wave" && wave
      ? waveTitle(wave.wave, wave.totalWaves, wave.practice)
      : phase === "sloppiest"
        ? "Sloppiest dog"
        : phase === "advance"
          ? nextRound >= totalWaves ? "The final is next" : `Round ${nextRound} is next`
          : phase === "champion"
            ? "Champion"
            : "Knockout bracket";
  $: headSub =
    phase === "wave" && wave
      ? wave.practice
        ? `Warm-up — nobody goes out • ${wave.heatSecs}s`
        : heatCount === 1 && wave.heats[0]?.isFinal
          ? `Winner takes the crown • ${wave.heatSecs}s`
          : `${heatCount} ${heatCount === 1 ? "heat" : "heats"} at once • ${wave.heatSecs}s`
      : phase === "sloppiest"
        ? sloppiest?.practice ? "From the warm-up" : "This round's messiest serve"
        : phase === "advance"
          ? `${alive} ${alive === 1 ? "player" : "players"} left`
          : phase === "champion"
            ? ""
            : totalPlayers > 0
              ? `${totalPlayers} players • ${totalWaves} ${totalWaves === 1 ? "round" : "rounds"}${heatSecs ? ` • ${heatSecs}s heats` : ""}`
              : "";

  function heatTop(table: HdsLiveTable, matchId: string): number {
    const row = table[matchId];
    return row ? Math.max(0, ...Object.values(row).map((r) => r.score)) : 0;
  }

  function standingOf(res: HdsHeatResultPayload | undefined, pid: string): { st: HdsHeatStanding | undefined; place: number } {
    if (!res) return { st: undefined, place: -1 };
    const place = res.standings.findIndex((s) => s.playerId === pid);
    return { st: res.standings[place], place };
  }

  function stampFor(res: HdsHeatResultPayload | undefined, pid: string): string {
    const { st, place } = standingOf(res, pid);
    if (!res || !st) return "";
    if (res.practice) return place === 0 ? "Top shop" : "";
    if (!st.advanced) return "";
    return place === 0 ? "Winner" : "Through";
  }

  function laneNote(res: HdsHeatResultPayload | undefined, pid: string): string {
    const { st } = standingOf(res, pid);
    if (!res || !st || res.practice) return "";
    if (st.forfeited) return "Left";
    return st.advanced ? "" : "Out";
  }

  function sauceRatio(d: HdsSloppyDog, which: "ketchup" | "mustard"): number {
    return (which === "ketchup" ? d.ketchup : d.mustard) / Math.max(1, d.target);
  }
</script>

<svelte:window bind:innerHeight={winH} />

<div
  class="hds-tv flex-1 min-w-0 min-h-0 flex flex-col"
  style="--game-accent: #e0231b; --game-accent-strong: #b5170f;"
  data-testid="hot-dog-shop-tv"
  data-phase={phase}
  data-wave-phase={wavePhase}
>
  <header class="tv-head">
    <span class="tv-eyebrow"><Icon name="mark-hot-dog-shop" size="1.3em" /> Hot Dog Shop</span>
    <h1 class="tv-title">{headTitle}</h1>
    {#if headSub}<span class="tv-sub">{headSub}</span>{/if}
  </header>

  {#if roundSkipped}
    <div class="tv-center" data-testid="hds-tv-skipped">
      <h2 class="tv-big">Round skipped</h2>
      <p class="tv-body">{skipReason}</p>
    </div>

  {:else if phase === "waiting" || phase === "overview"}
    <div class="tree-box" data-testid="hds-tv-overview">
      <TapSpeedBracketTree {state} />
    </div>
    <p class="tv-foot">Every heat in a round serves at once &mdash; most points goes through. Fill each dog to the line; neat dogs score more.</p>

  {:else if phase === "wave" && wave}
    <div class="timer-row" class:hurry={wavePhase === "live" && timeRemaining < 5}>
      {#if wavePhase === "live"}
        <span class="timer-num" data-testid="hds-tv-timer"><Icon name="timer" size="0.9em" />{timerDisplay}</span>
      {:else if wavePhase === "result"}
        <span class="timer-label">Shop closed!</span>
      {:else if wavePhase === "countdown"}
        <span class="timer-label">Bottles ready&hellip;</span>
      {:else}
        <span class="timer-label">{wave.practice ? "Warm-up heats" : "Line-up"}</span>
      {/if}
      <div class="timebar" aria-hidden="true">
        <div
          class="timefill"
          class:warn={wavePhase === "live" && timeRemaining < 10}
          class:hurry={wavePhase === "live" && timeRemaining < 5}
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
        data-testid="hds-tv-mosaic"
      >
        {#each wave.heats as heat, hi (heat.matchId)}
          {@const res = results[heat.matchId]}
          {@const top = heatTop(live, heat.matchId)}
          <div
            class="heat"
            class:decided={!!res}
            class:final={heat.isFinal && !wave.practice}
            style="--i:{hi}"
            data-testid="hds-tv-heat"
            data-match-id={heat.matchId}
          >
            <div class="heat-head">
              <span class="heat-name">{heat.isFinal && !wave.practice ? "Final" : `Heat ${hi + 1}`}</span>
              <span class="heat-rule">{wave.practice ? "Warm-up" : res?.walkover ? "Walkover" : advanceRule(heat.advancerCount)}</span>
            </div>
            {#each heat.playerIds as pid, lane (pid)}
              {@const row = live[heat.matchId]?.[pid]}
              {@const stamp = stampFor(res, pid)}
              {@const note = laneNote(res, pid)}
              <div
                class="lane lane-{lane}"
                class:lead={!res && (row?.score ?? 0) > 0 && (row?.score ?? 0) === top}
                class:through={!!stamp}
                class:out={note !== ""}
                style="--from:{lane % 2 === 0 ? -40 : 40}px"
                data-testid="hds-tv-lane"
                data-player-id={pid}
              >
                <span class="lane-icon"><PlayerIcon player={state.players.get(pid)} size={iconPx} /></span>
                <div class="lane-body">
                  <div class="lane-top">
                    <span class="lane-name">{heat.playerNames[lane] ?? "Player"}</span>
                    {#if note}<span class="lane-note">{note}</span>{/if}
                    <span class="lane-dogs" data-testid="hds-tv-dogs">
                      {#key row?.served ?? 0}<span class="dogs-num">{row?.served ?? 0}</span>{/key}<small>dogs</small>
                    </span>
                  </div>
                  <div class="lane-meter" aria-hidden="true">
                    <div class="meter-fill" style="transform: scaleX({res ? 0 : meterFrac(row?.fill ?? 0)})"></div>
                    <div class="meter-line" style="left:{METER_LINE_FRAC * 100}%"></div>
                  </div>
                  <div class="lane-foot">
                    <span class="lane-score" data-testid="hds-tv-score">{row?.score ?? 0} <small>pts</small></span>
                    <span class="lane-neat">{row?.neat ?? 100}% neat</span>
                  </div>
                </div>
                {#if laneSplat[pid] && !res}
                  {#key laneSplat[pid]}
                    <span class="splat" aria-hidden="true">SPLAT!</span>
                  {/key}
                {/if}
                {#if stamp}
                  <span class="stamp" data-testid="hds-tv-stamp">{stamp}</span>
                {/if}
              </div>
            {/each}
            {#each Array.from({ length: Math.max(0, maxLanes - heat.playerIds.length) }, (_, k) => k) as k (k)}
              <div class="lane lane-spacer" aria-hidden="true">
                <span class="lane-icon" style="width:{iconPx}px; height:{iconPx}px"></span>
                <div class="lane-body">
                  <div class="lane-top"><span class="lane-name">&nbsp;</span><span class="lane-dogs"><span class="dogs-num">0</span><small>dogs</small></span></div>
                  <div class="lane-meter"></div>
                  <div class="lane-foot"><span class="lane-score">0</span></div>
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

    {#if splatFeed.length > 0}
      <div class="splat-feed" data-testid="hds-tv-splats">
        {#each splatFeed as n (n.key)}
          <span class="splat-note"><Icon name="boom" size="1.1em" />{n.dog.name} drowned a {SIZE_LABEL[n.dog.size].toLowerCase()} &mdash; {Math.round(n.dog.mess)}% over</span>
        {/each}
      </div>
    {:else if wave.byeIds.length > 0}
      <div class="byes">
        <Icon name="check" size="1.2em" />
        <span>Already through:</span>
        {#each wave.byeIds.slice(0, 4) as id (id)}
          <span class="bye-chip"><PlayerIcon player={state.players.get(id)} size={Math.round(winH * 0.035)} />{state.players.get(id)?.name ?? "Player"}</span>
        {/each}
        {#if wave.byeIds.length > 4}<span class="bye-more">+{wave.byeIds.length - 4} more</span>{/if}
      </div>
    {/if}

  {:else if phase === "sloppiest" && slopDog}
    <div class="tv-center slop" data-testid="hds-tv-sloppiest">
      <div class="slop-stage">
        <span class="slop-burst" aria-hidden="true"></span>
        <div class="slop-dog">
          <HotDogSvg ketchup={sauceRatio(slopDog, "ketchup")} mustard={sauceRatio(slopDog, "mustard")} mess={slopDog.mess} seed={slopDog.dogIndex} animate={!reducedMotion} />
        </div>
      </div>
      <div class="slop-who">
        <span class="slop-ring"><PlayerIcon player={state.players.get(slopDog.playerId)} size={Math.round(winH * 0.1)} /></span>
        <div class="slop-text">
          <span class="slop-name">{slopDog.name}</span>
          <span class="slop-caption">{SIZE_LABEL[slopDog.size]} dog &middot; {messCaption(slopDog.mess)} &middot; still scored {slopDog.points}</span>
        </div>
      </div>
    </div>

  {:else if phase === "advance"}
    <div class="tree-box" data-testid="hds-tv-advance">
      <TapSpeedBracketTree {state} replayLevel={Math.max(0, nextRound - 2)} />
    </div>

  {:else if phase === "champion" && champion}
    <Confetti count={120} />
    <div class="tv-center champ-wrap" data-testid="hds-tv-champion">
      <div class="champ">
        <span class="crown-drop"><Icon name="crown" size="8vh" /></span>
        <span class="champ-ring"><PlayerIcon player={champPlayer} size={Math.round(winH * 0.2)} /></span>
      </div>
      <h2 class="champ-name">{champion.championName}</h2>
      <p class="tv-body"><Icon name="trophy" size="1.1em" /> is the Hot Dog Shop champion!</p>
      {#if finalResult && finalWinner && finalLoser && !finalResult.walkover}
        <p class="tv-small">Won the final {finalWinner.score}&ndash;{finalLoser.score} against {finalLoser.name} ({finalWinner.dogs} dogs to {finalLoser.dogs})</p>
      {:else if champion.runnerUpName}
        <p class="tv-small">Runner-up: {champion.runnerUpName}</p>
      {/if}
      <div class="awards">
        {#if champion.topServer}
          <div class="award" data-testid="hds-tv-award-top">
            <Icon name="flame" size="1.6em" />
            <div><span class="award-label">Most dogs</span><span class="award-who">{champion.topServer.name} &middot; {champion.topServer.dogs}</span></div>
          </div>
        {/if}
        {#if champion.sloppiest}
          <div class="award" data-testid="hds-tv-award-sloppiest">
            <span class="award-dog"><HotDogSvg ketchup={sauceRatio(champion.sloppiest, "ketchup")} mustard={sauceRatio(champion.sloppiest, "mustard")} mess={champion.sloppiest.mess} seed={champion.sloppiest.dogIndex} /></span>
            <div><span class="award-label">Sloppiest dog</span><span class="award-who">{champion.sloppiest.name} &middot; {Math.round(champion.sloppiest.mess)}% over</span></div>
          </div>
        {/if}
      </div>
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="hds-tv-sound" on:click={toggleSound} />
</div>

<style>
  .hds-tv {
    --hds-accent: #e0231b;
    --hds-accent-text: #ff6b5e;
    --hds-good: #4ade80;
    --hds-bad: #f87171;
    --hds-lane-0: #e0231b;
    --hds-lane-1: #f5c400;
    --hds-lane-2: var(--pop-teal);
    --hds-stamp: #b5170f;
    position: relative;
    isolation: isolate;
    gap: 1.6vh;
    padding: 2.5vh 2.5vw 2.5vh;
    overflow: hidden;
  }
  :global(.light) .hds-tv {
    --hds-accent-text: #b5170f;
    --hds-good: #15803d;
    --hds-bad: #b91c1c;
    --hds-lane-1: #c99a00;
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
  .timer-row.hurry .timer-num { color: var(--hds-bad); }
  .timer-label { min-width: 3.2ch; font-size: clamp(1rem, 3vh, 1.8rem); font-weight: 800; color: var(--text-muted); white-space: nowrap; }
  .timebar { position: relative; flex: 1; height: clamp(0.6rem, 1.6vh, 1rem); border-radius: 999px; background: var(--bg-surface-dim); overflow: hidden; }
  .timefill {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    transform-origin: left center;
    background: var(--hds-accent);
    transition: transform 100ms linear;
  }
  .timefill.warn { background: #f59e0b; }
  .timefill.hurry { background: #ef4444; }

  /* ── Heat mosaic ─────────────────────────────────────────────────── */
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
    gap: calc(var(--s) * 1vh);
    min-height: 0;
    min-width: 0;
    padding: calc(var(--s) * 1.2vh) calc(var(--s) * 1vw);
    border-radius: clamp(0.8rem, 2.4vh, 1.6rem);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    box-shadow: var(--shadow-panel);
    animation: card-in 420ms cubic-bezier(0.2, 0.8, 0.3, 1.1) backwards;
    animation-delay: calc(var(--i) * 70ms);
    transition: opacity 300ms ease;
  }
  .heat.final { border: 2px solid var(--hds-accent); }
  .mosaic.counting .heat { opacity: 0.55; }
  @keyframes card-in {
    from { opacity: 0; transform: translateY(2vh) scale(0.96); }
    to { opacity: 1; transform: none; }
  }
  .heat-head { display: flex; align-items: baseline; justify-content: space-between; gap: 0.6em; min-width: 0; }
  .heat-name {
    font-size: calc(var(--s) * 1.8vh);
    font-weight: 900;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-faint);
    white-space: nowrap;
  }
  .heat.final .heat-name { color: var(--hds-accent-text); }
  .heat-rule { font-size: calc(var(--s) * 1.6vh); font-weight: 700; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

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
  .lane-icon { display: inline-flex; border-radius: 999px; box-shadow: 0 0 0 3px var(--hds-lane-0); }
  .lane-1 .lane-icon { box-shadow: 0 0 0 3px var(--hds-lane-1); }
  .lane-2 .lane-icon { box-shadow: 0 0 0 3px var(--hds-lane-2); }
  .lane-body { display: flex; flex-direction: column; gap: calc(var(--s) * 0.45vh); min-width: 0; }
  /* Holds a smaller heat's rows in line with the wave's biggest heat. */
  .lane-spacer { visibility: hidden; animation: none; }
  .lane-top { display: flex; align-items: baseline; gap: 0.5em; min-width: 0; }
  .lane-name {
    flex: 1;
    min-width: 0;
    font-size: calc(var(--s) * 2.3vh);
    font-weight: 800;
    color: var(--text-primary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lane-note { font-size: calc(var(--s) * 1.5vh); font-weight: 900; letter-spacing: 0.1em; text-transform: uppercase; color: var(--hds-bad); }
  .lane-dogs { display: inline-flex; align-items: baseline; gap: 0.25em; }
  .dogs-num {
    display: inline-block;
    font-family: var(--font-display);
    font-size: calc(var(--s) * 4.2vh);
    line-height: 0.9;
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
    animation: dog-bump 380ms cubic-bezier(0.2, 0.9, 0.3, 1.4);
  }
  @keyframes dog-bump {
    0% { transform: scale(1.35); }
    100% { transform: scale(1); }
  }
  .lane-dogs small, .lane-score small {
    font-size: calc(var(--s) * 1.3vh);
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .lane.lead .dogs-num, .lane.lead .lane-score { color: var(--hds-accent-text); }
  .lane-meter { position: relative; height: calc(var(--s) * 1.2vh); border-radius: 999px; background: var(--bg-surface-dim); overflow: hidden; }
  .meter-fill {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    transform-origin: left center;
    background: var(--hds-lane-0);
    transition: transform 200ms linear;
  }
  .lane-1 .meter-fill { background: var(--hds-lane-1); }
  .lane-2 .meter-fill { background: var(--hds-lane-2); }
  .meter-line { position: absolute; top: 0; bottom: 0; width: 3px; margin-left: -1.5px; background: var(--text-primary); }
  .lane-foot { display: flex; align-items: baseline; justify-content: space-between; gap: 0.6em; }
  .lane-score { font-size: calc(var(--s) * 2.1vh); font-weight: 900; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .lane-neat { font-size: calc(var(--s) * 1.5vh); font-weight: 700; color: var(--text-muted); white-space: nowrap; }

  .splat {
    position: absolute;
    right: 4%;
    top: -10%;
    padding: 0.05em 0.4em;
    border-radius: 0.3em;
    font-family: var(--font-display);
    font-size: calc(var(--s) * 2.4vh);
    letter-spacing: 0.06em;
    color: #ffffff;
    background: var(--hds-accent);
    pointer-events: none;
    animation: splat-pop 1.6s cubic-bezier(0.2, 0.9, 0.3, 1.3) forwards;
  }
  @keyframes splat-pop {
    0% { opacity: 0; transform: scale(1.8) rotate(-10deg); }
    15% { opacity: 1; transform: scale(0.95) rotate(-10deg); }
    80% { opacity: 1; transform: scale(1) rotate(-10deg); }
    100% { opacity: 0; transform: scale(1) rotate(-10deg); }
  }

  .lane.through { transform: scale(1.03); }
  .lane.out { opacity: 0.5; transform: translateY(0.6vh); }
  .stamp {
    position: absolute;
    left: 55%;
    top: 50%;
    padding: 0.1em 0.45em;
    border-radius: 0.35em;
    font-family: var(--font-display);
    font-size: calc(var(--s) * 3.4vh);
    letter-spacing: 0.08em;
    line-height: 1.05;
    color: #ffffff;
    background: var(--hds-stamp);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--hds-stamp) 35%, transparent), 0 8px 18px -8px rgba(0, 0, 0, 0.5);
    transform: translate(-50%, -50%) rotate(-8deg);
    pointer-events: none;
    animation: stamp-in 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  @keyframes stamp-in {
    0% { opacity: 0; transform: translate(-50%, -50%) rotate(-8deg) scale(1.8); }
    70% { opacity: 1; transform: translate(-50%, -50%) rotate(-8deg) scale(0.94); }
    100% { opacity: 1; transform: translate(-50%, -50%) rotate(-8deg) scale(1); }
  }

  .cd-overlay { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none; }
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
    color: var(--hds-accent-text);
    text-shadow: 0 6px 30px rgba(0, 0, 0, 0.35);
    animation: count-pop 420ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  }
  .cd-num.go {
    color: #1a2e05;
    background: var(--pop-lime);
    border-radius: 0.2em;
    padding: 0 0.25em;
    text-shadow: none;
  }
  @keyframes count-pop {
    from { opacity: 0; transform: scale(1.7); }
    to { opacity: 1; transform: scale(1); }
  }

  .byes, .splat-feed {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.8vw;
    min-height: clamp(1.6rem, 4.4vh, 2.6rem);
    font-size: clamp(0.85rem, 2.2vh, 1.3rem);
    font-weight: 700;
    color: var(--text-muted);
  }
  .bye-chip, .splat-note {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    padding: 0.3vh 0.8vw 0.3vh 0.3vw;
    border-radius: 999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    color: var(--text-primary);
    white-space: nowrap;
  }
  .splat-note {
    padding: 0.4vh 0.9vw;
    background: var(--hds-accent);
    border-color: transparent;
    color: #ffffff;
    animation: note-in 300ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  @keyframes note-in {
    from { opacity: 0; transform: translateY(1vh) scale(0.9); }
    to { opacity: 1; transform: none; }
  }
  .bye-more { color: var(--text-faint); }

  /* ── Sloppiest dog ───────────────────────────────────────────────── */
  .slop { gap: 2.4vh; }
  .slop-stage { position: relative; display: grid; place-items: center; }
  .slop-burst {
    position: absolute;
    width: 72vh;
    height: 72vh;
    max-width: 90vw;
    border-radius: 999px;
    background: radial-gradient(circle, color-mix(in srgb, var(--hds-accent) 28%, transparent) 0%, transparent 65%);
    animation: burst 900ms ease-out both;
  }
  @keyframes burst {
    from { opacity: 0; transform: scale(0.4); }
    to { opacity: 1; transform: scale(1); }
  }
  .slop-dog {
    position: relative;
    width: min(62vw, 82vh);
    aspect-ratio: 200 / 112;
    animation: slop-in 620ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  @keyframes slop-in {
    0% { opacity: 0; transform: translateX(-40vw) rotate(-8deg); }
    70% { opacity: 1; transform: translateX(2vw) rotate(2deg); }
    100% { opacity: 1; transform: none; }
  }
  .slop-who { display: flex; align-items: center; gap: 1.5vw; animation: lane-in 420ms ease 400ms backwards; --from: 0px; }
  .slop-ring { display: inline-flex; border-radius: 999px; box-shadow: 0 0 0 4px var(--hds-accent); }
  .slop-text { display: flex; flex-direction: column; align-items: flex-start; gap: 0.6vh; }
  .slop-name { font-family: var(--font-display); font-size: clamp(2rem, 8vh, 5rem); line-height: 0.95; color: var(--hds-accent-text); max-width: 60vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .slop-caption { font-size: clamp(1rem, 2.8vh, 1.7rem); font-weight: 800; color: var(--text-secondary); }

  /* ── Champion ────────────────────────────────────────────────────── */
  .champ-wrap { gap: 1.4vh; }
  .champ { position: relative; display: inline-flex; padding-top: 7vh; }
  .crown-drop {
    position: absolute;
    top: 0;
    left: 50%;
    transform: translateX(-50%);
    color: var(--pop-yellow);
    animation: crown-drop 760ms cubic-bezier(0.3, 1.4, 0.5, 1) 250ms both;
  }
  @keyframes crown-drop {
    from { opacity: 0; transform: translate(-50%, -30px); }
    to { opacity: 1; transform: translate(-50%, 0); }
  }
  .champ-ring {
    display: inline-flex;
    border-radius: 999px;
    box-shadow: 0 0 0 6px var(--hds-accent), 0 0 60px color-mix(in srgb, var(--hds-accent) 50%, transparent);
    animation: pop-in 520ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .champ-name {
    font-family: var(--font-display);
    font-size: clamp(2.4rem, 10vh, 6.5rem);
    line-height: 0.95;
    letter-spacing: 0.04em;
    color: var(--hds-accent-text);
    max-width: 80vw;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .awards { display: flex; flex-wrap: wrap; justify-content: center; gap: 2vw; margin-top: 1vh; }
  .award {
    display: flex;
    align-items: center;
    gap: 1vw;
    padding: 1vh 1.4vw;
    border-radius: 1.2rem;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    text-align: left;
    color: var(--hds-accent-text);
    animation: note-in 420ms ease 700ms backwards;
  }
  .award > div { display: flex; flex-direction: column; }
  .award-dog { width: 11vh; aspect-ratio: 200 / 112; }
  .award-label { font-size: clamp(0.75rem, 1.8vh, 1.1rem); font-weight: 900; letter-spacing: 0.12em; text-transform: uppercase; color: var(--text-faint); }
  .award-who { font-size: clamp(1rem, 2.7vh, 1.6rem); font-weight: 900; color: var(--text-primary); white-space: nowrap; }

  @media (prefers-reduced-motion: reduce) {
    .heat, .lane, .dogs-num, .splat, .stamp, .cd-num, .splat-note, .slop-burst, .slop-dog, .slop-who, .crown-drop, .champ-ring, .award {
      animation: none;
    }
    .lane.through, .lane.out { transform: none; }
  }
</style>
