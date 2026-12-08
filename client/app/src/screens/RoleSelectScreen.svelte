<script lang="ts">
  /**
   * client/app/src/screens/RoleSelectScreen.svelte
   *
   * First screen of the unified client. Users choose their role:
   *   - "Display" → joins a room as view_screen (TV/projector/laptop)
   *   - "Player"  → enters the player flow (join or host)
   *
   * 2026 refresh: token-driven styling (no hard-coded theme colors), SVG
   * icons, Player listed first on phones (the common case), Display first on
   * wide screens.
   */
  import { createEventDispatcher } from "svelte";
  import GammaTitle from "../components/GammaTitle.svelte";
  import { GAME_REGISTRY } from "../../../shared/types";

  const dispatch = createEventDispatcher<{
    selectViewer: void;
    selectPlayer: void;
    server: void;
  }>();

  const gameCount = GAME_REGISTRY.length;
</script>

<div class="relative z-10 flex-1 flex flex-col min-h-[100dvh]">
  <div class="flex-1 flex flex-col items-center justify-center gap-10 px-6 pt-20 pb-10">
    <div class="text-center animate-rise-in">
      <GammaTitle subtitle="Party games for everyone" size="lg" />
    </div>

    <div class="w-full max-w-2xl flex flex-col items-center gap-5">
      <p class="eyebrow">How are you using this device?</p>

      <div class="w-full grid grid-cols-1 sm:grid-cols-2 gap-4">
        <!-- Player (first on phones) -->
        <button
          type="button"
          class="role-card panel group order-1 sm:order-2 animate-rise-in"
          style="animation-delay: 80ms"
          on:click={() => dispatch("selectPlayer")}
          data-testid="role-player-btn"
        >
          <span class="role-icon role-icon-player" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="6.5" y="2.5" width="11" height="19" rx="2.5" />
              <path d="M10.5 18.5h3" />
            </svg>
          </span>
          <span class="flex-1 min-w-0 text-left">
            <span class="block text-xl font-extrabold tracking-tight text-app-primary">Player</span>
            <span class="block mt-1 text-sm leading-snug text-app-muted">Use this phone as your controller — join or host a room.</span>
          </span>
          <span class="role-chevron" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.17 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z" clip-rule="evenodd"/></svg>
          </span>
        </button>

        <!-- Display / Viewer -->
        <button
          type="button"
          class="role-card panel group order-2 sm:order-1 animate-rise-in"
          style="animation-delay: 140ms"
          on:click={() => dispatch("selectViewer")}
          data-testid="role-viewer-btn"
        >
          <span class="role-icon role-icon-display" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2.5" y="4" width="19" height="13" rx="2.5" />
              <path d="M8 20.5h8M12 17v3.5" />
            </svg>
          </span>
          <span class="flex-1 min-w-0 text-left">
            <span class="block text-xl font-extrabold tracking-tight text-app-primary">Display</span>
            <span class="block mt-1 text-sm leading-snug text-app-muted">The shared screen everyone watches — TV, laptop or projector.</span>
          </span>
          <span class="role-chevron" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.17 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z" clip-rule="evenodd"/></svg>
          </span>
        </button>
      </div>

      <div class="flex flex-wrap justify-center gap-2 pt-2">
        <span class="chip">Phones are controllers</span>
        <span class="chip">One shared screen</span>
        <span class="chip chip-accent">{gameCount} party games</span>
      </div>
    </div>
  </div>

  <footer class="flex items-center justify-center gap-1 px-6 pb-[calc(env(safe-area-inset-bottom)+1.25rem)] text-app-faint">
    <button
      type="button"
      class="btn btn-ghost btn-sm"
      on:click={() => dispatch("server")}
      aria-label="Server settings"
    >Server</button>
    <span aria-hidden="true" class="text-app-dim">·</span>
    <a href="/roadmap.html" class="btn btn-ghost btn-sm" aria-label="View roadmap">Roadmap</a>
    <span aria-hidden="true" class="text-app-dim">·</span>
    <a href="https://github.com/JUSTINWMYLES/gamma" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm" aria-label="View source on GitHub">
      <svg class="w-5 h-5" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/>
      </svg>
    </a>
  </footer>
</div>

<style>
  .role-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1.25rem 1.25rem;
    min-height: 6.5rem;
    text-align: left;
    cursor: pointer;
    transition: transform 160ms ease, border-color 160ms ease, box-shadow 200ms ease;
  }
  .role-card:hover {
    border-color: var(--border-accent);
    box-shadow: var(--shadow-panel), 0 18px 44px -22px var(--accent-glow-strong);
  }
  .role-card:active { transform: scale(0.98); }
  .role-card:focus-visible { outline: none; box-shadow: var(--ring-focus); }

  @media (min-width: 640px) {
    .role-card {
      flex-direction: column;
      align-items: flex-start;
      padding: 1.75rem;
      min-height: 15rem;
    }
    .role-card .role-chevron { align-self: flex-end; margin-top: auto; }
  }

  .role-icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 3.5rem;
    height: 3.5rem;
    border-radius: 1rem;
    color: #ffffff;
  }
  .role-icon svg { width: 1.75rem; height: 1.75rem; }
  .role-icon-player {
    background: linear-gradient(135deg, #7c5cff, #b05cff);
    box-shadow: 0 10px 24px -10px rgba(124, 92, 255, 0.8);
  }
  .role-icon-display {
    background: linear-gradient(135deg, #3cc8b8, #3b82f6);
    box-shadow: 0 10px 24px -10px rgba(60, 200, 184, 0.7);
  }

  .role-chevron {
    flex: none;
    width: 1.5rem;
    height: 1.5rem;
    color: var(--text-faint);
    transition: transform 160ms ease, color 160ms ease;
  }
  .role-card:hover .role-chevron { transform: translateX(3px); color: var(--accent-text); }
</style>
