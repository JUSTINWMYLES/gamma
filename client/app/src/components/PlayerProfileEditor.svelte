<script lang="ts">
  import { createEventDispatcher } from "svelte";
  import IconDesignEditor from "./IconDesignEditor.svelte";
  import {
    createEmptyIconDesign,
    DEFAULT_ICON_BG,
    parseIconDesign,
    serializeIconDesign,
    type IconDesign,
  } from "../../../shared/playerIconDesign";

  export let name = "";
  export let drawing = "";
  export let saveLabel = "Save Profile";
  export let showCancel = true;
  export let showNameField = true;

  const dispatch = createEventDispatcher<{
    save: { name: string; drawing: string };
    cancel: void;
  }>();

  function getInitialDesign(): IconDesign {
    const parsed = parseIconDesign(drawing);
    return parsed
      ? { ...parsed, text: null }
      : createEmptyIconDesign(DEFAULT_ICON_BG);
  }

  let draftName = name;
  let design: IconDesign = getInitialDesign();
  let lastNameProp = name;
  let lastDrawingProp = drawing;

  $: if (name !== lastNameProp) {
    lastNameProp = name;
    draftName = name;
  }

  $: if (drawing !== lastDrawingProp) {
    lastDrawingProp = drawing;
    design = getInitialDesign();
  }

  // C15: the previous `$: if (!showNameField) { draftName = name; }` block had
  // no "last value" guard, so it ran on every reactive tick while the name
  // field was hidden — and toggling showNameField true→false discarded an
  // in-flight typed draft. The name-prop-change guard above already adopts an
  // externally-changed `name`, so the draft now persists across visibility
  // toggles instead of being clobbered.

  $: previewName = draftName.trim() || "You";

  function saveProfile() {
    const finalDesign: IconDesign = {
      ...design,
      bgColor: design.bgColor || DEFAULT_ICON_BG,
      text: null,
    };

    dispatch("save", {
      name: draftName.trim().slice(0, 20),
      drawing: serializeIconDesign(finalDesign),
    });
  }
</script>

<div class="w-full max-w-sm mx-auto space-y-4">
  <div class="space-y-1 text-center">
    <p class="text-xs text-app-muted uppercase tracking-widest font-semibold">Player Profile</p>
    <p class="text-sm text-app-faint">Saved on this phone for faster joins and reconnects.</p>
  </div>

  {#if showNameField}
    <label class="block space-y-2">
      <span class="text-xs text-app-faint uppercase tracking-widest">Name</span>
      <input
        type="text"
        maxlength="20"
        autocomplete="name"
        bind:value={draftName}
        class="w-full bg-app-surface-alt border border-app rounded-xl px-4 py-3 text-lg focus:outline-none focus:border-indigo-500"
        placeholder="Your Name"
        data-testid="profile-name-input"
      />
    </label>
  {/if}

  <IconDesignEditor bind:design previewName={previewName} previewSize={96} />

  <div class={`grid gap-2 ${showCancel ? 'grid-cols-2' : 'grid-cols-1'}`}>
    {#if showCancel}
      <button
        class="py-3 rounded-xl text-sm font-semibold bg-app-surface-alt text-app-secondary active:bg-app-dim transition-colors"
        on:click={() => dispatch("cancel")}
      >Cancel</button>
    {/if}
    <button
      class="py-3 rounded-xl text-sm font-bold bg-indigo-600 text-app-primary active:bg-indigo-500 transition-colors active:scale-[0.98]"
      on:click={saveProfile}
      data-testid="profile-save-btn"
    >{saveLabel}</button>
  </div>
</div>
