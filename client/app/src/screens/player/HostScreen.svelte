<script lang="ts">
  /**
   * client/app/src/screens/player/HostScreen.svelte
   *
   * Create a room. The creator's phone becomes the host controller; failures
   * stay on this screen with the reason (CLI-24).
   */
  import { createEventDispatcher, onMount } from "svelte";
  import GammaTitle from "../../components/GammaTitle.svelte";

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

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-8 px-6 pb-10 pt-20" data-testid="host-screen">
  <GammaTitle subtitle="" size="sm" />

  <form class="panel w-full max-w-sm p-6 animate-rise-in" on:submit|preventDefault={handleHost} novalidate>
    <h1 class="text-2xl font-extrabold tracking-tight text-app-primary">Create a room</h1>
    <p class="mt-1 text-sm text-app-muted">You'll host from this phone. Put the room on a TV and share the code.</p>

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
      <p class="form-error mt-4" role="alert" data-testid="host-error">{localError || error}</p>
    {/if}

    <button type="submit" class="btn btn-primary btn-lg btn-block mt-5" disabled={busy} data-testid="host-btn">
      {#if busy}<span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span> Creating…{:else}Create room{/if}
    </button>

    <ul class="mt-5 space-y-2 text-sm text-app-muted">
      <li class="flex gap-2"><span class="text-app-accent" aria-hidden="true">●</span> You pick the games and start each round.</li>
      <li class="flex gap-2"><span class="text-app-accent" aria-hidden="true">●</span> A TV or laptop shows the game for everyone.</li>
    </ul>
  </form>

  <button type="button" class="btn btn-ghost btn-sm" on:click={() => dispatch("back")}>{busy ? "Cancel" : "Back"}</button>
</div>
