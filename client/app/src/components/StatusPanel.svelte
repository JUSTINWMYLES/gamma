<script lang="ts">
  /**
   * Full-area status card for connection states (connecting, reconnecting,
   * errors). Replaces the ad-hoc pulsing text blocks in App.svelte (UI-09).
   */
  export let tone: "loading" | "error" | "info" = "info";
  export let title: string;
  export let message = "";
  export let testId: string | undefined = undefined;
</script>

<div class="flex-1 flex items-center justify-center p-6" data-testid={testId}>
  <div
    class="panel w-full max-w-md p-6 text-center animate-rise-in"
    role={tone === "error" ? "alert" : "status"}
    aria-live={tone === "error" ? "assertive" : "polite"}
  >
    <div class="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-[1.35rem] status-icon status-{tone}" aria-hidden="true">
      {#if tone === "loading"}
        <span class="dots-loader"><span></span><span></span><span></span></span>
      {:else if tone === "error"}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="h-7 w-7"><path d="M12 8v5m0 3.5h.01M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.6h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/></svg>
      {:else}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" class="h-7 w-7"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/></svg>
      {/if}
    </div>
    <h2 class="text-2xl font-extrabold tracking-tight text-app-primary">{title}</h2>
    {#if message}
      <p class="mt-2 text-sm leading-relaxed text-app-muted">{message}</p>
    {/if}
    <slot />
    {#if $$slots.actions}
      <div class="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-center">
        <slot name="actions" />
      </div>
    {/if}
  </div>
</div>

<style>
  .status-icon { background: var(--bg-surface-alt); color: var(--accent-text); }
  .status-error { background: rgba(240, 91, 107, 0.14); color: #f05b6b; }
  .status-loading { background: transparent; }
</style>
