<script lang="ts">
  /**
   * TapSpeedBracketTree.svelte — Tap Speed's TV bracket: the fixed tree as a
   * left/right bracket with a centred final and connector lines
   * (docs/tournament-bracket-design.md "TV Rendering Rules").
   *
   * Display only (reads `state.bracket`, never sends). Live heats glow, decided
   * heats show who went through (check, or a crown for the champion), later
   * heats stay visible but dimmed, and a 3-player heat is one card with three
   * rows. Fits its parent box: sized from the box height, never scrolls.
   *
   * V7 — winners move along the tree. With `replayLevel` set (the wave that
   * just resolved), the tree replays it on mount: heat by heat (staggered),
   * the losers dim and get struck through, the winner's sticker chip lifts
   * off and travels along the connector (which draws in behind it) into its
   * slot in the next heat — a bye travels straight through the empty column
   * to the final — and then the next wave's heats light up. Reduced motion:
   * no travel; each new slot crossfades in. `replayLevel = -1` (the first
   * showing) only lights up the opening wave.
   */
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import {
    REPLAY_TIMING,
    layoutBracketTree,
    pathOffsets,
    planTreeReplay,
    polylineD,
    segLength,
    travelPoints,
    type Pt,
    type ReplayPlan,
    type ReplayTravel,
    type TreeGeometry,
  } from "./tapSpeedBracket";

  export let state: RoomState;
  /** Wave whose results replay on mount (0-based level); −1 = none. */
  export let replayLevel = -1;

  /** Small brackets don't blow up: rows and columns stop growing here. */
  const MAX_ROW_PX = 64;
  const MAX_COL_PX = 300;

  /** Every replay time is measured from here (CSS delays start at mount too). */
  const clock = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const t0 = clock();
  const reducedMotion =
    typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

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
  $: padX = Math.round(Math.max(5, fontPx * 0.45));
  $: chipPx = iconPx + 6;

  // ── Replay plan (frozen at mount: it is a replay of what just happened) ──
  let plan: ReplayPlan | null = null;
  $: if (!plan && layout.nodes.length > 0) {
    plan = planTreeReplay(layout, replayLevel, currentLevel, reducedMotion);
  }
  $: replayEdges = new Set(plan?.edgeIds ?? []);

  interface Flight {
    t: ReplayTravel;
    pts: Pt[];
    trail: Pt[];
    trailLen: number;
    sig: string;
  }

  let geom: TreeGeometry;
  $: geom = { boxW, boxH, rowPx, insetX: padX + 1, iconPx };
  $: flights = buildFlights(plan, layout, geom);

  function buildFlights(p: ReplayPlan | null, l: typeof layout, g: TreeGeometry): Flight[] {
    if (!p || reducedMotion || g.boxW <= 0 || g.boxH <= 0) return [];
    const nodeById = new Map(l.nodes.map((nd) => [nd.heat.id, nd]));
    const edgeById = new Map(l.edges.map((e) => [e.id, e]));
    const out: Flight[] = [];
    for (const t of p.travels) {
      const from = nodeById.get(t.fromHeatId);
      const to = nodeById.get(t.toHeatId);
      const edge = edgeById.get(t.edgeId);
      if (!from || !to || !edge) continue;
      const pts = travelPoints(from, to, edge, t.fromRow, t.toRow, g);
      const trail = pts.slice(1, 5);
      out.push({
        t,
        pts,
        trail,
        trailLen: segLength(trail),
        sig: pts.map((pt) => `${Math.round(pt.x)},${Math.round(pt.y)}`).join(" "),
      });
    }
    return out;
  }

  /** WAAPI with a delay measured from mount (negative = already under way). */
  function play(node: Element, frames: Keyframe[], startMs: number, durationMs: number): Animation | null {
    if (typeof node.animate !== "function" || durationMs <= 0) return null;
    const delay = startMs - (clock() - t0);
    if (delay + durationMs <= 0) return null;
    return node.animate(frames, {
      duration: durationMs,
      delay,
      easing: "cubic-bezier(0.45, 0, 0.3, 1)",
      fill: "both",
    });
  }

  /** The winner's sticker chip: lift, travel the route, settle, hand over to the slot. */
  function flyChip(node: HTMLElement, f: Flight) {
    let anim: Animation | null = null;
    let sig = "";
    function run(next: Flight): void {
      if (next.sig === sig) return;
      sig = next.sig;
      anim?.cancel();
      const arrive = REPLAY_TIMING.arriveAt;
      const offs = pathOffsets(next.pts, 0.1, arrive);
      const at = (pt: Pt, s: number) => `translate(${pt.x}px, ${pt.y}px) scale(${s})`;
      const first = next.pts[0];
      const last = next.pts[next.pts.length - 1];
      anim = play(
        node,
        [
          { offset: 0, transform: at(first, 0.6), opacity: 0 },
          ...next.pts.map((pt, i) => ({ offset: offs[i], transform: at(pt, 1.18), opacity: 1 })),
          { offset: Math.min(0.99, arrive + 0.07), transform: at(last, 1), opacity: 1 },
          { offset: 1, transform: at(last, 1), opacity: 0 },
        ],
        next.t.startMs,
        next.t.durationMs,
      );
    }
    run(f);
    return {
      update: run,
      destroy() {
        anim?.cancel();
      },
    };
  }

  /** The connector draws in behind the chip, in step with it. */
  function drawTrail(node: SVGPathElement, f: Flight) {
    let anim: Animation | null = null;
    let sig = "";
    function run(next: Flight): void {
      if (next.sig === sig) return;
      sig = next.sig;
      anim?.cancel();
      const offs = pathOffsets(next.pts, 0.1, REPLAY_TIMING.arriveAt);
      const len = `${next.trailLen}px`;
      anim = play(
        node,
        [
          { offset: 0, strokeDashoffset: len },
          { offset: offs[1], strokeDashoffset: len },
          { offset: offs[4], strokeDashoffset: "0px" },
          { offset: 1, strokeDashoffset: "0px" },
        ],
        next.t.startMs,
        next.t.durationMs,
      );
    }
    run(f);
    return {
      update: run,
      destroy() {
        anim?.cancel();
      },
    };
  }

  function nameOf(id: string): string {
    return state.players.get(id)?.name ?? "Player";
  }
</script>

{#if layout.nodes.length > 0}
  <div
    class="tree"
    class:entering={replayLevel < 0}
    style="--lit0:{plan?.firstLitMs ?? 0}ms"
    bind:clientWidth={outerW}
    bind:clientHeight={outerH}
    data-testid="tap-speed-tree"
    data-replay={replayLevel}
  >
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

    <div class="box" style="height:{boxH}px; --row:{rowPx}px; --fs:{fontPx}px; --padx:{padX}px; --chip:{chipPx}px">
      <svg class="lines" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
        {#each layout.edges as e (e.id)}
          {@const replay = replayEdges.has(e.id)}
          <path
            d={e.d}
            class="edge"
            class:done={e.done && !replay}
            class:live={e.live || replay}
            vector-effect="non-scaling-stroke"
          />
          {#if replay && reducedMotion}
            <!-- Reduced motion: the travelled connector fades to accent. -->
            <path
              d={e.d}
              class="edge done fade-in"
              style="--at:{plan?.travels.find((t) => t.edgeId === e.id)?.landMs ?? 0}ms"
              vector-effect="non-scaling-stroke"
            />
          {/if}
        {/each}
      </svg>

      {#if flights.length > 0}
        <svg class="lines" viewBox="0 0 {boxW} {boxH}" aria-hidden="true">
          {#each flights as f (f.t.key)}
            {#if f.t.drawsTrail}
              <path
                d={polylineD(f.trail)}
                class="trail"
                style="stroke-dasharray:{f.trailLen}px {f.trailLen}px"
                use:drawTrail={f}
              />
            {/if}
          {/each}
        </svg>
      {/if}

      {#each layout.nodes as nd (nd.heat.id)}
        {@const h = nd.heat}
        {@const resolveAt = plan?.resolveAt[h.id]}
        {@const litAt = plan?.litAt[h.id]}
        <div
          class="card"
          class:live={h.status === "in_progress"}
          class:done={h.status === "complete"}
          class:future={h.status === "pending" && h.level > currentLevel}
          class:next={litAt !== undefined}
          class:final={!h.nextHeatId}
          style="left:{nd.x * 100}%;top:{nd.top * 100}%;width:{nd.w * 100}%;height:{nd.height * 100}%;--lit:{litAt ?? 0}ms"
          data-testid="tap-speed-tree-heat"
          data-heat-id={h.id}
          data-status={h.status}
          data-next={litAt !== undefined ? "true" : undefined}
        >
          {#each h.playerIds as pid, i (i)}
            {@const through = !!pid && h.advancingIds.includes(pid)}
            {@const landAt = plan?.landAt[`${h.id}:${i}`]}
            <div
              class="row"
              class:through
              class:out={h.status === "complete" && !!pid && !through}
              class:replay={resolveAt !== undefined}
              class:landing={landAt !== undefined && !!pid}
              style="--at:{resolveAt ?? 0}ms;--land:{landAt ?? 0}ms"
              data-testid={landAt !== undefined ? "tap-speed-tree-landing" : undefined}
              data-player-id={pid || undefined}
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
                {#if landAt !== undefined}
                  <span class="tbd ghost" aria-hidden="true">?</span>
                {/if}
              {:else}
                <span class="tbd" aria-label="To be decided">?</span>
              {/if}
            </div>
          {/each}
        </div>
      {/each}

      {#each flights as f (f.t.key)}
        <span class="chip" use:flyChip={f} data-testid="tap-speed-tree-chip" data-player-id={f.t.playerId} aria-hidden="true">
          <PlayerIcon player={state.players.get(f.t.playerId)} size={iconPx} />
        </span>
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
  .label-now { color: var(--text-primary); animation: label-lit 500ms ease-out var(--lit0) both; }
  .label-final { color: var(--tree-accent); }
  :global(.light) .label-final { color: #c2410c; }
  @keyframes label-lit {
    from { opacity: 0.45; }
    to { opacity: 1; }
  }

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
  .edge.fade-in { animation: fade-in 400ms ease-out var(--at) both; }
  .trail {
    fill: none;
    stroke: var(--tree-accent);
    stroke-width: 3;
    stroke-linejoin: round;
    stroke-linecap: round;
    stroke-dashoffset: 0;
  }

  .card {
    position: absolute;
    display: flex;
    flex-direction: column;
    justify-content: center;
    padding: calc(var(--row) * 0.3) var(--padx, 0.45em);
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

  /* V7: the next wave's heats light up once the winners have landed — the
     card brightens, an accent ring fades in, and it pings twice. */
  .card.next { animation: card-lit 500ms ease-out var(--lit) both; }
  .card.next::before {
    content: "";
    position: absolute;
    inset: -1px;
    border-radius: inherit;
    border: 2px solid var(--tree-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--tree-accent) 40%, transparent), 0 0 18px color-mix(in srgb, var(--tree-accent) 35%, transparent);
    pointer-events: none;
    animation: fade-in 500ms ease-out var(--lit) both;
  }
  .card.next::after {
    content: "";
    position: absolute;
    inset: -4px;
    border-radius: inherit;
    border: 2px solid var(--tree-accent);
    opacity: 0;
    pointer-events: none;
    animation: ping 900ms ease-out calc(var(--lit) + 250ms) 2;
  }
  @keyframes card-lit {
    from { opacity: 0.45; }
    to { opacity: 1; }
  }
  @keyframes ping {
    from { opacity: 0.85; transform: scale(0.98); }
    to { opacity: 0; transform: scale(1.08); }
  }
  @keyframes fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .row {
    position: relative;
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
  }
  /* First showing: filled slots slide in. */
  .entering .row-in { animation: slot-in 520ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both; }
  @keyframes slot-in {
    from { opacity: 0; transform: translateX(-0.8em) scale(0.94); }
    to { opacity: 1; transform: none; }
  }
  .name { position: relative; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row.through { font-weight: 800; }
  .entering .row.through .row-in { animation: slot-in 520ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both, through-glow 900ms ease-out 1; }
  @keyframes through-glow {
    0% { filter: drop-shadow(0 0 0 transparent); }
    40% { filter: drop-shadow(0 0 6px var(--tree-accent)); }
    100% { filter: drop-shadow(0 0 0 transparent); }
  }

  /* Knocked out: the row dims and a line strikes through the name. */
  .row.out .row-in { opacity: 0.5; }
  .row.out .name::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    top: 52%;
    height: 2px;
    border-radius: 2px;
    background: currentColor;
    transform-origin: left center;
  }
  /* Replay: the heat plays out at --at — the winner glows as its chip lifts
     off, the losers dim and the strike draws across. */
  .row.replay.through .row-in { animation: through-glow 900ms ease-out var(--at) 1 both; }
  .row.replay.out .row-in { animation: lose-dim 450ms ease-out var(--at) both; }
  .row.replay.out .name::after { animation: strike 380ms ease-out var(--at) both; }
  @keyframes lose-dim {
    from { opacity: 1; }
    to { opacity: 0.5; }
  }
  @keyframes strike {
    from { transform: scaleX(0); }
    to { transform: scaleX(1); }
  }

  /* Replay: a slot fills when its chip arrives (--land); until then it shows "?". */
  .row.landing .row-in { animation: land 440ms cubic-bezier(0.2, 0.9, 0.3, 1.3) var(--land) both; }
  .ghost {
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    margin-top: calc(var(--row) * -0.35);
    animation: ghost-out 160ms ease-out var(--land) both;
  }
  @keyframes land {
    from { opacity: 0; transform: scale(0.6); }
    to { opacity: 1; transform: none; }
  }
  @keyframes ghost-out {
    from { opacity: 1; }
    to { opacity: 0; }
  }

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

  /* The travelling sticker chip (positioned by WAAPI transforms). */
  .chip {
    position: absolute;
    left: 0;
    top: 0;
    z-index: 3;
    display: grid;
    place-items: center;
    width: var(--chip);
    height: var(--chip);
    margin: calc(var(--chip) / -2) 0 0 calc(var(--chip) / -2);
    border-radius: 9999px;
    background: var(--tree-accent);
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.35), 0 0 14px color-mix(in srgb, var(--tree-accent) 55%, transparent);
    opacity: 0;
    pointer-events: none;
    will-change: transform, opacity;
  }

  @media (prefers-reduced-motion: reduce) {
    .card.live::after { animation: none; opacity: 0.6; }
    .entering .row-in, .entering .row.through .row-in { animation: none; }
    .row.replay.through .row-in { animation: none; }
    .card.next::after { animation: none; }
    /* Fades only, kept long enough to read as a crossfade (the global rule
       would make them instant). */
    .row.landing .row-in { animation: fade-in 420ms ease-out var(--land) both !important; }
    .ghost { animation: ghost-out 420ms ease-out var(--land) both !important; }
    .row.replay.out .row-in { animation: lose-dim 420ms ease-out var(--at) both !important; }
    .row.replay.out .name::after { animation: fade-in 420ms ease-out var(--at) both !important; }
    .card.next { animation: card-lit 420ms ease-out var(--lit) both !important; }
    .card.next::before { animation: fade-in 420ms ease-out var(--lit) both !important; }
    .edge.fade-in { animation: fade-in 420ms ease-out var(--at) both !important; }
  }
</style>
