<script lang="ts">
  /**
   * TV/Viewer component for "Medical Story" (registry-43). Display-only: it
   * never sends messages (a TV that joins mid-round gets the current phase
   * pushed by the server).
   *
   * Three columns at 1280×720: the patient's chart (the story so far) on
   * the left, the current beat in the middle, the leaderboard on the right.
   *   intro       the ambulance races in (siren)
   *   role vote   role cards, the timer and who has voted
   *   roles       patient, doctor and nurse cards flip in; bystanders below
   *   preview     the phase and its prompt, built on the earlier winners
   *   submission  the prompt, timer, who's in, and a phase-specific aside
   *   voting      anonymous entries in a seeded order (no names), who voted;
   *               a card whose writer left for good shrinks, greys and
   *               drops out, and the rest slide into its place
   *   drumroll    face-down cards jiggle over a heartbeat
   *   result      the winning card flips over, confetti, "+points", the
   *               line it adds to the chart, top-3 vote bars
   *   recap       the whole story on a clipboard, a line at a time
   *
   * Server messages listened: ms_intro, ms_role_phase, ms_roles_assigned,
   * ms_phase_preview, ms_submission_phase, ms_voting_phase, ms_entry_removed,
   * ms_progress, ms_results_pending, ms_phase_result, ms_round_recap,
   * round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import { flip } from "svelte/animate";
  import { fade } from "svelte/transition";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import MedicalStoryBodyModel from "../../components/MedicalStoryBodyModel.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import MedicalStoryGlyph from "../shared/MedicalStoryGlyph.svelte";
  import MedicalStoryChart from "../shared/MedicalStoryChart.svelte";
  import MedicalStoryDoneRow from "../shared/MedicalStoryDoneRow.svelte";
  import MedicalStoryAmbulance from "../shared/MedicalStoryAmbulance.svelte";
  import MedicalStoryHeartbeat from "../shared/MedicalStoryHeartbeat.svelte";
  import { installMedicalStoryAudioUnlock, playHeartbeat, playReveal, playSiren } from "../shared/medicalStoryFx";
  import {
    ALL_PHASES,
    META_GLYPH,
    PHASE_META,
    ROLE_META,
    asRole,
    createTicker,
    elapsedMs,
    phaseBoostCopy,
    phasePrompt,
    prefersReducedMotion,
    roleHolder,
    storyCast,
    storyLine,
    storyLines,
    type GamePhase,
    type HistoryEntry,
    type PhaseResult,
    type Progress,
    type RecapTimelineEntry,
    type Role,
    type StoryEntry,
    type StoryPayload,
  } from "../shared/medicalStory";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase tracking ──────────────────────────────────────────────
  type SubPhase =
    | "waiting"
    | "intro"
    | "role_voting"
    | "roles_assigned"
    | "phase_preview"
    | "submission"
    | "voting"
    | "results_pending"
    | "phase_result"
    | "round_recap";
  type Timed = { durationMs: number; serverTimestamp: number };
  const MAIN_ROLE_LIST: Role[] = ["patient", "doctor", "nurse"];
  let subPhase: SubPhase = "waiting";
  let practiceRound = false;

  // ── Story context ───────────────────────────────────────────────────
  let roles: Record<string, string> = {};
  let history: HistoryEntry[] = [];
  let phases: GamePhase[] = [...ALL_PHASES];
  let currentPhase: GamePhase = "complaint";

  // ── Timer (M15) and progress (M3) ───────────────────────────────────
  let secs = 0;
  let timerTotal = 1;
  const ticker = createTicker((left) => (secs = left));
  let progress: Progress | null = null;

  // ── Phase data ──────────────────────────────────────────────────────
  let funnyTests: string[] = [];
  let catchphraseExamples: string[] = [];
  let procedureActions: string[] = [];
  let votingSubmissions: StoryEntry[] = [];
  let pendingCount = 0;
  /** Shown in place of the vote subtitle for a few seconds after a card leaves. */
  let withdrawnNotice = "";
  let withdrawnTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Phase result ────────────────────────────────────────────────────
  let phaseResults: PhaseResult[] = [];
  let phaseWinner: PhaseResult | null = null;
  /** G43-1: every tied first-place entry (empty when nobody voted). */
  let tiedWinners: PhaseResult[] = [];
  let resultCanon: PhaseResult | null = null;
  let phasePoints: Record<string, number> = {};
  const TIES_SHOWN = 6;
  /** Phases already celebrated (a resync replays the result). */
  let celebrated = new Set<string>();
  let showConfetti = false;

  // ── Leaderboard (V6) ────────────────────────────────────────────────
  /** This round's points so far (the result payload's `roundScores`). */
  let liveRoundScores: Record<string, number> = {};
  /** Bumped when a row gains points, replaying its underline flash. */
  let flashKeys: Record<string, number> = {};

  // ── Recap ───────────────────────────────────────────────────────────
  let recapTimeline: RecapTimelineEntry[] = [];
  let recapRevealed = 0;
  let recapTimer: ReturnType<typeof setInterval> | null = null;

  // ── Round skipped ───────────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

  let innerHeight = 720;

  // ── Helpers ──────────────────────────────────────────────────────────

  function playerOf(id: string): PlayerState | undefined {
    return state.players.get(id);
  }

  function getPlayerName(id: string): string {
    return state.players.get(id)?.name ?? "Someone";
  }

  function applyStory(data: StoryPayload) {
    if (data.roles) roles = data.roles;
    if (data.history) history = data.history;
    if (data.phases && data.phases.length > 0) phases = data.phases;
  }

  function startTimer(data: Timed) {
    timerTotal = Math.max(1, data.durationMs / 1000);
    ticker.start(data.serverTimestamp, data.durationMs);
  }

  function clearWithdrawnNotice() {
    withdrawnNotice = "";
    if (withdrawnTimer) {
      clearTimeout(withdrawnTimer);
      withdrawnTimer = null;
    }
  }

  /** A withdrawn card: it shrinks, tips and greys out (a fade under reduced motion). */
  function withdraw(node: Element, { duration = 480 }: { duration?: number } = {}) {
    if (prefersReducedMotion()) return fade(node, { duration: 200 });
    return {
      duration,
      css: (t: number) => {
        const u = 1 - t;
        return `opacity: ${Math.min(1, t * 1.6)}; transform: scale(${0.78 + 0.22 * t}) rotate(${-5 * u}deg); filter: grayscale(${u});`;
      },
    };
  }

  function stopTimers() {
    ticker.stop();
    if (recapTimer) {
      clearInterval(recapTimer);
      recapTimer = null;
    }
  }

  function applyRoundScores(next: Record<string, number>) {
    const keys = { ...flashKeys };
    for (const [id, points] of Object.entries(next)) {
      if ((liveRoundScores[id] ?? 0) < points) keys[id] = (keys[id] ?? 0) + 1;
    }
    flashKeys = keys;
    liveRoundScores = { ...next };
  }

  // ── Message handlers ─────────────────────────────────────────────────

  function onIntro(data: StoryPayload & Timed & { practice?: boolean }) {
    subPhase = "intro";
    practiceRound = Boolean(data.practice);
    roundSkipped = false;
    progress = null;
    phaseResults = [];
    phaseWinner = null;
    tiedWinners = [];
    resultCanon = null;
    liveRoundScores = {};
    celebrated = new Set();
    applyStory(data);
    stopTimers();
    playSiren();
  }

  function onRolePhase(data: StoryPayload & Timed) {
    subPhase = "role_voting";
    progress = null;
    applyStory(data);
    startTimer(data);
  }

  function onRolesAssigned(data: StoryPayload & Timed & { practice?: boolean }) {
    subPhase = "roles_assigned";
    practiceRound = Boolean(data.practice);
    progress = null;
    applyStory(data);
    stopTimers();
  }

  function onPhasePreview(data: StoryPayload & Timed & { phase: GamePhase }) {
    subPhase = "phase_preview";
    currentPhase = data.phase;
    progress = null;
    applyStory(data);
    startTimer(data);
  }

  function onSubmissionPhase(
    data: StoryPayload & Timed & { phase: GamePhase; tests?: string[]; promptExamples?: string[]; actions?: string[] },
  ) {
    subPhase = "submission";
    currentPhase = data.phase;
    funnyTests = data.tests ?? [];
    catchphraseExamples = data.promptExamples ?? [];
    procedureActions = data.actions ?? [];
    progress = null;
    applyStory(data);
    startTimer(data);
  }

  function onVotingPhase(data: StoryPayload & Timed & { phase: GamePhase; submissions: StoryEntry[] }) {
    subPhase = "voting";
    currentPhase = data.phase;
    votingSubmissions = data.submissions;
    clearWithdrawnNotice();
    progress = null;
    applyStory(data);
    startTimer(data);
  }

  /**
   * An author left for good mid-vote: their card leaves the grid now (the
   * rest slide over). `removedIds` covers a card still keyed by the writer's
   * pre-refresh id. During the drumroll the face-down fan loses a card.
   */
  function onEntryRemoved(data: { phase?: GamePhase; stage?: string; removedId?: string; removedIds?: string[]; entryCount?: number } = {}) {
    if (data.phase !== currentPhase) return;
    if (subPhase === "results_pending") {
      if (typeof data.entryCount === "number") pendingCount = Math.max(1, data.entryCount);
      return;
    }
    if (subPhase !== "voting") return;
    const gone = new Set([...(data.removedIds ?? []), ...(data.removedId ? [data.removedId] : [])]);
    if (!votingSubmissions.some((s) => gone.has(s.playerId))) return;
    votingSubmissions = votingSubmissions.filter((s) => !gone.has(s.playerId));
    withdrawnNotice = "An entry was withdrawn: its writer left";
    if (withdrawnTimer) clearTimeout(withdrawnTimer);
    withdrawnTimer = setTimeout(() => {
      withdrawnNotice = "";
      withdrawnTimer = null;
    }, 4_000);
  }

  function onProgress(data: Progress) {
    progress = data;
  }

  function onResultsPending(data: StoryPayload & Timed & { phase: GamePhase; entryCount?: number }) {
    subPhase = "results_pending";
    currentPhase = data.phase;
    clearWithdrawnNotice();
    pendingCount = Math.max(1, data.entryCount ?? votingSubmissions.length);
    progress = null;
    applyStory(data);
    stopTimers();
  }

  function onPhaseResult(
    data: StoryPayload & {
      phase: GamePhase;
      results: PhaseResult[];
      phaseWinner: PhaseResult | null;
      phaseWinners?: PhaseResult[];
      canon?: PhaseResult | null;
      points: Record<string, number>;
      roundScores?: Record<string, number>;
    },
  ) {
    subPhase = "phase_result";
    currentPhase = data.phase;
    phaseResults = data.results;
    phaseWinner = data.phaseWinner;
    tiedWinners = data.phaseWinners ?? (data.phaseWinner ? [data.phaseWinner] : []);
    resultCanon = data.canon ?? data.phaseWinner ?? null;
    phasePoints = data.points;
    // Idempotent: a replayed result (resync) carries the same running total.
    if (!practiceRound && data.roundScores) applyRoundScores(data.roundScores);
    applyStory(data);
    stopTimers();

    showConfetti = false;
    if (!celebrated.has(data.phase)) {
      celebrated = new Set(celebrated).add(data.phase);
      if (tiedWinners.length > 0) {
        showConfetti = true;
        playReveal();
      }
    }
  }

  function onRoundRecap(
    data: StoryPayload & Partial<Timed> & { scores?: Record<string, number>; recapTimeline?: RecapTimelineEntry[] },
  ) {
    // GX-02: a replayed recap (resync push) must not restart the reveal.
    const replay = subPhase === "round_recap";
    subPhase = "round_recap";
    recapTimeline = data.recapTimeline ?? [];
    if (data.scores) applyRoundScores(data.scores);
    applyStory(data);
    if (replay && recapTimer) return;
    stopTimers();

    const receivedAt = Date.now();
    const serverTs = data.serverTimestamp ?? receivedAt;
    const duration = data.durationMs ?? 12_000;
    let last = -1;
    const tick = () => {
      if (recapTimeline.length === 0) {
        recapRevealed = phases.length;
      } else {
        const elapsed = elapsedMs(Date.now(), serverTs, receivedAt, duration);
        recapRevealed = recapTimeline.filter((entry) => elapsed >= entry.revealAtMs).length;
      }
      if (recapRevealed !== last) {
        last = recapRevealed;
        if (recapRevealed > 0) playHeartbeat();
      }
      if (recapRevealed >= phases.length && recapTimer) {
        clearInterval(recapTimer);
        recapTimer = null;
      }
    };
    recapRevealed = 0;
    recapTimer = setInterval(tick, 150);
    tick();
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
    liveRoundScores = {};
    stopTimers();
  }

  // ── Reactive state ───────────────────────────────────────────────────
  $: cast = storyCast(roles, (id) => state.players.get(id)?.name);
  $: lines = storyLines(history, cast, phases);
  $: prompt = phasePrompt(currentPhase, history, cast);
  $: meta = PHASE_META[currentPhase];
  $: partNumber = Math.max(1, phases.indexOf(currentPhase) + 1);
  $: boostCopy = phaseBoostCopy(currentPhase);
  $: votingCompact = votingSubmissions.length > 6;
  $: sticker = Math.round(Math.min(44, Math.max(28, innerHeight * 0.055)));
  $: showSidebar = subPhase !== "waiting" && subPhase !== "intro" && subPhase !== "round_recap" && !roundSkipped;
  $: mainCast = MAIN_ROLE_LIST
    .map((role) => ({ role, id: roleHolder(roles, role) }))
    .filter((entry): entry is { role: Role; id: string } => Boolean(entry.id));
  $: bystanders = Object.entries(roles).filter(([, role]) => asRole(role) === "bystander").map(([id]) => id);

  $: sortedPhaseResults = [...phaseResults].sort((a, b) => {
    if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
    return getPlayerName(a.playerId).localeCompare(getPlayerName(b.playerId));
  });
  $: topPhaseResults = sortedPhaseResults.slice(0, 3);
  $: maxVotes = Math.max(1, ...phaseResults.map((r) => r.voteCount));
  $: resultLine = resultCanon ? storyLine(currentPhase, resultCanon, cast, !phaseWinner) : null;
  $: fanCount = Math.min(8, pendingCount);
  $: fanCards = Array.from({ length: fanCount }, (_, i) => ({
    i,
    angle: fanCount > 1 ? -14 + (28 * i) / (fanCount - 1) : 0,
  }));

  // Points are banked into player.score at round end: drop the running total
  // then so the next round never starts with last round's "+N".
  $: if (state.phase !== "in_round" && Object.keys(liveRoundScores).length > 0) liveRoundScores = {};

  $: sidebarPlayers = [...state.players.values()]
    .map((player) => {
      const pending = state.phase === "in_round" ? liveRoundScores[player.id] ?? 0 : 0;
      return { player, displayScore: player.score + pending, pendingScore: pending };
    })
    .sort((a, b) => {
      if (b.displayScore !== a.displayScore) return b.displayScore - a.displayScore;
      return a.player.name.localeCompare(b.player.name);
    });

  // ── Lifecycle ────────────────────────────────────────────────────────

  let removeAudioUnlock: (() => void) | null = null;

  onMount(() => {
    // GX-02: displays never send messages. A TV that (re)joined mid-round
    // gets the current phase pushed by the server shortly after it joins.
    removeAudioUnlock = installMedicalStoryAudioUnlock();

    unsubs = [
      room.onMessage("ms_intro", onIntro),
      room.onMessage("ms_role_phase", onRolePhase),
      room.onMessage("ms_roles_assigned", onRolesAssigned),
      room.onMessage("ms_phase_preview", onPhasePreview),
      room.onMessage("ms_submission_phase", onSubmissionPhase),
      room.onMessage("ms_voting_phase", onVotingPhase),
      room.onMessage("ms_entry_removed", onEntryRemoved),
      room.onMessage("ms_progress", onProgress),
      room.onMessage("ms_results_pending", onResultsPending),
      room.onMessage("ms_phase_result", onPhaseResult),
      room.onMessage("ms_round_recap", onRoundRecap),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    stopTimers();
    clearWithdrawnNotice();
    removeAudioUnlock?.();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<svelte:window bind:innerHeight />

<div
  class="ms-tv flex-1 flex min-h-0"
  style="--game-accent: #14b8a6; --game-accent-strong: #0d9488;"
  data-testid="medical-story-tv"
  data-subphase={roundSkipped ? "round_skipped" : subPhase}
>
  <!-- ── Left: the patient's chart so far (M1 / V1) ─────────────────── -->
  {#if showSidebar}
    <aside class="ms-left w-72 flex-shrink-0 border-r border-app-strong bg-app-overlay px-4 pb-4 pt-14 flex flex-col gap-[1.6vh] overflow-hidden" data-testid="ms-tv-story">
      <div>
        <p class="eyebrow">{practiceRound ? "Practice patient" : "The story so far"}</p>
        {#if mainCast.length > 0}
          <ul class="mt-[1vh] space-y-[0.6vh]">
            {#each mainCast as member (member.role)}
              <li class="flex items-center gap-2 text-[clamp(0.78rem,1.9vh,0.95rem)]">
                <MedicalStoryGlyph glyph={ROLE_META[member.role].glyph} size="1.2em" />
                <span class="font-semibold text-app-muted w-[4.6em]">{ROLE_META[member.role].label}</span>
                <PlayerIcon player={playerOf(member.id)} size={20} />
                <span class="truncate font-bold text-app-primary">{getPlayerName(member.id)}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </div>
      <MedicalStoryChart {lines} {phases} variant="sidebar" />
    </aside>
  {/if}

  <!-- Main area. A TV can't scroll: every beat is sized in vh and capped. -->
  <div class="flex-1 min-w-0 min-h-0 overflow-hidden flex flex-col items-center justify-center px-8 py-[4vh]">

    {#if roundSkipped}
      <div class="text-center space-y-[2vh]" data-testid="ms-tv-skipped">
        <IconTile name="close" size="clamp(4rem, 12vh, 6rem)" />
        <h2 class="ms-tv-display">Round skipped</h2>
        <p class="text-[clamp(1.1rem,3vh,1.5rem)] text-app-secondary">{skipReason}</p>
      </div>

    {:else if subPhase === "waiting" || subPhase === "intro"}
      <!-- ── The ambulance arrives (M6 / V3) ─────────────────────────── -->
      <div class="flex flex-col items-center gap-[3vh] text-center" data-testid="ms-tv-intro">
        <MedicalStoryAmbulance width="clamp(16rem, 42vh, 26rem)" drive={subPhase === "intro"} />
        <h2 class="ms-tv-display ms-rise" style="animation-delay: 700ms">Patient <span class="pop">incoming!</span></h2>
        <p class="text-[clamp(1rem,3vh,1.5rem)] text-app-muted ms-rise" style="animation-delay: 950ms">
          {practiceRound ? "Practice round: one complaint, no points." : "Preparing the emergency room…"}
        </p>
      </div>

    {:else if subPhase === "role_voting"}
      <!-- ── Role vote ───────────────────────────────────────────────── -->
      <div class="w-full max-w-3xl flex flex-col items-center gap-[3vh] text-center" data-testid="ms-tv-role-vote">
        <div class="flex items-center gap-5">
          <IconTile name="team" size="clamp(3.5rem, 10vh, 5rem)" />
          <div class="text-left">
            <h2 class="ms-tv-display">Assign roles</h2>
            <p class="text-[clamp(1rem,2.8vh,1.4rem)] text-app-secondary">Vote on your phones!</p>
          </div>
          <p class="ms-tv-clock" class:hot={secs <= 10}>{Math.ceil(secs)}</p>
        </div>
        <div class="grid w-full grid-cols-3 gap-[2vh]">
          {#each MAIN_ROLE_LIST as role, i (role)}
            <div class="ms-role-tile panel ms-rise" style="animation-delay: {i * 90}ms">
              <MedicalStoryGlyph glyph={ROLE_META[role].glyph} tile size="clamp(3rem, 9vh, 4.5rem)" />
              <p class="text-[clamp(1.2rem,3.4vh,1.75rem)] font-black text-app-primary">{ROLE_META[role].label}</p>
              <p class="text-[clamp(0.8rem,2vh,1rem)] text-app-muted">Vote ×2 in the {PHASE_META[ROLE_META[role].bonusPhase ?? "complaint"].short.toLowerCase()}</p>
            </div>
          {/each}
        </div>
        {#if progress && progress.expectedIds.length > 0}
          <div class="flex flex-col items-center gap-[1.2vh]" data-testid="ms-tv-progress">
            <MedicalStoryDoneRow expectedIds={progress.expectedIds} doneIds={progress.doneIds} {playerOf} size={sticker} />
            <p class="text-[clamp(0.9rem,2.2vh,1.1rem)] font-semibold text-app-muted">{progress.doneIds.length} of {progress.expectedIds.length} voted</p>
          </div>
        {/if}
      </div>

    {:else if subPhase === "roles_assigned"}
      <!-- ── Roles (V5): the three cards flip in, bystanders fade in ──── -->
      <div class="w-full max-w-4xl flex flex-col items-center gap-[3.5vh] text-center" data-testid="ms-tv-roles">
        <h2 class="ms-tv-display">{practiceRound ? "Practice roles" : "Roles assigned!"}</h2>
        <div class="grid w-full grid-cols-3 gap-[2.5vh]">
          {#each mainCast as member, i (member.role)}
            <div class="ms-cast-card ms-cast-{member.role} ms-flip-in" style="animation-delay: {i * 300}ms" data-testid="ms-tv-role-card" data-role={member.role}>
              <div class="flex items-center justify-center gap-3">
                <MedicalStoryGlyph glyph={ROLE_META[member.role].glyph} tile size="clamp(2.5rem, 7vh, 3.5rem)" />
                <PlayerIcon player={playerOf(member.id)} size={Math.round(Math.min(72, innerHeight * 0.1))} />
              </div>
              <p class="mt-[1.2vh] truncate text-[clamp(1.3rem,3.8vh,2rem)] font-black text-app-primary">{getPlayerName(member.id)}</p>
              <p class="ms-cast-label">{ROLE_META[member.role].label}</p>
              <p class="text-[clamp(0.75rem,1.9vh,0.95rem)] text-app-muted">Vote ×2 in the {PHASE_META[ROLE_META[member.role].bonusPhase ?? "complaint"].short.toLowerCase()}</p>
            </div>
          {/each}
        </div>
        {#if bystanders.length > 0}
          <div class="flex flex-wrap items-center justify-center gap-2 ms-rise" style="animation-delay: 1100ms">
            <span class="eyebrow mr-1 flex items-center gap-1.5"><MedicalStoryGlyph glyph={ROLE_META.bystander.glyph} size="1.3em" /> Bystanders</span>
            {#each bystanders.slice(0, 9) as id (id)}
              <span class="chip"><PlayerIcon player={playerOf(id)} size={20} />{getPlayerName(id)}</span>
            {/each}
            {#if bystanders.length > 9}<span class="chip">+{bystanders.length - 9}</span>{/if}
          </div>
        {/if}
      </div>

    {:else if subPhase === "phase_preview"}
      <!-- ── Preview: the prompt, built on the story (V9) ─────────────── -->
      <div class="w-full max-w-3xl flex flex-col items-center gap-[2.5vh] text-center" data-testid="ms-tv-preview">
        {#key currentPhase}
          <span class="animate-pop-in"><MedicalStoryGlyph glyph={meta.glyph} tile size="clamp(4rem, 13vh, 6.5rem)" /></span>
        {/key}
        <p class="eyebrow">{practiceRound ? "Practice · " : ""}Part {partNumber} of {phases.length} · Next up</p>
        <h2 class="ms-tv-display">{meta.label}</h2>
        <p class="ms-tv-prompt">{prompt.headline}</p>
        <p class="text-[clamp(1rem,2.6vh,1.3rem)] text-app-muted">{prompt.detail}</p>
        {#if boostCopy}
          <p class="text-[clamp(0.8rem,2vh,1rem)] font-semibold uppercase tracking-widest text-app-muted">{boostCopy}</p>
        {/if}
        <div class="ms-meter w-[40%]" aria-hidden="true"><span style="transform: scaleX({Math.min(1, secs / timerTotal)})"></span></div>
      </div>

    {:else if subPhase === "submission"}
      <!-- ── Submissions ─────────────────────────────────────────────── -->
      <div class="w-full max-w-5xl flex flex-col gap-[2.5vh]" data-testid="ms-tv-submission">
        <div class="flex items-center gap-5">
          <MedicalStoryGlyph glyph={meta.glyph} tile size="clamp(3.25rem, 10vh, 4.75rem)" />
          <div class="min-w-0 flex-1">
            <p class="eyebrow">{practiceRound ? "Practice · " : ""}Part {partNumber} of {phases.length} · Write it on your phones</p>
            <p class="ms-tv-prompt text-left">{prompt.headline}</p>
          </div>
          <p class="ms-tv-clock" class:hot={secs <= 10}>{Math.ceil(secs)}</p>
        </div>

        {#if progress && progress.expectedIds.length > 0}
          <div class="flex items-center justify-center gap-4" data-testid="ms-tv-progress">
            <MedicalStoryDoneRow expectedIds={progress.expectedIds} doneIds={progress.doneIds} {playerOf} size={sticker} />
            <p class="whitespace-nowrap text-[clamp(0.9rem,2.2vh,1.1rem)] font-semibold text-app-muted">{progress.doneIds.length} of {progress.expectedIds.length} in</p>
          </div>
        {/if}

        {#if currentPhase === "complaint"}
          <div class="flex items-center justify-center gap-6">
            <div class="w-[38%] min-w-0"><MedicalStoryBodyModel sizeClass="h-[40vh] w-full" /></div>
            <p class="max-w-xs text-[clamp(1rem,2.8vh,1.4rem)] text-app-secondary">{prompt.detail}</p>
          </div>
        {:else if currentPhase === "diagnosis"}
          <div class="ms-aside panel">
            <p class="flex items-center justify-center gap-2 text-[clamp(1rem,2.6vh,1.3rem)] font-bold text-app-primary"><MedicalStoryGlyph glyph={META_GLYPH.tests} /> Optional tests to back it up</p>
            <div class="mt-[1.5vh] flex flex-wrap justify-center gap-2">
              {#each funnyTests as test (test)}
                <span class="chip">{test}</span>
              {/each}
            </div>
          </div>
        {:else if currentPhase === "catchphrase"}
          <div class="ms-aside panel">
            <p class="ms-tv-brag">“That's why they call me <span class="ms-blank">______</span>.”</p>
            {#if catchphraseExamples.length > 0}
              <div class="mt-[1.5vh] flex flex-wrap justify-center gap-2">
                {#each catchphraseExamples as example (example)}
                  <span class="chip">{example}</span>
                {/each}
              </div>
            {/if}
          </div>
        {:else}
          <div class="ms-aside panel">
            <p class="flex items-center justify-center gap-2 text-[clamp(1rem,2.6vh,1.3rem)] font-bold text-app-primary"><MedicalStoryGlyph glyph={META_GLYPH.action} /> Pick the move</p>
            <div class="mt-[1.5vh] flex flex-wrap justify-center gap-2">
              {#each procedureActions as actionName (actionName)}
                <span class="chip">{actionName}</span>
              {/each}
            </div>
          </div>
        {/if}
      </div>

    {:else if subPhase === "voting"}
      <!-- ── Voting: anonymous, seeded order (M2 / V7) ────────────────── -->
      <div class="flex w-full max-w-5xl min-h-0 flex-col gap-[2.2vh]" data-testid="ms-tv-voting">
        <div class="flex flex-none items-center gap-5">
          <MedicalStoryGlyph glyph={meta.glyph} tile size="clamp(3rem, 9vh, 4.25rem)" />
          <div class="min-w-0 flex-1">
            <h2 class="text-[clamp(1.5rem,4.6vh,2.25rem)] font-black text-app-primary">Vote: {meta.label}</h2>
            {#if withdrawnNotice}
              <p class="ms-tv-withdrawn animate-pop-in" role="status" data-testid="ms-tv-withdrawn">
                <Icon name="walk" size="1.1em" /> {withdrawnNotice}
              </p>
            {:else}
              <p class="text-[clamp(0.8rem,2vh,1rem)] font-semibold uppercase tracking-widest text-app-muted">{boostCopy || "Pick your favourite on your phone"}</p>
            {/if}
          </div>
          <p class="ms-tv-clock" class:hot={secs <= 10}>{Math.ceil(secs)}</p>
        </div>

        <div class="relative grid w-full min-h-0 {votingCompact ? 'grid-cols-3 gap-[1.2vh]' : 'grid-cols-2 gap-[1.8vh]'}" data-testid="ms-tv-vote-grid">
          {#each votingSubmissions as sub, i (sub.playerId)}
            <div
              class="ms-entry-card ms-rise {votingCompact ? 'compact' : ''}"
              style="animation-delay: {i * 60}ms"
              data-testid="ms-tv-vote-card"
              data-entry={sub.playerId}
              animate:flip={{ duration: 420 }}
              out:withdraw
            >
              <p class="ms-entry-text">“{sub.text}”</p>
              {#if sub.bodyPart || sub.action || (sub.tests && sub.tests.length > 0)}
                <p class="mt-[0.6vh] flex items-center gap-1.5 truncate text-[clamp(0.75rem,1.9vh,0.95rem)] text-app-muted">
                  {#if sub.bodyPart}<MedicalStoryGlyph glyph={META_GLYPH.bodyPart} /> {sub.bodyPart}{/if}
                  {#if sub.action}<MedicalStoryGlyph glyph={META_GLYPH.action} /> {sub.action}{/if}
                  {#if sub.tests && sub.tests.length > 0}<MedicalStoryGlyph glyph={META_GLYPH.tests} /> {sub.tests.join(", ")}{/if}
                </p>
              {/if}
            </div>
          {/each}
        </div>

        {#if progress && progress.expectedIds.length > 0}
          <div class="flex flex-none items-center justify-center gap-4" data-testid="ms-tv-progress">
            <MedicalStoryDoneRow expectedIds={progress.expectedIds} doneIds={progress.doneIds} {playerOf} size={sticker} />
            <p class="whitespace-nowrap text-[clamp(0.9rem,2.2vh,1.1rem)] font-semibold text-app-muted">{progress.doneIds.length} of {progress.expectedIds.length} voted</p>
          </div>
        {/if}
      </div>

    {:else if subPhase === "results_pending"}
      <!-- ── Drumroll (V2): face-down cards jiggle over a heartbeat ──── -->
      <div class="flex flex-col items-center gap-[3vh] text-center" data-testid="ms-tv-pending">
        <div class="ms-fan" aria-hidden="true">
          {#each fanCards as card (card.i)}
            <span class="ms-fan-slot" style="--a:{card.angle}deg" out:fade={{ duration: 300 }}>
              <span class="ms-fan-card" style="animation-delay: {card.i * 80}ms"></span>
            </span>
          {/each}
        </div>
        <MedicalStoryHeartbeat size="clamp(3.5rem, 10vh, 5rem)" onBeat={playHeartbeat} />
        <h2 class="ms-tv-display">The results <span class="pop">are in…</span></h2>
        <p class="text-[clamp(1rem,2.8vh,1.4rem)] text-app-muted">Which {meta.short.toLowerCase()} makes the chart?</p>
      </div>

    {:else if subPhase === "phase_result"}
      <!-- ── Result (V2): the flip, confetti, points, the chart line ──── -->
      <div class="w-full max-w-5xl flex flex-col items-center gap-[2.2vh] text-center" data-testid="ms-tv-result">
        {#if showConfetti}
          <Confetti count={40} />
        {/if}
        <div class="flex items-center gap-4">
          <MedicalStoryGlyph glyph={meta.glyph} tile size="clamp(2.75rem, 8vh, 3.75rem)" />
          <h2 class="text-[clamp(1.6rem,5vh,2.5rem)] font-black text-app-primary">
            {meta.short}: {tiedWinners.length > 1 ? "it's a tie!" : tiedWinners.length === 1 ? "the winner" : "no votes"}
          </h2>
        </div>

        {#if tiedWinners.length > 1}
          <div class="mt-[1.2vh] grid w-full gap-[1.8vh]" style="grid-template-columns: repeat({Math.min(tiedWinners.length, 3)}, minmax(0, 1fr));">
            {#each tiedWinners.slice(0, TIES_SHOWN) as winner, i (winner.playerId)}
              <div class="ms-winner-card ms-flip-in" style="animation-delay: {i * 160}ms" data-testid="ms-tv-winner-card">
                <p class="ms-winner-text line-clamp-3">“{winner.text}”</p>
                <p class="mt-[1vh] flex items-center justify-center gap-2 text-[clamp(0.85rem,2.1vh,1.05rem)] text-app-secondary">
                  <PlayerIcon player={playerOf(winner.playerId)} size={24} /> {getPlayerName(winner.playerId)}
                </p>
                <span class="ms-points-rise">+{phasePoints[winner.playerId] ?? 0}</span>
              </div>
            {/each}
          </div>
          {#if tiedWinners.length > TIES_SHOWN}
            <p class="text-sm text-app-muted">+{tiedWinners.length - TIES_SHOWN} more tied entries also score</p>
          {/if}
        {:else if phaseWinner}
          <div class="mt-[1.2vh] flex w-full items-center justify-center gap-[3vw]">
            {#if currentPhase === "complaint" && phaseWinner.bodyPart}
              <div class="w-[30%] min-w-0"><MedicalStoryBodyModel selectedPart={phaseWinner.bodyPart} sizeClass="h-[28vh] w-full" /></div>
            {/if}
            <div class="ms-winner-card ms-flip-in max-w-2xl" data-testid="ms-tv-winner-card">
              <p class="ms-winner-text text-[clamp(1.4rem,4.2vh,2.2rem)] line-clamp-3">“{phaseWinner.text}”</p>
              <p class="mt-[0.8vh] flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-[clamp(0.85rem,2.2vh,1.1rem)] text-app-secondary">
                {#if phaseWinner.bodyPart}<span class="flex items-center gap-1.5"><MedicalStoryGlyph glyph={META_GLYPH.bodyPart} /> {phaseWinner.bodyPart}</span>{/if}
                {#if phaseWinner.action}<span class="flex items-center gap-1.5"><MedicalStoryGlyph glyph={META_GLYPH.action} /> {phaseWinner.action}</span>{/if}
                {#if phaseWinner.tests && phaseWinner.tests.length > 0}<span class="flex items-center gap-1.5"><MedicalStoryGlyph glyph={META_GLYPH.tests} /> {phaseWinner.tests.join(", ")}</span>{/if}
              </p>
              <p class="mt-[1.2vh] flex items-center justify-center gap-2.5 text-[clamp(1rem,2.6vh,1.3rem)] text-app-secondary">
                <PlayerIcon player={playerOf(phaseWinner.playerId)} size={Math.round(Math.min(40, innerHeight * 0.05))} />
                <span>by <strong class="text-app-primary">{getPlayerName(phaseWinner.playerId)}</strong> · {phaseWinner.voteCount} vote{phaseWinner.voteCount !== 1 ? "s" : ""}</span>
              </p>
              <span class="ms-points-rise">+{phasePoints[phaseWinner.playerId] ?? 0}</span>
            </div>
          </div>
        {:else if resultCanon}
          <p class="text-[clamp(1rem,2.8vh,1.4rem)] text-app-muted">Nobody voted, so nobody scores. The chart takes a random entry.</p>
        {:else}
          <p class="text-[clamp(1rem,2.8vh,1.4rem)] text-app-muted">No entries this phase.</p>
        {/if}

        {#if resultLine}
          <div class="ms-chart-add panel ms-rise" style="animation-delay: 700ms" data-testid="ms-tv-chart-line">
            <p class="eyebrow">Added to the chart</p>
            <p class="mt-[0.5vh] text-[clamp(1rem,2.7vh,1.35rem)] leading-snug text-app-secondary">
              {#each resultLine.segments as seg}{#if seg.kind === "fill"}<span class="ms-fill">{seg.text}</span>{:else if seg.kind === "name"}<strong class="text-app-primary">{seg.text}</strong>{:else}{seg.text}{/if}{/each}
            </p>
          </div>
        {/if}

        {#if topPhaseResults.length > 1 && tiedWinners.length <= 1}
          <div class="grid w-full max-w-4xl grid-cols-3 gap-[1.5vh]" data-testid="ms-tv-top3">
            {#each topPhaseResults as result, i (result.playerId)}
              <div class="ms-top-card" class:first={i === 0}>
                <div class="flex items-center justify-between gap-2 text-[clamp(0.75rem,1.9vh,0.95rem)]">
                  <span class="font-bold text-app-muted">#{i + 1} · <span class="text-app-secondary">{getPlayerName(result.playerId)}</span></span>
                  <span class="flex items-center gap-1 font-black text-app-primary">{result.voteCount} <Icon name="vote" size="1.1em" /></span>
                </div>
                <p class="mt-[0.5vh] line-clamp-2 text-[clamp(0.85rem,2.1vh,1.05rem)] font-semibold text-app-primary">“{result.text}”</p>
                <div class="ms-bar" aria-hidden="true"><span style="--v:{result.voteCount / maxVotes}; animation-delay: {900 + i * 140}ms"></span></div>
              </div>
            {/each}
          </div>
        {/if}
        {#if practiceRound}
          <p class="text-[clamp(0.85rem,2vh,1rem)] text-app-muted">Practice: points don't count. The real rounds start next.</p>
        {/if}
      </div>

    {:else if subPhase === "round_recap"}
      <!-- ── Recap: the whole story on a clipboard (V1) ───────────────── -->
      <div class="w-full max-w-4xl flex flex-col items-center gap-[3vh]" data-testid="ms-tv-recap">
        <h2 class="ms-tv-display">The <span class="pop">whole story</span></h2>
        <MedicalStoryChart {lines} {phases} variant="recap" revealed={recapRevealed} {playerOf} patientName={cast.patient} tv />
      </div>
    {/if}
  </div>

  <!-- ── Right: leaderboard (V6) ───────────────────────────────────── -->
  <aside class="w-64 flex-shrink-0 bg-app-surface-alt p-4 flex flex-col gap-4 overflow-hidden">
    <div class="text-center">
      <p class="eyebrow">Round</p>
      <p class="text-2xl font-black text-app-primary">{getRoundProgressLabel(state)}</p>
    </div>

    <div class="min-h-0">
      <p class="eyebrow mb-2">Leaderboard</p>
      <ul class="space-y-1" data-testid="ms-tv-leaderboard">
        {#each sidebarPlayers as entry, i (entry.player.id)}
          <li class="ms-board-row" animate:flip={{ duration: 450 }}>
            <span class="w-5 text-xs font-mono text-app-faint">{i + 1}.</span>
            <PlayerIcon player={entry.player} size={20} />
            <span class="flex-1 truncate text-sm text-app-secondary">{entry.player.name}</span>
            <span class="text-right leading-tight">
              <span class="block text-sm font-mono font-bold text-app-primary">{entry.displayScore}</span>
              {#if entry.pendingScore > 0}
                <span class="block text-[11px] font-bold ms-plus">+{entry.pendingScore}</span>
              {/if}
            </span>
            {#if flashKeys[entry.player.id]}
              {#key flashKeys[entry.player.id]}
                <span class="ms-board-flash" aria-hidden="true"></span>
              {/key}
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  </aside>
</div>

<style>
  .ms-tv-display {
    font-family: var(--font-display);
    font-size: clamp(2.4rem, 8vh, 4.25rem);
    line-height: 0.95;
    letter-spacing: 0.035em;
    color: var(--text-primary);
  }
  .ms-tv-display :global(.pop),
  .ms-tv-display .pop {
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .ms-tv-prompt {
    font-size: clamp(1.25rem, 4vh, 2rem);
    font-weight: 800;
    line-height: 1.25;
    color: var(--text-primary);
  }
  .ms-tv-clock {
    min-width: 2.2ch;
    font-size: clamp(2.5rem, 9vh, 4rem);
    font-weight: 900;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    text-align: center;
    color: var(--text-primary);
  }
  .ms-tv-clock.hot { color: #f87171; animation: ms-tick 1s ease-in-out infinite; }
  :global(.light) .ms-tv-clock.hot { color: #b91c1c; }

  .ms-meter {
    height: 0.5vh;
    min-height: 4px;
    border-radius: 9999px;
    overflow: hidden;
    background: var(--bg-surface-dim);
  }
  .ms-meter span {
    display: block;
    height: 100%;
    background: var(--game-accent);
    transform-origin: left;
    transition: transform 200ms linear;
  }

  .ms-role-tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1vh;
    padding: 2.6vh 1rem;
  }

  /* Role cards: each in its role's colour, flipping in one after another. */
  .ms-cast-card {
    padding: 2.6vh 1rem;
    border-radius: var(--radius-lg);
    background: var(--bg-surface);
    border: 2px solid var(--rc, var(--border-default));
    box-shadow: 0 18px 40px -24px rgba(0, 0, 0, 0.6), inset 0 0 0 9999px color-mix(in srgb, var(--rc) 10%, transparent);
  }
  .ms-cast-patient { --rc: #f87171; }
  .ms-cast-doctor { --rc: #60a5fa; }
  .ms-cast-nurse { --rc: #f472b6; }
  .ms-cast-label {
    font-family: var(--font-display);
    font-size: clamp(1.2rem, 3.6vh, 1.8rem);
    letter-spacing: 0.08em;
    color: var(--text-secondary);
  }

  .ms-aside {
    width: 100%;
    padding: 2.4vh 1.5rem;
    text-align: center;
  }
  .ms-tv-brag {
    font-size: clamp(1.4rem, 4.4vh, 2.2rem);
    font-weight: 900;
    color: var(--text-primary);
  }
  .ms-blank { color: var(--game-accent); letter-spacing: 0.05em; }

  .ms-entry-card {
    min-width: 0;
    padding: 1.8vh 1.2rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    text-align: left;
  }
  .ms-entry-card.compact { padding: 1.2vh 1rem; }
  .ms-tv-withdrawn {
    display: inline-flex;
    align-items: center;
    gap: 0.45em;
    font-size: clamp(0.8rem, 2vh, 1rem);
    font-weight: 700;
    letter-spacing: 0.04em;
    color: var(--text-secondary);
  }
  .ms-entry-text {
    font-size: clamp(1rem, 2.7vh, 1.35rem);
    font-weight: 800;
    line-height: 1.25;
    color: var(--text-primary);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .compact .ms-entry-text { font-size: clamp(0.9rem, 2.3vh, 1.1rem); }

  /* Drumroll: face-down cards in a fan, each jiggling. */
  .ms-fan {
    position: relative;
    display: flex;
    justify-content: center;
    height: clamp(6rem, 17vh, 9rem);
  }
  .ms-fan-slot {
    display: block;
    margin: 0 -0.9vh;
    transform: rotate(var(--a)) translateY(calc(var(--a) * var(--a) / 18 * 0.1vh));
    transform-origin: 50% 140%;
    /* A withdrawn card closes the fan up smoothly. */
    transition: transform 350ms ease;
  }
  .ms-fan-card {
    display: block;
    width: clamp(4rem, 11.5vh, 6rem);
    aspect-ratio: 3 / 4;
    border-radius: 0.8rem;
    border: 3px solid #ffffff;
    background:
      radial-gradient(circle at 50% 50%, rgba(255, 255, 255, 0.95) 0 16%, transparent 17%),
      repeating-linear-gradient(45deg, rgba(255, 255, 255, 0.14) 0 6px, transparent 6px 12px),
      var(--tile-teal-gradient);
    box-shadow: 0 12px 24px -14px rgba(0, 0, 0, 0.7);
    animation: ms-jiggle 420ms ease-in-out infinite alternate;
  }

  .ms-winner-card {
    position: relative;
    padding: 2.4vh 2rem;
    border-radius: var(--radius-lg);
    background: var(--bg-surface);
    border: 2px solid var(--game-accent);
    box-shadow: 0 0 0 6px color-mix(in srgb, var(--game-accent) 18%, transparent), 0 26px 50px -28px rgba(0, 0, 0, 0.7);
  }
  .ms-winner-text {
    font-size: clamp(1.15rem, 3.2vh, 1.6rem);
    font-weight: 900;
    line-height: 1.2;
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }
  .ms-points-rise {
    position: absolute;
    /* Rises only a little: it must clear the heading above the cards. */
    top: -1rem;
    right: -0.8rem;
    padding: 0.2rem 0.75rem;
    border-radius: 9999px;
    font-size: clamp(1.1rem, 3.2vh, 1.6rem);
    font-weight: 900;
    color: #ffffff;
    background-image: var(--tile-pop-gradient);
    animation: ms-points 1100ms cubic-bezier(0.2, 0.8, 0.2, 1) 500ms both;
  }

  .ms-chart-add {
    width: 100%;
    max-width: 48rem;
    padding: 1.6vh 1.4rem;
    text-align: left;
  }
  .ms-fill {
    color: var(--text-primary);
    font-weight: 700;
    background: linear-gradient(transparent 58%, color-mix(in srgb, var(--game-accent) 34%, transparent) 58%);
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
  }

  .ms-top-card {
    min-width: 0;
    padding: 1.4vh 0.9rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    text-align: left;
  }
  .ms-top-card.first { border-color: color-mix(in srgb, var(--game-accent) 60%, var(--border-default)); }
  .ms-bar {
    margin-top: 1vh;
    height: 0.8vh;
    min-height: 5px;
    border-radius: 9999px;
    overflow: hidden;
    background: var(--bg-surface-dim);
  }
  .ms-bar span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: linear-gradient(90deg, var(--game-accent), var(--pop-pink));
    transform-origin: left;
    transform: scaleX(var(--v));
    animation: ms-grow 500ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }

  .ms-board-row {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.3rem 0.5rem;
    border-radius: 0.5rem;
    background: var(--bg-surface);
    overflow: hidden;
  }
  .ms-board-flash {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 3px;
    background: var(--game-accent);
    transform-origin: left;
    animation: ms-flash 1400ms ease-out 1200ms both;
  }
  .ms-plus { color: #34d399; }
  :global(.light) .ms-plus { color: #047857; }

  .ms-rise { animation: ms-rise-in 460ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
  .ms-flip-in { animation: ms-flip 720ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }

  @keyframes ms-rise-in {
    from { opacity: 0; transform: translateY(10px); }
    to { opacity: 1; transform: translateY(0); }
  }
  /* The winning card turns over: lifted, edge-on, then face up. */
  @keyframes ms-flip {
    0% { opacity: 0; transform: perspective(900px) translateY(-12px) scale(1.06) rotateY(-90deg); }
    55% { opacity: 1; transform: perspective(900px) translateY(-12px) scale(1.06) rotateY(10deg); }
    100% { opacity: 1; transform: perspective(900px) translateY(0) scale(1) rotateY(0deg); }
  }
  @keyframes ms-jiggle {
    from { transform: translateY(-3px) rotate(-2deg); }
    to { transform: translateY(3px) rotate(2deg); }
  }
  @keyframes ms-points {
    0% { opacity: 0; transform: translateY(10px) scale(0.7); }
    25% { opacity: 1; transform: translateY(0) scale(1.15); }
    100% { opacity: 1; transform: translateY(-4px) scale(1); }
  }
  @keyframes ms-grow {
    from { transform: scaleX(0); }
    to { transform: scaleX(var(--v)); }
  }
  @keyframes ms-flash {
    0% { opacity: 1; transform: scaleX(0); }
    45% { opacity: 1; transform: scaleX(1); }
    100% { opacity: 0; transform: scaleX(1); }
  }
  @keyframes ms-tick {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.06); }
  }
  @media (prefers-reduced-motion: reduce) {
    .ms-fan-card { animation: none; }
  }
</style>
