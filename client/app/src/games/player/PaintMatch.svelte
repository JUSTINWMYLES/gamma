<script lang="ts">
  /**
   * Paint Match — Player phone component.
   *
   * Shows five paint bucket sliders (red, yellow, blue, white, black),
   * a live colour preview, and a submit button.
   *
   * Listens for:
   *   "color_target"     — { targetRGB: [r,g,b] }
   *   "submit_confirmed" — { mixRGB: [r,g,b], distance, score }
   *   "submit_count"     — { submitted, total }
   *   "round_results"    — { rankings: [...] }
   *   "color_mix_sync"   — { mix, submitted, mixRGB } (round-state resync)
   *
   * Sends:
   *   game_input { action: "mix_update",  mix: { red, yellow, blue, white, black } }
   *   game_input { action: "mix_submit",  mix: { red, yellow, blue, white, black } }
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 4). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Paint bucket amounts (0–1) ─────────────────────────────────
  let red = 0;
  let yellow = 0;
  let blue = 0;
  let white = 0;
  let black = 0;

  // ── State ──────────────────────────────────────────────────────
  let targetRGB: [number, number, number] | null = null;
  let previewColor = "rgb(255,255,255)";
  let submitted = false;
  let submittedColor = "";
  let submitCount = 0;
  let totalPlayers = 0;
  let showResults = false;
  let myRank = 0;
  let rankings: Array<{
    playerId: string;
    mixRGB: [number, number, number];
    distance: number;
    score: number;
    rank: number;
    noPaint?: boolean;
  }> = [];
  let myResult: (typeof rankings)[number] | undefined;

  // ── Timer ──────────────────────────────────────────────────────
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval>;

  // ── Throttled mix update ───────────────────────────────────────
  let updateInterval: ReturnType<typeof setInterval> | null = null;

  /**
   * Bilinear interpolation over one RYB cube channel, normalized by the
   * chromatic shares rn/yn/bn. Lives at top level so it isn't declared
   * inside a block (svelte/no-inner-declarations).
   */
  function interp(c: number[], rn: number, yn: number, bn: number): number {
    const c00 = c[0]*(1-rn) + c[1]*rn;
    const c01 = c[4]*(1-rn) + c[5]*rn;
    const c10 = c[2]*(1-rn) + c[3]*rn;
    const c11 = c[6]*(1-rn) + c[7]*rn;
    const c0 = c00*(1-yn) + c10*yn;
    const c1 = c01*(1-yn) + c11*yn;
    return c0*(1-bn) + c1*bn;
  }

  /**
   * Simplified subtractive RYB→RGB mixing for the client-side preview.
   * This mirrors the server's mixToRGB but is inlined here to avoid
   * importing server code into the client bundle.
   */
  function localMixToRGB(r: number, y: number, b: number, w: number, k: number): string {
    const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
    const lerp = (a: number, b: number, t: number) => a + (b - a) * clamp01(t);
    r = clamp01(r); y = clamp01(y); b = clamp01(b); w = clamp01(w); k = clamp01(k);

    const chromatic = r + y + b;
    const total = chromatic + w + k;
    if (total === 0) return "rgb(255,255,255)";

    let baseR: number, baseG: number, baseB: number;

    if (chromatic === 0) {
      baseR = 255; baseG = 255; baseB = 255;
    } else {
      const rn = r / chromatic;
      const yn = y / chromatic;
      const bn = b / chromatic;

      // RYB cube corners for each RGB output channel. C8: the green corner
      // (index 6 = R0Y1B1) is 200 to match the server's RYB_CUBE_G — the
      // client preview previously used 128, diverging from the authoritative
      // server mix the player is scored against.
      const cubeR = [255, 255, 255, 255,   0, 128,   0, 0];
      const cubeG = [255,   0, 255, 128,   0,   0, 200, 0];
      const cubeB = [255,   0,   0,   0, 255, 128,   0, 0];

      const hueR = interp(cubeR, rn, yn, bn);
      const hueG = interp(cubeG, rn, yn, bn);
      const hueB = interp(cubeB, rn, yn, bn);
      const pigmentStrength = clamp01(chromatic);

      baseR = lerp(255, hueR, pigmentStrength);
      baseG = lerp(255, hueG, pigmentStrength);
      baseB = lerp(255, hueB, pigmentStrength);
    }

    const whiteWeight = chromatic + w > 0 ? w / (chromatic + w) : 0;
    const withWhiteR = lerp(baseR, 255, whiteWeight);
    const withWhiteG = lerp(baseG, 255, whiteWeight);
    const withWhiteB = lerp(baseB, 255, whiteWeight);

    const blackWeight = total > 0 ? k / total : 0;
    const fr = Math.round(Math.max(0, Math.min(255, lerp(withWhiteR, 0, blackWeight))));
    const fg = Math.round(Math.max(0, Math.min(255, lerp(withWhiteG, 0, blackWeight))));
    const fb = Math.round(Math.max(0, Math.min(255, lerp(withWhiteB, 0, blackWeight))));

    return `rgb(${fr},${fg},${fb})`;
  }

  function updatePreview() {
    previewColor = localMixToRGB(red, yellow, blue, white, black);
  }

  $: red, yellow, blue, white, black, updatePreview();

  function handleSubmit() {
    if (submitted) return;
    submitted = true;
    room.send("game_input", {
      action: "mix_submit",
      mix: { red, yellow, blue, white, black },
    });
  }

  onMount(() => {
    // M21 (theme #1): a refresh mid-round missed the one-shot `color_target`;
    // ask the server to re-send the target + our current mix.
    requestRoundState(room);

    // Timer
    timerInterval = setInterval(() => {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
    }, 200);

    // Throttled mix updates at ~10 Hz
    updateInterval = setInterval(() => {
      if (!submitted && targetRGB) {
        room.send("game_input", {
          action: "mix_update",
          mix: { red, yellow, blue, white, black },
        });
      }
    }, 100);

    // Listen for server messages
    unsubs.push(room.onMessage("color_target", (msg: { targetRGB: [number, number, number] }) => {
      targetRGB = msg.targetRGB;
      submitted = false;
      showResults = false;
      red = 0; yellow = 0; blue = 0; white = 0; black = 0;
      rankings = [];
      submittedColor = "";
    }));

    // M21 / G40-1: restore the reconnecting player's mix AND whether it was
    // already locked in (sent with the round-state sync), so a refresh
    // neither wipes their work nor lets them "submit" again.
    unsubs.push(room.onMessage("color_mix_sync", (msg: {
      mix: { red: number; yellow: number; blue: number; white: number; black: number };
      submitted?: boolean;
      mixRGB?: [number, number, number] | null;
    }) => {
      red = msg.mix.red;
      yellow = msg.mix.yellow;
      blue = msg.mix.blue;
      white = msg.mix.white;
      black = msg.mix.black;
      if (msg.submitted) {
        submitted = true;
        if (msg.mixRGB) submittedColor = `rgb(${msg.mixRGB[0]},${msg.mixRGB[1]},${msg.mixRGB[2]})`;
      }
    }));

    unsubs.push(room.onMessage("submit_confirmed", (msg: { mixRGB: [number, number, number] }) => {
      submittedColor = `rgb(${msg.mixRGB[0]},${msg.mixRGB[1]},${msg.mixRGB[2]})`;
    }));

    unsubs.push(room.onMessage("submit_count", (msg: { submitted: number; total: number }) => {
      submitCount = msg.submitted;
      totalPlayers = msg.total;
    }));

    unsubs.push(room.onMessage("round_results", (msg: { rankings: typeof rankings; targetRGB?: [number, number, number] }) => {
      rankings = msg.rankings;
      if (msg.targetRGB) targetRGB = msg.targetRGB;
      showResults = true;
      const result = rankings.find((r) => r.playerId === me?.id);
      myRank = result?.rank ?? 0;
    }));

    return () => {
      clearInterval(timerInterval);
      if (updateInterval) clearInterval(updateInterval);
    };
  });

  onDestroy(() => {
    clearInterval(timerInterval);
    if (updateInterval) clearInterval(updateInterval);
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: myResult = rankings.find((r) => r.playerId === me?.id);

  // Bucket definitions for rendering
  const buckets = [
    { key: "red",    label: "Red",    color: "#ef4444", trackColor: "#7f1d1d" },
    { key: "yellow", label: "Yellow", color: "#eab308", trackColor: "#713f12" },
    { key: "blue",   label: "Blue",   color: "#3b82f6", trackColor: "#1e3a5f" },
    { key: "white",  label: "White",  color: "#f5f5f5", trackColor: "#525252" },
    { key: "black",  label: "Black",  color: "#1f2937", trackColor: "#0f172a" },
  ];

  function getBucketValue(key: string): number {
    switch (key) {
      case "red": return red;
      case "yellow": return yellow;
      case "blue": return blue;
      case "white": return white;
      case "black": return black;
      default: return 0;
    }
  }

  function setBucketValue(key: string, value: number) {
    switch (key) {
      case "red": red = value; break;
      case "yellow": yellow = value; break;
      case "blue": blue = value; break;
      case "white": white = value; break;
      case "black": black = value; break;
    }
  }
</script>

<div class="flex-1 flex flex-col bg-app-base select-none" style="--game-accent: #f472b6; --game-accent-strong: #ec4899;" data-testid="paint-match-player">
  <!-- Top bar: timer + submit count -->
  <div class="px-4 py-2 bg-app-surface flex items-center justify-between">
      <div class="flex items-center gap-2">
      <span class="text-xs text-app-muted uppercase tracking-wider">{getRoundProgressLabel(state)}</span>
    </div>
    <div class="flex items-center gap-3">
      <span class="text-xs text-app-muted">{submitCount}/{totalPlayers} submitted</span>
      <span
        class="text-xl font-mono font-black {timeLeft < 10 ? 'text-red-400' : 'text-app-primary'}"
        data-testid="timer"
      >{Math.ceil(timeLeft)}</span>
    </div>
  </div>

  {#if showResults}
    <!-- ── Results view ─────────────────────────────────────────── -->
    <div class="flex-1 flex flex-col items-center justify-center gap-4 p-4">
      <p class="text-lg font-bold text-app-primary">
        {#if myRank === 1}
          You got the closest match!
        {:else if myRank <= 3}
          Nice try! #{myRank}
        {:else}
          You placed #{myRank}
        {/if}
      </p>

      <div class="flex gap-4 items-center">
        <div class="text-center">
          <p class="text-xs text-app-muted mb-1">Target</p>
          <div
            class="w-16 h-16 rounded-lg border-2 border-app"
            style="background:rgb({targetRGB?.[0] ?? 0},{targetRGB?.[1] ?? 0},{targetRGB?.[2] ?? 0})"
          ></div>
        </div>
        <div class="text-2xl text-app-faint">vs</div>
        <div class="text-center">
          <p class="text-xs text-app-muted mb-1">Your mix</p>
          <div
            class="w-16 h-16 rounded-lg border-2 border-app"
            style="background:{submittedColor || previewColor}"
          ></div>
        </div>
      </div>

      {#if myResult}
        <div class="text-center">
          <p class="text-3xl font-black text-amber-400">+{myResult.score}</p>
          {#if myResult.noPaint}
            <p class="text-xs text-app-muted">No paint added — a blank canvas scores nothing</p>
          {:else}
            <p class="text-xs text-app-muted">Distance: {Math.round(myResult.distance * 10) / 10}</p>
          {/if}
        </div>
      {/if}
    </div>
  {:else if !targetRGB}
    <!-- ── Waiting for target ───────────────────────────────────── -->
    <div class="flex-1 flex items-center justify-center">
      <p class="text-app-muted animate-pulse">Waiting for target colour...</p>
    </div>
  {:else}
    <!-- ── Mixing UI ────────────────────────────────────────────── -->
      <div class="flex-1 flex flex-col p-4 gap-3 overflow-y-auto">
        <!-- Colour preview -->
        <div class="flex gap-3 items-start">
          <!-- Preview swatch -->
          <div class="flex-1 flex flex-col items-center gap-1">
            <p class="text-xs text-app-muted">Your Mix</p>
            <div
              class="w-full aspect-[1.8] rounded-xl border-2 border-app transition-colors"
              style="background:{previewColor}"
              data-testid="mix-preview"
            ></div>
        </div>
      </div>

      <!-- Paint sliders -->
      <div class="flex flex-col gap-2">
        {#each buckets as bucket}
          <div class="flex items-center gap-2">
            <div
              class="w-8 h-8 rounded-full border-2 border-app flex-shrink-0"
              style="background:{bucket.color}"
            ></div>
            <input
              type="range"
              min="0"
              max="100"
              value={Math.round(getBucketValue(bucket.key) * 100)}
              on:input={(e) => setBucketValue(bucket.key, parseInt(e.currentTarget.value) / 100)}
              class="paint-slider flex-1 h-10 rounded-full appearance-none cursor-pointer"
              style="background: linear-gradient(to right, {bucket.trackColor}, {bucket.color})"
              disabled={submitted}
              data-testid="slider-{bucket.key}"
            />
            <span class="w-8 text-xs text-app-muted text-right font-mono">
              {Math.round(getBucketValue(bucket.key) * 100)}
            </span>
          </div>
        {/each}
      </div>

      <!-- Submit button -->
      {#if !submitted}
        <button
          class="btn btn-primary btn-lg btn-block mt-2"
          on:click={handleSubmit}
          data-testid="submit-button"
        >
          Submit Mix
        </button>
      {:else}
        <div class="mt-2 w-full py-3 rounded-xl text-center font-bold text-lg bg-app-surface-alt border border-app text-green-400" role="status">
          Submitted! Waiting for results...
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  /* Larger touch targets for paint sliders on mobile */
  .paint-slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: #fff;
    border: 3px solid #6366f1;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
    cursor: pointer;
    touch-action: pan-x;
  }
  .paint-slider::-moz-range-thumb {
    width: 36px;
    height: 36px;
    border-radius: 50%;
    background: #fff;
    border: 3px solid #6366f1;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
    cursor: pointer;
    touch-action: pan-x;
  }
  /* Prevent vertical touch interference */
  .paint-slider {
    touch-action: pan-x;
  }
</style>
