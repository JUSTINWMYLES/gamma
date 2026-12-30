<script lang="ts">
  /**
   * Phone game component for "Medical Story" (registry-43).
   *
   * One round is one patient's story, written by the room:
   *   intro (ambulance) → role vote → roles → for each phase
   *   (complaint → diagnosis → procedure → catchphrase):
   *   preview → submission → voting → drumroll → result → recap (the story)
   * The practice round draws roles and plays the complaint only.
   *
   * Each phase's winner becomes canon: "The story so far" sits above every
   * prompt and the prompts name the cast and build on the earlier winners
   * (helpers in games/shared/medicalStory.ts). The phone works without a TV.
   *
   * Server messages listened (see the server header for payloads):
   *   ms_intro, ms_role_phase, ms_role_vote_ack, ms_roles_assigned,
   *   ms_phase_preview, ms_submission_phase, ms_submit_ack, ms_voting_phase,
   *   ms_vote_ack, ms_entry_removed, ms_progress, ms_results_pending,
   *   ms_phase_result, ms_round_recap, round_skipped
   *
   * When an author leaves for good mid-vote, `ms_entry_removed` takes their
   * card off the ballot at once (a short exit), and a voter who had picked
   * it is asked to vote again (`ms_vote_ack` with `removedId`).
   *
   * Unsent work survives a reconnect (lib/drafts.ts): the role picks and the
   * phase's entry (text, body part, action, tests) are kept per round and
   * come back when the replayed phase arrives, unless the server's
   * `ms_role_vote_ack` / `ms_submit_ack` says it already has them.
   */
  import { onMount, onDestroy } from "svelte";
  import { flip } from "svelte/animate";
  import { fade } from "svelte/transition";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import MedicalStoryBodyModel from "../../components/MedicalStoryBodyModel.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import MedicalStoryGlyph from "../shared/MedicalStoryGlyph.svelte";
  import MedicalStoryChart from "../shared/MedicalStoryChart.svelte";
  import MedicalStoryDoneRow from "../shared/MedicalStoryDoneRow.svelte";
  import MedicalStoryAmbulance from "../shared/MedicalStoryAmbulance.svelte";
  import MedicalStoryHeartbeat from "../shared/MedicalStoryHeartbeat.svelte";
  import { errorHaptic, impactHaptic, selectionHaptic, successHaptic } from "../../lib/haptics";
  import { isRecord, openDrafts, roundKey, textField } from "../../lib/drafts";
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
    storyCast,
    storyLine,
    storyLines,
    voteWeight,
    type GamePhase,
    type HistoryEntry,
    type PhaseResult,
    type Progress,
    type RecapTimelineEntry,
    type StoryEntry,
    type StoryPayload,
  } from "../shared/medicalStory";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: tvConnected = !!state?.viewScreenConnected;
  let showStoryPeek = false;

  /** C9: per-handler unsubscribe fns so onDestroy deregisters every handler. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Drafts: unsent work kept across a reconnect (this round only) ───
  const draftRound = roundKey(state);
  const drafts = openDrafts(() => ({ roomCode: state?.roomCode, player: me?.name, game: "medical_story", round: draftRound }));
  const MAX_ENTRY_LENGTH = 60;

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
  type MainRole = "patient" | "doctor" | "nurse";
  type Timed = { durationMs: number; serverTimestamp: number };

  let subPhase: SubPhase = "waiting";
  let practiceRound = false;

  // ── Story context (every phase message carries it) ──────────────────
  let roles: Record<string, string> = {};
  let history: HistoryEntry[] = [];
  let phases: GamePhase[] = [...ALL_PHASES];
  let currentPhase: GamePhase = "complaint";

  // ── Timer (M15: skew-safe) and progress (M3) ────────────────────────
  let secs = 0;
  let timerTotal = 1;
  const ticker = createTicker((left) => (secs = left));
  let progress: Progress | null = null;

  // ── Role voting ──────────────────────────────────────────────────────
  const ROLE_PICKS: MainRole[] = ["patient", "doctor", "nurse"];
  let playerList: { id: string; name: string }[] = [];
  let picks: Record<MainRole, string> = { patient: "", doctor: "", nurse: "" };
  let roleVoteStatus: "idle" | "sending" | "accepted" = "idle";
  let roleVoteError = "";

  // ── Submission phase ─────────────────────────────────────────────────
  let submissionText = "";
  let selectedBodyPart = "";
  let selectedAction = "";
  let selectedTests: string[] = [];
  let submitted = false;
  let submitting = false;
  let submitError = "";
  let submitErrorKey = 0;
  let mySubmittedText = "";
  let showPartList = false;

  let bodyParts: string[] = [];
  let actions: string[] = [];
  let funnyTests: string[] = [];
  let catchphraseExamples: string[] = [];

  // ── Voting phase (M8: select, then Vote; changeable until it closes) ─
  let votingSubmissions: StoryEntry[] = [];
  let myEntry: StoryEntry | null = null;
  let selectedVote = "";
  let votedFor = "";
  let voteSending = false;
  let voteError = "";
  let voteErrorKey = 0;
  /** "An entry was withdrawn…": shown for a few seconds after a card leaves. */
  let withdrawnNotice = "";
  let withdrawnTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Phase result ─────────────────────────────────────────────────────
  let phaseResults: PhaseResult[] = [];
  let phaseWinner: PhaseResult | null = null;
  /** G43-1: every tied first-place entry (empty when nobody voted). */
  let tiedWinners: PhaseResult[] = [];
  let resultCanon: PhaseResult | null = null;
  let phasePoints: Record<string, number> = {};
  /** Phases already celebrated (a resync replays the result). */
  let celebrated = new Set<string>();
  let showConfetti = false;

  // ── Round recap ──────────────────────────────────────────────────────
  let roundScores: Record<string, number> = {};
  let recapTimeline: RecapTimelineEntry[] = [];
  let recapRevealed = 0;
  let recapTimer: ReturnType<typeof setInterval> | null = null;

  // ── Round skipped ────────────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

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

  /** A card leaving the ballot: shrinks and fades (a plain fade under reduced motion). */
  function withdraw(node: Element, { duration = 260 }: { duration?: number } = {}) {
    if (prefersReducedMotion()) return fade(node, { duration: 150 });
    return {
      duration,
      css: (t: number) => `opacity: ${t}; transform: scale(${0.9 + 0.1 * t}) translateX(${(1 - t) * -12}px);`,
    };
  }

  function stopTimers() {
    ticker.stop();
    if (recapTimer) {
      clearInterval(recapTimer);
      recapTimer = null;
    }
  }

  // ── Message handlers ─────────────────────────────────────────────────

  function onIntro(data: StoryPayload & Timed & { practice?: boolean }) {
    subPhase = "intro";
    practiceRound = Boolean(data.practice);
    roundSkipped = false;
    progress = null;
    celebrated = new Set();
    applyStory(data);
    stopTimers();
    impactHaptic("medium");
  }

  function onRolePhase(data: StoryPayload & Timed & { playerList: { id: string; name: string }[] }) {
    subPhase = "role_voting";
    playerList = data.playerList;
    picks = { patient: "", doctor: "", nurse: "" };
    roleVoteStatus = "idle";
    roleVoteError = "";
    progress = null;
    restoreRolePicks();
    applyStory(data);
    startTimer(data);
  }

  function onRoleVoteAck(data: { accepted?: boolean; reason?: string; playerList?: { id: string; name: string }[] } = {}) {
    if (data.accepted === false) {
      roleVoteStatus = "idle";
      roleVoteError = data.reason ?? "That vote didn't go through. Try again.";
      if (data.playerList) {
        playerList = data.playerList;
        const ids = new Set(playerList.map((p) => p.id));
        picks = {
          patient: ids.has(picks.patient) ? picks.patient : "",
          doctor: ids.has(picks.doctor) ? picks.doctor : "",
          nurse: ids.has(picks.nurse) ? picks.nurse : "",
        };
      }
      errorHaptic();
      return;
    }
    // Accepted (a resync after a refresh sends `{ accepted: true }`).
    roleVoteStatus = "accepted";
    roleVoteError = "";
    drafts.clear("roles");
  }

  function onRolesAssigned(data: StoryPayload & Timed & { practice?: boolean }) {
    subPhase = "roles_assigned";
    practiceRound = Boolean(data.practice);
    progress = null;
    applyStory(data);
    stopTimers();
    impactHaptic("light");
  }

  function onPhasePreview(data: StoryPayload & Timed & { phase: GamePhase }) {
    subPhase = "phase_preview";
    currentPhase = data.phase;
    progress = null;
    applyStory(data);
    startTimer(data);
  }

  function onSubmissionPhase(
    data: StoryPayload & Timed & {
      phase: GamePhase;
      bodyParts?: string[];
      actions?: string[];
      tests?: string[];
      promptExamples?: string[];
    },
  ) {
    subPhase = "submission";
    currentPhase = data.phase;
    bodyParts = data.bodyParts ?? [];
    actions = data.actions ?? [];
    funnyTests = data.tests ?? [];
    catchphraseExamples = data.promptExamples ?? [];
    submissionText = "";
    selectedBodyPart = "";
    selectedAction = "";
    selectedTests = [];
    submitted = false;
    submitting = false;
    submitError = "";
    mySubmittedText = "";
    showPartList = false;
    showStoryPeek = false;
    progress = null;
    restoreEntry(data.phase);
    applyStory(data);
    startTimer(data);
  }

  function onSubmitAck(data: { accepted: boolean; reason?: string }) {
    submitting = false;
    if (data.accepted) {
      submitted = true;
      submitError = "";
      mySubmittedText = mySubmittedText || submissionText.trim();
      drafts.clear(`entry:${currentPhase}`);
      successHaptic();
    } else {
      submitError = data.reason ?? "Submission failed";
      submitErrorKey += 1;
      errorHaptic();
    }
  }

  function onVotingPhase(data: StoryPayload & Timed & { phase: GamePhase; submissions: StoryEntry[] }) {
    subPhase = "voting";
    currentPhase = data.phase;
    votingSubmissions = data.submissions.filter((s) => s.playerId !== me?.id);
    myEntry = data.submissions.find((s) => s.playerId === me?.id) ?? null;
    selectedVote = "";
    votedFor = "";
    voteSending = false;
    voteError = "";
    showStoryPeek = false;
    clearWithdrawnNotice();
    progress = null;
    applyStory(data);
    startTimer(data);
  }

  /**
   * An author left for good: their card leaves the ballot now, for everyone.
   * `removedIds` lists every id they had this round (a refresh changes it), so
   * a ballot that predates their refresh still finds the card. If it was our
   * vote, the `ms_vote_ack` that follows asks us to vote again.
   */
  function onEntryRemoved(data: { phase?: GamePhase; stage?: string; removedId?: string; removedIds?: string[] } = {}) {
    if (subPhase !== "voting" || data.phase !== currentPhase) return;
    const gone = new Set([...(data.removedIds ?? []), ...(data.removedId ? [data.removedId] : [])]);
    if (!votingSubmissions.some((s) => gone.has(s.playerId))) return;
    votingSubmissions = votingSubmissions.filter((s) => !gone.has(s.playerId));
    const lostSelection = gone.has(selectedVote) && !gone.has(votedFor);
    if (gone.has(selectedVote)) selectedVote = "";
    withdrawnNotice = lostSelection
      ? "The entry you picked was withdrawn: its writer left. Pick another."
      : "An entry was withdrawn: its writer left the game.";
    if (withdrawnTimer) clearTimeout(withdrawnTimer);
    withdrawnTimer = setTimeout(() => {
      withdrawnNotice = "";
      withdrawnTimer = null;
    }, 4_000);
    if (lostSelection) errorHaptic();
  }

  /**
   * The server answers every vote with the vote it now holds. A rejection
   * carries a `reason`, and `removedId` when that entry left the vote (its
   * author left the game), so it is taken off the list here.
   */
  function onVoteAck(data: { targetPlayerId?: string | null; reason?: string; removedId?: string } = {}) {
    voteSending = false;
    const removedId = data.removedId;
    if (removedId) {
      votingSubmissions = votingSubmissions.filter((s) => s.playerId !== removedId);
      if (selectedVote === removedId) selectedVote = "";
      // The error below says it better than the general notice.
      if (data.reason) clearWithdrawnNotice();
    }
    votedFor = data.targetPlayerId ?? "";
    // A resync after a refresh tells us who we already voted for.
    if (votedFor && !selectedVote) selectedVote = votedFor;
    voteError = data.reason ?? "";
    if (data.reason) {
      voteErrorKey += 1;
      errorHaptic();
    }
  }

  function onProgress(data: Progress) {
    progress = data;
  }

  function onResultsPending(data: StoryPayload & Timed & { phase: GamePhase }) {
    subPhase = "results_pending";
    clearWithdrawnNotice();
    currentPhase = data.phase;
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
    },
  ) {
    subPhase = "phase_result";
    currentPhase = data.phase;
    phaseResults = data.results;
    phaseWinner = data.phaseWinner;
    tiedWinners = data.phaseWinners ?? (data.phaseWinner ? [data.phaseWinner] : []);
    resultCanon = data.canon ?? data.phaseWinner ?? null;
    phasePoints = data.points;
    applyStory(data);
    stopTimers();

    const won = Boolean(me && tiedWinners.some((w) => w.playerId === me?.id));
    showConfetti = false;
    if (won && !celebrated.has(data.phase)) {
      celebrated = new Set(celebrated).add(data.phase);
      showConfetti = true;
      successHaptic();
    }
  }

  function onRoundRecap(
    data: StoryPayload & Partial<Timed> & {
      scores: Record<string, number>;
      recapTimeline?: RecapTimelineEntry[];
    },
  ) {
    const replay = subPhase === "round_recap";
    subPhase = "round_recap";
    roundScores = data.scores ?? {};
    recapTimeline = data.recapTimeline ?? [];
    applyStory(data);
    if (replay && recapTimer) return;
    stopTimers();

    const receivedAt = Date.now();
    const serverTs = data.serverTimestamp ?? receivedAt;
    const duration = data.durationMs ?? 12_000;
    const tick = () => {
      if (recapTimeline.length === 0) {
        recapRevealed = phases.length;
      } else {
        const elapsed = elapsedMs(Date.now(), serverTs, receivedAt, duration);
        recapRevealed = recapTimeline.filter((entry) => elapsed >= entry.revealAtMs).length;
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
    stopTimers();
  }

  // ── Drafts ───────────────────────────────────────────────────────────

  /** Role picks made before a reconnect, for players still in the list. */
  function restoreRolePicks() {
    const saved = drafts.load("roles", isRecord);
    if (!saved) return;
    const ids = new Set(playerList.map((p) => p.id));
    const keep = (id: string) => (ids.has(id) ? id : "");
    picks = {
      patient: keep(textField(saved, "patient", 64)),
      doctor: keep(textField(saved, "doctor", 64)),
      nurse: keep(textField(saved, "nurse", 64)),
    };
  }

  /** This phase's entry as it was before a reconnect (the options still have to be on offer). */
  function restoreEntry(phase: GamePhase) {
    const saved = drafts.load(`entry:${phase}`, isRecord);
    if (!saved) return;
    submissionText = textField(saved, "text", MAX_ENTRY_LENGTH);
    const bodyPart = textField(saved, "bodyPart", 64);
    const actionName = textField(saved, "action", 64);
    selectedBodyPart = bodyParts.includes(bodyPart) ? bodyPart : "";
    selectedAction = actions.includes(actionName) ? actionName : "";
    selectedTests = (Array.isArray(saved.tests) ? saved.tests : [])
      .filter((t): t is string => typeof t === "string" && funnyTests.includes(t))
      .slice(0, 3);
  }

  function saveEntry(phase: GamePhase, text: string, bodyPart: string, actionName: string, tests: string[]) {
    const empty = !text && !bodyPart && !actionName && tests.length === 0;
    drafts.save(`entry:${phase}`, empty ? null : { text, bodyPart, action: actionName, tests });
  }

  $: if (subPhase === "submission" && !submitted) {
    saveEntry(currentPhase, submissionText, selectedBodyPart, selectedAction, selectedTests);
  }
  // Every other step means the role vote and the last entry are over (a
  // resync replays only the current step, so this never fires mid-entry).
  $: if (subPhase !== "waiting" && subPhase !== "role_voting" && subPhase !== "submission") drafts.clear();

  // ── Actions ──────────────────────────────────────────────────────────

  function pick(role: MainRole, playerId: string) {
    roleVoteError = "";
    picks = { ...picks, [role]: picks[role] === playerId ? "" : playerId };
    selectionHaptic();
    drafts.save("roles", picks.patient || picks.doctor || picks.nurse ? picks : null);
  }

  /** The other role this player is already picked for, if any. */
  function pickedElsewhere(role: MainRole, playerId: string): MainRole | null {
    for (const other of ROLE_PICKS) {
      if (other !== role && picks[other] === playerId) return other;
    }
    return null;
  }

  function submitRoleVote() {
    if (!roleVoteValid || roleVoteStatus !== "idle") return;
    roleVoteStatus = "sending";
    roleVoteError = "";
    room.send("game_input", {
      action: "ms_role_vote",
      patient: picks.patient,
      doctor: picks.doctor,
      nurse: picks.nurse,
    });
  }

  function submitEntry() {
    if (!canSubmitEntry || submitted || submitting) return;

    submitError = "";
    submitting = true;
    mySubmittedText = submissionText.trim();

    room.send("game_input", {
      action: "ms_submit",
      text: submissionText.trim(),
      bodyPart: selectedBodyPart || undefined,
      actionName: selectedAction || undefined,
      tests: selectedTests,
    });
  }

  function submitEntryFromKeyboard(event: KeyboardEvent) {
    if (event.key !== "Enter" || !canSubmitEntry) return;
    event.preventDefault();
    submitEntry();
  }

  function toggleFunnyTest(test: string) {
    if (selectedTests.includes(test)) {
      selectedTests = selectedTests.filter((item) => item !== test);
      return;
    }
    if (selectedTests.length >= 3) return;
    selectedTests = [...selectedTests, test];
  }

  function chooseVote(playerId: string) {
    selectedVote = playerId;
    voteError = "";
    selectionHaptic();
  }

  function castVote() {
    if (!selectedVote || selectedVote === votedFor || voteSending) return;
    voteSending = true;
    room.send("game_input", { action: "ms_vote", targetPlayerId: selectedVote });
  }

  // ── Reactive state ───────────────────────────────────────────────────
  $: myRole = asRole(roles[me?.id ?? ""]);
  $: hasRoles = Object.keys(roles).length > 0;
  $: cast = storyCast(roles, (id) => state.players.get(id)?.name);
  $: lines = storyLines(history, cast, phases);
  $: prompt = phasePrompt(currentPhase, history, cast);
  $: meta = PHASE_META[currentPhase];
  $: partNumber = Math.max(1, phases.indexOf(currentPhase) + 1);
  $: myWeight = voteWeight(myRole, currentPhase);
  $: boostCopy = phaseBoostCopy(currentPhase);
  $: showPhaseHeader = subPhase === "phase_preview" || subPhase === "submission" || subPhase === "voting";

  $: roleVoteValid =
    Boolean(picks.patient && picks.doctor && picks.nurse) &&
    picks.patient !== picks.doctor &&
    picks.patient !== picks.nurse &&
    picks.doctor !== picks.nurse;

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
  $: maxVotes = Math.max(1, ...phaseResults.map((r) => r.voteCount));
  $: myPhaseResult = sortedPhaseResults.find((result) => result.playerId === me?.id) ?? null;
  $: myPhasePlacement = myPhaseResult ? sortedPhaseResults.findIndex((result) => result.playerId === myPhaseResult?.playerId) + 1 : 0;
  $: myPhaseResultInTopThree = topPhaseResults.some((result) => result.playerId === me?.id);
  $: myPhasePoints = me ? phasePoints[me.id] : undefined;
  $: iWon = Boolean(me && tiedWinners.some((w) => w.playerId === me?.id));
  $: resultLine = resultCanon ? storyLine(currentPhase, resultCanon, cast, !phaseWinner) : null;
  $: myRoundScore = me ? roundScores[me.id] ?? 0 : 0;

  $: voteLabel = voteSending
    ? "Sending…"
    : !votedFor
      ? "Vote"
      : selectedVote && selectedVote !== votedFor
        ? "Change vote"
        : "Voted";

  // ── Lifecycle ────────────────────────────────────────────────────────

  onMount(() => {
    // M21 (theme #1): a refresh mid-round missed the one-shot phase
    // broadcasts; ask the server to re-send the current phase.
    requestRoundState(room);

    unsubs = [
      room.onMessage("ms_intro", onIntro),
      room.onMessage("ms_role_phase", onRolePhase),
      room.onMessage("ms_role_vote_ack", onRoleVoteAck),
      room.onMessage("ms_roles_assigned", onRolesAssigned),
      room.onMessage("ms_phase_preview", onPhasePreview),
      room.onMessage("ms_submission_phase", onSubmissionPhase),
      room.onMessage("ms_submit_ack", onSubmitAck),
      room.onMessage("ms_voting_phase", onVotingPhase),
      room.onMessage("ms_vote_ack", onVoteAck),
      room.onMessage("ms_entry_removed", onEntryRemoved),
      room.onMessage("ms_progress", onProgress),
      room.onMessage("ms_results_pending", onResultsPending),
      room.onMessage("ms_phase_result", onPhaseResult),
      room.onMessage("ms_round_recap", onRoundRecap),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    drafts.close();
    stopTimers();
    clearWithdrawnNotice();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div
  class="ms-phone flex-1 flex w-full flex-col items-center justify-start gap-4 overflow-y-auto rounded-[28px] border border-app-strong bg-app-overlay px-4 pt-4"
  style="--game-accent: #14b8a6; --game-accent-strong: #0d9488;"
  data-testid="medical-story"
  data-subphase={roundSkipped ? "round_skipped" : subPhase}
>
  {#if roundSkipped}
    <!-- ── Round skipped (held ~4 s by the server) ─────────────── -->
    <div class="flex-1 flex flex-col items-center justify-center gap-3 text-center" data-testid="ms-round-skipped">
      <Icon name="close" size="3rem" />
      <h2 class="display-title">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting" || subPhase === "intro"}
    <!-- ── The ambulance arrives ─────────────────────────────────── -->
    <div class="flex-1 flex flex-col items-center justify-center gap-4 text-center" data-testid="ms-intro">
      <MedicalStoryAmbulance width="11rem" drive={subPhase === "intro"} />
      {#if subPhase === "intro"}
        <h2 class="display-title ms-rise">Patient <span class="pop">incoming!</span></h2>
        <p class="text-app-muted ms-rise" style="animation-delay: 250ms">
          {practiceRound ? "Practice — complaint only." : "Roles up first."}
        </p>
      {:else}
        <p class="text-app-muted">Patient incoming…</p>
      {/if}
    </div>

  {:else if subPhase === "role_voting"}
    <!-- ── Role voting ──────────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4" data-testid="ms-role-vote">
      <header class="flex items-center gap-3">
        <Icon name="team" size="2.5rem" />
        <div class="min-w-0 flex-1">
          <p class="eyebrow">New patient</p>
          <h2 class="ms-title">Assign roles</h2>
        </div>
        <span class="ms-timer" class:hot={secs <= 10} data-testid="ms-timer"><Icon name="timer" size="1.1rem" />{Math.ceil(secs)}</span>
      </header>

      {#if roleVoteStatus === "accepted"}
        <div class="panel ms-done-panel animate-pop-in" data-testid="ms-role-voted">
          <p class="flex items-center justify-center gap-2 font-bold text-app-primary"><Icon name="check" size="1.3rem" /> Vote in!</p>
          <p class="text-sm text-app-muted">Waiting for everyone's votes…</p>
          {#if progress && progress.expectedIds.length > 0}
            <div class="flex items-center justify-center gap-3" data-testid="ms-progress">
              <MedicalStoryDoneRow expectedIds={progress.expectedIds} doneIds={progress.doneIds} {playerOf} size={28} max={7} compact />
              <span class="text-sm font-semibold text-app-secondary">{progress.doneIds.length} of {progress.expectedIds.length} in</span>
            </div>
          {/if}
        </div>
      {:else}
        <p class="text-sm text-app-muted">Pick one player per role.</p>
        {#each ROLE_PICKS as role (role)}
          {@const roleMeta = ROLE_META[role]}
          <section class="space-y-2" data-testid="ms-role-group-{role}">
            <div class="flex items-center gap-2">
              <MedicalStoryGlyph glyph={roleMeta.glyph} tile size="2.25rem" />
              <div class="min-w-0">
                <p class="font-bold text-app-primary leading-tight">{roleMeta.label}</p>
                <p class="text-xs text-app-muted">Vote ×2 in {roleMeta.bonusPhase ? PHASE_META[roleMeta.bonusPhase].short : ""}</p>
              </div>
            </div>
            <div class="flex flex-wrap gap-2">
              {#each playerList as player (player.id)}
                {@const isSelected = picks[role] === player.id}
                {@const elsewhere = pickedElsewhere(role, player.id)}
                <button
                  type="button"
                  class="ms-pick ms-pick-{role}"
                  class:on={isSelected}
                  disabled={Boolean(elsewhere)}
                  aria-pressed={isSelected}
                  on:click={() => pick(role, player.id)}
                  data-testid="ms-role-chip"
                  data-role={role}
                  data-player-id={player.id}
                >
                  <PlayerIcon player={playerOf(player.id)} size={24} />
                  <span class="truncate">{player.name}</span>
                  {#if elsewhere}
                    <span class="text-[10px] font-bold uppercase tracking-widest">{ROLE_META[elsewhere].label}</span>
                  {/if}
                </button>
              {/each}
            </div>
          </section>
        {/each}
        {#if roleVoteError}
          {#key roleVoteError}
            <p class="form-error justify-center animate-shake" role="alert" data-testid="ms-role-error">{roleVoteError}</p>
          {/key}
        {/if}
      {/if}
    </div>

  {:else if subPhase === "roles_assigned"}
    <!-- ── Roles: your card first (M11 / V5) ──────────────────────── -->
    <div class="w-full max-w-sm space-y-4" data-testid="ms-roles">
      <div class="ms-role-card panel animate-pop-in" data-testid="ms-my-role" data-role={myRole}>
        <MedicalStoryGlyph glyph={ROLE_META[myRole].glyph} tile size="4.5rem" />
        <div class="min-w-0">
          <p class="eyebrow">{practiceRound ? "Practice: random role" : "Your role"}</p>
          <p class="ms-role-name">You're the {ROLE_META[myRole].label.toLowerCase()}</p>
          <p class="text-sm text-app-secondary">
            {#if ROLE_META[myRole].bonusPhase}
              Vote ×2 in {PHASE_META[ROLE_META[myRole].bonusPhase ?? "complaint"].short.toLowerCase()}.
            {:else}
              Standard vote in every phase.
            {/if}
          </p>
        </div>
      </div>
      {#if !tvConnected}
        <ul class="space-y-1.5">
          {#each Object.entries(roles).filter(([id]) => id !== me?.id) as [playerId, role], i (playerId)}
            {@const r = asRole(role)}
            <li class="ms-cast-row ms-rise" style="animation-delay: {150 + i * 70}ms">
              <PlayerIcon player={playerOf(playerId)} size={28} />
              <span class="min-w-0 flex-1 truncate text-sm font-semibold text-app-primary">{getPlayerName(playerId)}</span>
              <span class="chip"><MedicalStoryGlyph glyph={ROLE_META[r].glyph} class="chip-icon" />{ROLE_META[r].label}</span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="text-center text-xs text-app-muted">Full cast on TV</p>
      {/if}
    </div>

  {:else if showPhaseHeader}
    <!-- ── Preview, writing and voting share a header (M11 role chip) ── -->
    <div class="w-full max-w-sm space-y-3">
      <header data-testid="ms-phase-header">
        <div class="flex items-center gap-3">
          {#key currentPhase}
            <span class="animate-pop-in"><MedicalStoryGlyph glyph={meta.glyph} tile size="3rem" /></span>
          {/key}
          <div class="min-w-0 flex-1">
            <p class="eyebrow">
              {practiceRound ? "Practice · " : ""}Part {partNumber} of {phases.length}{subPhase === "voting" ? " · Vote" : subPhase === "phase_preview" ? " · Next up" : ""}
            </p>
            <h2 class="ms-title">{meta.label}</h2>
          </div>
          {#if subPhase !== "phase_preview"}
            <span class="ms-timer" class:hot={secs <= 10} data-testid="ms-timer"><Icon name="timer" size="1.1rem" />{Math.ceil(secs)}</span>
          {/if}
        </div>
        {#if hasRoles}
          <div class="mt-2 flex flex-wrap gap-1.5">
            <span class="chip" data-testid="ms-role-chip-me"><MedicalStoryGlyph glyph={ROLE_META[myRole].glyph} class="chip-icon" />You're the {ROLE_META[myRole].label.toLowerCase()}</span>
            {#if myWeight === 2}
              <span class="chip ms-chip-boost" data-testid="ms-vote-boost">Your vote ×2</span>
            {/if}
            {#if progress && progress.expectedIds.length > 0 && subPhase !== "phase_preview"}
              <span class="chip" data-testid="ms-progress-count">{progress.doneIds.length}/{progress.expectedIds.length} in</span>
            {/if}
          </div>
        {/if}
      </header>

      {#if subPhase === "phase_preview"}
        <!-- Think time: the prompt and the story before typing opens (V9). -->
        {#if tvConnected}
          <div class="panel p-5 text-center space-y-2 ms-rise" data-testid="ms-prompt">
            <div class="flex justify-center"><Icon name="tv" size="2.25rem" /></div>
            <p class="eyebrow">Eyes on the TV</p>
            <p class="ms-prompt-head">{meta.label}</p>
            {#if boostCopy}
              <p class="text-xs font-semibold uppercase tracking-widest text-app-muted">{boostCopy}</p>
            {/if}
          </div>
        {:else}
          <div class="ms-prompt panel ms-rise" data-testid="ms-prompt">
            <p class="ms-prompt-head">{prompt.headline}</p>
            <p class="ms-prompt-detail">{prompt.detail}</p>
          </div>
          <MedicalStoryChart {lines} variant="card" />
          {#if boostCopy}
            <p class="text-center text-xs font-semibold uppercase tracking-widest text-app-muted">{boostCopy}</p>
          {/if}
        {/if}
        <div class="ms-meter" aria-hidden="true"><span style="transform: scaleX({Math.min(1, secs / timerTotal)})"></span></div>
        <p class="text-center text-sm text-app-muted">Writing opens in {Math.ceil(secs)}s</p>

      {:else if subPhase === "submission"}
        {#if submitted}
          <div class="panel ms-done-panel animate-pop-in" data-testid="ms-submitted">
            <p class="flex items-center justify-center gap-2 font-bold text-app-primary"><Icon name="check" size="1.3rem" /> Entry in!</p>
            {#if mySubmittedText}
              <p class="text-sm text-app-secondary break-words">“{mySubmittedText}”</p>
            {/if}
            {#if progress && progress.expectedIds.length > 0}
              <div class="flex items-center justify-center gap-3" data-testid="ms-progress">
                <MedicalStoryDoneRow expectedIds={progress.expectedIds} doneIds={progress.doneIds} {playerOf} size={28} max={7} compact />
                <span class="text-sm font-semibold text-app-secondary">{progress.doneIds.length} of {progress.expectedIds.length} in</span>
              </div>
            {/if}
          </div>
          {#if !tvConnected}
            <MedicalStoryChart {lines} variant="card" />
          {:else if lines.length > 0}
            <div class="space-y-2">
              <button
                type="button"
                class="btn btn-secondary btn-sm btn-block"
                aria-expanded={showStoryPeek}
                on:click={() => (showStoryPeek = !showStoryPeek)}
                data-testid="ms-story-peek-toggle"
              >
                <Icon name="mark-medical-story" size="1.05rem" />
                {showStoryPeek ? "Hide story so far" : `Story so far (${lines.length})`}
              </button>
              {#if showStoryPeek}
                <MedicalStoryChart {lines} variant="card" />
              {/if}
            </div>
          {/if}
        {:else}
          {#if !tvConnected}
            <MedicalStoryChart {lines} variant="card" />
          {:else if lines.length > 0}
            <div class="space-y-2">
              <button
                type="button"
                class="btn btn-secondary btn-sm btn-block"
                aria-expanded={showStoryPeek}
                on:click={() => (showStoryPeek = !showStoryPeek)}
                data-testid="ms-story-peek-toggle"
              >
                <Icon name="mark-medical-story" size="1.05rem" />
                {showStoryPeek ? "Hide story so far" : `Story so far (${lines.length})`}
              </button>
              {#if showStoryPeek}
                <MedicalStoryChart {lines} variant="card" />
              {/if}
            </div>
          {/if}
          <div class="ms-prompt panel" data-testid="ms-prompt">
            <p class="ms-prompt-head">{prompt.headline}</p>
            <p class="ms-prompt-detail">{prompt.detail}</p>
            {#if currentPhase === "catchphrase" && catchphraseExamples.length > 0}
              <p class="mt-2 text-xs text-app-muted">Like: {catchphraseExamples.join(" · ")}</p>
            {/if}
          </div>

          <div class="space-y-1">
            <label class="field-label" for="ms-entry">
              {currentPhase === "catchphrase" ? "That's why they call me…" : currentPhase === "complaint" ? "The complaint" : currentPhase === "diagnosis" ? "Your diagnosis" : "The procedure"}
            </label>
            <input
              id="ms-entry"
              type="text"
              maxlength="60"
              enterkeyhint="send"
              autocomplete="off"
              placeholder={currentPhase === "catchphrase" ? "the coupon surgeon" : currentPhase === "diagnosis" ? "Acute Wobble Syndrome" : currentPhase === "procedure" ? "the Reverse Hiccup" : "my elbow is humming"}
              bind:value={submissionText}
              class="field"
              on:keydown={submitEntryFromKeyboard}
              data-testid="ms-entry-input"
            />
            <p class="text-right text-xs text-app-faint">{submissionText.length}/60</p>
          </div>

          {#if bodyParts.length > 0}
            <section class="space-y-2" data-testid="ms-body-picker">
              <p class="field-label">Where does it hurt? *</p>
              <MedicalStoryBodyModel allowedParts={bodyParts} bind:selectedPart={selectedBodyPart} interactive={true} compact={true} />
              <button
                type="button"
                class="btn btn-secondary btn-sm btn-block"
                aria-expanded={showPartList}
                on:click={() => (showPartList = !showPartList)}
                data-testid="ms-part-list-toggle"
              >
                {showPartList ? "Hide the list" : "Or pick from a list"}
              </button>
              {#if showPartList}
                <div class="flex flex-wrap gap-1.5" data-testid="ms-part-list">
                  {#each bodyParts as part (part)}
                    <button
                      type="button"
                      class="ms-opt"
                      class:on={selectedBodyPart === part}
                      aria-pressed={selectedBodyPart === part}
                      on:click={() => { selectedBodyPart = part; selectionHaptic(); }}
                      data-testid="ms-part-chip"
                      data-part={part}
                    >{part}</button>
                  {/each}
                </div>
              {/if}
            </section>
          {/if}

          {#if funnyTests.length > 0}
            <section class="space-y-2" data-testid="ms-tests">
              <div class="flex items-center justify-between">
                <p class="field-label !mb-0 flex items-center gap-1.5"><MedicalStoryGlyph glyph={META_GLYPH.tests} /> Tests you ran</p>
                <p class="text-xs text-app-faint">Optional · {selectedTests.length}/3</p>
              </div>
              <div class="flex flex-wrap gap-2">
                {#each funnyTests as test (test)}
                  <button
                    type="button"
                    class="ms-opt"
                    class:on={selectedTests.includes(test)}
                    aria-pressed={selectedTests.includes(test)}
                    disabled={!selectedTests.includes(test) && selectedTests.length >= 3}
                    on:click={() => toggleFunnyTest(test)}
                    data-testid="ms-test-chip"
                  >{test}</button>
                {/each}
              </div>
            </section>
          {/if}

          {#if actions.length > 0}
            <section class="space-y-2" data-testid="ms-actions">
              <p class="field-label flex items-center gap-1.5"><MedicalStoryGlyph glyph={META_GLYPH.action} /> The move *</p>
              <div class="grid grid-cols-3 gap-2">
                {#each actions as actionItem (actionItem)}
                  <button
                    type="button"
                    class="ms-opt ms-opt-big"
                    class:on={selectedAction === actionItem}
                    aria-pressed={selectedAction === actionItem}
                    on:click={() => { selectedAction = actionItem; selectionHaptic(); }}
                    data-testid="ms-action-chip"
                  >{actionItem}</button>
                {/each}
              </div>
            </section>
          {/if}

          {#if submitError}
            {#key submitErrorKey}
              <p class="form-error justify-center animate-shake" role="alert">{submitError}</p>
            {/key}
          {/if}
          {#if requiresBodyPart && !selectedBodyPart}
            <p class="text-center text-xs text-app-muted">Pick a body part to submit.</p>
          {:else if requiresAction && !selectedAction}
            <p class="text-center text-xs text-app-muted">Pick a move to submit.</p>
          {/if}
        {/if}

      {:else}
        <!-- ── Voting (M2: no names; M8: select, then Vote) ──────── -->
        {#if !tvConnected}
          <MedicalStoryChart {lines} variant="card" />
        {:else if lines.length > 0}
          <div class="space-y-2">
            <button
              type="button"
              class="btn btn-secondary btn-sm btn-block"
              aria-expanded={showStoryPeek}
              on:click={() => (showStoryPeek = !showStoryPeek)}
              data-testid="ms-story-peek-toggle"
            >
              <Icon name="mark-medical-story" size="1.05rem" />
              {showStoryPeek ? "Hide story so far" : `Story so far (${lines.length})`}
            </button>
            {#if showStoryPeek}
              <MedicalStoryChart {lines} variant="card" />
            {/if}
          </div>
        {/if}
        {#if votingSubmissions.length === 0}
          <div class="panel p-4 text-center text-sm text-app-muted" data-testid="ms-no-vote">No other entries to vote on.</div>
        {:else}
          <p class="text-sm text-app-muted">
            {votedFor ? "Vote in — tap to switch." : "Tap your favourite, then Vote."}
            {#if boostCopy}<span class="block text-xs font-semibold uppercase tracking-widest">{boostCopy}</span>{/if}
          </p>
          <ul class="relative space-y-2.5" data-testid="ms-vote-list">
            {#each votingSubmissions as sub, i (sub.playerId)}
              <li class="ms-rise" style="animation-delay: {i * 60}ms" animate:flip={{ duration: 260 }} out:withdraw>
                <button
                  type="button"
                  class="ms-vote-card"
                  class:selected={selectedVote === sub.playerId}
                  aria-pressed={selectedVote === sub.playerId}
                  on:click={() => chooseVote(sub.playerId)}
                  data-testid="ms-vote-card"
                  data-entry={sub.playerId}
                >
                  <span class="block font-semibold text-app-primary break-words">“{sub.text}”</span>
                  {#if sub.bodyPart}
                    <span class="ms-meta"><MedicalStoryGlyph glyph={META_GLYPH.bodyPart} /> {sub.bodyPart}</span>
                  {/if}
                  {#if sub.action}
                    <span class="ms-meta"><MedicalStoryGlyph glyph={META_GLYPH.action} /> {sub.action}</span>
                  {/if}
                  {#if sub.tests && sub.tests.length > 0}
                    <span class="ms-meta"><MedicalStoryGlyph glyph={META_GLYPH.tests} /> {sub.tests.join(", ")}</span>
                  {/if}
                  {#if votedFor === sub.playerId}
                    <span class="ms-voted-tag"><Icon name="check" size="1em" /> Your vote</span>
                  {/if}
                </button>
              </li>
            {/each}
          </ul>
          {#if voteError}
            {#key voteErrorKey}
              <p class="form-error justify-center animate-shake" role="alert" data-testid="ms-vote-error">{voteError}</p>
            {/key}
          {:else if withdrawnNotice}
            <p class="ms-withdrawn animate-pop-in" role="status" data-testid="ms-entry-withdrawn">
              <Icon name="walk" size="1.1em" /> {withdrawnNotice}
            </p>
          {/if}
          {#if votedFor && progress && progress.expectedIds.length > 0}
            <div class="flex items-center justify-center gap-3" data-testid="ms-progress">
              <MedicalStoryDoneRow expectedIds={progress.expectedIds} doneIds={progress.doneIds} {playerOf} size={28} max={7} compact />
              <span class="text-sm font-semibold text-app-secondary">{progress.doneIds.length} of {progress.expectedIds.length} voted</span>
            </div>
          {/if}
        {/if}
        {#if myEntry}
          <p class="text-center text-xs text-app-faint break-words">Yours: “{myEntry.text}”</p>
        {/if}
      {/if}
    </div>

  {:else if subPhase === "results_pending"}
    <!-- ── Drumroll (V2) ─────────────────────────────────────────── -->
    <div class="flex-1 flex flex-col items-center justify-center gap-5 text-center" data-testid="ms-pending">
      <MedicalStoryHeartbeat size="5.5rem" onBeat={selectionHaptic} />
      <h2 class="display-title">The results <span class="pop">are in…</span></h2>
      <p class="text-app-muted">Tallying votes…</p>
    </div>

  {:else if subPhase === "phase_result"}
    <!-- ── Phase result ─────────────────────────────────────────── -->
    <div class="w-full max-w-sm space-y-4 text-center" data-testid="ms-result">
      {#if showConfetti}
        <Confetti count={24} />
      {/if}
      <div class="flex items-center justify-center gap-3">
        <MedicalStoryGlyph glyph={meta.glyph} tile size="2.75rem" />
        <div class="text-left">
          <p class="eyebrow">{practiceRound ? "Practice · " : ""}Part {partNumber} of {phases.length}</p>
          <h2 class="ms-title">
            {meta.short}: {tiedWinners.length > 1 ? "it's a tie!" : tiedWinners.length === 1 ? "winner!" : "no votes"}
          </h2>
        </div>
      </div>

      {#if iWon}
        <div class="ms-won-banner animate-pop-in" data-testid="ms-you-won">
          <span>You won the {meta.short.toLowerCase()}!</span>
          <span class="ms-points-rise" aria-hidden="true">+{myPhasePoints ?? 0}</span>
        </div>
      {/if}

      {#if !tvConnected}
        {#if tiedWinners.length > 1}
          <div class="ms-winner-card panel space-y-3 animate-pop-in" data-testid="ms-winner-card">
            <p class="eyebrow">{tiedWinners.length}-way tie · {tiedWinners[0].voteCount} vote{tiedWinners[0].voteCount !== 1 ? "s" : ""} each · everyone scores</p>
            {#each tiedWinners as winner (winner.playerId)}
              <div class="rounded-xl bg-app-surface-alt p-3 text-left">
                <p class="font-bold text-app-primary break-words">“{winner.text}”</p>
                <p class="mt-1 flex items-center gap-1.5 text-xs text-app-muted">
                  <PlayerIcon player={playerOf(winner.playerId)} size={18} /> {getPlayerName(winner.playerId)} · +{phasePoints[winner.playerId] ?? 0}
                </p>
              </div>
            {/each}
          </div>
        {:else if phaseWinner}
          <div class="ms-winner-card panel space-y-2 animate-pop-in" data-testid="ms-winner-card">
            {#if currentPhase === "complaint" && phaseWinner.bodyPart}
              <MedicalStoryBodyModel allowedParts={bodyParts} selectedPart={phaseWinner.bodyPart} compact={true} />
            {/if}
            <p class="text-lg font-bold text-app-primary break-words">“{phaseWinner.text}”</p>
            {#if phaseWinner.bodyPart}
              <p class="ms-meta justify-center"><MedicalStoryGlyph glyph={META_GLYPH.bodyPart} /> {phaseWinner.bodyPart}</p>
            {/if}
            {#if phaseWinner.action}
              <p class="ms-meta justify-center"><MedicalStoryGlyph glyph={META_GLYPH.action} /> {phaseWinner.action}</p>
            {/if}
            {#if phaseWinner.tests && phaseWinner.tests.length > 0}
              <p class="ms-meta justify-center"><MedicalStoryGlyph glyph={META_GLYPH.tests} /> {phaseWinner.tests.join(", ")}</p>
            {/if}
            <p class="flex items-center justify-center gap-2 text-sm text-app-secondary">
              <PlayerIcon player={playerOf(phaseWinner.playerId)} size={22} />
              <span>by <strong class="text-app-primary">{getPlayerName(phaseWinner.playerId)}</strong> · {phaseWinner.voteCount} vote{phaseWinner.voteCount !== 1 ? "s" : ""}</span>
            </p>
          </div>
        {:else if resultCanon}
          <p class="text-sm text-app-muted">No votes — random pick added.</p>
        {:else}
          <p class="text-app-muted">No entries this time.</p>
        {/if}

        {#if resultLine}
          <div class="panel ms-chart-add text-left ms-rise" style="animation-delay: 350ms" data-testid="ms-chart-line">
            <p class="eyebrow">Added to the chart</p>
            <p class="mt-1 text-sm leading-snug text-app-secondary">
              {#each resultLine.segments as seg}{#if seg.kind === "fill"}<span class="ms-fill">{seg.text}</span>{:else if seg.kind === "name"}<strong class="text-app-primary">{seg.text}</strong>{:else}{seg.text}{/if}{/each}
            </p>
          </div>
        {/if}

        {#if topPhaseResults.length > 0 && tiedWinners.length <= 1}
          <div class="space-y-2 text-left">
            <p class="eyebrow">Top 3</p>
            {#each topPhaseResults as result, i (result.playerId)}
              <div class="ms-result-row" class:first={i === 0}>
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0 flex-1">
                    <p class="text-xs font-semibold text-app-muted">#{i + 1} · {getPlayerName(result.playerId)}</p>
                    <p class="mt-0.5 text-sm font-semibold text-app-primary break-words">“{result.text}”</p>
                  </div>
                  <div class="text-right text-xs whitespace-nowrap">
                    <p class="flex items-center justify-end gap-1 font-bold text-app-secondary">{result.voteCount} <Icon name="vote" size="1.1em" /></p>
                    <p class="mt-0.5 font-semibold" class:ms-plus={(phasePoints[result.playerId] ?? 0) > 0}>+{phasePoints[result.playerId] ?? 0}</p>
                  </div>
                </div>
                <div class="ms-bar" aria-hidden="true"><span style="--v:{result.voteCount / maxVotes}; animation-delay: {500 + i * 120}ms"></span></div>
              </div>
            {/each}
          </div>
        {/if}
      {/if}

      {#if myPhaseResult && (!myPhaseResultInTopThree || tvConnected)}
        <div class="ms-result-row text-left" data-testid="ms-my-result">
          <p class="text-xs font-semibold text-app-muted">Your entry · #{myPhasePlacement}</p>
          <div class="mt-0.5 flex items-start justify-between gap-3">
            <p class="min-w-0 flex-1 text-sm font-semibold text-app-primary break-words">“{myPhaseResult.text}”</p>
            <p class="text-xs font-bold text-app-secondary whitespace-nowrap">{myPhaseResult.voteCount} vote{myPhaseResult.voteCount !== 1 ? "s" : ""}</p>
          </div>
        </div>
      {/if}

      {#if me && myPhasePoints !== undefined && !iWon}
        <p class="text-2xl font-black ms-plus animate-pop-in">+{myPhasePoints} pts</p>
      {/if}
      {#if tvConnected}
        <p class="text-xs text-app-muted">Full results on TV</p>
      {/if}
      {#if practiceRound}
        <p class="text-xs text-app-muted">Practice — no points.</p>
      {/if}
    </div>

  {:else if subPhase === "round_recap"}
    <!-- ── Recap: the whole story (V1) ────────────────────────────── -->
    <div class="w-full max-w-sm space-y-5 pt-2" data-testid="ms-recap">
      <h2 class="display-title text-center">The <span class="pop">whole story</span></h2>
      {#if tvConnected}
        <div class="panel p-6 text-center space-y-2">
          <div class="flex justify-center"><Icon name="tv" size="2.25rem" /></div>
          <p class="eyebrow">Eyes on the TV</p>
          <p class="text-sm text-app-muted">Full story recap on TV</p>
        </div>
        {#if me}
          <div class="ms-round-score panel animate-pop-in" data-testid="ms-round-score">
            <p class="eyebrow">Your round</p>
            <p class="text-3xl font-black" class:ms-plus={myRoundScore > 0}>+{myRoundScore}</p>
          </div>
        {/if}
      {:else}
        <MedicalStoryChart {lines} {phases} variant="recap" revealed={recapRevealed} {playerOf} patientName={cast.patient} />
        {#if me && recapRevealed >= phases.length}
          <div class="ms-round-score panel animate-pop-in" data-testid="ms-round-score">
            <p class="eyebrow">Your round</p>
            <p class="text-3xl font-black" class:ms-plus={myRoundScore > 0}>+{myRoundScore}</p>
          </div>
        {/if}
      {/if}
    </div>
  {/if}

  <!-- ── Sticky action bar ──────────────────────────────────────────── -->
  {#if !roundSkipped && subPhase === "role_voting" && roleVoteStatus !== "accepted"}
    <div class="ms-actionbar sticky bottom-0 z-10 mt-auto w-full max-w-sm pt-3">
      <button
        type="button"
        class="btn btn-primary btn-lg btn-block"
        disabled={!roleVoteValid || roleVoteStatus === "sending"}
        aria-busy={roleVoteStatus === "sending"}
        on:click={submitRoleVote}
        data-testid="ms-role-submit"
      >
        {roleVoteStatus === "sending" ? "Sending…" : roleVoteValid ? "Lock in roles" : "Pick all three roles"}
      </button>
    </div>
  {:else if !roundSkipped && subPhase === "submission" && !submitted}
    <div class="ms-actionbar sticky bottom-0 z-10 mt-auto w-full max-w-sm pt-3">
      <button
        type="button"
        class="btn btn-primary btn-lg btn-block"
        disabled={!canSubmitEntry || submitting}
        aria-busy={submitting}
        on:click={submitEntry}
        data-testid="ms-submit"
      >
        {submitting ? "Sending…" : "Submit"}
      </button>
    </div>
  {:else if !roundSkipped && subPhase === "voting" && votingSubmissions.length > 0}
    <div class="ms-actionbar sticky bottom-0 z-10 mt-auto w-full max-w-sm pt-3">
      <button
        type="button"
        class="btn btn-lg btn-block {votedFor && selectedVote === votedFor ? 'btn-success' : 'btn-primary'}"
        disabled={!selectedVote || selectedVote === votedFor || voteSending}
        aria-busy={voteSending}
        on:click={castVote}
        data-testid="ms-vote-submit"
      >
        {#if votedFor && selectedVote === votedFor}<Icon name="check" mono size="1.3em" />{/if}
        {voteLabel}
      </button>
    </div>
  {:else}
    <div class="h-4 flex-none" aria-hidden="true"></div>
  {/if}
</div>

<style>
  .ms-actionbar {
    padding-bottom: calc(env(safe-area-inset-bottom) + 0.75rem);
    background: linear-gradient(to top, var(--bg-surface) 65%, transparent);
  }

  .ms-title {
    font-size: 1.25rem;
    font-weight: 900;
    line-height: 1.15;
    letter-spacing: -0.01em;
    color: var(--text-primary);
  }

  .ms-timer {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    min-width: 3.6rem;
    justify-content: center;
    padding: 0.35rem 0.7rem;
    border-radius: 9999px;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .ms-timer.hot {
    color: #f87171;
    border-color: color-mix(in srgb, #f87171 50%, transparent);
    animation: ms-tick 1s ease-in-out infinite;
  }
  :global(.light) .ms-timer.hot { color: #b91c1c; }

  .ms-chip-boost {
    color: var(--text-primary);
    background: color-mix(in srgb, var(--pop-pink) 18%, var(--bg-surface));
    border-color: color-mix(in srgb, var(--pop-pink) 50%, transparent);
  }

  /* Role picks: the role's colour behind white text when chosen. */
  .ms-pick {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    min-height: 44px;
    max-width: 100%;
    padding: 0.35rem 0.8rem 0.35rem 0.4rem;
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 700;
    color: var(--text-secondary);
    background: var(--bg-surface-alt);
    border: 1.5px solid var(--border-default);
    transition: transform 140ms ease, background-color 160ms ease, border-color 160ms ease;
  }
  .ms-pick:active:not(:disabled) { transform: scale(0.96); }
  .ms-pick:disabled { opacity: 0.45; cursor: not-allowed; }
  .ms-pick.on { color: #ffffff; transform: scale(1.03); }
  .ms-pick-patient.on { background: #dc2626; border-color: #fca5a5; }
  .ms-pick-doctor.on { background: #2563eb; border-color: #93c5fd; }
  .ms-pick-nurse.on { background: #db2777; border-color: #f9a8d4; }

  .ms-done-panel {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding: 1rem;
    text-align: center;
  }

  .ms-role-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1.1rem;
  }
  .ms-role-name {
    font-family: var(--font-display);
    font-size: 2rem;
    line-height: 1;
    letter-spacing: 0.02em;
    color: var(--text-primary);
  }
  .ms-cast-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.45rem 0.6rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-alt);
  }

  .ms-prompt { padding: 0.9rem 1rem; border-radius: var(--radius-md); }
  .ms-prompt-head {
    font-size: 1.05rem;
    font-weight: 800;
    line-height: 1.3;
    color: var(--text-primary);
  }
  .ms-prompt-detail { margin-top: 0.3rem; font-size: 0.875rem; color: var(--text-muted); }

  .ms-meter {
    height: 0.4rem;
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

  .ms-opt {
    min-height: 44px;
    padding: 0.4rem 0.8rem;
    border-radius: 0.85rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--text-secondary);
    background: var(--bg-surface-alt);
    border: 1.5px solid var(--border-default);
    transition: transform 140ms ease, background-color 160ms ease, border-color 160ms ease;
  }
  .ms-opt:active:not(:disabled) { transform: scale(0.96); }
  .ms-opt:disabled { opacity: 0.45; cursor: not-allowed; }
  .ms-opt.on {
    color: var(--text-primary);
    font-weight: 800;
    background: color-mix(in srgb, var(--game-accent) 20%, var(--bg-surface));
    border-color: var(--game-accent);
  }
  .ms-opt-big { padding: 0.7rem 0.3rem; font-size: 0.9rem; font-weight: 800; }

  .ms-vote-card {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    width: 100%;
    padding: 0.9rem 1rem;
    text-align: left;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1.5px solid var(--border-default);
    transition: transform 180ms cubic-bezier(0.2, 0.9, 0.3, 1.3), border-color 160ms ease, box-shadow 160ms ease;
  }
  .ms-vote-card.selected {
    transform: scale(1.02);
    border-color: var(--game-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--game-accent) 35%, transparent), 0 14px 28px -18px rgba(0, 0, 0, 0.6);
  }
  .ms-meta {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.75rem;
    color: var(--text-muted);
  }
  .ms-withdrawn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    padding: 0.5rem 0.75rem;
    border-radius: var(--radius-md);
    font-size: 0.85rem;
    font-weight: 600;
    text-align: center;
    color: var(--text-secondary);
    background: var(--bg-surface-alt);
    border: 1px dashed var(--border-strong);
  }
  .ms-voted-tag {
    position: absolute;
    top: -0.55rem;
    right: 0.8rem;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.1rem 0.5rem;
    border-radius: 9999px;
    font-size: 0.7rem;
    font-weight: 800;
    color: #04170c;
    background: #4ade80;
    animation: ms-pop 300ms cubic-bezier(0.2, 0.9, 0.3, 1.5) both;
  }

  .ms-winner-card { padding: 1rem; transform-origin: center; }
  .ms-won-banner {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    padding: 0.9rem 1rem;
    border-radius: var(--radius-md);
    font-size: 1.15rem;
    font-weight: 900;
    color: #ffffff;
    background-image: var(--tile-pop-gradient);
    box-shadow: 0 18px 36px -20px rgba(192, 77, 255, 0.9);
  }
  .ms-points-rise {
    display: inline-block;
    font-size: 1.4rem;
    animation: ms-rise-up 900ms cubic-bezier(0.2, 0.8, 0.2, 1) 300ms both;
  }

  .ms-chart-add { padding: 0.8rem 0.95rem; border-radius: var(--radius-md); }
  .ms-fill {
    color: var(--text-primary);
    font-weight: 700;
    background: linear-gradient(transparent 58%, color-mix(in srgb, var(--game-accent) 34%, transparent) 58%);
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
  }

  .ms-result-row {
    padding: 0.7rem 0.85rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .ms-result-row.first { border-color: color-mix(in srgb, var(--game-accent) 55%, var(--border-default)); }
  /* The "heart-rate" vote bar (V2): grows with scaleX. */
  .ms-bar {
    margin-top: 0.5rem;
    height: 0.35rem;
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
  .ms-plus { color: #34d399; }
  :global(.light) .ms-plus { color: #047857; }

  .ms-round-score {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.9rem 1.1rem;
  }

  .ms-rise { animation: ms-rise-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }

  @keyframes ms-rise-in {
    from { opacity: 0; transform: translateY(10px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes ms-pop {
    0% { transform: scale(0.5); opacity: 0; }
    65% { transform: scale(1.15); opacity: 1; }
    100% { transform: scale(1); opacity: 1; }
  }
  @keyframes ms-grow {
    from { transform: scaleX(0); }
    to { transform: scaleX(var(--v)); }
  }
  @keyframes ms-rise-up {
    0% { opacity: 0; transform: translateY(8px) scale(0.8); }
    30% { opacity: 1; transform: translateY(0) scale(1.15); }
    100% { opacity: 1; transform: translateY(-6px) scale(1); }
  }
  @keyframes ms-tick {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.08); }
  }
</style>
