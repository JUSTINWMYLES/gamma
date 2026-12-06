<script lang="ts">
  /** Renders the toast stack (stores/toast.ts) in a polite live region. */
  import { fly } from "svelte/transition";
  import { toasts, dismissToast } from "../stores/toast";
</script>

<div class="toast-region" role="status" aria-live="polite" aria-atomic="false">
  {#each $toasts as toast (toast.id)}
    <div class={`toast panel-solid toast-${toast.tone}`} transition:fly={{ y: 16, duration: 180 }}>
      <span class="toast-dot" aria-hidden="true"></span>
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
    padding: 0.5rem 0.5rem 0.5rem 0.9rem;
    border-radius: var(--radius-md);
    box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.55);
  }
  .toast-dot {
    flex: none;
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 999px;
    background: var(--accent);
  }
  .toast-error .toast-dot { background: #f05b6b; }
  .toast-success .toast-dot { background: #2fbf8f; }
</style>
