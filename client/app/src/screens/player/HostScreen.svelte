<script lang="ts">
  /**
   * client/app/src/screens/player/HostScreen.svelte
   *
   * Create a room. The creator's phone becomes the host controller; failures
   * stay on this screen with the reason (CLI-24). When a Cloudflare Turnstile
   * site key is configured in runtime `/config.js`, renders a managed widget
   * and attaches its single-use token to the room creation request.
   */
  import { createEventDispatcher, onDestroy, onMount } from "svelte";
  import Icon from "../../components/Icon.svelte";
  import { theme } from "../../stores/theme";
  import {
    getTurnstileSiteKey,
    loadTurnstileApi,
    type TurnstileApi,
  } from "../../lib/turnstile";

  const dispatch = createEventDispatcher<{
    host: { name: string; turnstileToken?: string };
    back: void;
  }>();

  export let initialName: string = "";
  export let error: string = "";
  export let busy = false;
  /** Incremented by the parent after a create attempt/error so single-use tokens reset. */
  export let resetNonce = 0;

  let name = initialName;
  let localError = "";
  let lastInitialName = initialName;
  let nameInput: HTMLInputElement;

  const turnstileSiteKey = getTurnstileSiteKey();
  let turnstileContainer: HTMLDivElement | null = null;
  let turnstileApi: TurnstileApi | null = null;
  let turnstileWidgetId: string | null = null;
  let turnstileToken = "";
  let turnstileError = "";
  let destroyed = false;
  let lastResetNonce = resetNonce;
  let renderedTheme: "dark" | "light" | null = null;

  $: if (initialName !== lastInitialName) {
    lastInitialName = initialName;
    name = initialName;
  }

  $: if (resetNonce !== lastResetNonce) {
    lastResetNonce = resetNonce;
    resetTurnstileWidget();
  }

  $: if (turnstileApi && turnstileWidgetId && renderedTheme && $theme !== renderedTheme) {
    renderTurnstileWidget(turnstileApi, $theme);
  }

  function renderTurnstileWidget(api: TurnstileApi, currentTheme: "dark" | "light") {
    if (!turnstileContainer || !turnstileSiteKey || destroyed) return;
    if (turnstileWidgetId) {
      try {
        api.remove(turnstileWidgetId);
      } catch {
        // Ignore teardown errors from an already-removed widget.
      }
      turnstileWidgetId = null;
    }
    turnstileToken = "";
    turnstileError = "";
    renderedTheme = currentTheme;
    turnstileWidgetId = api.render(turnstileContainer, {
      sitekey: turnstileSiteKey,
      theme: currentTheme,
      callback: (token: string) => {
        turnstileToken = token;
        turnstileError = "";
      },
      "expired-callback": () => {
        turnstileToken = "";
        turnstileError = "Verification expired — please complete the check again.";
      },
      "error-callback": () => {
        turnstileToken = "";
        turnstileError = "Verification check failed to load — please try again.";
      },
    });
  }

  function resetTurnstileWidget() {
    turnstileToken = "";
    if (turnstileApi && turnstileWidgetId) {
      try {
        turnstileApi.reset(turnstileWidgetId);
      } catch {
        // Ignore reset errors if widget was unmounted.
      }
    }
  }

  onMount(() => {
    if (!name) nameInput?.focus();
    if (!turnstileSiteKey) return;
    void loadTurnstileApi()
      .then((api) => {
        if (destroyed) return;
        turnstileApi = api;
        renderTurnstileWidget(api, $theme);
      })
      .catch(() => {
        if (destroyed) return;
        turnstileError = "Could not load verification check — please refresh and try again.";
      });
  });

  onDestroy(() => {
    destroyed = true;
    if (turnstileApi && turnstileWidgetId) {
      try {
        turnstileApi.remove(turnstileWidgetId);
      } catch {
        // Non-critical on unmount.
      }
      turnstileWidgetId = null;
    }
  });

  function handleHost() {
    localError = "";
    if (!name.trim()) {
      localError = "Enter your name.";
      return;
    }
    if (turnstileSiteKey && !turnstileToken) {
      localError = turnstileError || "Please complete the verification check first.";
      return;
    }
    const token = turnstileToken || undefined;
    dispatch("host", { name: name.trim(), ...(token ? { turnstileToken: token } : {}) });
  }
</script>

<div class="relative z-10 fit-screen gap-[clamp(0.75rem,3vh,1.75rem)] px-5 pb-4 pt-[calc(env(safe-area-inset-top)+3.75rem)]" data-testid="host-screen">
  <form class="panel w-full max-w-sm p-6 animate-pop-in" on:submit|preventDefault={handleHost} novalidate>
    <span class="screen-badge hide-short mb-3" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14" /></svg>
    </span>
    <h1 class="display-title">Start a <span class="pop">party</span></h1>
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

    {#if turnstileSiteKey}
      <div class="mt-4 flex justify-center" bind:this={turnstileContainer} data-testid="turnstile-widget"></div>
    {/if}

    {#if localError || turnstileError || error}
      {#key localError || turnstileError || error}
        <p class="form-error mt-4 animate-shake" role="alert" data-testid="host-error">{localError || turnstileError || error}</p>
      {/key}
    {/if}

    <button
      type="submit"
      class="btn btn-primary btn-lg btn-block mt-6"
      disabled={busy || (!!turnstileSiteKey && !turnstileToken)}
      data-testid="host-btn"
    >
      {#if busy}<span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span> Creating…{:else}Create room{/if}
    </button>

    <ul class="hide-short mt-5 space-y-2.5 text-sm text-app-muted">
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
