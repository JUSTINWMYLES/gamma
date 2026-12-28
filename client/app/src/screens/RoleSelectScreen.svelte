<script lang="ts">
  /**
   * client/app/src/screens/RoleSelectScreen.svelte
   *
   * First screen of the unified client. Users choose their role:
   *   - "Display" → joins a room as view_screen (TV/projector/laptop)
   *   - "Player"  → enters the player flow (join or host)
   *
   * 2026-12 party refresh: big tactile role tiles (players first on phones,
   * the big screen first on wide screens) and a ribbon of the game catalogue.
   * In the native app the Roadmap link (a page bundled outside the SPA, with
   * no way back on iOS) is hidden.
   */
  import { createEventDispatcher } from "svelte";
  import GammaTitle from "../components/GammaTitle.svelte";
  import GameMarquee from "../components/GameMarquee.svelte";
  import { GAME_REGISTRY } from "../../../shared/types";
  import { isNativeApp } from "../lib/native";

  const dispatch = createEventDispatcher<{
    selectViewer: void;
    selectPlayer: void;
    server: void;
  }>();

  const gameCount = GAME_REGISTRY.length;
</script>

<div class="relative z-10 flex min-h-0 flex-1 flex-col">
  <div class="fit-screen gap-[clamp(0.75rem,3vh,1.75rem)] pb-3 pt-[calc(env(safe-area-inset-top)+3.75rem)]">
    <div class="px-5 text-center animate-rise-in">
      <GammaTitle subtitle="Party games for everyone" size="lg" />
    </div>

    <div class="hide-shorter w-full max-w-3xl animate-rise-in" style="animation-delay: 60ms">
      <GameMarquee />
      <p class="sr-only">{gameCount} party games.</p>
    </div>

    <div class="flex w-full max-w-2xl flex-col gap-4 px-5">
      <p class="eyebrow text-center">How are you using this device?</p>

      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <!-- Player (first on phones) -->
        <button
          type="button"
          class="tile-btn tile-pop role-tile order-1 animate-pop-in sm:order-2"
          style="animation-delay: 120ms"
          on:click={() => dispatch("selectPlayer")}
          data-testid="role-player-btn"
        >
          <span class="tile-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="6.5" y="2.5" width="11" height="19" rx="2.5" />
              <path d="M10.5 18.5h3" />
            </svg>
          </span>
          <span class="min-w-0 flex-1">
            <span class="tile-title">I'm playing</span>
            <span class="tile-sub">This phone is my controller — join or host a room.</span>
          </span>
          <svg class="tile-chevron" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.17 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z" clip-rule="evenodd"/></svg>
        </button>

        <!-- Display / Viewer -->
        <button
          type="button"
          class="tile-btn tile-teal role-tile order-2 animate-pop-in sm:order-1"
          style="animation-delay: 180ms"
          on:click={() => dispatch("selectViewer")}
          data-testid="role-viewer-btn"
        >
          <span class="tile-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2.5" y="4" width="19" height="13" rx="2.5" />
              <path d="M8 20.5h8M12 17v3.5" />
            </svg>
          </span>
          <span class="min-w-0 flex-1">
            <span class="tile-title">Big screen</span>
            <span class="tile-sub">Show the game on a TV, laptop or tablet.</span>
          </span>
          <svg class="tile-chevron" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.17 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z" clip-rule="evenodd"/></svg>
        </button>
      </div>

      <ol class="how-it-works hide-short" aria-label="How it works">
        <li><span class="step-num">1</span>Open the TV</li>
        <li><span class="step-num">2</span>Phones join</li>
        <li><span class="step-num">3</span>Play!</li>
      </ol>
    </div>
  </div>

  <footer class="flex shrink-0 items-center justify-center gap-1 px-6 pb-[calc(env(safe-area-inset-bottom)+1rem)] text-app-faint">
    <button type="button" class="btn btn-ghost btn-sm" on:click={() => dispatch("server")} aria-label="Server settings">
      <svg viewBox="0 0 20 20" fill="currentColor" class="h-4 w-4" aria-hidden="true"><path fill-rule="evenodd" d="M7.84 1.8A1 1 0 0 1 8.82 1h2.36a1 1 0 0 1 .98.8l.28 1.4c.5.2.96.47 1.38.79l1.36-.45a1 1 0 0 1 1.18.45l1.18 2.04a1 1 0 0 1-.2 1.25l-1.08.95a6.6 6.6 0 0 1 0 1.54l1.08.95a1 1 0 0 1 .2 1.25l-1.18 2.04a1 1 0 0 1-1.18.45l-1.36-.45c-.42.32-.88.58-1.38.79l-.28 1.4a1 1 0 0 1-.98.8H8.82a1 1 0 0 1-.98-.8l-.28-1.4a6.3 6.3 0 0 1-1.38-.79l-1.36.45a1 1 0 0 1-1.18-.45L2.46 13a1 1 0 0 1 .2-1.25l1.08-.95a6.6 6.6 0 0 1 0-1.54l-1.08-.95A1 1 0 0 1 2.46 7l1.18-2.04a1 1 0 0 1 1.18-.45l1.36.45c.42-.32.88-.58 1.38-.79l.28-1.4ZM10 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" clip-rule="evenodd"/></svg>
      Server
    </button>
    {#if !isNativeApp}
      <span aria-hidden="true" class="text-app-dim">·</span>
      <a href="/roadmap.html" class="btn btn-ghost btn-sm" aria-label="View roadmap">Roadmap</a>
    {/if}
    <span aria-hidden="true" class="text-app-dim">·</span>
    <a href="https://github.com/JUSTINWMYLES/gamma" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm" aria-label="View source on GitHub">
      <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/>
      </svg>
    </a>
  </footer>
</div>

<style>
  @media (min-width: 640px) {
    .role-tile {
      flex-direction: column;
      align-items: flex-start;
      min-height: 14rem;
      padding: 1.6rem;
    }
    .role-tile :global(.tile-chevron) { align-self: flex-end; margin-top: auto; }
  }

  .how-it-works {
    display: flex;
    justify-content: center;
    flex-wrap: wrap;
    gap: 0.4rem 1rem;
    margin-top: 0.35rem;
    font-size: 0.8125rem;
    font-weight: 700;
    color: var(--text-muted);
  }
  .how-it-works li { display: inline-flex; align-items: center; gap: 0.4rem; }
  .step-num {
    display: grid;
    place-items: center;
    width: 1.35rem;
    height: 1.35rem;
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 800;
    color: var(--accent-text);
    background: var(--accent-glow);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent) 40%, transparent);
  }
</style>
