<script lang="ts">
  /**
   * Phone game component for "Tap Speed" (registry-03).
   *
   * Every heat of a bracket round plays at the same time. This phone is, per
   * round, an entrant (preview → countdown → tap pad → own result), on a bye,
   * knocked out, or just watching — the last three get a live view of every
   * heat instead (never someone else's "You Lost").
   *
   * Server messages listened:
   *   tap_bracket_init, tap_wave_start, tap_countdown, tap_go, tap_timer_start,
   *   tap_confirmed, tap_counts, tap_heat_result, tap_bracket_round_advance,
   *   tap_tournament_complete, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import { flip } from "svelte/animate";
  import { tweened } from "svelte/motion";
  import { cubicOut } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import { vibrate, tapHaptic, impactHaptic, successHaptic } from "../../lib/haptics";
  import { isNativeApp } from "../../lib/native";
  import { requestRoundState } from "../roundStateSync";
  import {
    advanceRule,
    comboTier,
    COMBO_FULL_RATE,
    describeHeatResult,
    findHeatFor,
    getTapSpeedTimeRemainingSecs,
    heatLeaderboard,
    isInBracket,
    knockoutRound,
    mergeTapCounts,
    ordinal,
    resolveTapSpeedEndsAt,
    tapRate,
    tapRole,
    waveTitle,
  } from "../tapSpeedRealtime";
  import type {
    TapChampionPayload,
    TapCountTable,
    TapCountsPayload,
    TapGoPayload,
    TapHeatResultPayload,
    TapTimerStartPayload,
    TapWaveStartPayload,
  } from "../tapSpeedRealtime";
  import {
    playCountBeep,
    playTapClick,
    playWinChime,
    setTapSoundEnabled,
    tapSoundEnabled,
    unlockTapAudio,
  } from "../shared/tapSpeedFx";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: tvConnected = !!state.viewScreenConnected;

  /** C9: per-handler unsubscribe fns so onDestroy deregisters every handler. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Phase ───────────────────────────────────────────────────────

  type Phase = "waiting" | "wave" | "advance" | "champion";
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
  let roundSkipped = false;
  let skipReason = "";

  // ── Countdown + timer ───────────────────────────────────────────

  let countdownValue = 0;
  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  let durationMs = 0;
  let endsAt = 0;
  let timeRemaining = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  // ── Tapping ─────────────────────────────────────────────────────

  let canTap = false;
  let myMatchId = "";
  let myTaps = 0;
  let tapTimes: number[] = [];
  let rate = 0;
  let lastBuzzAt = 0;
  interface Ripple { id: number; x: number; y: number }
  let ripples: Ripple[] = [];
  let rippleSeq = 0;
  let padEl: HTMLDivElement | undefined;
  let countEl: HTMLElement | undefined;
  let reducedMotion = false;
  let soundOn = true;

  /** 0 → 1 once per result: the final counts count up (V5). */
  const resultT = tweened(0, { duration: 650, easing: cubicOut });

  // ── Actions ─────────────────────────────────────────────────────

  function tap(clientX: number | null, clientY: number | null): void {
    if (!canTap) return;
    room.send("game_input", { action: "tap" });
    myTaps++;
    const now = Date.now();
    tapTimes.push(now);
    if (tapTimes.length > 40) tapTimes = tapTimes.slice(-40);
    rate = tapRate(tapTimes, now);

    // Haptics: a light tick at most every 60 ms (web Android gets a 10 ms
    // vibration; iOS Safari has no web vibration).
    if (now - lastBuzzAt >= 60) {
      lastBuzzAt = now;
      if (isNativeApp) tapHaptic();
      else void vibrate(10);
    }
    playTapClick(comboTier(rate));

    if (reducedMotion || !padEl) return;
    padEl.animate(
      [{ transform: "translateY(8px) scale(0.975)" }, { transform: "translateY(0) scale(1)" }],
      { duration: 110, easing: "cubic-bezier(0.2, 0.8, 0.3, 1.2)" },
    );
    countEl?.animate([{ transform: "scale(1.14)" }, { transform: "scale(1)" }], { duration: 130, easing: "ease-out" });
    const rect = padEl.getBoundingClientRect();
    const x = clientX === null ? rect.width / 2 : clientX - rect.left;
    const y = clientY === null ? rect.height / 2 : clientY - rect.top;
    ripples = [...ripples.slice(-5), { id: ++rippleSeq, x, y }];
  }

  function onPadTouch(e: TouchEvent): void {
    const t = e.changedTouches[0];
    tap(t ? t.clientX : null, t ? t.clientY : null);
  }

  function onPadMouse(e: MouseEvent): void {
    tap(e.clientX, e.clientY);
  }

  function dropRipple(id: number): void {
    ripples = ripples.filter((r) => r.id !== id);
  }

  function toggleSound(): void {
    soundOn = !soundOn;
    setTapSoundEnabled(soundOn);
  }

  // ── Timers ──────────────────────────────────────────────────────

  function startTimer(ms: number, end?: number): void {
    clearTimer();
    durationMs = ms;
    endsAt = resolveTapSpeedEndsAt(ms, end);
    timeRemaining = getTapSpeedTimeRemainingSecs(endsAt);
    timerInterval = setInterval(() => {
      timeRemaining = getTapSpeedTimeRemainingSecs(endsAt);
      if (canTap) {
        rate = tapRate(tapTimes, Date.now());
        if (timeRemaining <= 0) canTap = false;
      }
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
    if (phase !== "wave") phase = "waiting";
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
    canTap = false;
    myMatchId = "";
    myTaps = 0;
    tapTimes = [];
    rate = 0;
    ripples = [];
    timeRemaining = 0;
    clearTimer();
    clearCountdown();
    void resultT.set(0, { duration: 0 });
  }

  function onCountdown(data: { seconds: number }): void {
    wavePhase = "countdown";
    countdownValue = data.seconds;
    // Entrants still to play (a walkover winner has nothing to count down to).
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

  function onTapGo(data: TapGoPayload): void {
    myMatchId = data.matchId;
    canTap = true;
    myTaps = 0;
    tapTimes = [];
    rate = 0;
    wavePhase = "live";
    clearCountdown();
    countdownValue = 0;
    startTimer(data.durationMs, data.endsAt);
    impactHaptic("medium");
    playCountBeep(true);
  }

  function onTimerStart(data: TapTimerStartPayload): void {
    if (wavePhase === "result") return;
    wavePhase = "live";
    clearCountdown();
    countdownValue = 0;
    if (!timerInterval || endsAt !== data.endsAt) startTimer(data.durationMs, data.endsAt);
  }

  function onTapConfirmed(data: { matchId?: string; tapCount: number }): void {
    if (data.matchId && myMatchId && data.matchId !== myMatchId) return;
    // Optimistic taps run ahead of confirmations; never rewind the display.
    myTaps = Math.max(myTaps, data.tapCount);
  }

  function onTapCounts(data: TapCountsPayload): void {
    counts = mergeTapCounts(counts, data);
  }

  function onHeatResult(data: TapHeatResultPayload): void {
    results = { ...results, [data.matchId]: data };
    counts = { ...counts, [data.matchId]: Object.fromEntries(data.standings.map((s) => [s.playerId, s.taps])) };

    const heat = wave ? findHeatFor(wave.heats, me?.id) : null;
    if (heat && heat.matchId === data.matchId) {
      canTap = false;
      const mine = data.standings.find((s) => s.playerId === me?.id);
      if (mine) myTaps = mine.taps;
      void resultT.set(0, { duration: 0 }).then(() => resultT.set(1, { duration: reducedMotion ? 0 : 650 }));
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

  function onBracketAdvance(data: { newRound: number }): void {
    phase = "advance";
    nextRound = data.newRound;
    wave = null;
    canTap = false;
    clearTimer();
    clearCountdown();
  }

  function onTournamentComplete(data: TapChampionPayload): void {
    phase = "champion";
    champion = data;
    wave = null;
    canTap = false;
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

  // ── Lifecycle ───────────────────────────────────────────────────

  onMount(() => {
    reducedMotion = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    soundOn = tapSoundEnabled();
    document.addEventListener("pointerdown", unlockTapAudio, { passive: true });
    unsubs = [
      room.onMessage("tap_bracket_init", onBracketInit),
      room.onMessage("tap_wave_start", onWaveStart),
      room.onMessage("tap_countdown", onCountdown),
      room.onMessage("tap_go", onTapGo),
      room.onMessage("tap_timer_start", onTimerStart),
      room.onMessage("tap_confirmed", onTapConfirmed),
      room.onMessage("tap_counts", onTapCounts),
      room.onMessage("tap_heat_result", onHeatResult),
      room.onMessage("tap_bracket_round_advance", onBracketAdvance),
      room.onMessage("tap_tournament_complete", onTournamentComplete),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
    // G03-1: after a refresh/reconnect the component remounts mid-bracket;
    // ask for the current round (preview, countdown, live tapping, results…).
    requestRoundState(room);
  });

  onDestroy(() => {
    clearTimer();
    clearCountdown();
    if (typeof document !== "undefined") document.removeEventListener("pointerdown", unlockTapAudio);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ─────────────────────────────────────────────────────

  $: meId = me?.id;
  $: myHeat = wave ? findHeatFor(wave.heats, meId) : null;
  $: knockedOut = knockoutRound(state.bracket, meId);
  $: inBracket = isInBracket(state.bracket, meId);
  $: role = tapRole(wave, meId, !!me?.isEliminated || knockedOut > 0);
  $: myResult = myHeat ? results[myHeat.matchId] ?? null : null;
  $: board = myHeat
    ? heatLeaderboard(myHeat, { ...(counts[myHeat.matchId] ?? {}), ...(meId ? { [meId]: myTaps } : {}) })
    : [];
  $: myRank = board.find((r) => r.playerId === meId)?.rank ?? 0;
  $: rivals = board.filter((r) => r.playerId !== meId);
  $: tier = comboTier(rate);
  $: comboFill = Math.min(1, rate / COMBO_FULL_RATE);
  $: timerDisplay = Math.ceil(timeRemaining);
  $: timeLeftFrac = durationMs > 0 ? Math.min(1, Math.max(0, timeRemaining / (durationMs / 1000))) : 0;
  $: title = wave ? waveTitle(wave.wave, wave.totalWaves, wave.practice) : "";
  $: showPad = phase === "wave" && role === "entrant" && wavePhase === "live" && !myResult;
  $: allTaps = Object.values(counts).flatMap((row) => Object.values(row));
  $: maxTaps = Math.max(1, ...allTaps);
  $: myStanding = myResult?.standings.find((s) => s.playerId === meId);
  $: myPlace = myResult ? myResult.standings.findIndex((s) => s.playerId === meId) + 1 : 0;
  $: outcome = !myResult
    ? ""
    : myResult.practice
      ? "practice"
      : myStanding?.advanced
        ? "through"
        : "out";
  $: winnerName = myResult?.standings.find((s) => s.advanced)?.name ?? "";
  $: isChampion = !!champion && champion.championId === meId;
  $: nextLabel = wave
    ? wave.wave + 1 >= wave.totalWaves
      ? "Straight to the final"
      : `Straight to round ${wave.wave + 1}`
    : "";

  function opponentNames(heatIds: string[], names: string[]): string {
    const others = names.filter((_, i) => heatIds[i] !== meId);
    return others.join(" & ");
  }
</script>

<div
  class="ts-phone flex-1 w-full flex flex-col items-center gap-4 px-4 py-4"
  style="--game-accent: #ff7a3d; --game-accent-strong: #e8590c;"
  data-testid="tap-speed"
>
  {#if !showPad}
    <div class="topbar">
      <span class="eyebrow">{phase === "wave" && title ? title : "Tap Speed"}</span>
      <button
        type="button"
        class="btn btn-ghost btn-sm sound-btn"
        aria-pressed={soundOn}
        on:click={toggleSound}
        data-testid="tap-speed-sound"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.2em" />
        {soundOn ? "Sound on" : "Sound off"}
      </button>
    </div>
  {/if}

  {#if roundSkipped}
    <div class="center-stack">
      <IconTile name="timer" size="4rem" />
      <h2 class="screen-title">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if phase === "waiting"}
    <div class="center-stack" data-testid="tap-speed-waiting">
      <IconTile name="mark-tap-speed" size="5rem" />
      <h1 class="display-title">Tap <span class="pop">Speed</span></h1>
      <p class="text-app-secondary font-semibold">Bracket tournament</p>
      {#if totalPlayers > 0}
        <span class="chip">{totalPlayers} players &bull; {totalWaves} {totalWaves === 1 ? "round" : "rounds"}</span>
      {/if}
      <p class="text-app-muted text-sm max-w-xs">Every heat in a round plays at the same time. Get your thumb ready!</p>
      <div class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></div>
    </div>

  {:else if phase === "wave" && wave && role === "entrant" && myHeat}
    {#if myResult}
      <!-- Own result (V5): count-up, winner row lifts, loser rows fade. -->
      <div class="result-card panel" data-testid="tap-speed-result" data-outcome={outcome}>
        {#if outcome === "practice"}
          <h2 class="screen-title">Warm-up done</h2>
          <p class="text-app-secondary text-sm">Nobody goes out in practice &mdash; the real bracket is next.</p>
        {:else if outcome === "through"}
          <div class="result-icon pop-drop"><Icon name={myResult.isFinal ? "crown" : "check"} size="3rem" /></div>
          <h2 class="screen-title t-good">
            {#if myResult.walkover}You go through{:else if myResult.isFinal}You win the final!{:else}You're through!{/if}
          </h2>
          <p class="text-app-secondary text-sm">
            {#if myResult.walkover}Your opponent left.{:else if myResult.advancerCount > 1}{ordinal(myPlace)} &mdash; {advanceRule(myResult.advancerCount).toLowerCase()}.{:else}Fastest thumb in the heat.{/if}
          </p>
        {:else}
          <div class="result-icon"><Icon name="close" size="3rem" /></div>
          <h2 class="screen-title t-bad">Knocked out</h2>
          <p class="text-app-secondary text-sm">{winnerName} was faster. Cheer on the rest!</p>
        {/if}

        <ol class="standings">
          {#each myResult.standings as s, i (s.playerId)}
            <li
              class="standing"
              class:me={s.playerId === meId}
              class:adv={s.advanced && !myResult.practice}
              class:lost={!s.advanced && !myResult.practice}
              style="--d:{i * 90}ms"
            >
              <span class="place">{ordinal(i + 1)}</span>
              <PlayerIcon player={state.players.get(s.playerId)} size={36} />
              <span class="st-name">{s.playerId === meId ? "You" : s.name}</span>
              <span class="st-taps">{Math.round(s.taps * $resultT)}</span>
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
          {#if myResult.walkover}Walkover{:else if myResult.standings.some((s) => s.forfeited)}Decided by a forfeit{:else}{(myResult.durationMs / 1000).toFixed(1)}s heat{/if}
        </p>
      </div>
      {#if outcome === "through"}
        <Confetti count={myResult.isFinal ? 90 : 40} />
      {/if}

    {:else if wavePhase === "live"}
      <!-- The tap pad (V2) -->
      <div class="tap-screen" data-testid="tap-speed-tapping">
        <div class="tap-head">
          <span class="eyebrow">{title}</span>
          <span class="timer" class:hurry={timeRemaining < 3} data-testid="tap-speed-timer">
            <Icon name="timer" size="1em" />{timerDisplay}
          </span>
        </div>
        <div class="timebar" aria-hidden="true">
          <div
            class="timefill"
            class:warn={timeRemaining < 7}
            class:hurry={timeRemaining < 3}
            style="transform: scaleX({timeLeftFrac})"
          ></div>
        </div>

        <div class="scoreline">
          <div class="me-score">
            <span class="lbl">You</span>
            <span
              class="num"
              class:t-good={myRank === 1 && rivals.every((r) => r.taps < myTaps)}
              class:t-bad={rivals.some((r) => r.taps > myTaps)}
            >{myTaps}</span>
            {#if myHeat.playerIds.length > 2}
              <span class="rank-chip" class:safe={myRank > 0 && myRank <= myHeat.advancerCount}>{ordinal(myRank || 1)}</span>
            {/if}
          </div>
          <div class="rivals">
            {#each rivals as r, i (r.playerId)}
              <div class="rival">
                <PlayerIcon player={state.players.get(r.playerId)} size={22} />
                <span class="rname">{r.name}</span>
                <span class="rnum" data-testid={i === 0 ? "tap-speed-opponent-count" : undefined}>{r.taps}</span>
              </div>
            {/each}
          </div>
        </div>

        <div class="combo-row">
          <div class="combo" aria-hidden="true">
            <div class="combo-fill" style="transform: scaleX({comboFill})"></div>
          </div>
          <span class="combo-slot">
            {#key tier}
              {#if tier > 0}
                <span class="combo-chip tier-{tier}" data-testid="tap-speed-combo">
                  <Icon name="flame" size="1.1em" />{tier === 2 ? "ON FIRE!" : "HOT!"}
                </span>
              {/if}
            {/key}
          </span>
        </div>

        <div class="pad-wrap">
          <div class="pad-edge" aria-hidden="true"></div>
          <!-- svelte-ignore a11y-no-static-element-interactions -->
          <div
            class="pad"
            class:dead={!canTap}
            bind:this={padEl}
            on:touchstart|preventDefault={onPadTouch}
            on:mousedown={onPadMouse}
            data-testid="tap-speed-pad"
          >
            {#each ripples as r (r.id)}
              <span class="ripple" style="left:{r.x}px;top:{r.y}px" on:animationend={() => dropRipple(r.id)}></span>
            {/each}
            <span class="pad-count" bind:this={countEl} data-testid="tap-speed-my-count">{myTaps}</span>
            <span class="pad-label"><Icon name="tap" mono size="1.3em" /> Tap!</span>
          </div>
        </div>
      </div>

    {:else}
      <!-- Preview + countdown: who you're up against (V3/V4). -->
      <div class="center-stack" data-testid="tap-speed-preview">
        <p class="lead-line">
          {#if wave.practice}Warm-up heat{:else if myHeat.isFinal}The final!{:else if myHeat.playerIds.length > 2}Your heat!{:else}Your match!{/if}
        </p>
        <div class="versus" class:small={wavePhase === "countdown"}>
          {#each myHeat.playerIds as pid, i (pid)}
            {#if i > 0}<span class="vs" style="--d:{150 + i * 60}ms">VS</span>{/if}
            <div class="vs-side" class:mine={pid === meId} style="--from:{i === 0 ? -40 : 40}px">
              <span class="sticker lane-ring-{i}"><PlayerIcon player={state.players.get(pid)} size={myHeat.playerIds.length > 2 ? 52 : 64} /></span>
              <span class="vs-name">{pid === meId ? "You" : myHeat.playerNames[i]}</span>
            </div>
          {/each}
        </div>
        {#if wavePhase === "countdown"}
          {#key countdownValue}
            <p class="count-num" class:go={countdownValue <= 0} data-testid="tap-speed-countdown">{countdownValue > 0 ? countdownValue : "GO!"}</p>
          {/key}
          <p class="text-app-muted text-sm">Get your thumb ready&hellip;</p>
        {:else}
          <span class="chip">
            {wave.practice ? "Just for fun — nobody goes out" : advanceRule(myHeat.advancerCount)}
          </span>
          <p class="text-app-muted text-sm">vs {opponentNames(myHeat.playerIds, myHeat.playerNames)}</p>
        {/if}
      </div>
    {/if}

  {:else if phase === "wave" && wave}
    <!-- Bye / knocked out / watching: live heats on phone only when no TV is connected. -->
    <div class="spectate" data-testid="tap-speed-spectate" data-role={role}>
      <div class="role-card panel">
        {#if role === "out"}
          <Icon name="close" size="2rem" />
          <div>
            <p class="role-title">Knocked out{knockedOut ? ` in round ${knockedOut}` : ""}</p>
            <p class="role-sub">{tvConnected ? "Watch the TV" : "Cheer on the rest"} &middot; score {me?.score ?? 0}</p>
          </div>
        {:else if role === "bye"}
          <Icon name="check" size="2rem" />
          <div>
            <p class="role-title">Bye &mdash; straight through</p>
            <p class="role-sub">{nextLabel}{tvConnected ? " · Watch the TV" : ""}</p>
          </div>
        {:else}
          <Icon name="eye" size="2rem" />
          <div>
            <p class="role-title">Watching</p>
            <p class="role-sub">{tvConnected ? "Watch the heats on the TV" : `${wave.heats.length} ${wave.heats.length === 1 ? "heat" : "heats"} live`}</p>
          </div>
        {/if}
      </div>

      {#if wavePhase === "countdown"}
        {#key countdownValue}
          <p class="count-num count-small" class:go={countdownValue <= 0}>{countdownValue > 0 ? countdownValue : "GO!"}</p>
        {/key}
      {:else if wavePhase === "live"}
        <div class="timebar" aria-hidden="true">
          <div class="timefill" class:warn={timeRemaining < 7} class:hurry={timeRemaining < 3} style="transform: scaleX({timeLeftFrac})"></div>
        </div>
      {/if}

      {#if !tvConnected}
        <div class="mini-heats">
          {#each wave.heats as heat (heat.matchId)}
            {@const res = results[heat.matchId]}
            <div class="mini-heat" class:decided={!!res}>
              {#each heatLeaderboard(heat, counts[heat.matchId]) as r (r.playerId)}
                <div class="mini-row" class:out={!!res && !res.practice && !res.advancingIds.includes(r.playerId)} animate:flip={{ duration: 220 }}>
                  <PlayerIcon player={state.players.get(r.playerId)} size={22} />
                  <span class="mini-name">{r.name}</span>
                  <span class="mini-bar"><span class="mini-fill lane-{r.lane}" style="transform: scaleX({r.taps / maxTaps})"></span></span>
                  <span class="mini-count">{r.taps}</span>
                </div>
              {/each}
              {#if res}
                <p class="mini-result"><Icon name="check" size="1.1em" />{describeHeatResult(res)}</p>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>

  {:else if phase === "advance"}
    <div class="center-stack" data-testid="tap-speed-advance">
      {#if knockedOut > 0 || me?.isEliminated}
        <IconTile name="close" size="4rem" />
        <h2 class="screen-title">Knocked out{knockedOut ? ` in round ${knockedOut}` : ""}</h2>
        <p class="text-app-secondary">{tvConnected ? "Eyes on the TV" : "Cheer on the rest!"}</p>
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
    <div class="center-stack" data-testid="tap-speed-champion">
      <span class="eyebrow"><Icon name="trophy" size="1.2em" /> Champion</span>
      <div class="champ">
        <span class="crown-drop"><Icon name="crown" size="3.5rem" /></span>
        <PlayerIcon player={state.players.get(champion.championId)} size={120} />
      </div>
      <h2 class="champ-name">{champion.championName}</h2>
      {#if isChampion}
        <p class="that-you">That's you!</p>
      {/if}
      {#if !tvConnected && champion.runnerUpName}
        <p class="text-app-muted">Runner-up: {champion.runnerUpName}</p>
      {/if}
      <span class="chip">Your final score: {me?.score ?? 0}</span>
    </div>
    {#if isChampion}
      <Confetti count={100} />
    {/if}
  {/if}
</div>

<style>
  .ts-phone {
    --ts-accent: #ff7a3d;
    --ts-accent-text: #ff9a62;
    --ts-good: #4ade80;
    --ts-bad: #f87171;
    --ts-lane-0: #ff7a3d;
    --ts-lane-1: var(--pop-pink);
    --ts-lane-2: var(--pop-teal);
    position: relative;
    isolation: isolate;
  }
  :global(.light) .ts-phone {
    --ts-accent-text: #c2410c;
    --ts-good: #15803d;
    --ts-bad: #b91c1c;
  }
  .t-good { color: var(--ts-good); }
  .t-bad { color: var(--ts-bad); }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    max-width: 24rem;
  }
  .sound-btn { min-height: 2.75rem; }

  .center-stack {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.9rem;
    text-align: center;
    width: 100%;
    max-width: 24rem;
  }
  .screen-title { font-size: 1.75rem; font-weight: 900; line-height: 1.1; color: var(--text-primary); }
  .screen-title.t-good { color: var(--ts-good); }
  .screen-title.t-bad { color: var(--ts-bad); }
  .lead-line { font-size: 1.6rem; font-weight: 900; color: var(--ts-accent-text); }

  /* ── Preview: stickers slide in, VS pops (V3) ───────────────────── */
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
  .sticker {
    display: inline-flex;
    border-radius: 999px;
    padding: 4px;
    box-shadow: 0 0 0 3px var(--ts-lane-0);
  }
  .lane-ring-1 { box-shadow: 0 0 0 3px var(--ts-lane-1); }
  .lane-ring-2 { box-shadow: 0 0 0 3px var(--ts-lane-2); }
  .vs-side.mine .sticker { box-shadow: 0 0 0 4px var(--ts-accent), 0 0 18px color-mix(in srgb, var(--ts-accent) 55%, transparent); }
  .vs-name { font-weight: 800; color: var(--text-primary); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vs-side.mine .vs-name { color: var(--ts-accent-text); }
  .vs {
    font-family: var(--font-display);
    font-size: 1.8rem;
    color: var(--text-faint);
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
    animation-delay: var(--d, 150ms);
  }
  .versus.small .sticker :global(*) { transition: none; }
  .versus.small { transform: scale(0.82); }

  /* ── Countdown beats (V4) ─────────────────────────────────────────── */
  .count-num {
    font-family: var(--font-display);
    font-size: 7rem;
    line-height: 1;
    color: var(--ts-accent-text);
    animation: count-pop 420ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  }
  .count-num.count-small { font-size: 3.5rem; }
  .count-num.go {
    color: #1a2e05;
    background: var(--pop-lime);
    border-radius: 1.25rem;
    padding: 0.05em 0.3em;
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

  /* ── Tapping (V2) ─────────────────────────────────────────────────── */
  .tap-screen {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
    width: 100%;
    max-width: 24rem;
    -webkit-user-select: none;
    user-select: none;
  }
  .tap-head { display: flex; align-items: center; justify-content: space-between; }
  .timer {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 2.25rem;
    font-weight: 900;
    color: var(--text-primary);
  }
  .timer.hurry { color: var(--ts-bad); }
  .timebar {
    position: relative;
    width: 100%;
    height: 0.75rem;
    border-radius: 999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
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

  .scoreline { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; }
  .me-score { display: flex; align-items: baseline; gap: 0.45rem; }
  .me-score .lbl { font-size: 0.8rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.12em; color: var(--text-faint); }
  .me-score .num { font-size: 2.25rem; font-weight: 900; color: var(--text-primary); }
  .me-score .num.t-good { color: var(--ts-good); }
  .me-score .num.t-bad { color: var(--ts-bad); }
  .rank-chip {
    align-self: center;
    font-size: 0.8rem;
    font-weight: 800;
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
    color: var(--ts-bad);
    border: 1px solid currentColor;
  }
  .rank-chip.safe { color: var(--ts-good); }
  .rivals { display: flex; flex-direction: column; align-items: flex-end; gap: 0.2rem; min-width: 0; }
  .rival { display: flex; align-items: center; gap: 0.35rem; min-width: 0; }
  .rname { font-size: 0.85rem; color: var(--text-muted); max-width: 7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .rnum { font-size: 1.35rem; font-weight: 900; color: var(--text-secondary); min-width: 2ch; text-align: right; }

  .combo-row { display: flex; align-items: center; gap: 0.6rem; height: 2rem; }
  .combo {
    flex: 1;
    height: 0.6rem;
    border-radius: 999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .combo-fill {
    height: 100%;
    transform-origin: left center;
    background: linear-gradient(90deg, var(--pop-yellow), var(--pop-orange), var(--pop-pink));
    transition: transform 120ms linear;
  }
  .combo-slot { flex: none; width: 7.5rem; display: flex; justify-content: flex-end; }
  .combo-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.2rem 0.6rem;
    border-radius: 999px;
    font-weight: 900;
    font-size: 0.9rem;
    color: #2a1005;
    background: var(--pop-orange);
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .combo-chip.tier-2 { background: var(--pop-pink); color: #2a0820; }

  .pad-wrap {
    position: relative;
    width: min(100%, 19rem);
    aspect-ratio: 1;
    margin: 0.25rem auto 0;
  }
  .pad-edge {
    position: absolute;
    inset: 10px 0 0 0;
    border-radius: 2rem;
    background: #7c2d12;
  }
  .pad {
    position: absolute;
    inset: 0 0 10px 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    border-radius: 2rem;
    overflow: hidden;
    color: #ffffff;
    text-shadow: 0 2px 0 rgba(90, 20, 0, 0.35);
    background:
      radial-gradient(120% 90% at 20% 10%, rgba(255, 255, 255, 0.22), rgba(255, 255, 255, 0) 55%),
      linear-gradient(150deg, #f26a21 0%, #d9480f 55%, #b8380a 100%);
    cursor: pointer;
    touch-action: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-tap-highlight-color: transparent;
  }
  .pad.dead { filter: saturate(0.5) brightness(0.9); }
  .pad-count {
    font-family: var(--font-display);
    font-size: clamp(4.5rem, 24vw, 7rem);
    line-height: 0.9;
    pointer-events: none;
  }
  .pad-label {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 1.2rem;
    font-weight: 900;
    letter-spacing: 0.2em;
    text-transform: uppercase;
    pointer-events: none;
  }
  .ripple {
    position: absolute;
    width: 9rem;
    height: 9rem;
    margin: -4.5rem 0 0 -4.5rem;
    border-radius: 999px;
    border: 3px solid rgba(255, 255, 255, 0.85);
    background: radial-gradient(circle, rgba(255, 255, 255, 0.35), rgba(255, 255, 255, 0) 70%);
    pointer-events: none;
    animation: ripple 380ms ease-out forwards;
  }
  @keyframes ripple {
    from { opacity: 0.65; transform: scale(0.2); }
    to { opacity: 0; transform: scale(1.6); }
  }

  /* ── Result (V5) ──────────────────────────────────────────────────── */
  .result-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.7rem;
    width: 100%;
    max-width: 24rem;
    padding: 1.25rem 1rem;
    text-align: center;
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .result-icon { display: inline-flex; }
  .pop-drop { animation: crown-drop 620ms cubic-bezier(0.3, 1.4, 0.5, 1) both; }
  .standings { display: flex; flex-direction: column; gap: 0.45rem; width: 100%; }
  .standing {
    display: grid;
    grid-template-columns: 2.4rem auto 1fr auto auto;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.6rem;
    border-radius: 1rem;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    text-align: left;
    animation: rise-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) backwards;
    animation-delay: var(--d, 0ms);
    transition: transform 400ms ease, opacity 400ms ease;
  }
  .standing.me { border-color: var(--ts-accent); }
  .standing.adv { transform: scale(1.04); }
  .standing.lost { opacity: 0.6; transform: translateY(6px); }
  .place { font-weight: 800; color: var(--text-faint); font-size: 0.85rem; }
  .st-name { font-weight: 800; color: var(--text-primary); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .st-taps { font-family: var(--font-display); font-size: 1.9rem; line-height: 1; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .st-tag { font-size: 0.7rem; font-weight: 900; letter-spacing: 0.1em; text-transform: uppercase; min-width: 3.6rem; text-align: right; }
  .tag-in { color: var(--ts-good); }
  .tag-out { color: var(--ts-bad); }

  /* ── Spectating ───────────────────────────────────────────────────── */
  .spectate { display: flex; flex-direction: column; align-items: stretch; gap: 0.8rem; width: 100%; max-width: 24rem; }
  .role-card { display: flex; align-items: center; gap: 0.8rem; padding: 0.9rem 1rem; text-align: left; }
  .role-title { font-weight: 900; font-size: 1.1rem; color: var(--text-primary); }
  .role-sub { font-size: 0.85rem; color: var(--text-muted); }
  .spectate .count-num { align-self: center; }
  .mini-heats { display: flex; flex-direction: column; gap: 0.55rem; }
  .mini-heat {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    padding: 0.55rem 0.7rem;
    border-radius: 1rem;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .mini-heat.decided { border-color: color-mix(in srgb, var(--ts-accent) 55%, var(--border-default)); }
  .mini-row { display: grid; grid-template-columns: auto 6.5rem 1fr 2.5ch; align-items: center; gap: 0.45rem; }
  .mini-row.out { opacity: 0.55; }
  .mini-name { font-size: 0.85rem; font-weight: 700; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mini-bar { height: 0.45rem; border-radius: 999px; background: var(--bg-surface-dim); overflow: hidden; }
  .mini-fill { display: block; height: 100%; transform-origin: left center; transition: transform 140ms linear; background: var(--ts-lane-0); }
  .mini-fill.lane-1 { background: var(--ts-lane-1); }
  .mini-fill.lane-2 { background: var(--ts-lane-2); }
  .mini-count { font-weight: 900; text-align: right; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .mini-result {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.85rem;
    font-weight: 800;
    color: var(--text-secondary);
    animation: rise-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }

  /* ── Champion (V6) ────────────────────────────────────────────────── */
  .champ { position: relative; display: inline-flex; padding-top: 2.6rem; }
  .crown-drop {
    position: absolute;
    top: 0;
    left: 50%;
    margin-left: -1.75rem;
    animation: crown-drop 700ms cubic-bezier(0.3, 1.4, 0.5, 1) 200ms both;
  }
  @keyframes crown-drop {
    from { opacity: 0; transform: translateY(-30px); }
    to { opacity: 1; transform: none; }
  }
  .champ-name { font-family: var(--font-display); font-size: 3rem; line-height: 1; color: var(--ts-accent-text); letter-spacing: 0.03em; }
  .that-you { font-size: 1.4rem; font-weight: 900; color: var(--text-primary); }

  @media (prefers-reduced-motion: reduce) {
    .ripple, .timefill.hurry::after { display: none; }
    .versus.small { transform: none; }
    .standing.adv, .standing.lost { transform: none; }
  }
</style>
