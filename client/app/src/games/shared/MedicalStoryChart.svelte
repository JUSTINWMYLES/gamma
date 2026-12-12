<script lang="ts">
  /**
   * MedicalStoryChart — the patient's chart: the story so far, one line per
   * revealed phase, built from each phase's winning ("canon") entry
   * (review M1 / V1). Players' words are highlighted in the game accent; the
   * cast's names are bold.
   *
   * Variants:
   *   card     phone, during play: collapsed to the latest line (2 lines),
   *            a chevron expands the whole chart
   *   sidebar  TV left column: every phase, unrevealed ones as placeholders
   *   recap    the round's payoff (TV and phone): a clipboard whose lines
   *            stamp in one by one (`revealed`), the author's sticker at the
   *            end of each line
   */
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import MedicalStoryGlyph from "./MedicalStoryGlyph.svelte";
  import { PHASE_META, ALL_PHASES, type GamePhase, type StoryLine } from "./medicalStory";
  import type { PlayerState } from "../../../../shared/types";

  export let lines: StoryLine[];
  export let variant: "card" | "sidebar" | "recap" = "card";
  /** The round's phases (sidebar placeholders, recap order). */
  export let phases: readonly GamePhase[] = ALL_PHASES;
  /** Recap: how many lines have stamped in so far. */
  export let revealed = Number.POSITIVE_INFINITY;
  export let playerOf: (id: string) => PlayerState | undefined = () => undefined;
  /** Recap heading: the patient's name. */
  export let patientName: string | null = null;
  /** TV sizing for the recap. */
  export let tv = false;

  let expanded = false;

  $: byPhase = new Map(lines.map((line) => [line.phase, line]));
  $: latest = lines[lines.length - 1] ?? null;
  $: cardLines = expanded ? lines : latest ? [latest] : [];
</script>

{#if variant === "card"}
  {#if lines.length > 0}
    <section class="ms-chart-card panel" data-testid="ms-story-card" aria-label="The story so far">
      <div class="flex items-center gap-2">
        <Icon name="mark-medical-story" size="1.1rem" />
        <p class="eyebrow flex-1">The story so far</p>
        {#if lines.length > 1}
          <button
            type="button"
            class="ms-expand"
            aria-expanded={expanded}
            aria-label={expanded ? "Show the latest line only" : "Show the whole story"}
            on:click={() => (expanded = !expanded)}
            data-testid="ms-story-toggle"
          >
            <span class="text-xs font-semibold text-app-muted">{expanded ? "Less" : `All ${lines.length}`}</span>
            <svg class="chev" class:open={expanded} viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
          </button>
        {/if}
      </div>
      <ol class="mt-1.5 space-y-1.5">
        {#each cardLines as line (line.phase)}
          <li class="ms-line text-sm leading-snug text-app-secondary" class:clamp={!expanded}>
            {#each line.segments as seg}{#if seg.kind === "fill"}<span class="ms-fill">{seg.text}</span>{:else if seg.kind === "name"}<strong class="text-app-primary">{seg.text}</strong>{:else}{seg.text}{/if}{/each}
          </li>
        {/each}
      </ol>
    </section>
  {/if}
{:else if variant === "sidebar"}
  <ol class="ms-sidebar" data-testid="ms-story-sidebar">
    {#each phases as phase (phase)}
      {@const line = byPhase.get(phase)}
      <li class="ms-side-item" class:filled={Boolean(line)} data-testid="ms-story-{phase}">
        <p class="ms-side-label">
          <MedicalStoryGlyph glyph={PHASE_META[phase].glyph} size="1.15em" />
          {PHASE_META[phase].short}
        </p>
        {#if line}
          {#key line.authorId}
            <p class="ms-side-text ms-ink-in">
              {#each line.segments as seg}{#if seg.kind === "fill"}<span class="ms-fill">{seg.text}</span>{:else if seg.kind === "name"}<strong class="text-app-primary">{seg.text}</strong>{:else}{seg.text}{/if}{/each}
            </p>
          {/key}
        {:else}
          <p class="ms-side-text text-app-faint">…</p>
        {/if}
      </li>
    {/each}
  </ol>
{:else}
  <section class="ms-clipboard panel" class:tv data-testid="ms-recap-chart" aria-label="The patient's chart">
    <span class="clip" aria-hidden="true"></span>
    <header class="ms-clip-head">
      <Icon name="mark-medical-story" size={tv ? "clamp(1.6rem, 4.5vh, 2.4rem)" : "1.6rem"} />
      <div class="min-w-0">
        <p class="eyebrow">Patient chart</p>
        <p class="ms-clip-title">{patientName ? `${patientName}'s big day` : "Today's patient"}</p>
      </div>
    </header>
    <ol class="ms-clip-lines">
      {#each phases as phase, i (phase)}
        {@const line = byPhase.get(phase)}
        {@const author = line?.authorId ? playerOf(line.authorId) : undefined}
        <li class="ms-clip-line" data-testid="ms-recap-line" data-revealed={i < revealed}>
          <span class="ms-clip-glyph"><MedicalStoryGlyph glyph={PHASE_META[phase].glyph} tile size={tv ? "clamp(2rem, 5.5vh, 2.75rem)" : "2rem"} /></span>
          {#if i < revealed && line}
            <p class="ms-clip-text ms-stamp">
              {#each line.segments as seg}{#if seg.kind === "fill"}<span class="ms-fill">{seg.text}</span>{:else if seg.kind === "name"}<strong class="text-app-primary">{seg.text}</strong>{:else}{seg.text}{/if}{/each}
              {#if line.byChance}<span class="ms-chance">random pick: no votes</span>{/if}
            </p>
            {#if author}
              <span class="ms-clip-author ms-stamp" title="Written by {author.name}"><PlayerIcon player={author} size={tv ? 34 : 26} /></span>
            {/if}
          {:else}
            <p class="ms-clip-text ms-pending" aria-hidden="true"><span></span><span></span></p>
          {/if}
        </li>
      {/each}
    </ol>
  </section>
{/if}

<style>
  /* Players' words: a highlighter stroke in the game accent (legible in both themes). */
  .ms-fill {
    color: var(--text-primary);
    font-weight: 700;
    background: linear-gradient(transparent 58%, color-mix(in srgb, var(--game-accent) 34%, transparent) 58%);
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
    padding: 0 0.08em;
  }

  .ms-chart-card { padding: 0.75rem 0.9rem; border-radius: var(--radius-md); }
  .ms-line.clamp {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .ms-expand {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 44px;
    margin: -0.6rem -0.4rem -0.6rem 0;
    padding: 0 0.4rem;
    border-radius: 0.75rem;
  }
  .chev {
    width: 1.1rem;
    height: 1.1rem;
    fill: none;
    stroke: var(--text-muted);
    stroke-width: 2.4;
    stroke-linecap: round;
    stroke-linejoin: round;
    transition: transform 200ms ease;
  }
  .chev.open { transform: rotate(180deg); }

  /* ── TV sidebar ─────────────────────────────────────────────────────── */
  .ms-sidebar {
    display: flex;
    flex-direction: column;
    gap: 1.4vh;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .ms-side-item {
    padding: 1.1vh 0.8rem;
    border-radius: var(--radius-md);
    border: 1px dashed var(--border-strong);
    background: transparent;
    transition: background-color 300ms ease, border-color 300ms ease;
  }
  .ms-side-item.filled {
    border-style: solid;
    border-color: color-mix(in srgb, var(--game-accent) 45%, var(--border-default));
    background: var(--bg-surface);
  }
  .ms-side-label {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: clamp(0.66rem, 1.5vh, 0.78rem);
    font-weight: 800;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .ms-side-text {
    margin-top: 0.5vh;
    font-size: clamp(0.8rem, 2vh, 1rem);
    line-height: 1.35;
    color: var(--text-secondary);
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .ms-ink-in { animation: ms-ink 520ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }

  /* ── Recap clipboard ─────────────────────────────────────────────────── */
  .ms-clipboard {
    width: 100%;
    padding: 1.6rem 1.1rem 1.1rem;
    border-radius: var(--radius-lg);
  }
  .ms-clipboard.tv { padding: 4.5vh 2.2rem 3vh; }
  .clip {
    position: absolute;
    top: -0.7rem;
    left: 50%;
    width: 6.5rem;
    height: 1.4rem;
    border-radius: 0.6rem;
    background: linear-gradient(180deg, #c9ced8, #9aa3b2);
    border: 2px solid #6b7486;
    transform: translateX(-50%);
    box-shadow: 0 4px 10px -4px rgba(0, 0, 0, 0.5);
  }
  .ms-clip-head {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    padding-bottom: 0.75rem;
    border-bottom: 2px solid color-mix(in srgb, var(--game-accent) 40%, var(--border-default));
  }
  .ms-clip-title {
    font-family: var(--font-display);
    font-size: 1.6rem;
    line-height: 1;
    letter-spacing: 0.03em;
    color: var(--text-primary);
  }
  .tv .ms-clip-title { font-size: clamp(1.8rem, 5.5vh, 2.8rem); }
  .ms-clip-lines {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    margin: 0.9rem 0 0;
    padding: 0;
    list-style: none;
  }
  .tv .ms-clip-lines { gap: 2.2vh; margin-top: 2.4vh; }
  .ms-clip-line {
    display: flex;
    align-items: flex-start;
    gap: 0.7rem;
  }
  .ms-clip-glyph { flex: none; }
  .ms-clip-text {
    flex: 1;
    min-width: 0;
    font-size: 0.98rem;
    line-height: 1.4;
    color: var(--text-secondary);
  }
  .tv .ms-clip-text { font-size: clamp(1.1rem, 3.3vh, 1.75rem); line-height: 1.32; }
  .ms-clip-author { flex: none; margin-top: 0.1rem; }
  .ms-chance {
    display: inline-block;
    margin-left: 0.4rem;
    padding: 0.05rem 0.45rem;
    border-radius: 9999px;
    font-size: 0.7em;
    font-weight: 700;
    color: var(--text-muted);
    border: 1px solid var(--border-default);
    vertical-align: 0.15em;
  }
  .ms-pending {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    padding-top: 0.35rem;
  }
  .ms-pending span {
    display: block;
    height: 0.6rem;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
  }
  .ms-pending span:last-child { width: 62%; }
  .tv .ms-pending span { height: 1.4vh; }

  /* A rubber stamp landing: bigger and tilted, then settled. */
  .ms-stamp { animation: ms-stamp 300ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both; transform-origin: 30% 50%; }

  @keyframes ms-stamp {
    0% { opacity: 0; transform: scale(1.15) rotate(-3deg); }
    100% { opacity: 1; transform: scale(1) rotate(0deg); }
  }
  @keyframes ms-ink {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }
</style>
