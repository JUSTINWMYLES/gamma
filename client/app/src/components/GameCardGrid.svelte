<script lang="ts">
  /**
   * GameCardGrid.svelte
   *
   * Themed game selection grid (2026 refresh, UI-05):
   *   - each card is an <article> with two sibling buttons (select, details)
   *     — no nested interactive elements;
   *   - availability reasons render as a badge on the art, never over the title;
   *   - readable type (≥ 12 px) and a 44 px details target (CLI-16).
   */
  import type { GameMeta, RoomState } from "../../../shared/types";
  import { GAME_REGISTRY, getGameUnavailableReason } from "../../../shared/types";
  import { createEventDispatcher } from "svelte";
  import GameCardArt from "./GameCardArt.svelte";
  import Icon from "./Icon.svelte";
  import { getGameCardTheme } from "../lib/gameCardThemes";

  export let state: RoomState;
  export let readonly = false;

  const dispatch = createEventDispatcher<{
    select: { gameId: string };
    detail: { gameId: string };
  }>();

  function handleSelect(game: GameMeta, unavailable: string | null) {
    if (readonly) {
      // Non-host: tapping a card opens the detail view.
      dispatch("detail", { gameId: game.id });
      return;
    }
    if (unavailable) {
      // Still useful: show why, and what the game is.
      dispatch("detail", { gameId: game.id });
      return;
    }
    dispatch("select", { gameId: game.id });
  }

  // CLI-27: unavailability depends on only a few state fields; recompute only
  // when those change instead of on every server patch.
  $: availabilityKey = [
    state.players.size,
    state.locationMode,
    state.activityLevel,
    state.hasSecondaryDisplay,
    state.colorBlindFilter,
    [...state.players.values()].map((p) => `${p.isConnected}${p.micPermission}${p.motionPermission}`).join(","),
  ].join("|");
  $: visibleGames = state.colorBlindFilter
    ? GAME_REGISTRY.filter((g) => !g.requiresColorVision)
    : GAME_REGISTRY;
  let unavailableById: Record<string, string | null> = {};
  $: availabilityKey, (unavailableById = Object.fromEntries(
    GAME_REGISTRY.map((g) => [g.id, getGameUnavailableReason(g, state)]),
  ));
</script>

<div class="card-grid" role="list">
  {#each visibleGames as game (game.id)}
    {@const theme = getGameCardTheme(game.id)}
    {@const unavailable = unavailableById[game.id] ?? null}
    {@const selected = state.selectedGame === game.id}
    <article
      class="card"
      class:selected
      class:unavailable={!!unavailable}
      role="listitem"
      style="--glow: {theme.glow}; --footer-bg: {theme.footerBg}; --border-color: {theme.border}; --name-color: {theme.accent}; --meta-color: {theme.meta};"
      data-testid={`game-card-${game.id}`}
    >
      <button
        type="button"
        class="card-main"
        aria-pressed={readonly ? undefined : selected}
        aria-describedby={unavailable ? `game-card-why-${game.id}` : undefined}
        on:click={() => handleSelect(game, unavailable)}
      >
        <span class="card-art" style="--art-bg: {theme.bg}; --art-bg-light: {theme.bgLight}">
          <GameCardArt gameId={game.id} accent={theme.accent} />
          {#if unavailable}
            <span class="card-badge" id={`game-card-why-${game.id}`}>{unavailable}</span>
          {:else if selected}
            <span class="card-badge card-badge-selected"><Icon name="check" mono />Selected</span>
          {/if}
        </span>
        <span class="card-footer">
          <span class="card-name">{game.label}</span>
          <span class="card-desc">{game.cardDescription}</span>
          <span class="card-meta">
            <span>{game.minPlayers}–{game.maxPlayers} players</span>
            {#if game.modes && game.modes.length > 1}
              <span class="card-tag card-tag-modes">{game.modes.length} modes</span>
            {:else if game.tags.length > 0}
              <span class="card-tag">{game.tags[0]}</span>
            {/if}
          </span>
        </span>
      </button>
      <button
        type="button"
        class="card-info-btn"
        aria-label={`About ${game.label}`}
        title="Details"
        on:click={() => dispatch("detail", { gameId: game.id })}
      >
        <svg width="16" height="16" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <circle cx="7" cy="7" r="6" stroke="currentColor" stroke-width="1.3"/>
          <line x1="7" y1="6" x2="7" y2="10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
          <circle cx="7" cy="4.2" r="0.85" fill="currentColor"/>
        </svg>
      </button>
    </article>
  {/each}
</div>

<style>
  .card-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 14px;
    max-width: 1000px;
    width: 100%;
    padding-top: 4px;
  }

  .card {
    position: relative;
    border-radius: var(--radius-lg, 16px);
    overflow: hidden;
    border: 1px solid var(--border-color);
    background: var(--footer-bg);
    transition: transform 0.25s cubic-bezier(.2,.8,.3,1.2), box-shadow 0.25s, opacity 0.2s;
  }

  .card-main {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    padding: 0;
    border: 0;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
    font: inherit;
  }
  .card-main:focus-visible { outline: none; box-shadow: inset 0 0 0 3px var(--accent); border-radius: inherit; }

  @media (hover: hover) and (pointer: fine) {
    .card:not(.unavailable):hover {
      transform: translateY(-4px);
      box-shadow: 0 14px 30px -12px var(--glow);
    }
  }
  .card:not(.unavailable):active { transform: scale(0.98); }

  .card.unavailable .card-art { filter: grayscale(0.7) brightness(0.7); }
  .card.unavailable .card-footer { opacity: 0.7; }

  .card.selected {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px var(--accent), 0 14px 30px -12px var(--accent-glow-strong);
  }

  .card-art {
    position: relative;
    background: var(--art-bg);
    display: flex;
    align-items: center;
    justify-content: center;
    height: 92px;
    overflow: hidden;
  }

  .card-badge {
    position: absolute;
    left: 8px;
    bottom: 8px;
    right: 48px;
    width: fit-content;
    max-width: calc(100% - 56px);
    padding: 3px 8px;
    border-radius: 999px;
    background: rgba(0, 0, 0, 0.72);
    color: #fff;
    font-size: 0.72rem;
    font-weight: 700;
    line-height: 1.25;
    backdrop-filter: blur(4px);
  }
  .card-badge-selected { display: inline-flex; align-items: center; gap: 4px; background: var(--accent-strong); }

  .card-info-btn {
    position: absolute;
    top: 0;
    right: 0;
    width: 44px;
    height: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    background: transparent;
    color: rgba(255, 255, 255, 0.85);
    cursor: pointer;
    z-index: 2;
  }
  .card-info-btn::before {
    content: "";
    position: absolute;
    inset: 7px;
    border-radius: 999px;
    background: rgba(0, 0, 0, 0.5);
    border: 1px solid rgba(255, 255, 255, 0.18);
    backdrop-filter: blur(4px);
    z-index: -1;
    transition: background 0.15s;
  }
  @media (hover: hover) and (pointer: fine) {
    .card-info-btn:hover::before { background: rgba(0, 0, 0, 0.72); }
  }
  .card-info-btn:focus-visible { outline: none; }
  .card-info-btn:focus-visible::before { box-shadow: 0 0 0 3px var(--accent); }

  .card-footer {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
    padding: 10px 12px 12px;
    border-top: 1px solid var(--border-color);
    background: var(--footer-bg);
  }

  .card-name {
    font-size: 0.95rem;
    font-weight: 800;
    letter-spacing: 0.01em;
    color: var(--name-color);
    line-height: 1.2;
  }

  .card-desc {
    font-size: 0.75rem;
    line-height: 1.4;
    color: var(--meta-color);
  }

  .card-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-top: auto;
    padding-top: 2px;
    font-size: 0.72rem;
    font-weight: 600;
    color: var(--meta-color);
  }

  .card-tag {
    padding: 1px 7px;
    border-radius: 99px;
    border: 1px solid currentColor;
    white-space: nowrap;
  }
  .card-tag-modes {
    border-color: var(--name-color);
    color: var(--name-color);
    font-weight: 700;
  }

  /* ── Light mode ─────────────────────────────────────────────── */
  :global(.light) .card {
    border-color: var(--border-default);
    background: #ffffff;
    box-shadow: var(--shadow-sm, 0 1px 3px rgba(22,20,31,0.08));
  }
  :global(.light) .card-footer { background: #ffffff; border-top-color: var(--border-default); }
  :global(.light) .card-art { background: var(--art-bg-light); }
  :global(.light) .card-name { color: var(--text-primary); }
  :global(.light) .card-desc,
  :global(.light) .card-meta { color: var(--text-muted); }

  @media (prefers-reduced-motion: reduce) {
    .card { transition: none; }
    .card:not(.unavailable):hover, .card:not(.unavailable):active { transform: none; }
  }
</style>
