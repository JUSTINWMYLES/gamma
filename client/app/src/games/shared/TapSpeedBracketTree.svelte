<script lang="ts">
  /**
   * TapSpeedBracketTree.svelte — Tap Speed's TV bracket: the fixed tree as a
   * left/right bracket with a centred final and connector lines
   * (docs/tournament-bracket-design.md "TV Rendering Rules").
   *
   * Display only (reads `state.bracket`, never sends). Live heats glow, decided
   * heats show who went through (check, or a crown for the champion), later
   * heats stay visible but dimmed, and a 3-player heat is one card with three
   * rows. A player promoted into a later heat slides into their new slot.
   * Fits its parent box: sized from the box height, never scrolls.
   */
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import { layoutBracketTree } from "./tapSpeedBracket";

  export let state: RoomState;

  /** Small brackets don't blow up: rows and columns stop growing here. */
  const MAX_ROW_PX = 64;
  const MAX_COL_PX = 300;

  let outerW = 0;
  let outerH = 0;
  let labelsH = 0;

  $: bracket = state.bracket;
  $: layout = layoutBracketTree(bracket);
  $: currentLevel = bracket?.currentRound ?? 0;
  $: championId = bracket?.championId ?? "";
  $: colFrac = layout.columns[0]?.w || 1;
  // Room for the live glow and shadows at the edges (the root clips).
  const EDGE_PAD_PX = 8;
  $: boxH = Math.max(0, Math.min(outerH - labelsH - EDGE_PAD_PX * 2, layout.units * MAX_ROW_PX));
  $: boxW = Math.max(0, Math.min(outerW - EDGE_PAD_PX * 2, MAX_COL_PX / colFrac));
  // One entrant row in px; the cards and type scale from it, and from the
  // column width (7 columns for 9–16 players).
  $: rowPx = boxH > 0 ? boxH / layout.units : 32;
  $: colPx = boxW > 0 ? boxW * colFrac : 160;
  $: fontPx = Math.min(22, Math.max(12, Math.min(rowPx * 0.42, colPx * 0.115)));
  $: iconPx = Math.round(Math.max(14, Math.min(44, rowPx * 0.66, colPx * 0.2)));

  function nameOf(id: string): string {
    return state.players.get(id)?.name ?? "Player";
  }
</script>

{#if layout.nodes.length > 0}
  <div class="tree" bind:clientWidth={outerW} bind:clientHeight={outerH} data-testid="tap-speed-tree">
   <div class="frame" style="width:{boxW}px">
    <div class="labels" bind:clientHeight={labelsH} aria-hidden="true">
      {#each layout.columns as c (c.index)}
        <span
          class="label"
          class:label-final={c.side === "center" && c.label === "Final"}
          class:label-now={c.level === currentLevel && !championId}
          style="left:{c.x * 100}%;width:{c.w * 100}%"
        >{c.label}</span>
      {/each}
    </div>

    <div class="box" style="height:{boxH}px; --row:{rowPx}px; --fs:{fontPx}px">
      <svg class="lines" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
        {#each layout.edges as e (e.id)}
          <path d={e.d} class="edge" class:done={e.done} class:live={e.live} vector-effect="non-scaling-stroke" />
        {/each}
      </svg>

      {#each layout.nodes as nd (nd.heat.id)}
        {@const h = nd.heat}
        <div
          class="card"
          class:live={h.status === "in_progress"}
          class:done={h.status === "complete"}
          class:future={h.status === "pending" && h.level > currentLevel}
          class:final={!h.nextHeatId}
          style="left:{nd.x * 100}%;top:{nd.top * 100}%;width:{nd.w * 100}%;height:{nd.height * 100}%"
          data-testid="tap-speed-tree-heat"
          data-heat-id={h.id}
          data-status={h.status}
        >
          {#each h.playerIds as pid, i (i)}
            {@const through = !!pid && h.advancingIds.includes(pid)}
            <div
              class="row"
              class:through
              class:out={h.status === "complete" && !!pid && !through}
            >
              {#if pid}
                {#key pid}
                  <span class="row-in">
                    <PlayerIcon player={state.players.get(pid)} size={iconPx} />
                    <span class="name">{nameOf(pid)}</span>
                    {#if through}
                      <span class="mark">
                        <Icon
                          name={!h.nextHeatId && pid === championId ? "crown" : "check"}
                          size="1.05em"
                          label={!h.nextHeatId && pid === championId ? "Champion" : "Through"}
                        />
                      </span>
                    {/if}
                  </span>
                {/key}
              {:else}
                <span class="tbd" aria-label="To be decided">?</span>
              {/if}
            </div>
          {/each}
        </div>
      {/each}
    </div>
   </div>
  </div>
{/if}

<style>
  .tree {
    --tree-accent: var(--game-accent, #ff7a3d);
    position: relative;
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }
  .frame { display: flex; flex-direction: column; }
  .labels {
    position: relative;
    flex: none;
    height: clamp(1.4rem, 3.6vh, 2.2rem);
  }
  .label {
    position: absolute;
    top: 0;
    text-align: center;
    font-size: clamp(0.8rem, 2vh, 1.15rem);
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--text-faint);
    white-space: nowrap;
  }
  .label-now { color: var(--text-primary); }
  .label-final { color: var(--tree-accent); }
  :global(.light) .label-final { color: #c2410c; }

  .box {
    position: relative;
    flex: none;
  }
  .lines {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    overflow: visible;
    pointer-events: none;
  }
  .edge {
    fill: none;
    stroke: var(--border-strong);
    stroke-width: 2;
    stroke-dasharray: 5 5;
    stroke-linejoin: round;
  }
  .edge.live { stroke: var(--text-faint); stroke-dasharray: none; }
  .edge.done { stroke: var(--tree-accent); stroke-width: 3; stroke-dasharray: none; }

  .card {
    position: absolute;
    display: flex;
    flex-direction: column;
    justify-content: center;
    padding: calc(var(--row) * 0.3) 0.45em;
    border-radius: clamp(8px, calc(var(--row) * 0.3), 16px);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    box-shadow: var(--shadow-panel);
    transition: opacity 400ms ease;
  }
  .card.final { border-width: 2px; border-color: var(--tree-accent); }
  .card.future { opacity: 0.45; }
  .card.live {
    border-color: var(--tree-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--tree-accent) 45%, transparent), var(--shadow-panel);
  }
  .card.live::after {
    content: "";
    position: absolute;
    inset: -4px;
    border-radius: inherit;
    border: 2px solid var(--tree-accent);
    opacity: 0;
    pointer-events: none;
    animation: live-glow 1.4s ease-in-out infinite;
  }
  @keyframes live-glow {
    0%, 100% { opacity: 0; transform: scale(0.98); }
    50% { opacity: 0.8; transform: scale(1); }
  }

  .row {
    display: flex;
    align-items: center;
    height: var(--row);
    min-width: 0;
    font-size: var(--fs, 1rem);
    font-weight: 600;
    color: var(--text-primary);
  }
  .row-in {
    display: flex;
    align-items: center;
    gap: 0.4em;
    min-width: 0;
    width: 100%;
    animation: slot-in 520ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both;
  }
  @keyframes slot-in {
    from { opacity: 0; transform: translateX(-0.8em) scale(0.94); }
    to { opacity: 1; transform: none; }
  }
  .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row.through { font-weight: 800; }
  .row.through .row-in { animation: slot-in 520ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both, through-glow 900ms ease-out 1; }
  @keyframes through-glow {
    0% { filter: drop-shadow(0 0 0 transparent); }
    40% { filter: drop-shadow(0 0 6px var(--tree-accent)); }
    100% { filter: drop-shadow(0 0 0 transparent); }
  }
  .row.out { color: var(--text-faint); }
  .row.out .name { text-decoration: line-through; text-decoration-thickness: 2px; }
  .mark { flex: none; display: inline-flex; }
  .tbd {
    width: 100%;
    text-align: center;
    color: var(--text-faint);
    font-weight: 800;
    border: 1px dashed var(--border-strong);
    border-radius: 999px;
    line-height: calc(var(--row) * 0.7);
  }

  @media (prefers-reduced-motion: reduce) {
    .card.live::after { animation: none; opacity: 0.6; }
    .row-in, .row.through .row-in { animation: none; }
  }
</style>
