<script lang="ts">
  /**
   * client/app/src/screens/viewer/JoinCodeScreen.svelte
   *
   * Display (TV/laptop) entry: type the code a phone host created. Rooms are
   * always created from a phone, so the screen explains that up front.
   */
  import { createEventDispatcher } from "svelte";
  import GammaTitle from "../../components/GammaTitle.svelte";
  import { isSafeStoreUrl } from "../../lib/clientUpdate";

  export let error = "";
  export let busy = false;
  export let webViewerOnly = false;
  export let appStoreUrl: string | null = null;
  export let playStoreUrl: string | null = null;
  export let joinHintCode = "";

  const dispatch = createEventDispatcher<{ join: { roomCode: string }; back: void }>();
  let code = "";
  let localError = "";

  $: normalized = code.replace(/[^a-z0-9]/gi, "").toUpperCase();
  $: safeAppStoreUrl = isSafeStoreUrl(appStoreUrl) ? appStoreUrl : null;
  $: safePlayStoreUrl = isSafeStoreUrl(playStoreUrl) ? playStoreUrl : null;

  function submit(): void {
    localError = "";
    if (normalized.length < 4) {
      localError = "Enter the 4-character room code shown on the host's phone.";
      return;
    }
    dispatch("join", { roomCode: normalized });
  }
</script>

<div class="relative z-10 fit-screen gap-[clamp(0.75rem,2.5vh,1.5rem)] px-6 pb-4 pt-6" data-testid="viewer-join-screen">
  <div>
    <GammaTitle subtitle="Display" size="sm" />
  </div>

  <form class="panel w-full max-w-md p-6 sm:p-7 animate-rise-in" on:submit|preventDefault={submit}>
    <h1 class="text-2xl font-extrabold tracking-tight text-app-primary">Connect this screen</h1>
    <p class="mt-1.5 text-sm leading-relaxed text-app-muted">
      Everyone will watch the game here. Enter the room code from the host's phone.
    </p>

    {#if webViewerOnly && joinHintCode}
      <div class="mt-4 rounded-xl border border-app bg-app-surface-alt/80 px-3.5 py-2.5 text-sm text-app-secondary" data-testid="web-viewer-only-join-hint">
        Playing on a phone? Open the <strong>Gamma Party</strong> app to join room <strong>{joinHintCode}</strong>.
      </div>
    {/if}

    <label class="field-label mt-5" for="viewer-room-code">Room code</label>
    <input
      id="viewer-room-code"
      type="text"
      placeholder="ROOM CODE"
      maxlength="8"
      autocomplete="off"
      autocapitalize="characters"
      spellcheck="false"
      inputmode="text"
      class="field field-code"
      bind:value={code}
      disabled={busy}
      data-testid="viewer-room-code-input"
    />

    {#if localError || error}
      <p class="form-error mt-3" role="alert">{localError || error}</p>
    {/if}

    <button type="submit" class="btn btn-primary btn-lg btn-block mt-4" disabled={busy} data-testid="viewer-join-btn">
      {#if busy}<span class="spinner !h-5 !w-5 !border-2"></span> Connecting…{:else}Join as Display{/if}
    </button>

    <div class="hide-short mt-5 rounded-xl border border-app bg-app-surface-alt/60 p-3.5">
      <p class="eyebrow">{webViewerOnly ? "Play on your phone" : "No code yet?"}</p>
      {#if webViewerOnly}
        <ol class="mt-2 space-y-1.5 text-sm text-app-secondary">
          <li><span class="font-bold text-app-accent">1.</span> Open the <strong>Gamma Party</strong> app on your phone.</li>
          <li><span class="font-bold text-app-accent">2.</span> Tap <strong>Create a Room</strong> — the code appears at the top.</li>
          <li><span class="font-bold text-app-accent">3.</span> Type it here. Friends join in the app with the same code.</li>
        </ol>
        {#if safeAppStoreUrl || safePlayStoreUrl}
          <div class="mt-3.5 flex flex-wrap gap-2" data-testid="store-download-links">
            {#if safeAppStoreUrl}
              <a
                href={safeAppStoreUrl}
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-secondary btn-sm flex-1"
                data-testid="app-store-link"
              >
                App Store
              </a>
            {/if}
            {#if safePlayStoreUrl}
              <a
                href={safePlayStoreUrl}
                target="_blank"
                rel="noopener noreferrer"
                class="btn btn-secondary btn-sm flex-1"
                data-testid="play-store-link"
              >
                Google Play
              </a>
            {/if}
          </div>
        {/if}
      {:else}
        <ol class="mt-2 space-y-1.5 text-sm text-app-secondary">
          <li><span class="font-bold text-app-accent">1.</span> On a phone, open this site and choose <strong>Player</strong>.</li>
          <li><span class="font-bold text-app-accent">2.</span> Tap <strong>Create a Room</strong> — the code appears at the top.</li>
          <li><span class="font-bold text-app-accent">3.</span> Type it here. Friends join with the same code.</li>
        </ol>
      {/if}
    </div>
  </form>

  {#if !webViewerOnly}
    <button type="button" class="btn btn-ghost btn-sm" on:click={() => dispatch("back")}>Back</button>
  {/if}
</div>
