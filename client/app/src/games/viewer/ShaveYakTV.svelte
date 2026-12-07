<script lang="ts">
  /**
   * TV game component for "Shave the Yak" (registry-19).
   *
   * Displays a live dashboard showing every player's shaving progress:
   *   - Player name
   *   - Animated progress bar (shaved %)
   *   - Numeric shaved %
   *   - Current score
   *   - Combo indicator
   *
   * Listens to "shave_progress_all" broadcasts from the server (every 500ms)
   * and "yak_round_start" (round line-up + bracket wave). Display-only: after
   * a TV refresh the server pushes the same snapshot (GX-02), so this
   * component never calls room.send().
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Player progress data from server ─────────────────────────────
  interface PlayerProgress {
    playerId: string;
    playerName: string;
    /** Stable colour slot from the server (roster position). */
    slot?: number;
    shavedPercent: number;
    score: number;
    combo: number;
    comboMax: number;
  }

  let players: PlayerProgress[] = [];
  // Past eight players the cards sit in two rows and go compact.
  $: compact = players.length > 8;
  let bracketInfo: { wave: number; totalWaves: number } | null = null;

  // ── Timer ─────────────────────────────────────────────────────────
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval>;

  // ── Colors for each player column ────────────────────────────────
  const PLAYER_COLORS = [
    "#6366f1", "#ec4899", "#f59e0b", "#10b981",
    "#3b82f6", "#ef4444", "#8b5cf6", "#14b8a6",
  ];

  const PLAYER_BG_COLORS = [
    "rgba(99,102,241,0.15)", "rgba(236,72,153,0.15)", "rgba(245,158,11,0.15)", "rgba(16,185,129,0.15)",
    "rgba(59,130,246,0.15)", "rgba(239,68,68,0.15)", "rgba(139,92,246,0.15)", "rgba(20,184,166,0.15)",
  ];

  // ── Helpers ───────────────────────────────────────────────────────
  function comboColor(combo: number): string {
    if (combo >= 8) return "#f59e0b";
    if (combo >= 5) return "#a78bfa";
    if (combo >= 3) return "#6366f1";
    return "#94a3b8";
  }

  // Thresholds must mirror server `assignRank` (shavedPercent.ts) or the live
  // TV badge won't match the final scoreboard. Server: S≥90/A≥70/B≥50/C≥25/D<25
  // (no "F" tier exists).
  function rankLabel(pct: number): string {
    if (pct >= 90) return "S";
    if (pct >= 70) return "A";
    if (pct >= 50) return "B";
    if (pct >= 25) return "C";
    return "D";
  }

  function rankColor(pct: number): string {
    if (pct >= 90) return "#f59e0b";
    if (pct >= 70) return "#10b981";
    if (pct >= 50) return "#6366f1";
    if (pct >= 25) return "#3b82f6";
    return "#a78bfa";
  }

  // ── Message handlers ──────────────────────────────────────────────
  function onProgressAll(data: { players: PlayerProgress[] }) {
    if (!data || !Array.isArray(data.players)) return;
    players = [...data.players].sort((a, b) => b.shavedPercent - a.shavedPercent);
  }

  function onRoundStart(data: { bracket?: { wave: number; totalWaves: number } | null }) {
    bracketInfo = data?.bracket ?? null;
  }

  /** G19-3: colour follows the player, not their current position in the sort. */
  function colorSlot(p: PlayerProgress, index: number): number {
    return typeof p.slot === "number" && p.slot >= 0 ? p.slot : index;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────
  onMount(() => {
    unsubs = [
      room.onMessage("shave_progress_all", onProgressAll),
      room.onMessage("yak_round_start", onRoundStart),
    ];

    timerInterval = setInterval(() => {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
    }, 100);
  });

  onDestroy(() => {
    clearInterval(timerInterval);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: urgentTimer = timeLeft < 6;
</script>

<div class="flex-1 min-h-0 flex flex-col gap-[2.5vh] px-8 py-[3vh] bg-gradient-to-b from-sky-950 via-sky-900 to-emerald-900" data-testid="shave-yak-tv" style="--game-accent: #f43f5e; --game-accent-strong: #e11d48;">
  <!-- Header -->
  <div class="flex items-center justify-between">
    <div>
      <h1 class="text-3xl font-black text-app-primary">Shave the Yak</h1>
      <p class="text-sm text-sky-300">
        {#if bracketInfo}Bracket wave {bracketInfo.wave} of {bracketInfo.totalWaves}{:else}{getRoundProgressLabel(state)}{/if}
      </p>
    </div>

    <div class="text-right">
      <p
        class="text-5xl font-mono font-black transition-colors {urgentTimer ? 'text-red-400 animate-pulse' : 'text-app-primary'}"
        data-testid="tv-yak-timer"
      >{Math.ceil(timeLeft)}</p>
      <p class="text-xs text-sky-400 uppercase tracking-widest">seconds</p>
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
    <div class="flex-1 min-h-0 grid gap-4" style="grid-template-columns: repeat({Math.min(players.length, 8)}, minmax(0, 1fr)); grid-auto-rows: minmax(0, 1fr);">
      {#each players as p, i (p.playerId)}
        {@const player = state.players.get(p.playerId)}
        {@const color = PLAYER_COLORS[colorSlot(p, i) % PLAYER_COLORS.length]}
        {@const bgColor = PLAYER_BG_COLORS[colorSlot(p, i) % PLAYER_BG_COLORS.length]}
        <div
          class="flex min-h-0 min-w-0 flex-col items-center rounded-2xl transition-all {compact ? 'p-2.5' : 'p-4'}"
          style="background:{bgColor}; border: 2px solid {color}33;"
        >
          <!-- Player name -->
          <div class="flex w-full min-w-0 items-center justify-center gap-2 text-center {compact ? 'mb-1.5' : 'mb-3'}">
            {#if player}<PlayerIcon player={player} size={compact ? 22 : 28} />{/if}
            <p class="font-bold text-app-primary truncate {compact ? 'text-base' : 'text-lg'}">{p.playerName}</p>
          </div>

          <!-- Vertical progress bar -->
          <div class="flex-1 min-h-0 w-full flex flex-col items-center justify-end relative {compact ? 'mb-1.5' : 'mb-3'}" style="min-height:{compact ? 40 : 120}px;">
            <div class="w-full rounded-xl overflow-hidden bg-app-overlay relative" style="height:100%;">
              <!-- Fill from bottom -->
              <div
                class="absolute bottom-0 left-0 right-0 rounded-xl transition-all duration-500 ease-out"
                style="height:{p.shavedPercent}%; background: linear-gradient(to top, {color}, {color}88);"
              ></div>
              <!-- Percentage label in center of bar -->
              <div class="absolute inset-0 flex items-center justify-center">
                <span class="text-2xl font-black text-app-primary drop-shadow-lg">
                  {p.shavedPercent.toFixed(0)}%
                </span>
              </div>
            </div>
          </div>

          <!-- Rank badge -->
          <div
            class="flex-none rounded-full flex items-center justify-center font-black {compact ? 'w-9 h-9 text-base mb-1' : 'w-12 h-12 text-xl mb-2'}"
            style="background:{rankColor(p.shavedPercent)}22; border: 2px solid {rankColor(p.shavedPercent)}; color:{rankColor(p.shavedPercent)};"
          >
            {rankLabel(p.shavedPercent)}
          </div>

          <!-- Score -->
          <p class="text-sm font-mono text-sky-200">{p.score} pts</p>

          <!-- Combo -->
          {#if p.combo > 0}
            <div
              class="mt-1 px-2 py-0.5 rounded-full text-xs font-black text-white animate-bounce"
              style="background:{comboColor(p.combo)};"
            >
              x{p.combo}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>
