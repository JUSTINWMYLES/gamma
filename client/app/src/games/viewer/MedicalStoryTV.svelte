<script lang="ts">
  /**
   * TV/Viewer component for "Medical Story" (registry-43).
   *
   * Displays shared game state on a large screen:
   *   - Role assignments
   *   - Current phase and timer
   *   - Submission count during submission phase
   *   - All submissions during voting phase
   *   - Vote results with reveal animation
   *   - Round recap and leaderboard
   *
   * Server messages listened:
   *   ms_role_phase, ms_roles_assigned, ms_submission_phase,
 *   ms_voting_phase, ms_results_pending, ms_phase_result, ms_round_recap, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import MedicalStoryBodyModel from "../../components/MedicalStoryBodyModel.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase tracking ──────────────────────────────────────────────
  type SubPhase =
    | "waiting"
    | "role_voting"
    | "roles_assigned"
    | "phase_preview"
    | "submission"
    | "voting"
    | "results_pending"
    | "phase_result"
    | "round_recap";
  type GamePhase = "complaint" | "diagnosis" | "procedure" | "catchphrase";
  type VotingSubmission = {
    playerId: string;
    text: string;
    bodyPart?: string;
    action?: string;
    tests?: string[];
  };
  type PhaseResult = VotingSubmission & { voteCount: number };
  type PhaseHistoryEntry = { phase: GamePhase; winner: PhaseResult | null };
  type RecapTimelineEntry = { phase: GamePhase; revealAtMs: number; winner: PhaseResult | null };
  let subPhase: SubPhase = "waiting";

  // ── Role voting ──────────────────────────────────────────────────────
  let roleVoteTimeLeft = 0;
  let roleVoteEndTime = 0;
  let roleVoteTimer: ReturnType<typeof setInterval> | null = null;

  // ── Role assignment ──────────────────────────────────────────────────
  let roles: Record<string, string> = {};

  // ── Submission phase ─────────────────────────────────────────────────
  let currentPhase: GamePhase = "complaint";
  let submissionTimeLeft = 0;
  let submissionEndTime = 0;
  let submissionTimer: ReturnType<typeof setInterval> | null = null;
  let phaseHistory: PhaseHistoryEntry[] = [];
  let funnyTests: string[] = [];
  let catchphraseExamples: string[] = [];

  // Track which phases have had their winner officially revealed
  // (prevents sidebar from spoiling before the phase_result announcement)
  let revealedPhaseWinners = new Set<GamePhase>();

  /** Mark prior phases as revealed based on phase ordering */
  function markPriorPhasesRevealed(current: GamePhase, history: PhaseHistoryEntry[]) {
    const currentIdx = allPhases.indexOf(current);
    for (const entry of history) {
      const entryIdx = allPhases.indexOf(entry.phase);
      if (entryIdx < currentIdx && entry.winner) {
        revealedPhaseWinners.add(entry.phase);
      }
    }
    revealedPhaseWinners = revealedPhaseWinners;
  }

  // 3D placeholder data
  // The server also sends design notes for future 3D scenes
  // (scene3dPlaceholder); they're for developers, so the TV doesn't show them.
  let procedureActions: string[] = [];

  // ── Voting phase ─────────────────────────────────────────────────────
  let votingTimeLeft = 0;
  let votingEndTime = 0;
  let votingTimer: ReturnType<typeof setInterval> | null = null;
  let votingSubmissions: VotingSubmission[] = [];
  $: votingCompact = votingSubmissions.length > 6;
  const TIES_SHOWN = 6;

  // ── Phase result ─────────────────────────────────────────────────────
  let phaseResults: PhaseResult[] = [];
  let phaseWinner: PhaseResult | null = null;
  /** G43-1: every tied first-place entry (empty when nobody voted). */
  let tiedWinners: PhaseResult[] = [];
  /** Phases whose points were already added (a resync replays the result). */
  let bonusAppliedPhases = new Set<string>();
  let phasePoints: Record<string, number> = {};

  // ── Round recap ──────────────────────────────────────────────────────
  let phaseWinners: Record<string, PhaseResult | null> = {};
  let liveRoundScoreBonuses: Record<string, number> = {};
  let roundStartScores: Record<string, number> = {};
  let recapTimeline: RecapTimelineEntry[] = [];
  let recapStartTime = 0;
  let recapTimer: ReturnType<typeof setInterval> | null = null;
  let revealedRecapPhases = new Set<GamePhase>();

  // ── Round skipped ────────────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

  // ── Phase display info ───────────────────────────────────────────────
  const phaseLabels: Record<string, string> = {
    complaint: "Patient's Complaint",
    diagnosis: "Diagnosis",
    procedure: "Emergency Procedure",
    catchphrase: "Doctor's Catchphrase",
  };

  const phasePrompts: Record<string, string> = {
    complaint: "What is the patient's primary complaint?",
    diagnosis: "Invent a hilariously fake medical term and optionally add some funny tests.",
    procedure: "Devise an emergency procedure!",
    catchphrase: '"That\'s why they call me ___."',
  };

  const phaseIcons: Record<string, string> = {
    complaint: "🤕",
    diagnosis: "🔬",
    procedure: "🏥",
    catchphrase: "🎤",
  };

  const allPhases: GamePhase[] = ["complaint", "diagnosis", "procedure", "catchphrase"];

  const phaseCardThemes: Record<GamePhase, {
    panelClass: string;
    pendingPanelClass: string;
    labelClass: string;
    pendingLabelClass: string;
    quoteClass: string;
    metaClass: string;
    placeholderClass: string;
  }> = {
    complaint: {
      panelClass: "border-rose-500/60 bg-rose-950/40",
      pendingPanelClass: "border-rose-900/50 bg-rose-950/12",
      labelClass: "text-rose-100",
      pendingLabelClass: "text-rose-200/85",
      quoteClass: "text-app-primary",
      metaClass: "text-rose-100",
      placeholderClass: "text-rose-200/75",
    },
    diagnosis: {
      panelClass: "border-cyan-500/60 bg-cyan-950/38",
      pendingPanelClass: "border-cyan-900/50 bg-cyan-950/12",
      labelClass: "text-cyan-100",
      pendingLabelClass: "text-cyan-200/85",
      quoteClass: "text-app-primary",
      metaClass: "text-cyan-100",
      placeholderClass: "text-cyan-200/75",
    },
    procedure: {
      panelClass: "border-amber-500/60 bg-amber-950/42",
      pendingPanelClass: "border-amber-900/55 bg-amber-950/12",
      labelClass: "text-amber-100",
      pendingLabelClass: "text-amber-200/85",
      quoteClass: "text-app-primary",
      metaClass: "text-amber-100",
      placeholderClass: "text-amber-200/75",
    },
    catchphrase: {
      panelClass: "border-fuchsia-500/60 bg-fuchsia-950/40",
      pendingPanelClass: "border-fuchsia-900/50 bg-fuchsia-950/12",
      labelClass: "text-fuchsia-100",
      pendingLabelClass: "text-fuchsia-200/85",
      quoteClass: "text-app-primary",
      metaClass: "text-fuchsia-100",
      placeholderClass: "text-fuchsia-200/75",
    },
  };

  // ── Message handlers ─────────────────────────────────────────────────

  function onRolePhase(data: { playerList: { id: string; name: string }[]; durationMs: number; serverTimestamp: number }) {
    subPhase = "role_voting";
    roleVoteEndTime = data.serverTimestamp + data.durationMs;
    phaseHistory = [];
    phaseResults = [];
    phaseWinner = null;
    tiedWinners = [];
    phasePoints = {};
    phaseWinners = {};
    liveRoundScoreBonuses = {};
    bonusAppliedPhases = new Set();
    revealedPhaseWinners = new Set();
    revealedRecapPhases = new Set();
    captureRoundStartScores();

    clearAllTimers();
    roleVoteTimer = setInterval(() => {
      roleVoteTimeLeft = Math.max(0, (roleVoteEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onRolesAssigned(data: { roles: Record<string, string> }) {
    subPhase = "roles_assigned";
    roles = data.roles;
    clearAllTimers();
  }

  // ── Phase preview (info screen before countdown) ────────────────────
  let previewTimeLeft = 0;
  let previewEndTime = 0;
  let previewTimer: ReturnType<typeof setInterval> | null = null;

  function onPhasePreview(data: { phase: typeof currentPhase; durationMs: number; serverTimestamp: number; history?: PhaseHistoryEntry[] }) {
    subPhase = "phase_preview";
    currentPhase = data.phase;
    previewEndTime = data.serverTimestamp + data.durationMs;
    phaseHistory = data.history ?? phaseHistory;

    if (data.history) {
      markPriorPhasesRevealed(data.phase, data.history);
    }

    clearAllTimers();
    previewTimer = setInterval(() => {
      previewTimeLeft = Math.max(0, (previewEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onSubmissionPhase(data: {
    phase: typeof currentPhase;
    durationMs: number;
    serverTimestamp: number;
    scene3dPlaceholder?: { type: string; description: string };
    history?: PhaseHistoryEntry[];
    tests?: string[];
    promptExamples?: string[];
    actions?: string[];
  }) {
    subPhase = "submission";
    currentPhase = data.phase;
    submissionEndTime = data.serverTimestamp + data.durationMs;
    phaseHistory = data.history ?? [];
    funnyTests = data.tests ?? [];
    catchphraseExamples = data.promptExamples ?? [];
    procedureActions = data.actions ?? [];

    // A new submission phase started — all phases in history are from prior reveals
    if (data.history) {
      markPriorPhasesRevealed(data.phase, data.history);
    }

    clearAllTimers();
    submissionTimer = setInterval(() => {
      submissionTimeLeft = Math.max(0, (submissionEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onVotingPhase(data: {
    phase: typeof currentPhase;
    submissions: typeof votingSubmissions;
    durationMs: number;
    serverTimestamp: number;
    scene3dPlaceholder?: { type: string; description: string };
    history?: PhaseHistoryEntry[];
  }) {
    subPhase = "voting";
    currentPhase = data.phase;
    votingEndTime = data.serverTimestamp + data.durationMs;
    votingSubmissions = data.submissions;
    phaseHistory = data.history ?? phaseHistory;

    // Mark prior phases as safe to show (not the current phase)
    if (data.history) {
      markPriorPhasesRevealed(data.phase, data.history);
    }

    clearAllTimers();
    votingTimer = setInterval(() => {
      votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onResultsPending(data: { phase: typeof currentPhase; history?: PhaseHistoryEntry[] }) {
    subPhase = "results_pending";
    currentPhase = data.phase;
    phaseHistory = data.history ?? phaseHistory;
    clearAllTimers();
  }

  function onPhaseResult(data: {
    phase: typeof currentPhase;
    results: typeof phaseResults;
    phaseWinner: typeof phaseWinner;
    phaseWinners?: PhaseResult[];
    points: Record<string, number>;
    scene3dPlaceholder?: { type: string; description: string };
    history?: PhaseHistoryEntry[];
  }) {
    subPhase = "phase_result";
    currentPhase = data.phase;
    phaseResults = data.results;
    phaseWinner = data.phaseWinner;
    tiedWinners = data.phaseWinners ?? (data.phaseWinner ? [data.phaseWinner] : []);
    phasePoints = data.points;
    // GX-02: the server may replay this result to a (re)joined TV — idempotent.
    if (!bonusAppliedPhases.has(data.phase)) {
      bonusAppliedPhases.add(data.phase);
      addLiveRoundScoreBonuses(data.points);
    }
    phaseHistory = data.history ?? phaseHistory;

    // Officially reveal this phase's winner in the sidebar
    revealedPhaseWinners.add(data.phase);
    revealedPhaseWinners = revealedPhaseWinners;

    clearAllTimers();
  }

  function onRoundRecap(data: {
    phaseWinners: typeof phaseWinners;
    scores: Record<string, number>;
    roles: Record<string, string>;
    history?: PhaseHistoryEntry[];
    recapTimeline?: RecapTimelineEntry[];
  }) {
    // GX-02: a replayed recap (resync push) must not restart the reveal.
    const alreadyShowingRecap = subPhase === "round_recap" && recapTimer !== null;
    subPhase = "round_recap";
    phaseWinners = data.phaseWinners;
    liveRoundScoreBonuses = { ...data.scores };
    phaseHistory = data.history ?? phaseHistory;
    recapTimeline = data.recapTimeline ?? [];
    if (alreadyShowingRecap) return;
    recapStartTime = Date.now();
    revealedRecapPhases = new Set();

    // Reveal all phases in sidebar during recap
    for (const p of allPhases) {
      revealedPhaseWinners.add(p);
    }
    revealedPhaseWinners = revealedPhaseWinners;

    clearAllTimers();
    recapTimer = setInterval(() => {
      const elapsedMs = Date.now() - recapStartTime;
      revealedRecapPhases = new Set(
        recapTimeline
          .filter((entry) => elapsedMs >= entry.revealAtMs)
          .map((entry) => entry.phase),
      );
    }, 200);
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
    liveRoundScoreBonuses = {};
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  function clearAllTimers() {
    if (roleVoteTimer) { clearInterval(roleVoteTimer); roleVoteTimer = null; }
    if (submissionTimer) { clearInterval(submissionTimer); submissionTimer = null; }
    if (votingTimer) { clearInterval(votingTimer); votingTimer = null; }
    if (recapTimer) { clearInterval(recapTimer); recapTimer = null; }
    if (previewTimer) { clearInterval(previewTimer); previewTimer = null; }
  }

  function getPlayerName(id: string): string {
    return state.players.get(id)?.name ?? id;
  }

  function getRoleEmoji(role: string): string {
    const emojis: Record<string, string> = {
      patient: "🤒",
      doctor: "👨‍⚕️",
      nurse: "👩‍⚕️",
      bystander: "👀",
    };
    return emojis[role] ?? "👤";
  }

  function getPhaseVoteBoost(phase: GamePhase): string {
    if (phase === "complaint") return "Patient votes count double this phase.";
    if (phase === "diagnosis") return "Nurse votes count double this phase.";
    if (phase === "catchphrase") return "Doctor votes count double this phase.";
    return "";
  }

  function phaseHasBodyModel(phase: GamePhase): boolean {
    return phase === "complaint";
  }

  function captureRoundStartScores() {
    roundStartScores = {};
    for (const player of state.players.values()) {
      roundStartScores[player.id] = player.score;
    }
  }

  function addLiveRoundScoreBonuses(points: Record<string, number>) {
    const nextBonuses = { ...liveRoundScoreBonuses };
    for (const [playerId, score] of Object.entries(points)) {
      nextBonuses[playerId] = (nextBonuses[playerId] ?? 0) + score;
    }
    liveRoundScoreBonuses = nextBonuses;
  }

  function getSidebarScore(playerId: string): number {
    if (state.phase !== "in_round") {
      return state.players.get(playerId)?.score ?? 0;
    }

    const baseScore = roundStartScores[playerId] ?? state.players.get(playerId)?.score ?? 0;
    return baseScore + (liveRoundScoreBonuses[playerId] ?? 0);
  }

  $: sidebarPlayers = [...state.players.values()]
    .map((player) => ({
      player,
      displayScore: getSidebarScore(player.id),
      pendingScore: state.phase === "in_round" ? (liveRoundScoreBonuses[player.id] ?? 0) : 0,
    }))
    .sort((a, b) => {
      if (b.displayScore !== a.displayScore) return b.displayScore - a.displayScore;
      return a.player.name.localeCompare(b.player.name);
    });
  $: sortedPhaseResults = [...phaseResults].sort((a, b) => {
    if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
    return getPlayerName(a.playerId).localeCompare(getPlayerName(b.playerId));
  });
  $: topPhaseResults = sortedPhaseResults.slice(0, 3);

  // ── Lifecycle ────────────────────────────────────────────────────────

  onMount(() => {
    // GX-02: displays never send messages. A TV that (re)joined mid-round
    // gets the current phase pushed by the server shortly after it joins.

    unsubs = [
      room.onMessage("ms_role_phase", onRolePhase),
      room.onMessage("ms_roles_assigned", onRolesAssigned),
      room.onMessage("ms_phase_preview", onPhasePreview),
      room.onMessage("ms_submission_phase", onSubmissionPhase),
      room.onMessage("ms_voting_phase", onVotingPhase),
      room.onMessage("ms_results_pending", onResultsPending),
      room.onMessage("ms_phase_result", onPhaseResult),
      room.onMessage("ms_round_recap", onRoundRecap),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearAllTimers();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="flex-1 flex" style="--game-accent: #14b8a6; --game-accent-strong: #0d9488;" data-testid="medical-story-tv">
  <div class="w-72 border-r border-app-strong bg-app-overlay pt-14 px-4 pb-4 flex flex-col gap-3 flex-shrink-0">
    <div>
      <p class="text-xs text-app-secondary uppercase tracking-widest font-semibold">Story So Far</p>
      <p class="mt-1 text-sm text-app-muted">Winning entries stay visible all round.</p>
    </div>

    {#each allPhases as phase}
      {@const historyEntry = phaseHistory.find((entry) => entry.phase === phase)}
      {@const canShowWinner = revealedPhaseWinners.has(phase) && historyEntry?.winner}
      {@const phaseTheme = phaseCardThemes[phase]}
      {@const winner = canShowWinner ? historyEntry?.winner ?? null : null}
      <div class={`rounded-2xl border p-4 transition-all ${canShowWinner ? phaseTheme.panelClass : phaseTheme.pendingPanelClass}`}>
        <p class={`text-xs font-semibold uppercase tracking-widest ${canShowWinner ? phaseTheme.labelClass : phaseTheme.pendingLabelClass}`}>{phaseIcons[phase]} {phaseLabels[phase]}</p>
        {#if winner}
          <p class={`mt-2 text-sm font-semibold leading-snug ${phaseTheme.quoteClass}`}>
            "{winner.text}"
          </p>
          {#if winner.bodyPart}
            <p class={`mt-1 text-xs font-medium ${phaseTheme.metaClass}`}>📍 {winner.bodyPart}</p>
          {/if}
          {#if winner.tests && winner.tests.length}
            <p class={`mt-1 text-xs font-medium ${phaseTheme.metaClass}`}>🧪 {winner.tests.join(", ")}</p>
          {/if}
          {#if winner.action}
            <p class={`mt-1 text-xs font-medium ${phaseTheme.metaClass}`}>⚡ {winner.action}</p>
          {/if}
        {:else}
          <p class={`mt-2 text-sm ${phaseTheme.placeholderClass}`}>Waiting for this phase.</p>
        {/if}
      </div>
    {/each}
  </div>

  <!-- Main content area. A TV can't scroll: every phase below is sized to fit
       (vh spacing, capped lists) rather than centred and left to spill. -->
  <div class="flex-1 min-h-0 overflow-hidden flex flex-col items-center justify-center px-8 py-[4vh]">

    {#if roundSkipped}
      <!-- ── Round skipped ──────────────────────────────────────── -->
      <div class="text-center space-y-4">
        <h2 class="text-4xl font-black text-yellow-400">Round Skipped</h2>
        <p class="text-xl text-app-secondary">{skipReason}</p>
      </div>

    {:else if subPhase === "waiting"}
      <!-- ── Waiting / Ambulance arrival ────────────────────────── -->
      <!-- TODO: Replace with 3D ambulance arrival scene (Three.js) -->
      <div class="text-center space-y-4">
        <p class="text-8xl animate-bounce">🚑</p>
        <h2 class="text-4xl font-black text-red-400">Patient Incoming!</h2>
        <p class="text-xl text-app-muted">Preparing the emergency room...</p>
      </div>

    {:else if subPhase === "role_voting"}
      <!-- ── Role voting ────────────────────────────────────────── -->
      <div class="text-center space-y-6 w-full max-w-2xl">
        <h2 class="text-4xl font-black text-blue-400">🏥 Assign Roles</h2>
        <p class="text-xl text-app-secondary">Vote on your phones!</p>

        <p class="text-6xl font-mono font-black text-app-primary">
          {Math.ceil(roleVoteTimeLeft)}
        </p>

        <div class="grid grid-cols-3 gap-4">
          <div class="bg-red-900/30 border border-red-700 rounded-2xl p-6 text-center">
            <p class="text-4xl mb-2">🤒</p>
            <p class="text-xl font-bold text-red-300">Patient</p>
          </div>
          <div class="bg-blue-900/30 border border-blue-700 rounded-2xl p-6 text-center">
            <p class="text-4xl mb-2">👨‍⚕️</p>
            <p class="text-xl font-bold text-blue-300">Doctor</p>
          </div>
          <div class="bg-pink-900/30 border border-pink-700 rounded-2xl p-6 text-center">
            <p class="text-4xl mb-2">👩‍⚕️</p>
            <p class="text-xl font-bold text-pink-300">Nurse</p>
          </div>
        </div>
      </div>

    {:else if subPhase === "roles_assigned"}
      <!-- ── Roles assigned ─────────────────────────────────────── -->
      <div class="text-center space-y-6 w-full max-w-2xl">
        <h2 class="text-4xl font-black text-emerald-400">Roles Assigned!</h2>
        <div class="flex flex-wrap gap-4 justify-center">
          {#each Object.entries(roles) as [playerId, role]}
            <div class="bg-app-surface-alt rounded-2xl p-6 text-center min-w-[150px] shadow-[0_18px_40px_rgba(0,0,0,0.24)]
              {role === 'patient' ? 'border-2 border-red-500 bg-red-950/35' : role === 'doctor' ? 'border-2 border-blue-500 bg-blue-950/35' : role === 'nurse' ? 'border-2 border-fuchsia-500 bg-fuchsia-950/35' : 'border border-app'}">
              <p class="text-3xl mb-2">{getRoleEmoji(role)}</p>
              <p class="text-lg font-bold text-app-primary">{getPlayerName(playerId)}</p>
              <p class="text-sm font-semibold capitalize {role === 'patient' ? 'text-red-100' : role === 'doctor' ? 'text-blue-100' : role === 'nurse' ? 'text-fuchsia-100' : 'text-app-secondary'}">{role}</p>
            </div>
          {/each}
        </div>
      </div>

    {:else if subPhase === "phase_preview"}
      <!-- ── Phase preview (info before countdown) ──────────────── -->
      <div class="text-center space-y-6 w-full max-w-3xl">
        <p class="text-8xl">{phaseIcons[currentPhase]}</p>
        <h2 class="text-5xl font-black text-amber-400">Next Up</h2>
        <p class="text-3xl font-bold text-app-primary">{phaseLabels[currentPhase]}</p>
        <p class="text-xl text-app-secondary">{phasePrompts[currentPhase]}</p>
        {#if getPhaseVoteBoost(currentPhase)}
          <p class="text-sm font-semibold uppercase tracking-widest text-amber-300">{getPhaseVoteBoost(currentPhase)}</p>
        {/if}
        <p class="text-lg text-app-muted">Starting in {Math.ceil(previewTimeLeft)}s...</p>
      </div>

    {:else if subPhase === "submission"}
      <!-- ── Submission phase ───────────────────────────────────── -->
      <div class="w-full max-w-4xl {currentPhase === 'complaint' ? 'grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-[3vw]' : 'space-y-[2.5vh]'} text-center">
        <div class="space-y-[2vh]">
          <p class="text-[clamp(2.5rem,8vh,3.75rem)] leading-none">{phaseIcons[currentPhase]}</p>
          <h2 class="text-4xl font-black text-amber-400">{phaseLabels[currentPhase]}</h2>
          <p class="text-xl text-app-secondary">{phasePrompts[currentPhase]}</p>
          {#if getPhaseVoteBoost(currentPhase)}
            <p class="text-sm font-semibold uppercase tracking-widest text-amber-300">{getPhaseVoteBoost(currentPhase)}</p>
          {/if}
          <p class="text-[clamp(2.75rem,9vh,3.75rem)] leading-none font-mono font-black text-app-primary">
            {Math.ceil(submissionTimeLeft)}
          </p>
          <p class="text-lg text-app-muted">Submit your answers on your phones!</p>
        </div>

        {#if currentPhase === "complaint"}
          <div class="space-y-2">
            <MedicalStoryBodyModel sizeClass="h-[52vh] w-full" />
            <p class="text-sm text-app-muted">Everyone is picking where it hurts.</p>
          </div>
        {:else if currentPhase === "diagnosis"}
          <div class="w-full rounded-3xl border border-cyan-700/40 bg-cyan-950/20 px-6 py-[3vh] text-center">
            <p class="text-lg font-semibold text-app-primary">Optional funny tests</p>
            <div class="mt-3 flex flex-wrap justify-center gap-2">
              {#each funnyTests as test}
                <span class="rounded-full border border-cyan-700/50 bg-cyan-900/40 px-3 py-1 text-sm text-cyan-100">{test}</span>
              {/each}
            </div>
            <p class="mt-3 text-sm text-app-muted">Up to three ridiculous tests can back up a fake diagnosis.</p>
          </div>
        {:else if currentPhase === "catchphrase"}
          <div class="w-full rounded-3xl border border-violet-700/40 bg-violet-950/20 px-6 py-[3vh] text-center">
            <p class="text-lg font-semibold text-app-primary">Prompt examples</p>
            <p class="mt-2 text-3xl font-black text-violet-100">"That's why they call me ..."</p>
            {#if catchphraseExamples.length > 0}
              <div class="mt-3 flex flex-wrap justify-center gap-2">
                {#each catchphraseExamples as example}
                  <span class="rounded-full border border-violet-700/50 bg-violet-900/40 px-3 py-1 text-sm text-violet-100">{example}</span>
                {/each}
              </div>
            {/if}
            <p class="mt-3 text-sm text-app-muted">Finish the doctor's boast any way you like.</p>
          </div>
        {:else}
          <div class="w-full rounded-3xl border border-app bg-white/5 px-6 py-[3vh] text-center shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
            <p class="text-lg font-semibold text-app-primary">Pick a procedure</p>
            {#if procedureActions.length > 0}
              <div class="mt-3 flex flex-wrap justify-center gap-2">
                {#each procedureActions as actionName}
                  <span class="rounded-full border border-amber-700/50 bg-amber-900/30 px-3 py-1 text-sm text-amber-100">{actionName}</span>
                {/each}
              </div>
            {/if}
            <p class="mt-3 text-sm text-app-muted">Each doctor chooses one move and says how it goes.</p>
          </div>
        {/if}
      </div>

    {:else if subPhase === "voting"}
      <!-- ── Voting phase ───────────────────────────────────────── -->
      <!-- A compact header row and, past six entries, three columns of
           two-line cards: twelve full cards in two columns ran off the TV. -->
      <div class="flex w-full max-w-5xl min-h-0 flex-col gap-[2.5vh] text-center">
        <div class="flex flex-none items-center justify-center gap-6">
          <p class="text-[clamp(2.25rem,7vh,3rem)] leading-none">{phaseIcons[currentPhase]}</p>
          <div class="text-left">
            <h2 class="text-3xl font-black text-game-accent">Vote: {phaseLabels[currentPhase]}</h2>
            {#if getPhaseVoteBoost(currentPhase)}
              <p class="text-sm font-semibold uppercase tracking-widest text-game-accent">{getPhaseVoteBoost(currentPhase)}</p>
            {/if}
          </div>
          <p class="text-[clamp(2.25rem,8vh,3rem)] leading-none font-mono font-black text-app-primary">
            {Math.ceil(votingTimeLeft)}
          </p>
        </div>

        <div class="grid w-full min-h-0 {votingCompact ? 'grid-cols-3 gap-[1.2vh]' : 'grid-cols-2 gap-4'}">
          {#each votingSubmissions as sub}
            <div class="min-w-0 bg-app-surface-alt rounded-2xl text-left border border-app {votingCompact ? 'px-4 py-[1.2vh]' : 'p-6'}">
              <p class="font-bold text-app-primary line-clamp-2 break-words {votingCompact ? 'text-base' : 'text-lg'}">"{sub.text}"</p>
              <p class="mt-1 truncate text-sm text-app-muted">
                {#if sub.bodyPart}📍 {sub.bodyPart}{/if}
                {#if sub.action}⚡ {sub.action}{/if}
                {#if sub.tests && sub.tests.length > 0}🧪 {sub.tests.join(", ")}{/if}
              </p>
              <p class="truncate text-xs text-app-faint mt-1">by {getPlayerName(sub.playerId)}</p>
            </div>
          {/each}
        </div>
      </div>

    {:else if subPhase === "phase_result"}
      <!-- ── Phase result ───────────────────────────────────────── -->
      <div class="text-center space-y-[2.5vh] w-full max-w-4xl">
        <p class="text-[clamp(2.25rem,7vh,3.75rem)] leading-none">{phaseIcons[currentPhase]}</p>
        <h2 class="text-3xl font-black text-emerald-400">
          {phaseLabels[currentPhase]} — {tiedWinners.length > 1 ? "It's a Tie!" : tiedWinners.length === 1 ? "Winner!" : "No Winner"}
        </h2>

        {#if tiedWinners.length > 1}
          <div class="w-full max-w-5xl mx-auto space-y-4">
            <p class="text-lg text-amber-300 font-bold">
              {tiedWinners.length}-way tie at {tiedWinners[0].voteCount} vote{tiedWinners[0].voteCount !== 1 ? 's' : ''} — every tied entry scores
            </p>
            <div class="grid gap-4" style="grid-template-columns: repeat({Math.min(tiedWinners.length, 3)}, minmax(0, 1fr));">
              {#each tiedWinners.slice(0, TIES_SHOWN) as winner (winner.playerId)}
                <div class="bg-gradient-to-br from-amber-900/50 to-yellow-900/50 border-2 border-amber-500 rounded-2xl px-6 py-[2.5vh] text-left">
                  <p class="text-xl font-bold text-app-primary mb-2 line-clamp-3 break-words">"{winner.text}"</p>
                  {#if winner.bodyPart}
                    <p class="text-base text-amber-200">📍 {winner.bodyPart}</p>
                  {/if}
                  {#if winner.action}
                    <p class="text-base text-amber-200">⚡ {winner.action}</p>
                  {/if}
                  {#if winner.tests && winner.tests.length > 0}
                    <p class="text-base text-amber-200">🧪 {winner.tests.join(", ")}</p>
                  {/if}
                  <p class="text-base text-app-secondary mt-2">by {getPlayerName(winner.playerId)}</p>
                  <p class="text-lg text-amber-300 font-bold mt-1">+{phasePoints[winner.playerId] ?? 0} pts</p>
                </div>
              {/each}
            </div>
            {#if tiedWinners.length > TIES_SHOWN}
              <p class="text-sm text-app-muted">+{tiedWinners.length - TIES_SHOWN} more tied entries also score</p>
            {/if}
          </div>
        {:else if phaseWinner}
          <div
            class="grid gap-6 items-center w-full max-w-5xl mx-auto"
            style={phaseHasBodyModel(currentPhase) && phaseWinner.bodyPart ? "grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);" : ""}
          >
            {#if phaseHasBodyModel(currentPhase) && phaseWinner.bodyPart}
              <div class="space-y-3">
                <MedicalStoryBodyModel selectedPart={phaseWinner.bodyPart} sizeClass="h-[30vh] w-full" />
                <p class="text-sm text-app-muted">
                  {getPlayerName(phaseWinner.playerId)} nailed the location: {phaseWinner.bodyPart}
                </p>
              </div>
            {/if}
            <div class="bg-gradient-to-br from-amber-900/50 to-yellow-900/50 border-2 border-amber-500 rounded-2xl px-8 py-[3vh] inline-block">
              <p class="text-2xl font-bold text-app-primary mb-2 line-clamp-3 break-words">"{phaseWinner.text}"</p>
              {#if phaseWinner.bodyPart}
                <p class="text-lg text-amber-200">📍 {phaseWinner.bodyPart}</p>
              {/if}
              {#if phaseWinner.action}
                <p class="text-lg text-amber-200">⚡ {phaseWinner.action}</p>
              {/if}
              {#if phaseWinner.tests && phaseWinner.tests.length > 0}
                <p class="text-lg text-amber-200">🧪 {phaseWinner.tests.join(", ")}</p>
              {/if}
              <p class="text-lg text-app-secondary mt-2">by {getPlayerName(phaseWinner.playerId)}</p>
              <p class="text-xl text-amber-300 font-bold mt-1">
                {phaseWinner.voteCount} vote{phaseWinner.voteCount !== 1 ? 's' : ''} — +{phasePoints[phaseWinner.playerId] ?? 0} pts
              </p>
            </div>
          </div>
        {:else if phaseResults.length > 0}
          <p class="text-xl text-app-muted">No votes were cast, so nobody wins this phase.</p>
        {:else}
          <p class="text-xl text-app-muted">No submissions this phase.</p>
        {/if}

        <!-- With a tie the cards above already are the top entries. -->
        {#if topPhaseResults.length > 0 && tiedWinners.length <= 1}
          <div class="w-full max-w-3xl mx-auto space-y-3">
            <p class="text-sm uppercase tracking-widest text-app-muted text-center">Top 3 This Phase</p>
            <div class="grid gap-3 grid-cols-3">
              {#each topPhaseResults as result, i}
                <div class={`min-w-0 rounded-2xl border px-4 py-[1.5vh] text-left ${i === 0 ? 'border-amber-500 bg-amber-950/20' : 'border-app bg-app-overlay'}`}>
                  <div class="flex items-start justify-between gap-3">
                    <p class={`text-xs uppercase tracking-widest ${i === 0 ? 'text-amber-300' : 'text-app-faint'}`}>#{i + 1}</p>
                    <p class="text-sm font-bold text-app-secondary">{result.voteCount}🗳️</p>
                  </div>
                  <p class="mt-1 text-base font-bold text-app-primary leading-snug line-clamp-2 break-words">"{result.text}"</p>
                  {#if result.bodyPart}
                    <p class="mt-2 text-sm text-app-secondary">📍 {result.bodyPart}</p>
                  {/if}
                  {#if result.action}
                    <p class="mt-2 text-sm text-app-secondary">⚡ {result.action}</p>
                  {/if}
                  {#if result.tests && result.tests.length > 0}
                    <p class="mt-2 text-sm text-app-secondary">🧪 {result.tests.join(", ")}</p>
                  {/if}
                  <div class="mt-3 flex items-center justify-between gap-3 text-sm">
                    <span class="truncate text-app-muted">{getPlayerName(result.playerId)}</span>
                    <span class={`font-bold ${(phasePoints[result.playerId] ?? 0) > 0 ? 'text-emerald-300' : 'text-app-faint'}`}>+{phasePoints[result.playerId] ?? 0}</span>
                  </div>
                </div>
              {/each}
            </div>
          </div>
        {/if}
      </div>

    {:else if subPhase === "results_pending"}
      <!-- ── Results pending ───────────────────────────────────── -->
      <div class="text-center space-y-5 w-full max-w-3xl">
        <p class="text-6xl">{phaseIcons[currentPhase]}</p>
        <h2 class="text-5xl font-black text-emerald-300">The results are in...</h2>
        <p class="text-xl text-app-secondary">Revealing the winning {phaseLabels[currentPhase].toLowerCase()} in a moment.</p>
      </div>

    {:else if subPhase === "round_recap"}
      <!-- ── Round recap ────────────────────────────────────────── -->
      <div class="text-center space-y-6 w-full max-w-3xl">
        <h2 class="text-4xl font-black text-fuchsia-400">Round Recap</h2>

        <!-- Phase winners summary -->
        <div class="grid grid-cols-2 gap-4">
          {#each allPhases as phase}
            {@const isRevealed = revealedRecapPhases.has(phase)}
            <div class="bg-app-surface-alt rounded-2xl p-5 text-left border transition-all
              {isRevealed
                ? 'border-fuchsia-500 opacity-100 scale-100'
                : 'border-app opacity-30 scale-95'}">
              <p class="text-sm text-app-muted uppercase tracking-widest mb-2">
                {phaseIcons[phase]} {phaseLabels[phase]}
              </p>
              {#if isRevealed && phaseWinners[phase]}
                <p class="text-lg font-bold text-app-primary">"{phaseWinners[phase]?.text}"</p>
                {#if phaseWinners[phase]?.tests && phaseWinners[phase]?.tests?.length}
                  <p class="text-sm text-app-secondary mt-1">🧪 {phaseWinners[phase]?.tests?.join(", ")}</p>
                {/if}
                <p class="text-sm text-app-muted mt-1">by {getPlayerName(phaseWinners[phase]?.playerId ?? '')}</p>
              {:else if isRevealed}
                <p class="text-lg text-app-dim">No winner</p>
              {:else}
                <p class="text-lg text-app-dim">Revealing soon...</p>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <!-- Sidebar: Leaderboard -->
  <div class="w-64 bg-app-surface-alt p-4 flex flex-col gap-4 flex-shrink-0">
    <div class="text-center">
      <p class="text-xs text-app-muted uppercase tracking-widest">Round</p>
      <p class="text-2xl font-black text-app-primary">{getRoundProgressLabel(state)}</p>
    </div>

    <div>
        <p class="text-xs text-app-muted uppercase tracking-widest mb-2">Leaderboard</p>
        <ul class="space-y-0.5">
          {#each sidebarPlayers as entry, i}
            <li class="flex items-center gap-2 rounded px-2 py-1 bg-app-surface">
              <span class="w-5 text-xs text-app-faint font-mono">{i + 1}.</span>
              <PlayerIcon player={entry.player} size={18} />
              <span class="flex-1 text-xs truncate text-app-secondary">{entry.player.name}</span>
              <div class="text-right leading-tight">
                <span class="block text-xs font-mono font-bold text-app-primary">{entry.displayScore}</span>
                {#if entry.pendingScore > 0}
                  <span class="block text-[10px] font-semibold text-emerald-300">+{entry.pendingScore}</span>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
    </div>
  </div>
</div>
