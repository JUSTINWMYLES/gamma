
  /**
   * SoundReplicationWave.svelte — a clip drawn as mirrored bars, with an
   * optional playhead and a "played" tint. Used for the target clip (real
   * measured peaks), the live mic trace and a take in review. Display only;
   * animates transform only.
   */
  /** Bar heights, 0–1. */
  export let bars: readonly number[] = [];
  /** Playhead position 0–1; below 0 hides it. */
  export let progress = -1;
  /** Any CSS length. */
  export let height = "4rem";
  /** accent = the game purple, live = mic input (pink), muted = idle. */
  export let tone: "accent" | "live" | "muted" = "accent";
  /** Bars grow from the bottom instead of the centre (level traces). */
  export let fromBottom = false;
  export let testid: string | undefined = undefined;
  export let label: string | undefined = undefined;

export {};
