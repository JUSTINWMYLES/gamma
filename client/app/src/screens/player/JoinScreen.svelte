<script lang="ts">
  /**
   * client/app/src/screens/player/JoinScreen.svelte
   *
   * Join a room with its code. Errors (bad code, name taken, rejoin failure)
   * render inline with the code kept so the player can just retry.
   */
  import { createEventDispatcher, onMount } from "svelte";
  import GammaTitle from "../../components/GammaTitle.svelte";

  export let error: string = "";
  export let busy = false;
  export let initialRoomCode: string = "";
  export let initialName: string = "";

  const dispatch = createEventDispatcher<{ join: { roomCode: string; name: string }; back: void }>();

  let roomCode = initialRoomCode;
  let name = initialName;
  let localError = "";
  let lastInitialRoomCode = initialRoomCode;
  let lastInitialName = initialName;
  let codeInput: HTMLInputElement;
  let nameInput: HTMLInputElement;

  $: if (initialRoomCode !== lastInitialRoomCode) {
    lastInitialRoomCode = initialRoomCode;
    roomCode = initialRoomCode;
  }

  $: if (initialName !== lastInitialName) {
    lastInitialName = initialName;
    name = initialName;
  }

  $: normalizedCode = roomCode.replace(/[^a-z0-9]/gi, "").toUpperCase();

  onMount(() => {
    // Focus whatever is still missing (code from a QR link → go to the name).
    (normalizedCode.length >= 4 ? nameInput : codeInput)?.focus();
  });

  function handleJoin() {
    localError = "";
    if (normalizedCode.length < 4 || normalizedCode.length > 6) {
      localError = "Enter the 4-character room code from the TV.";
      return;
    }
    if (!name.trim()) {
      localError = "Enter your name.";
      return;
    }
    dispatch("join", { roomCode: normalizedCode, name: name.trim() });
  }
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-8 px-6 pb-10 pt-20" data-testid="join-screen">
  <GammaTitle subtitle="" size="sm" />

  <form class="panel w-full max-w-sm p-6 animate-rise-in" on:submit|preventDefault={handleJoin} novalidate>
    <h1 class="text-2xl font-extrabold tracking-tight text-app-primary">Join a room</h1>
    <p class="mt-1 text-sm text-app-muted">The code is on the TV or the host's phone.</p>

    <label class="field-label mt-5" for="join-room-code">Room code</label>
    <input
      id="join-room-code"
      bind:this={codeInput}
      type="text"
      placeholder="ABCD"
      maxlength="6"
      autocomplete="off"
      autocapitalize="characters"
      spellcheck="false"
      bind:value={roomCode}
      disabled={busy}
      class="field field-code"
      data-testid="room-code-input"
    />

    <label class="field-label mt-4" for="join-name">Your name</label>
    <input
      id="join-name"
      bind:this={nameInput}
      type="text"
      placeholder="What should we call you?"
      maxlength="20"
      autocomplete="nickname"
      enterkeyhint="go"
      bind:value={name}
      disabled={busy}
      class="field"
      data-testid="name-input"
    />

    {#if localError || error}
      <p class="form-error mt-4" role="alert" data-testid="join-error">{localError || error}</p>
    {/if}

    <button type="submit" class="btn btn-primary btn-lg btn-block mt-5" disabled={busy} data-testid="join-btn">
      {#if busy}<span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span> Joining…{:else}Join game{/if}
    </button>
  </form>

  <button type="button" class="btn btn-ghost btn-sm" on:click={() => dispatch("back")} data-testid="join-back-btn">
    {busy ? "Cancel" : "Back"}
  </button>
</div>
