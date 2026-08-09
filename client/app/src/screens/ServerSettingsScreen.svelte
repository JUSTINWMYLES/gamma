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
   *   - test-connection button (real colyseus getAvailableRooms handshake)
   *   - saved presets (last N successful custom addresses)
   *   - "use default server" reset
   */
  import { onMount } from "svelte";
  import * as Colyseus from "colyseus.js";
  import {
    getServerUrl,
    setServerUrl,
    resetServerUrl,
    normalizeServerUrl,
  } from "../../../shared/colyseusClient";

  export let onClose: () => void;

  const PRESETS_KEY = "gamma-server-presets";
  const MAX_PRESETS = 5;
  const TEST_TIMEOUT_MS = 5000;

  let currentUrl = "";
  let addressInput = "";
  let status: "idle" | "testing" | "ok" | "fail" = "idle";
  let statusMessage = "";
  let presets: string[] = [];

  onMount(async () => {
    currentUrl = await getServerUrl();
    presets = loadPresets();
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
    try {
      const client = new Colyseus.Client(url);
      await Promise.race([
        client.getAvailableRooms("gamma_room"),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), TEST_TIMEOUT_MS),
        ),
      ]);
      status = "ok";
      statusMessage = "Connected!";
      return true;
    } catch {
      status = "fail";
      statusMessage = "Could not reach that server. Check the address and that the server is running.";
      return false;
    }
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

<div class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" on:click|self={onClose}>
  <div class="w-full max-w-md rounded-2xl border border-app-strong bg-app-overlay p-5 shadow-2xl">
    <div class="flex items-center justify-between">
      <h2 class="text-lg font-bold text-app-primary">Server Settings</h2>
      <button
        class="rounded-lg px-2 py-1 text-app-faint hover:text-app-primary"
        on:click={onClose}
        aria-label="Close"
      >✕</button>
    </div>

    <p class="mt-1 text-xs text-app-muted">
      Advanced: point this device at a different game server (e.g. a laptop hosting locally). Most people never need this.
    </p>

    <div class="mt-4 rounded-xl border border-app bg-app-surface-alt px-3 py-2">
      <p class="text-[11px] uppercase tracking-[0.2em] text-app-faint">Current server</p>
      <p class="truncate font-mono text-sm text-app-secondary">{currentUrl || "…"}</p>
    </div>

    <label class="mt-4 block text-sm font-semibold text-app-secondary" for="server-address">
      Custom address
    </label>
    <input
      id="server-address"
      bind:value={addressInput}
      placeholder="192.168.1.5:2567"
      class="mt-1 w-full rounded-xl border border-app bg-app-surface-alt px-3 py-2 font-mono text-sm text-app-primary placeholder:text-app-faint focus:border-indigo-500 focus:outline-none"
    />
    <p class="mt-1 text-[11px] text-app-faint">
      Accepts <span class="font-mono">host:port</span>, <span class="font-mono">ws(s)://…</span>, or a bare hostname.
    </p>

    <div class="mt-3 flex gap-2">
      <button
        class="flex-1 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-bold text-app-primary transition-colors hover:bg-indigo-500 disabled:opacity-50"
        on:click={applyAddress}
        disabled={status === "testing"}
      >{status === "testing" ? "Testing…" : "Save & Test"}</button>
      <button
        class="flex-1 rounded-xl border border-app bg-app-surface-alt px-4 py-2 text-sm font-semibold text-app-secondary transition-colors hover:bg-app-dim"
        on:click={useDefault}
      >Use Default Server</button>
    </div>

    {#if statusMessage}
      <p class="mt-2 text-sm {status === 'fail' ? 'text-red-400' : status === 'ok' ? 'text-emerald-400' : 'text-app-muted'}">
        {statusMessage}
      </p>
    {/if}

    {#if presets.length > 0}
      <div class="mt-4">
        <p class="text-[11px] uppercase tracking-[0.2em] text-app-faint">Recent servers</p>
        <div class="mt-1 space-y-1">
          {#each presets as preset}
            <button
              class="w-full truncate rounded-lg border border-app bg-app-surface-alt px-3 py-1.5 text-left font-mono text-xs text-app-secondary transition-colors hover:bg-app-dim"
              on:click={() => usePreset(preset)}
            >{preset}</button>
          {/each}
        </div>
      </div>
    {/if}
  </div>
</div>
