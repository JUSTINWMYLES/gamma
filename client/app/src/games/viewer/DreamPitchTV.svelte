<script lang="ts">
  /**
   * DreamPitchTV.svelte — Big-screen TV presentation stage for Dream Pitch
   * (`registry-47-dream-pitch`).
   *
   * Display-only (never calls `room.send`).
   *
   * Stages:
   *  - Category picking & dramatic reveal
   *  - Build lobby showing live lock-in status per player
   *  - Live Presenter Stage (Location fly-in → Street View + 2D Map, Activity GIF,
   *    Outfit Drawing spotlight, Full 3-Part Recap) + floating crowd reactions
   *  - Voting gallery showing every pitch side-by-side
   *  - Winner showcase + confetti + vote leaderboard
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import Icon from "../../components/Icon.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    dreamPitchSoundEnabled,
    installDreamPitchAudioUnlock,
    playPitchFanfare,
    playPitchStart,
    playReactionPop,
    playSlideClick,
    setDreamPitchSoundEnabled,
  } from "../shared/dreamPitchFx";
  import StreetMatchMap from "../shared/StreetMatchMap.svelte";
  import StreetMatchViewer from "../shared/StreetMatchViewer.svelte";
  import NewsBroadcastMedia from "../shared/NewsBroadcastMedia.svelte";
  import DreamPitchDrawing from "../shared/DreamPitchDrawing.svelte";
  import type { StockLocationItem } from "../shared/streetMatch";
  import {
    PITCH_STEPS,
    formatPitchTimer,
    reactionEmoji,
    type PitchEntry,
    type PitchReactionEvent,
    type PitchStandingsEntry,
    type PitchStep,
    type PitchVoteResult,
  } from "../shared/dreamPitch";

  export let room: Room;
  export let state: RoomState;

  type Stage =
    | "waiting"
    | "category"
    | "category_reveal"
    | "build"
    | "pitch"
    | "voting"
    | "results"
    | "skipped";

  interface FloatingReaction {
    id: string;
    emoji: string;
    senderName: string;
    offsetPct: number;
  }

  let stage: Stage = "waiting";
  let roundNum = 1;
  let totalRounds = 1;
  let isPractice = false;
  let skippedReason = "";

  // Countdown clock
  let deadlineMs = 0;
  let remainingSecs = 0;
  let clockHandle: ReturnType<typeof setInterval> | null = null;

  // Stage 1: Category
  let chooserId = "";
  let chooserName = "";
  let categorySuggestions: string[] = [];
  let categoryText = "";
  let categoryAuto = false;

  // Stage 2: Build progress
  let buildDoneCount = 0;
  let buildTotalCount = 0;
  let submittedIds = new Set<string>();
  let mapillaryToken: string | null = null;
  let stockLocations: StockLocationItem[] = [];

  // Stage 3: Live Pitch Presentation
  let activePitchIndex = 0;
  let pitchCount = 0;
  let activePitch: PitchEntry | null = null;
  let activeStepIndex = 0;
  let activeStep: PitchStep = "location";
  let showLocationFlyIn = false;
  let flyTargetKey = "";
  let flyInTimer: ReturnType<typeof setTimeout> | null = null;
  let floatingReactions: FloatingReaction[] = [];
  let reactionCounter = 0;
  const reactionTimers = new Set<ReturnType<typeof setTimeout>>();

  // Stage 4: Voting
  let votingPitches: PitchEntry[] = [];
  let votedCount = 0;
  let totalVoters = 0;

  // Stage 5: Results
  let roundResults: PitchVoteResult[] = [];
  let winnerIds: string[] = [];
  let standings: PitchStandingsEntry[] = [];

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

  function triggerLocationFlyIn(pitchKey: string, elapsedMs: number): void {
    if (flyInTimer) {
      clearTimeout(flyInTimer);
      flyInTimer = null;
    }
    // Skip fly-in if TV resynced well into the pitch
    if (elapsedMs > 2800) {
      showLocationFlyIn = false;
      return;
    }
    showLocationFlyIn = true;
    flyTargetKey = `${pitchKey}-${Date.now()}`;
    const remainingFly = Math.max(900, 2600 - elapsedMs);
    flyInTimer = setTimeout(() => {
      showLocationFlyIn = false;
      flyInTimer = null;
    }, remainingFly);
  }

  function pushReaction(ev: PitchReactionEvent): void {
    const uid = `${ev.id}-${++reactionCounter}`;
    const offsetPct = 10 + ((reactionCounter * 23) % 72);
    const next: FloatingReaction = {
      id: uid,
      emoji: reactionEmoji(ev.kind),
      senderName: ev.senderName,
      offsetPct,
    };
    floatingReactions = [...floatingReactions.slice(-10), next];
    const t = setTimeout(() => {
      reactionTimers.delete(t);
      floatingReactions = floatingReactions.filter((r) => r.id !== uid);
    }, 2600);
    reactionTimers.add(t);
  }

  function findPlayer(playerId: string): PlayerState | undefined {
    return state?.players?.get(playerId);
  }

  const unsubs: Array<() => void> = [];

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setDreamPitchSoundEnabled(soundOn);
  }

  onMount(() => {
    soundOn = dreamPitchSoundEnabled();
    removeAudioUnlock = installDreamPitchAudioUnlock();
    unsubs.push(
      room.onMessage("dp_category_start", (msg: Record<string, unknown>) => {
        stage = "category";
        roundNum = Number(msg.round ?? 1);
        totalRounds = Number(msg.totalRounds ?? 1);
        isPractice = Boolean(msg.practice);
        chooserId = String(msg.chooserId ?? "");
        chooserName = String(msg.chooserName ?? "Player");
        categorySuggestions = Array.isArray(msg.suggestions) ? (msg.suggestions as string[]) : [];
        categoryText = "";
        startClock(Number(msg.durationMs ?? 40_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_category_chosen", (msg: Record<string, unknown>) => {
        stage = "category_reveal";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        categoryText = String(msg.category ?? "");
        chooserId = String(msg.chooserId ?? chooserId);
        chooserName = String(msg.chooserName ?? chooserName);
        categoryAuto = Boolean(msg.auto);
        startClock(Number(msg.durationMs ?? 2_800), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_build_start", (msg: Record<string, unknown>) => {
        stage = "build";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        categoryText = String(msg.category ?? categoryText);
        buildDoneCount = Number(msg.submitted ?? 0);
        buildTotalCount = Number(msg.total ?? 0);
        submittedIds = new Set(Array.isArray(msg.submittedIds) ? (msg.submittedIds as string[]) : []);
        mapillaryToken = typeof msg.mapillaryToken === "string" && msg.mapillaryToken ? msg.mapillaryToken : null;
        stockLocations = Array.isArray(msg.stockLocations) ? (msg.stockLocations as StockLocationItem[]) : [];
        startClock(Number(msg.durationMs ?? 180_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_build_progress", (msg: { submitted?: number; total?: number; submittedIds?: string[] }) => {
        buildDoneCount = Number(msg.submitted ?? buildDoneCount);
        buildTotalCount = Number(msg.total ?? buildTotalCount);
        if (Array.isArray(msg.submittedIds)) {
          submittedIds = new Set(msg.submittedIds);
        }
      }),
    );

    unsubs.push(
      room.onMessage("dp_pitch_start", (msg: Record<string, unknown>) => {
        const nextPitchIdx = Number(msg.pitchIndex ?? 0);
        const fresh = stage !== "pitch" || nextPitchIdx !== activePitchIndex;
        stage = "pitch";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        categoryText = String(msg.category ?? categoryText);
        activePitchIndex = nextPitchIdx;
        pitchCount = Number(msg.pitchCount ?? 1);
        activePitch = (msg.pitch as PitchEntry) ?? null;
        activeStepIndex = Number(msg.stepIndex ?? 0);
        activeStep = (msg.step as PitchStep) ?? "location";
        floatingReactions = [];
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        const elapsed = Number(msg.elapsedMs ?? 0);
        if (activeStep === "location" && activePitch) {
          triggerLocationFlyIn(`${activePitch.playerId}-${activePitchIndex}`, elapsed);
        } else {
          showLocationFlyIn = false;
        }
        startClock(Number(msg.durationMs ?? 90_000), elapsed);
        if (fresh) playPitchStart();
      }),
    );

    unsubs.push(
      room.onMessage("dp_pitch_step", (msg: { pitchIndex?: number; stepIndex?: number; step?: PitchStep }) => {
        if (typeof msg.pitchIndex === "number" && msg.pitchIndex !== activePitchIndex) return;
        const nextStepIdx = Number(msg.stepIndex ?? activeStepIndex);
        const changed = nextStepIdx !== activeStepIndex;
        activeStepIndex = nextStepIdx;
        activeStep = (msg.step as PitchStep) ?? PITCH_STEPS[activeStepIndex] ?? "location";
        if (activeStep !== "location") {
          showLocationFlyIn = false;
          if (flyInTimer) {
            clearTimeout(flyInTimer);
            flyInTimer = null;
          }
        }
        if (changed) playSlideClick();
      }),
    );

    unsubs.push(
      room.onMessage("dp_reaction", (msg: PitchReactionEvent) => {
        if (stage !== "pitch") return;
        if (typeof msg.pitchIndex === "number" && msg.pitchIndex !== activePitchIndex) return;
        pushReaction(msg);
        playReactionPop(String(msg.kind ?? ""));
      }),
    );

    unsubs.push(
      room.onMessage("dp_voting_start", (msg: Record<string, unknown>) => {
        stage = "voting";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        categoryText = String(msg.category ?? categoryText);
        votingPitches = Array.isArray(msg.pitches) ? (msg.pitches as PitchEntry[]) : [];
        votedCount = Number(msg.votedCount ?? 0);
        totalVoters = Number(msg.totalVoters ?? 0);
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        startClock(Number(msg.durationMs ?? 35_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_voting_progress", (msg: { votedCount?: number; totalVoters?: number }) => {
        votedCount = Number(msg.votedCount ?? votedCount);
        totalVoters = Number(msg.totalVoters ?? totalVoters);
      }),
    );

    unsubs.push(
      room.onMessage("dp_round_result", (msg: Record<string, unknown>) => {
        const fresh = stage !== "results";
        stage = "results";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        categoryText = String(msg.category ?? categoryText);
        roundResults = Array.isArray(msg.results) ? (msg.results as PitchVoteResult[]) : [];
        winnerIds = Array.isArray(msg.winnerIds) ? (msg.winnerIds as string[]) : [];
        standings = Array.isArray(msg.standings) ? (msg.standings as PitchStandingsEntry[]) : [];
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        startClock(Number(msg.durationMs ?? 8_000), Number(msg.elapsedMs ?? 0));
        if (fresh && winnerIds.length > 0) playPitchFanfare();
      }),
    );

    unsubs.push(
      room.onMessage("dp_round_skipped", (msg: { reason?: string }) => {
        stage = "skipped";
        skippedReason = msg.reason ?? "Round skipped.";
      }),
    );
  });

  onDestroy(() => {
    for (const u of unsubs) u();
    if (clockHandle) clearInterval(clockHandle);
    if (flyInTimer) clearTimeout(flyInTimer);
    for (const t of reactionTimers) clearTimeout(t);
    reactionTimers.clear();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
  });

  $: playersList = state?.players ? [...state.players.values()].filter((p) => !p.sittingOut) : [];
  $: buildProgressPct = buildTotalCount > 0 ? Math.min(100, Math.round((buildDoneCount / buildTotalCount) * 100)) : 0;
  $: voteProgressPct = totalVoters > 0 ? Math.min(100, Math.round((votedCount / totalVoters) * 100)) : 0;
  $: topWinner = roundResults.find((r) => r.isWinner) ?? roundResults[0] ?? null;
</script>

<div
  class="theme-dark relative w-full h-full flex flex-col bg-[#0b0d1c] text-white overflow-hidden select-none p-[2.2vh] gap-[1.8vh]"
  style="--game-accent: #f43f5e; --game-accent-strong: #e11d48;"
  data-testid="dream-pitch-tv"
>
  {#if stage === "results" && winnerIds.length > 0}
    <Confetti />
  {/if}

  <!-- Top Stage Bar -->
  <header class="flex items-center justify-between gap-4 shrink-0 px-[1vw]">
    <div class="flex items-center gap-3 min-w-0">
      <Icon name="mark-dream-pitch" size={32} />
      <span class="display-title text-[clamp(1.3rem,3vh,2.2rem)] tracking-wider leading-none shrink-0">
        DREAM <span class="text-rose-400">PITCH</span>
      </span>
      <span class="chip text-[clamp(0.75rem,1.6vh,1rem)] bg-white/10 border-white/15 shrink-0">
        {isPractice ? "Practice Round" : `Round ${roundNum} / ${totalRounds}`}
      </span>
      {#if categoryText && stage !== "category"}
        <span class="chip text-[clamp(0.8rem,1.8vh,1.1rem)] bg-rose-500/20 border-rose-400/40 text-rose-200 font-bold truncate">
          {categoryText}
        </span>
      {/if}
    </div>

    <div class="flex items-center gap-3 shrink-0">
      {#if stage === "pitch" && activePitch}
        <span class="chip text-[clamp(0.8rem,1.8vh,1.1rem)] bg-amber-500/20 border-amber-400/40 text-amber-200 font-bold">
          Pitch {activePitchIndex + 1} of {pitchCount}
        </span>
      {/if}

      {#if stage !== "waiting" && stage !== "skipped"}
        <div
          class="px-4 py-1.5 rounded-full bg-white/10 border border-white/15 font-black tabular-nums text-[clamp(1rem,2.4vh,1.6rem)]"
          class:text-amber-300={remainingSecs <= 15}
        >
          {formatPitchTimer(remainingSecs)}
        </div>
      {/if}
    </div>
  </header>

  <!-- Main Stage Canvas -->
  <main class="relative flex-1 min-h-0 flex flex-col">
    <!-- ══ WAITING ══════════════════════════════════════════════════════════ -->
    {#if stage === "waiting"}
      <div class="flex-1 flex flex-col items-center justify-center gap-4 text-center">
        <Icon name="mark-dream-pitch" size={72} />
        <h1 class="display-title text-[clamp(2.5rem,7vh,5rem)]">DREAM PITCH</h1>
        <p class="text-[clamp(1rem,2.4vh,1.5rem)] text-white/70">Warming up the stage lights…</p>
      </div>

    <!-- ══ STAGE 1: CATEGORY PICKING ════════════════════════════════════════ -->
    {:else if stage === "category"}
      <div class="flex-1 flex flex-col items-center justify-center gap-[3vh] text-center px-[4vw]">
        <div class="flex items-center gap-4 px-6 py-3 rounded-full bg-white/10 border border-white/15">
          <PlayerIcon player={findPlayer(chooserId)} size={54} />
          <div class="text-left">
            <p class="text-[clamp(0.75rem,1.6vh,1rem)] uppercase tracking-widest text-rose-300 font-bold">
              Event Host
            </p>
            <p class="display-title text-[clamp(1.6rem,3.8vh,2.6rem)] leading-tight">{chooserName}</p>
          </div>
        </div>

        <h1 class="display-title text-[clamp(2.2rem,5.5vh,4rem)] leading-tight">
          Picking Tonight's <span class="text-amber-300">Event Category</span>…
        </h1>

        <div class="flex flex-wrap justify-center gap-2.5 max-w-[78vw]">
          {#each categorySuggestions as idea}
            <span class="px-4 py-2 rounded-full bg-white/8 border border-white/15 text-white/80 font-semibold text-[clamp(0.85rem,2vh,1.2rem)]">
              {idea}
            </span>
          {/each}
        </div>
      </div>

    <!-- ══ STAGE 1B: CATEGORY REVEAL ════════════════════════════════════════ -->
    {:else if stage === "category_reveal"}
      <div class="flex-1 flex flex-col items-center justify-center gap-[2.5vh] text-center px-[5vw] animate-pop-in">
        <span class="px-4 py-1.5 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-200 font-bold uppercase tracking-widest text-[clamp(0.85rem,2vh,1.2rem)]">
          {categoryAuto ? "House Pick" : `${chooserName} Chose`}
        </span>
        <h1 class="display-title text-[clamp(3rem,8.5vh,6.2rem)] leading-none text-rose-300 drop-shadow">
          {categoryText}
        </h1>
        <p class="text-[clamp(1rem,2.4vh,1.6rem)] text-white/75 max-w-[65vw]">
          Grab your phone! Build your <strong>Location</strong>, <strong>Activity GIF</strong>, and <strong>Outfit Drawing</strong>.
        </p>
      </div>

    <!-- ══ STAGE 2: BUILDING PITCHES ════════════════════════════════════════ -->
    {:else if stage === "build"}
      <div class="flex-1 flex flex-col justify-between gap-[2.5vh] px-[2vw] py-[1vh]">
        <div class="text-center space-y-[1vh]">
          <p class="text-[clamp(0.85rem,1.9vh,1.15rem)] uppercase tracking-widest text-rose-300 font-bold">
            Pitch Your Ideal
          </p>
          <h1 class="display-title text-[clamp(2.4rem,6vh,4.4rem)] leading-none">{categoryText}</h1>
        </div>

        <!-- 3-Part Reminder Strip -->
        <div class="grid grid-cols-3 gap-[1.8vw] max-w-[78vw] mx-auto w-full">
          <div class="rounded-2xl bg-teal-500/12 border border-teal-400/30 p-[2vh] flex items-center gap-3">
            <Icon name="globe" size={36} />
            <div>
              <p class="font-black text-[clamp(0.95rem,2.2vh,1.35rem)] text-teal-300">1. Location</p>
              <p class="text-[clamp(0.75rem,1.6vh,1rem)] text-white/70">Pin &amp; frame your spot on the globe</p>
            </div>
          </div>
          <div class="rounded-2xl bg-amber-500/12 border border-amber-400/30 p-[2vh] flex items-center gap-3">
            <Icon name="film" size={36} />
            <div>
              <p class="font-black text-[clamp(0.95rem,2.2vh,1.35rem)] text-amber-300">2. Activity GIF</p>
              <p class="text-[clamp(0.75rem,1.6vh,1rem)] text-white/70">Show the vibe with a GIF</p>
            </div>
          </div>
          <div class="rounded-2xl bg-rose-500/12 border border-rose-400/30 p-[2vh] flex items-center gap-3">
            <Icon name="palette" size={36} />
            <div>
              <p class="font-black text-[clamp(0.95rem,2.2vh,1.35rem)] text-rose-300">3. Outfit</p>
              <p class="text-[clamp(0.75rem,1.6vh,1rem)] text-white/70">Sketch what everyone's wearing</p>
            </div>
          </div>
        </div>

        <!-- Player Lock-In Status Board -->
        <div class="space-y-[1.5vh]">
          <div class="flex items-center justify-between max-w-[72vw] mx-auto text-[clamp(0.85rem,1.9vh,1.15rem)]">
            <span class="font-bold text-white/80">Pitches Locked In</span>
            <span class="font-black text-emerald-300">{buildDoneCount} / {buildTotalCount}</span>
          </div>
          <div class="h-3 rounded-full bg-white/10 max-w-[72vw] mx-auto overflow-hidden">
            <div
              class="h-full bg-gradient-to-r from-rose-500 via-amber-400 to-emerald-400 transition-all duration-300"
              style="width:{buildProgressPct}%;"
            ></div>
          </div>

          <div class="flex flex-wrap justify-center gap-2.5 pt-1 max-w-[82vw] mx-auto">
            {#each playersList as p (p.id)}
              {@const locked = submittedIds.has(p.id)}
              <div
                class="flex items-center gap-2 px-3.5 py-2 rounded-full border transition-all {locked ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-100' : 'bg-white/6 border-white/15 text-white/65'}"
              >
                <PlayerIcon player={p} size={28} />
                <span class="font-bold text-[clamp(0.85rem,1.8vh,1.1rem)]">{p.name}</span>
                {#if locked}
                  <span class="text-emerald-300 font-black">✓</span>
                {/if}
              </div>
            {/each}
          </div>
        </div>
      </div>

    <!-- ══ STAGE 3: LIVE PITCH PRESENTATION ═════════════════════════════════ -->
    {:else if stage === "pitch" && activePitch}
      <div class="flex-1 min-h-0 flex flex-col gap-[1.6vh]">
        <!-- Presenter Banner + 4-Step Progress Bar -->
        <div class="flex items-center justify-between gap-4 px-[1.2vw] py-[1.2vh] rounded-2xl bg-white/6 border border-white/12 shrink-0">
          <div class="flex items-center gap-3 min-w-0">
            <PlayerIcon player={findPlayer(activePitch.playerId)} size={48} />
            <div class="min-w-0">
              <p class="text-[clamp(0.7rem,1.5vh,0.95rem)] uppercase tracking-widest text-rose-300 font-bold">
                Now Pitching
              </p>
              <h2 class="display-title text-[clamp(1.5rem,3.4vh,2.4rem)] leading-none truncate">
                {activePitch.playerName}
              </h2>
            </div>
          </div>

          <!-- Slide stepper -->
          <div class="flex items-center gap-2 shrink-0">
            {#each PITCH_STEPS as sKey, idx}
              <div
                class="px-3.5 py-1.5 rounded-full text-[clamp(0.75rem,1.6vh,1rem)] font-bold border transition-all {idx === activeStepIndex ? 'bg-rose-500 text-white border-rose-300 scale-105' : idx < activeStepIndex ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-200' : 'bg-white/6 border-white/15 text-white/45'}"
              >
                {idx + 1}. {sKey === "location" ? "Location" : sKey === "activity" ? "Activity" : sKey === "outfit" ? "Outfit" : "Recap"}
              </div>
            {/each}
          </div>
        </div>

        <!-- Slide Stage Area -->
        <div class="relative flex-1 min-h-0 rounded-3xl overflow-hidden border border-white/15 bg-[#070b17]">
          <!-- SLIDE 0: LOCATION (World Map Fly-In → Street View + Docked 2D Map) -->
          {#if activeStep === "location"}
            {#if showLocationFlyIn}
              <div class="absolute inset-0">
                <StreetMatchMap
                  mode="tv_fly_in"
                  {mapillaryToken}
                  {stockLocations}
                  pinLat={activePitch.spot.lat}
                  pinLng={activePitch.spot.lng}
                  pinLabel={activePitch.spot.placeLabel}
                  {flyTargetKey}
                  flyDurationMs={2200}
                />
                <div class="absolute bottom-[3vh] left-1/2 -translate-x-1/2 px-6 py-2.5 rounded-full bg-black/75 border border-teal-400/50 backdrop-blur text-center">
                  <span class="text-xs uppercase tracking-widest text-teal-300 font-bold block">Part 1 • Location</span>
                  <span class="display-title text-[clamp(1.4rem,3.2vh,2.2rem)]">{activePitch.spot.placeLabel}</span>
                </div>
              </div>
            {:else}
              <div class="w-full h-full grid grid-cols-12 gap-[1.5vw] p-[1.8vh]">
                <!-- Big Street View -->
                <div class="col-span-8 relative rounded-2xl overflow-hidden border border-white/15 bg-black">
                  <StreetMatchViewer
                    spot={activePitch.spot}
                    {mapillaryToken}
                    {stockLocations}
                    interactive={false}
                  />
                </div>
                <!-- Side 2D Map + Location Placard -->
                <div class="col-span-4 flex flex-col gap-[1.5vh] min-h-0">
                  <div class="rounded-2xl bg-teal-500/15 border border-teal-400/40 p-[2vh] shrink-0">
                    <span class="text-[clamp(0.7rem,1.5vh,0.95rem)] font-bold uppercase tracking-widest text-teal-300">
                      Part 1 • The Location
                    </span>
                    <h3 class="display-title text-[clamp(1.5rem,3.4vh,2.4rem)] leading-tight mt-1">
                      {activePitch.spot.placeLabel}
                    </h3>
                  </div>
                  <div class="relative flex-1 min-h-0 rounded-2xl overflow-hidden border border-white/15">
                    <div class="absolute inset-0">
                      <StreetMatchMap
                        mode="tv_mini"
                        {mapillaryToken}
                        {stockLocations}
                        pinLat={activePitch.spot.lat}
                        pinLng={activePitch.spot.lng}
                        pinLabel={activePitch.spot.placeLabel}
                      />
                    </div>
                  </div>
                </div>
              </div>
            {/if}

          <!-- SLIDE 1: ACTIVITY GIF -->
          {:else if activeStep === "activity"}
            <div class="w-full h-full flex flex-col items-center justify-center gap-[2vh] p-[2.5vh] bg-gradient-to-br from-[#121029] via-[#1c132d] to-[#1a0f1f]">
              <span class="px-4 py-1 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-200 font-bold uppercase tracking-widest text-[clamp(0.8rem,1.8vh,1.1rem)]">
                Part 2 • The Activity
              </span>
              <div class="flex-1 min-h-0 w-full max-w-[66vw] rounded-3xl overflow-hidden border-2 border-amber-400/45 shadow-2xl bg-black">
                <NewsBroadcastMedia media={activePitch.media} variant="full" fit="contain" />
              </div>
              <p class="display-title text-[clamp(1.4rem,3.2vh,2.2rem)] text-amber-200">
                {activePitch.media.label}
              </p>
            </div>

          <!-- SLIDE 2: OUTFIT DRAWING -->
          {:else if activeStep === "outfit"}
            <div class="w-full h-full flex flex-col items-center justify-center gap-[2vh] p-[2.5vh] bg-gradient-to-br from-[#1b0e24] via-[#26112d] to-[#0f172a]">
              <span class="px-4 py-1 rounded-full bg-rose-500/20 border border-rose-400/40 text-rose-200 font-bold uppercase tracking-widest text-[clamp(0.8rem,1.8vh,1.1rem)]">
                Part 3 • The Outfit
              </span>
              <div class="flex-1 min-h-0 flex items-center justify-center">
                <DreamPitchDrawing
                  serialized={activePitch.outfitDesign}
                  alt={`${activePitch.playerName}'s outfit`}
                  class="h-full max-h-[54vh] rounded-3xl border-4 border-rose-400/50 shadow-2xl"
                />
              </div>
              <p class="text-[clamp(0.95rem,2.1vh,1.3rem)] text-white/75">
                Hand-designed by <strong class="text-white">{activePitch.playerName}</strong>
              </p>
            </div>

          <!-- SLIDE 3: FULL 3-PART PITCH RECAP -->
          {:else}
            <div class="w-full h-full flex flex-col justify-between p-[2.2vh] gap-[2vh] bg-gradient-to-br from-[#0e1326] to-[#1a0f24]">
              <div class="text-center shrink-0">
                <span class="text-[clamp(0.75rem,1.6vh,1rem)] font-bold uppercase tracking-widest text-emerald-300">
                  Closing Summary — {activePitch.playerName}'s {categoryText}
                </span>
              </div>

              <div class="flex-1 min-h-0 grid grid-cols-3 gap-[1.8vw]">
                <!-- Card 1: Location -->
                <div class="rounded-2xl border border-teal-400/35 bg-white/5 p-[1.5vh] flex flex-col gap-[1vh] min-h-0">
                  <span class="text-xs font-bold uppercase tracking-widest text-teal-300">1. Location</span>
                  <div class="flex-1 min-h-0 rounded-xl overflow-hidden">
                    <StreetMatchViewer
                      spot={activePitch.spot}
                      {mapillaryToken}
                      {stockLocations}
                      interactive={false}
                      compact={true}
                    />
                  </div>
                  <p class="font-bold text-[clamp(0.9rem,2vh,1.25rem)] truncate">{activePitch.spot.placeLabel}</p>
                </div>

                <!-- Card 2: Activity -->
                <div class="rounded-2xl border border-amber-400/35 bg-white/5 p-[1.5vh] flex flex-col gap-[1vh] min-h-0">
                  <span class="text-xs font-bold uppercase tracking-widest text-amber-300">2. Activity</span>
                  <div class="flex-1 min-h-0 rounded-xl overflow-hidden bg-black">
                    <NewsBroadcastMedia media={activePitch.media} variant="full" fit="cover" />
                  </div>
                  <p class="font-bold text-[clamp(0.9rem,2vh,1.25rem)] truncate">{activePitch.media.label}</p>
                </div>

                <!-- Card 3: Outfit -->
                <div class="rounded-2xl border border-rose-400/35 bg-white/5 p-[1.5vh] flex flex-col gap-[1vh] min-h-0">
                  <span class="text-xs font-bold uppercase tracking-widest text-rose-300">3. Outfit</span>
                  <div class="flex-1 min-h-0 flex items-center justify-center">
                    <DreamPitchDrawing
                      serialized={activePitch.outfitDesign}
                      alt={`${activePitch.playerName}'s outfit`}
                      class="h-full max-h-[38vh] rounded-xl border border-white/15"
                    />
                  </div>
                  <p class="font-bold text-[clamp(0.9rem,2vh,1.25rem)] text-center text-white/80">Signature Look</p>
                </div>
              </div>
            </div>
          {/if}

          <!-- Floating Crowd Reactions -->
          <div class="pointer-events-none absolute inset-y-0 right-4 w-56 overflow-hidden">
            {#each floatingReactions as rx (rx.id)}
              <div
                class="dp-float-rx absolute bottom-6 flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/70 border border-white/15 backdrop-blur-sm"
                style="right:{rx.offsetPct % 45}%;"
              >
                <span class="text-2xl leading-none">{rx.emoji}</span>
                <span class="text-xs font-bold text-white/90 truncate max-w-[90px]">{rx.senderName}</span>
              </div>
            {/each}
          </div>
        </div>
      </div>

    <!-- ══ STAGE 4: VOTING GALLERY ══════════════════════════════════════════ -->
    {:else if stage === "voting"}
      <div class="flex-1 min-h-0 flex flex-col gap-[1.8vh]">
        <div class="flex items-center justify-between gap-4 px-[1vw] shrink-0">
          <div>
            <span class="text-[clamp(0.75rem,1.6vh,1rem)] font-bold uppercase tracking-widest text-rose-300">
              All Pitches Complete — Cast Your Vote on Your Phone!
            </span>
            <h1 class="display-title text-[clamp(1.8rem,4.2vh,3rem)] leading-tight">
              Best {categoryText}?
            </h1>
          </div>

          <div class="w-56 space-y-1 shrink-0">
            <div class="flex justify-between text-xs font-bold">
              <span class="text-white/75">Votes In</span>
              <span class="text-emerald-300">{votedCount} / {totalVoters}</span>
            </div>
            <div class="h-2.5 rounded-full bg-white/10 overflow-hidden">
              <div
                class="h-full bg-gradient-to-r from-rose-500 to-emerald-400 transition-all duration-300"
                style="width:{voteProgressPct}%;"
              ></div>
            </div>
          </div>
        </div>

        <div
          class="flex-1 min-h-0 grid gap-[1.4vw] overflow-hidden"
          style="grid-template-columns: repeat({Math.min(Math.max(votingPitches.length, 2), 4)}, minmax(0, 1fr));"
        >
          {#each votingPitches as pitch (pitch.playerId)}
            <div class="rounded-2xl border border-white/15 bg-white/5 p-[1.4vh] flex flex-col gap-[1vh] min-h-0">
              <div class="flex items-center gap-2 shrink-0">
                <PlayerIcon player={findPlayer(pitch.playerId)} size={32} />
                <span class="font-black text-[clamp(0.95rem,2.1vh,1.3rem)] truncate">{pitch.playerName}</span>
              </div>

              <div class="rounded-xl bg-teal-500/15 border border-teal-400/30 px-2.5 py-1.5 shrink-0">
                <span class="text-[10px] font-bold uppercase text-teal-300 block">Location</span>
                <p class="text-[clamp(0.75rem,1.6vh,0.95rem)] font-semibold truncate">{pitch.spot.placeLabel}</p>
              </div>

              <div class="flex-1 min-h-0 grid grid-cols-2 gap-2">
                <div class="rounded-xl overflow-hidden border border-white/10 bg-black min-h-0">
                  <NewsBroadcastMedia media={pitch.media} variant="thumb" playing={true} />
                </div>
                <div class="flex items-center justify-center rounded-xl border border-white/10 bg-black/30 p-1 min-h-0">
                  <DreamPitchDrawing serialized={pitch.outfitDesign} class="h-full max-h-[22vh] rounded-lg" />
                </div>
              </div>
            </div>
          {/each}
        </div>
      </div>

    <!-- ══ STAGE 5: RESULTS & WINNER SHOWCASE ═══════════════════════════════ -->
    {:else if stage === "results"}
      <div class="flex-1 min-h-0 grid grid-cols-12 gap-[2vw] p-[0.5vh]">
        <!-- Winning Pitch Spotlight -->
        <div class="col-span-7 rounded-3xl border-2 border-amber-400/50 bg-gradient-to-br from-amber-500/15 via-rose-500/10 to-transparent p-[2.2vh] flex flex-col justify-between gap-[1.5vh] min-h-0">
          <div class="flex items-center justify-between gap-3 shrink-0">
            <div class="flex items-center gap-3 min-w-0">
              {#if topWinner}
                <PlayerIcon player={findPlayer(topWinner.playerId)} size={52} />
              {/if}
              <div class="min-w-0">
                <span class="text-xs font-bold uppercase tracking-widest text-amber-300">
                  {winnerIds.length > 1 ? "Co-Winners!" : "Winning Pitch 👑"}
                </span>
                <h2 class="display-title text-[clamp(1.8rem,4.4vh,3.2rem)] leading-none truncate">
                  {roundResults.filter((r) => r.isWinner).map((r) => r.playerName).join(" & ") || "Results"}
                </h2>
              </div>
            </div>
            {#if topWinner}
              <span class="px-4 py-1.5 rounded-full bg-amber-400/20 border border-amber-300/50 text-amber-200 font-black text-[clamp(0.95rem,2.2vh,1.4rem)] shrink-0">
                {topWinner.voteCount} {topWinner.voteCount === 1 ? "Vote" : "Votes"}
              </span>
            {/if}
          </div>

          {#if topWinner}
            <div class="flex-1 min-h-0 grid grid-cols-3 gap-[1.2vw]">
              <div class="rounded-2xl bg-black/35 border border-white/15 p-2.5 flex flex-col gap-1.5 min-h-0">
                <span class="text-[11px] font-bold uppercase text-teal-300">Location</span>
                <div class="flex-1 min-h-0 rounded-xl overflow-hidden">
                  <StreetMatchViewer
                    spot={topWinner.spot}
                    {mapillaryToken}
                    {stockLocations}
                    interactive={false}
                    compact={true}
                  />
                </div>
                <p class="text-xs font-bold truncate">{topWinner.spot.placeLabel}</p>
              </div>

              <div class="rounded-2xl bg-black/35 border border-white/15 p-2.5 flex flex-col gap-1.5 min-h-0">
                <span class="text-[11px] font-bold uppercase text-amber-300">Activity</span>
                <div class="flex-1 min-h-0 rounded-xl overflow-hidden bg-black">
                  <NewsBroadcastMedia media={topWinner.media} variant="full" />
                </div>
                <p class="text-xs font-bold truncate">{topWinner.media.label}</p>
              </div>

              <div class="rounded-2xl bg-black/35 border border-white/15 p-2.5 flex flex-col gap-1.5 min-h-0">
                <span class="text-[11px] font-bold uppercase text-rose-300">Outfit</span>
                <div class="flex-1 min-h-0 flex items-center justify-center">
                  <DreamPitchDrawing serialized={topWinner.outfitDesign} class="h-full max-h-[26vh] rounded-xl" />
                </div>
                <p class="text-xs font-bold text-center text-white/80">Winning Look</p>
              </div>
            </div>
          {/if}
        </div>

        <!-- Vote Tally & Round Standings -->
        <div class="col-span-5 rounded-3xl border border-white/15 bg-white/5 p-[2.2vh] flex flex-col gap-[1.5vh] min-h-0">
          <h3 class="display-title text-[clamp(1.4rem,3.2vh,2.2rem)] shrink-0">Round Results</h3>
          <div class="flex-1 min-h-0 overflow-y-auto space-y-2 pr-1">
            {#each roundResults as res (res.playerId)}
              <div
                class="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-2xl border {res.isWinner ? 'bg-amber-500/20 border-amber-400/50' : 'bg-white/5 border-white/10'}"
              >
                <div class="flex items-center gap-2.5 min-w-0">
                  <PlayerIcon player={findPlayer(res.playerId)} size={34} />
                  <div class="min-w-0">
                    <p class="font-bold text-[clamp(0.9rem,2vh,1.2rem)] truncate">
                      {res.playerName} {res.isWinner ? "👑" : ""}
                    </p>
                    <p class="text-xs text-white/60 truncate">{res.spot.placeLabel}</p>
                  </div>
                </div>
                <div class="text-right shrink-0">
                  <span class="font-black text-amber-300 text-[clamp(0.9rem,2vh,1.2rem)]">
                    {res.voteCount} {res.voteCount === 1 ? "vote" : "votes"}
                  </span>
                  <p class="text-xs font-bold text-emerald-300">+{res.roundPoints} pts</p>
                </div>
              </div>
            {/each}
          </div>

          {#if standings.length > 0}
            <div class="pt-2 border-t border-white/15 shrink-0">
              <p class="text-xs uppercase tracking-widest text-white/60 font-bold mb-1.5">Overall Standings</p>
              <div class="flex flex-wrap gap-2">
                {#each standings.slice(0, 5) as row (row.playerId)}
                  <span class="chip text-xs bg-white/10 border-white/15 font-bold">
                    #{row.rank} {row.playerName}: {row.total}
                  </span>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      </div>

    <!-- ══ SKIPPED ══════════════════════════════════════════════════════════ -->
    {:else if stage === "skipped"}
      <div class="flex-1 flex flex-col items-center justify-center gap-3 text-center">
        <h1 class="display-title text-[clamp(2rem,5vh,3.5rem)]">Round Skipped</h1>
        <p class="text-[clamp(1rem,2.4vh,1.5rem)] text-white/70">{skippedReason}</p>
      </div>
    {/if}
  </main>
  <TvSoundToggle {soundOn} testid="dp-tv-sound" on:click={toggleSound} />
</div>

<style>
  @keyframes dpFloatUp {
    0% {
      opacity: 0;
      transform: translateY(16px) scale(0.85);
    }
    15% {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
    80% {
      opacity: 1;
      transform: translateY(-160px) scale(1.05);
    }
    100% {
      opacity: 0;
      transform: translateY(-210px) scale(0.95);
    }
  }

  .dp-float-rx {
    animation: dpFloatUp 2.5s ease-out forwards;
  }
</style>
