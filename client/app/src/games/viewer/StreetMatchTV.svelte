<script lang="ts">
  /**
   * StreetMatchTV.svelte — Big-screen TV display for Street Match (`registry-46-street-match`).
   *
   * Display-only (never calls `room.send`).
   *
   * Tour choreography:
   *  1. `sm_spot_fly_in`: Fullscreen MapLibre GL 2D map starts zoomed way out
   *     on the globe, then smoothly pans over and zooms into the location pin
   *     while the Street View preloads in the background.
   *  2. `sm_spot_guess_start`: Street View takes the big hero stage (~68% width),
   *     the 2D map docks into a side box showing the pin, and the location name
   *     is displayed prominently alongside the prompt choices and live progress.
   *  3. `sm_reveal_spot`: Reveals each spot's true prompt, prompt author, spot
   *     picker, and celebrates every player who guessed right.
   *  4. `sm_round_result`: Recap of all matches + standings + confetti.
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import Icon from "../../components/Icon.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    installStreetMatchAudioUnlock,
    playGlobeFlyWhoosh,
    playGuessPop,
    playSpotReveal,
    playStreetFanfare,
    setStreetMatchSoundEnabled,
    streetMatchSoundEnabled,
  } from "../shared/streetMatchFx";
  import StreetMatchMap from "../shared/StreetMatchMap.svelte";
  import StreetMatchViewer from "../shared/StreetMatchViewer.svelte";
  import type {
    PublicPromptChoice,
    SpotRevealDetail,
    StandingsEntry,
    StockLocationItem,
    StreetSpot,
  } from "../shared/streetMatch";

  export let room: Room;
  export let state: RoomState;

  type Stage = "waiting" | "prompt" | "hunt" | "fly_in" | "guess" | "reveal" | "summary" | "skipped";

  let stage: Stage = "waiting";
  let roundNum = 1;
  let totalRounds = 1;
  let isPractice = false;
  let skippedReason = "";

  // Countdown clock
  let deadlineMs = 0;
  let remainingSecs = 0;
  let clockHandle: ReturnType<typeof setInterval> | null = null;

  // Shared counts & imagery config
  let doneCount = 0;
  let totalCount = 0;
  let mapillaryToken: string | null = null;
  let stockLocations: StockLocationItem[] = [];

  // Active spot (fly_in + guess)
  let spotIndex = 0;
  let spotCount = 0;
  let spotId = "";
  let activeSpot: StreetSpot | null = null;
  let flyTargetKey = "";
  let flyDurationMs = 3400;
  let promptChoices: PublicPromptChoice[] = [];

  // Reveal & summary
  let revealIndex = 0;
  let revealCount = 0;
  let activeReveal: SpotRevealDetail | null = null;
  let allReveals: SpotRevealDetail[] = [];
  let standings: StandingsEntry[] = [];

  function startClock(durationMs: number, elapsedMs = 0): void {
    const remaining = Math.max(0, durationMs - Math.max(0, elapsedMs));
    deadlineMs = Date.now() + remaining;
    remainingSecs = Math.ceil(remaining / 1000);
    if (clockHandle) clearInterval(clockHandle);
    clockHandle = setInterval(() => {
      const left = Math.max(0, deadlineMs - Date.now());
      remainingSecs = Math.ceil(left / 1000);
      if (left <= 0 && clockHandle) {
        clearInterval(clockHandle);
        clockHandle = null;
      }
    }, 250);
  }

  function formatTimer(secs: number): string {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
  }

  function findPlayer(playerId: string): PlayerState | undefined {
    return state?.players?.get(playerId);
  }

  const unsubs: Array<() => void> = [];

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setStreetMatchSoundEnabled(soundOn);
  }

  onMount(() => {
    soundOn = streetMatchSoundEnabled();
    removeAudioUnlock = installStreetMatchAudioUnlock();
    unsubs.push(
      room.onMessage("sm_prompt_start", (msg: Record<string, unknown>) => {
        stage = "prompt";
        roundNum = Number(msg.round ?? 1);
        totalRounds = Number(msg.totalRounds ?? 1);
        isPractice = Boolean(msg.practice);
        doneCount = Number(msg.submitted ?? 0);
        totalCount = Number(msg.total ?? 0);
        startClock(Number(msg.durationMs ?? 45_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_prompt_progress", (msg: { submitted?: number; total?: number }) => {
        doneCount = Number(msg.submitted ?? doneCount);
        totalCount = Number(msg.total ?? totalCount);
      }),
    );

    unsubs.push(
      room.onMessage("sm_hunt_start", (msg: Record<string, unknown>) => {
        stage = "hunt";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        doneCount = Number(msg.submitted ?? 0);
        totalCount = Number(msg.total ?? 0);
        mapillaryToken = typeof msg.mapillaryToken === "string" && msg.mapillaryToken ? msg.mapillaryToken : null;
        stockLocations = Array.isArray(msg.stockLocations) ? (msg.stockLocations as StockLocationItem[]) : [];
        startClock(Number(msg.durationMs ?? 120_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_hunt_progress", (msg: { submitted?: number; total?: number }) => {
        doneCount = Number(msg.submitted ?? doneCount);
        totalCount = Number(msg.total ?? totalCount);
      }),
    );

    unsubs.push(
      room.onMessage("sm_spot_fly_in", (msg: Record<string, unknown>) => {
        const nextSpotId = String(msg.spotId ?? "");
        const fresh = stage !== "fly_in" || nextSpotId !== spotId;
        stage = "fly_in";
        spotIndex = Number(msg.spotIndex ?? 0);
        spotCount = Number(msg.spotCount ?? 0);
        spotId = nextSpotId;
        activeSpot = (msg.spot as StreetSpot) ?? null;
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        const dur = Number(msg.durationMs ?? 3800);
        const elapsed = Number(msg.elapsedMs ?? 0);
        flyDurationMs = Math.max(1200, dur - elapsed - 350);
        flyTargetKey = `${spotId}-${Date.now()}`;
        startClock(dur, elapsed);
        if (fresh) playGlobeFlyWhoosh();
      }),
    );

    unsubs.push(
      room.onMessage("sm_spot_guess_start", (msg: Record<string, unknown>) => {
        stage = "guess";
        spotIndex = Number(msg.spotIndex ?? 0);
        spotCount = Number(msg.spotCount ?? 0);
        spotId = String(msg.spotId ?? "");
        activeSpot = (msg.spot as StreetSpot) ?? null;
        promptChoices = Array.isArray(msg.prompts) ? (msg.prompts as PublicPromptChoice[]) : [];
        doneCount = Number(msg.guessed ?? 0);
        totalCount = Number(msg.totalGuessers ?? 0);
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        startClock(Number(msg.durationMs ?? 25_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_guess_progress", (msg: { guessed?: number; totalGuessers?: number }) => {
        const nextDone = Number(msg.guessed ?? doneCount);
        if (stage === "guess" && nextDone > doneCount) playGuessPop();
        doneCount = nextDone;
        totalCount = Number(msg.totalGuessers ?? totalCount);
      }),
    );

    unsubs.push(
      room.onMessage("sm_reveal_spot", (msg: Record<string, unknown>) => {
        const nextIdx = Number(msg.revealIndex ?? 0);
        const fresh = stage !== "reveal" || nextIdx !== revealIndex;
        stage = "reveal";
        revealIndex = nextIdx;
        revealCount = Number(msg.revealCount ?? 0);
        activeReveal = (msg.reveal as SpotRevealDetail) ?? null;
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        startClock(Number(msg.durationMs ?? 6500), Number(msg.elapsedMs ?? 0));
        if (fresh) playSpotReveal((activeReveal?.correctGuessers?.length ?? 0) > 0);
      }),
    );

    unsubs.push(
      room.onMessage("sm_round_result", (msg: Record<string, unknown>) => {
        const fresh = stage !== "summary";
        stage = "summary";
        allReveals = Array.isArray(msg.reveals) ? (msg.reveals as SpotRevealDetail[]) : [];
        standings = Array.isArray(msg.standings) ? (msg.standings as StandingsEntry[]) : [];
        startClock(Number(msg.durationMs ?? 6000), Number(msg.elapsedMs ?? 0));
        if (fresh) playStreetFanfare();
      }),
    );

    unsubs.push(
      room.onMessage("sm_round_skipped", (msg: { reason?: string }) => {
        stage = "skipped";
        skippedReason = msg.reason ?? "Round skipped.";
      }),
    );
  });

  onDestroy(() => {
    for (const u of unsubs) u();
    if (clockHandle) clearInterval(clockHandle);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
  });

  $: playersList = state?.players ? [...state.players.values()].filter((p) => !p.sittingOut) : [];
  $: progressPct = totalCount > 0 ? Math.min(100, Math.round((doneCount / totalCount) * 100)) : 0;
</script>

<div
  class="theme-dark relative w-full h-full flex flex-col bg-[#08121e] text-white overflow-hidden select-none p-[2.2vh] gap-[1.8vh]"
  style="--game-accent: #14b8a6; --game-accent-strong: #0d9488;"
  data-testid="street-match-tv"
>
  <!-- Top Broadcast Bar -->
  <header class="flex items-center justify-between gap-4 shrink-0 px-[1.2vw]">
    <div class="flex items-center gap-3">
      <Icon name="mark-street-match" size={30} />
      <span class="display-title text-[clamp(1.3rem,3vh,2.2rem)] tracking-wider leading-none">
        STREET <span class="text-teal-400">MATCH</span>
      </span>
      <span class="chip text-[clamp(0.75rem,1.6vh,1rem)] bg-white/10 border-white/15">
        {isPractice ? "Practice Round" : `Round ${roundNum} / ${totalRounds}`}
      </span>
    </div>

    <div class="flex items-center gap-3">
      {#if stage === "fly_in" || stage === "guess"}
        <span class="chip text-[clamp(0.8rem,1.8vh,1.1rem)] bg-teal-500/20 border-teal-400/40 text-teal-200 font-bold">
          Spot {spotIndex + 1} of {spotCount}
        </span>
      {:else if stage === "reveal"}
        <span class="chip text-[clamp(0.8rem,1.8vh,1.1rem)] bg-amber-500/20 border-amber-400/40 text-amber-200 font-bold">
          Reveal {revealIndex + 1} of {revealCount}
        </span>
      {/if}

      {#if stage !== "waiting" && stage !== "skipped"}
        <div
          class="px-4 py-1.5 rounded-full bg-white/10 border border-white/15 font-black tabular-nums text-[clamp(1rem,2.4vh,1.6rem)]"
          class:text-amber-300={remainingSecs <= 10}
        >
          {formatTimer(remainingSecs)}
        </div>
      {/if}
    </div>
  </header>

  <!-- ── WAITING ──────────────────────────────────────────────────────────── -->
  {#if stage === "waiting"}
    <div class="flex-1 flex flex-col items-center justify-center gap-4">
      <span class="spinner !w-10 !h-10"></span>
      <p class="text-[clamp(1.2rem,3vh,2rem)] font-bold text-white/80">Spinning up the globe…</p>
    </div>

  <!-- ── STAGE 1: PROMPT WRITING ──────────────────────────────────────────── -->
  {:else if stage === "prompt"}
    <div class="flex-1 flex flex-col items-center justify-center gap-[3.2vh] px-[4vw] text-center">
      <Icon name="pencil" size={56} />
      <div>
        <p class="uppercase tracking-[0.2em] text-teal-400 font-extrabold text-[clamp(0.85rem,1.8vh,1.15rem)] mb-2">
          Step 1 • Write Prompts
        </p>
        <h1 class="display-title text-[clamp(2.2rem,6.5vh,4.4rem)] leading-none">
          WRITE A PROMPT ON YOUR PHONE!
        </h1>
        <p class="text-white/75 text-[clamp(0.95rem,2.2vh,1.4rem)] mt-3 max-w-2xl mx-auto">
          Your prompt will be dealt to another player to hunt down on the world map.
        </p>
      </div>

      <div class="w-full max-w-xl flex flex-col gap-2">
        <div class="flex justify-between text-[clamp(0.85rem,1.9vh,1.15rem)] font-bold">
          <span class="text-white/70">Prompts In</span>
          <span class="text-teal-300 tabular-nums">{doneCount} / {totalCount}</span>
        </div>
        <div class="h-3.5 rounded-full bg-white/10 overflow-hidden">
          <div
            class="h-full bg-gradient-to-r from-teal-400 to-emerald-400 transition-all duration-300"
            style="width: {progressPct}%;"
          ></div>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-center gap-3 max-w-3xl">
        {#each playersList as p (p.id)}
          <div class="flex items-center gap-2 px-3.5 py-2 rounded-2xl bg-white/10 border border-white/15">
            <PlayerIcon player={p} size={28} />
            <span class="text-sm font-bold">{p.name}</span>
          </div>
        {/each}
      </div>
    </div>

  <!-- ── STAGE 3: HUNTING THE GLOBE ───────────────────────────────────────── -->
  {:else if stage === "hunt"}
    <div class="flex-1 relative rounded-2xl overflow-hidden border border-white/15">
      <div class="absolute inset-0 opacity-45 pointer-events-none">
        <StreetMatchMap mode="tv_mini" {stockLocations} />
      </div>
      <div class="relative z-10 w-full h-full flex flex-col items-center justify-center text-center p-8 bg-gradient-to-b from-[#08121e]/75 via-[#08121e]/55 to-[#08121e]/85 gap-[3vh]">
        <Icon name="compass" size={62} />
        <div>
          <p class="uppercase tracking-[0.2em] text-teal-400 font-extrabold text-[clamp(0.85rem,1.8vh,1.15rem)] mb-2">
            Step 2 • Explore the World
          </p>
          <h1 class="display-title text-[clamp(2.2rem,6.5vh,4.4rem)] leading-none">
            FIND A STREET VIEW TO MATCH YOUR PROMPT!
          </h1>
          <p class="text-white/80 text-[clamp(0.95rem,2.2vh,1.4rem)] mt-3 max-w-2xl mx-auto">
            Roam the map, drop onto a street, walk around to frame the perfect shot, and lock it in.
          </p>
        </div>

        <div class="w-full max-w-xl flex flex-col gap-2">
          <div class="flex justify-between text-[clamp(0.9rem,2vh,1.2rem)] font-bold">
            <span class="text-white/80">Spots Locked In</span>
            <span class="text-teal-300 tabular-nums">{doneCount} / {totalCount}</span>
          </div>
          <div class="h-4 rounded-full bg-white/15 overflow-hidden">
            <div
              class="h-full bg-gradient-to-r from-teal-400 to-cyan-400 transition-all duration-300"
              style="width: {progressPct}%;"
            ></div>
          </div>
        </div>
      </div>
    </div>

  <!-- ── STAGE 4A: FULLSCREEN ZOOMED-OUT → ZOOMED-IN FLY-IN ──────────────── -->
  {:else if stage === "fly_in" && activeSpot}
    <div class="flex-1 relative rounded-2xl overflow-hidden border-2 border-teal-400/50 shadow-2xl" data-testid="sm-tv-fly-in">
      <!-- Preload the upcoming Street View silently behind the map so it renders immediately -->
      <div class="absolute inset-0 opacity-0 pointer-events-none" aria-hidden="true">
        <StreetMatchViewer spot={activeSpot} {mapillaryToken} {stockLocations} interactive={false} />
      </div>

      <div class="absolute inset-0 z-10">
        <StreetMatchMap
          mode="tv_fly_in"
          {mapillaryToken}
          {stockLocations}
          pinLat={activeSpot.lat}
          pinLng={activeSpot.lng}
          pinLabel={activeSpot.placeLabel}
          {flyTargetKey}
          {flyDurationMs}
        />
      </div>

      <div class="absolute bottom-[3vh] left-1/2 -translate-x-1/2 z-20 px-6 py-3 rounded-2xl bg-black/80 backdrop-blur-md border border-teal-400/40 text-center shadow-2xl">
        <p class="text-xs uppercase tracking-[0.22em] text-teal-300 font-extrabold">
          Destination {spotIndex + 1} of {spotCount}
        </p>
        <p class="text-[clamp(1.2rem,3vh,2.1rem)] font-black tracking-tight mt-0.5">
          {activeSpot.placeLabel}
        </p>
      </div>
    </div>

  <!-- ── STAGE 4B: BIG STREET VIEW + SIDE 2D MAP BOX + LOCATION NAME ──────── -->
  {:else if stage === "guess" && activeSpot}
    <div class="flex-1 min-h-0 grid grid-cols-12 gap-[1.8vh]" data-testid="sm-tv-guess">
      <!-- Big Street View Hero (8 of 12 cols) -->
      <div class="col-span-8 min-h-0 relative rounded-2xl overflow-hidden border-2 border-teal-400/40 shadow-2xl">
        <StreetMatchViewer
          spot={activeSpot}
          {mapillaryToken}
          {stockLocations}
          interactive={false}
        />
        <!-- Location Name Overlay Ribbon -->
        <div
          class="absolute top-[1.8vh] left-[1.4vw] max-w-[85%] px-4 py-2 rounded-xl bg-black/75 backdrop-blur-md border border-white/20 shadow-xl"
          data-testid="sm-tv-location-name"
        >
          <p class="text-[11px] uppercase tracking-[0.18em] text-teal-300 font-extrabold">Location</p>
          <p class="text-[clamp(1rem,2.4vh,1.65rem)] font-black leading-tight truncate">
            {activeSpot.placeLabel}
          </p>
        </div>
      </div>

      <!-- Right Sidebar: 2D Map Box + Guess Progress + Prompt List (4 of 12 cols) -->
      <div class="col-span-4 min-h-0 flex flex-col gap-[1.5vh]">
        <!-- Small 2D Map Box on the side -->
        <div
          class="h-[34%] min-h-[140px] rounded-2xl overflow-hidden border border-white/20 shadow-lg relative shrink-0"
          data-testid="sm-tv-minimap"
        >
          <div class="absolute inset-0">
            <StreetMatchMap
              mode="tv_mini"
              {mapillaryToken}
              {stockLocations}
              pinLat={activeSpot.lat}
              pinLng={activeSpot.lng}
              pinLabel={activeSpot.placeLabel}
            />
          </div>
          <div class="absolute bottom-2 left-2 right-2 px-2.5 py-1 rounded-lg bg-black/75 text-[11px] font-bold text-white/90 truncate pointer-events-none">
            {activeSpot.placeLabel}
          </div>
        </div>

        <!-- Prompt choices panel -->
        <div class="flex-1 min-h-0 rounded-2xl bg-white/[0.06] border border-white/15 p-[1.8vh] flex flex-col gap-[1.2vh]">
          <div class="flex items-center justify-between gap-2 shrink-0">
            <span class="text-xs uppercase tracking-[0.18em] text-teal-300 font-extrabold">
              Match the Prompt
            </span>
            <span class="text-xs font-bold text-white/75 tabular-nums">
              {doneCount} / {totalCount} guessed
            </span>
          </div>

          <div class="flex-1 min-h-0 overflow-hidden flex flex-col gap-[0.9vh]">
            {#each promptChoices as choice, idx (choice.promptId)}
              <div class="px-3 py-[1vh] rounded-xl bg-white/[0.08] border border-white/10 flex items-start gap-2.5">
                <span class="w-6 h-6 rounded-lg bg-teal-500/25 text-teal-300 font-black text-xs flex items-center justify-center shrink-0">
                  {idx + 1}
                </span>
                <span class="text-[clamp(0.78rem,1.7vh,1rem)] font-bold leading-snug line-clamp-2">
                  “{choice.text}”
                </span>
              </div>
            {/each}
          </div>
        </div>
      </div>
    </div>

  <!-- ── STAGE 5A: SPOT REVEAL ────────────────────────────────────────────── -->
  {:else if stage === "reveal" && activeReveal}
    <div class="flex-1 min-h-0 grid grid-cols-12 gap-[1.8vh]" data-testid="sm-tv-reveal">
      <!-- Street View Hero -->
      <div class="col-span-7 min-h-0 relative rounded-2xl overflow-hidden border-2 border-amber-400/50 shadow-2xl">
        <StreetMatchViewer
          spot={activeReveal.spot}
          {mapillaryToken}
          {stockLocations}
          interactive={false}
        />
        <div class="absolute top-[1.8vh] left-[1.4vw] max-w-[88%] px-4 py-2 rounded-xl bg-black/80 backdrop-blur-md border border-white/20">
          <p class="text-[11px] uppercase tracking-[0.18em] text-amber-300 font-extrabold">Location</p>
          <p class="text-[clamp(1rem,2.4vh,1.6rem)] font-black leading-tight truncate">
            {activeReveal.spot.placeLabel}
          </p>
        </div>
      </div>

      <!-- Right Reveal Card -->
      <div class="col-span-5 min-h-0 flex flex-col gap-[1.5vh]">
        <!-- Side 2D Map -->
        <div class="h-[30%] min-h-[120px] rounded-2xl overflow-hidden border border-white/20 relative shrink-0">
          <div class="absolute inset-0">
            <StreetMatchMap
              mode="tv_mini"
              {mapillaryToken}
              {stockLocations}
              pinLat={activeReveal.spot.lat}
              pinLng={activeReveal.spot.lng}
              pinLabel={activeReveal.spot.placeLabel}
            />
          </div>
        </div>

        <!-- True Prompt & Credits -->
        <div class="flex-1 min-h-0 rounded-2xl bg-gradient-to-br from-teal-950/90 to-slate-900/95 border border-teal-400/40 p-[2.2vh] flex flex-col justify-between gap-[1.5vh]">
          <div>
            <p class="text-xs uppercase tracking-[0.2em] text-teal-300 font-extrabold mb-1.5">
              Correct Prompt
            </p>
            <h2 class="text-[clamp(1.2rem,3vh,2rem)] font-black leading-tight text-white">
              “{activeReveal.promptText}”
            </h2>
            <div class="flex flex-wrap items-center gap-2 mt-3 text-xs font-bold text-white/80">
              <span class="px-2.5 py-1 rounded-lg bg-white/10">
                Prompt by <strong class="text-teal-200">{activeReveal.authorName}</strong>
              </span>
              <span class="px-2.5 py-1 rounded-lg bg-white/10">
                Found by <strong class="text-amber-200">{activeReveal.pickerName}</strong>
                {#if activeReveal.pickerPoints > 0}
                  <span class="text-emerald-300 ml-1">+{activeReveal.pickerPoints}</span>
                {/if}
              </span>
            </div>
          </div>

          <div class="border-t border-white/15 pt-[1.5vh]">
            <p class="text-xs uppercase tracking-[0.18em] text-emerald-300 font-extrabold mb-2">
              Guessed Correctly
            </p>
            {#if activeReveal.correctGuessers.length > 0}
              <div class="flex flex-wrap gap-2">
                {#each activeReveal.correctGuessers as cg (cg.playerId)}
                  {@const p = findPlayer(cg.playerId) ?? { name: cg.playerName, iconDesign: "", iconEmoji: "", iconText: "", iconBgColor: "" }}
                  <div class="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-emerald-500/20 border border-emerald-400/40 animate-pop-in">
                    <PlayerIcon player={p} size={24} />
                    <span class="text-sm font-extrabold">{cg.playerName}</span>
                    <span class="text-xs font-black text-emerald-300">+{cg.points}</span>
                  </div>
                {/each}
              </div>
            {:else}
              <p class="text-sm text-white/60 font-semibold">Nobody matched this spot!</p>
            {/if}
          </div>
        </div>
      </div>
    </div>

  <!-- ── STAGE 5B: ROUND SUMMARY ──────────────────────────────────────────── -->
  {:else if stage === "summary"}
    <Confetti />
    <div class="flex-1 min-h-0 grid grid-cols-12 gap-[2vh]" data-testid="sm-tv-summary">
      <!-- Left: All Prompt ↔ Location Matches -->
      <div class="col-span-7 min-h-0 rounded-2xl bg-white/[0.05] border border-white/15 p-[2.2vh] flex flex-col gap-[1.5vh]">
        <h2 class="display-title text-[clamp(1.4rem,3.4vh,2.4rem)] leading-none text-teal-300">
          ROUND MATCHES
        </h2>
        <div class="flex-1 min-h-0 overflow-hidden flex flex-col gap-[1.1vh]">
          {#each allReveals as r (r.spotId)}
            <div class="px-4 py-[1.2vh] rounded-xl bg-white/[0.07] border border-white/10 flex items-center justify-between gap-3">
              <div class="min-w-0">
                <p class="text-[clamp(0.85rem,1.9vh,1.15rem)] font-black truncate">“{r.promptText}”</p>
                <p class="text-[clamp(0.75rem,1.5vh,0.95rem)] text-teal-300 font-semibold truncate">
                  {r.spot.placeLabel} • Found by {r.pickerName}
                </p>
              </div>
              <span class="chip bg-emerald-500/20 border-emerald-400/40 text-emerald-200 text-xs font-extrabold shrink-0">
                {r.correctGuessers.length} right
              </span>
            </div>
          {/each}
        </div>
      </div>

      <!-- Right: Standings -->
      <div class="col-span-5 min-h-0 rounded-2xl bg-white/[0.05] border border-white/15 p-[2.2vh] flex flex-col gap-[1.5vh]">
        <h2 class="display-title text-[clamp(1.4rem,3.4vh,2.4rem)] leading-none text-amber-300">
          STANDINGS
        </h2>
        <div class="flex-1 min-h-0 overflow-hidden flex flex-col gap-[1vh]">
          {#each standings.slice(0, 8) as row (row.playerId)}
            {@const p = findPlayer(row.playerId) ?? { name: row.playerName, iconDesign: "", iconEmoji: "", iconText: "", iconBgColor: "" }}
            <div class="px-4 py-[1.2vh] rounded-xl bg-white/[0.07] border border-white/10 flex items-center justify-between gap-3">
              <div class="flex items-center gap-3 min-w-0">
                <span class="w-7 text-center font-black text-amber-300">#{row.rank}</span>
                <PlayerIcon player={p} size={30} />
                <span class="font-extrabold text-[clamp(0.9rem,2vh,1.2rem)] truncate">{row.playerName}</span>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                {#if row.roundPoints > 0}
                  <span class="text-xs font-black text-emerald-300">+{row.roundPoints}</span>
                {/if}
                <span class="font-black text-[clamp(1rem,2.2vh,1.35rem)] tabular-nums">{row.total}</span>
              </div>
            </div>
          {/each}
        </div>
      </div>
    </div>

  <!-- ── SKIPPED ──────────────────────────────────────────────────────────── -->
  {:else if stage === "skipped"}
    <div class="flex-1 flex flex-col items-center justify-center gap-3 text-center">
      <h2 class="display-title text-[clamp(2rem,5vh,3.5rem)]">ROUND SKIPPED</h2>
      <p class="text-white/75 text-lg">{skippedReason}</p>
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="sm-tv-sound" on:click={toggleSound} />
</div>
