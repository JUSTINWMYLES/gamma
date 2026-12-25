<script lang="ts">
  /**
   * "Please update Gamma" (LAUNCH-04). Shown when the server's
   * MIN_CLIENT_VERSION is newer than this build — at start-up, or when a
   * join is refused with 4013. In the app the button opens this platform's
   * store page; the web build is always current, so a web player reloads.
   * Never shown on a TV/display: the server does not version-check those.
   */
  import { createEventDispatcher } from "svelte";
  import StatusPanel from "../components/StatusPanel.svelte";
  import { storeName, type ClientUpdatePrompt } from "../lib/clientUpdate";

  export let prompt: ClientUpdatePrompt;
  /** Reload the page (web). A prop so tests can watch it. */
  export let reload: () => void = () => window.location.reload();

  const dispatch = createEventDispatcher<{ dismiss: void }>();

  $: isWeb = prompt.platform === "web";
  $: store = storeName(prompt.platform);
  $: versions = prompt.minVersion
    ? ` You have v${prompt.currentVersion || "?"}; this server needs v${prompt.minVersion} or newer.`
    : "";
  $: message = isWeb
    ? "A newer version of Gamma is out. Reload the page to get it, then join again."
    : `This version of Gamma is too old to play on this server. Update it from ${store} to keep playing.${versions}`;
</script>

<StatusPanel tone="info" title="Please update Gamma" {message} testId="update-required-panel">
  {#if !isWeb && !prompt.storeUrl}
    <p class="mt-3 text-sm text-app-muted" data-testid="update-store-hint">
      Open {store}, search for Gamma and tap Update.
    </p>
  {/if}
  <svelte:fragment slot="actions">
    {#if isWeb}
      <button type="button" class="btn btn-primary" on:click={() => reload()} data-testid="update-reload-btn">Reload</button>
    {:else if prompt.storeUrl}
      <a
        class="btn btn-primary"
        href={prompt.storeUrl}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="update-store-btn"
      >{prompt.platform === "ios" ? "Update on the App Store" : "Update on Google Play"}</a>
    {/if}
    <button type="button" class="btn btn-secondary" on:click={() => dispatch("dismiss")} data-testid="update-dismiss-btn">Not now</button>
  </svelte:fragment>
</StatusPanel>
