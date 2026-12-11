<script lang="ts">
  /**
   * Grid Tap Colors — TV. Display-only: it listens to the game's broadcasts
   * and never calls room.send() (a TV that joins mid-round is pushed the
   * round snapshot by the server's sendRoundStateSync).
   *
   * Everything is sized in vh / vw so it fits 1280×720 (and 4:3 sets)
   * without scrolling.
   *
   * The grid is drawn lane-aware: head-to-head, every racer's lane is its
   * own boxed band of whole rows (tagged with its phone numbers, then with
   * the racer racing in it), and each phone sits at its real floor spot.
   * Sounds (gridTapFx, this TV's own switch in the corner): 3·2·1·GO beeps
   * and a chime as each prize lands.
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import {
    AWARD_META,
    clamp01,
    dotScale,
    formatAwardValue,
    formatClock,
    formatLaneRange,
    formatSeconds,
    groupAwards,
    laneBlocks,
    laneGridFixed,
    laneRange,
    ordinal,
    type GridCategoryWinner,
    type GridLayoutInfo,
    type GridPlacement,
  } from "../shared/gridTapColors";
  import {
    gridSoundEnabled,
    installGridAudioUnlock,
    playCountBeep,
    playPrizeChime,
    setGridSoundEnabled,
  } from "../shared/gridTapFx";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  type SubPhase =
    | "setup"
    | "waiting_admin"
    | "white"
    | "player_announce"
    | "playing"
    | "group_results"
    | "round_scores";

  interface PhoneDisplay {
    phoneId: string;
    displayNumber: number;
    color: string;
    groupIndex: number;
    /** Floor spot (lane-aware grid); missing = reading order. */
    row?: number;
    col?: number;
    lit: boolean;
    litColor: string;
    /** Bumped on each landed tap: replays the cell's ripple. */
    ripple: number;
    /** Bumped when this unlit phone was slapped mid-run (grid_miss). */
    miss: number;
  }

  interface Lane {
    playerId: string;
    playerName: string;
    lane?: number;
    color: string | null;
  }

  interface Racer {
    playerId: string;
    playerName: string;
    /** The lane (block of phones) this racer chases lights in, head-to-head. */
    lane: number;
    color: string | null;
    tapCount: number;
    totalTaps: number;
    lastTapTimeMs: number;
    completed: boolean;
    completionTimeMs?: number;
    timedOut?: boolean;
    /** Run-clock fraction frozen when the racer finished. */
    clockAtFinish?: number;
  }

  interface GroupResult {
    playerId: string;
    playerName: string;
    completionTimeMs: number;
    tapTimesMs?: number[];
    completed: boolean;
    tapCount?: number;
    averageTapTimeMs?: number | null;
    fastestTapTimeMs?: number | null;
    color?: string | null;
  }

  let subPhase: SubPhase = "setup";
  let phones: PhoneDisplay[] = [];
  let totalTaps = 10;
  let gridLayout: GridLayoutInfo = { cols: 2, rows: 1 };
  let currentRound = 0;
  /** Racers per turn: 1 = solo, 2/4 = head-to-head lanes (G10-1). */
  let concurrentPlayers = 1;
  let isPractice = false;
  let placementEndsAt = 0;
  let placementTotalMs = 90_000;

  let announceLanes: Lane[] = [];
  let announceEndsAt = 0;

  let racers: Racer[] = [];
  /** Local times (ms epoch) for the 3·2·1·GO and the run clock (P7). */
  let goAt = 0;
  let runEndsAt = 0;
  let runCapMs = 20_000;

  let groupResults: GroupResult[] = [];
  let roundScores: Record<string, number> = {};
  let categoryWinners: GridCategoryWinner[] = [];
  let placements: GridPlacement[] = [];
  let musicPlaying = false;

  let now = Date.now();
  let ticker: ReturnType<typeof setInterval> | null = null;
  let innerHeight = 720;

  /** This TV's sound switch (local only, never sent). */
  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  /** 3·2·1·GO beeps for the current group. */
  let beepTimers: ReturnType<typeof setTimeout>[] = [];
  /** Prize chimes, once per awards screen (a resync doesn't replay them). */
  let chimeTimers: ReturnType<typeof setTimeout>[] = [];
  let chimedFor = "";

  const LEADERBOARD_ROWS = 8;
  const PLACEMENTS_SHOWN = 8;
  const GO_SHOW_MS = 800;

  $: cols = gridLayout.cols;
  $: rows = gridLayout.rows;
  $: vh = Math.max(4, innerHeight / 100);
  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: placementLeftMs = Math.max(0, placementEndsAt - now);
  $: announceLeft = Math.max(0, Math.ceil((announceEndsAt - now) / 1000));
  $: startLeftMs = goAt - now;
  $: startCount = Math.min(3, Math.max(1, Math.ceil(startLeftMs / 1000)));
  $: showStartCount = subPhase === "playing" && startLeftMs > 0;
  $: showGo = subPhase === "playing" && startLeftMs <= 0 && startLeftMs > -GO_SHOW_MS;
  $: headToHead = concurrentPlayers > 1;
  $: blocks = laneBlocks(phones, gridLayout, headToHead);
  $: gridRows = blocks.reduce((sum, b) => sum + b.rows, 0) || rows;
  $: fixed = laneGridFixed(blocks, cols);
  $: awards = groupAwards(categoryWinners);
  $: anyAwardWinner = categoryWinners.length > 0;
  $: placementsShown = placements.slice(0, PLACEMENTS_SHOWN);
  $: roundLabel = isPractice ? "Practice" : currentRound > 0 ? `Round ${currentRound}` : "";
  $: modeLabel = headToHead ? `Head-to-head · ${concurrentPlayers} lanes` : "Solo runs";
  $: headTitle = ({
    setup: "Build the grid",
    waiting_admin: "Build the grid",
    white: "Grid check",
    player_announce: "Up next",
    playing: showStartCount ? "Get set…" : "Race!",
    group_results: "Turn results",
    round_scores: "Round awards",
  } as Record<SubPhase, string>)[subPhase];
  $: headSub = [roundLabel, modeLabel].filter(Boolean).join(" · ");

  function clockFrac(r: Racer, t: number): number {
    if (r.completed) return r.clockAtFinish ?? 0;
    if (t < goAt) return 1;
    return clamp01((runEndsAt - t) / runCapMs);
  }

  function laneText(lane: Lane): string {
    if (lane.lane === undefined || lane.lane < 0) return "";
    const range = formatLaneRange(laneRange(phones, lane.lane));
    return range ? range.charAt(0).toUpperCase() + range.slice(1) : "";
  }

  function rangeLabel(range: { from: number; to: number } | null): string {
    const text = formatLaneRange(range);
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
  }

  function racerInLane(lane: number): Racer | undefined {
    return racers.find((r) => r.lane === lane);
  }

  function toggleSound(): void {
    soundOn = !soundOn;
    setGridSoundEnabled(soundOn);
  }

  function clearBeeps(): void {
    for (const t of beepTimers) clearTimeout(t);
    beepTimers = [];
  }

  /** 3 · 2 · 1 · GO, in step with the overlay (only beats still ahead). */
  function scheduleBeeps(go: number): void {
    clearBeeps();
    const t = Date.now();
    for (const k of [3, 2, 1, 0]) {
      const delay = go - k * 1000 - t;
      if (delay < -150) continue;
      beepTimers.push(setTimeout(() => playCountBeep(k === 0), Math.max(0, delay)));
    }
  }

  function clearChimes(): void {
    for (const t of chimeTimers) clearTimeout(t);
    chimeTimers = [];
  }

  function dotSlots(res: GroupResult): Array<number | null> {
    const times = res.tapTimesMs ?? [];
    return Array.from({ length: Math.max(totalTaps, times.length) }, (_, i) => times[i] ?? null);
  }

  function onSetup(data: {
    phoneAssignments: Array<{
      phoneId: string;
      displayNumber: number;
      color: string;
      groupIndex: number;
      row?: number;
      col?: number;
    }>;
    totalTaps: number;
    concurrentPlayers?: number;
    gridLayout?: GridLayoutInfo;
  }) {
    concurrentPlayers = data.concurrentPlayers ?? 1;
    phones = data.phoneAssignments.map((assignment) => ({
      ...assignment,
      lit: false,
      litColor: assignment.color,
      ripple: 0,
      miss: 0,
    }));
    totalTaps = data.totalTaps;
    if (data.gridLayout) gridLayout = data.gridLayout;
    subPhase = "setup";
  }

  function onWaitingForAdmin(data: { timeoutMs?: number; totalMs?: number }) {
    const left = Math.max(0, Number(data?.timeoutMs) || 0);
    placementTotalMs = Math.max(1, Number(data?.totalMs) || left || 1);
    placementEndsAt = Date.now() + left;
    now = Date.now();
    subPhase = "waiting_admin";
  }

  function onRoundStart(data: { round: number; totalTaps: number; practice?: boolean; concurrentPlayers?: number }) {
    currentRound = data.round;
    isPractice = !!data.practice;
    totalTaps = data.totalTaps;
    if (data.concurrentPlayers) concurrentPlayers = data.concurrentPlayers;
    groupResults = [];
    racers = [];
    categoryWinners = [];
    placements = [];
    phones = phones.map((phone) => ({ ...phone, lit: false, litColor: phone.color }));
    subPhase = "white";
  }

  function onPlayerAnnounce(data: {
    playerIds: string[];
    playerNames: string[];
    lanes?: Lane[];
    readyDurationMs: number;
    gridLayout?: GridLayoutInfo;
  }) {
    announceLanes = data.lanes ?? data.playerIds.map((playerId, i) => ({
      playerId,
      playerName: data.playerNames[i] ?? "",
      color: null,
    }));
    if (data.gridLayout) gridLayout = data.gridLayout;
    announceEndsAt = Date.now() + Math.max(0, data.readyDurationMs);
    now = Date.now();
    subPhase = "player_announce";
  }

  function onGroupStart(data: {
    playerIds: string[];
    playerNames: string[];
    lanes?: Lane[];
    startsInMs?: number;
    runCapMs?: number;
    runEndsInMs?: number;
  }) {
    const t = Date.now();
    runCapMs = data.runCapMs ?? 20_000;
    goAt = t + Math.max(0, data.startsInMs ?? 0);
    runEndsAt = t + Math.max(0, data.runEndsInMs ?? runCapMs);
    now = t;
    racers = data.playerIds.map((playerId, index) => ({
      playerId,
      playerName: data.playerNames[index] ?? "",
      lane: data.lanes?.find((lane) => lane.playerId === playerId)?.lane ?? index,
      color: data.lanes?.find((lane) => lane.playerId === playerId)?.color ?? null,
      tapCount: 0,
      totalTaps,
      lastTapTimeMs: 0,
      completed: false,
    }));
    // A new run: old ripples / miss marks must not replay when the grid remounts.
    phones = phones.map((phone) => ({ ...phone, ripple: 0, miss: 0 }));
    subPhase = "playing";
    // Only a run that hasn't started yet (a mid-run resync sends startsInMs: 0).
    if ((data.startsInMs ?? 0) > 0) scheduleBeeps(goAt);
  }

  /** A slapped phone nobody was chasing: mark the cell (display only). */
  function onMiss(data: { phoneIndex: number }) {
    if (subPhase !== "playing") return;
    phones = phones.map((phone, index) => (index === data.phoneIndex ? { ...phone, miss: phone.miss + 1 } : phone));
  }

  function onPhoneState(data: { phoneIndex: number; color: string; lit: boolean; tapped?: boolean }) {
    if (data.phoneIndex < 0 || data.phoneIndex >= phones.length) return;
    // Only update the phone at data.phoneIndex. The old version blanket-unlit
    // every other phone, so in concurrent (2/4-player) groups the second lit
    // phone turned the first off and the grid could never show both lit at once.
    phones = phones.map((phone, index) => index === data.phoneIndex
      ? {
        ...phone,
        lit: data.lit,
        litColor: data.color,
        ripple: data.tapped ? phone.ripple + 1 : phone.ripple,
      }
      : phone);
  }

  function updateRacer(playerId: string, patch: (r: Racer) => Racer) {
    racers = racers.map((r) => (r.playerId === playerId ? patch(r) : r));
  }

  function onTapProgress(data: {
    playerId: string;
    playerName: string;
    tapNumber: number;
    totalTaps: number;
    tapTimeMs: number;
  }) {
    updateRacer(data.playerId, (r) => ({
      ...r,
      playerName: data.playerName,
      tapCount: data.tapNumber,
      totalTaps: data.totalTaps,
      lastTapTimeMs: data.tapTimeMs,
    }));
  }

  function onPlayerComplete(data: {
    playerId: string;
    playerName: string;
    completionTimeMs: number;
    timedOut?: boolean;
  }) {
    const t = Date.now();
    updateRacer(data.playerId, (r) => ({
      ...r,
      playerName: data.playerName,
      completed: true,
      completionTimeMs: data.completionTimeMs,
      timedOut: data.timedOut,
      clockAtFinish: data.timedOut ? 0 : clockFrac(r, t),
    }));
  }

  function onGroupResults(data: { results: GroupResult[] }) {
    groupResults = data.results ?? [];
    phones = phones.map((phone) => ({ ...phone, lit: false, litColor: phone.color }));
    subPhase = "group_results";
  }

  function onRoundScores(data: {
    scores: Record<string, number>;
    practice?: boolean;
    categoryWinners?: GridCategoryWinner[];
    placements?: GridPlacement[];
  }) {
    roundScores = data.scores ?? {};
    isPractice = !!data.practice;
    categoryWinners = data.categoryWinners ?? [];
    placements = data.placements ?? [];
    subPhase = "round_scores";
    // A chime as each prize card lands (they flip in 250 ms apart).
    const key = `${currentRound}:${isPractice}`;
    if (chimedFor !== key) {
      chimedFor = key;
      clearChimes();
      groupAwards(categoryWinners).forEach((award, i) => {
        if (award.winners.length > 0) chimeTimers.push(setTimeout(playPrizeChime, 380 + i * 250));
      });
    }
  }

  function onMusic(data: { action: string }) {
    musicPlaying = data.action === "play";
  }

  onMount(() => {
    unsubs = [
      room.onMessage("grid_setup", onSetup),
      room.onMessage("grid_round_start", onRoundStart),
      room.onMessage("grid_group_start", onGroupStart),
      room.onMessage("grid_phone_state", onPhoneState),
      room.onMessage("grid_tap_progress", onTapProgress),
      room.onMessage("grid_player_complete", onPlayerComplete),
      room.onMessage("grid_group_results", onGroupResults),
      room.onMessage("grid_round_scores", onRoundScores),
      room.onMessage("grid_music", onMusic),
      room.onMessage("grid_player_announce", onPlayerAnnounce),
      room.onMessage("grid_waiting_for_admin", onWaitingForAdmin),
      room.onMessage("grid_miss", onMiss),
    ];
    ticker = setInterval(() => (now = Date.now()), 100);
    soundOn = gridSoundEnabled();
    removeAudioUnlock = installGridAudioUnlock();
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    clearBeeps();
    clearChimes();
    removeAudioUnlock?.();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<svelte:window bind:innerHeight />

<div
  class="gtc-tv flex-1 min-h-0 flex flex-col"
  data-testid="grid-tap-colors-tv"
  data-phase={subPhase}
  style="--game-accent: #06b6d4; --game-accent-strong: #0891b2;"
>
  <header class="tv-head">
    <span class="tv-eyebrow"><Icon name="mark-grid-tap-colors" size="1.3em" /> Grid Tap Colors</span>
    <h1 class="tv-title">{headTitle}</h1>
    {#if headSub}<span class="tv-sub">{headSub}</span>{/if}
    {#if musicPlaying}
      <span class="chip tv-music"><Icon name="music" class="chip-icon" /> Ouroboros</span>
    {/if}
  </header>

  <div class="tv-body">
    <!-- ── Main view (P5: sized from the viewport) ──────────────────── -->
    <section class="tv-main">
      {#if subPhase === "setup" || subPhase === "waiting_admin" || subPhase === "white"}
        <!-- Lane-aware: each phone at its floor spot; head-to-head, each lane
             is a boxed band of whole rows tagged with its phone numbers. -->
        <div
          class="lane-grid place-grid"
          class:banded={headToHead}
          class:white={subPhase === "white"}
          style="--cols: {cols}; --rows: {gridRows}; --vfix: {fixed.v}; --hfix: {fixed.h}"
          data-testid="grid-tv-placement"
        >
          {#each blocks as b (b.lane)}
            <div class="band" style="--c: {b.cells[0]?.phone.color ?? 'var(--game-accent)'}" data-testid="grid-tv-lane" data-lane={b.lane}>
              {#if b.lane >= 0 && b.range}
                <span class="band-tag"><span class="lane-dot"></span>{rangeLabel(b.range)}</span>
              {/if}
              <div class="band-cells" style="--band-rows: {b.rows}">
                {#each b.cells as cell (cell.phone.displayNumber)}
                  <div
                    class="place-cell"
                    style="grid-row: {cell.row + 1}; grid-column: {cell.col + 1}; --c: {cell.phone.color}; animation-delay: {(cell.phone.displayNumber - 1) * 40}ms"
                  >
                    <span>{cell.phone.displayNumber}</span>
                  </div>
                {/each}
                {#if subPhase !== "white"}
                  {#each b.empties as e (`${e.row}:${e.col}`)}
                    <div class="place-empty" style="grid-row: {e.row + 1}; grid-column: {e.col + 1}" aria-hidden="true"></div>
                  {/each}
                {/if}
              </div>
            </div>
          {/each}
        </div>

      {:else if subPhase === "player_announce"}
        <div class="announce" data-testid="grid-tv-announce">
          <div class="announce-racers">
            {#each announceLanes as lane, i (lane.playerId)}
              <div class="announce-card animate-pop-in" style="--c: {lane.color ?? 'var(--game-accent)'}; animation-delay: {i * 120}ms">
                <PlayerIcon player={state.players.get(lane.playerId)} size={Math.round(vh * 11)} />
                <span class="announce-name">{lane.playerName}</span>
                {#if lane.color}
                  <span class="announce-lane"><span class="lane-dot"></span>{laneText(lane) || "Your colour"}</span>
                {/if}
              </div>
            {/each}
          </div>
          {#key announceLeft}
            <p class="announce-count">{announceLeft}</p>
          {/key}
          <p class="announce-hint">
            {headToHead ? "Each racer taps only the phones glowing their colour" : "Get in position at the grid"}
          </p>
        </div>

      {:else if subPhase === "playing"}
        <div
          class="lane-grid play-grid"
          class:banded={headToHead}
          style="--cols: {cols}; --rows: {gridRows}; --vfix: {fixed.v}; --hfix: {fixed.h}"
          data-testid="grid-tv-play"
        >
          {#each blocks as b (b.lane)}
            {@const racer = b.lane >= 0 ? racerInLane(b.lane) : undefined}
            <div
              class="band"
              class:idle={b.lane >= 0 && !racer}
              style="--c: {racer?.color ?? b.cells[0]?.phone.color ?? 'var(--game-accent)'}"
              data-testid="grid-tv-lane"
              data-lane={b.lane}
            >
              {#if b.lane >= 0}
                <span class="band-tag">
                  {#if racer}
                    <PlayerIcon player={state.players.get(racer.playerId)} size={Math.round(vh * 2.2)} />
                    <span class="band-name">{racer.playerName}</span>
                  {:else}
                    <span class="lane-dot"></span>{rangeLabel(b.range)}
                  {/if}
                </span>
              {/if}
              <div class="band-cells" style="--band-rows: {b.rows}">
                {#each b.cells as cell (cell.phone.displayNumber)}
                  {@const phone = cell.phone}
                  <div
                    class="cell"
                    class:lit={phone.lit}
                    style="grid-row: {cell.row + 1}; grid-column: {cell.col + 1}; --c: {phone.color}; --lit: {phone.litColor}"
                    data-testid="grid-tv-cell"
                    data-phone={phone.displayNumber}
                  >
                    <span class="fill"></span>
                    {#if phone.ripple > 0}
                      {#key phone.ripple}
                        <span class="ripple"></span>
                      {/key}
                    {/if}
                    <span class="num">{phone.displayNumber}</span>
                    {#if phone.miss > 0}
                      {#key phone.miss}
                        <span class="miss" data-testid="grid-tv-miss"><Icon name="close" size="60%" /></span>
                      {/key}
                    {/if}
                  </div>
                {/each}
              </div>
            </div>
          {/each}
        </div>
        {#if showStartCount}
          <div class="start-overlay" aria-live="polite" data-testid="grid-tv-countdown">
            <!-- A solid disc, so the digit never reads together with a lane number behind it. -->
            <span class="start-badge">
              {#key startCount}
                <span class="start-num">{startCount}</span>
              {/key}
            </span>
          </div>
        {:else if showGo}
          <div class="start-overlay" data-testid="grid-tv-go">
            <span class="start-num go">GO!</span>
          </div>
        {/if}

      {:else if subPhase === "group_results"}
        <div class="recap" style="--n: {Math.max(1, groupResults.length)}" data-testid="grid-tv-results">
          {#each groupResults as res, i (res.playerId)}
            <article class="recap-card panel animate-pop-in" style="--c: {res.color ?? 'var(--game-accent)'}; animation-delay: {i * 140}ms">
              <div class="recap-head">
                <PlayerIcon player={state.players.get(res.playerId)} size={Math.round(vh * 6)} />
                <span class="recap-name">{res.playerName}</span>
              </div>
              <p class="recap-time" class:muted={!res.completed}>
                {res.completed ? formatSeconds(res.completionTimeMs) : "Time!"}
              </p>
              <p class="recap-sub">
                {#if res.completed}
                  avg {res.averageTapTimeMs ?? "–"} ms · best {res.fastestTapTimeMs ?? "–"} ms
                {:else}
                  {res.tapCount ?? 0}/{totalTaps} taps · best {res.fastestTapTimeMs ?? "–"} ms
                {/if}
              </p>
              <div class="dots" role="img" aria-label="Press times — quicker presses are bigger dots">
                {#each dotSlots(res) as d, j}
                  <span
                    class="dot"
                    class:miss={d === null}
                    class:best={d !== null && d === res.fastestTapTimeMs}
                    style="--s: {d === null ? 0.55 : dotScale(d)}; animation-delay: {i * 140 + 260 + j * 55}ms"
                  ></span>
                {/each}
              </div>
            </article>
          {/each}
        </div>

      {:else if subPhase === "round_scores"}
        <!-- P4 / §4.4: the three prizes land, then round_end. -->
        <div class="awards-wrap" data-testid="grid-awards-tv">
          <div class="awards">
            {#each awards as award, i (award.category)}
              <article class="award-card panel" style="--i: {i}" class:empty={award.winners.length === 0} data-testid="grid-award-{award.category}">
                <IconTile name={award.icon} size="7.5vh" />
                <p class="award-title">{award.title}</p>
                {#if award.winners.length === 0}
                  <p class="award-empty">{AWARD_META[award.category].empty}</p>
                {:else}
                  <div class="award-winners">
                    {#each award.winners.slice(0, 2) as w (w.playerId)}
                      <div class="award-winner">
                        <span class="award-ring"><PlayerIcon player={state.players.get(w.playerId)} size={Math.round(vh * (award.winners.length > 1 ? 7 : 10))} /></span>
                        <span class="award-name">{w.playerName ?? state.players.get(w.playerId)?.name ?? "?"}</span>
                      </div>
                    {/each}
                  </div>
                  {#if award.winners.length > 2}<p class="award-more">+{award.winners.length - 2} tied</p>{/if}
                  <p class="award-value">{formatAwardValue(award.category, award.valueMs ?? 0)}</p>
                  {#if !isPractice}<span class="chip chip-accent award-bonus">+50</span>{/if}
                {/if}
              </article>
            {/each}
          </div>
          <p class="awards-foot">
            {isPractice ? "Practice round — no points" : "Each prize +50 · plus place points 100 · 80 · 65 · 50 …"}
          </p>
        </div>
        {#if anyAwardWinner && !isPractice}<Confetti count={60} />{/if}
      {/if}
    </section>

    <!-- ── Sidebar ──────────────────────────────────────────────────── -->
    <aside class="tv-side">
      {#if subPhase === "setup" || subPhase === "waiting_admin"}
        <div class="side-block">
          <p class="eyebrow">Placement</p>
          {#if subPhase === "waiting_admin"}
            <p class="clock-num" data-testid="grid-tv-placement-clock">{formatClock(placementLeftMs)}</p>
            <div class="clock-bar"><span style="transform: scaleX({clamp01(placementLeftMs / placementTotalMs)})"></span></div>
          {/if}
          <ol class="steps">
            <li><span>1</span>Find the big number on your phone</li>
            <li><span>2</span>Lay it face-up in that spot</li>
            <li><span>3</span>Host taps <strong>Phones are ready</strong></li>
          </ol>
          {#if headToHead}
            <p class="side-note">Coloured blocks are racing lanes — racers only tap their own colour.</p>
          {/if}
        </div>

      {:else if subPhase === "white"}
        <div class="side-block">
          <p class="eyebrow">Grid check</p>
          <p class="side-big">Every phone should glow white</p>
          <p class="side-note">A dark phone? Wake it up before the race.</p>
        </div>

      {:else if subPhase === "playing"}
        <p class="eyebrow">Now racing</p>
        <div class="race-list">
          {#each racers as r (r.playerId)}
            <div class="race-card" class:done={r.completed} style="--c: {r.color ?? 'var(--game-accent)'}" data-testid="grid-tv-racer">
              <div class="race-top">
                <PlayerIcon player={state.players.get(r.playerId)} size={Math.round(vh * 4.4)} />
                <span class="race-name">{r.playerName}</span>
                <span class="race-count">{r.tapCount}<small>/{r.totalTaps}</small></span>
              </div>
              <div class="bar progress" title="Taps"><span style="transform: scaleX({clamp01(r.tapCount / (r.totalTaps || 1))})"></span></div>
              <div class="bar clock" title="Run clock"><span style="transform: scaleX({clockFrac(r, now)})"></span></div>
              <p class="race-foot">
                {#if r.completed}
                  {r.timedOut ? "Time!" : `Done · ${formatSeconds(r.completionTimeMs ?? 0)}`}
                {:else if r.lastTapTimeMs > 0}
                  Last press {r.lastTapTimeMs} ms
                {:else}
                  {showStartCount ? "On your marks" : "Go!"}
                {/if}
              </p>
            </div>
          {/each}
        </div>

      {:else if subPhase === "round_scores"}
        <p class="eyebrow">{isPractice ? "Practice — no points" : "This round"}</p>
        <div class="rows">
          {#each placementsShown as p (p.playerId)}
            <div class="row">
              <span class="row-rank">{p.place ? ordinal(p.place) : "–"}</span>
              <PlayerIcon player={state.players.get(p.playerId)} size={Math.round(vh * 3.4)} />
              <span class="row-name">{p.playerName ?? state.players.get(p.playerId)?.name ?? "?"}</span>
              {#if !isPractice}<span class="row-pts">+{roundScores[p.playerId] ?? p.points}</span>{/if}
            </div>
          {/each}
          {#if placements.length > PLACEMENTS_SHOWN}
            <p class="row-more">+{placements.length - PLACEMENTS_SHOWN} more</p>
          {/if}
        </div>
      {/if}

      {#if subPhase === "white" || subPhase === "player_announce" || subPhase === "group_results"}
        <div class="side-board">
          <p class="eyebrow">Leaderboard</p>
          <div class="rows">
            {#each sortedPlayers.slice(0, LEADERBOARD_ROWS) as player, index (player.id)}
              <div class="row">
                <span class="row-rank">{index + 1}</span>
                <PlayerIcon {player} size={Math.round(vh * 3.4)} />
                <span class="row-name">{player.name}</span>
                <span class="row-score">{player.score}</span>
              </div>
            {/each}
            {#if sortedPlayers.length > LEADERBOARD_ROWS}
              <p class="row-more">+{sortedPlayers.length - LEADERBOARD_ROWS} more</p>
            {/if}
          </div>
        </div>
      {/if}
    </aside>
  </div>

  <!-- This TV's sound switch: local only (never sent), tucked in the corner. -->
  <button
    type="button"
    class="tv-sound"
    aria-pressed={soundOn}
    aria-label={soundOn ? "Sound on (click to mute)" : "Sound off (click to unmute)"}
    title={soundOn ? "Sound on" : "Sound off"}
    on:click={toggleSound}
    data-testid="grid-tv-sound"
    data-sound={soundOn ? "on" : "off"}
  >
    <Icon name={soundOn ? "speaker" : "speaker-off"} size="60%" />
  </button>
</div>

<style>
  .gtc-tv {
    --gtc-ink: #0b0a12;
    --gtc-accent-text: #22d3ee;
    --gap: 1.4vh;
    position: relative;
    isolation: isolate;
    gap: 1.6vh;
    padding: 2.5vh 2.5vw;
    overflow: hidden;
    background: var(--bg-base);
    color: var(--text-primary);
  }
  :global(.light) .gtc-tv { --gtc-accent-text: #0e7490; }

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
  .tv-sub { font-size: clamp(0.9rem, 2.4vh, 1.5rem); font-weight: 700; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .tv-music { margin-left: auto; align-self: center; font-size: clamp(0.75rem, 1.9vh, 1.1rem); }

  .tv-body { flex: 1; min-height: 0; display: flex; gap: 2vw; }
  .tv-main { position: relative; flex: 1; min-width: 0; min-height: 0; display: flex; align-items: center; justify-content: center; }
  .tv-side {
    flex: none;
    width: 26vw;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 1.4vh;
    overflow: hidden;
  }
  .tv-side .eyebrow { font-size: clamp(0.7rem, 1.8vh, 1.05rem); }

  /* ── Lane-aware grid: one block per lane (head-to-head, a boxed band of
        whole rows), every phone at its floor spot. Cells are sized from
        the viewport minus the fixed gaps/padding (--vfix / --hfix). ─────── */
  .lane-grid {
    --bpad: 1.2vh;
    --bgap: 2vh;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--bgap);
  }
  .band { position: relative; border-radius: 2vh; }
  .lane-grid.banded .band {
    padding: var(--bpad);
    background: color-mix(in srgb, var(--c) 9%, transparent);
    box-shadow: inset 0 0 0 0.3vh color-mix(in srgb, var(--c) 60%, transparent);
  }
  .lane-grid.banded .band.idle { opacity: 0.55; }
  .band-cells {
    display: grid;
    grid-template-columns: repeat(var(--cols), var(--cell));
    grid-template-rows: repeat(var(--band-rows), auto);
    gap: var(--gap);
  }
  /* The lane's tag sits on its top edge, like a label on a box. */
  .band-tag {
    position: absolute;
    top: 0;
    left: 1.2vw;
    z-index: 3;
    display: inline-flex;
    align-items: center;
    gap: 0.45em;
    max-width: calc(100% - 2.4vw);
    padding: 0.15vh 0.8vw;
    border-radius: 9999px;
    font-size: clamp(0.65rem, 1.6vh, 0.95rem);
    font-weight: 800;
    line-height: 1.25;
    white-space: nowrap;
    color: var(--text-secondary);
    background: var(--bg-base);
    box-shadow: inset 0 0 0 0.25vh color-mix(in srgb, var(--c) 60%, transparent);
    transform: translateY(-50%);
  }
  .band-tag .lane-dot { width: 0.9em; height: 0.9em; flex: none; }
  .band-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--text-primary); }

  /* ── Placement / grid-check grid: 3:4 phone-shaped cells (P5) ────── */
  .place-grid {
    --w: min(calc((76vh - var(--vfix)) / var(--rows) * 0.75), calc((62vw - var(--hfix)) / var(--cols)), 32vh);
    --cell: var(--w);
  }
  /* A spot with no phone (a lane's last row can end early): leave it empty. */
  .place-empty {
    width: var(--w);
    height: calc(var(--w) * 4 / 3);
    border-radius: calc(var(--w) * 0.14);
    border: 0.3vh dashed var(--border-default);
    opacity: 0.7;
  }
  .place-cell {
    display: grid;
    place-items: center;
    width: var(--w);
    height: calc(var(--w) * 4 / 3);
    border-radius: calc(var(--w) * 0.14);
    background: var(--c);
    box-shadow: inset 0 calc(var(--w) * -0.05) 0 rgba(0, 0, 0, 0.18), 0 1.2vh 3vh -1.5vh color-mix(in srgb, var(--c) 60%, transparent);
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .place-cell span { font-family: var(--font-display); font-size: calc(var(--w) * 0.56); line-height: 1; color: var(--gtc-ink); }
  /* Grid check: every cell glows white like the phones on the floor. */
  .place-grid.white .place-cell {
    background: #ffffff;
    box-shadow: 0 0 0 0.35vh color-mix(in srgb, var(--c) 70%, transparent), 0 0 4vh rgba(255, 255, 255, 0.55);
    animation: none;
  }
  .place-grid.white .place-cell span { opacity: 0.35; }

  /* ── Announce ─────────────────────────────────────────────────────── */
  .announce { display: flex; flex-direction: column; align-items: center; gap: 2.2vh; text-align: center; }
  .announce-racers { display: flex; flex-wrap: wrap; justify-content: center; gap: 2vw; }
  .announce-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1vh;
    min-width: 14vw;
    max-width: 22vw;
    padding: 2vh 1.6vw;
    border-radius: 2.4vh;
    background: color-mix(in srgb, var(--c) 14%, var(--bg-surface));
    border: 0.4vh solid var(--c);
  }
  .announce-name { font-family: var(--font-display); font-size: clamp(1.6rem, 5.4vh, 3.6rem); line-height: 1; letter-spacing: 0.03em; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .announce-lane { display: inline-flex; align-items: center; gap: 0.5em; font-size: clamp(0.8rem, 2.1vh, 1.25rem); font-weight: 800; color: var(--text-secondary); }
  .lane-dot { width: 1.1em; height: 1.1em; border-radius: 9999px; background: var(--c); }
  .announce-count {
    font-family: var(--font-display);
    font-size: clamp(4rem, 20vh, 12rem);
    line-height: 0.9;
    color: var(--gtc-accent-text);
    animation: count-pop 900ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .announce-hint { font-size: clamp(1rem, 2.8vh, 1.75rem); font-weight: 600; color: var(--text-secondary); }

  /* ── Play grid: square cells sized from the viewport (P5, §4.3) ──── */
  .play-grid {
    --s: min(calc((72vh - var(--vfix)) / var(--rows)), calc((60vw - var(--hfix)) / var(--cols)), 30vh);
    --cell: var(--s);
  }
  .cell {
    position: relative;
    display: grid;
    place-items: center;
    width: var(--s);
    height: var(--s);
    border-radius: calc(var(--s) * 0.16);
    background: color-mix(in srgb, var(--c) 14%, var(--bg-surface));
    border: 0.35vh solid color-mix(in srgb, var(--c) 70%, transparent);
    transition: transform 150ms cubic-bezier(0.2, 0.9, 0.3, 1.2);
  }
  .cell.lit { transform: scale(1.08); z-index: 1; }
  .cell .fill {
    position: absolute;
    inset: -0.35vh;
    border-radius: inherit;
    background: var(--lit);
    opacity: 0;
    transition: opacity 110ms ease-out;
  }
  .cell.lit .fill { opacity: 1; }
  /* The lit ring fades in by opacity and breathes by transform. */
  .cell::after {
    content: "";
    position: absolute;
    inset: -1vh;
    border-radius: calc(var(--s) * 0.2);
    border: 0.55vh solid var(--lit);
    opacity: 0;
    transition: opacity 150ms ease-out;
    pointer-events: none;
  }
  .cell.lit::after { opacity: 0.85; animation: ring-breathe 700ms ease-in-out infinite alternate; }
  .cell .num {
    position: relative;
    font-family: var(--font-display);
    font-size: calc(var(--s) * 0.42);
    line-height: 1;
    color: color-mix(in srgb, var(--c) 65%, var(--text-primary));
  }
  .cell.lit .num { color: var(--gtc-ink); }
  /* A slapped phone nobody was chasing (the wrong cell). */
  .miss {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: grid;
    place-items: center;
    pointer-events: none;
    animation: miss-pop 700ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes miss-pop {
    0% { transform: scale(0.4) rotate(-12deg); opacity: 0; }
    20% { transform: scale(1.1) rotate(6deg); opacity: 1; }
    35% { transform: translateX(-6%) rotate(-4deg); }
    50% { transform: translateX(6%) rotate(3deg); }
    65% { transform: none; opacity: 1; }
    100% { transform: scale(0.9); opacity: 0; }
  }
  .ripple {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    border: 0.6vh solid var(--lit);
    background: color-mix(in srgb, var(--lit) 35%, transparent);
    pointer-events: none;
    animation: ripple 520ms ease-out both;
  }

  .start-overlay {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: grid;
    place-items: center;
    pointer-events: none;
    background: color-mix(in srgb, var(--bg-base) 55%, transparent);
  }
  .start-badge {
    display: grid;
    place-items: center;
    width: clamp(9rem, 32vh, 22rem);
    aspect-ratio: 1;
    border-radius: 50%;
    background: var(--bg-surface);
    border: 2px solid var(--border-default);
    box-shadow: var(--shadow-panel), 0 0 6vh var(--accent-glow-strong);
  }
  .start-badge .start-num { font-size: clamp(5rem, 22vh, 15rem); }
  .start-num {
    font-family: var(--font-display);
    font-size: clamp(6rem, 34vh, 20rem);
    line-height: 1;
    background-image: var(--brand-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 1.6vh 6vh var(--accent-glow-strong));
    animation: count-pop 900ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .start-num.go { animation: go-pop 800ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both; }
  /* Reduced motion: GO! stays readable instead of jumping to its faded end. */
  @media (prefers-reduced-motion: reduce) {
    .start-num.go { animation: none !important; }
  }

  /* ── Group results recap (§4.5) ───────────────────────────────────── */
  .recap { display: flex; justify-content: center; align-items: stretch; gap: 1.6vw; width: 100%; }
  .recap-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.2vh;
    width: min(32vw, calc((66vw - (var(--n) - 1) * 1.6vw) / var(--n)));
    padding: 2.4vh 1.4vw;
    text-align: center;
    box-shadow: inset 0 0.7vh 0 var(--c), var(--shadow-panel);
  }
  .recap-head { display: flex; align-items: center; gap: 0.8vw; min-width: 0; max-width: 100%; }
  .recap-name { font-size: clamp(1rem, 3vh, 1.9rem); font-weight: 900; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .recap-time { font-family: var(--font-display); font-size: clamp(2.2rem, 9vh, 5.5rem); line-height: 1; color: var(--gtc-accent-text); font-variant-numeric: tabular-nums; }
  .recap-time.muted { color: var(--text-muted); }
  .recap-sub { font-size: clamp(0.8rem, 2vh, 1.2rem); color: var(--text-muted); }
  .dots { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.7vh; max-width: 100%; }
  .dot {
    width: min(2.6vh, 1.5vw);
    height: min(2.6vh, 1.5vw);
    border-radius: 9999px;
    background: var(--c);
    transform: scale(var(--s));
    animation: dot-in 320ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .dot.miss { background: transparent; border: 0.25vh dashed var(--border-strong); }
  .dot.best { background: var(--pop-yellow); box-shadow: 0 0 0 0.3vh color-mix(in srgb, var(--pop-yellow) 45%, transparent), 0 0 1.6vh var(--pop-yellow); }

  /* ── Awards (§4.4) ────────────────────────────────────────────────── */
  .awards-wrap { display: flex; flex-direction: column; align-items: center; gap: 2.4vh; width: 100%; }
  .awards { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1.6vw; width: 100%; }
  .award-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.1vh;
    min-height: 52vh;
    padding: 2.6vh 1.2vw;
    text-align: center;
    animation: award-flip 640ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both;
    animation-delay: calc(var(--i) * 250ms);
  }
  .award-title { font-size: clamp(0.9rem, 2.5vh, 1.5rem); font-weight: 900; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-secondary); }
  .award-winners { display: flex; justify-content: center; gap: 1.2vw; max-width: 100%; }
  .award-winner { display: flex; flex-direction: column; align-items: center; gap: 0.8vh; min-width: 0; }
  .award-ring { display: inline-grid; place-items: center; padding: 0.5vh; border-radius: 9999px; box-shadow: 0 0 0 0.45vh var(--pop-yellow), 0 0 3vh color-mix(in srgb, var(--pop-yellow) 45%, transparent); }
  .award-name { font-family: var(--font-display); font-size: clamp(1.3rem, 4.4vh, 3rem); line-height: 1; max-width: 18vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .award-more { font-size: clamp(0.8rem, 2vh, 1.1rem); color: var(--text-muted); }
  .award-value { font-family: var(--font-display); font-size: clamp(1.8rem, 6.4vh, 4.2rem); line-height: 1; color: var(--gtc-accent-text); font-variant-numeric: tabular-nums; margin-top: auto; }
  .award-bonus { font-size: clamp(0.8rem, 2.1vh, 1.2rem); }
  .award-empty { margin: auto 0; font-size: clamp(1rem, 2.8vh, 1.6rem); font-weight: 700; color: var(--text-muted); }
  .award-card.empty { opacity: 0.75; }
  .awards-foot { font-size: clamp(0.85rem, 2.2vh, 1.3rem); font-weight: 600; color: var(--text-muted); }

  /* ── Sidebar blocks ───────────────────────────────────────────────── */
  .side-block { display: flex; flex-direction: column; gap: 1.4vh; }
  .side-big { font-size: clamp(1.1rem, 3.4vh, 2.1rem); font-weight: 900; line-height: 1.15; }
  .side-note { font-size: clamp(0.8rem, 2.1vh, 1.2rem); color: var(--text-muted); }
  .clock-num { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: clamp(2.4rem, 10vh, 6rem); font-weight: 900; line-height: 1; color: var(--gtc-accent-text); }
  .clock-bar, .bar { position: relative; height: clamp(0.4rem, 1.2vh, 0.8rem); border-radius: 9999px; background: var(--bg-surface-dim); overflow: hidden; }
  .clock-bar span, .bar span {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 250ms linear;
  }
  .steps { display: flex; flex-direction: column; gap: 1.2vh; font-size: clamp(0.85rem, 2.3vh, 1.35rem); color: var(--text-secondary); }
  .steps li { display: flex; align-items: center; gap: 0.8vw; }
  .steps li span {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: 3.6vh;
    height: 3.6vh;
    border-radius: 9999px;
    font-weight: 900;
    color: var(--gtc-ink);
    background: var(--game-accent);
  }
  .steps strong { color: var(--text-primary); }

  .race-list { display: flex; flex-direction: column; gap: 1.2vh; min-height: 0; }
  .race-card {
    display: flex;
    flex-direction: column;
    gap: 0.8vh;
    padding: 1.4vh 1vw;
    border-radius: 1.8vh;
    background: var(--bg-surface-alt);
    border-left: 0.7vh solid var(--c);
  }
  .race-top { display: flex; align-items: center; gap: 0.7vw; min-width: 0; }
  .race-name { flex: 1; min-width: 0; font-size: clamp(0.95rem, 2.7vh, 1.6rem); font-weight: 900; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .race-count { font-family: var(--font-display); font-size: clamp(1.4rem, 4.6vh, 2.8rem); line-height: 1; font-variant-numeric: tabular-nums; }
  .race-count small { font-size: 0.55em; color: var(--text-muted); }
  .bar.progress span { background: var(--c); transition-duration: 150ms; transition-timing-function: ease-out; }
  .bar.clock { height: clamp(0.25rem, 0.7vh, 0.5rem); }
  .bar.clock span { background: color-mix(in srgb, var(--c) 55%, var(--text-muted)); transition-duration: 120ms; }
  .race-foot { font-size: clamp(0.75rem, 1.9vh, 1.1rem); color: var(--text-muted); font-variant-numeric: tabular-nums; }
  .race-card.done .race-foot { color: var(--gtc-accent-text); font-weight: 800; }

  .side-board { margin-top: auto; display: flex; flex-direction: column; gap: 0.8vh; min-height: 0; }
  .rows { display: flex; flex-direction: column; gap: 0.5vh; min-height: 0; }
  .row { display: flex; align-items: center; gap: 0.7vw; padding: 0.5vh 0.6vw; border-radius: 1.2vh; background: var(--bg-surface-alt); }
  .row-rank { width: 2.6em; font-size: clamp(0.7rem, 1.9vh, 1.1rem); font-weight: 800; color: var(--text-faint); font-variant-numeric: tabular-nums; }
  .row-name { flex: 1; min-width: 0; font-size: clamp(0.8rem, 2.2vh, 1.3rem); font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-secondary); }
  .row-score { font-size: clamp(0.75rem, 2vh, 1.2rem); font-weight: 800; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  .row-pts { font-size: clamp(0.8rem, 2.2vh, 1.3rem); font-weight: 900; color: var(--gtc-accent-text); font-variant-numeric: tabular-nums; }
  .row-more { padding: 0 0.6vw; font-size: clamp(0.7rem, 1.8vh, 1rem); color: var(--text-muted); }

  @keyframes count-pop {
    0% { transform: scale(1.4); opacity: 0; }
    25% { transform: scale(1); opacity: 1; }
    100% { transform: scale(0.94); opacity: 0.9; }
  }
  @keyframes go-pop {
    0% { transform: scale(0.6); opacity: 0; }
    35% { transform: scale(1.12); opacity: 1; }
    100% { transform: scale(1.3); opacity: 0; }
  }
  @keyframes ring-breathe {
    from { transform: scale(1); }
    to { transform: scale(1.06); }
  }
  @keyframes ripple {
    from { transform: scale(1); opacity: 0.6; }
    to { transform: scale(1.4); opacity: 0; }
  }
  @keyframes dot-in {
    from { transform: scale(0); opacity: 0; }
    to { transform: scale(var(--s)); opacity: 1; }
  }
  /* This TV's sound switch: bottom-right, quiet until hovered. */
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

  /* Reduced motion: the miss mark shows still for a moment, then fades. */
  @media (prefers-reduced-motion: reduce) {
    .miss { animation: miss-fade 700ms ease-out both !important; }
  }
  @keyframes miss-fade {
    0%, 60% { opacity: 1; }
    100% { opacity: 0; }
  }

  @keyframes award-flip {
    from { transform: perspective(900px) rotateY(-75deg) scale(0.92); opacity: 0; }
    to { transform: perspective(900px) rotateY(0) scale(1); opacity: 1; }
  }
</style>
