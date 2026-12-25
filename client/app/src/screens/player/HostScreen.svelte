<script lang="ts">
  /**
   * client/app/src/screens/player/HostScreen.svelte
   *
   * Create a room. The creator's phone becomes the host controller; failures
   * stay on this screen with the reason (CLI-24).
   */
  import { createEventDispatcher, onMount } from "svelte";
  import Icon from "../../components/Icon.svelte";

  const dispatch = createEventDispatcher<{ host: { name: string }; back: void }>();

  export let initialName: string = "";
  export let error: string = "";
  export let busy = false;

  let name = initialName;
  let localError = "";
  let lastInitialName = initialName;
  let nameInput: HTMLInputElement;

  $: if (initialName !== lastInitialName) {
    lastInitialName = initialName;
    name = initialName;
  }

  onMount(() => {
    if (!name) nameInput?.focus();
  });

  function handleHost() {
    localError = "";
    if (!name.trim()) {
      localError = "Enter your name.";
      return;
    }
    dispatch("host", { name: name.trim() });
  }
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-7 px-5 pb-10 pt-[calc(env(safe-area-inset-top)+4.5rem)]" data-testid="host-screen">
  <form class="panel w-full max-w-sm p-6 animate-pop-in" on:submit|preventDefault={handleHost} novalidate>
    <span class="screen-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14" /></svg>
    </span>
    <h1 class="display-title mt-3">Start a <span class="pop">party</span></h1>
    <p class="mt-2 text-sm text-app-muted">You'll host from this phone. Put the room on a TV and share the code.</p>

    <label class="field-label mt-5" for="host-name">Your name</label>
    <input
      id="host-name"
      bind:this={nameInput}
      type="text"
      placeholder="What should we call you?"
      maxlength="20"
      autocomplete="nickname"
      enterkeyhint="go"
      bind:value={name}
      disabled={busy}
      class="field"
      data-testid="host-name-input"
    />

    {#if localError || error}
      {#key localError || error}
        <p class="form-error mt-4 animate-shake" role="alert" data-testid="host-error">{localError || error}</p>
      {/key}
    {/if}

    <button type="submit" class="btn btn-primary btn-lg btn-block mt-6" disabled={busy} data-testid="host-btn">
      {#if busy}<span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span> Creating…{:else}Create room{/if}
    </button>

    <ul class="mt-5 space-y-2.5 text-sm text-app-muted">
      <li class="flex items-center gap-2.5"><span class="perk"><Icon name="games" /></span> You pick the games and start each round.</li>
      <li class="flex items-center gap-2.5"><span class="perk"><Icon name="tv" /></span> A TV or laptop shows the game for everyone.</li>
    </ul>
  </form>

  <button type="button" class="btn btn-ghost btn-sm" on:click={() => dispatch("back")}>{busy ? "Cancel" : "Back"}</button>
</div>

<style>
  .screen-badge {
    display: grid;
    place-items: center;
    width: 3rem;
    height: 3rem;
    border-radius: 1rem;
    color: #06231f;
    background: linear-gradient(135deg, #3cf2dc, #1fd1bd);
    box-shadow: 0 4px 0 0 #0e7f72, 0 14px 26px -12px rgba(60, 242, 220, 0.6);
  }
  .screen-badge svg { width: 1.5rem; height: 1.5rem; }
  .perk {
    flex: none;
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    border-radius: 0.7rem;
    font-size: 1.25rem;
    background: var(--bg-surface-alt);
  }
</style>
