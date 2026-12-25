<script context="module" lang="ts">
  /** Open modals, innermost last — only the top one reacts to Escape/Tab. */
  const modalStack: symbol[] = [];
  let modalCounter = 0;
</script>

<script lang="ts">
  /**
   * client/app/src/components/Modal.svelte
   *
   * Accessible dialog (CLI-11): role="dialog" + aria-modal, labelled by its
   * title, Escape closes, Tab is trapped inside, focus moves into the dialog
   * on open and returns to the opener on close. The backdrop is NOT a button,
   * so Enter/Space on buttons inside the dialog activate those buttons
   * instead of being swallowed by a backdrop key handler.
   */
  import { createEventDispatcher, onDestroy, onMount, tick } from "svelte";
  import { portal } from "../lib/portal";
  import { pushBackHandler } from "../lib/native";

  export let title: string;
  export let description = "";
  /** Panel width. */
  export let size: "sm" | "md" | "lg" = "sm";
  /** When false, Escape / backdrop / close button are disabled. */
  export let dismissible = true;
  export let testId: string | undefined = undefined;

  const dispatch = createEventDispatcher<{ close: void }>();
  const token = Symbol("modal");
  const id = `gamma-modal-${++modalCounter}`;
  let panel: HTMLDivElement;
  let opener: HTMLElement | null = null;

  const FOCUSABLE =
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function close(): void {
    if (dismissible) dispatch("close");
  }

  function isTop(): boolean {
    return modalStack[modalStack.length - 1] === token;
  }

  function onKeydown(event: KeyboardEvent): void {
    if (!isTop()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== "Tab" || !panel) return;
    const focusables = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => el.offsetParent !== null || el === document.activeElement,
    );
    if (focusables.length === 0) {
      event.preventDefault();
      panel.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  // Android back closes the top dialog (and never navigates the screen behind
  // a non-dismissible one).
  const releaseBack = pushBackHandler(() => {
    if (!isTop()) return false;
    close();
    return true;
  });

  onMount(async () => {
    modalStack.push(token);
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await tick();
    const preferred = panel?.querySelector<HTMLElement>("[data-autofocus]");
    const firstFocusable = panel?.querySelector<HTMLElement>(FOCUSABLE);
    (preferred ?? firstFocusable ?? panel)?.focus();
  });

  onDestroy(() => {
    releaseBack();
    const index = modalStack.indexOf(token);
    if (index !== -1) modalStack.splice(index, 1);
    if (opener && document.contains(opener)) opener.focus();
  });

  $: widthClass = size === "lg" ? "max-w-xl" : size === "md" ? "max-w-md" : "max-w-sm";
</script>

<svelte:window on:keydown={onKeydown} />

<!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
<div class="modal-backdrop" use:portal on:click|self={close} data-testid={testId ? `${testId}-backdrop` : undefined}>
  <div
    bind:this={panel}
    class={`modal-panel panel-solid ${widthClass}`}
    role="dialog"
    aria-modal="true"
    aria-labelledby={`${id}-title`}
    aria-describedby={description ? `${id}-desc` : undefined}
    tabindex="-1"
    data-testid={testId}
  >
    <div class="sheet-handle" aria-hidden="true"></div>
    <div class="flex items-start justify-between gap-3">
      <h2 id={`${id}-title`} class="text-xl font-extrabold tracking-tight text-app-primary">{title}</h2>
      {#if dismissible}
        <button type="button" class="icon-btn -mr-2 -mt-2 shrink-0" aria-label="Close" on:click={close}>
          <svg viewBox="0 0 20 20" fill="currentColor" class="h-5 w-5" aria-hidden="true">
            <path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" />
          </svg>
        </button>
      {/if}
    </div>
    {#if description}
      <p id={`${id}-desc`} class="mt-1 text-sm leading-relaxed text-app-muted">{description}</p>
    {/if}
    <div class="mt-4">
      <slot />
    </div>
    {#if $$slots.actions}
      <div class="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <slot name="actions" />
      </div>
    {/if}
  </div>
</div>

<style>
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: max(1rem, env(safe-area-inset-top)) 1rem max(1rem, env(safe-area-inset-bottom));
    background: rgba(6, 5, 12, 0.62);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    animation: modal-fade 160ms ease-out;
  }
  .modal-panel {
    width: 100%;
    max-height: calc(100dvh - 2rem);
    overflow-y: auto;
    padding: 1.25rem;
    border-radius: var(--radius-lg);
    box-shadow: 0 30px 80px -20px rgba(0, 0, 0, 0.6);
    animation: modal-pop 200ms cubic-bezier(0.2, 0.9, 0.3, 1.2);
  }
  .modal-panel:focus { outline: none; }
  .sheet-handle { display: none; }
  @keyframes modal-fade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes modal-pop { from { opacity: 0; transform: translateY(8px) scale(0.98); } to { opacity: 1; transform: none; } }

  /* Phones: a bottom sheet — thumb-reachable actions, slides up like a
   * native sheet, clears the home indicator. */
  @media (max-width: 639px) {
    .modal-backdrop {
      align-items: flex-end;
      padding: max(1rem, env(safe-area-inset-top)) 0 0;
    }
    .modal-panel {
      max-width: none;
      max-height: calc(100dvh - max(1rem, env(safe-area-inset-top)));
      padding: 0.6rem 1.25rem calc(env(safe-area-inset-bottom) + 1.25rem);
      border-radius: var(--radius-xl) var(--radius-xl) 0 0;
      border-bottom: none;
      animation: sheet-up 280ms cubic-bezier(0.2, 0.9, 0.25, 1);
    }
    .sheet-handle {
      display: block;
      width: 2.75rem;
      height: 0.3rem;
      margin: 0 auto 0.9rem;
      border-radius: 9999px;
      background: var(--text-dim);
      opacity: 0.45;
    }
  }
  @keyframes sheet-up { from { transform: translateY(100%); } to { transform: none; } }
</style>
