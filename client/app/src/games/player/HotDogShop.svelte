<script lang="ts">
  /**
   * Phone game component for "Hot Dog Shop" (registry-41).
   *
   * A knockout bracket of head-to-head heats; every heat of a round plays at
   * the same time. In a heat this phone is a hot dog counter
   * (shared/HotDogCounter.svelte): squeeze ketchup and mustard onto each dog
   * up to the fill line, let go, and the next dog slides in. Each dog is
   * reported to the server (`dog_done`), which validates it and scores it
   * (more dogs, and neater dogs, score more). Rivals' dogs, scores and live
   * meters show along the top.
   *
   * Byes, knocked-out players and late joiners watch every heat live instead
   * (never someone else's "You lost"). After each round everyone sees the
   * round's sloppiest dog; then the bracket advances; then the champion.
   *
   * Server messages listened:
   *   hds_bracket_init, hds_wave_start, hds_countdown, hds_go, hds_timer_start,
   *   hds_dog_ok, hds_dog_rejected, hds_live, hds_splat, hds_heat_result,
   *   hds_sloppiest, hds_bracket_round_advance, hds_tournament_complete,
   *   round_skipped
   * Sends (game_input):
   *   { action: "dog_done", matchId, dogIndex, ketchup, mustard, spill, ms }
   *   { action: "fill", matchId, dogIndex, fill }
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import HotDogCounter from "../shared/HotDogCounter.svelte";
  import HotDogSvg from "../shared/HotDogSvg.svelte";
  import { impactHaptic, successHaptic, warningHaptic } from "../../lib/haptics";
  import { requestRoundState } from "../roundStateSync";
  import {
    SIZE_LABEL,
    advanceRule,
    describeHeatResult,
    findHeatFor,
    hdsRole,
    isInBracket,
    knockoutRound,
    liveFromResult,
    localEndsAt,
    meterFrac,
    mergeLive,
    messCaption,
    ordinal,
    rejectReasonText,
    secondsLeft,
    waveTitle,
  } from "../shared/hotDogShop";
  import type {
    DogGrade,
    DogSpec,
    HdsBracketInitPayload,
    HdsChampionPayload,
    HdsDogOkPayload,
    HdsDogRejectedPayload,
    HdsGoPayload,
    HdsHeatResultPayload,
    HdsLivePayload,
    HdsLiveTable,
    HdsSloppiestPayload,
    HdsSloppyDog,
    HdsTimerStartPayload,
    HdsWaveStartPayload,
  } from "../shared/hotDogShop";
  import {
    hotDogSoundEnabled,
    playCountBeep,
    playSplat,
    playWinChime,
    setHotDogSoundEnabled,
    unlockHotDogAudio,
  } from "../shared/hotDogShopFx";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Phase ─────────────────────────────────────────────────────────────

  type Phase = "waiting" | "wave" | "sloppiest" | "advance" | "champion";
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
  let roundSkipped = false;
  let skipReason = "";

  // ── Timers ────────────────────────────────────────────────────────────

  let countdownValue = 0;
  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  let durationMs = 0;
  let endsAt = 0;
  let timeRemaining = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  // ── My heat ───────────────────────────────────────────────────────────

  let myMatchId = "";
  let myPractice = false;
  let dogs: DogSpec[] = [];
  let startIndex = 0;
  let resetKey = 0;
  let shopOpen = false;
  /** Server-confirmed dogs and points for this heat. */
  let ackServed = 0;
  let ackScore = 0;
  /** Dogs sent but not yet confirmed (shown optimistically). */
  interface Pending { dogIndex: number; points: number }
  let pending: Pending[] = [];
  let counter: HotDogCounter | undefined;

  // ── Toasts ────────────────────────────────────────────────────────────

  let rejectText = "";
  let rejectKey = 0;
  let rejectTimer: ReturnType<typeof setTimeout> | null = null;
  interface SplatToast { key: number; name: string; mess: number }
  let splatToast: SplatToast | null = null;
  let splatTimer: ReturnType<typeof setTimeout> | null = null;
  /** playerId → flash key: a rival just made a sloppy dog. */
  let rivalSplat: Record<string, number> = {};
  let splatSeq = 0;

  let reducedMotion = false;
  let soundOn = true;

  // ── Actions ───────────────────────────────────────────────────────────

  function onServe(
    e: CustomEvent<{ dogIndex: number; ketchup: number; mustard: number; spill: number; ms: number; points: number; grade: DogGrade }>,
  ): void {
    if (!myMatchId) return;
    const d = e.detail;
    room.send("game_input", {
      action: "dog_done",
      matchId: myMatchId,
      dogIndex: d.dogIndex,
      ketchup: d.ketchup,
      mustard: d.mustard,
      spill: d.spill,
      ms: d.ms,
    });
    pending = [...pending.filter((p) => p.dogIndex !== d.dogIndex), { dogIndex: d.dogIndex, points: d.points }];
  }

  function onFill(e: CustomEvent<{ dogIndex: number; fill: number }>): void {
    if (!myMatchId || !shopOpen) return;
    room.send("game_input", { action: "fill", matchId: myMatchId, dogIndex: e.detail.dogIndex, fill: e.detail.fill });
  }

  function toggleSound(): void {
    soundOn = !soundOn;
    setHotDogSoundEnabled(soundOn);
  }

  // ── Timers ────────────────────────────────────────────────────────────

  function startTimer(ms: number, end: number): void {
    clearTimer();
    durationMs = ms;
    endsAt = end;
    timeRemaining = secondsLeft(endsAt);
    timerInterval = setInterval(() => {
      timeRemaining = secondsLeft(endsAt);
      if (timeRemaining <= 0) {
        shopOpen = false;
        clearTimer();
      }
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

  function showReject(text: string): void {
    rejectText = text;
    rejectKey++;
    if (rejectTimer) clearTimeout(rejectTimer);
    rejectTimer = setTimeout(() => {
      rejectText = "";
      rejectTimer = null;
    }, 2600);
  }

  // ── Message handlers ──────────────────────────────────────────────────

  function onBracketInit(data: HdsBracketInitPayload): void {
    if (phase !== "wave") phase = "waiting";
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
    myMatchId = "";
    myPractice = data.practice;
    shopOpen = false;
    ackServed = 0;
    ackScore = 0;
    pending = [];
    rivalSplat = {};
    splatToast = null;
    timeRemaining = 0;
    durationMs = 0;
    clearTimer();
    clearCountdown();
  }

  function onCountdown(data: { seconds: number }): void {
    wavePhase = "countdown";
    countdownValue = data.seconds;
    const heat = wave ? findHeatFor(wave.heats, me?.id) : null;
    const entrant = !!heat && !results[heat.matchId];
    if (entrant) {
      impactHaptic("light");
      playCountBeep(false);
    }
    clearCountdown();
    countdownInterval = setInterval(() => {
      countdownValue--;
      if (countdownValue > 0 && entrant) {
        impactHaptic("light");
        playCountBeep(false);
      }
      if (countdownValue <= 0) clearCountdown();
    }, 1000);
  }

  function onGo(data: HdsGoPayload): void {
    myMatchId = data.matchId;
    myPractice = data.practice;
    dogs = data.dogs;
    ackServed = data.served;
    ackScore = data.score;
    pending = [];
    startIndex = data.served;
    resetKey++;
    wavePhase = "live";
    clearCountdown();
    countdownValue = 0;
    const end = localEndsAt(data.remainingMs, data.endsAt);
    shopOpen = end > Date.now();
    startTimer(data.durationMs, end);
    impactHaptic("medium");
    playCountBeep(true);
  }

  function onTimerStart(data: HdsTimerStartPayload): void {
    if (wavePhase === "result") return;
    wavePhase = "live";
    clearCountdown();
    countdownValue = 0;
    if (!timerInterval) startTimer(data.durationMs, localEndsAt(data.remainingMs, data.endsAt));
  }

  function onDogOk(data: HdsDogOkPayload): void {
    if (data.matchId !== myMatchId) return;
    ackServed = Math.max(ackServed, data.served);
    ackScore = data.score;
    pending = pending.filter((p) => p.dogIndex >= data.served);
  }

  function onDogRejected(data: HdsDogRejectedPayload): void {
    if (data.matchId !== myMatchId) return;
    ackServed = data.served;
    pending = [];
    counter?.resync(data.served);
    warningHaptic();
    showReject(rejectReasonText(data.reason));
  }

  function onLive(data: HdsLivePayload): void {
    live = mergeLive(live, data);
  }

  function onSplat(data: HdsSloppyDog): void {
    if (data.playerId === me?.id) return;
    const heat = wave ? findHeatFor(wave.heats, me?.id) : null;
    if (heat && heat.matchId === data.matchId && wavePhase === "live") {
      rivalSplat = { ...rivalSplat, [data.playerId]: ++splatSeq };
      return;
    }
    splatToast = { key: ++splatSeq, name: data.name, mess: data.mess };
    if (splatTimer) clearTimeout(splatTimer);
    splatTimer = setTimeout(() => {
      splatToast = null;
      splatTimer = null;
    }, 2200);
  }

  function onHeatResult(data: HdsHeatResultPayload): void {
    results = { ...results, [data.matchId]: data };
    live = liveFromResult(live, data);

    const heat = wave ? findHeatFor(wave.heats, me?.id) : null;
    if (heat && heat.matchId === data.matchId) {
      shopOpen = false;
      const mine = data.standings.find((s) => s.playerId === me?.id);
      if (mine) {
        ackServed = mine.dogs;
        ackScore = mine.score;
        pending = [];
      }
      if (!data.practice && mine?.advanced) {
        successHaptic();
        playWinChime();
      }
    }
    if (wave && wave.heats.every((h) => !!results[h.matchId])) {
      wavePhase = "result";
      clearTimer();
      timeRemaining = 0;
    }
  }

  function onSloppiest(data: HdsSloppiestPayload): void {
    sloppiest = data;
    if (!data.dog) return;
    phase = "sloppiest";
    shopOpen = false;
    clearTimer();
    if (data.dog.playerId === me?.id) {
      playSplat();
      impactHaptic("heavy");
    }
  }

  function onBracketAdvance(data: { newRound: number }): void {
    phase = "advance";
    nextRound = data.newRound;
    wave = null;
    shopOpen = false;
    clearTimer();
    clearCountdown();
  }

  function onTournamentComplete(data: HdsChampionPayload): void {
    phase = "champion";
    champion = data;
    wave = null;
    shopOpen = false;
    clearTimer();
    clearCountdown();
    if (data.championId === me?.id) {
      successHaptic();
      playWinChime();
    }
  }

  function onRoundSkipped(data: { reason: string }): void {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────

  onMount(() => {
    reducedMotion = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    soundOn = hotDogSoundEnabled();
    document.addEventListener("pointerdown", unlockHotDogAudio, { passive: true });
    unsubs = [
      room.onMessage("hds_bracket_init", onBracketInit),
      room.onMessage("hds_wave_start", onWaveStart),
      room.onMessage("hds_countdown", onCountdown),
      room.onMessage("hds_go", onGo),
      room.onMessage("hds_timer_start", onTimerStart),
      room.onMessage("hds_dog_ok", onDogOk),
      room.onMessage("hds_dog_rejected", onDogRejected),
      room.onMessage("hds_live", onLive),
      room.onMessage("hds_splat", onSplat),
      room.onMessage("hds_heat_result", onHeatResult),
      room.onMessage("hds_sloppiest", onSloppiest),
      room.onMessage("hds_bracket_round_advance", onBracketAdvance),
      room.onMessage("hds_tournament_complete", onTournamentComplete),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
    // After a refresh/reconnect the component remounts mid-bracket: ask for
    // the current sub-phase (and, mid-heat, this phone's dogs so far).
    requestRoundState(room);
  });

  onDestroy(() => {
    clearTimer();
    clearCountdown();
    if (rejectTimer) clearTimeout(rejectTimer);
    if (splatTimer) clearTimeout(splatTimer);
    if (typeof document !== "undefined") document.removeEventListener("pointerdown", unlockHotDogAudio);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ───────────────────────────────────────────────────────────

  $: meId = me?.id;
  $: myHeat = wave ? findHeatFor(wave.heats, meId) : null;
  $: knockedOut = knockoutRound(state.bracket, meId);
  $: inBracket = isInBracket(state.bracket, meId);
  $: role = hdsRole(wave, meId, !!me?.isEliminated || knockedOut > 0);
  $: myResult = myHeat ? results[myHeat.matchId] ?? null : null;
  $: myServed = ackServed + pending.filter((p) => p.dogIndex >= ackServed).length;
  $: myScore = ackScore + pending.filter((p) => p.dogIndex >= ackServed).reduce((n, p) => n + p.points, 0);
  $: rivals = myHeat
    ? myHeat.playerIds
        .map((pid, i) => ({ pid, name: myHeat?.playerNames[i] ?? "Player", row: live[myHeat?.matchId ?? ""]?.[pid] }))
        .filter((r) => r.pid !== meId)
    : [];
  $: leading = rivals.every((r) => (r.row?.score ?? 0) < myScore) && myScore > 0;
  $: trailing = rivals.some((r) => (r.row?.score ?? 0) > myScore);
  $: timerDisplay = Math.ceil(timeRemaining);
  $: timeLeftFrac = durationMs > 0 ? Math.min(1, Math.max(0, timeRemaining / (durationMs / 1000))) : 0;
  $: title = wave ? waveTitle(wave.wave, wave.totalWaves, wave.practice) : "";
  $: showCounter = phase === "wave" && role === "entrant" && wavePhase === "live" && !myResult && dogs.length > 0;
  $: myStanding = myResult?.standings.find((s) => s.playerId === meId);
  $: myPlace = myResult ? myResult.standings.findIndex((s) => s.playerId === meId) + 1 : 0;
  $: outcome = !myResult ? "" : myResult.practice ? "practice" : myStanding?.advanced ? "through" : "out";
  $: winnerName = myResult?.standings.find((s) => s.advanced && s.playerId !== meId)?.name ?? "";
  $: isChampion = !!champion && champion.championId === meId;
  $: slopDog = sloppiest?.dog ?? null;
  $: slopMine = !!slopDog && slopDog.playerId === meId;
  $: nextLabel = wave
    ? wave.wave + 1 >= wave.totalWaves
      ? "Straight to the final"
      : `Straight to round ${wave.wave + 1}`
    : "";

  function opponentNames(ids: string[], names: string[]): string {
    return names.filter((_, i) => ids[i] !== meId).join(" & ");
  }

  function sauceRatio(d: HdsSloppyDog, which: "ketchup" | "mustard"): number {
    return (which === "ketchup" ? d.ketchup : d.mustard) / Math.max(1, d.target);
  }
</script>

<div
  class="hds-phone flex-1 w-full flex flex-col items-center gap-3 px-4 py-3"
  style="--game-accent: #e0231b; --game-accent-strong: #b5170f;"
  data-testid="hot-dog-shop"
  data-phase={phase}
  data-wave-phase={wavePhase}
  data-role={role}
>
  {#if !showCounter}
    <div class="topbar">
      <span class="eyebrow">{phase === "wave" && title ? title : "Hot Dog Shop"}</span>
      <button
        type="button"
        class="btn btn-ghost btn-sm sound-btn"
        aria-pressed={soundOn}
        on:click={toggleSound}
        data-testid="hds-sound"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.2em" />
        {soundOn ? "Sound on" : "Sound off"}
      </button>
    </div>
  {/if}

  {#if roundSkipped}
    <div class="center-stack" data-testid="hds-skipped">
      <IconTile name="timer" size="4rem" />
      <h2 class="screen-title">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if phase === "waiting"}
    <div class="center-stack" data-testid="hds-waiting">
      <IconTile name="mark-hot-dog-shop" size="5rem" />
      <h1 class="display-title">Hot Dog <span class="pop">Shop</span></h1>
      <p class="text-app-secondary font-semibold">Knockout bracket</p>
      {#if totalPlayers > 0}
        <span class="chip">{totalPlayers} players &bull; {totalWaves} {totalWaves === 1 ? "round" : "rounds"}{heatSecs ? ` • ${heatSecs}s heats` : ""}</span>
      {/if}
      <p class="text-app-muted text-sm max-w-xs">Fill each hot dog to the line, let go, and grab the next one. More dogs and neater dogs score more.</p>
      <div class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></div>
    </div>

  {:else if phase === "sloppiest" && slopDog}
    <div class="center-stack" data-testid="hds-sloppiest" data-mine={slopMine ? "true" : "false"}>
      <span class="eyebrow"><Icon name="boom" size="1.2em" /> {sloppiest?.practice ? "Warm-up's" : "This round's"} sloppiest dog</span>
      <div class="slop-dog" class:shake={!reducedMotion}>
        <HotDogSvg ketchup={sauceRatio(slopDog, "ketchup")} mustard={sauceRatio(slopDog, "mustard")} mess={slopDog.mess} seed={slopDog.dogIndex} animate={!reducedMotion} />
      </div>
      <div class="slop-who">
        <PlayerIcon player={state.players.get(slopDog.playerId)} size={44} />
        <span class="slop-name">{slopMine ? "Yours!" : slopDog.name}</span>
      </div>
      <p class="slop-caption">{SIZE_LABEL[slopDog.size]} dog &middot; {messCaption(slopDog.mess)}</p>
      <span class="chip">Still scored {slopDog.points} pts</span>
    </div>

  {:else if phase === "wave" && wave && role === "entrant" && myHeat}
    {#if myResult}
      <div class="result-card panel" data-testid="hds-result" data-outcome={outcome}>
        {#if outcome === "practice"}
          <h2 class="screen-title">Warm-up done</h2>
          <p class="text-app-secondary text-sm">Nobody goes out in practice &mdash; the real bracket is next.</p>
        {:else if outcome === "through"}
          <div class="result-icon pop-in-anim"><Icon name={myResult.isFinal ? "crown" : "check"} size="3rem" /></div>
          <h2 class="screen-title t-good">
            {#if myResult.walkover}You go through{:else if myResult.isFinal}You win the final!{:else}You're through!{/if}
          </h2>
          <p class="text-app-secondary text-sm">
            {#if myResult.walkover}Your opponent left.{:else if myResult.advancerCount > 1}{ordinal(myPlace)} &mdash; {advanceRule(myResult.advancerCount).toLowerCase()}.{:else}Best hot dog stand in the heat.{/if}
          </p>
        {:else}
          <div class="result-icon"><Icon name="close" size="3rem" /></div>
          <h2 class="screen-title t-bad">Knocked out</h2>
          <p class="text-app-secondary text-sm">{winnerName || "Your rival"} served up more. Cheer on the rest!</p>
        {/if}

        <ol class="standings">
          {#each myResult.standings as s, i (s.playerId)}
            <li
              class="standing"
              class:me={s.playerId === meId}
              class:adv={s.advanced && !myResult.practice}
              class:lost={!s.advanced && !myResult.practice}
              style="--d:{i * 90}ms"
              data-testid="hds-standing"
              data-player-id={s.playerId}
            >
              <span class="place">{ordinal(i + 1)}</span>
              <PlayerIcon player={state.players.get(s.playerId)} size={34} />
              <span class="st-name">{s.playerId === meId ? "You" : s.name}</span>
              <span class="st-stats">
                <span class="st-score">{s.score}</span>
                <span class="st-sub">{s.dogs} {s.dogs === 1 ? "dog" : "dogs"} &middot; {s.neat}% neat</span>
              </span>
              {#if myResult.practice}
                <span class="st-tag"></span>
              {:else if s.forfeited}
                <span class="st-tag tag-out">Left</span>
              {:else if s.advanced}
                <span class="st-tag tag-in">Through</span>
              {:else}
                <span class="st-tag tag-out">Out</span>
              {/if}
            </li>
          {/each}
        </ol>
        <p class="text-xs text-app-faint">
          {#if myResult.walkover}Walkover{:else if myResult.standings.some((s) => s.forfeited)}Decided by a forfeit{:else}{Math.round(myResult.durationMs / 1000)}s heat &middot; most points goes through{/if}
        </p>
      </div>
      {#if outcome === "through"}
        <Confetti count={myResult.isFinal ? 90 : 40} />
      {/if}

    {:else if showCounter}
      <div class="live-screen" data-testid="hds-live">
        <div class="hud">
          <span class="timer" class:hurry={timeRemaining < 5} data-testid="hds-timer">
            <Icon name="timer" size="1em" />{timerDisplay}
          </span>
          <div class="me-stats">
            <span class="me-dogs" data-testid="hds-my-dogs">{myServed}<small>{myServed === 1 ? "dog" : "dogs"}</small></span>
            <span class="me-score" class:t-good={leading} class:t-bad={trailing} data-testid="hds-my-score">{myScore}<small>pts</small></span>
          </div>
          <button
            type="button"
            class="btn btn-ghost btn-sm icon-btn"
            aria-pressed={soundOn}
            aria-label={soundOn ? "Sound on" : "Sound off"}
            on:click={toggleSound}
            data-testid="hds-sound"
          >
            <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.2em" />
          </button>
        </div>
        <div class="timebar" aria-hidden="true">
          <div class="timefill" class:warn={timeRemaining < 10} class:hurry={timeRemaining < 5} style="transform: scaleX({timeLeftFrac})"></div>
        </div>

        <div class="rivals">
          {#each rivals as r, i (r.pid)}
            <div class="rival" class:ahead={(r.row?.score ?? 0) > myScore} data-testid="hds-rival" data-player-id={r.pid}>
              <PlayerIcon player={state.players.get(r.pid)} size={26} />
              <span class="rname">{r.name}</span>
              <span class="rmeter" aria-hidden="true"><span class="rmeter-fill" style="transform: scaleX({meterFrac(r.row?.fill ?? 0)})"></span><span class="rmeter-line"></span></span>
              <span class="rdogs" data-testid={i === 0 ? "hds-rival-dogs" : undefined}>{r.row?.served ?? 0}</span>
              <span class="rscore">{r.row?.score ?? 0}</span>
              {#if rivalSplat[r.pid]}
                {#key rivalSplat[r.pid]}
                  <span class="rsplat">Sloppy!</span>
                {/key}
              {/if}
            </div>
          {/each}
          {#if myPractice}
            <p class="practice-note">Warm-up &mdash; nothing counts yet</p>
          {/if}
        </div>

        <HotDogCounter
          bind:this={counter}
          {dogs}
          {startIndex}
          {resetKey}
          active={shopOpen}
          {reducedMotion}
          on:serve={onServe}
          on:fill={onFill}
        />

        {#if rejectText}
          {#key rejectKey}
            <p class="toast toast-bad" role="status" data-testid="hds-reject-toast">{rejectText}</p>
          {/key}
        {/if}
      </div>

    {:else}
      <!-- Preview + countdown: who you're up against. -->
      <div class="center-stack" data-testid="hds-preview">
        <p class="lead-line">
          {#if wave.practice}Warm-up heat{:else if myHeat.isFinal}The final!{:else if myHeat.playerIds.length > 2}Your heat!{:else}Your match!{/if}
        </p>
        <div class="versus" class:small={wavePhase === "countdown"}>
          {#each myHeat.playerIds as pid, i (pid)}
            {#if i > 0}<span class="vs">VS</span>{/if}
            <div class="vs-side" class:mine={pid === meId} style="--from:{i === 0 ? -40 : 40}px">
              <span class="sticker lane-ring-{i}"><PlayerIcon player={state.players.get(pid)} size={myHeat.playerIds.length > 2 ? 52 : 64} /></span>
              <span class="vs-name">{pid === meId ? "You" : myHeat.playerNames[i]}</span>
            </div>
          {/each}
        </div>
        {#if wavePhase === "countdown"}
          {#key countdownValue}
            <p class="count-num" class:go={countdownValue <= 0} data-testid="hds-countdown">{countdownValue > 0 ? countdownValue : "GO!"}</p>
          {/key}
          <p class="text-app-muted text-sm">Bottles ready&hellip;</p>
        {:else}
          <span class="chip">{wave.practice ? "Just for fun — nobody goes out" : advanceRule(myHeat.advancerCount)}</span>
          <p class="text-app-muted text-sm">vs {opponentNames(myHeat.playerIds, myHeat.playerNames)} &middot; {wave.heatSecs}s</p>
          <div class="how panel">
            <p><b>Check each customer's order</b> &mdash; Ketchup, Mustard, or Both.</p>
            <p><b>Drag across the dog</b> to squeeze. Faster drag, bigger squirt.</p>
            <p><b>Fill to their moving line, then let go</b> to serve. Wrong sauce or overflow costs points.</p>
          </div>
        {/if}
      </div>
    {/if}

  {:else if phase === "wave" && wave}
    <!-- Bye / knocked out / watching: every live heat. -->
    <div class="spectate" data-testid="hds-spectate" data-role={role}>
      <div class="role-card panel">
        {#if role === "out"}
          <Icon name="close" size="2rem" />
          <div>
            <p class="role-title">Knocked out{knockedOut ? ` in round ${knockedOut}` : ""}</p>
            <p class="role-sub">Cheer on the rest &middot; your score {me?.score ?? 0}</p>
          </div>
        {:else if role === "bye"}
          <Icon name="check" size="2rem" />
          <div>
            <p class="role-title">Bye &mdash; you go straight through</p>
            <p class="role-sub">{nextLabel}. Watch your next rivals!</p>
          </div>
        {:else}
          <Icon name="eye" size="2rem" />
          <div>
            <p class="role-title">Watching</p>
            <p class="role-sub">{wave.heats.length} {wave.heats.length === 1 ? "heat" : "heats"} at once</p>
          </div>
        {/if}
      </div>

      {#if wavePhase === "countdown"}
        {#key countdownValue}
          <p class="count-num count-small" class:go={countdownValue <= 0}>{countdownValue > 0 ? countdownValue : "GO!"}</p>
        {/key}
      {:else if wavePhase === "live"}
        <div class="timebar" aria-hidden="true">
          <div class="timefill" class:warn={timeRemaining < 10} class:hurry={timeRemaining < 5} style="transform: scaleX({timeLeftFrac})"></div>
        </div>
      {/if}

      <div class="mini-heats">
        {#each wave.heats as heat (heat.matchId)}
          {@const res = results[heat.matchId]}
          <div class="mini-heat" class:decided={!!res} data-testid="hds-mini-heat" data-match-id={heat.matchId}>
            {#each heat.playerIds as pid, lane (pid)}
              {@const row = live[heat.matchId]?.[pid]}
              <div class="mini-row" class:out={!!res && !res.practice && !res.advancingIds.includes(pid)}>
                <PlayerIcon player={state.players.get(pid)} size={22} />
                <span class="mini-name">{heat.playerNames[lane] ?? "Player"}</span>
                <span class="mini-meter" aria-hidden="true"><span class="mini-fill lane-{lane}" style="transform: scaleX({meterFrac(row?.fill ?? 0)})"></span><span class="mini-line"></span></span>
                <span class="mini-dogs">{row?.served ?? 0}<small>dogs</small></span>
                <span class="mini-score">{row?.score ?? 0}</span>
              </div>
            {/each}
            {#if res}
              <p class="mini-result"><Icon name="check" size="1.1em" />{describeHeatResult(res)}</p>
            {/if}
          </div>
        {/each}
      </div>

      {#if splatToast}
        {#key splatToast.key}
          <p class="toast toast-splat" role="status" data-testid="hds-splat-toast">
            <Icon name="boom" size="1.1em" />{splatToast.name} made a mess &mdash; {Math.round(splatToast.mess)}% over!
          </p>
        {/key}
      {/if}
    </div>

  {:else if phase === "advance"}
    <div class="center-stack" data-testid="hds-advance">
      {#if knockedOut > 0 || me?.isEliminated}
        <IconTile name="close" size="4rem" />
        <h2 class="screen-title">Knocked out{knockedOut ? ` in round ${knockedOut}` : ""}</h2>
        <p class="text-app-secondary">Cheer on the rest!</p>
        <span class="chip">Your score: {me?.score ?? 0}</span>
      {:else if inBracket}
        <IconTile name="check" size="4rem" />
        <h2 class="screen-title t-good">You're through!</h2>
        <p class="text-app-secondary">{nextRound >= totalWaves ? "The final is next" : `Round ${nextRound} is next`}</p>
      {:else}
        <IconTile name="eye" size="4rem" />
        <h2 class="screen-title">{nextRound >= totalWaves ? "The final is next" : `Round ${nextRound} is next`}</h2>
      {/if}
    </div>

  {:else if phase === "champion" && champion}
    <div class="center-stack" data-testid="hds-champion">
      <span class="eyebrow"><Icon name="trophy" size="1.2em" /> Champion</span>
      <div class="champ">
        <span class="crown-drop"><Icon name="crown" size="3.5rem" /></span>
        <PlayerIcon player={state.players.get(champion.championId)} size={112} />
      </div>
      <h2 class="champ-name">{champion.championName}</h2>
      {#if isChampion}
        <p class="that-you">That's you!</p>
      {/if}
      {#if champion.runnerUpName}
        <p class="text-app-muted">Runner-up: {champion.runnerUpName}</p>
      {/if}
      <div class="awards">
        {#if champion.topServer}
          <span class="chip"><Icon name="flame" size="1.1em" /> Most dogs: {champion.topServer.playerId === meId ? "You" : champion.topServer.name} ({champion.topServer.dogs})</span>
        {/if}
        {#if champion.sloppiest}
          <span class="chip"><Icon name="boom" size="1.1em" /> Sloppiest: {champion.sloppiest.playerId === meId ? "You" : champion.sloppiest.name} ({Math.round(champion.sloppiest.mess)}% over)</span>
        {/if}
      </div>
      <span class="chip">Your final score: {me?.score ?? 0}</span>
    </div>
    {#if isChampion}
      <Confetti count={100} />
    {/if}
  {/if}
</div>

<style>
  .hds-phone {
    --hds-accent: #e0231b;
    --hds-accent-text: #ff6b5e;
    --hds-mustard: #f5c400;
    --hds-good: #4ade80;
    --hds-bad: #f87171;
    --hds-lane-0: #e0231b;
    --hds-lane-1: #f5c400;
    --hds-lane-2: var(--pop-teal);
    position: relative;
    isolation: isolate;
    min-height: 0;
  }
  :global(.light) .hds-phone {
    --hds-accent-text: #b5170f;
    --hds-good: #15803d;
    --hds-bad: #b91c1c;
    --hds-lane-1: #c99a00;
  }
  .t-good { color: var(--hds-good); }
  .t-bad { color: var(--hds-bad); }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    max-width: 26rem;
  }
  .sound-btn { min-height: 2.75rem; }
  .icon-btn { min-width: 2.75rem; min-height: 2.75rem; padding: 0; justify-content: center; }

  .center-stack {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.85rem;
    text-align: center;
    width: 100%;
    max-width: 26rem;
  }
  .screen-title { font-size: 1.75rem; font-weight: 900; line-height: 1.1; color: var(--text-primary); }
  .screen-title.t-good { color: var(--hds-good); }
  .screen-title.t-bad { color: var(--hds-bad); }
  .lead-line { font-size: 1.6rem; font-weight: 900; color: var(--hds-accent-text); }

  /* ── Preview ─────────────────────────────────────────────────────── */
  .versus { display: flex; align-items: center; justify-content: center; gap: 0.75rem; flex-wrap: wrap; }
  .vs-side {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.35rem;
    max-width: 7rem;
    animation: side-in 320ms cubic-bezier(0.2, 0.8, 0.3, 1) both;
  }
  @keyframes side-in {
    from { opacity: 0; transform: translateX(var(--from, 0)); }
    to { opacity: 1; transform: none; }
  }
  .sticker { display: inline-flex; border-radius: 999px; padding: 4px; box-shadow: 0 0 0 3px var(--hds-lane-0); }
  .lane-ring-1 { box-shadow: 0 0 0 3px var(--hds-lane-1); }
  .lane-ring-2 { box-shadow: 0 0 0 3px var(--hds-lane-2); }
  .vs-side.mine .vs-name { color: var(--hds-accent-text); }
  .vs-name { font-weight: 800; color: var(--text-primary); max-width: 7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vs {
    font-family: var(--font-display);
    font-size: 1.6rem;
    color: var(--text-faint);
    animation: pop-in 300ms cubic-bezier(0.2, 0.9, 0.3, 1.3) 150ms both;
  }
  .versus.small { transform: scale(0.85); }
  .how {
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    padding: 0.8rem 1rem;
    font-size: 0.9rem;
    color: var(--text-secondary);
  }
  .how b { color: var(--text-primary); }
  .count-num {
    font-family: var(--font-display);
    font-size: 6rem;
    line-height: 1;
    color: var(--hds-accent-text);
    animation: count-pop 420ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  }
  .count-num.go {
    color: #1a2e05;
    background: var(--pop-lime);
    border-radius: 0.2em;
    padding: 0 0.25em;
  }
  .count-small { font-size: 3.2rem; }
  @keyframes count-pop {
    from { opacity: 0; transform: scale(1.7); }
    to { opacity: 1; transform: scale(1); }
  }

  /* ── Live ────────────────────────────────────────────────────────── */
  .live-screen {
    position: relative;
    flex: 1;
    min-height: 0;
    width: 100%;
    max-width: 30rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .hud { display: flex; align-items: center; gap: 0.6rem; }
  .timer {
    display: inline-flex;
    align-items: center;
    gap: 0.25em;
    min-width: 3.2ch;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 1.8rem;
    font-weight: 900;
    color: var(--text-primary);
  }
  .timer.hurry { color: var(--hds-bad); }
  .me-stats { flex: 1; display: flex; justify-content: center; align-items: baseline; gap: 1rem; }
  .me-dogs, .me-score {
    font-family: var(--font-display);
    font-size: 2.1rem;
    line-height: 1;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }
  .me-score.t-good { color: var(--hds-good); }
  .me-score.t-bad { color: var(--hds-bad); }
  .me-dogs small, .me-score small {
    margin-left: 0.2em;
    font-family: inherit;
    font-size: 0.42em;
    font-weight: 800;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .timebar { position: relative; width: 100%; height: 0.45rem; border-radius: 999px; background: var(--bg-surface-dim); overflow: hidden; }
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

  .rivals { display: flex; flex-direction: column; gap: 0.3rem; }
  .rival {
    position: relative;
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) 4.5rem auto auto;
    align-items: center;
    gap: 0.5rem;
    padding: 0.3rem 0.6rem;
    border-radius: 0.9rem;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    font-size: 0.9rem;
  }
  .rival.ahead { border-color: color-mix(in srgb, var(--hds-bad) 60%, transparent); }
  .rname { font-weight: 800; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rdogs { font-weight: 900; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .rdogs::after { content: " dogs"; font-size: 0.7em; font-weight: 700; color: var(--text-muted); }
  .rscore { min-width: 3ch; text-align: right; font-weight: 900; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
  .rmeter, .mini-meter {
    position: relative;
    height: 0.5rem;
    border-radius: 999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .rmeter-fill, .mini-fill {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: var(--hds-accent);
    transition: transform 200ms linear;
  }
  .mini-fill.lane-1 { background: var(--hds-lane-1); }
  .mini-fill.lane-2 { background: var(--hds-lane-2); }
  .rmeter-line, .mini-line {
    position: absolute;
    top: 0;
    bottom: 0;
    left: calc(100% / 1.5);
    width: 2px;
    background: var(--text-primary);
  }
  .rsplat {
    position: absolute;
    right: 0.5rem;
    top: -0.6rem;
    padding: 0.05rem 0.45rem;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 900;
    color: #fff;
    background: var(--hds-accent);
    pointer-events: none;
    animation: rsplat 1.4s ease forwards;
  }
  @keyframes rsplat {
    0% { opacity: 0; transform: scale(0.5) rotate(-8deg); }
    15% { opacity: 1; transform: scale(1.1) rotate(-8deg); }
    80% { opacity: 1; transform: scale(1) rotate(-8deg); }
    100% { opacity: 0; transform: scale(1) rotate(-8deg); }
  }
  .practice-note { text-align: center; font-size: 0.8rem; font-weight: 700; color: var(--text-muted); }

  .toast {
    position: absolute;
    left: 50%;
    top: 5.5rem;
    z-index: 5;
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    max-width: 92%;
    padding: 0.45rem 0.9rem;
    border-radius: 999px;
    font-weight: 800;
    font-size: 0.9rem;
    text-align: center;
    box-shadow: 0 10px 24px -12px rgba(0, 0, 0, 0.5);
    transform: translateX(-50%);
    animation: toast-in 260ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
    pointer-events: none;
  }
  .toast-bad { background: var(--bg-surface); color: var(--hds-bad); border: 1px solid var(--border-default); }
  .toast-splat { top: auto; bottom: 1rem; position: fixed; background: var(--hds-accent); color: #fff; }
  @keyframes toast-in {
    from { opacity: 0; transform: translate(-50%, -8px) scale(0.9); }
    to { opacity: 1; transform: translate(-50%, 0) scale(1); }
  }

  /* ── Result card ─────────────────────────────────────────────────── */
  .result-card {
    width: 100%;
    max-width: 26rem;
    margin: auto 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.7rem;
    padding: 1.2rem 1rem;
    text-align: center;
  }
  .result-icon {
    display: inline-flex;
    padding: 0.6rem;
    border-radius: 999px;
    background: var(--bg-surface-dim);
  }
  .pop-in-anim { animation: pop-in 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both; }
  .standings { width: 100%; display: flex; flex-direction: column; gap: 0.4rem; margin: 0; padding: 0; list-style: none; }
  .standing {
    display: grid;
    grid-template-columns: 2.4rem auto minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 0.55rem;
    padding: 0.45rem 0.6rem;
    border-radius: 0.9rem;
    background: var(--bg-surface-dim);
    animation: row-in 360ms cubic-bezier(0.2, 0.8, 0.3, 1) var(--d) both;
    transition: opacity 300ms ease, transform 300ms ease;
  }
  @keyframes row-in {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: none; }
  }
  .standing.me { box-shadow: inset 0 0 0 2px var(--hds-accent); }
  .standing.adv { transform: scale(1.02); }
  .standing.lost { opacity: 0.6; }
  .place { font-weight: 900; color: var(--text-muted); }
  .st-name { font-weight: 800; color: var(--text-primary); text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .st-stats { display: flex; flex-direction: column; align-items: flex-end; line-height: 1.1; }
  .st-score { font-family: var(--font-display); font-size: 1.4rem; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .st-sub { font-size: 0.72rem; font-weight: 700; color: var(--text-muted); white-space: nowrap; }
  .st-tag { min-width: 3.6rem; font-size: 0.7rem; font-weight: 900; letter-spacing: 0.08em; text-transform: uppercase; text-align: right; }
  .tag-in { color: var(--hds-good); }
  .tag-out { color: var(--hds-bad); }

  /* ── Spectate ────────────────────────────────────────────────────── */
  .spectate { flex: 1; width: 100%; max-width: 26rem; display: flex; flex-direction: column; gap: 0.7rem; min-height: 0; }
  .role-card { display: flex; align-items: center; gap: 0.8rem; padding: 0.8rem 1rem; color: var(--text-secondary); }
  .role-title { font-weight: 900; color: var(--text-primary); }
  .role-sub { font-size: 0.85rem; color: var(--text-muted); }
  .mini-heats { display: flex; flex-direction: column; gap: 0.5rem; overflow-y: auto; min-height: 0; }
  .mini-heat {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    padding: 0.55rem 0.7rem;
    border-radius: 1rem;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
  }
  .mini-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) 3.6rem auto 3ch;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.88rem;
    transition: opacity 300ms ease;
  }
  .mini-row.out { opacity: 0.45; }
  .mini-name { font-weight: 800; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mini-dogs { font-weight: 900; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .mini-dogs small { margin-left: 0.2em; font-size: 0.7em; font-weight: 700; color: var(--text-muted); }
  .mini-score { text-align: right; font-weight: 900; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
  .mini-result { display: inline-flex; align-items: center; gap: 0.35em; font-size: 0.8rem; font-weight: 800; color: var(--hds-good); }

  /* ── Sloppiest ───────────────────────────────────────────────────── */
  .slop-dog { width: min(80vw, 20rem); aspect-ratio: 200 / 112; }
  .slop-dog.shake { animation: slop-in 520ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both; }
  @keyframes slop-in {
    0% { opacity: 0; transform: translateX(-30%) rotate(-6deg); }
    70% { opacity: 1; transform: translateX(3%) rotate(2deg); }
    100% { opacity: 1; transform: none; }
  }
  .slop-who { display: inline-flex; align-items: center; gap: 0.6rem; }
  .slop-name { font-family: var(--font-display); font-size: 2rem; color: var(--hds-accent-text); }
  .slop-caption { font-weight: 800; color: var(--text-secondary); }

  /* ── Champion ────────────────────────────────────────────────────── */
  .champ { position: relative; display: inline-flex; padding-top: 3rem; }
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
  .champ-name { font-family: var(--font-display); font-size: 2.6rem; line-height: 1; color: var(--hds-accent-text); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .that-you { font-weight: 900; color: var(--hds-good); }
  .awards { display: flex; flex-direction: column; align-items: center; gap: 0.4rem; }

  @media (prefers-reduced-motion: reduce) {
    .vs-side, .vs, .count-num, .standing, .slop-dog.shake, .crown-drop, .rsplat, .toast, .pop-in-anim { animation: none; }
    .standing.adv { transform: none; }
  }
</style>
