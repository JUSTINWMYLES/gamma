<script lang="ts">
  /**
   * Phone game component for "Medical Story" (registry-43).
   *
   * Sub-phases during `in_round`:
 *   role_voting → roles_assigned → submission → voting → results_pending → phase_result → round_recap
   *
   * The game cycles through four creative phases:
   *   complaint → diagnosis → procedure → catchphrase
   *
   * Server messages listened:
 *   ms_role_phase, ms_roles_assigned, ms_submission_phase,
 *   ms_submit_ack, ms_voting_phase, ms_vote_ack, ms_role_vote_ack (resync),
 *   ms_results_pending, ms_phase_result, ms_round_recap, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import MedicalStoryBodyModel from "../../components/MedicalStoryBodyModel.svelte";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 11). */
  interface Unsubscribe {
    (): void;
  }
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
  let subPhase: SubPhase = "waiting";

  // ── Role voting ──────────────────────────────────────────────────────
  let playerList: { id: string; name: string }[] = [];
  let roleVoteTimeLeft = 0;
  let roleVoteEndTime = 0;
  let roleVoteTimer: ReturnType<typeof setInterval> | null = null;

  let selectedPatient = "";
  let selectedDoctor = "";
  let selectedNurse = "";
  let roleVoteSubmitted = false;
  type RoleSelectionKey = "selectedPatient" | "selectedDoctor" | "selectedNurse";

  // ── Role assignment ──────────────────────────────────────────────────
  let roles: Record<string, string> = {};
  let myRole = "";

  // ── Submission phase ─────────────────────────────────────────────────
  let currentPhase: GamePhase = "complaint";
  let submissionTimeLeft = 0;
  let submissionEndTime = 0;
  let submissionTimer: ReturnType<typeof setInterval> | null = null;

  let submissionText = "";
  let selectedBodyPart = "";
  let selectedAction = "";
  let selectedTests: string[] = [];
  let submitted = false;
  let submitting = false;
  let submitError = "";

  let bodyParts: string[] = [];
  let actions: string[] = [];
  let funnyTests: string[] = [];
  let phaseHistory: PhaseHistoryEntry[] = [];
  let catchphraseExamples: string[] = [];

  // ── Voting phase ─────────────────────────────────────────────────────
  let votingTimeLeft = 0;
  let votingEndTime = 0;
  let votingTimer: ReturnType<typeof setInterval> | null = null;
  let votingSubmissions: VotingSubmission[] = [];
  let votedFor = "";
  let voteSubmitted = false;

  // ── Phase result ─────────────────────────────────────────────────────
  let phaseResults: PhaseResult[] = [];
  let phaseWinner: PhaseResult | null = null;
  /** G43-1: every tied first-place entry (empty when nobody voted). */
  let tiedWinners: PhaseResult[] = [];
  let phasePoints: Record<string, number> = {};

  // ── Round recap ──────────────────────────────────────────────────────
  let phaseWinners: Record<string, PhaseResult | null> = {};
  let roundScores: Record<string, number> = {};

  // ── Round skipped ────────────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

  // ── Phase labels ─────────────────────────────────────────────────────
  const phaseLabels: Record<string, string> = {
    complaint: "Patient's Complaint",
    diagnosis: "Diagnosis",
    procedure: "Procedure",
    catchphrase: "Catchphrase",
  };

  const phasePrompts: Record<string, string> = {
    complaint: "What is the patient's primary complaint?",
    diagnosis: "Invent a hilariously fake medical term and optionally add up to 3 funny tests.",
    procedure: "Devise an emergency procedure name!",
    catchphrase: 'Complete: "That\'s why they call me ___."',
  };

  const phaseIcons: Record<string, string> = {
    complaint: "🤕",
    diagnosis: "🔬",
    procedure: "🏥",
    catchphrase: "🎤",
  };

  const allPhases: GamePhase[] = ["complaint", "diagnosis", "procedure", "catchphrase"];

  const roleOptions: { role: string; emoji: string; label: string; bind: RoleSelectionKey }[] = [
    { role: "patient", emoji: "🤒", label: "Patient", bind: "selectedPatient" },
    { role: "doctor", emoji: "👨‍⚕️", label: "Doctor", bind: "selectedDoctor" },
    { role: "nurse", emoji: "👩‍⚕️", label: "Nurse", bind: "selectedNurse" },
  ];

  const roleBonusCopy: Record<string, string> = {
    patient: "Your votes count double during Patient's Complaint.",
    nurse: "Your votes count double during Diagnosis.",
    doctor: "Your votes count double during Catchphrase.",
    bystander: "You do not get a double-vote bonus, but you still submit and vote every phase.",
  };

  // ── Message handlers ─────────────────────────────────────────────────

  function onRolePhase(data: { playerList: { id: string; name: string }[]; durationMs: number; serverTimestamp: number }) {
    subPhase = "role_voting";
    playerList = data.playerList;
    roleVoteEndTime = data.serverTimestamp + data.durationMs;
    roleVoteSubmitted = false;
    selectedPatient = "";
    selectedDoctor = "";
    selectedNurse = "";

    clearAllTimers();
    roleVoteTimer = setInterval(() => {
      roleVoteTimeLeft = Math.max(0, (roleVoteEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onRolesAssigned(data: { roles: Record<string, string> }) {
    subPhase = "roles_assigned";
    roles = data.roles;
    myRole = roles[me?.id ?? ""] ?? "bystander";
    clearAllTimers();
  }

  // ── Phase preview ───────────────────────────────────────────────────
  let previewTimeLeft = 0;
  let previewEndTime = 0;
  let previewTimer: ReturnType<typeof setInterval> | null = null;

  function onPhasePreview(data: { phase: typeof currentPhase; durationMs: number; serverTimestamp: number }) {
    subPhase = "phase_preview";
    currentPhase = data.phase;
    previewEndTime = data.serverTimestamp + data.durationMs;

    clearAllTimers();
    previewTimer = setInterval(() => {
      previewTimeLeft = Math.max(0, (previewEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onSubmissionPhase(data: {
    phase: typeof currentPhase;
    durationMs: number;
    serverTimestamp: number;
    bodyParts?: string[];
    actions?: string[];
    tests?: string[];
    history?: PhaseHistoryEntry[];
    promptExamples?: string[];
  }) {
    subPhase = "submission";
    currentPhase = data.phase;
    submissionEndTime = data.serverTimestamp + data.durationMs;
    bodyParts = data.bodyParts ?? [];
    actions = data.actions ?? [];
    funnyTests = data.tests ?? [];
    phaseHistory = data.history ?? [];
    catchphraseExamples = data.promptExamples ?? [];
    submissionText = "";
    selectedBodyPart = "";
    selectedAction = "";
    selectedTests = [];
    submitted = false;
    submitting = false;
    submitError = "";

    clearAllTimers();
    submissionTimer = setInterval(() => {
      submissionTimeLeft = Math.max(0, (submissionEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onSubmitAck(data: { accepted: boolean; reason?: string }) {
    submitting = false;
    if (data.accepted) {
      submitted = true;
      submitError = "";
    } else {
      submitError = data.reason ?? "Submission failed";
    }
  }

  function onVotingPhase(data: {
    phase: typeof currentPhase;
    submissions: typeof votingSubmissions;
    durationMs: number;
    serverTimestamp: number;
    history?: PhaseHistoryEntry[];
  }) {
    subPhase = "voting";
    currentPhase = data.phase;
    votingEndTime = data.serverTimestamp + data.durationMs;
    votingSubmissions = data.submissions.filter((s) => s.playerId !== me?.id);
    phaseHistory = data.history ?? phaseHistory;
    votedFor = "";
    voteSubmitted = false;

    clearAllTimers();
    votingTimer = setInterval(() => {
      votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onVoteAck(data: { targetPlayerId?: string | null } = {}) {
    voteSubmitted = true;
    // Resync after a refresh tells us who we already voted for.
    if (data.targetPlayerId) votedFor = data.targetPlayerId;
  }

  function onRoleVoteAck() {
    roleVoteSubmitted = true;
  }

  function onResultsPending(data: { phase: typeof currentPhase }) {
    subPhase = "results_pending";
    currentPhase = data.phase;
    clearAllTimers();
  }

  function onPhaseResult(data: {
    phase: typeof currentPhase;
    results: typeof phaseResults;
    phaseWinner: typeof phaseWinner;
    phaseWinners?: PhaseResult[];
    points: Record<string, number>;
    history?: PhaseHistoryEntry[];
  }) {
    subPhase = "phase_result";
    currentPhase = data.phase;
    phaseResults = data.results;
    phaseWinner = data.phaseWinner;
    tiedWinners = data.phaseWinners ?? (data.phaseWinner ? [data.phaseWinner] : []);
    phasePoints = data.points;
    phaseHistory = data.history ?? phaseHistory;
    clearAllTimers();
  }

  function onRoundRecap(data: {
    phaseWinners: typeof phaseWinners;
    scores: Record<string, number>;
    roles: Record<string, string>;
  }) {
    subPhase = "round_recap";
    phaseWinners = data.phaseWinners;
    roundScores = data.scores;
    clearAllTimers();
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Actions ──────────────────────────────────────────────────────────

  function submitRoleVote() {
    if (!selectedPatient || !selectedDoctor || !selectedNurse) return;
    if (selectedPatient === selectedDoctor || selectedPatient === selectedNurse || selectedDoctor === selectedNurse) return;

    room.send("game_input", {
      action: "ms_role_vote",
      patient: selectedPatient,
      doctor: selectedDoctor,
      nurse: selectedNurse,
    });
    roleVoteSubmitted = true;
  }

  function submitEntry() {
    if (!canSubmitEntry || submitted || submitting) return;

    submitError = "";
    submitting = true;

    room.send("game_input", {
      action: "ms_submit",
      text: submissionText.trim(),
      bodyPart: selectedBodyPart || undefined,
      actionName: selectedAction || undefined,
      tests: selectedTests,
    });
  }

  function castVote(targetPlayerId: string) {
    if (voteSubmitted) return;
    votedFor = targetPlayerId;
    room.send("game_input", {
      action: "ms_vote",
      targetPlayerId,
    });
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  function clearAllTimers() {
    if (roleVoteTimer) { clearInterval(roleVoteTimer); roleVoteTimer = null; }
    if (submissionTimer) { clearInterval(submissionTimer); submissionTimer = null; }
    if (votingTimer) { clearInterval(votingTimer); votingTimer = null; }
    if (previewTimer) { clearInterval(previewTimer); previewTimer = null; }
  }

  function setRoleSelection(bind: RoleSelectionKey, playerId: string) {
    if (bind === "selectedPatient") selectedPatient = playerId;
    else if (bind === "selectedDoctor") selectedDoctor = playerId;
    else selectedNurse = playerId;
  }

  function toggleFunnyTest(test: string) {
    if (selectedTests.includes(test)) {
      selectedTests = selectedTests.filter((item) => item !== test);
      return;
    }
    if (selectedTests.length >= 3) return;
    selectedTests = [...selectedTests, test];
  }

  function getPhaseVoteBoost(phase: GamePhase): string {
    if (phase === "complaint") return "Patient votes count double this phase.";
    if (phase === "diagnosis") return "Nurse votes count double this phase.";
    if (phase === "catchphrase") return "Doctor votes count double this phase.";
    return "";
  }

  function hasBodyModel(result: PhaseResult | null, phase: GamePhase): boolean {
    return phase === "complaint" && Boolean(result?.bodyPart);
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

  function submitEntryFromKeyboard(event: KeyboardEvent) {
    if (event.key !== "Enter" || !canSubmitEntry) return;
    event.preventDefault();
    submitEntry();
  }

  // ── Reactive checks ──────────────────────────────────────────────────
  $: roleVoteValid =
    selectedPatient &&
    selectedDoctor &&
    selectedNurse &&
    selectedPatient !== selectedDoctor &&
    selectedPatient !== selectedNurse &&
    selectedDoctor !== selectedNurse;

  $: requiresBodyPart = bodyParts.length > 0;
  $: requiresAction = actions.length > 0;
  $: canSubmitEntry =
    Boolean(submissionText.trim()) &&
    (!requiresBodyPart || Boolean(selectedBodyPart)) &&
    (!requiresAction || Boolean(selectedAction));
  $: sortedPhaseResults = [...phaseResults].sort((a, b) => {
    if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
    return getPlayerName(a.playerId).localeCompare(getPlayerName(b.playerId));
  });
  $: topPhaseResults = sortedPhaseResults.slice(0, 3);
  $: myPhaseResult = sortedPhaseResults.find((result) => result.playerId === me?.id) ?? null;
  $: myPhasePlacement = myPhaseResult ? sortedPhaseResults.findIndex((result) => result.playerId === myPhaseResult.playerId) + 1 : 0;
  $: myPhaseResultInTopThree = topPhaseResults.some((result) => result.playerId === me?.id);
  $: myPhasePoints = me ? phasePoints[me.id] : undefined;

  // ── Lifecycle ────────────────────────────────────────────────────────

  onMount(() => {
    // M21 (theme #1): a refresh mid-round missed the one-shot phase
    // broadcasts; ask the server to re-send the current phase.
    requestRoundState(room);

    unsubs = [
      room.onMessage("ms_role_phase", onRolePhase),
      room.onMessage("ms_roles_assigned", onRolesAssigned),
      room.onMessage("ms_phase_preview", onPhasePreview),
      room.onMessage("ms_submission_phase", onSubmissionPhase),
      room.onMessage("ms_submit_ack", onSubmitAck),
      room.onMessage("ms_voting_phase", onVotingPhase),
      room.onMessage("ms_vote_ack", onVoteAck),
      room.onMessage("ms_role_vote_ack", onRoleVoteAck),
      room.onMessage("ms_results_pending", onResultsPending),
      room.onMessage("ms_phase_result", onPhaseResult),
      room.onMessage("ms_round_recap", onRoundRecap),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearAllTimers();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="flex-1 flex w-full flex-col items-center justify-start gap-4 overflow-y-auto rounded-[28px] border border-app-strong bg-app-overlay p-4 pb-24 sm:justify-center" style="--game-accent: #14b8a6; --game-accent-strong: #0d9488;" data-testid="medical-story">
  {#if roundSkipped}
    <!-- ── Round skipped ────────────────────────────────────────── -->
    <div class="flex-1 flex items-center justify-center">
      <div class="text-center space-y-3">
        <h2 class="text-xl font-black text-yellow-400">Round Skipped</h2>
        <p class="text-app-secondary">{skipReason}</p>
      </div>
    </div>

  {:else if subPhase === "waiting"}
    <!-- ── Waiting ──────────────────────────────────────────────── -->
    <div class="flex-1 flex items-center justify-center">
      <div class="text-center space-y-2">
        <p class="text-4xl">🚑</p>
        <p class="text-app-muted">A patient is arriving...</p>
      </div>
    </div>

  {:else if subPhase === "role_voting"}
    <!-- ── Role voting ──────────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4">
      <div class="text-center">
        <h2 class="text-xl font-black text-blue-400">Assign Roles</h2>
        <p class="text-sm text-app-muted mt-1">
          {Math.ceil(roleVoteTimeLeft)}s remaining
        </p>
        <p class="mt-2 text-xs text-app-faint">
          Pick one player for each job. Once someone is chosen, they are locked out of the other roles.
        </p>
      </div>

      {#if roleVoteSubmitted}
        <div class="bg-green-900/50 border border-green-600 rounded-xl p-4 text-center">
          <p class="text-green-200 font-bold">Vote submitted!</p>
          <p class="text-green-400 text-sm">Waiting for others...</p>
        </div>
      {:else}
        {#each roleOptions as roleOption}
          <div class="space-y-1">
            <p class="text-xs text-app-muted uppercase tracking-widest">
              {roleOption.emoji} {roleOption.label}
            </p>
            <div class="flex flex-wrap gap-2">
              {#each playerList as player}
                {@const currentSelection = roleOption.bind === "selectedPatient"
                  ? selectedPatient
                  : roleOption.bind === "selectedDoctor"
                    ? selectedDoctor
                    : selectedNurse}
                {@const isSelected = currentSelection === player.id}
                {@const isDisabled = !isSelected && (
                  (roleOption.bind !== "selectedPatient" && selectedPatient === player.id) ||
                  (roleOption.bind !== "selectedDoctor" && selectedDoctor === player.id) ||
                  (roleOption.bind !== "selectedNurse" && selectedNurse === player.id)
                )}
                <button
                  type="button"
                  class={`flex min-h-[44px] items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${
                    isSelected
                      ? roleOption.role === "patient"
                        ? "border-red-400 bg-red-600 text-white shadow-[0_0_0_1px_rgba(248,113,113,0.45)]"
                        : roleOption.role === "doctor"
                          ? "border-blue-400 bg-blue-600 text-white shadow-[0_0_0_1px_rgba(96,165,250,0.45)]"
                          : "border-pink-400 bg-pink-600 text-white shadow-[0_0_0_1px_rgba(244,114,182,0.45)]"
                      : isDisabled
                        ? "border-app-strong bg-app-overlay text-app-dim cursor-not-allowed opacity-60"
                        : "border-app bg-app-surface-alt text-app-secondary active:border-blue-500"
                  }`}
                  aria-pressed={isSelected}
                  disabled={isDisabled}
                  on:click={() => setRoleSelection(roleOption.bind, player.id)}
                >
                  <span>{player.name}</span>
                  {#if isSelected}
                    <span class="text-[10px] font-bold uppercase tracking-widest opacity-80">Selected</span>
                  {/if}
                </button>
              {/each}
            </div>
          </div>
        {/each}

        {#if selectedPatient || selectedDoctor || selectedNurse}
          <button
            type="button"
            class="btn btn-secondary btn-block"
            on:click={() => { selectedPatient = ""; selectedDoctor = ""; selectedNurse = ""; }}
          >
            Reset Selections
          </button>
        {/if}

        <button
          type="button"
          class="btn btn-primary btn-block"
          disabled={!roleVoteValid}
          on:click={submitRoleVote}
        >
          Submit Vote
        </button>
      {/if}
    </div>

  {:else if subPhase === "roles_assigned"}
    <!-- ── Roles assigned ───────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4 text-center">
      <h2 class="text-xl font-black text-emerald-400">Roles Assigned!</h2>
      <div class="bg-app-surface-alt rounded-xl p-4 space-y-2">
        {#each Object.entries(roles) as [playerId, role]}
          <div class="flex items-center justify-between">
            <span class="text-sm text-app-secondary">{getPlayerName(playerId)}</span>
            <span class="text-sm font-bold {role === 'patient' ? 'text-red-400' : role === 'doctor' ? 'text-blue-400' : role === 'nurse' ? 'text-pink-400' : 'text-app-faint'}">
              {getRoleEmoji(role)} {role}
            </span>
          </div>
        {/each}
      </div>
      <div class="rounded-xl border border-amber-500/40 bg-amber-950/40 p-4 text-left">
        <p class="text-xs font-semibold uppercase tracking-widest text-amber-300">Double-vote bonus</p>
        <p class="mt-1 text-sm text-amber-100">{roleBonusCopy[myRole] ?? roleBonusCopy.bystander}</p>
        <p class="mt-2 text-xs text-amber-200">
          Patient doubles complaint votes. Nurse doubles diagnosis votes. Doctor doubles catchphrase votes.
        </p>
      </div>
      <p class="text-lg">You are the {getRoleEmoji(myRole)} <span class="font-bold capitalize">{myRole}</span>!</p>
    </div>

  {:else if subPhase === "phase_preview"}
    <!-- ── Phase preview (info before countdown) ────────────────── -->
    <div class="w-full max-w-sm space-y-4 text-center">
      <p class="text-5xl">{phaseIcons[currentPhase]}</p>
      <h2 class="text-xl font-black text-amber-400">Next Up</h2>
      <p class="text-lg font-bold text-app-primary">{phaseLabels[currentPhase]}</p>
      <p class="text-sm text-app-secondary">{phasePrompts[currentPhase]}</p>
      {#if getPhaseVoteBoost(currentPhase)}
        <p class="mt-1 text-xs font-semibold uppercase tracking-widest text-amber-300">{getPhaseVoteBoost(currentPhase)}</p>
      {/if}
      <p class="text-app-muted">Get ready... {Math.ceil(previewTimeLeft)}s</p>
    </div>

  {:else if subPhase === "submission"}
    <!-- ── Submission phase ─────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4">
      <div class="text-center">
        <p class="text-3xl">{phaseIcons[currentPhase]}</p>
        <h2 class="text-lg font-black text-amber-400">{phaseLabels[currentPhase]}</h2>
        <p class="text-sm text-app-muted mt-1">
          {Math.ceil(submissionTimeLeft)}s remaining
        </p>
      </div>

      {#if submitted}
        <div class="bg-green-900/50 border border-green-600 rounded-xl p-4 text-center">
          <p class="text-green-200 font-bold">Submitted! ✅</p>
          <p class="text-green-400 text-sm">Waiting for others...</p>
        </div>
      {:else}
        <!-- Prompt -->
        <div class="bg-app-surface-alt rounded-xl p-3 text-center">
          <p class="text-sm text-app-secondary">{phasePrompts[currentPhase]}</p>
          {#if getPhaseVoteBoost(currentPhase)}
            <p class="mt-2 text-xs font-semibold uppercase tracking-widest text-amber-300">
              {getPhaseVoteBoost(currentPhase)}
            </p>
          {/if}
        </div>

        <!-- Text input -->
        <div class="space-y-2">
          {#if currentPhase === "catchphrase"}
            <div class="rounded-xl border border-indigo-700/60 bg-indigo-950/40 p-3 text-sm text-indigo-100">
              <p class="font-semibold">Finish the brag:</p>
              <p class="mt-1 text-base font-black text-app-primary">"That's why they call me ..."</p>
              {#if catchphraseExamples.length > 0}
                <p class="mt-2 text-xs text-indigo-200">
                  Examples: {catchphraseExamples.join(" • ")}
                </p>
              {/if}
            </div>
          {/if}
          <input
            type="text"
            maxlength="60"
            placeholder={currentPhase === "catchphrase" ? "the coupon surgeon / Dr. Oops-But-It-Worked / ..." : "Type your answer..."}
            bind:value={submissionText}
            class="w-full px-4 py-3 rounded-xl bg-app-surface-alt border border-app text-app-primary placeholder-app focus:border-amber-500 focus:outline-none"
            on:keydown={submitEntryFromKeyboard}
          />
          <p class="text-xs text-app-faint text-right">{submissionText.length}/60</p>
        </div>

        <!-- Body part selector (complaint) -->
        {#if bodyParts.length > 0}
          <div class="space-y-2">
            <p class="text-xs text-app-muted uppercase tracking-widest">Select body part *</p>
            <MedicalStoryBodyModel
              allowedParts={bodyParts}
              bind:selectedPart={selectedBodyPart}
              interactive={true}
              compact={true}
            />
            <div class="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
              {#each bodyParts as part}
                <button
                  class="min-h-[44px] px-3 py-1 rounded-lg text-xs font-medium border transition-colors
                    {selectedBodyPart === part
                      ? 'border-amber-500 bg-amber-900/60 text-amber-200'
                      : 'border-app bg-app-surface-alt text-app-muted active:border-amber-500'}"
                  on:click={() => selectedBodyPart = part}
                >
                  {part}
                </button>
              {/each}
            </div>
          </div>
        {/if}

        {#if funnyTests.length > 0}
          <div class="space-y-2">
            <div class="flex items-center justify-between">
              <p class="text-xs text-app-muted uppercase tracking-widest">Funny tests run</p>
              <p class="text-xs text-app-faint">Optional, up to 3</p>
            </div>
            <div class="flex flex-wrap gap-2">
              {#each funnyTests as test}
                <button
                  class="min-h-[44px] px-3 py-2 rounded-xl text-xs font-semibold border transition-colors
                    {selectedTests.includes(test)
                      ? 'border-cyan-400 bg-cyan-900/60 text-cyan-100'
                      : selectedTests.length >= 3
                        ? 'border-app-strong bg-app-overlay text-app-dim cursor-not-allowed'
                        : 'border-app bg-app-surface-alt text-app-secondary active:border-cyan-500'}"
                  disabled={!selectedTests.includes(test) && selectedTests.length >= 3}
                  on:click={() => toggleFunnyTest(test)}
                >
                  {test}
                </button>
              {/each}
            </div>
          </div>
        {/if}

        <!-- Action selector (procedure) -->
        {#if actions.length > 0}
          <div class="space-y-2">
            <p class="text-xs text-app-muted uppercase tracking-widest">Select action *</p>
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {#each actions as actionItem}
                <button
                  class="min-h-[44px] px-2 py-3 rounded-xl text-sm font-bold border transition-colors
                    {selectedAction === actionItem
                      ? 'border-amber-500 bg-amber-900/60 text-amber-200'
                      : 'border-app bg-app-surface-alt text-app-muted active:border-amber-500'}"
                  on:click={() => selectedAction = actionItem}
                >
                  {actionItem}
                </button>
              {/each}
            </div>
          </div>
        {/if}

        {#if submitError}
          <p class="form-error justify-center" role="alert">{submitError}</p>
        {/if}

        <button
          type="button"
          class="btn btn-warning btn-block"
          disabled={!canSubmitEntry || submitting}
          aria-busy={submitting}
          on:click={submitEntry}
        >
          {submitting ? 'Submitting...' : 'Submit'}
        </button>
        {#if requiresBodyPart && !selectedBodyPart}
          <p class="text-xs text-amber-300 text-center">Pick a body part to finish your answer.</p>
        {:else if requiresAction && !selectedAction}
          <p class="text-xs text-amber-300 text-center">Pick an action to finish your answer.</p>
        {/if}
      {/if}
    </div>

  {:else if subPhase === "voting"}
    <!-- ── Voting phase ─────────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4">
      <div class="text-center">
        <p class="text-3xl">{phaseIcons[currentPhase]}</p>
        <h2 class="text-lg font-black text-indigo-400">Vote: {phaseLabels[currentPhase]}</h2>
        <p class="text-sm text-app-muted mt-1">
          {Math.ceil(votingTimeLeft)}s remaining
        </p>
        {#if getPhaseVoteBoost(currentPhase)}
          <p class="mt-2 text-xs font-semibold uppercase tracking-widest text-indigo-300">
            {getPhaseVoteBoost(currentPhase)}
          </p>
        {/if}
      </div>

      {#if voteSubmitted}
        <div class="bg-green-900/50 border border-green-600 rounded-xl p-4 text-center">
          <p class="text-green-200 font-bold">Vote cast! ✅</p>
        </div>
      {:else if votingSubmissions.length === 0}
        <p class="text-app-muted text-center">No other submissions to vote on.</p>
      {:else}
        <!-- TODO: Replace with 3D scene for voting (Three.js) -->
        <div class="space-y-3">
          {#each votingSubmissions as sub}
            <button
              class="w-full text-left px-4 py-3 rounded-xl border transition-colors
                {votedFor === sub.playerId
                  ? 'border-indigo-500 bg-indigo-900 text-app-primary'
                  : 'border-app bg-app-surface-alt text-app-secondary active:border-indigo-500'}"
              on:click={() => castVote(sub.playerId)}
              disabled={voteSubmitted}
            >
              <p class="font-semibold text-sm">"{sub.text}"</p>
              {#if sub.bodyPart}
                <p class="text-xs text-app-muted mt-1">📍 {sub.bodyPart}</p>
              {/if}
              {#if sub.action}
                <p class="text-xs text-app-muted mt-1">⚡ {sub.action}</p>
              {/if}
              {#if sub.tests && sub.tests.length > 0}
                <p class="text-xs text-app-muted mt-1">🧪 {sub.tests.join(", ")}</p>
              {/if}
            </button>
          {/each}
        </div>
      {/if}
    </div>

  {:else if subPhase === "results_pending"}
    <!-- ── Results pending ─────────────────────────────────────── -->
    <div class="flex-1 flex items-center justify-center">
      <div class="w-full max-w-sm space-y-4 text-center">
        <p class="text-4xl">{phaseIcons[currentPhase]}</p>
        <h2 class="text-2xl font-black text-emerald-300">The results are in...</h2>
        <p class="text-sm text-app-muted">
          Revealing the winning {phaseLabels[currentPhase].toLowerCase()} next.
        </p>
      </div>
    </div>

  {:else if subPhase === "phase_result"}
    <!-- ── Phase result ─────────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4 text-center">
      <p class="text-3xl">{phaseIcons[currentPhase]}</p>
      <h2 class="text-lg font-black text-emerald-400">
        {phaseLabels[currentPhase]} {tiedWinners.length > 1 ? "— It's a Tie!" : tiedWinners.length === 1 ? "Winner!" : "— No Winner"}
      </h2>

      {#if tiedWinners.length > 1}
        <div class="bg-gradient-to-br from-amber-900/50 to-yellow-900/50 border border-amber-500 rounded-xl p-4 space-y-3">
          <p class="text-xs text-amber-400 uppercase tracking-widest">
            {tiedWinners.length}-way tie · {tiedWinners[0].voteCount} vote{tiedWinners[0].voteCount !== 1 ? 's' : ''} each
          </p>
          {#each tiedWinners as winner (winner.playerId)}
            <div class="rounded-lg bg-app-overlay p-3 text-left">
              <p class="font-bold text-app-primary break-words">"{winner.text}"</p>
              {#if winner.bodyPart}
                <p class="text-xs text-app-secondary">📍 {winner.bodyPart}</p>
              {/if}
              {#if winner.action}
                <p class="text-xs text-app-secondary">⚡ {winner.action}</p>
              {/if}
              {#if winner.tests && winner.tests.length > 0}
                <p class="text-xs text-app-secondary">🧪 {winner.tests.join(", ")}</p>
              {/if}
              <p class="text-xs text-app-muted">by {getPlayerName(winner.playerId)} · +{phasePoints[winner.playerId] ?? 0}</p>
            </div>
          {/each}
        </div>
      {:else if phaseWinner}
        <div class="bg-gradient-to-br from-amber-900/50 to-yellow-900/50 border border-amber-500 rounded-xl p-6 space-y-2">
          {#if hasBodyModel(phaseWinner, currentPhase)}
            <MedicalStoryBodyModel
              allowedParts={bodyParts}
              selectedPart={phaseWinner.bodyPart}
              compact={true}
            />
          {/if}
          <p class="text-xs text-amber-400 uppercase tracking-widest">Winner</p>
          <p class="text-lg font-bold text-app-primary">"{phaseWinner.text}"</p>
          {#if phaseWinner.bodyPart}
            <p class="text-sm text-amber-200">📍 {phaseWinner.bodyPart}</p>
          {/if}
          {#if phaseWinner.action}
            <p class="text-sm text-amber-200">⚡ {phaseWinner.action}</p>
          {/if}
          {#if phaseWinner.tests && phaseWinner.tests.length > 0}
            <p class="text-sm text-amber-200">🧪 {phaseWinner.tests.join(", ")}</p>
          {/if}
          <p class="text-sm text-app-secondary">by {getPlayerName(phaseWinner.playerId)}</p>
          <p class="text-amber-300 font-bold">{phaseWinner.voteCount} vote{phaseWinner.voteCount !== 1 ? 's' : ''}</p>
        </div>
      {:else if phaseResults.length > 0}
        <p class="text-app-muted">No votes were cast, so nobody wins this phase.</p>
      {:else}
        <p class="text-app-muted">No winner this round.</p>
      {/if}

      {#if topPhaseResults.length > 0}
        <div class="space-y-2">
          <p class="text-xs font-semibold uppercase tracking-widest text-app-muted">Top 3 Results</p>
          {#each topPhaseResults as result, i}
            <div class={`rounded-xl border p-3 text-left ${i === 0 ? "border-amber-500 bg-amber-950/20" : "border-app bg-app-overlay"}`}>
              <div class="flex items-start justify-between gap-3">
                <div class="flex-1 min-w-0">
                  <p class={`text-xs uppercase tracking-widest ${i === 0 ? "text-amber-300" : "text-app-faint"}`}>#{i + 1} · {getPlayerName(result.playerId)}</p>
                  <p class="mt-1 text-sm font-semibold text-app-primary break-words">"{result.text}"</p>
                  {#if result.bodyPart}
                    <p class="mt-1 text-xs text-app-secondary">📍 {result.bodyPart}</p>
                  {/if}
                  {#if result.action}
                    <p class="mt-1 text-xs text-app-secondary">⚡ {result.action}</p>
                  {/if}
                  {#if result.tests && result.tests.length > 0}
                    <p class="mt-1 text-xs text-app-secondary">🧪 {result.tests.join(", ")}</p>
                  {/if}
                </div>
                <div class="text-right text-xs whitespace-nowrap">
                  <p class="font-bold text-app-secondary">{result.voteCount}🗳️</p>
                  <p class={`mt-1 font-semibold ${(phasePoints[result.playerId] ?? 0) > 0 ? "text-emerald-300" : "text-app-faint"}`}>+{phasePoints[result.playerId] ?? 0}</p>
                </div>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      {#if myPhaseResult && !myPhaseResultInTopThree}
        <div class="rounded-xl border border-emerald-600/40 bg-emerald-950/20 p-4 text-left">
          <p class="text-xs font-semibold uppercase tracking-widest text-emerald-300">Your result</p>
          <div class="mt-2 flex items-start justify-between gap-3">
            <div class="flex-1 min-w-0">
              <p class="text-sm font-semibold text-app-primary">#{myPhasePlacement} · "{myPhaseResult.text}"</p>
              <p class="mt-1 text-xs text-app-muted">{myPhaseResult.voteCount} vote{myPhaseResult.voteCount !== 1 ? 's' : ''}</p>
            </div>
            <p class={`text-sm font-bold ${((myPhasePoints ?? 0) > 0) ? "text-emerald-300" : "text-app-faint"}`}>+{myPhasePoints ?? 0}</p>
          </div>
        </div>
      {/if}

      <!-- My points -->
      {#if me && myPhasePoints !== undefined}
        <p class={`text-2xl font-black ${(myPhasePoints ?? 0) > 0 ? "text-green-400" : "text-app-faint"}`}>+{myPhasePoints ?? 0} pts</p>
      {/if}
    </div>

  {:else if subPhase === "round_recap"}
    <!-- ── Round recap ──────────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4 text-center">
      <h2 class="text-xl font-black text-fuchsia-400">Round Recap</h2>

      <div class="space-y-3">
        {#each allPhases as phase}
          <div class="bg-app-surface-alt rounded-xl p-3 text-left">
            <p class="text-xs text-app-muted uppercase tracking-widest mb-1">
              {phaseIcons[phase]} {phaseLabels[phase]}
            </p>
            {#if phaseWinners[phase]}
              <p class="text-sm text-app-primary font-medium">"{phaseWinners[phase]?.text}"</p>
              {#if phaseWinners[phase]?.tests && phaseWinners[phase]?.tests?.length}
                <p class="text-xs text-app-secondary mt-1">🧪 {phaseWinners[phase]?.tests?.join(", ")}</p>
              {/if}
              {#if phaseWinners[phase]?.action}
                <p class="text-xs text-app-secondary mt-1">⚡ {phaseWinners[phase]?.action}</p>
              {/if}
              <p class="text-xs text-app-muted">by {getPlayerName(phaseWinners[phase]?.playerId ?? '')}</p>
            {:else}
              <p class="text-sm text-app-faint">No winner</p>
            {/if}
          </div>
        {/each}
      </div>

      <!-- My total points this round -->
      {#if me && roundScores[me.id]}
        <div class="bg-gradient-to-r from-emerald-900 to-green-900 border border-emerald-500 rounded-xl p-4">
          <p class="text-xs text-emerald-400 uppercase tracking-widest">Your Round Score</p>
          <p class="text-3xl font-black text-emerald-300">+{roundScores[me.id]}</p>
        </div>
      {/if}
    </div>
  {/if}
</div>
