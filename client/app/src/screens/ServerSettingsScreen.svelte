<script lang="ts">
  /**
   * client/app/src/screens/ServerSettingsScreen.svelte
   *
   * Advanced/testing server address settings (mobile-app-design §6.2).
   *
   * Default (all app-store users): the app connects to the centrally-hosted
   * server (wss://gammagames.xyz, baked in at build time). This screen lets a
   * developer or power user point the app at a different server — e.g. a
   * local laptop server for testing.
   *
   * Features:
   *   - shows the current server
   *   - custom address field (normalized per §6.2)
   *   - test-connection button (GET /health on the derived HTTP base URL)
   *   - saved presets (last N successful custom addresses)
   *   - "use default server" reset
   */
  import { onMount } from "svelte";
  import Modal from "../components/Modal.svelte";
  import {
    getServerUrl,
    setServerUrl,
    resetServerUrl,
    normalizeServerUrl,
    testServerConnection,
  } from "../../../shared/colyseusClient";
  import { getAppVersion, isNativeApp, nativePlatform } from "../lib/native";

  export let onClose: () => void;

  const PRESETS_KEY = "gamma-server-presets";
  const MAX_PRESETS = 5;
  const TEST_TIMEOUT_MS = 5000;

  let currentUrl = "";
  let addressInput = "";
  let status: "idle" | "testing" | "ok" | "fail" = "idle";
  let statusMessage = "";
  let presets: string[] = [];
  let appVersion = "";

  onMount(async () => {
    currentUrl = await getServerUrl();
    presets = loadPresets();
    appVersion = await getAppVersion();
  });

  function loadPresets(): string[] {
    try {
      return JSON.parse(localStorage.getItem(PRESETS_KEY) ?? "[]");
    } catch {
      return [];
    }
  }

  function savePreset(url: string) {
    const next = [url, ...presets.filter((p) => p !== url)].slice(0, MAX_PRESETS);
    presets = next;
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(next));
    } catch {
      // Ignore — presets are a convenience, not critical.
    }
  }

  async function testConnection(url: string): Promise<boolean> {
    status = "testing";
    statusMessage = "Testing connection…";
    const ok = await testServerConnection(url, TEST_TIMEOUT_MS);
    if (ok) {
      status = "ok";
      statusMessage = "Connected!";
      return true;
    }
    status = "fail";
    statusMessage = "Could not reach that server. Check the address and that the server is running.";
    return false;
  }

  async function applyAddress() {
    const normalized = normalizeServerUrl(addressInput);
    if (!normalized) {
      status = "fail";
      statusMessage = "Enter a server address (e.g. 192.168.1.5:2567).";
      return;
    }
    const ok = await testConnection(normalized);
    if (ok) {
      await setServerUrl(normalized);
      currentUrl = normalized;
      savePreset(normalized);
      status = "ok";
      statusMessage = "Saved. New connections will use this server.";
    }
  }

  async function usePreset(url: string) {
    addressInput = url;
    const ok = await testConnection(url);
    if (ok) {
      await setServerUrl(url);
      currentUrl = url;
      status = "ok";
      statusMessage = "Saved. New connections will use this server.";
    }
  }

  async function useDefault() {
    await resetServerUrl();
    currentUrl = await getServerUrl();
    addressInput = "";
    status = "idle";
    statusMessage = "Using the default server.";
  }
</script>

<Modal
  title="Server settings"
  description="Advanced: point this device at a different game server (for example a laptop hosting on your Wi-Fi). Most people never need this."
  size="md"
  testId="server-settings"
  on:close={onClose}
>
  <div class="rounded-xl border border-app bg-app-surface-alt px-3 py-2">
    <p class="eyebrow">Current server</p>
    <p class="truncate font-mono text-sm text-app-secondary">{currentUrl || "…"}</p>
  </div>

  <form class="mt-4" on:submit|preventDefault={applyAddress}>
    <label class="field-label" for="server-address">Custom address</label>
    <input
      id="server-address"
      bind:value={addressInput}
      placeholder="192.168.1.5:2567"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      class="field font-mono !text-sm"
      data-autofocus
    />
    <p class="mt-1 text-xs text-app-faint">
      Accepts <span class="font-mono">host:port</span>, <span class="font-mono">ws(s)://…</span>, or a bare hostname.
    </p>

    <div class="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
      <button type="submit" class="btn btn-primary" disabled={status === "testing"}>
        {#if status === "testing"}<span class="spinner !h-4 !w-4 !border-2" aria-hidden="true"></span> Testing…{:else}Save &amp; test{/if}
      </button>
      <button type="button" class="btn btn-secondary" on:click={useDefault}>Use default server</button>
    </div>
  </form>

  {#if statusMessage}
    <p
      class={status === "fail" ? "form-error mt-3" : `mt-3 text-sm font-semibold ${status === "ok" ? "text-emerald-500" : "text-app-muted"}`}
      role={status === "fail" ? "alert" : "status"}
    >{statusMessage}</p>
  {/if}

  {#if presets.length > 0}
    <div class="mt-5">
      <p class="eyebrow">Recent servers</p>
      <div class="mt-2 space-y-1.5">
        {#each presets as preset}
          <button
            type="button"
            class="btn btn-secondary btn-sm btn-block !justify-start truncate font-mono !text-xs"
            on:click={() => usePreset(preset)}
          >{preset}</button>
        {/each}
      </div>
    </div>
  {/if}

  {#if isNativeApp && appVersion}
    <p class="mt-5 text-center text-xs font-semibold text-app-faint" data-testid="app-version">
      Gamma Party for {nativePlatform === "ios" ? "iOS" : "Android"} · v{appVersion}
    </p>
  {/if}
</Modal>
