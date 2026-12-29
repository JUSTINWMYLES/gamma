<script lang="ts">
  /**
   * TV game component for "Shave the Yak" (registry-19).
   *
   * A live race board: one column per player, in a fixed (roster) order so
   * everyone keeps their column (P10):
   *   - Player sticker + name, a crown over the current leader
   *   - A vertical bar that fills with the shaved % (transform only) and a
   *     "+N %" chip when a player makes a big jump
   *   - The server's rank letter (S/A/B/C/D), points and combo multiplier
   *   - Shake to steady: a column whose yak is wobbling (its player slipped)
   *     teeters and shows a "Wobbly" chip until the player shakes it steady,
   *     then pops "Steady!"
   * When time is up (`yak_round_over`) the header stamps "TIME!", each
   * column stamps its final rank and place one after another, and the winner
   * gets confetti (P4). Photo finish: each phone sends a picture of its own
   * shaved yak (`yak_photo`), which fills that player's bar.
   *
   * Listens to "shave_progress_all" (every 500 ms while anything changes),
   * "yak_round_start" (line-up, bracket wave, rules), "yak_round_over" and
   * "yak_photo". Display-only: after a TV refresh the server pushes the same
   * snapshot (GX-02), so this component never calls room.send(). No yak is
   * drawn here: the photos are the phones' own renders.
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
    installYakAudioUnlock,
    playShutterClick,
    playYakFanfare,
    setYakSoundEnabled,
    yakSoundEnabled,
  } from "../shared/shaveYakFx";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  type Rank = "S" | "A" | "B" | "C" | "D";

  // ── Player progress data from server ─────────────────────────────
  interface PlayerProgress {
    playerId: string;
    playerName: string;
    /** Stable colour slot from the server (roster position). */
    slot?: number;
    shavedPercent: number;
    /** The server's rank for this % (the only copy of the thresholds). */
    rank?: Rank;
    score: number;
    combo: number;
    comboMax: number;
    multiplier?: number;
    /** How rattled the yak is (0–1) as of this snapshot; decays with rules.poseRecoverMs. */
    unsteady?: number;
    /** Times the player shook it steady. */
    steadies?: number;
  }

  interface RoundResult {
    playerId: string;
    shavedPercent: number;
    rank: Rank;
    score: number;
    comboMax: number;
    place: number;
  }

  let players: PlayerProgress[] = [];
  // Past eight players the cards sit in two rows and go compact.
  $: compact = players.length > 8;
  let bracketInfo: { wave: number; totalWaves: number } | null = null;
  let comboCap = 0;

  /** "+N %" chips: the latest big jump per player (key replays the float). */
  let gains: Record<string, { n: number; key: number }> = {};
  let gainSeq = 0;
  /** Big jumps (in %) that earn a chip over the column. */
  const GAIN_CHIP_MIN = 3;

  /** P4: final results by player, once time is up. */
  let results: Record<string, RoundResult> | null = null;
  let winnerId: string | null = null;

  // ── Shake to steady ──────────────────────────────────────────────
  /** Each player's unsteadiness as last reported, and when it arrived. */
  let unsteadySeen: Record<string, { u: number; at: number }> = {};
  /** Players whose yak is wobbling right now (re-checked every 100 ms). */
  let wobbly = new Set<string>();
  /** "Steady!" chips: shown for a moment when a player's steadies count goes up. */
  let steadyPops: Record<string, { key: number; at: number }> = {};
  let steadySeq = 0;
  const STEADY_POP_MS = 1300;
  let poseRecoverMs = 6000;
  let steadyEps = 0.06;

  /** Photo finish: each player's picture of their shaved yak. */
  let photos: Record<string, string> = {};
  let roundNum: number | null = null;

  // ── Timer ─────────────────────────────────────────────────────────
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval>;

  // ── Colours for each player column (16, so a full room never repeats) ──
  const PLAYER_COLORS = [
    "#7c5cff", "#ff5cc8", "#ffb020", "#22c55e",
    "#3b82f6", "#ef4444", "#a855f7", "#14b8a6",
    "#f97316", "#84cc16", "#06b6d4", "#e11d48",
    "#eab308", "#10b981", "#6366f1", "#d946ef",
  ];

  function colorFor(p: PlayerProgress, index: number): string {
    const slot = typeof p.slot === "number" && p.slot >= 0 ? p.slot : index;
    return PLAYER_COLORS[slot % PLAYER_COLORS.length];
  }

  function ordinal(n: number): string {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  /** P10: the leader by points, then %; nobody leads at 0 %. */
  function leaderOf(list: PlayerProgress[]): string | null {
    let best: PlayerProgress | null = null;
    for (const p of list) {
      if (p.shavedPercent <= 0) continue;
      if (!best || p.score > best.score || (p.score === best.score && p.shavedPercent > best.shavedPercent)) best = p;
    }
    return best?.playerId ?? null;
  }

  // ── Message handlers ──────────────────────────────────────────────
  function onProgressAll(data: { players: PlayerProgress[] }) {
    if (!data || !Array.isArray(data.players) || results) return;
    const before = new Map(players.map((p) => [p.playerId, p]));
    const now = performance.now();
    const seen = { ...unsteadySeen };
    for (const p of data.players) {
      const prev = before.get(p.playerId);
      if (prev && p.shavedPercent - prev.shavedPercent >= GAIN_CHIP_MIN) {
        gains = { ...gains, [p.playerId]: { n: Math.round(p.shavedPercent - prev.shavedPercent), key: ++gainSeq } };
      }
      if (prev && (p.steadies ?? 0) > (prev.steadies ?? 0)) {
        steadyPops = { ...steadyPops, [p.playerId]: { key: ++steadySeq, at: now } };
      }
      seen[p.playerId] = { u: typeof p.unsteady === "number" ? p.unsteady : 0, at: now };
    }
    unsteadySeen = seen;
    refreshWobbly(now);
    // Roster order, not the standings: everyone keeps their column (P10).
    players = [...data.players].sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0));
  }

  function onRoundStart(data: {
    round?: number;
    bracket?: { wave: number; totalWaves: number } | null;
    rules?: { comboCap?: number; poseRecoverMs?: number; steadyEpsilon?: number };
  }) {
    bracketInfo = data?.bracket ?? null;
    if (typeof data?.rules?.comboCap === "number") comboCap = data.rules.comboCap;
    if (typeof data?.rules?.poseRecoverMs === "number" && data.rules.poseRecoverMs > 0) {
      poseRecoverMs = data.rules.poseRecoverMs;
    }
    if (typeof data?.rules?.steadyEpsilon === "number") steadyEps = data.rules.steadyEpsilon;
    if (typeof data?.round === "number" && data.round !== roundNum) {
      roundNum = data.round;
      photos = {};
    }
  }

  /** Whose yak is still wobbling: the reported unsteadiness, decayed since. */
  function refreshWobbly(now: number) {
    const next = new Set<string>();
    if (!results) {
      for (const [id, seen] of Object.entries(unsteadySeen)) {
        if (seen.u * Math.exp(-(now - seen.at) / poseRecoverMs) >= steadyEps) next.add(id);
      }
    }
    if (next.size !== wobbly.size || [...next].some((id) => !wobbly.has(id))) wobbly = next;
    const stale = Object.keys(steadyPops).filter((id) => now - steadyPops[id].at > STEADY_POP_MS);
    if (stale.length > 0) {
      const kept = { ...steadyPops };
      for (const id of stale) delete kept[id];
      steadyPops = kept;
    }
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setYakSoundEnabled(soundOn);
  }

  function onPhoto(data: { playerId?: unknown; image?: unknown }) {
    if (!data || typeof data.playerId !== "string" || typeof data.image !== "string") return;
    if (!data.image.startsWith("data:image/")) return;
    const fresh = !(data.playerId in photos);
    photos = { ...photos, [data.playerId]: data.image };
    if (fresh) playShutterClick();
  }

  function onRoundOver(data: { players: RoundResult[] }) {
    if (!data || !Array.isArray(data.players)) return;
    const fresh = !results;
    const byId: Record<string, RoundResult> = {};
    for (const r of data.players) byId[r.playerId] = r;
    // The final numbers, so every column ends exactly where the phones do.
    players = players.map((p) => {
      const r = byId[p.playerId];
      return r ? { ...p, shavedPercent: r.shavedPercent, rank: r.rank, score: r.score } : p;
    });
    const first = data.players.find((r) => r.place === 1 && r.shavedPercent > 0);
    winnerId = first ? first.playerId : null;
    results = byId;
    gains = {};
    wobbly = new Set();
    if (fresh && winnerId) playYakFanfare();
  }

  // ── Lifecycle ─────────────────────────────────────────────────────
  onMount(() => {
    soundOn = yakSoundEnabled();
    removeAudioUnlock = installYakAudioUnlock();
    unsubs = [
      room.onMessage("shave_progress_all", onProgressAll),
      room.onMessage("yak_round_start", onRoundStart),
      room.onMessage("yak_round_over", onRoundOver),
      room.onMessage("yak_photo", onPhoto),
    ];

    timerInterval = setInterval(() => {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
      refreshWobbly(performance.now());
    }, 100);
  });

  onDestroy(() => {
    clearInterval(timerInterval);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: timerSecs = Math.ceil(timeLeft);
  $: urgentTimer = timeLeft < 6 && !results;
  $: leaderId = results ? winnerId : leaderOf(players);
  /** Reveal order: last place stamps first, the winner last. */
  $: stampOrder = results
    ? [...players]
        .sort((a, b) => (results?.[b.playerId]?.place ?? 0) - (results?.[a.playerId]?.place ?? 0))
        .map((p) => p.playerId)
    : [];
</script>

<div
  class="yak-tv flex-1 min-h-0 flex flex-col gap-[2.5vh] px-8 py-[3vh] bg-gradient-to-b from-sky-950 via-sky-900 to-emerald-900"
  data-testid="shave-yak-tv"
>
  <!-- Header -->
  <div class="flex items-center justify-between">
    <div>
      <h1 class="tv-title text-app-primary">Shave the Yak</h1>
      <div class="title-rule" aria-hidden="true"></div>
      <p class="mt-1 text-sm text-sky-300">
        {#if bracketInfo}Bracket wave {bracketInfo.wave} of {bracketInfo.totalWaves}{:else}{getRoundProgressLabel(state)}{/if}
      </p>
    </div>

    <div class="text-right">
      {#if results}
        <p class="times-up" data-testid="tv-yak-times-up">Time!</p>
      {:else}
        {#key urgentTimer ? timerSecs : -1}
          <p
            class="tv-timer {urgentTimer ? 'text-red-400 timer-tick' : 'text-app-primary'}"
            data-testid="tv-yak-timer"
          >{timerSecs}</p>
        {/key}
        <p class="flex items-center justify-end gap-1 text-xs text-sky-400 uppercase tracking-widest">
          <Icon name="timer" size={14} /> seconds
        </p>
      {/if}
    </div>
  </div>

  <!-- Player columns -->
  {#if players.length === 0}
    <div class="flex-1 flex items-center justify-center">
      <p class="text-xl text-sky-400 animate-pulse">Waiting for players to start shaving...</p>
    </div>
  {:else}
    <!-- A TV can't scroll: rows share the height that's there (a 180 px bar
         minimum pushed the second row of a 16-player room off the screen),
         and past eight players the cards go compact. -->
    <div
      class="flex-1 min-h-0 grid gap-4 pt-[2.2vh]"
      style="grid-template-columns: repeat({Math.min(players.length, 8)}, minmax(0, 1fr)); grid-auto-rows: minmax(0, 1fr);"
      data-testid={results ? "tv-yak-reveal" : "tv-yak-board"}
    >
      {#each players as p, i (p.playerId)}
        {@const player = state.players.get(p.playerId)}
        {@const color = colorFor(p, i)}
        {@const result = results?.[p.playerId]}
        {@const stampIndex = stampOrder.indexOf(p.playerId)}
        {@const rank = result?.rank ?? p.rank ?? "D"}
        <div
          class="column relative flex min-h-0 min-w-0 flex-col items-center rounded-2xl {compact ? 'p-2.5' : 'p-4'}"
          class:is-winner={!!results && winnerId === p.playerId}
          style="--col: {color}; background: color-mix(in srgb, {color} 15%, transparent); border: 2px solid color-mix(in srgb, {color} 35%, transparent);"
          data-testid="tv-yak-column"
          data-player-id={p.playerId}
          data-place={result?.place ?? ""}
        >
          <!-- Leader crown (moves with a pop when the lead changes) -->
          {#if leaderId === p.playerId}
            {#key leaderId}
              <div class="crown" data-testid="tv-yak-crown" aria-label="Leader">
                <Icon name="crown" size={compact ? 26 : 34} />
              </div>
            {/key}
          {/if}

          <!-- Place, once time is up -->
          {#if result}
            <span
              class="place-chip"
              class:first={result.place === 1}
              style="animation-delay: {Math.max(0, stampIndex) * 120 + 260}ms;"
            >{ordinal(result.place)}</span>
          {/if}

          <!-- Player name -->
          <div
            class="flex w-full min-w-0 items-center justify-center gap-2 text-center {compact ? 'mb-1.5' : 'mb-3'}"
            class:teeter={wobbly.has(p.playerId)}
          >
            {#if player}<PlayerIcon player={player} size={compact ? 22 : 28} />{/if}
            <p class="font-bold text-app-primary truncate {compact ? 'text-base' : 'text-lg'}">{p.playerName}</p>
          </div>

          <!-- Vertical progress bar -->
          <div class="flex-1 min-h-0 w-full flex flex-col items-center justify-end relative {compact ? 'mb-1.5' : 'mb-3'}" style="min-height:{compact ? 40 : 120}px;">
            <div class="bar w-full rounded-xl overflow-hidden relative" style="height:100%;">
              <!-- Fill from bottom (transform only) -->
              <div
                class="bar-fill"
                style="transform: scaleY({Math.max(0, Math.min(1, p.shavedPercent / 100))});"
              ></div>
              <!-- Photo finish: the player's own picture of their shaved yak -->
              {#if result && photos[p.playerId]}
                <img
                  class="yak-photo"
                  src={photos[p.playerId]}
                  alt="{p.playerName}'s shaved yak"
                  data-testid="tv-yak-photo"
                />
              {/if}
              <!-- Percentage label on a dark pill: AA over any fill colour -->
              <div class="absolute inset-0 flex justify-center {result && photos[p.playerId] ? 'items-end pb-[1vh]' : 'items-center'}">
                <span class="pct-pill {compact ? 'text-lg' : 'text-2xl'}" data-testid="tv-yak-percent">
                  {p.shavedPercent.toFixed(0)}%
                </span>
              </div>
            </div>
            {#if gains[p.playerId] && !results}
              {#key gains[p.playerId].key}
                <span class="gain-chip" aria-hidden="true">+{gains[p.playerId].n}%</span>
              {/key}
            {/if}
            <!-- Shake to steady: wobbling until the player shakes it calm -->
            {#if !results}
              {#if wobbly.has(p.playerId)}
                <span class="wobble-chip" data-testid="tv-yak-wobbly">
                  <Icon name="motion" mono size={compact ? 14 : 16} />{#if !compact}<span>Wobbly</span>{/if}
                </span>
              {:else if steadyPops[p.playerId]}
                {#key steadyPops[p.playerId].key}
                  <span class="steady-chip" data-testid="tv-yak-steady-pop">Steady!</span>
                {/key}
              {/if}
            {/if}
          </div>

          <!-- Rank badge (stamps in at the reveal) -->
          {#key result ? "final" : "live"}
            <div
              class="rank-badge rank-{rank} {compact ? 'w-9 h-9 text-xl mb-1' : 'w-12 h-12 text-3xl mb-2'}"
              class:stamp={!!result}
              style={result ? `animation-delay: ${Math.max(0, stampIndex) * 120}ms;` : ""}
              data-testid="tv-yak-rank"
            >
              {rank}
            </div>
          {/key}

          <!-- Score -->
          <p class="text-sm font-mono font-bold text-sky-200">{p.score} pts</p>

          <!-- Combo multiplier: one pop per change, no endless bounce -->
          {#if p.combo > 0 && !result}
            {#key p.combo}
              <div class="combo-pill animate-pop-in" class:max={comboCap > 0 && p.combo >= comboCap}>
                <Icon name="flame" mono size={12} />
                ×{(p.multiplier ?? 1).toFixed(2)}{#if comboCap > 0 && p.combo >= comboCap}&nbsp;MAX{/if}
              </div>
            {/key}
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if results && winnerId}<Confetti count={60} duration={3} />{/if}
  <TvSoundToggle {soundOn} testid="yak-tv-sound" on:click={toggleSound} />
</div>

<style>
  /* Accent = the game card's mint (P13). */
  .yak-tv {
    position: relative;
    --game-accent: #40f0a0;
    --game-accent-strong: #1fc47f;
    --game-accent-contrast: #062a1b;
  }
  :global(:root.light) .yak-tv {
    --game-accent-strong: #0b7a4b;
  }

  .tv-title {
    font-family: var(--font-display);
    font-size: clamp(2rem, 5.2vh, 3.2rem);
    line-height: 1;
    letter-spacing: 0.03em;
  }
  .title-rule {
    width: 4.5rem;
    height: 0.3rem;
    margin-top: 0.35rem;
    border-radius: 9999px;
    background: var(--game-accent);
  }

  .tv-timer {
    font-family: var(--font-display);
    font-size: clamp(3rem, 9vh, 5rem);
    line-height: 1;
  }
  .timer-tick {
    animation: tv-tick 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  @keyframes tv-tick {
    0% { transform: scale(1.12); }
    100% { transform: scale(1); }
  }
  .times-up {
    font-family: var(--font-display);
    font-size: clamp(2.6rem, 8vh, 4.4rem);
    line-height: 1;
    padding: 0.08em 0.4em 0;
    color: #16141f;
    background: #ffd84d;
    border: 3px solid #16141f;
    border-radius: 14px;
    transform: rotate(-4deg);
    animation: tv-stamp 420ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes tv-stamp {
    0% { opacity: 0; transform: rotate(-4deg) scale(0.6); }
    100% { opacity: 1; transform: rotate(-4deg) scale(1); }
  }

  .column {
    transition: box-shadow 300ms ease-out;
  }
  .column.is-winner {
    box-shadow: 0 0 0 3px var(--col), 0 0 28px -4px var(--col);
  }

  .bar {
    background: var(--bg-overlay);
  }
  .bar-fill {
    position: absolute;
    inset: 0;
    border-radius: 0.75rem;
    background: linear-gradient(to top, var(--col), color-mix(in srgb, var(--col) 55%, transparent));
    transform-origin: bottom center;
    transition: transform 450ms ease-out;
  }
  .pct-pill {
    position: relative;
    padding: 0.05em 0.45em;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.55);
    color: #fff;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
  }
  .gain-chip {
    position: absolute;
    top: 0.4rem;
    right: 0.4rem;
    padding: 0.1em 0.5em;
    border-radius: 9999px;
    background: #ffd84d;
    color: #16141f;
    font-weight: 900;
    font-size: 0.9rem;
    pointer-events: none;
    animation: tv-gain 900ms ease-out both;
  }
  @keyframes tv-gain {
    0% { opacity: 0; transform: translateY(10px) scale(0.8); }
    20% { opacity: 1; transform: translateY(0) scale(1.05); }
    75% { opacity: 1; transform: translateY(-8px) scale(1); }
    100% { opacity: 0; transform: translateY(-14px) scale(1); }
  }

  /* Shake to steady (fixed colours: dark text on pink / mint, AA in both themes). */
  .teeter {
    transform-origin: 50% 100%;
    animation: tv-teeter 900ms ease-in-out infinite;
  }
  @keyframes tv-teeter {
    0%, 100% { transform: rotate(0); }
    25% { transform: rotate(-5deg); }
    75% { transform: rotate(5deg); }
  }
  .wobble-chip,
  .steady-chip {
    position: absolute;
    top: 0.4rem;
    left: 0.4rem;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.1em 0.5em;
    border-radius: 9999px;
    font-weight: 900;
    font-size: 0.85rem;
    color: #16141f;
    pointer-events: none;
  }
  .wobble-chip {
    background: #ff8fd8;
    animation: tv-stamp-in 300ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  .steady-chip {
    background: #40f0a0;
    animation: tv-steady 1200ms ease-out both;
  }
  @keyframes tv-steady {
    0% { opacity: 0; transform: scale(1.4); }
    20% { opacity: 1; transform: scale(1); }
    80% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(1); }
  }
  @media (prefers-reduced-motion: reduce) {
    /* Show the chip still for its moment instead of jumping to the faded end. */
    .steady-chip {
      animation: tv-steady-still 1200ms steps(1, end) both !important;
      animation-duration: 1200ms !important;
    }
    @keyframes tv-steady-still {
      0% { opacity: 1; }
      100% { opacity: 0; }
    }
  }

  /* Photo finish: the picture fills the bar (letterboxed on the photo's own sky). */
  .yak-photo {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: linear-gradient(to bottom, #0c4a6e, #064e3b);
    border-radius: 0.75rem;
    animation: tv-photo-in 500ms ease-out both;
  }
  @keyframes tv-photo-in {
    0% { opacity: 0; transform: scale(0.94); }
    100% { opacity: 1; transform: scale(1); }
  }

  .crown {
    position: absolute;
    top: 0;
    left: 50%;
    z-index: 2;
    transform: translate(-50%, -62%);
    animation: tv-crown 360ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
    filter: drop-shadow(0 2px 0 rgba(0, 0, 0, 0.35));
  }
  @keyframes tv-crown {
    0% { opacity: 0; transform: translate(-50%, -62%) scale(0.6); }
    60% { opacity: 1; transform: translate(-50%, -62%) scale(1.2); }
    100% { opacity: 1; transform: translate(-50%, -62%) scale(1); }
  }

  .place-chip {
    position: absolute;
    top: 0.45rem;
    left: 0.45rem;
    z-index: 2;
    padding: 0.05em 0.5em;
    border-radius: 9999px;
    font-family: var(--font-display);
    font-size: 1.1rem;
    line-height: 1.3;
    letter-spacing: 0.03em;
    background: rgba(0, 0, 0, 0.6);
    color: #fff;
    animation: tv-stamp-in 360ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  .place-chip.first {
    background: #ffd84d;
    color: #16141f;
  }

  /* Rank badges: solid fills with dark letters, AA in both themes (P12). */
  .rank-badge {
    flex: none;
    display: grid;
    place-items: center;
    border-radius: 9999px;
    border: 2px solid rgba(22, 20, 31, 0.35);
    font-family: var(--font-display);
    line-height: 1;
  }
  .rank-S { background: #ffd84d; color: #16141f; }
  .rank-A { background: #b6f24a; color: #16141f; }
  .rank-B { background: #3cf2dc; color: #16141f; }
  .rank-C { background: #a5b4fc; color: #16141f; }
  .rank-D { background: var(--bg-surface-dim); color: var(--text-primary); }
  .rank-badge.stamp {
    animation: tv-stamp-in 380ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes tv-stamp-in {
    0% { opacity: 0; transform: scale(1.4); }
    100% { opacity: 1; transform: scale(1); }
  }

  .combo-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.2rem;
    margin-top: 0.25rem;
    padding: 0.05rem 0.5rem;
    border-radius: 9999px;
    background: #ffd84d;
    color: #16141f;
    font-size: 0.75rem;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
  }
  .combo-pill.max {
    background: #ff8a3d;
  }
</style>
