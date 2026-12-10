<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import { impactHaptic, successHaptic } from "../../lib/haptics";
  import {
    clamp01,
    formatAwardValue,
    formatClock,
    formatLaneRange,
    formatSeconds,
    groupAwards,
    laneRange,
    ordinal,
    type GridCategoryWinner,
    type GridPlacement,
  } from "../shared/gridTapColors";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 12). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  type SubPhase =
    | "setup"
    | "waiting_admin"
    | "white_ready"
    | "player_announce"
    | "countdown"
    | "waiting"
    | "speed_tap"
    | "group_results"
    | "round_scores";

  interface Lane {
    playerId: string;
    playerName: string;
    lane?: number;
    color: string | null;
  }

  interface GroupResult {
    playerId: string;
    playerName: string;
    completionTimeMs?: number;
    averageTapTimeMs?: number | null;
    fastestTapTimeMs?: number | null;
    tapCount?: number;
    completed?: boolean;
    color?: string | null;
  }

  interface Assignment {
    displayNumber: number;
    groupIndex: number;
  }

  let subPhase: SubPhase = "setup";
  let displayNumber = 0;
  let myColor = "";
  let totalTaps = 10;
  let gridLayout = { cols: 2, rows: 1 };
  let assignments: Assignment[] = [];
  let isLit = false;
  let litColor = "";
  /** G10-5: the lit phone shows the ACTIVE racer's progress, not its owner's. */
  let litPlayerName = "";
  let litTapCount = 0;
  let litTotalTaps = 0;
  let litLastTapMs = 0;
  let myTapCount = 0;
  let lastTapTimeMs = 0;
  let isMyTurn = false;
  /** Head-to-head: the colour my lights are shown in (null in solo play). */
  let myLaneColor: string | null = null;
  let myLane = -1;
  let isPractice = false;
  let currentRound = 0;
  let tapLockedUntil = 0;
  let announceLanes: Lane[] = [];
  let announceEndsAt = 0;
  let placementEndsAt = 0;
  let groupResults: GroupResult[] = [];
  let roundScores: Record<string, number> = {};
  let categoryWinners: GridCategoryWinner[] = [];
  let placements: GridPlacement[] = [];

  /** P6: the flash + check shown the instant this lit phone is tapped. */
  let flashKey = 0;
  let flashColor = "";
  let flashing = false;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  const FLASH_MS = 480;

  /** One clock for every countdown on this screen. */
  let now = Date.now();
  let ticker: ReturnType<typeof setInterval> | null = null;

  $: isHost = me?.id === state.hostSessionId;
  $: myId = me?.id ?? "";
  $: phoneCount = assignments.length || gridLayout.cols * gridLayout.rows;
  $: mapCells = Array.from({ length: gridLayout.cols * gridLayout.rows }, (_, i) => i);
  $: placementLeftMs = Math.max(0, placementEndsAt - now);
  $: announceLeft = Math.max(0, Math.ceil((announceEndsAt - now) / 1000));
  $: litProgress = clamp01(litTapCount / (litTotalTaps || totalTaps || 1));
  $: myProgress = clamp01(myTapCount / (totalTaps || 1));
  $: myLaneRange = myLane >= 0 && myLaneColor ? formatLaneRange(laneRange(assignments, myLane)) : "";
  $: awards = groupAwards(categoryWinners);
  $: myPlacement = placements.find((p) => p.playerId === myId) ?? null;
  $: myRoundPoints = roundScores[myId] ?? 0;
  $: iWonAward = categoryWinners.some((w) => w.playerId === myId);
  $: showPhoneChip = displayNumber > 0 && subPhase !== "setup" && subPhase !== "waiting_admin";

  function onSetup(data: {
    totalTaps: number;
    gridLayout?: { cols: number; rows: number };
    phoneAssignments?: Assignment[];
  }) {
    totalTaps = data.totalTaps;
    if (data.gridLayout) gridLayout = data.gridLayout;
    if (Array.isArray(data.phoneAssignments)) {
      assignments = data.phoneAssignments.map((a) => ({ displayNumber: a.displayNumber, groupIndex: a.groupIndex }));
    }
    subPhase = "setup";
  }

  function onPhoneAssignment(data: {
    displayNumber: number;
    color: string;
    gridLayout?: { cols: number; rows: number };
  }) {
    displayNumber = data.displayNumber;
    myColor = data.color;
    if (data.gridLayout) gridLayout = data.gridLayout;
    // P1: the placement screen (big number) stays up through waiting_admin.
    if (subPhase !== "waiting_admin") subPhase = "setup";
  }

  function onWaitingForAdmin(data: { timeoutMs?: number }) {
    placementEndsAt = Date.now() + Math.max(0, Number(data?.timeoutMs) || 0);
    subPhase = "waiting_admin";
  }

  function onRoundStart(data: { round?: number; totalTaps: number; practice?: boolean }) {
    totalTaps = data.totalTaps;
    isPractice = !!data.practice;
    currentRound = data.round ?? currentRound;
    myTapCount = 0;
    lastTapTimeMs = 0;
    isLit = false;
    litColor = "";
    groupResults = [];
    categoryWinners = [];
    placements = [];
    subPhase = "white_ready";
  }

  function myLaneOf(lanes: Lane[] | undefined): Lane | null {
    return lanes?.find((lane) => lane.playerId === myId) ?? null;
  }

  function onPlayerAnnounce(data: {
    playerIds: string[];
    playerNames: string[];
    lanes?: Lane[];
    readyDurationMs: number;
    gridLayout?: { cols: number; rows: number };
  }) {
    announceLanes = data.lanes ?? data.playerIds.map((playerId, i) => ({
      playerId,
      playerName: data.playerNames[i] ?? "",
      color: null,
    }));
    isMyTurn = data.playerIds.includes(myId);
    const mine = myLaneOf(data.lanes);
    myLaneColor = mine?.color ?? null;
    myLane = mine?.lane ?? -1;
    if (data.gridLayout) gridLayout = data.gridLayout;
    announceEndsAt = Date.now() + Math.max(0, data.readyDurationMs);
    now = Date.now();
    subPhase = "player_announce";
  }

  function onGroupStart(data: { playerIds: string[]; lanes?: Lane[] }) {
    isMyTurn = data.playerIds.includes(myId);
    const mine = myLaneOf(data.lanes);
    myLaneColor = mine?.color ?? null;
    myLane = mine?.lane ?? -1;
    myTapCount = 0;
    lastTapTimeMs = 0;
    isLit = false;
    litColor = "";
    subPhase = isMyTurn ? "countdown" : "waiting";
  }

  function onPhoneLight(data: {
    color: string;
    lit: boolean;
    playerName?: string;
    tapNumber?: number;
    totalTaps?: number;
    lastTapTimeMs?: number;
  }) {
    isLit = data.lit;
    litColor = data.color;
    if (data.lit) {
      litPlayerName = data.playerName ?? "";
      litTapCount = data.tapNumber ?? 0;
      litTotalTaps = data.totalTaps ?? totalTaps;
      litLastTapMs = data.lastTapTimeMs ?? 0;
      tapLockedUntil = 0;
      // A quick re-light (2-phone grids alternate) must not sit under the
      // previous tap's fading flash.
      flashing = false;
      subPhase = "speed_tap";
    } else if (subPhase === "speed_tap") {
      subPhase = isMyTurn ? "countdown" : "waiting";
    }
  }

  function onTapConfirmed(data: {
    playerId: string;
    tapNumber: number;
    tapTimeMs: number;
    totalTaps: number;
  }) {
    // Only my own tap confirmations should advance my progress. Previously the
    // gate was `data.playerId !== activePlayerIds[0]`, which made every player
    // except the first in a concurrent group ignore their own confirmations.
    if (data.playerId !== myId) return;
    totalTaps = data.totalTaps;
    lastTapTimeMs = data.tapTimeMs;
    myTapCount = data.tapNumber;
  }

  function onPlayerComplete(data: { playerId: string }) {
    // G10-1: leave `isLit` alone. The server unlights the finishing tap's
    // phone with its own grid_phone_light; THIS phone may be another racer's
    // current target, and blanking it here stranded that racer until the cap.
    if (data.playerId === myId && !isLit) subPhase = "waiting";
  }

  function onGroupResults(data: { results: GroupResult[] }) {
    groupResults = data.results ?? [];
    isLit = false;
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
    isLit = false;
    subPhase = "round_scores";
    if (!isPractice && categoryWinners.some((w) => w.playerId === myId)) successHaptic();
  }

  function handlePhoneTap() {
    if (!isLit) return;
    // One tap per light: ignore the burst a single press can produce until the
    // server answers (it unlights this phone and lights the next target).
    const t = Date.now();
    if (t < tapLockedUntil) return;
    tapLockedUntil = t + 250;
    room.send("game_input", {
      action: "tap",
      phoneIndex: displayNumber - 1,
    });
    // P6: answer the slap instantly — the server's unlight follows a beat later.
    flashColor = litColor;
    flashKey += 1;
    flashing = true;
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashing = false;
      flashTimer = null;
    }, FLASH_MS);
    impactHaptic("medium");
  }

  function handleAdminGridReady() {
    room.send("game_input", { action: "admin_grid_ready" });
  }

  function placeLine(p: GridPlacement | null): string {
    if (!p || p.place === null) return "No taps this round";
    const parts = [`${ordinal(p.place)} place +${p.rankPoints}`];
    if (p.bonusPoints > 0) parts.push(`prizes +${p.bonusPoints}`);
    return parts.join(" · ");
  }

  onMount(() => {
    unsubs = [
      room.onMessage("grid_setup", onSetup),
      room.onMessage("grid_phone_assignment", onPhoneAssignment),
      room.onMessage("grid_round_start", onRoundStart),
      room.onMessage("grid_phone_light", onPhoneLight),
      room.onMessage("grid_tap_confirmed", onTapConfirmed),
      room.onMessage("grid_player_complete", onPlayerComplete),
      room.onMessage("grid_group_start", onGroupStart),
      room.onMessage("grid_group_results", onGroupResults),
      room.onMessage("grid_round_scores", onRoundScores),
      room.onMessage("grid_player_announce", onPlayerAnnounce),
      room.onMessage("grid_waiting_for_admin", onWaitingForAdmin),
    ];
    ticker = setInterval(() => (now = Date.now()), 250);
    // G10-2: a phone remounted mid-round (refresh/reconnect) gets its grid
    // number, the current turn and any light it is showing re-sent.
    requestRoundState(room);
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    if (flashTimer) clearTimeout(flashTimer);
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div
  class="gtc flex-1 flex flex-col items-center justify-center gap-4 p-4 select-none"
  style="--game-accent: #06b6d4; --game-accent-strong: #0891b2;"
  data-testid="grid-tap-colors"
  data-phase={subPhase}
>
  {#if subPhase === "setup" || subPhase === "waiting_admin"}
    <!-- P1: the big number stays up for the whole placement stage. -->
    <div class="gtc-place" data-testid="grid-placement">
      <p class="eyebrow">Put this phone at</p>
      {#key displayNumber}
        <div class="gtc-num-tile animate-pop-in" style="--c: {myColor || 'var(--game-accent)'}" data-testid="grid-placement-number">
          <span>{displayNumber || "?"}</span>
        </div>
      {/key}
      <p class="gtc-place-copy">
        Position <strong>{displayNumber || "?"}</strong> of {phoneCount} · face up, screen on
      </p>
      <div
        class="gtc-map"
        style="--cols: {gridLayout.cols}"
        role="img"
        aria-label={`Grid map: this phone goes at position ${displayNumber}`}
      >
        {#each mapCells as i}
          <span
            class="gtc-map-cell"
            class:me={i === displayNumber - 1}
            class:empty={i >= phoneCount}
            style={i === displayNumber - 1 ? `--c: ${myColor || "var(--game-accent)"}` : ""}
          >{i < phoneCount ? i + 1 : ""}</span>
        {/each}
      </div>

      {#if subPhase === "waiting_admin"}
        {#if isHost}
          <div class="gtc-host">
            <button class="btn btn-primary btn-lg btn-block" on:click={handleAdminGridReady} data-testid="grid-ready-btn">
              <Icon name="check" mono size="1.2em" /> Phones are ready
            </button>
            <span class="chip" data-testid="grid-placement-clock"><Icon name="timer" class="chip-icon" /> Starts by itself in {formatClock(placementLeftMs)}</span>
          </div>
        {:else}
          <p class="gtc-wait" data-testid="grid-placement-clock">
            Waiting for the host · {formatClock(placementLeftMs)}
          </p>
        {/if}
      {/if}
    </div>

  {:else if subPhase === "white_ready"}
    <!-- P10: every phone glows white for a moment — a dark one stands out. -->
    <div class="gtc-white" data-testid="grid-white">
      <span class="gtc-white-num">{displayNumber || ""}</span>
      <p class="gtc-white-copy">Get ready</p>
    </div>

  {:else if subPhase === "player_announce"}
    <div class="gtc-announce text-center" data-testid="grid-announce">
      {#if isMyTurn}
        <p class="eyebrow !text-[color:var(--gtc-accent-text)]">Your turn next</p>
        {#key announceLeft}
          <p class="gtc-count animate-pop-in">{announceLeft}</p>
        {/key}
        <p class="text-base text-app-secondary">Get to the grid!</p>
        {#if myLaneColor}
          <div class="gtc-lane-chip" style="--c: {myLaneColor}" data-testid="grid-lane-color">
            <span class="gtc-dot"></span>
            Tap only phones glowing this colour{myLaneRange ? ` (${myLaneRange})` : ""}
          </div>
        {/if}
      {:else}
        <p class="eyebrow">Up next</p>
        <ul class="space-y-2">
          {#each announceLanes as lane (lane.playerId)}
            <li class="flex items-center justify-center gap-2 text-2xl font-black text-app-primary">
              {#if lane.color}<span class="gtc-dot" style="--c: {lane.color}"></span>{/if}
              {lane.playerName}
            </li>
          {/each}
        </ul>
        <p class="text-lg font-bold text-app-muted">{announceLeft}s</p>
      {/if}
    </div>

  {:else if subPhase === "speed_tap" || subPhase === "waiting" || subPhase === "countdown"}
    <!-- P10: an unlit phone always shows its grid number, so a moved phone
         can be put back. The lit state is a full-screen layer (below). -->
    <div class="gtc-face" data-testid="grid-phone-face">
      <span class="gtc-face-num" style="--c: {myColor || 'var(--text-primary)'}">{displayNumber || ""}</span>
      {#if isMyTurn}
        <p class="gtc-face-copy">
          {#if myTapCount > 0}
            Your run · {myTapCount} / {totalTaps}{lastTapTimeMs > 0 ? ` · ${lastTapTimeMs} ms` : ""}
          {:else if myLaneColor}
            Your run · chase the <span class="gtc-dot" style="--c: {myLaneColor}"></span> lights
          {:else}
            Your run · chase the lights
          {/if}
        </p>
        {#if myTapCount > 0}
          <div class="gtc-bar"><span style="transform: scaleX({myProgress})"></span></div>
        {/if}
      {:else}
        <p class="gtc-face-copy">Watch the TV</p>
      {/if}
    </div>

  {:else if subPhase === "group_results"}
    <div class="w-full max-w-sm space-y-3 text-center" data-testid="grid-group-results">
      <p class="eyebrow">Turn results</p>
      <ul class="space-y-2">
        {#each groupResults as result, i (result.playerId)}
          <li class="panel gtc-result animate-pop-in" style="animation-delay: {i * 90}ms" class:mine={result.playerId === myId}>
            <div class="flex items-center justify-between gap-2">
              <span class="flex min-w-0 items-center gap-2 font-bold text-app-primary">
                {#if result.color}<span class="gtc-dot" style="--c: {result.color}"></span>{/if}
                <span class="truncate">{result.playerName}</span>
              </span>
              <span class="gtc-result-time" class:muted={!result.completed}>
                {result.completed ? formatSeconds(Number(result.completionTimeMs)) : `Time! ${result.tapCount ?? 0}/${totalTaps}`}
              </span>
            </div>
            <p class="mt-1 text-xs text-app-muted">
              Avg {result.averageTapTimeMs ?? "–"} ms · best {result.fastestTapTimeMs ?? "–"} ms
            </p>
          </li>
        {/each}
      </ul>
    </div>

  {:else if subPhase === "round_scores"}
    <!-- P4: the round's three prizes, then round_end. -->
    <div class="w-full max-w-sm space-y-4 text-center" data-testid="grid-awards-phone">
      <p class="eyebrow">{isPractice ? "Practice round" : `Round ${currentRound} results`}</p>
      <div class="panel gtc-points animate-pop-in" class:won={iWonAward && !isPractice}>
        {#if isPractice}
          <p class="gtc-points-num">No points</p>
          <p class="mt-1 text-sm text-app-muted">Practice only — the real rounds count</p>
        {:else}
          <p class="gtc-points-num">+{myRoundPoints}</p>
          <p class="mt-1 text-sm text-app-muted">{placeLine(myPlacement)}</p>
        {/if}
      </div>
      <ul class="space-y-1.5 text-left">
        {#each awards as award (award.category)}
          {@const mine = award.winners.some((w) => w.playerId === myId)}
          <li class="gtc-award-line" class:mine>
            <Icon name={award.icon} size="1.35em" />
            <span class="font-bold text-app-primary">{award.title}</span>
            <span class="min-w-0 flex-1 truncate text-right text-app-secondary">
              {#if award.valueMs === null}
                —
              {:else}
                {award.winners.map((w) => (w.playerId === myId ? "You" : w.playerName ?? "?")).join(" & ")} · {formatAwardValue(award.category, award.valueMs ?? 0)}
              {/if}
            </span>
          </li>
        {/each}
      </ul>
      {#if iWonAward && !isPractice}<Confetti count={50} />{/if}
    </div>
  {/if}

  {#if showPhoneChip}
    <span class="chip gtc-phone-chip" data-testid="grid-phone-number"><span class="gtc-dot" style="--c: {myColor}"></span>Phone {displayNumber}</span>
  {/if}

  {#if isLit && subPhase === "speed_tap"}
    <!-- P6 / §4.2: the lit phone is one full-screen signal (above the app
         chrome, so a slap can't hit "Leave room"). Fixed hues: dark text. -->
    <!-- svelte-ignore a11y-no-static-element-interactions -->
    <div
      class="gtc-lit"
      style="--lit: {litColor}"
      data-testid="grid-tap-area"
      on:touchstart|preventDefault={handlePhoneTap}
      on:mousedown={handlePhoneTap}
    >
      <div class="gtc-lit-ring"><span>TAP!</span></div>
      {#if litPlayerName}<p class="gtc-lit-name">{litPlayerName}</p>{/if}
      <div class="gtc-lit-bar"><span style="transform: scaleX({litProgress})"></span></div>
      <p class="gtc-lit-count">{litTapCount} / {litTotalTaps || totalTaps}{litLastTapMs > 0 ? ` · last ${litLastTapMs} ms` : ""}</p>
    </div>
  {/if}

  {#if flashing}
    {#key flashKey}
      <div class="gtc-flash" style="--lit: {flashColor}" aria-hidden="true" data-testid="grid-tap-flash">
        <span class="gtc-flash-white"></span>
        <span class="gtc-flash-check"><Icon name="check" size="34vw" onLight /></span>
      </div>
    {/key}
  {/if}
</div>

<style>
  .gtc {
    --gtc-ink: #0b0a12;
    --gtc-accent-text: #22d3ee;
    position: relative;
    padding-bottom: 3.5rem;
  }
  :global(.light) .gtc { --gtc-accent-text: #0e7490; }

  .gtc-dot {
    display: inline-block;
    flex: none;
    width: 0.8em;
    height: 0.8em;
    border-radius: 9999px;
    background: var(--c, var(--game-accent));
    vertical-align: -0.05em;
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--c, var(--game-accent)) 30%, transparent);
  }

  /* ── Placement (P1) ─────────────────────────────────────────────── */
  .gtc-place {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.9rem;
    width: 100%;
    max-width: 24rem;
    text-align: center;
  }
  .gtc-num-tile {
    display: grid;
    place-items: center;
    width: min(70vw, 17rem);
    aspect-ratio: 1;
    border-radius: 2rem;
    background: var(--c);
    box-shadow: 0 18px 50px color-mix(in srgb, var(--c) 45%, transparent), inset 0 -8px 0 rgba(0, 0, 0, 0.18);
  }
  .gtc-num-tile span {
    font-family: var(--font-display);
    font-size: min(40vw, 9rem);
    line-height: 1;
    color: var(--gtc-ink);
  }
  .gtc-place-copy { font-size: 0.95rem; color: var(--text-secondary); }
  .gtc-place-copy strong { color: var(--text-primary); }
  .gtc-map {
    display: grid;
    grid-template-columns: repeat(var(--cols), 1.75rem);
    gap: 0.3rem;
  }
  .gtc-map-cell {
    display: grid;
    place-items: center;
    height: 1.75rem;
    border-radius: 0.4rem;
    font-size: 0.7rem;
    font-weight: 800;
    color: var(--text-faint);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .gtc-map-cell.empty { background: transparent; border-style: dashed; }
  .gtc-map-cell.me {
    color: var(--gtc-ink);
    background: var(--c);
    border-color: transparent;
    transform: scale(1.12);
    box-shadow: 0 0 0 2px var(--bg-base), 0 0 0 4px var(--c);
  }
  .gtc-host { display: flex; flex-direction: column; align-items: center; gap: 0.6rem; width: 100%; }
  .gtc-wait { font-size: 0.95rem; font-weight: 600; color: var(--text-muted); }

  /* ── White grid check (P10) — a fixed white in both themes. ─────── */
  .gtc-white {
    position: fixed;
    inset: 0;
    z-index: 45;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    background: #ffffff;
    color: var(--gtc-ink);
    animation: gtc-fade-in 220ms ease-out both;
  }
  .gtc-white-num { font-family: var(--font-display); font-size: min(46vw, 12rem); line-height: 1; opacity: 0.18; }
  .gtc-white-copy { font-size: 1.1rem; font-weight: 800; letter-spacing: 0.2em; text-transform: uppercase; }

  /* ── Announce ───────────────────────────────────────────────────── */
  .gtc-announce { display: flex; flex-direction: column; align-items: center; gap: 0.75rem; }
  .gtc-count {
    font-family: var(--font-display);
    font-size: 6rem;
    line-height: 1;
    color: var(--gtc-accent-text);
  }
  .gtc-lane-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    max-width: 20rem;
    padding: 0.6rem 0.9rem;
    border-radius: 1rem;
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-primary);
    background: color-mix(in srgb, var(--c) 16%, var(--bg-surface));
    border: 2px solid var(--c);
  }

  /* ── Unlit phone face (P10) ─────────────────────────────────────── */
  .gtc-face { display: flex; flex-direction: column; align-items: center; gap: 0.75rem; text-align: center; }
  .gtc-face-num {
    font-family: var(--font-display);
    font-size: min(52vw, 13rem);
    line-height: 1;
    color: var(--c);
    opacity: 0.25;
  }
  .gtc-face-copy { display: inline-flex; align-items: center; gap: 0.35em; font-size: 1.05rem; font-weight: 600; color: var(--text-muted); }
  .gtc-bar { width: 12rem; height: 0.5rem; border-radius: 9999px; background: var(--bg-surface-alt); overflow: hidden; }
  .gtc-bar span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 160ms ease-out;
  }

  /* ── Results / awards ───────────────────────────────────────────── */
  .gtc-result { padding: 0.75rem 1rem; text-align: left; }
  .gtc-result.mine { box-shadow: 0 0 0 2px var(--game-accent); }
  .gtc-result-time { flex: none; font-weight: 900; color: var(--gtc-accent-text); font-variant-numeric: tabular-nums; }
  .gtc-result-time.muted { color: var(--text-muted); }
  .gtc-points { padding: 1rem; }
  .gtc-points.won { box-shadow: 0 0 0 2px var(--pop-yellow), 0 12px 40px color-mix(in srgb, var(--pop-yellow) 25%, transparent); }
  .gtc-points-num { font-family: var(--font-display); font-size: 3.25rem; line-height: 1; color: var(--gtc-accent-text); }
  .gtc-award-line {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.55rem 0.75rem;
    border-radius: 0.85rem;
    font-size: 0.875rem;
    background: var(--bg-surface-alt);
  }
  .gtc-award-line.mine { box-shadow: inset 0 0 0 2px var(--pop-yellow); }

  .gtc-phone-chip { position: absolute; bottom: 0.75rem; left: 50%; transform: translateX(-50%); }

  /* ── Lit phone: full-screen colour (P6, §4.2) ───────────────────── */
  .gtc-lit {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1.1rem;
    background: var(--lit);
    color: var(--gtc-ink, #0b0a12);
    touch-action: none;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
    animation: gtc-fade-in 90ms ease-out both;
  }
  .gtc-lit-ring {
    display: grid;
    place-items: center;
    width: min(62vw, 16rem);
    aspect-ratio: 1;
    border-radius: 9999px;
    border: 0.5rem solid rgba(11, 10, 18, 0.85);
    background: rgba(255, 255, 255, 0.28);
    animation: gtc-breathe 760ms ease-in-out infinite alternate;
  }
  .gtc-lit-ring span { font-family: var(--font-display); font-size: min(20vw, 5.5rem); line-height: 1; letter-spacing: 0.04em; }
  .gtc-lit-name { font-size: 1.5rem; font-weight: 900; }
  .gtc-lit-bar { width: min(64vw, 16rem); height: 0.6rem; border-radius: 9999px; background: rgba(11, 10, 18, 0.25); overflow: hidden; }
  .gtc-lit-bar span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: #ffffff;
    transform-origin: left center;
    transition: transform 150ms ease-out;
  }
  .gtc-lit-count { font-size: 1rem; font-weight: 700; font-variant-numeric: tabular-nums; }

  /* ── Tap confirmation flash (P6) ────────────────────────────────── */
  .gtc-flash {
    position: fixed;
    inset: 0;
    z-index: 61;
    display: grid;
    place-items: center;
    pointer-events: none;
    background: var(--lit);
    animation: gtc-fade-out 340ms ease-out 140ms both;
  }
  .gtc-flash-white {
    position: absolute;
    inset: 0;
    background: #ffffff;
    opacity: 0;
    animation: gtc-white 140ms ease-out both;
  }
  .gtc-flash-check { position: relative; animation: pop-in 260ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both; }

  @keyframes gtc-breathe {
    from { transform: scale(1); }
    to { transform: scale(1.08); }
  }
  @keyframes gtc-fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes gtc-fade-out {
    from { opacity: 1; }
    to { opacity: 0; }
  }
  @keyframes gtc-white {
    from { opacity: 0.9; }
    to { opacity: 0; }
  }

  /* Reduced motion: the tap still shows its colour and check — as a still
     flash instead of an animation (the global rule would skip it). */
  @media (prefers-reduced-motion: reduce) {
    .gtc-flash,
    .gtc-flash-check { animation: none !important; }
    .gtc-flash-white { display: none; }
  }
</style>
