<script lang="ts">
  /**
   * client/app/src/games/viewer/BracketTV.svelte
   *
   * Schema-driven fixed-tree bracket renderer for the TV (§3.6). Reads
   * `room.state.bracket` directly (no `room.send` per the viewer rule) and
   * renders the left / right / center tree, current-wave highlight, future-wave
   * dimming, 3-player heat cards, and champion reveal. Reuses the C7 bounded
   * roster pattern (max-h + overflow) so a 20-player bracket fits the locked
   * TV viewport.
   *
   * Intended to be embedded by the bracket-capable games' TV components, or
   * rendered directly for a bracket overview. It is self-contained and does
   * not subscribe to any server messages — the Colyseus reactive schema proxy
   * drives every update.
   */
  import type { RoomState, BracketState, BracketRound, Heat } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";

  export let state: RoomState;

  // Bracket is optional — render nothing if no bracket is active.
  $: bracket = (state as RoomState & { bracket?: BracketState }).bracket;
  $: hasBracket = !!bracket && !!bracket.rounds && bracket.totalWaves > 0;

  $: players = state.players;
  $: playerName = (id: string) => players?.get(id)?.name ?? "";

  /** Heats grouped by side for a given wave, ordered by slot. */
  function heatsBySide(round: BracketRound | undefined, side: Heat["side"]): Heat[] {
    if (!round) return [];
    return [...round.heats].filter((h) => h.side === side).sort((a, b) => a.slot - b.slot);
  }

  $: currentWave = hasBracket ? bracket.currentRound : 0;
  $: championId = hasBracket ? bracket.championId : "";

  /** Whether this heat's wave is in the future. */
  function isFutureWave(heat: Heat): boolean {
    return hasBracket && heat.level > currentWave;
  }

  function heatStatusClass(heat: Heat): string {
    if (heat.status === "in_progress") return "ring-yellow-400";
    if (heat.status === "complete") return "opacity-70";
    if (isFutureWave(heat)) return "opacity-40";
    return "ring-app";
  }
</script>

{#if hasBracket}
<div class="flex h-full w-full flex-col gap-2 p-3 text-app-primary select-none">
  <div class="flex items-center justify-between">
    <h2 class="text-lg font-bold tracking-wide">Tournament Bracket</h2>
    <span class="text-xs text-app-secondary">
      Wave {Math.min(currentWave + 1, bracket.totalWaves)} / {bracket.totalWaves}
    </span>
  </div>

  {#if championId}
    <div class="rounded-xl bg-gradient-to-r from-yellow-500 to-amber-400 p-3 text-center shadow-lg">
      <p class="text-xs uppercase tracking-widest text-black/70">Champion</p>
      <div class="flex items-center justify-center gap-2 mt-1">
        <PlayerIcon player={players.get(championId)} size={32} />
        <span class="text-2xl font-black text-black">{playerName(championId)}</span>
      </div>
    </div>
  {/if}

  <!-- C7 roster clamp: bound the tree height so 20-player brackets fit the
       locked TV viewport without overflowing the screen. -->
  <div class="flex flex-1 min-h-0 gap-3 max-h-[72vh] overflow-y-auto pr-1">
    <!-- Left side column -->
    <div class="flex flex-col gap-2 min-w-0">
      <span class="text-center text-xs uppercase tracking-widest text-app-muted">Left</span>
      {#each heatsBySide(bracket.rounds[currentWave] ?? bracket.rounds[0], "left") as heat}
        <div class="rounded-lg border border-app p-2 bg-app-overlay {heatStatusClass(heat)} ring-1">
          <div class="text-[10px] text-app-muted mb-1">Heat {heat.slot + 1}</div>
          {#each heat.playerIds as pid}
            <div class="flex items-center gap-1 text-sm truncate {heat.advancingIds.includes(pid) ? 'text-yellow-300 font-semibold' : ''}">
              <PlayerIcon player={players.get(pid)} size={18} />
              <span class="truncate">{playerName(pid) || '—'}</span>
              {#if heat.advancingIds.includes(pid)}<span class="ml-auto inline-flex"><Icon name="check" size="0.95em" label="Through" /></span>{/if}
            </div>
          {/each}
        </div>
      {/each}
    </div>

    <!-- Center (grand final) column -->
    <div class="flex flex-col gap-2 min-w-0">
      <span class="text-center text-xs uppercase tracking-widest text-app-muted">Final</span>
      {#each heatsBySide(bracket.rounds[bracket.totalWaves - 1] ?? bracket.rounds[0], "center") as heat}
        <div class="rounded-lg border-2 border-yellow-500 p-2 bg-app-overlay {heatStatusClass(heat)} ring-1">
          <div class="text-[10px] text-app-muted mb-1">Grand Final</div>
          {#each heat.playerIds as pid}
            <div class="flex items-center gap-1 text-sm truncate {heat.advancingIds.includes(pid) ? 'text-yellow-300 font-semibold' : ''}">
              <PlayerIcon player={players.get(pid)} size={20} />
              <span class="truncate">{playerName(pid) || '—'}</span>
              {#if heat.advancingIds.includes(pid)}<span class="ml-auto inline-flex"><Icon name="crown" size="1.05em" label="Champion" /></span>{/if}
            </div>
          {/each}
        </div>
      {/each}
    </div>

    <!-- Right side column -->
    <div class="flex flex-col gap-2 min-w-0">
      <span class="text-center text-xs uppercase tracking-widest text-app-muted">Right</span>
      {#each heatsBySide(bracket.rounds[currentWave] ?? bracket.rounds[0], "right") as heat}
        <div class="rounded-lg border border-app p-2 bg-app-overlay {heatStatusClass(heat)} ring-1">
          <div class="text-[10px] text-app-muted mb-1">Heat {heat.slot + 1}</div>
          {#each heat.playerIds as pid}
            <div class="flex items-center gap-1 text-sm truncate {heat.advancingIds.includes(pid) ? 'text-yellow-300 font-semibold' : ''}">
              <PlayerIcon player={players.get(pid)} size={18} />
              <span class="truncate">{playerName(pid) || '—'}</span>
              {#if heat.advancingIds.includes(pid)}<span class="ml-auto inline-flex"><Icon name="check" size="0.95em" label="Through" /></span>{/if}
            </div>
          {/each}
        </div>
      {/each}
    </div>
  </div>
</div>
{/if}