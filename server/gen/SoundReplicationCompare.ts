
  /**
   * SoundReplicationCompare.svelte — the reveal chart: the target's loudness
   * (ghost purple bars) with the player's matched take drawn over it (pink
   * bars) on the same frames, exactly the two curves the server compared.
   *
   * The target bars rise in a 25 ms stagger when the chart mounts; the take
   * bars rise as the playhead passes them (or all at once when `progress` is
   * below 0 and `showTake` is set). Transform/opacity only.
   */
  export let target: readonly number[] = [];
  export let take: readonly number[] = [];
  /** Reveal the take bars. */
  export let showTake = true;
  /** Playhead 0–1 over the matched part; below 0 hides it. */
  export let progress = -1;
  export let height = "6rem";
  export let testid: string | undefined = undefined;

  $: n = Math.max(1, target.length);

export {};
