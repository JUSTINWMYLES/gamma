<script lang="ts">
  /**
   * TvSoundToggle.svelte — Local-only corner mute toggle for TV game screens.
   * Matches the `.tv-sound` switch used across Bird Flight, Tier Ranking,
   * Wanted Ad, and Grid Tap Colors. Display-only (never calls room.send).
   */
  import Icon from "../../components/Icon.svelte";

  export let soundOn = true;
  export let testid = "tv-sound";
</script>

<button
  type="button"
  class="tv-sound"
  aria-pressed={soundOn}
  aria-label={soundOn ? "Sound on (click to mute)" : "Sound off (click to unmute)"}
  title={soundOn ? "Sound on" : "Sound off"}
  on:click
  data-testid={testid}
  data-sound={soundOn ? "on" : "off"}
>
  <Icon name={soundOn ? "speaker" : "speaker-off"} size="60%" />
</button>

<style>
  .tv-sound {
    position: absolute;
    right: max(0.6vw, 6px);
    bottom: max(0.8vh, 6px);
    z-index: 45;
    display: grid;
    place-items: center;
    width: clamp(2.25rem, 4.6vh, 3rem);
    height: clamp(2.25rem, 4.6vh, 3rem);
    border-radius: 9999px;
    background: var(--bg-overlay);
    border: 1px solid var(--border-default);
    color: var(--text-muted);
    opacity: 0.55;
    transition: opacity 160ms ease, transform 120ms ease;
    cursor: pointer;
  }
  .tv-sound::after { content: ""; position: absolute; inset: -5px; }
  .tv-sound:focus-visible { opacity: 1; outline: none; box-shadow: var(--ring-focus); }
  @media (hover: hover) and (pointer: fine) {
    .tv-sound:hover { opacity: 1; }
  }
  .tv-sound:active { transform: scale(0.94); }
  .tv-sound[aria-pressed="false"] { opacity: 0.8; }
</style>
