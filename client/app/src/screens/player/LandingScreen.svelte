<script lang="ts">
  /**
   * client/app/src/screens/player/LandingScreen.svelte
   *
   * Player home: this phone's saved profile, quick rejoin, and the two main
   * actions (join / create). 2026 refresh: design-system panels and buttons.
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

<div class="relative z-10 flex flex-1 flex-col">
  <div class="flex flex-1 flex-col items-center justify-center gap-6 px-6 pb-8 pt-20">
    <div class="animate-rise-in">
      <GammaTitle subtitle="Party games for your phone" size="md" />
    </div>

    {#if showProfileEditor}
      <div class="panel w-full max-w-sm p-4 animate-rise-in">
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
      <div class="w-full max-w-sm space-y-3">
        <!-- Profile card -->
        <div class="panel flex items-center gap-4 p-4 animate-rise-in" style="animation-delay: 60ms">
          <PlayerIcon player={previewPlayer} size={56} />
          <div class="min-w-0 flex-1">
            <p class="eyebrow">This phone</p>
            <p class="truncate text-lg font-extrabold text-app-primary">{savedName || "No profile yet"}</p>
            <p class="text-xs text-app-muted">{hasSavedProfile ? "Your name and drawing are reused in every room." : "Set a name and draw your icon."}</p>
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
            class="rejoin-card panel w-full p-4 text-left animate-rise-in"
            style="animation-delay: 100ms"
            on:click={() => dispatch("rejoin")}
            data-testid="landing-rejoin-btn"
          >
            <span class="chip chip-success">Quick rejoin</span>
            <span class="mt-2 block text-lg font-extrabold text-app-primary">Back to room <span class="wordmark tracking-[0.18em] text-xl">{cachedRoomCode}</span></span>
            <span class="block text-sm text-app-muted">as {savedName}</span>
          </button>
        {/if}

        <div class="grid gap-3 pt-2 animate-rise-in" style="animation-delay: 140ms">
          <button type="button" class="btn btn-primary btn-lg btn-block" on:click={() => dispatch("join")} data-testid="landing-join-btn">
            <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path fill-rule="evenodd" d="M3 10a.75.75 0 0 1 .75-.75h10.638L10.23 5.29a.75.75 0 1 1 1.04-1.08l5.5 5.25a.75.75 0 0 1 0 1.08l-5.5 5.25a.75.75 0 1 1-1.04-1.08l4.158-3.96H3.75A.75.75 0 0 1 3 10Z" clip-rule="evenodd"/></svg>
            Join a room
          </button>
          <button type="button" class="btn btn-secondary btn-lg btn-block" on:click={() => dispatch("host")} data-testid="landing-host-btn">
            <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true"><path d="M10.75 4.75a.75.75 0 0 0-1.5 0v4.5h-4.5a.75.75 0 0 0 0 1.5h4.5v4.5a.75.75 0 0 0 1.5 0v-4.5h4.5a.75.75 0 0 0 0-1.5h-4.5v-4.5Z"/></svg>
            Create a room
          </button>
        </div>
      </div>

      <p class="max-w-xs text-center text-sm leading-relaxed text-app-muted">
        Your phone is the controller. One shared screen — a TV or laptop — shows the game. Friends join with the room code.
      </p>
    {/if}
  </div>

  <footer class="flex items-center justify-center gap-1 px-6 pb-[calc(env(safe-area-inset-bottom)+1.25rem)]">
    <button type="button" class="btn btn-ghost btn-sm" on:click={() => dispatch("server")} aria-label="Server settings">Server</button>
    <span aria-hidden="true" class="text-app-dim">·</span>
    <a href="https://github.com/JUSTINWMYLES/gamma" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm" aria-label="View source on GitHub">
      <svg class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/>
      </svg>
    </a>
  </footer>
</div>

<style>
  .rejoin-card {
    display: block;
    border-color: rgba(34, 197, 94, 0.35);
    transition: border-color 160ms ease, transform 120ms ease;
  }
  .rejoin-card:hover { border-color: rgba(34, 197, 94, 0.6); }
  .rejoin-card:active { transform: scale(0.98); }
  .rejoin-card:focus-visible { outline: none; box-shadow: var(--ring-focus); }
</style>
