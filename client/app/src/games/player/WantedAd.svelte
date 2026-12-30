<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import IconDesignEditor from "../../components/IconDesignEditor.svelte";
  import WantedPosterCard, { type WantedPosterViewData } from "../../components/WantedPosterCard.svelte";
  import Modal from "../../components/Modal.svelte";
  import Icon from "../../components/Icon.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import WantedMiniPoster from "../shared/WantedMiniPoster.svelte";
  import WantedStamp from "../shared/WantedStamp.svelte";
  import {
    createEmptyIconDesign,
    iconDesignHasVisibleContent,
    parseIconDesign,
    serializeIconDesign,
    type IconDesign,
  } from "../../../../shared/playerIconDesign";
  import { errorHaptic, selectionHaptic, successHaptic, warningHaptic } from "../../lib/haptics";
  import { isRecord, isString, openDrafts, roundKey, textField } from "../../lib/drafts";
  import {
    joinNames,
    myRoundPoints,
    outlawPortrait,
    phaseEndsAtLocal,
    posterNumber,
    prefersReducedMotion,
    shareLeft,
    sharedTheWin,
    timerLabel,
  } from "../shared/wantedAd";
  import {
    createCueGate,
    createCueTimers,
    cueDelayMs,
    installWantedAudioUnlock,
    playConfirm,
    playPinThunk,
    playStamp,
    playWinnerSting,
    setWantedSoundEnabled,
    wantedSoundEnabled,
  } from "../shared/wantedAdFx";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: tvConnected = !!state?.viewScreenConnected;

  type SubPhase = "waiting" | "character_creation" | "character_submitted" | "submission" | "submitted" | "sitting_out" | "reveal" | "voting" | "result";
  type PosterData = WantedPosterViewData & { submittedAt: number };
  type CharacterData = {
    creatorId: string;
    name: string;
    description: string;
    portraitDesign: string;
    submittedAt: number;
  };
  type CharacterAssignment = {
    creatorId: string;
    name: string;
    description: string;
    portraitDesign: string;
  };

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 14). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  /**
   * Unsent work survives a reconnect (lib/drafts.ts), this round only: the
   * outlaw's name, description and portrait, and the poster's lines. The
   * replayed phase puts them back; an ack saying the server already has them
   * (`alreadySubmitted`) wins and clears them.
   */
  const draftRound = roundKey(state);
  const drafts = openDrafts(() => ({ roomCode: state?.roomCode, player: me?.name, game: "wanted_ad", round: draftRound }));
  const DEFAULT_CONDITION = "Dead or Alive";
  /** A drawing changes on every pointer move: save it once it settles. */
  const PORTRAIT_SAVE_MS = 400;

  let subPhase: SubPhase = "waiting";
  let roundSkipped = false;
  let skipReason = "";

  let totalPlayers = 0;
  let submittedCount = 0;
  let maxBountyLength = 40;
  /** Rounds 2+: the creation round's outlaws, dealt out again. */
  let redeal = false;

  let characterNameInput = "";
  let characterDescriptionInput = "";
  let characterDesign: IconDesign = createEmptyIconDesign();
  let characterSubmitted = false;
  let characterError = "";
  let acceptedCharacter: CharacterData | null = null;

  let assignedCharacter: CharacterAssignment | null = null;
  let conditionInput = DEFAULT_CONDITION;
  let bountyInput = "";
  let reasonInput = "";
  let posterSubmitted = false;
  let posterError = "";
  /** G28-2: why this player has no poster to write this round. */
  let sittingOutReason = "";
  /** Bumped on a rejected submit so the error shakes again. */
  let errorKey = 0;
  let previewOpen = false;

  let revealPoster: PosterData | null = null;
  let revealIndex = 0;
  let revealTotal = 0;

  /** The full ballot as broadcast (wall order, numbered); your own is left off your tiles. */
  let votingPosters: PosterData[] = [];
  let voteSubmitted = false;
  let myVote = "";
  let selectedVoteAuthorId = "";
  let voteError = "";
  let votesIn = 0;
  let totalVoters = 0;
  let sheetPoster: PosterData | null = null;

  let resultPosters: PosterData[] = [];
  let roundScores: Record<string, number> = {};
  let outlawPoints: Record<string, number> = {};
  let totalVotes = 0;
  let celebrate = false;

  // ── Sound ──
  // Every phone plays its own player's confirm (outlaw filed, poster posted,
  // vote locked). The shared moments (each poster pinned to the wall, the
  // CAPTURED stamp) are the TV's job; without a TV the phones play them, and
  // the harmonica sting then plays only on the winners' phones so a room of
  // phones doesn't play it as a ragged chorus.
  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  const cueOnce = createCueGate();
  const cues = createCueTimers();
  const reduceMotion = prefersReducedMotion();

  function toggleSound() {
    soundOn = !soundOn;
    setWantedSoundEnabled(soundOn);
  }

  /** This round, for the replay guard (the practice round runs as round 1). */
  function roundCueKey(): string {
    return `${state.isPracticeRound ? "practice" : "round"}:${state.currentRound}`;
  }

  let timeLeft = 0;
  let phaseTotalSecs = 0;
  let warned = false;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  /** Skew-safe: the server timestamp is only trusted while it agrees with this phone's clock. */
  function startTimer(serverTimestamp: number, durationMs: number) {
    clearTimer();
    const endsAt = phaseEndsAtLocal(Date.now(), serverTimestamp, durationMs);
    phaseTotalSecs = Math.max(0, durationMs) / 1000;
    warned = false;
    const tick = () => {
      timeLeft = Math.max(0, (endsAt - Date.now()) / 1000);
      if (!warned && timeLeft > 0 && timeLeft <= 10 && needsMyAction()) {
        warned = true;
        warningHaptic();
      }
    };
    tick();
    timerInterval = setInterval(tick, 100);
  }

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function needsMyAction(): boolean {
    return subPhase === "character_creation" || subPhase === "submission" || (subPhase === "voting" && !voteSubmitted && ballot.length > 0);
  }

  function resetCharacterForm() {
    characterNameInput = "";
    characterDescriptionInput = "";
    characterDesign = createEmptyIconDesign();
    characterSubmitted = false;
    characterError = "";
    acceptedCharacter = null;
  }

  function resetPosterForm() {
    conditionInput = DEFAULT_CONDITION;
    bountyInput = "";
    reasonInput = "";
    posterSubmitted = false;
    posterError = "";
  }

  function resetRoundViews() {
    votingPosters = [];
    revealPoster = null;
    resultPosters = [];
    roundScores = {};
    outlawPoints = {};
    totalVotes = 0;
    celebrate = false;
    sheetPoster = null;
    previewOpen = false;
  }

  function rejectWith(message: string) {
    errorKey += 1;
    errorHaptic();
    return message;
  }

  // ── Drafts ──

  function restoreCharacter() {
    const saved = drafts.load("character", isRecord);
    if (saved) {
      characterNameInput = textField(saved, "name", 28);
      characterDescriptionInput = textField(saved, "description", 120);
    }
    const portrait = drafts.load("portrait", isString);
    if (portrait) characterDesign = parseIconDesign(portrait) ?? characterDesign;
  }

  /** The poster as it was, if it was about the same outlaw. */
  function restorePoster() {
    const saved = drafts.load("poster", isRecord);
    if (!saved || textField(saved, "outlaw", 64) !== (assignedCharacter?.name ?? "")) return;
    conditionInput = textField(saved, "condition", 28);
    bountyInput = textField(saved, "bounty", maxBountyLength);
    reasonInput = textField(saved, "reason", 120);
  }

  function clearCharacterDrafts() {
    drafts.clear("character");
    drafts.clear("portrait");
  }

  $: if (subPhase === "character_creation" && !characterSubmitted) {
    drafts.save(
      "character",
      characterNameInput || characterDescriptionInput ? { name: characterNameInput, description: characterDescriptionInput } : null,
    );
  }
  $: if (subPhase === "character_creation" && !characterSubmitted) {
    const design = characterDesign;
    drafts.saveSoon(
      "portrait",
      () => (iconDesignHasVisibleContent({ ...design, text: null }) ? serializeIconDesign({ ...design, text: null }) : null),
      PORTRAIT_SAVE_MS,
    );
  }
  $: if (subPhase === "submission" && !posterSubmitted) {
    const untouched = conditionInput === DEFAULT_CONDITION && !bountyInput && !reasonInput;
    drafts.save(
      "poster",
      untouched ? null : { outlaw: assignedCharacter?.name ?? "", condition: conditionInput, bounty: bountyInput, reason: reasonInput },
    );
  }

  function submitCharacter() {
    if (characterSubmitted) return;
    // Blank entries used to slip through: an empty drawing still serialises
    // to a non-empty string. Check what would actually show on the poster.
    if (!characterNameInput.trim()) {
      characterError = rejectWith("Give your outlaw a name.");
      return;
    }
    if (!iconDesignHasVisibleContent({ ...characterDesign, text: null })) {
      characterError = rejectWith("Draw their portrait first — even a squiggle counts.");
      return;
    }
    characterError = "";
    room.send("game_input", {
      action: "wa_submit_character",
      characterName: characterNameInput,
      characterDescription: characterDescriptionInput,
      portraitDesign: serializeIconDesign({ ...characterDesign, text: null }),
    });
  }

  function submitPoster() {
    if (posterSubmitted) return;
    if (![conditionInput, bountyInput, reasonInput].some((line) => line.trim())) {
      posterError = rejectWith("Fill in at least one line: the condition, the bounty or why they're wanted.");
      return;
    }
    posterError = "";
    room.send("game_input", {
      action: "wa_submit_poster",
      condition: conditionInput,
      bounty: bountyInput,
      reason: reasonInput,
    });
  }

  function openVoteSheet(poster: PosterData) {
    if (voteSubmitted || !poster.authorId || poster.authorId === me?.id) return;
    selectedVoteAuthorId = poster.authorId;
    voteError = "";
    sheetPoster = poster;
    selectionHaptic();
  }

  function confirmVote() {
    const target = sheetPoster?.authorId ?? "";
    sheetPoster = null;
    if (voteSubmitted || !target || target === me?.id) return;
    selectedVoteAuthorId = target;
    voteError = "";
    room.send("game_input", { action: "wa_vote", targetAuthorId: target });
  }

  function onCharacterCreationStart(data: { totalPlayers: number; durationMs: number; serverTimestamp: number }) {
    roundSkipped = false;
    skipReason = "";
    redeal = false;
    totalPlayers = data.totalPlayers;
    submittedCount = 0;
    assignedCharacter = null;
    resetCharacterForm();
    resetPosterForm();
    resetRoundViews();
    restoreCharacter();
    subPhase = "character_creation";
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onCharacterAck(data: { accepted: boolean; character?: CharacterData; reason?: string; alreadySubmitted?: boolean }) {
    if (!data.accepted) {
      characterError = rejectWith(data.reason ?? "Character submission failed");
      return;
    }

    characterSubmitted = true;
    characterError = "";
    acceptedCharacter = data.character ?? null;
    clearCharacterDrafts();
    // G28-1: after a refresh the form is empty — show what was turned in.
    if (data.alreadySubmitted && data.character) {
      characterNameInput = data.character.name;
      characterDescriptionInput = data.character.description;
      characterDesign = parseIconDesign(data.character.portraitDesign) ?? characterDesign;
    } else {
      successHaptic();
      playConfirm();
    }
    subPhase = "character_submitted";
  }

  function onCharacterProgress(data: { submittedCount: number; totalPlayers: number }) {
    submittedCount = data.submittedCount;
    totalPlayers = data.totalPlayers;
  }

  function onSubmissionStart(data: { totalPlayers: number; durationMs: number; serverTimestamp: number; maxBountyLength: number; redeal?: boolean }) {
    roundSkipped = false;
    skipReason = "";
    submittedCount = 0;
    totalPlayers = data.totalPlayers;
    maxBountyLength = data.maxBountyLength;
    redeal = data.redeal === true;
    // Rounds 2+ open here (no creation phase), so clear last round's views.
    resetRoundViews();
    resetPosterForm();
    clearCharacterDrafts();
    subPhase = "waiting";
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onNoAssignment(data: { reason?: string }) {
    assignedCharacter = null;
    sittingOutReason = data.reason ?? "";
    subPhase = "sitting_out";
    drafts.clear("poster");
  }

  function onAssignment(data: { character: CharacterAssignment; durationMs: number; serverTimestamp: number; maxBountyLength: number }) {
    assignedCharacter = data.character;
    maxBountyLength = data.maxBountyLength;
    resetPosterForm();
    restorePoster();
    subPhase = "submission";
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onSubmitAck(data: { accepted: boolean; reason?: string; poster?: PosterData; alreadySubmitted?: boolean }) {
    if (!data.accepted) {
      posterError = rejectWith(data.reason ?? "Poster submission failed");
      return;
    }

    posterSubmitted = true;
    posterError = "";
    drafts.clear("poster");
    // G28-1: after a refresh the form is empty — show what was turned in.
    if (data.alreadySubmitted && data.poster) {
      conditionInput = data.poster.condition;
      bountyInput = data.poster.bounty;
      reasonInput = data.poster.reason;
    } else {
      successHaptic();
      playConfirm();
    }
    subPhase = "submitted";
  }

  function onSubmissionProgress(data: { submittedCount: number; totalPlayers: number }) {
    submittedCount = data.submittedCount;
    totalPlayers = data.totalPlayers;
  }

  function onRevealStart(data: { totalPosters: number }) {
    clearTimer();
    drafts.clear();
    previewOpen = false;
    subPhase = "reveal";
    revealPoster = null;
    revealIndex = 0;
    revealTotal = data.totalPosters;
  }

  function onRevealPoster(data: { poster: PosterData; index: number; totalPosters: number; displayMs: number; serverTimestamp: number }) {
    subPhase = "reveal";
    revealPoster = data.poster;
    revealIndex = data.index + 1;
    revealTotal = data.totalPosters;
    startTimer(data.serverTimestamp, data.displayMs);
    // No TV in the room: this phone is the wanted wall, so it pins (once per poster).
    if (!state.viewScreenConnected && cueOnce(`${roundCueKey()}:pin:${data.index}`)) {
      cues.after(cueDelayMs("pin", reduceMotion), playPinThunk);
    }
  }

  function onVotingStart(data: { posters: PosterData[]; durationMs: number; serverTimestamp: number; totalVoters: number }) {
    drafts.clear();
    subPhase = "voting";
    votingPosters = data.posters;
    totalVoters = data.totalVoters;
    votesIn = 0;
    myVote = "";
    selectedVoteAuthorId = "";
    voteSubmitted = false;
    voteError = "";
    sheetPoster = null;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onVoteAck(data: { accepted: boolean; reason?: string; targetAuthorId?: string; alreadyVoted?: boolean }) {
    if (data.accepted) {
      voteSubmitted = true;
      myVote = data.targetAuthorId ?? myVote;
      selectedVoteAuthorId = data.targetAuthorId ?? selectedVoteAuthorId;
      sheetPoster = null;
      if (!data.alreadyVoted) {
        successHaptic();
        playConfirm();
      }
      return;
    }

    selectedVoteAuthorId = "";
    voteError = rejectWith(data.reason ?? "Vote failed");
  }

  function onVoteUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onRoundResult(data: { posters: PosterData[]; winnerAuthorIds: string[]; scores: Record<string, number>; outlawPoints?: Record<string, number>; totalVotes: number }) {
    clearTimer();
    drafts.clear();
    subPhase = "result";
    sheetPoster = null;
    resultPosters = data.posters;
    roundScores = data.scores;
    outlawPoints = data.outlawPoints ?? {};
    totalVotes = data.totalVotes;
    const won = sharedTheWin(me?.id, data.posters);
    if (won && !celebrate) successHaptic();
    celebrate = won;
    const top = data.posters[0];
    const captured = !!top && top.isWinner === true && (top.voteCount ?? 0) > 0;
    if (captured && !state.viewScreenConnected && cueOnce(`${roundCueKey()}:result`)) {
      cues.after(cueDelayMs("stamp", reduceMotion), playStamp);
      if (won) cues.after(cueDelayMs("sting", reduceMotion), playWinnerSting);
    }
  }

  function onRoundSkipped(data: { reason: string }) {
    clearTimer();
    cues.clear();
    roundSkipped = true;
    skipReason = data.reason;
  }

  onMount(() => {
    soundOn = wantedSoundEnabled();
    removeAudioUnlock = installWantedAudioUnlock();
    // S52 (theme #1): a refresh mid-round missed the one-shot wa_* broadcast
    // that opened the current sub-phase; ask the server to replay it.
    requestRoundState(room);

    unsubs = [
      room.onMessage("wa_character_creation_start", onCharacterCreationStart),
      room.onMessage("wa_character_ack", onCharacterAck),
      room.onMessage("wa_character_progress", onCharacterProgress),
      room.onMessage("wa_submission_start", onSubmissionStart),
      room.onMessage("wa_assignment", onAssignment),
      room.onMessage("wa_no_assignment", onNoAssignment),
      room.onMessage("wa_submit_ack", onSubmitAck),
      room.onMessage("wa_submission_progress", onSubmissionProgress),
      room.onMessage("wa_reveal_start", onRevealStart),
      room.onMessage("wa_reveal_poster", onRevealPoster),
      room.onMessage("wa_voting_start", onVotingStart),
      room.onMessage("wa_vote_ack", onVoteAck),
      room.onMessage("wa_vote_update", onVoteUpdate),
      room.onMessage("wa_round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    drafts.close();
    clearTimer();
    cues.clear();
    removeAudioUnlock?.();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  function nameOf(id: string): string {
    return state.players.get(id)?.name ?? "a departed deputy";
  }

  $: showSoundToggle = !roundSkipped && !(subPhase === "character_creation" || subPhase === "submission");
  $: timerDisplay = timerLabel(timeLeft);
  $: timeShare = shareLeft(timeLeft, phaseTotalSecs);
  $: progressShare = totalPlayers > 0 ? Math.min(1, submittedCount / totalPlayers) : 0;
  $: stillWorking = Math.max(0, totalPlayers - submittedCount);
  $: practice = state.isPracticeRound;
  $: characterPreview = {
    authorId: me?.id ?? "",
    characterCreatorId: me?.id ?? "",
    characterName: characterNameInput,
    characterDescription: characterDescriptionInput,
    portraitDesign: serializeIconDesign({ ...characterDesign, text: null }),
    condition: "Legend pending",
    bounty: "Name your price",
    reason: "This outlaw is still being invented.",
  } satisfies WantedPosterViewData;
  $: draftPoster = {
    authorId: me?.id ?? "",
    characterCreatorId: assignedCharacter?.creatorId ?? "",
    characterName: assignedCharacter?.name ?? "Mystery Outlaw",
    characterDescription: assignedCharacter?.description ?? "Awaiting assignment from the sheriff.",
    portraitDesign: assignedCharacter?.portraitDesign ?? "",
    condition: conditionInput,
    bounty: bountyInput,
    reason: reasonInput,
  } satisfies WantedPosterViewData;
  $: assignedPortrait = assignedCharacter
    ? outlawPortrait(assignedCharacter.name, assignedCharacter.creatorId, assignedCharacter.portraitDesign)
    : null;

  $: revealNumber = revealPoster ? posterNumber(revealPoster, revealIndex - 1) : revealIndex;
  $: revealIsMine = !!revealPoster && !!me && revealPoster.authorId === me.id;
  $: revealIsMyOutlaw = !!revealPoster && !!me && revealPoster.characterCreatorId === me.id;

  $: numbered = votingPosters.map((poster, index) => ({ poster, number: posterNumber(poster, index) }));
  $: ballot = numbered.filter((entry) => entry.poster.authorId !== me?.id);
  $: myPosterNumber = numbered.find((entry) => entry.poster.authorId === me?.id)?.number ?? null;
  $: sheetNumber = sheetPoster ? numbered.find((entry) => entry.poster.authorId === sheetPoster?.authorId)?.number ?? 0 : 0;
  $: votesStillOut = Math.max(0, totalVoters - votesIn);

  $: myPoints = myRoundPoints(me?.id, roundScores, outlawPoints);
  $: winners = resultPosters.filter((poster) => poster.isWinner);
  $: topPoster = resultPosters[0] ?? null;
  $: topNumber = topPoster ? posterNumber(topPoster, 0) : 0;
  $: capturedWin = !!topPoster && topPoster.isWinner === true && (topPoster.voteCount ?? 0) > 0;
  $: otherResults = resultPosters.slice(1).map((poster, index) => ({ poster, number: posterNumber(poster, index + 1) }));
  $: resultHeadline = winners.length === 0
    ? "No votes this round"
    : winners.length > 1
      ? `Tie: posters ${joinNames(winners.map((poster, index) => `#${posterNumber(poster, index)}`))}`
      : resultPosters.length === 1
        ? `Poster #${topNumber} takes it unopposed`
        : `Poster #${topNumber} wins!`;
</script>

<div class="flex-1 flex flex-col gap-4 p-4 overflow-y-auto rounded-[28px] border border-app bg-app-base" style="--game-accent: #d97706; --game-accent-strong: #b45309;" data-testid="wanted-ad-player">
  {#if celebrate && subPhase === "result"}
    <Confetti count={60} />
  {/if}

  <!-- Kept off the two writing forms so the drawing canvas stays above the fold. -->
  {#if showSoundToggle}
    <div class="wa-topbar">
      <button
        type="button"
        class="btn btn-ghost btn-sm wa-sound-btn"
        aria-pressed={soundOn}
        on:click={toggleSound}
        data-testid="wanted-sound-toggle"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.2em" />
        {soundOn ? "Sound on" : "Sound off"}
      </button>
    </div>
  {/if}

  {#if roundSkipped}
    <div class="text-center space-y-3 mt-8">
      <h2 class="text-xl font-black text-app-primary">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-4 mt-8">
      <h2 class="display-title">Wanted <span class="pop">Ad</span></h2>
      <p class="text-app-secondary">Waiting for assignment…</p>
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
    </div>

  {:else if subPhase === "sitting_out"}
    <section class="wa-phase tone-amber text-center space-y-3" data-testid="wanted-ad-sitting-out">
      <p class="wa-eyebrow justify-center"><Icon name="timer" /> Sitting this one out</p>
      <h2 class="wa-title">No poster this round</h2>
      <p class="text-app-secondary">{sittingOutReason || "No outlaw filed — vote opens soon."}</p>
      {#if totalPlayers > 0}
        <p class="text-sm text-app-muted">Posters in: {submittedCount} / {totalPlayers}</p>
      {/if}
    </section>

  {:else if subPhase === "character_creation" || subPhase === "character_submitted"}
    <section class="wa-phase tone-red" data-testid="wa-character-phase">
      <div class="wa-head">
        <div class="min-w-0">
          <p class="wa-eyebrow"><Icon name="pencil" /> Create an outlaw</p>
          <h2 class="wa-title">Invent a western menace</h2>
        </div>
        <p class="wa-timer" class:low={timeLeft < 10 && !characterSubmitted} role="timer">{timerDisplay}</p>
      </div>
      <div class="wa-progress"><span>Outlaws turned in</span><span class="tabular-nums">{submittedCount} / {totalPlayers}</span></div>
      <div class="wa-bar" aria-hidden="true"><span style="transform:scaleX({progressShare})"></span></div>
    </section>

    {#if !characterSubmitted}
      <p class="text-sm text-app-secondary -mt-1">Draw an outlaw for another player.</p>

      <label class="block">
        <span class="field-label">Outlaw name</span>
        <input
          bind:value={characterNameInput}
          maxlength="28"
          class="field"
          placeholder="Dusty Biscuit"
          data-testid="wa-character-name"
        />
      </label>

      <IconDesignEditor bind:design={characterDesign} previewName={characterNameInput || me?.name || "Outlaw"} previewSize={56} canvasClass="w-64 h-64" />

      <label class="block">
        <span class="field-label">Short description <span class="font-normal text-app-faint">(optional)</span></span>
        <textarea
          bind:value={characterDescriptionInput}
          maxlength="120"
          rows="2"
          class="field"
          placeholder="Pie thief, train whisperer, and undefeated saloon karaoke champion."
        ></textarea>
      </label>

      {#if characterError}
        {#key errorKey}
          <p class="form-error animate-shake" role="alert">{characterError}</p>
        {/key}
      {/if}

      <div class="grid grid-cols-[auto_1fr] gap-2 pb-2">
        <button type="button" class="btn btn-secondary btn-lg" on:click={() => (previewOpen = true)} data-testid="wa-preview-open">
          <Icon name="eye" /> Preview
        </button>
        <button type="button" class="btn btn-warning btn-lg" on:click={submitCharacter} data-testid="wa-submit-character">Send Outlaw To Sheriff</button>
      </div>
    {:else}
      <div class="wa-filed relative flex justify-center" data-testid="wa-character-filed">
        <WantedPosterCard poster={characterPreview} />
        <WantedStamp text="FILED" size="2.6rem" testId="wa-stamp-filed" />
      </div>
      {#if acceptedCharacter}
        <p class="text-sm text-app-secondary text-center">
          <span class="font-black text-app-primary">{acceptedCharacter.name}</span> filed.
        </p>
      {/if}
      <div class="wa-waiting" aria-live="polite">
        {#if stillWorking > 0}
          <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
          <span>Waiting for {stillWorking} more {stillWorking === 1 ? "deputy" : "deputies"}…</span>
        {:else}
          <span>Shuffling outlaws…</span>
        {/if}
      </div>
    {/if}

  {:else if subPhase === "submission" || subPhase === "submitted"}
    <section class="wa-phase tone-amber" data-testid="wa-poster-phase">
      <div class="wa-head">
        <div class="min-w-0">
          <p class="wa-eyebrow"><Icon name="poster" /> {redeal ? "Same outlaws, new deal" : "Poster assignment"}</p>
          <h2 class="wa-title">Write the bounty for {assignedCharacter?.name ?? "your outlaw"}</h2>
        </div>
        <p class="wa-timer" class:low={timeLeft < 10 && !posterSubmitted} role="timer">{timerDisplay}</p>
      </div>
      <div class="wa-progress"><span>Posters turned in</span><span class="tabular-nums">{submittedCount} / {totalPlayers}</span></div>
      <div class="wa-bar" aria-hidden="true"><span style="transform:scaleX({progressShare})"></span></div>
    </section>

    {#if !posterSubmitted}
      {#if assignedCharacter && assignedPortrait}
        <div class="wa-brief" data-testid="wa-outlaw-brief">
          <PlayerIcon player={assignedPortrait} size={72} />
          <div class="min-w-0">
            <p class="text-xs font-bold uppercase tracking-[0.2em] text-app-muted">Your outlaw</p>
            <p class="text-lg font-black uppercase tracking-wide text-app-primary leading-tight break-words">{assignedCharacter.name}</p>
            {#if assignedCharacter.description}
              <p class="text-sm text-app-secondary leading-snug break-words">{assignedCharacter.description}</p>
            {/if}
          </div>
        </div>
      {/if}
      <p class="text-sm text-app-secondary -mt-1">Fill in at least one line.</p>

      <label class="block">
        <span class="field-label">Condition</span>
        <input bind:value={conditionInput} maxlength="28" class="field" placeholder="Dead or Alive" />
      </label>

      <label class="block">
        <span class="field-label">Bounty</span>
        <input bind:value={bountyInput} maxlength={maxBountyLength} class="field" placeholder="Three horses, $4,500, and a warm pie" />
      </label>

      <label class="block">
        <span class="field-label">Why are they wanted?</span>
        <textarea
          bind:value={reasonInput}
          maxlength="120"
          rows="3"
          class="field"
          placeholder="Hijacked the town tuba parade and declared themselves mayor of every cactus in sight."
        ></textarea>
      </label>

      {#if posterError}
        {#key errorKey}
          <p class="form-error animate-shake" role="alert">{posterError}</p>
        {/key}
      {/if}

      <div class="grid grid-cols-[auto_1fr] gap-2 pb-2">
        <button type="button" class="btn btn-secondary btn-lg" on:click={() => (previewOpen = true)} data-testid="wa-preview-open">
          <Icon name="eye" /> Preview
        </button>
        <button type="button" class="btn btn-warning btn-lg" on:click={submitPoster} disabled={!assignedCharacter} data-testid="wa-submit-poster">Pin Poster To Wall</button>
      </div>
    {:else}
      <div class="wa-filed relative flex justify-center" data-testid="wa-poster-filed">
        <WantedPosterCard poster={draftPoster} />
        <WantedStamp text="POSTED" size="2.6rem" testId="wa-stamp-posted" />
      </div>
      <div class="wa-waiting" aria-live="polite">
        {#if stillWorking > 0}
          <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
          <span>Waiting for {stillWorking} more {stillWorking === 1 ? "deputy" : "deputies"}…</span>
        {:else}
          <span>All posters in!</span>
        {/if}
      </div>
    {/if}

  {:else if subPhase === "reveal"}
    <section class="wa-phase tone-amber" data-testid="wa-reveal">
      <div class="wa-head">
        <div class="min-w-0">
          <p class="wa-eyebrow"><Icon name="poster" /> Wanted wall</p>
          <h2 class="wa-title" data-testid="wa-reveal-number">Poster #{revealNumber}</h2>
        </div>
        <p class="text-sm font-bold text-app-muted tabular-nums shrink-0">{revealIndex} of {revealTotal}</p>
      </div>
      <div class="wa-bar wa-bar-thin" aria-hidden="true"><span class="drain" style="transform:scaleX({timeShare})"></span></div>
    </section>

    {#if tvConnected}
      <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-3">
        <Icon name="tv" size="2.5rem" />
        <p class="eyebrow">Eyes on the TV</p>
        <p class="text-2xl font-black text-app-primary">Poster #{revealNumber}</p>
        {#if revealIsMine}
          <p class="chip chip-accent">Your poster</p>
        {:else if revealIsMyOutlaw}
          <p class="chip chip-accent">Your outlaw</p>
        {/if}
      </div>
    {:else}
      {#if revealIsMine}
        <p class="chip chip-accent self-center">Your poster</p>
      {:else if revealIsMyOutlaw}
        <p class="chip chip-accent self-center">Your outlaw</p>
      {/if}

      {#if revealPoster}
        {#key revealIndex}
          <div class="pin-drop" data-testid="wa-reveal-poster">
            <span class="tack" aria-hidden="true"></span>
            <WantedPosterCard poster={revealPoster} featuredLabel={`#${revealNumber}`} emphasis="showcase" />
          </div>
        {/key}
      {/if}
    {/if}

  {:else if subPhase === "voting"}
    <section class="wa-phase tone-purple" data-testid="wa-voting">
      <div class="wa-head">
        <div class="min-w-0">
          <p class="wa-eyebrow"><Icon name="vote" /> Vote</p>
          <h2 class="wa-title">Pick the best poster</h2>
        </div>
        <p class="wa-timer" class:low={timeLeft < 10 && !voteSubmitted} role="timer">{timerDisplay}</p>
      </div>
      <div class="wa-progress"><span>Votes in</span><span class="tabular-nums">{votesIn} / {totalVoters}</span></div>
    </section>

    {#if voteError}
      {#key errorKey}
        <p class="form-error animate-shake" role="alert">{voteError}</p>
      {/key}
    {/if}

    <p class="text-sm text-app-secondary -mt-1">
      {voteSubmitted ? "Vote locked in." : "Tap a poster to vote."}
      {#if myPosterNumber !== null}(Yours is #{myPosterNumber}){/if}
    </p>

    <div class="grid grid-cols-2 gap-3 pt-1" data-testid="wa-vote-grid">
      {#each ballot as entry (entry.poster.authorId)}
        {@const chosen = selectedVoteAuthorId === entry.poster.authorId}
        <button
          type="button"
          class="vote-tile"
          class:chosen
          class:faded={voteSubmitted && myVote !== entry.poster.authorId}
          on:click={() => openVoteSheet(entry.poster)}
          disabled={voteSubmitted}
          aria-label={`Poster ${entry.number}: ${entry.poster.characterName || "Unknown Outlaw"}`}
          data-testid="wa-vote-tile"
          data-number={entry.number}
        >
          <WantedMiniPoster poster={entry.poster} number={entry.number} />
          {#if voteSubmitted && myVote === entry.poster.authorId}
            <WantedStamp text="VOTED" tone="blue" size="1.6rem" testId="wa-stamp-voted" />
          {/if}
        </button>
      {/each}
    </div>

    {#if voteSubmitted}
      <div class="wa-waiting" aria-live="polite">
        {#if votesStillOut > 0}
          <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
          <span>Waiting for {votesStillOut} more {votesStillOut === 1 ? "vote" : "votes"}…</span>
        {:else}
          <span>All votes in — counting…</span>
        {/if}
      </div>
    {/if}

  {:else if subPhase === "result"}
    <section class="wa-phase tone-green space-y-2" data-testid="wa-result">
      <p class="wa-eyebrow"><Icon name="trophy" /> Results</p>
      <h2 class="wa-title">{resultHeadline}</h2>
      {#if topPoster && winners.length > 0}
        <p class="text-sm text-app-secondary">
          {#if winners.length > 1}<span class="font-bold text-app-primary">#{topNumber}</span> · {/if}Poster by <span class="font-bold text-app-primary">{nameOf(topPoster.authorId)}</span>
          · Outlaw by <span class="font-bold text-app-primary">{nameOf(topPoster.characterCreatorId)}</span>
        </p>
      {/if}
      {#if practice}
        <p class="text-sm text-app-muted" data-testid="wa-my-points">Practice — no points.</p>
      {:else}
        <p class="text-app-secondary" data-testid="wa-my-points">
          You earned <span class="font-black text-app-primary tabular-nums">+{myPoints.total} pts</span>
        </p>
        {#if myPoints.poster > 0 || myPoints.outlaw > 0}
          <div class="flex flex-wrap gap-2">
            {#if myPoints.poster > 0}
              <span class="chip animate-pop-in"><Icon name="poster" class="chip-icon" /> Your poster +{myPoints.poster}</span>
            {/if}
            {#if myPoints.outlaw > 0}
              <span class="chip animate-pop-in" style="animation-delay:120ms"><Icon name="villain" class="chip-icon" /> Your outlaw +{myPoints.outlaw}</span>
            {/if}
          </div>
        {/if}
      {/if}
      <p class="text-xs text-app-muted">Total votes: {totalVotes}</p>
    </section>

    {#if !tvConnected}
      {#if topPoster}
        <div class="wa-filed relative flex justify-center" data-testid="wa-result-winner">
          <WantedPosterCard
            poster={topPoster}
            compact
            showAuthor
            authorName={nameOf(topPoster.authorId)}
            showCreator
            creatorName={nameOf(topPoster.characterCreatorId)}
            showVoteCount
            showWinnerStamp={!capturedWin}
            featuredLabel={`#${topNumber}`}
          />
          {#if capturedWin}
            <WantedStamp text="CAPTURED" size="2.4rem" testId="wa-stamp-captured" />
          {/if}
        </div>
      {/if}

      {#if otherResults.length > 0}
        <ul class="space-y-2 pb-4" data-testid="wa-result-list">
          {#each otherResults as entry, i (entry.poster.authorId)}
            <li class="wa-result-row animate-rise-in" style="animation-delay:{Math.min(i, 10) * 60}ms">
              <span class="wa-num">{entry.number}</span>
              <PlayerIcon player={outlawPortrait(entry.poster.characterName, entry.poster.characterCreatorId, entry.poster.portraitDesign)} size={40} />
              <div class="min-w-0 flex-1">
                <p class="truncate font-black uppercase tracking-wide text-app-primary">{entry.poster.characterName || "Unknown Outlaw"}</p>
                <p class="truncate text-xs text-app-muted">Poster by {nameOf(entry.poster.authorId)} · Outlaw by {nameOf(entry.poster.characterCreatorId)}</p>
              </div>
              <span class="chip tabular-nums shrink-0" class:chip-success={entry.poster.isWinner}>
                {entry.poster.voteCount ?? 0} vote{(entry.poster.voteCount ?? 0) === 1 ? "" : "s"}
              </span>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  {/if}
</div>

{#if previewOpen && (subPhase === "character_creation" || subPhase === "submission")}
  <Modal title="Poster preview" size="md" testId="wa-preview-sheet" on:close={() => (previewOpen = false)}>
    <div class="flex justify-center">
      <WantedPosterCard poster={subPhase === "character_creation" ? characterPreview : draftPoster} />
    </div>
  </Modal>
{/if}

{#if sheetPoster && subPhase === "voting" && !voteSubmitted}
  <Modal title={`Poster #${sheetNumber}`} size="md" testId="wa-vote-sheet" on:close={() => { sheetPoster = null; selectedVoteAuthorId = ""; }}>
    <div class="flex justify-center">
      <WantedPosterCard poster={sheetPoster} compact />
    </div>
    <div class="vote-sheet-actions">
      <button type="button" class="btn btn-primary btn-lg btn-block" on:click={confirmVote} data-testid="wa-vote-confirm" data-autofocus>
        <Icon name="vote" mono /> Submit vote for #{sheetNumber}
      </button>
    </div>
  </Modal>
{/if}

<style>
  .wa-topbar {
    display: flex;
    justify-content: flex-end;
    margin-bottom: -0.5rem;
  }
  .wa-sound-btn {
    min-height: 2.75rem;
    gap: 0.4rem;
  }

  /* Phase header panels: tinted from one tone, text from the app tokens, so
     both themes stay legible (the old *-200/80 text washed out in light). */
  .wa-phase {
    --tone: #f59e0b;
    border-radius: 1.5rem;
    padding: 1rem;
    background: color-mix(in srgb, var(--tone) 12%, var(--bg-surface));
    border: 1px solid color-mix(in srgb, var(--tone) 40%, transparent);
  }
  .tone-red { --tone: #ef4444; }
  .tone-amber { --tone: #f59e0b; }
  .tone-purple { --tone: #a855f7; }
  .tone-green { --tone: #10b981; }

  .wa-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .wa-eyebrow {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin: 0 0 0.2rem;
    font-size: 0.72rem;
    font-weight: 800;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    color: color-mix(in srgb, var(--tone) 55%, var(--text-primary));
  }
  .wa-eyebrow :global(.ic) {
    font-size: 1.35em;
  }
  .wa-title {
    margin: 0;
    font-size: 1.5rem;
    font-weight: 900;
    line-height: 1.15;
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }
  .wa-timer {
    flex: none;
    min-width: 2.5ch;
    margin: 0;
    text-align: right;
    font-size: 2rem;
    font-weight: 900;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }
  .wa-timer.low {
    color: color-mix(in srgb, #ef4444 70%, var(--text-primary));
    animation: timer-pulse 1s ease-in-out infinite;
  }
  @keyframes timer-pulse {
    50% { opacity: 0.55; }
  }
  .wa-progress {
    display: flex;
    justify-content: space-between;
    margin-top: 0.75rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .wa-bar {
    height: 0.6rem;
    margin-top: 0.4rem;
    border-radius: 999px;
    overflow: hidden;
    background: color-mix(in srgb, var(--tone) 18%, transparent);
  }
  .wa-bar > span {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--tone);
    transform-origin: left center;
    transition: transform 500ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .wa-bar-thin {
    height: 0.35rem;
    margin-top: 0.75rem;
  }
  .wa-bar > span.drain {
    transition: transform 120ms linear;
  }

  .wa-brief {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    padding: 0.8rem 0.9rem;
    border-radius: 1.25rem;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }

  .wa-waiting {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    min-height: 2.75rem;
    font-weight: 700;
    color: var(--text-secondary);
    text-align: center;
  }

  /* Reveal: each poster is pinned to the wall — it drops in with a tilt,
     then a red thumbtack pops on. */
  .pin-drop {
    position: relative;
    display: flex;
    justify-content: center;
    padding-top: 0.5rem;
    animation: pin-drop 420ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes pin-drop {
    from { opacity: 0; transform: translateY(-6vh) rotate(-4deg); }
    to { opacity: 1; transform: translateY(0) rotate(-1deg); }
  }
  .tack {
    position: absolute;
    top: 0;
    left: 50%;
    z-index: 5;
    width: 1.2rem;
    height: 1.2rem;
    margin-left: -0.6rem;
    border-radius: 999px;
    background: radial-gradient(circle at 35% 30%, #ff9b8f, #d32f2f 55%, #7f1010);
    box-shadow: 0 3px 5px rgba(0, 0, 0, 0.45);
    animation: tack-pop 220ms 320ms cubic-bezier(0.2, 0.9, 0.3, 1.5) both;
  }
  @keyframes tack-pop {
    from { transform: scale(0); }
    to { transform: scale(1); }
  }

  /* Vote tiles: tap feedback, a lift + ring on the chosen one. */
  .vote-tile {
    position: relative;
    display: block;
    min-height: 44px;
    padding: 0;
    border: 0;
    border-radius: 1rem;
    background: transparent;
    text-align: center;
    transition: transform 160ms ease, opacity 200ms ease;
  }
  .vote-tile:active:not(:disabled) {
    transform: scale(0.96);
  }
  .vote-tile:focus-visible {
    outline: 3px solid var(--game-accent);
    outline-offset: 3px;
  }
  .vote-tile.chosen {
    animation: tile-bump 260ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  .vote-tile.chosen :global(.mini) {
    box-shadow: 0 0 0 3px var(--game-accent), 0 12px 26px -12px rgba(0, 0, 0, 0.55);
  }
  .vote-tile.faded {
    opacity: 0.55;
  }
  .vote-tile:disabled {
    cursor: default;
  }
  @keyframes tile-bump {
    0% { transform: scale(0.96); }
    100% { transform: scale(1); }
  }
  .vote-sheet-actions {
    position: sticky;
    bottom: 0;
    margin-top: 1rem;
    padding-top: 0.75rem;
    background: linear-gradient(to top, var(--bg-surface) 75%, transparent);
  }

  .wa-result-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.6rem 0.75rem;
    border-radius: 1rem;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .wa-num {
    display: grid;
    place-items: center;
    flex: none;
    min-width: 2rem;
    height: 2rem;
    border-radius: 999px;
    font-family: var(--font-display);
    font-size: 1.15rem;
    line-height: 1;
    color: #fff8ea;
    background: #8a2a10;
  }
</style>
