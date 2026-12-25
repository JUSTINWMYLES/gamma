<script lang="ts">
  /**
   * TierVoteBars — S-Tier Ranking's vote split for one item: five columns
   * (S…D) in the tier colours, each grown to its share of the top count.
   * The consensus tier(s) stay bright; the rest are dimmed. Sized by its
   * parent: it fills the parent's height, and labels follow `font-size`.
   * Bars grow with a transform (scaleY) once on mount; reduced motion makes
   * that instant via the global rule.
   */
  import { TIERS, tierVars, type Tier, type VoteCounts } from "./tierRanking";

  export let counts: VoteCounts;
  /** Tiers to highlight (the consensus); empty = highlight none. */
  export let highlight: readonly Tier[] = [];
  /** Stagger the grow animation (ms per column); 0 = all together. */
  export let stagger = 70;

  $: max = Math.max(1, ...TIERS.map((t) => counts[t] ?? 0));
</script>

<div class="tvb" role="img" aria-label={TIERS.map((t) => `${t} ${counts[t] ?? 0}`).join(", ")}>
  {#each TIERS as t, i}
    {@const n = counts[t] ?? 0}
    <div class="col" class:dim={highlight.length > 0 && !highlight.includes(t)} style={tierVars(t)}>
      <div class="well">
        <span class="bar" style="--s:{n / max};animation-delay:{i * stagger}ms"></span>
      </div>
      <span class="label">{t}<b>{n}</b></span>
    </div>
  {/each}
</div>

<style>
  .tvb {
    display: flex;
    gap: 0.35em;
    height: 100%;
    min-height: 0;
  }
  .col {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0.2em;
    transition: opacity 200ms ease;
  }
  .col.dim { opacity: 0.45; }
  .well {
    position: relative;
    flex: 1 1 auto;
    min-height: 1.6em;
    border-radius: 0.4em;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .bar {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, var(--tf), var(--tf2));
    box-shadow: inset 0 -0.18em 0 var(--te);
    transform-origin: bottom;
    transform: scaleY(var(--s));
    animation: tvb-grow 520ms cubic-bezier(0.2, 0.9, 0.3, 1.1) both;
  }
  .label {
    display: flex;
    justify-content: center;
    gap: 0.25em;
    font-weight: 800;
    font-size: 0.8em;
    line-height: 1;
    color: var(--text-muted);
  }
  .label b {
    font-weight: 900;
    color: var(--text-primary);
  }
  @keyframes tvb-grow {
    from { transform: scaleY(0); }
  }
</style>
