<script lang="ts">
  /**
   * Paint Match — Player phone component.
   *
   * Five paint sliders (red, yellow, blue, white, black), a live "paint pot"
   * preview that drops paint in and squashes as you mix, and a Submit button.
   * The mixing maths is shared with the server (games/shared/paintMix.ts), so
   * the pot shows exactly the colour that is scored. When no TV is connected
   * the target is shown here too, so a dropped display doesn't stop the round.
   *
   * Listens for:
   *   "color_target"     — { roundId, targetRGB: [r,g,b], endsInMs }
   *   "submit_confirmed" — { mixRGB: [r,g,b], distance, score, noPaint? }
   *   "submit_count"     — { submitted, total, submittedIds, playerIds }
   *   "round_results"    — { roundId, targetRGB, rankings: [...] }
   *   "color_mix_sync"   — { mix, submitted, mixRGB } (round-state resync)
   *
   * Sends:
   *   game_input { action: "mix_update", mix } — only when the mix changed
   *   game_input { action: "mix_submit", mix }
   *
   * The mix is also kept on this phone (lib/drafts.ts, this round only), so
   * slider moves sent into a dead socket before a reconnect are not lost: the
   * replayed `color_target` puts the copy back and `color_mix_sync` prefers it
   * to the server's mix unless the server says the mix is locked in.
   */
  import { onMount, onDestroy } from "svelte";
  import { tweened } from "svelte/motion";
  import { cubicOut } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import { impactHaptic, selectionHaptic, successHaptic, vibrate, warningHaptic } from "../../lib/haptics";
  import {
    installPaintAudioUnlock,
    paintSoundEnabled,
    playPaintClear,
    playPaintLock,
    playPaintPlop,
    setPaintSoundEnabled,
    unlockPaintAudio,
  } from "../shared/paintMatchFx";
  import { isNativeApp } from "../../lib/native";
  import { isRecord, openDrafts, roundKey } from "../../lib/drafts";
  import { BUCKETS, EMPTY_MIX, isEmptyMix, matchPercent, mixToRGB, rgbCss } from "../shared/paintMix";
  import type { BucketKey, PaintMix, RGB } from "../shared/paintMix";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  const draftRound = roundKey(state);
  const drafts = openDrafts(() => ({ roomCode: state?.roomCode, player: me?.name, game: "paint_match", round: draftRound }));

  function isPaintMix(value: unknown): value is PaintMix {
    return isRecord(value) && BUCKETS.every((b) => {
      const amount = value[b.key];
      return typeof amount === "number" && amount >= 0 && amount <= 1;
    });
  }

  interface Ranking {
    playerId: string;
    /** Sent with each ranking, so a player who dropped out keeps their name. */
    playerName?: string;
    mixRGB: RGB;
    distance: number;
    score: number;
    rank: number;
    noPaint?: boolean;
  }

  // ── Mix + round state ─────────────────────────────────────────
  let mix: PaintMix = { ...EMPTY_MIX };
  let targetRGB: RGB | null = null;
  let submitted = false;
  let submittedRGB: RGB | null = null;
  let submitCount = 0;
  let totalPlayers = 0;
  let showResults = false;
  let rankings: Ranking[] = [];

  $: previewRGB = mixToRGB(mix);
  $: mixIsEmpty = isEmptyMix(mix);
  /** P5: the target lives on the TV; show it here whenever no TV is connected. */
  $: tvMissing = !state.viewScreenConnected;

  // ── Timer (P12: counts down on this device's clock) ──────────
  /** Local epoch ms when mixing ends (from the server's relative endsInMs). */
  let deadline = 0;
  let timeLeft = 0;
  let warned = false;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  function refreshTimer() {
    if (deadline > 0) {
      timeLeft = Math.max(0, (deadline - Date.now()) / 1000);
    } else {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
    }
    if (!warned && !submitted && !showResults && targetRGB && timeLeft > 0 && timeLeft <= 10) {
      warned = true;
      warningHaptic();
    }
  }

  // ── P10: send the mix only when it changed ───────────────────
  let updateInterval: ReturnType<typeof setInterval> | null = null;
  let lastSentKey = "";
  const mixKey = (m: PaintMix) => `${m.red},${m.yellow},${m.blue},${m.white},${m.black}`;

  function flushMixUpdate() {
    if (submitted || showResults || !targetRGB) return;
    const key = mixKey(mix);
    if (key === lastSentKey) return;
    lastSentKey = key;
    room.send("game_input", { action: "mix_update", mix: { ...mix } });
  }

  $: if (targetRGB && !submitted && !showResults) drafts.save("mix", isEmptyMix(mix) ? null : mix);

  // ── Tactile mixing: drops, squash, haptics ───────────────────
  let reducedMotion = false;
  let potEl: HTMLDivElement | null = null;
  let lastSquashAt = 0;
  let lastNotchAt = 0;
  const lastDropAt: Record<BucketKey, number> = { red: 0, yellow: 0, blue: 0, white: 0, black: 0 };
  let drops: Array<{ id: number; color: string; x: number }> = [];
  let dropSeq = 0;
  const dropTimers = new Set<ReturnType<typeof setTimeout>>();

  function squash() {
    const now = Date.now();
    if (reducedMotion || !potEl || now - lastSquashAt < 160 || typeof potEl.animate !== "function") return;
    lastSquashAt = now;
    potEl.animate(
      [
        { transform: "scale(1, 1)" },
        { transform: "scale(1.025, 0.94)" },
        { transform: "scale(0.99, 1.02)" },
        { transform: "scale(1, 1)" },
      ],
      { duration: 220, easing: "ease-out" },
    );
  }

  function notchTick() {
    const now = Date.now();
    if (now - lastNotchAt < 70) return;
    lastNotchAt = now;
    // selectionHaptic is native-only; Android browsers get a tiny buzz instead.
    if (isNativeApp) selectionHaptic();
    else void vibrate(8);
  }

  function dropPaint(key: BucketKey, index: number) {
    const now = Date.now();
    if (reducedMotion || now - lastDropAt[key] < 150) return;
    lastDropAt[key] = now;
    const bucket = BUCKETS[index];
    const id = ++dropSeq;
    drops = [...drops, { id, color: rgbCss(bucket.rgb), x: 16 + index * 17 }];
    const t = setTimeout(() => {
      dropTimers.delete(t);
      drops = drops.filter((d) => d.id !== id);
    }, 700);
    dropTimers.add(t);
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setPaintSoundEnabled(soundOn);
  }

  function onSlide(key: BucketKey, index: number, raw: number) {
    if (submitted || showResults || !Number.isFinite(raw)) return;
    const next = Math.max(0, Math.min(100, Math.round(raw))) / 100;
    const prev = mix[key];
    if (next === prev) return;
    mix = { ...mix, [key]: next };
    unlockPaintAudio();
    if (Math.floor(prev * 10) !== Math.floor(next * 10)) notchTick();
    if (next > prev) {
      dropPaint(key, index);
      playPaintPlop(index);
    }
    squash();
  }

  function clearMix() {
    if (submitted || mixIsEmpty) return;
    unlockPaintAudio();
    playPaintClear();
    mix = { ...EMPTY_MIX };
    impactHaptic("light");
    squash();
  }

  function handleSubmit() {
    if (submitted || !targetRGB) return;
    unlockPaintAudio();
    playPaintLock();
    submitted = true;
    submittedRGB = previewRGB;
    room.send("game_input", { action: "mix_submit", mix: { ...mix } });
  }

  // ── Results ──────────────────────────────────────────────────
  $: myResult = rankings.find((r) => r.playerId === me?.id);
  $: myRank = myResult?.rank ?? 0;
  $: myPct = myResult ? matchPercent(myResult.score) : 0;
  $: podium = rankings.slice(0, 3);
  $: showMeBelowPodium = !!myResult && !podium.some((r) => r.playerId === myResult?.playerId);
  $: resultMixRGB = myResult?.mixRGB ?? submittedRGB ?? previewRGB;

  const shownPct = tweened(0, { duration: 900, delay: 450, easing: cubicOut });

  function rankIcon(rank: number): "medal-1" | "medal-2" | "medal-3" | null {
    if (rank === 1) return "medal-1";
    if (rank === 2) return "medal-2";
    if (rank === 3) return "medal-3";
    return null;
  }

  /** A ranking's name: the slot's, or the one the server kept for a player who dropped out. */
  function playerName(id: string): string {
    return state.players.get(id)?.name ?? rankings.find((r) => r.playerId === id)?.playerName ?? "Player";
  }

  onMount(() => {
    soundOn = paintSoundEnabled();
    removeAudioUnlock = installPaintAudioUnlock();
    reducedMotion =
      typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    // M21 (theme #1): a refresh mid-round missed the one-shot `color_target`;
    // ask the server to re-send the target + our current mix.
    requestRoundState(room);

    timerInterval = setInterval(refreshTimer, 200);
    updateInterval = setInterval(flushMixUpdate, 100);

    unsubs.push(room.onMessage("color_target", (msg: { targetRGB: RGB; endsInMs?: number }) => {
      const sameRound = !!targetRGB && !showResults && targetRGB.join(",") === msg.targetRGB.join(",");
      targetRGB = msg.targetRGB;
      if (typeof msg.endsInMs === "number" && Number.isFinite(msg.endsInMs)) {
        deadline = Date.now() + Math.max(0, msg.endsInMs);
      }
      refreshTimer();
      // A resync of the round we are already mixing keeps the sliders as they
      // are (color_mix_sync restores them); a new round starts on a clean canvas.
      if (sameRound) return;
      submitted = false;
      submittedRGB = null;
      showResults = false;
      warned = false;
      mix = { ...EMPTY_MIX };
      lastSentKey = mixKey(EMPTY_MIX);
      // Back after a reconnect: the mix this phone had (sent on by the update loop).
      const saved = drafts.load("mix", isPaintMix);
      if (saved) mix = { ...saved };
      rankings = [];
      shownPct.set(0, { duration: 0 });
    }));

    // M21 / G40-1: restore the reconnecting player's mix AND whether it was
    // already locked in, so a refresh neither wipes their work nor lets them
    // "submit" again.
    unsubs.push(room.onMessage("color_mix_sync", (msg: {
      mix: PaintMix;
      submitted?: boolean;
      mixRGB?: RGB | null;
    }) => {
      const serverMix: PaintMix = {
        red: msg.mix.red,
        yellow: msg.mix.yellow,
        blue: msg.mix.blue,
        white: msg.mix.white,
        black: msg.mix.black,
      };
      lastSentKey = mixKey(serverMix);
      if (msg.submitted) {
        mix = serverMix;
        submitted = true;
        if (msg.mixRGB) submittedRGB = msg.mixRGB;
        drafts.clear("mix");
      } else {
        // This phone's copy holds moves the server never got; the update loop sends it.
        const saved = drafts.load("mix", isPaintMix);
        mix = saved ? { ...saved } : serverMix;
      }
    }));

    unsubs.push(room.onMessage("submit_confirmed", (msg: { mixRGB: RGB }) => {
      drafts.clear("mix");
      submittedRGB = msg.mixRGB;
      successHaptic();
    }));

    unsubs.push(room.onMessage("submit_count", (msg: { submitted: number; total: number }) => {
      submitCount = msg.submitted;
      totalPlayers = msg.total;
    }));

    unsubs.push(room.onMessage("round_results", (msg: { rankings: Ranking[]; targetRGB?: RGB }) => {
      drafts.clear();
      const firstShow = !showResults;
      rankings = msg.rankings;
      if (msg.targetRGB) targetRGB = msg.targetRGB;
      showResults = true;
      const mine = rankings.find((r) => r.playerId === me?.id);
      const pct = mine ? matchPercent(mine.score) : 0;
      shownPct.set(pct, reducedMotion || !firstShow ? { duration: 0, delay: 0 } : undefined);
      if (firstShow && mine) {
        if (mine.rank === 1) successHaptic();
        else impactHaptic("light");
      }
    }));
  });

  onDestroy(() => {
    drafts.close();
    if (timerInterval) clearInterval(timerInterval);
    if (updateInterval) clearInterval(updateInterval);
    for (const t of dropTimers) clearTimeout(t);
    dropTimers.clear();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="pm-root flex-1 flex flex-col min-h-0 bg-app-base select-none" style="--game-accent: #f472b6; --game-accent-strong: #ec4899;" data-testid="paint-match-player">
  <!-- Top bar: round, lock-in count, timer -->
  <div class="px-4 py-2 min-h-[3rem] bg-app-surface flex items-center justify-between gap-3">
    <span class="text-xs text-app-muted uppercase tracking-wider">{getRoundProgressLabel(state)}</span>
    <div class="flex items-center gap-2">
      <button
        type="button"
        class="btn btn-ghost btn-sm px-1.5"
        aria-pressed={soundOn}
        aria-label={soundOn ? "Sound on (tap to mute)" : "Sound off (tap to unmute)"}
        on:click={toggleSound}
        data-testid="pm-sound"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.1em" />
      </button>
      {#if !showResults && targetRGB}
        <span class="text-xs text-app-muted" data-testid="pm-submit-count">{submitCount}/{totalPlayers} locked in</span>
        {#if submitted}
          <span class="chip chip-success" data-testid="pm-locked-chip"><Icon name="check" size="1rem" /> Locked in</span>
        {:else}
          <span
            class="text-xl font-mono font-black tabular-nums {timeLeft < 10 ? 'text-red-400' : 'text-app-primary'}"
            data-testid="timer"
          >{Math.ceil(timeLeft)}</span>
        {/if}
      {/if}
    </div>
  </div>

  {#if showResults}
    <!-- ── Results: the target and your mix slide together ───────── -->
    {#if myRank === 1 && !myResult?.noPaint}
      <Confetti count={30} />
    {/if}
    <div class="flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col items-center gap-4 px-4 py-5" data-testid="pm-results">
      <div class="flex items-center gap-2 animate-rise-in" data-testid="pm-result-headline">
        {#if myResult?.noPaint}
          <p class="text-lg font-bold text-app-primary">Blank canvas — no paint, no points</p>
        {:else if myRank === 1}
          <Icon name="crown" size="2.2rem" />
          <p class="display-title pm-headline">Closest <span class="pop">match!</span></p>
        {:else if myRank === 2 || myRank === 3}
          <Icon name={myRank === 2 ? "medal-2" : "medal-3"} size="2rem" />
          <p class="display-title pm-headline">{myRank === 2 ? "2nd" : "3rd"} closest</p>
        {:else if myRank > 0}
          <p class="display-title pm-headline">You placed #{myRank}</p>
        {:else}
          <p class="text-lg font-bold text-app-primary">Round over</p>
        {/if}
      </div>

      <div class="venn" data-testid="pm-venn" aria-hidden="true">
        <div class="venn-disc venn-target" style="background:{rgbCss(targetRGB)}">
          <span class="venn-label">Target</span>
        </div>
        <div class="venn-disc venn-mix" style="background:{rgbCss(resultMixRGB)}">
          <span class="venn-label">You</span>
        </div>
      </div>

      <div class="flex flex-col items-center" data-testid="pm-match-percent" aria-label="{myPct}% match">
        <p class="pm-pct"><span class="pop">{Math.round($shownPct)}%</span></p>
        <p class="text-sm font-bold uppercase tracking-[0.2em] text-app-muted -mt-1">match</p>
        {#if myResult}
          <span class="chip chip-accent mt-2">+{myResult.score} pts</span>
        {/if}
      </div>

      {#if tvMissing && podium.length > 0}
        <ol class="w-full max-w-sm flex flex-col gap-1.5" data-testid="pm-podium">
          {#each podium as r (r.playerId)}
            {@const icon = rankIcon(r.rank)}
            {@const player = state.players.get(r.playerId)}
            <li
              class="podium-row flex items-center gap-2.5 rounded-xl px-3 py-1.5 bg-app-surface border {r.playerId === me?.id ? 'border-game-accent' : 'border-app'}"
            >
              {#if icon}<Icon name={icon} size="1.5rem" />{:else}<span class="w-6 text-center text-sm font-bold text-app-muted">{r.rank}</span>{/if}
              {#if player}<PlayerIcon {player} size={26} />{/if}
              <span class="flex-1 min-w-0 truncate text-sm font-semibold text-app-primary">{playerName(r.playerId)}</span>
              <span class="mini-swatch" style="background:{rgbCss(r.mixRGB)}"></span>
              <span class="w-11 text-right text-sm font-bold tabular-nums text-app-secondary">{matchPercent(r.score)}%</span>
            </li>
          {/each}
          {#if showMeBelowPodium && myResult}
            <li class="podium-row flex items-center gap-2.5 rounded-xl px-3 py-1.5 bg-app-surface border border-game-accent">
              <span class="w-6 text-center text-sm font-bold text-app-muted">{myResult.rank}</span>
              {#if me}<PlayerIcon player={me} size={26} />{/if}
              <span class="flex-1 min-w-0 truncate text-sm font-semibold text-app-primary">You</span>
              <span class="mini-swatch" style="background:{rgbCss(myResult.mixRGB)}"></span>
              <span class="w-11 text-right text-sm font-bold tabular-nums text-app-secondary">{myPct}%</span>
            </li>
          {/if}
        </ol>
      {:else if !tvMissing}
        <p class="text-sm font-semibold text-app-muted">Full podium on the TV</p>
      {/if}
    </div>
  {:else if !targetRGB}
    <!-- ── Waiting for target ───────────────────────────────────── -->
    <div class="flex-1 flex flex-col items-center justify-center gap-3">
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
      <p class="text-app-muted">Get your brushes ready…</p>
    </div>
  {:else}
    <!-- ── Mixing UI ────────────────────────────────────────────── -->
    <div class="flex-1 min-h-0 flex flex-col p-4 gap-3 overflow-y-auto">
      <div class="flex gap-3 items-stretch">
        {#if tvMissing}
          <div class="flex-1 min-w-0 flex flex-col gap-1">
            <p class="h-9 flex items-center gap-1.5 text-xs font-semibold text-app-muted"><Icon name="target" size="1rem" /> Target</p>
            <div class="pot pot-target" style="background:{rgbCss(targetRGB)}" data-testid="pm-target-swatch"></div>
          </div>
        {/if}
        <div class="flex-1 min-w-0 flex flex-col gap-1">
          <div class="h-9 flex items-center justify-between">
            <p class="text-xs font-semibold text-app-muted">Your mix</p>
            {#if !submitted}
              <button
                type="button"
                class="icon-btn icon-btn-sm"
                on:click={clearMix}
                disabled={mixIsEmpty}
                aria-label="Start over"
                data-testid="clear-button"
              ><Icon name="refresh" size="1.1rem" /></button>
            {/if}
          </div>
          <div class="pot-wrap" class:locked={submitted}>
            {#each drops as d (d.id)}
              <span class="drop" style="left:{d.x}%;--paint:{d.color}" aria-hidden="true"></span>
              <span class="splash" style="left:{d.x}%;--paint:{d.color}" aria-hidden="true"></span>
            {/each}
            <div
              class="pot"
              bind:this={potEl}
              style="background:{rgbCss(submitted && submittedRGB ? submittedRGB : previewRGB)}"
              data-testid="mix-preview"
            ></div>
            <span class="pot-frame" aria-hidden="true"></span>
            {#if submitted}
              <span class="pot-badge animate-pop-in"><IconTile name="check" size="2.75rem" label="Locked in" /></span>
            {/if}
          </div>
        </div>
      </div>
      {#if tvMissing}
        <p class="text-xs text-app-muted text-center" data-testid="pm-tv-missing">No TV right now — the target is on your phone.</p>
      {/if}

      <!-- Paint sliders -->
      <div class="sliders flex flex-col gap-1" class:dimmed={submitted}>
        {#each BUCKETS as bucket, i (bucket.key)}
          {@const amount = Math.round(mix[bucket.key] * 100)}
          <div class="flex items-center gap-3">
            <span class="paint-pot" style="--paint:{rgbCss(bucket.rgb)}" aria-hidden="true"></span>
            <input
              type="range"
              min="0"
              max="100"
              step="1"
              value={amount}
              on:input={(e) => onSlide(bucket.key, i, Number(e.currentTarget.value))}
              class="paint-slider flex-1"
              style="--paint:{rgbCss(bucket.rgb)};--fill:{amount}%"
              disabled={submitted}
              aria-label="{bucket.label} paint"
              data-testid="slider-{bucket.key}"
            />
            <span class="w-8 text-sm text-app-secondary text-right font-mono tabular-nums">{amount}</span>
          </div>
        {/each}
      </div>

      {#if !submitted}
        <button
          type="button"
          class="btn btn-primary btn-lg btn-block mt-1"
          on:click={handleSubmit}
          data-testid="submit-button"
        >
          Lock in my mix
        </button>
      {:else}
        <div
          class="mt-1 w-full py-3 rounded-xl flex items-center justify-center gap-2 font-bold bg-app-surface-alt border border-app text-app-primary animate-rise-in"
          role="status"
          data-testid="pm-locked-in"
        >
          <Icon name="check" size="1.25rem" /> {tvMissing ? "Locked in — waiting for the others" : "Locked in — watch the TV"}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  /* ── Paint pot preview ─────────────────────────────────────────── */
  .pot-wrap {
    position: relative;
  }
  .pot {
    position: relative;
    height: clamp(7rem, 24vh, 12rem);
    border-radius: 28px 28px 34px 34px;
    border: 3px solid color-mix(in srgb, var(--text-primary) 16%, transparent);
    box-shadow:
      inset 0 14px 22px -8px rgba(255, 255, 255, 0.45),
      inset 0 -16px 24px -10px rgba(0, 0, 0, 0.22),
      0 10px 24px -14px rgba(0, 0, 0, 0.55);
    transform-origin: 50% 100%;
    transition: transform 380ms cubic-bezier(0.2, 0.9, 0.3, 1.2);
  }
  .pot-target {
    border-color: color-mix(in srgb, var(--game-accent) 55%, transparent);
  }
  /* The picture frame that appears when the mix is locked in. */
  .pot-frame {
    position: absolute;
    inset: 0;
    border-radius: 28px 28px 34px 34px;
    border: 4px solid var(--game-accent);
    opacity: 0;
    transform: scale(0.8);
    transition: opacity 300ms ease, transform 380ms cubic-bezier(0.2, 0.9, 0.3, 1.2);
    pointer-events: none;
  }
  /* The pot is at rest (identity transform) when it locks, so switching the
     origin from the squash's bottom pivot to the centre doesn't jump. */
  .pot-wrap.locked .pot {
    transform-origin: 50% 50%;
    transform: scale(0.8) rotate(-1.5deg);
  }
  .pot-wrap.locked .pot-frame {
    opacity: 1;
    transform: scale(0.88) rotate(-1.5deg);
  }
  .pot-badge {
    position: absolute;
    right: 4%;
    bottom: 2%;
    filter: drop-shadow(0 4px 8px rgba(0, 0, 0, 0.3));
  }

  /* A paint drop falls into the pot, then splashes. */
  .drop {
    position: absolute;
    top: 0;
    z-index: 2;
    width: 14px;
    height: 18px;
    margin-left: -7px;
    border-radius: 50% 50% 50% 50% / 62% 62% 38% 38%;
    background: var(--paint);
    box-shadow: 0 0 0 1.5px rgba(0, 0, 0, 0.22), inset 0 -3px 4px rgba(0, 0, 0, 0.15);
    animation: drop-fall 420ms cubic-bezier(0.55, 0, 0.9, 0.5) both;
    pointer-events: none;
  }
  .splash {
    position: absolute;
    top: 36px;
    z-index: 2;
    width: 34px;
    height: 14px;
    margin-left: -17px;
    border-radius: 50%;
    border: 3px solid var(--paint);
    opacity: 0;
    animation: drop-splash 360ms ease-out 360ms both;
    pointer-events: none;
  }
  @keyframes drop-fall {
    0% { opacity: 0; transform: translateY(-34px) scale(0.6, 0.6); }
    20% { opacity: 1; }
    85% { opacity: 1; transform: translateY(26px) scale(0.9, 1.15); }
    100% { opacity: 0; transform: translateY(34px) scale(1.3, 0.5); }
  }
  @keyframes drop-splash {
    0% { opacity: 0.85; transform: scale(0.3); }
    100% { opacity: 0; transform: scale(1.6); }
  }

  /* ── Sliders ───────────────────────────────────────────────────── */
  .sliders {
    transition: opacity 300ms ease;
  }
  .sliders.dimmed {
    opacity: 0.4;
  }
  .paint-pot {
    flex: none;
    width: 30px;
    height: 30px;
    border-radius: 9px 9px 14px 14px;
    background:
      radial-gradient(circle at 32% 30%, rgba(255, 255, 255, 0.6) 0 16%, transparent 17%),
      var(--paint);
    border: 2px solid color-mix(in srgb, var(--text-primary) 28%, transparent);
  }
  .paint-slider {
    --track-empty: var(--bg-surface-dim);
    --track-edge: color-mix(in srgb, var(--text-primary) 24%, transparent);
    -webkit-appearance: none;
    appearance: none;
    height: 44px;
    background: transparent;
    cursor: pointer;
    touch-action: pan-x;
  }
  .paint-slider:focus-visible {
    outline: 2px solid var(--game-accent);
    outline-offset: 2px;
    border-radius: 9999px;
  }
  .paint-slider::-webkit-slider-runnable-track {
    height: 18px;
    border-radius: 9999px;
    background: linear-gradient(to right, var(--paint) 0 var(--fill), var(--track-empty) var(--fill) 100%);
    box-shadow: inset 0 0 0 2px var(--track-edge);
  }
  .paint-slider::-moz-range-track {
    height: 18px;
    border-radius: 9999px;
    background: linear-gradient(to right, var(--paint) 0 var(--fill), var(--track-empty) var(--fill) 100%);
    box-shadow: inset 0 0 0 2px var(--track-edge);
  }
  .paint-slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 34px;
    height: 34px;
    margin-top: -8px;
    border-radius: 50%;
    background: #fff;
    border: 4px solid var(--game-accent);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
    cursor: pointer;
  }
  .paint-slider::-moz-range-thumb {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: #fff;
    border: 4px solid var(--game-accent);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
    cursor: pointer;
  }
  .paint-slider:active::-webkit-slider-thumb {
    transform: scale(1.12);
  }
  .paint-slider:disabled {
    cursor: default;
  }

  /* ── Results ───────────────────────────────────────────────────── */
  .pm-headline {
    font-size: clamp(2rem, 9vw, 2.6rem);
  }
  .venn {
    position: relative;
    width: 100%;
    max-width: 22rem;
    height: 8.5rem;
  }
  .venn-disc {
    position: absolute;
    top: 0;
    left: 50%;
    width: 7.5rem;
    height: 7.5rem;
    margin-left: -3.75rem;
    border-radius: 50%;
    border: 4px solid var(--bg-base);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--text-primary) 18%, transparent), 0 12px 24px -12px rgba(0, 0, 0, 0.6);
  }
  .venn-target {
    animation: venn-left 900ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .venn-mix {
    animation: venn-right 900ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .venn-label {
    position: absolute;
    left: 50%;
    bottom: -1.5rem;
    transform: translateX(-50%);
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    color: var(--text-muted);
    white-space: nowrap;
  }
  @keyframes venn-left {
    from { transform: translateX(-9rem); opacity: 0; }
    30% { opacity: 1; }
    to { transform: translateX(-2.6rem); opacity: 1; }
  }
  @keyframes venn-right {
    from { transform: translateX(9rem); opacity: 0; }
    30% { opacity: 1; }
    to { transform: translateX(2.6rem); opacity: 1; }
  }
  .pm-pct {
    font-family: var(--font-display);
    font-size: clamp(4.5rem, 24vw, 6.5rem);
    line-height: 0.9;
    letter-spacing: 0.02em;
    margin-top: 0.75rem;
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) 350ms both;
  }
  .pm-pct .pop {
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .podium-row {
    animation: rise-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) 900ms both;
  }
  .mini-swatch {
    flex: none;
    width: 1.6rem;
    height: 1.6rem;
    border-radius: 0.5rem;
    border: 2px solid color-mix(in srgb, var(--text-primary) 18%, transparent);
  }

  @media (prefers-reduced-motion: reduce) {
    .drop,
    .splash {
      display: none;
    }
    .pot,
    .pot-frame {
      transition: opacity 200ms ease;
    }
    .venn-target {
      animation: none;
      transform: translateX(-2.6rem);
    }
    .venn-mix {
      animation: none;
      transform: translateX(2.6rem);
    }
    .pm-pct,
    .podium-row {
      animation-delay: 0s;
    }
  }
</style>
