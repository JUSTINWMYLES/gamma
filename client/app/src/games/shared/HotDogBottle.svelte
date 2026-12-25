<script lang="ts">
  /**
   * HotDogBottle.svelte — a squeezy ketchup or mustard bottle (Hot Dog Shop).
   * Upright in the bottle tray; `flipped` hangs it nozzle-down over the dog.
   * Display only: the counter moves and squishes it.
   */
  export let kind: "ketchup" | "mustard" = "ketchup";
  export let flipped = false;

  $: body = kind === "ketchup" ? "#e0231b" : "#f5c400";
  $: dark = kind === "ketchup" ? "#7d0f0a" : "#7a5c00";
  $: cap = kind === "ketchup" ? "#fff4ea" : "#e0231b";
  $: label = kind === "ketchup" ? "#fff4ea" : "#2a7a3a";
</script>

<svg viewBox="0 0 60 100" class="bottle" class:flipped aria-hidden="true">
  <!-- nozzle + cap (top when upright) -->
  <path d="M27 4 L33 4 L34.5 14 L25.5 14 Z" fill={cap} stroke={dark} stroke-width="1.8" stroke-linejoin="round" />
  <rect x="20" y="13" width="20" height="10" rx="3" fill={cap} stroke={dark} stroke-width="1.8" />
  <!-- body -->
  <path
    d="M18 24 H42 C50 30 52 40 52 52 V86 C52 93 47 97 40 97 H20 C13 97 8 93 8 86 V52 C8 40 10 30 18 24 Z"
    fill={body}
    stroke={dark}
    stroke-width="2.2"
    stroke-linejoin="round"
  />
  <path d="M15 40 C13 52 13 70 15 84" stroke="#fff" stroke-opacity="0.45" stroke-width="4" stroke-linecap="round" fill="none" />
  <!-- label -->
  <rect x="14" y="52" width="32" height="22" rx="5" fill={label} opacity="0.95" />
  {#if kind === "ketchup"}
    <path d="M30 56 C24 56 22 62 25 66 C27 69 30 70 30 70 C30 70 33 69 35 66 C38 62 36 56 30 56 Z" fill="#e0231b" />
    <path d="M30 56 L31 53 L33 54" stroke="#2a7a3a" stroke-width="1.6" fill="none" stroke-linecap="round" />
  {:else}
    <path d="M20 63 Q25 57 30 63 T40 63" stroke="#f5c400" stroke-width="3" fill="none" stroke-linecap="round" />
  {/if}
</svg>

<style>
  .bottle {
    display: block;
    width: 100%;
    height: 100%;
    overflow: visible;
  }
  .flipped {
    transform: rotate(180deg);
  }
</style>
