<script lang="ts">
  /** Renders the toast stack (stores/toast.ts) in a polite live region. */
  import { fly } from "svelte/transition";
  import { toasts, dismissToast } from "../stores/toast";
</script>

<div class="toast-region" role="status" aria-live="polite" aria-atomic="false">
  {#each $toasts as toast (toast.id)}
    <div class={`toast panel-solid toast-${toast.tone}`} transition:fly={{ y: 16, duration: 180 }}>
      <span class="toast-icon" aria-hidden="true">
        {#if toast.tone === "success"}
          <svg viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M16.7 5.3a1 1 0 0 1 0 1.4l-7.5 7.5a1 1 0 0 1-1.4 0L3.3 9.7a1 1 0 1 1 1.4-1.4l3.8 3.8 6.8-6.8a1 1 0 0 1 1.4 0Z" clip-rule="evenodd"/></svg>
        {:else if toast.tone === "error"}
          <svg viewBox="0 0 20 20" fill="currentColor"><path fill-rule="evenodd" d="M10 2a1.2 1.2 0 0 1 1.2 1.2v7.6a1.2 1.2 0 1 1-2.4 0V3.2A1.2 1.2 0 0 1 10 2Zm0 12.6a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z" clip-rule="evenodd"/></svg>
        {:else}
          <svg viewBox="0 0 20 20" fill="currentColor"><path d="M10 7.2a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8Zm-1.2 2a1.2 1.2 0 1 1 2.4 0v6.2a1.2 1.2 0 1 1-2.4 0V9.2Z"/></svg>
        {/if}
      </span>
      <p class="flex-1 text-sm font-semibold leading-snug text-app-primary">{toast.message}</p>
      <button type="button" class="icon-btn icon-btn-sm" aria-label="Dismiss" on:click={() => dismissToast(toast.id)}>
        <svg viewBox="0 0 20 20" fill="currentColor" class="h-4 w-4" aria-hidden="true"><path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" /></svg>
      </button>
    </div>
  {/each}
</div>

<style>
  .toast-region {
    position: fixed;
    left: 50%;
    bottom: calc(env(safe-area-inset-bottom) + 1rem);
    transform: translateX(-50%);
    z-index: 120;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    width: min(28rem, calc(100vw - 2rem));
    pointer-events: none;
  }
  .toast {
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.45rem 0.45rem 0.45rem 0.55rem;
    border-radius: 9999px;
    box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.55);
  }
  .toast-icon {
    flex: none;
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    border-radius: 9999px;
    color: #ffffff;
    background: var(--accent);
  }
  .toast-icon :global(svg) { width: 1.05rem; height: 1.05rem; }
  .toast-error .toast-icon { background: #e5485a; }
  .toast-success .toast-icon { background: #1fae7a; }
</style>
