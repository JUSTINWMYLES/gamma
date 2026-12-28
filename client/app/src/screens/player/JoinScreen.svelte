<script lang="ts">
  /**
   * client/app/src/screens/player/JoinScreen.svelte
   *
   * Join a room with its code. Errors (bad code, name taken, rejoin failure)
   * render inline with the code kept so the player can just retry.
   *
   * The room code is one real <input> (keyboard, paste, autofill and e2e
   * `fill` all just work) laid over big letter tiles that mirror its value.
   */
  import { createEventDispatcher, onMount } from "svelte";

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
  // Codes are 4 characters (a rare collision fallback adds 2 more).
  $: slotCount = Math.min(6, Math.max(4, normalizedCode.length));
  $: slots = Array.from({ length: slotCount }, (_, i) => normalizedCode[i] ?? "");
  $: shownError = localError || error;
  let codeFocused = false;

  function handleCodeInput() {
    // Keep the field itself clean so the tiles and the value never disagree.
    const clean = roomCode.replace(/[^a-z0-9]/gi, "").toUpperCase().slice(0, 6);
    if (clean !== roomCode) roomCode = clean;
  }

  function handleCodeKeydown(event: KeyboardEvent) {
    // "Next" on the keyboard moves on to the name once the code is complete.
    if (event.key === "Enter" && normalizedCode.length >= 4 && !name.trim()) {
      event.preventDefault();
      nameInput?.focus();
    }
  }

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

<div class="relative z-10 fit-screen gap-[clamp(0.75rem,3vh,1.75rem)] px-5 pb-4 pt-[calc(env(safe-area-inset-top)+3.75rem)]" data-testid="join-screen">
  <form class="panel w-full max-w-sm p-6 animate-pop-in" on:submit|preventDefault={handleJoin} novalidate>
    <span class="screen-badge hide-short mb-3" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" /><path d="m10 17 5-5-5-5" /><path d="M15 12H3" /></svg>
    </span>
    <h1 class="display-title">Join a <span class="pop">room</span></h1>
    <p class="hide-shorter mt-2 text-sm text-app-muted">The code is on the TV or the host's phone.</p>

    <label class="field-label mt-6" for="join-room-code">Room code</label>
    <div class="code-box" class:is-focused={codeFocused} class:is-disabled={busy}>
      <div class="code-slots" aria-hidden="true">
        {#each slots as char, i}
          <span
            class="code-slot"
            class:filled={!!char}
            class:active={codeFocused && i === Math.min(normalizedCode.length, slotCount - 1) && normalizedCode.length < 6}
          >{#key char}<span class="code-char">{char}</span>{/key}</span>
        {/each}
      </div>
      <input
        id="join-room-code"
        bind:this={codeInput}
        type="text"
        placeholder="ABCD"
        maxlength="6"
        autocomplete="off"
        autocapitalize="characters"
        autocorrect="off"
        spellcheck="false"
        enterkeyhint="next"
        bind:value={roomCode}
        on:input={handleCodeInput}
        on:keydown={handleCodeKeydown}
        on:focus={() => (codeFocused = true)}
        on:blur={() => (codeFocused = false)}
        disabled={busy}
        class="code-input"
        data-testid="room-code-input"
      />
    </div>

    <label class="field-label mt-5" for="join-name">Your name</label>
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

    {#if shownError}
      {#key shownError}
        <p class="form-error mt-4 animate-shake" role="alert" data-testid="join-error">{shownError}</p>
      {/key}
    {/if}

    <button type="submit" class="btn btn-primary btn-lg btn-block mt-6" disabled={busy} data-testid="join-btn">
      {#if busy}<span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span> Joining…{:else}Let's go!{/if}
    </button>
  </form>

  <button type="button" class="btn btn-ghost btn-sm" on:click={() => dispatch("back")} data-testid="join-back-btn">
    {busy ? "Cancel" : "Back"}
  </button>
</div>

<style>
  .code-box {
    position: relative;
    border-radius: var(--radius-md);
  }
  .code-slots {
    display: flex;
    gap: 0.5rem;
  }
  .code-slot {
    flex: 1 1 0;
    display: grid;
    place-items: center;
    height: 4.25rem;
    border-radius: 1rem;
    background: var(--bg-surface-alt);
    border: 2px solid var(--border-default);
    box-shadow: inset 0 -3px 0 0 rgba(0, 0, 0, 0.18);
    font-family: var(--font-display);
    font-size: 2.6rem;
    line-height: 1;
    letter-spacing: 0.02em;
    color: var(--text-primary);
    transition: border-color 140ms ease, background-color 140ms ease, transform 140ms ease;
  }
  .code-slot.filled {
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border-default));
    background: color-mix(in srgb, var(--accent) 12%, var(--bg-surface-alt));
  }
  .code-slot.active {
    border-color: var(--accent);
    box-shadow: 0 0 0 4px var(--accent-glow);
  }
  .code-slot.active::after {
    content: "";
    width: 2px;
    height: 2rem;
    border-radius: 2px;
    background: var(--accent);
    animation: caret-blink 1s steps(1) infinite;
  }
  .code-slot.active:has(.code-char:not(:empty))::after { display: none; }
  .code-char { display: inline-block; animation: char-pop 220ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both; }
  .code-char:empty { display: none; }
  .code-box.is-disabled { opacity: 0.6; }

  /* The real input covers the tiles: it takes the taps, typing and paste,
   * but draws nothing itself. */
  .code-input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0.001;
    font-size: 16px; /* no iOS focus zoom */
    color: transparent;
    caret-color: transparent;
    background: transparent;
    border: 0;
    outline: none;
    letter-spacing: 3em;
    cursor: text;
  }
  .code-input::selection { background: transparent; }

  @keyframes caret-blink { 50% { opacity: 0; } }
  @keyframes char-pop {
    from { transform: scale(0.4) translateY(6px); opacity: 0; }
    to { transform: none; opacity: 1; }
  }

  .screen-badge {
    display: grid;
    place-items: center;
    width: 3rem;
    height: 3rem;
    border-radius: 1rem;
    color: #ffffff;
    background: var(--pop-gradient);
    box-shadow: 0 4px 0 0 var(--edge-primary), 0 14px 26px -12px rgba(192, 77, 255, 0.7);
  }
  .screen-badge svg { width: 1.5rem; height: 1.5rem; }
</style>
