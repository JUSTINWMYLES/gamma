<script lang="ts">
  /**
   * client/app/src/screens/player/LandingScreen.svelte
   *
   * Player home: this phone's saved profile, quick rejoin, and the two main
   * actions (join / create). 2026-12 party refresh: tactile action tiles, gradient avatar ring.
   */
  import { createEventDispatcher } from "svelte";
  import GammaTitle from "../../components/GammaTitle.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import PlayerProfileEditor from "../../components/PlayerProfileEditor.svelte";
  import { createProfilePreviewPlayer } from "../../lib/playerProfilePreview";

  export let savedName = "";
  export let savedDrawing = "";
  export let cachedRoomCode = "";

  const dispatch = createEventDispatcher<{
    join: void;
    host: void;
    rejoin: void;
    saveProfile: { name: string; drawing: string };
    server: void;
  }>();

  let showProfileEditor = false;

  $: hasSavedProfile = !!savedName.trim();
  $: canRejoin = !!savedName.trim() && !!cachedRoomCode.trim();
  $: previewPlayer = createProfilePreviewPlayer(savedName, savedDrawing);
</script>

<div class="relative z-10 flex min-h-0 flex-1 flex-col">
  <div
    class="fit-screen landing-body px-5 pb-3"
    class:compact={canRejoin && !showProfileEditor}
    class:no-scroll={!showProfileEditor}
  >
    <div class="animate-rise-in">
      <GammaTitle subtitle={canRejoin && !showProfileEditor ? "" : "Party games for your phone"} size="md" />
    </div>

    {#if showProfileEditor}
      <div class="panel w-full max-w-sm p-4 animate-pop-in">
        <PlayerProfileEditor
          name={savedName}
          drawing={savedDrawing}
          saveLabel="Save profile"
          on:save={(event) => {
            dispatch("saveProfile", event.detail);
            showProfileEditor = false;
          }}
          on:cancel={() => (showProfileEditor = false)}
        />
      </div>
    {:else}
      <div class="w-full max-w-sm" class:space-y-2.5={canRejoin} class:space-y-4={!canRejoin}>
        <!-- Profile card -->
        <div
          class="panel flex items-center animate-rise-in"
          class:gap-3={canRejoin}
          class:p-3={canRejoin}
          class:gap-4={!canRejoin}
          class:p-4={!canRejoin}
          style="animation-delay: 60ms"
        >
          <span class="avatar-ring" aria-hidden="true"><PlayerIcon player={previewPlayer} size={canRejoin ? 44 : 56} /></span>
          <div class="min-w-0 flex-1">
            <p class="eyebrow">{hasSavedProfile ? "Playing as" : "This phone"}</p>
            <p class="truncate font-extrabold tracking-tight text-app-primary" class:text-lg={canRejoin} class:text-xl={!canRejoin}>{savedName || "No profile yet"}</p>
            {#if !canRejoin}
              <p class="hide-shorter text-xs text-app-muted">{hasSavedProfile ? "Used in every room you join." : "Pick a name and draw your icon."}</p>
            {/if}
          </div>
          <button
            type="button"
            class="btn btn-secondary btn-sm shrink-0"
            on:click={() => (showProfileEditor = true)}
            data-testid="landing-edit-profile-btn"
          >{hasSavedProfile ? "Edit" : "Set up"}</button>
        </div>

        {#if canRejoin}
          <button
            type="button"
            class="tile-btn tile-surface rejoin-tile animate-pop-in"
            style="animation-delay: 100ms"
            on:click={() => dispatch("rejoin")}
            data-testid="landing-rejoin-btn"
          >
            <span class="tile-icon rejoin-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /></svg>
            </span>
            <span class="min-w-0 flex-1">
              <span class="tile-sub !mt-0 rejoin-label">Quick rejoin</span>
              <span class="tile-title rejoin-title">
                Back to <span class="wordmark tracking-[0.14em]">{cachedRoomCode}</span>
                <span class="rejoin-as">as {savedName}</span>
              </span>
            </span>
            <svg class="tile-chevron text-app-faint" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.17 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z" clip-rule="evenodd"/></svg>
          </button>
        {/if}

        <div class="grid" class:gap-2.5={canRejoin} class:gap-4={!canRejoin} class:pt-1={!canRejoin}>
          <button
            type="button"
            class="tile-btn tile-pop animate-pop-in"
            class:compact-tile={canRejoin}
            style="animation-delay: 140ms"
            on:click={() => dispatch("join")}
            data-testid="landing-join-btn"
          >
            <span class="tile-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" /><path d="m10 17 5-5-5-5" /><path d="M15 12H3" /></svg>
            </span>
            <span class="min-w-0 flex-1">
              <span class="tile-title">Join a room</span>
              <span class="tile-sub">Got a code? Jump in.</span>
            </span>
            <svg class="tile-chevron" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.17 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z" clip-rule="evenodd"/></svg>
          </button>

          <button
            type="button"
            class="tile-btn tile-surface animate-pop-in"
            class:compact-tile={canRejoin}
            style="animation-delay: 200ms"
            on:click={() => dispatch("host")}
            data-testid="landing-host-btn"
          >
            <span class="tile-icon host-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14" /></svg>
            </span>
            <span class="min-w-0 flex-1">
              <span class="tile-title">Create a room</span>
              <span class="tile-sub">Host from this phone and pick the games.</span>
            </span>
            <svg class="tile-chevron text-app-faint" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.17 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z" clip-rule="evenodd"/></svg>
          </button>
        </div>
        {#if !canRejoin}
          <p class="hide-short mx-auto max-w-xs pt-2 text-center text-sm leading-relaxed text-app-muted">
            Your phone is the controller. A TV or laptop shows the game for everyone.
          </p>
        {/if}
      </div>
    {/if}
  </div>

  <footer class="flex shrink-0 items-center justify-center gap-1 px-6 pb-[calc(env(safe-area-inset-bottom)+0.5rem)]">
    <a href="https://github.com/JUSTINWMYLES/gamma" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm" aria-label="View source on GitHub">
      <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/>
      </svg>
    </a>
  </footer>
</div>

<style>
  .landing-body {
    gap: clamp(0.75rem, 2.6vh, 1.5rem);
    padding-top: calc(env(safe-area-inset-top) + 3.5rem);
  }
  .landing-body.no-scroll {
    overflow-y: hidden;
  }
  .landing-body.compact {
    gap: clamp(0.5rem, 1.6vh, 0.9rem);
    padding-top: calc(env(safe-area-inset-top) + 2.9rem);
  }

  /* Gradient ring around the profile avatar. */
  .avatar-ring {
    flex: none;
    display: grid;
    place-items: center;
    padding: 3px;
    border-radius: 9999px;
    background: conic-gradient(from 200deg, var(--pop-teal), var(--accent), var(--pop-pink), var(--pop-yellow), var(--pop-teal));
  }
  .avatar-ring > :global(*) { box-shadow: 0 0 0 3px var(--bg-base); border-radius: 9999px; }

  .compact-tile {
    min-height: 4.15rem;
    padding: 0.7rem 0.95rem;
    gap: 0.8rem;
  }
  .compact-tile :global(.tile-icon) {
    width: 2.5rem;
    height: 2.5rem;
  }
  .compact-tile :global(.tile-icon svg) {
    width: 1.3rem;
    height: 1.3rem;
  }
  .compact-tile :global(.tile-title) {
    font-size: 1.05rem;
  }

  .rejoin-tile {
    border-color: rgba(34, 197, 94, 0.4);
    min-height: 3.6rem;
    padding: 0.6rem 0.9rem;
    gap: 0.75rem;
  }
  .rejoin-tile .rejoin-icon {
    width: 2.35rem;
    height: 2.35rem;
    background: rgba(34, 197, 94, 0.16);
    color: #22c55e;
  }
  .rejoin-tile .rejoin-icon svg {
    width: 1.2rem;
    height: 1.2rem;
  }
  .rejoin-label {
    font-size: 0.65rem !important;
    font-weight: 800 !important;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: #22c55e !important;
  }
  .rejoin-title {
    font-size: 1rem !important;
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 0.3rem;
  }
  .rejoin-as {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-muted);
  }
  :global(.light) .rejoin-tile .rejoin-icon,
  :global(.light) .rejoin-label { color: #15803d !important; }
  .host-icon { background: color-mix(in srgb, var(--pop-teal) 16%, transparent) !important; color: var(--brand-teal) !important; }
  :global(.light) .host-icon { color: #0f766e !important; }
</style>
