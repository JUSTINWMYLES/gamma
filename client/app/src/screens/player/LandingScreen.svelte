<script lang="ts">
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

<div class="flex-1 flex flex-col min-h-screen bg-app-base text-app-primary">
  <div class="flex-1 flex flex-col items-center justify-center gap-6 px-8 pt-16 pb-8">
    <div class="flex flex-col items-center gap-4">
      <GammaTitle subtitle="Party games for your phone" size="md" />
    </div>
    {#if showProfileEditor}
      <div class="w-full max-w-sm rounded-2xl border border-app-strong bg-app-overlay p-4 shadow-xl">
        <PlayerProfileEditor
          name={savedName}
          drawing={savedDrawing}
          saveLabel="Save Profile"
          on:save={(event) => {
            dispatch("saveProfile", event.detail);
            showProfileEditor = false;
          }}
          on:cancel={() => (showProfileEditor = false)}
        />
      </div>
    {:else}
      <div class="w-full max-w-xs rounded-2xl border border-app-strong bg-app-overlay p-4 shadow-lg shadow-black/20">
        <div class="flex items-center gap-3">
          <PlayerIcon player={previewPlayer} size={48} />
          <div class="min-w-0 flex-1">
            <p class="text-xs uppercase tracking-[0.2em] text-app-faint">This phone</p>
            <p class="truncate text-lg font-bold text-app-primary">{savedName || "Set your player profile"}</p>
            <p class="text-sm text-app-muted">Saved name and drawing will be reused automatically.</p>
          </div>
        </div>
        <button
          class="mt-4 w-full rounded-xl border border-app bg-app-surface-alt px-4 py-3 text-sm font-semibold text-app-secondary transition-colors active:bg-app-dim"
          on:click={() => (showProfileEditor = true)}
          data-testid="landing-edit-profile-btn"
        >{hasSavedProfile ? "Edit Profile" : "Set Profile"}</button>
      </div>

      {#if canRejoin}
        <button
          class="w-full max-w-xs rounded-2xl border border-emerald-500/40 bg-emerald-600/15 px-5 py-4 text-left shadow-lg shadow-emerald-900/10 transition-colors active:bg-emerald-600/25"
          on:click={() => dispatch("rejoin")}
          data-testid="landing-rejoin-btn"
        >
          <p class="text-xs uppercase tracking-[0.2em] text-emerald-300">Quick rejoin</p>
          <p class="mt-1 text-lg font-black text-app-primary">Rejoin {savedName} in {cachedRoomCode}</p>
        </button>
      {/if}
    {/if}
    {#if !showProfileEditor}
      <div class="w-full max-w-xs space-y-3 mt-4">
        <button class="w-full py-5 rounded-2xl text-xl font-black bg-indigo-600 hover:bg-indigo-500 active:scale-95 transition-all shadow-lg shadow-indigo-900/40" on:click={() => dispatch("join")} data-testid="landing-join-btn">Join a Room</button>
        <button class="w-full py-5 rounded-2xl text-xl font-black bg-app-surface-alt hover:bg-app-dim active:scale-95 transition-all border border-app" on:click={() => dispatch("host")} data-testid="landing-host-btn">Create a Room</button>
      </div>
    {/if}
    <div class="w-full max-w-xs mt-2 space-y-4 text-app-muted text-sm text-center">
      <p>Use your phone as a controller. One person hosts on a TV or laptop — everyone else joins with a 4-letter code.</p>
    </div>
  </div>
  <div class="border-t border-app-strong px-6 py-6">
    <div class="grid grid-cols-3 gap-4 text-center text-xs text-app-faint">
      <div class="space-y-1"><p class="text-2xl">📱</p><p>Phone controls</p></div>
      <div class="space-y-1"><p class="text-2xl">📺</p><p>TV display</p></div>
      <div class="space-y-1"><p class="text-2xl">🎮</p><p>Party games</p></div>
    </div>
  </div>
  <!-- Footer: Server settings + GitHub -->
  <div class="flex items-center justify-center gap-4 px-6 pb-6 text-app-dim">
    <button
      class="text-xs underline underline-offset-2 hover:text-app-primary transition-colors"
      on:click={() => dispatch("server")}
      aria-label="Server settings"
    >Server</button>
    <a href="https://github.com/JUSTINWMYLES/gamma" target="_blank" rel="noopener noreferrer" class="hover:text-app-primary transition-colors" aria-label="View source on GitHub">
      <svg class="w-5 h-5" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"/>
      </svg>
    </a>
  </div>
</div>
