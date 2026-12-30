<script lang="ts">
  /**
   * Phone game component for "Audio Overlay" (registry-26).
   *
   * Flow sub-phases:
   *   category_choosing | category_waiting → gif_browsing ⇄ gif_confirmed →
   *   recording_prepare → my_recording (mine) | cover_ears (everyone else) →
   *   playback → voting → results (→ final, after the last of several rounds)
   *
   * The host picks 1–5 rounds. Each round a different player chooses a
   * category (ones played earlier are spent), the clips are fresh (none
   * dubbed earlier in the game, and nobody else's this round: "Taken"), and
   * the results add this round's points to the game's running total.
   *
   * The dubber records in secret: their mic opens during the 5 s "up next"
   * (pre-warm), they hold the button to record and let go to stop, and the
   * clip restarts from its first frame the moment recording starts — the TV
   * restarts it the same way when the dub plays, so the timing lands. Every
   * other phone says "Cover your ears!". Dubs stay anonymous ("Dub #3") until
   * results, and players vote by number.
   *
   * Phone resilience: a mic track the phone ended in the background is
   * dropped and reopened while it's our turn (a "Tap to turn the mic back on"
   * button when the phone wants a tap; lib/mediaResume.ts). A finished take
   * not yet confirmed by the server is kept in module memory (dubDraft.ts)
   * across a remount, and comes back only when the round-state reply shows
   * the server never got it.
   *
   * Server messages listened:
   *   category_selection_start, category_chosen,
   *   gif_selection_start, gif_selection_confirmed, gif_selection_rejected,
   *   gif_selection_update, gif_search_results,
   *   gif_assigned, recording_prepare, recording_turn, recording_submitted,
   *   recording_rejected, playback_entry, playback_done,
   *   voting_start, vote_confirmed, vote_rejected, vote_count_update,
   *   round_result, game_final, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import { getCachedMicStream } from "../../lib/permissions";
  import {
    ensureMicStream,
    watchMediaResume,
    type MediaResumeReport,
    type MediaResumeWatcher,
    type MicStreamStatus,
  } from "../../lib/mediaResume";
  import { clearDubDraft, dubDraftKey, peekDubDraft, saveDubDraft } from "../shared/audioOverlay/dubDraft";
  import { createMediaRecorder, pickRecorderMimeType } from "../../lib/recorder";
  import { vibrate } from "../../lib/haptics";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import ClipMedia from "../shared/audioOverlay/ClipMedia.svelte";
  import CategoryBadge from "../shared/audioOverlay/CategoryBadge.svelte";
  import LevelMeter from "../shared/audioOverlay/LevelMeter.svelte";
  import CoverEars from "../shared/audioOverlay/CoverEars.svelte";
  import { MicMeter } from "../shared/audioOverlay/micMeter";
  import { localDeadline, localPhaseStart, reelSchedule, reelSlotAt, secondsLeft } from "../shared/audioOverlay/timing";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: tvConnected = !!state?.viewScreenConnected;

  type PermissionAwarePlayer = PlayerState & {
    micPermission?: string;
  };

  /** C9: per-handler unsubscribe fns so onDestroy deregisters every handler. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  $: permissionPlayer = me as PermissionAwarePlayer | undefined;
  $: micGranted = permissionPlayer?.micPermission === "granted";

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "category_choosing"
    | "category_waiting"
    | "gif_browsing"
    | "gif_confirmed"
    | "recording_prepare"
    | "my_recording"
    | "cover_ears"
    | "playback"
    | "voting"
    | "results"
    | "final";

  let subPhase: SubPhase = "waiting";

  // ── Rounds ──────────────────────────────────────────────────────
  /** Display round (0 = practice) and how many the host picked. */
  let roundNumber = 0;
  let totalRounds = 1;
  let practiceRound = false;

  function applyRound(data: { round?: number; totalRounds?: number; practice?: boolean }) {
    if (typeof data.round === "number") roundNumber = data.round;
    if (typeof data.totalRounds === "number") totalRounds = Math.max(1, data.totalRounds);
    if (typeof data.practice === "boolean") practiceRound = data.practice;
  }

  function ordinal(n: number): string {
    const rem100 = n % 100;
    const suffix = rem100 >= 11 && rem100 <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
    return `${n}${suffix}`;
  }

  /** One clock for every countdown (CLI-17: deadlines are local). */
  let now = Date.now();
  let ticker: ReturnType<typeof setInterval> | null = null;

  function fmt(secs: number): string {
    const s = Math.ceil(secs);
    return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : `${s}s`;
  }

  // ── Category Selection ─────────────────────────────────────────

  interface CategoryInfo {
    id: string;
    name: string;
    icon: string;
    description: string;
    /** Played earlier in this game: spent (the server refuses it). */
    played?: boolean;
    /** The round it was played in (0 = practice). */
    playedRound?: number;
  }

  let categories: CategoryInfo[] = [];
  let categoryChooserName = "";
  let categoryDeadline = 0;
  let chosenCategory: CategoryInfo | null = null;
  let amCategoryChooser = false;
  let categoryRevealing = false;

  // ── Clip (GIF / stock clip) selection ──────────────────────────

  interface GifEntry {
    url: string;
    label: string;
  }

  let gifPool: GifEntry[] = [];
  let selectedGifUrl = "";
  let confirmedGifUrl = "";
  let gifDeadline = 0;
  let selectionsSubmitted = 0;
  let selectionsTotal = 0;
  let gifCategoryInfo: CategoryInfo | null = null;
  /** "stock": no GIF service — the pool and searches are the built-in clips. */
  let searchMode: "klipy" | "stock" = "klipy";
  /** Clips someone holds this round (one clip, one dubber). */
  let takenClips: string[] = [];
  /** The stock clips ran out, so a few from earlier rounds are back. */
  let poolRecycled = false;

  // ── Search ───────────────────────────────────────────────────────

  let searchQuery = "";
  let isSearching = false;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** G26-2: the server answers every search; this is only a lost-reply net. */
  let searchReplyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Latest query sent — replies to older (superseded) queries are ignored. */
  let lastSearchQuery = "";
  let searchNotice = "";
  let selectionNotice = "";

  const MAX_SEARCH_QUERY_LENGTH = 80;
  const SEARCH_REPLY_TIMEOUT_MS = 12_000;
  const SEARCH_ERROR_MESSAGES: Record<string, string> = {
    invalid_query: "Type at least 2 characters to search.",
    search_closed: "Clip picking is over for this round.",
    mic_required: "Enable your microphone in the lobby to pick clips.",
    rate_limited: "That's a lot of searching! Pick from these results.",
    search_failed: "Search isn't responding. Pick from these for now.",
  };
  const SELECTION_ERROR_MESSAGES: Record<string, string> = {
    unknown_gif: "That clip isn't available any more. Pick another one.",
    clip_taken: "Someone else just took that clip. Pick another one.",
    mic_required: "Enable your microphone in the lobby to pick clips.",
    selection_closed: "Clip picking is over for this round.",
  };

  // ── Recording ───────────────────────────────────────────────────

  /** Shorter than this is a slip of the finger, not a take. */
  const MIN_TAKE_MS = 400;

  let assignedGifUrl = "";
  let assignedGifLabel = "";
  let assignedOriginalPicker = "";
  let assignedMode: "randomized" | "record_own" = "randomized";
  let maxClipDurationMs = 10_000;
  let prepareDeadline = 0;
  let turnDeadline = 0;
  let turnNumber = 0;
  let turnCount = 0;

  let mediaStream: MediaStream | null = null;
  let meter: MicMeter | null = null;
  let micState: "idle" | "warming" | "ready" | "error" = "idle";
  let micError = "";
  /** The phone took the mic back (background, a call) and wants a tap to reopen it. */
  let micNeedsTap = false;
  let media: MediaResumeWatcher | null = null;

  let mediaRecorder: MediaRecorder | null = null;
  let audioChunks: Blob[] = [];
  /** Finger (or key) is on the record button. */
  let pressing = false;
  let isRecording = false;
  let takeStartedAt = 0;
  let takeWindowMs = 0;
  let takeStopTimer: ReturnType<typeof setTimeout> | null = null;
  let takeTooShort = false;
  /** Bumped to restart the clip from frame one (take start, preview). */
  let clipRestart = 0;

  let audioBase64 = "";
  /** G26-4: container the take was actually recorded in (iOS → audio/mp4). */
  let recordedMimeType = "";
  let audioPreviewUrl = "";
  let recordedDurationSecs = 0;
  let recordingSubmitted = false;
  let recordingSubmitPending = false;
  let recordingError = "";
  let previewEl: HTMLAudioElement | null = null;
  let previewPlaying = false;

  let currentRecorderId = "";
  let currentRecorderName = "";
  let isMyTurn = false;
  /** The cover-your-ears card's stage for the current recorder. */
  let coverStage: "prepare" | "turn" | "done" = "prepare";
  let lastBuzzKey = "";

  // ── Playback ────────────────────────────────────────────────────

  let playbackEntryNumber = 0;
  let playbackEntryCount = 0;
  let playbackGifUrl = "";
  let playbackGifLabel = "";
  let playbackMine = false;

  // ── Voting ──────────────────────────────────────────────────────

  interface VoteEntry {
    playerId: string;
    entryNumber: number;
    gifUrl: string;
    gifLabel: string;
    audioDurationMs: number;
  }

  let voteEntries: VoteEntry[] = [];
  let votingStartLocal = 0;
  let votingDeadline = 0;
  let reelStartDelayMs = 1500;
  let reelGapMs = 1500;
  let myVoteNumber: number | null = null;
  let voteConfirmed = false;
  let votesIn = 0;
  let totalVoters = 0;
  /** G26-2: false when the server left this phone off the voting roster. */
  let canVote = true;
  let voteNotice = "";

  // ── Results ─────────────────────────────────────────────────────

  interface ResultEntry {
    playerId: string;
    playerName: string;
    entryNumber?: number;
    gifUrl: string;
    gifLabel: string;
    voteCount: number;
  }

  interface StandingRow {
    playerId: string;
    playerName: string;
    roundPoints: number;
    total: number;
    rank: number;
  }

  let results: {
    winner: string | null;
    scores: Record<string, number>;
    category: string;
    entries: ResultEntry[];
    round?: number;
    totalRounds?: number;
    practice?: boolean;
    finalRound?: boolean;
    totals?: Record<string, number>;
    standings?: StandingRow[];
  } | null = null;

  // ── Final standings (after the last of several rounds) ─────────

  interface RoundHistoryEntry {
    round: number;
    category: { id: string; name: string; icon: string };
    winnerIds: string[];
    winnerNames: string[];
    gifUrl: string | null;
    gifLabel: string | null;
    entryNumber: number | null;
    votes: number;
  }

  let finalStandings: {
    totalRounds: number;
    standings: (Omit<StandingRow, "roundPoints"> & { roundsWon: number })[];
    champions: string[];
    history: RoundHistoryEntry[];
  } | null = null;

  let roundSkipped = false;
  let skipReason = "";

  // ── Derived clocks ──────────────────────────────────────────────

  $: categoryLeft = secondsLeft(categoryDeadline, now);
  $: gifLeft = secondsLeft(gifDeadline, now);
  $: prepareLeft = secondsLeft(prepareDeadline, now);
  $: turnLeft = secondsLeft(turnDeadline, now);
  $: votingLeft = secondsLeft(votingDeadline, now);
  /** Share of the take window left (the bar under the clip); `_tick` re-runs it. */
  function takeFractionLeft(_tick: number, recording: boolean, startedAt: number, windowMs: number): number {
    if (!recording || windowMs <= 0) return 1;
    return Math.max(0, 1 - (performance.now() - startedAt) / windowMs);
  }
  $: takeFraction = takeFractionLeft(now, isRecording, takeStartedAt, takeWindowMs);
  $: reelSlots = reelSchedule(voteEntries, reelStartDelayMs, reelGapMs);
  $: nowOnTv = votingStartLocal ? (reelSlotAt(reelSlots, now - votingStartLocal)?.entryNumber ?? null) : null;

  // ── Mic helpers ─────────────────────────────────────────────────

  /**
   * A live stream in `mediaStream`: ours while still live, else the cached
   * one (so the browser doesn't prompt again), else a new one (cached).
   * `fromGesture`: the player pressed for it, so the browser may ask.
   */
  async function requestMic(fromGesture = false): Promise<boolean> {
    if (!micGranted) {
      micError = "Enable your microphone in the lobby to record.";
      return false;
    }
    const got = await ensureMicStream({ current: mediaStream, cache: true, fromGesture });
    if (got.status === "ok" && got.stream) {
      if (mediaStream !== got.stream) dropStream(); // a new stream needs a new meter
      mediaStream = got.stream;
      media?.watchStream(mediaStream);
      micError = "";
      micNeedsTap = false;
      return true;
    }
    micNeedsTap = got.status === "needs-gesture";
    micError = micErrorText(got.status, got.errorName);
    return false;
  }

  function micErrorText(status: MicStreamStatus, name?: string): string {
    switch (status) {
      case "needs-gesture":
        return ""; // the "Tap to turn the mic back on" button says it
      case "unsupported":
        return "The microphone isn't available here. Use Safari or Chrome over HTTPS.";
      case "insecure":
        return "The microphone needs HTTPS (or localhost). Open the game over a secure connection.";
      case "denied":
        return "Microphone permission denied. Allow mic access in your browser settings and try again.";
      default:
        if (name === "NotFoundError") return "No microphone found on this device.";
        if (name === "NotReadableError") return "The microphone is busy in another app. Close it and try again.";
        return "Couldn't open the microphone. Check browser permissions and HTTPS.";
    }
  }

  /** Forget the stream we hold and its meter (the cached copy is left to its owner). */
  function dropStream() {
    media?.unwatchContext(meter?.context);
    meter?.close();
    meter = null;
    media?.unwatchStream(mediaStream);
    mediaStream = null;
  }

  function streamIsLive(stream: MediaStream | null): boolean {
    return !!stream && stream.getAudioTracks().some((t) => t.readyState === "live");
  }

  /** Open the mic ahead of the turn so the first press records at once. */
  async function warmMic(fromGesture = false): Promise<boolean> {
    if (streamIsLive(mediaStream)) {
      ensureMeter();
      micState = "ready";
      return true;
    }
    micState = "warming";
    const ok = await requestMic(fromGesture);
    micState = ok ? "ready" : micNeedsTap ? "idle" : "error";
    if (ok) ensureMeter();
    return ok;
  }

  function ensureMeter() {
    if (!meter && mediaStream) {
      meter = new MicMeter(mediaStream);
      media?.watchContext(meter.context);
    }
  }

  /** "Tap to turn the mic back on": a real tap, so the phone lets the mic open. */
  async function wakeMic() {
    meter?.resume();
    if (await warmMic(true)) meter?.resume();
  }

  /** Close local mic meter between turns; App.svelte releases the shared cached stream on game exit. */
  function releaseMic() {
    if (isRecording) return;
    media?.unwatchContext(meter?.context);
    meter?.close();
    meter = null;
    if (mediaStream) {
      media?.unwatchStream(mediaStream);
      if (getCachedMicStream() !== mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
      }
      mediaStream = null;
    }
    micState = "idle";
    micNeedsTap = false;
  }

  /** Back from the background / an interruption (lib/mediaResume.ts). */
  function onMediaResume(r: MediaResumeReport) {
    const ended = !!mediaStream && r.endedStreams.includes(mediaStream);
    if (ended) {
      // The phone ended the track: a take in progress stops with what it
      // caught, and the dead stream (and its meter) goes.
      pressing = false;
      if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
      dropStream();
      micState = "idle";
    } else if (meter?.context && r.stalledContexts.includes(meter.context)) {
      meter.resume(); // still stopped? The record press resumes it.
    }
    const myTurn = isMyTurn && !recordingSubmitted && (subPhase === "recording_prepare" || subPhase === "my_recording");
    if (myTurn && micGranted && micState !== "warming" && !streamIsLive(mediaStream) && (ended || r.resumed)) {
      void warmMic(); // reopen now, or show "Tap to turn the mic back on"
    }
  }

  // ── Unsent take across a remount (dubDraft.ts) ──────────────────

  /** How long the round-state reply has to say "received" after our recording_turn. */
  const RESTORE_SETTLE_MS = 600;
  /** The take on screen came back from before a reconnect. */
  let takeRestored = false;
  /** Only the first recording_turn after mounting can be the reply to our request. */
  let restoreChecked = false;
  let restoreTimer: ReturnType<typeof setTimeout> | null = null;
  /** Kept for onDestroy and a take that finishes after unmount (props may be gone). */
  let mountedRoom: Room | null = null;
  let playerKey = "";
  $: if (me) playerKey = me.name || me.id;

  function draftKey(): string | null {
    const roomState = (room ?? mountedRoom)?.state as RoomState | undefined;
    if (!roomState?.roomCode || !playerKey) return null;
    return dubDraftKey(roomState.roomCode, playerKey, roomState.isPracticeRound ? "practice" : roomState.currentRound);
  }

  function keepDraft(blob: Blob) {
    const key = draftKey();
    const phase = ((room ?? mountedRoom)?.state as RoomState | undefined)?.phase;
    if (!key || !audioBase64 || phase !== "in_round") return; // a take finishing as the game ends isn't kept
    saveDubDraft(key, {
      blob,
      audioBase64,
      mimeType: recordedMimeType,
      durationSecs: recordedDurationSecs,
      gifUrl: assignedGifUrl,
    });
  }

  function dropDraft() {
    if (restoreTimer) { clearTimeout(restoreTimer); restoreTimer = null; }
    clearDubDraft();
    takeRestored = false;
  }

  /** The reply sends `recording_submitted` right after our turn when the server has the dub. */
  function scheduleRestore() {
    const key = draftKey();
    if (!key || !peekDubDraft(key)) return;
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
      restoreTimer = null;
      restoreDraft(key);
    }, RESTORE_SETTLE_MS);
  }

  function restoreDraft(key: string) {
    const kept = peekDubDraft(key);
    if (!kept) return;
    if (recordingSubmitted) { dropDraft(); return; } // the server has it
    if (subPhase !== "my_recording" || !isMyTurn || audioBase64 || isRecording || pressing) return;
    if (kept.gifUrl && assignedGifUrl && kept.gifUrl !== assignedGifUrl) { dropDraft(); return; }
    revokeAudioPreview();
    audioPreviewUrl = URL.createObjectURL(kept.blob);
    audioBase64 = kept.audioBase64;
    recordedMimeType = kept.mimeType;
    recordedDurationSecs = kept.durationSecs;
    takeTooShort = false;
    recordingError = "";
    takeRestored = true;
  }

  const readMicLevels = (out: Float32Array): boolean => meter?.readLevels(out) ?? false;

  // ── Takes ───────────────────────────────────────────────────────

  function revokeAudioPreview() {
    if (audioPreviewUrl) {
      URL.revokeObjectURL(audioPreviewUrl);
      audioPreviewUrl = "";
    }
  }

  function clearTakeTimer() {
    if (takeStopTimer) { clearTimeout(takeStopTimer); takeStopTimer = null; }
  }

  function stopPreview() {
    if (previewEl) {
      previewEl.pause();
      previewEl.removeAttribute("src");
      previewEl = null;
    }
    previewPlaying = false;
  }

  function discardTake() {
    stopPreview();
    revokeAudioPreview();
    audioBase64 = "";
    recordedMimeType = "";
    recordedDurationSecs = 0;
    recordingError = "";
  }

  function resetTakeState() {
    clearTakeTimer();
    if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
    mediaRecorder = null;
    isRecording = false;
    pressing = false;
    takeTooShort = false;
    audioChunks = [];
    recordingSubmitPending = false;
    discardTake();
  }

  async function pressRecord(event?: PointerEvent) {
    if (pressing || isRecording || recordingSubmitted || recordingSubmitPending) return;
    if (turnLeft <= 0) return;
    if (typeof MediaRecorder === "undefined") {
      micError = "This browser can't record audio. Update it, or try the latest Safari or Chrome.";
      return;
    }
    if (event?.currentTarget instanceof Element) {
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
    }
    pressing = true;
    takeTooShort = false;
    micError = "";
    meter?.resume();
    if (!streamIsLive(mediaStream)) {
      const ok = await warmMic(true);
      meter?.resume();
      if (!ok) { pressing = false; return; }
      // Let go while the mic was opening: don't record a take nobody holds.
      if (!pressing) return;
    }
    startTake();
  }

  function releaseRecord() {
    if (!pressing && !isRecording) return;
    pressing = false;
    if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
  }

  function onRecordKey(e: KeyboardEvent) {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) {
      e.preventDefault();
      void pressRecord();
    }
  }

  function onRecordKeyUp(e: KeyboardEvent) {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      releaseRecord();
    }
  }

  function startTake() {
    if (!mediaStream) { pressing = false; return; }
    clearTakeTimer();
    discardTake();
    dropDraft(); // this take replaces the kept one
    audioChunks = [];
    const preferred = pickRecorderMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = createMediaRecorder(mediaStream);
    } catch {
      pressing = false;
      micError = "Recording isn't supported in this browser.";
      return;
    }
    mediaRecorder = recorder;
    takeStartedAt = performance.now();
    recorder.onstart = () => {
      // The clip restarts the moment sound starts being captured; the TV
      // restarts it the same way when the dub plays.
      takeStartedAt = performance.now();
      clipRestart += 1;
    };
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };
    recorder.onstop = () => void finishTake(recorder, preferred);
    try {
      recorder.start(100);
    } catch {
      mediaRecorder = null;
      pressing = false;
      micError = "Couldn't start recording. Try again.";
      return;
    }
    isRecording = true;
    void vibrate(25);
    takeWindowMs = Math.min(maxClipDurationMs, Math.max(0, turnDeadline - Date.now()));
    takeStopTimer = setTimeout(() => {
      if (recorder.state === "recording") recorder.stop();
    }, takeWindowMs);
  }

  async function finishTake(recorder: MediaRecorder, preferred: string | undefined) {
    clearTakeTimer();
    if (mediaRecorder === recorder) mediaRecorder = null;
    isRecording = false;
    pressing = false;
    const tookMs = performance.now() - takeStartedAt;
    const chunks = audioChunks;
    audioChunks = [];
    if (tookMs < MIN_TAKE_MS || chunks.length === 0) {
      takeTooShort = true;
      return;
    }
    // G26-4: trust what the recorder reports over what we asked for.
    const blobType = recorder.mimeType || preferred || "audio/webm";
    const blob = new Blob(chunks, { type: blobType });
    recordedMimeType = blobType;
    recordedDurationSecs = Math.min(maxClipDurationMs, tookMs) / 1000;
    revokeAudioPreview();
    audioPreviewUrl = URL.createObjectURL(blob);
    audioBase64 = await blobToBase64(blob);
    // Kept until the server confirms it, so a reconnect before then (even
    // one that swallowed the send) doesn't lose it.
    if (!recordingSubmitted) keepDraft(blob);
  }

  function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        resolve(result.split(",")[1] ?? "");
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  /** Hear the take over the clip, both from the top. */
  function playPreview() {
    if (!audioPreviewUrl || isRecording) return;
    stopPreview();
    const el = new Audio(audioPreviewUrl);
    previewEl = el;
    previewPlaying = true;
    el.addEventListener("playing", () => { if (previewEl === el) clipRestart += 1; }, { once: true });
    el.addEventListener("ended", () => { if (previewEl === el) previewPlaying = false; });
    void el.play().catch(() => { if (previewEl === el) previewPlaying = false; });
  }

  function submitRecording() {
    if (!audioBase64 || recordingSubmitted || recordingSubmitPending) return;
    stopPreview();
    recordingSubmitPending = true;
    recordingError = "";
    room.send("game_input", {
      action: "submit_recording",
      audioBase64,
      durationSecs: recordedDurationSecs,
      // §8.1 / G26-4: the container we recorded, so the TV plays it right.
      mimeType: recordedMimeType || pickRecorderMimeType(),
    });
  }

  // ── Actions ─────────────────────────────────────────────────────

  function pickCategory(categoryId: string) {
    const category = categories.find((entry) => entry.id === categoryId);
    if (category) {
      chosenCategory = category;
      categoryRevealing = true;
      subPhase = "category_waiting";
    }
    room.send("game_input", { action: "select_category", category: categoryId });
  }

  function selectGif(url: string) {
    if (isTakenByOther(url, takenClips, confirmedGifUrl)) return;
    selectedGifUrl = url;
    selectionNotice = "";
  }

  /** Someone else holds this clip this round (our own pick is ours). */
  function isTakenByOther(url: string, taken: string[], mine: string): boolean {
    return url !== mine && taken.includes(url);
  }

  function confirmGifSelection() {
    if (!selectedGifUrl || !micGranted) return;
    selectionNotice = "";
    // G26-3: the server uses its own label for this URL.
    room.send("game_input", { action: "select_gif", gifUrl: selectedGifUrl });
  }

  /** The server accepts a new pick until picking closes. */
  function changePick() {
    if (gifLeft <= 0) return;
    selectedGifUrl = confirmedGifUrl;
    subPhase = "gif_browsing";
  }

  function clearSearchReplyTimer() {
    if (searchReplyTimer) { clearTimeout(searchReplyTimer); searchReplyTimer = null; }
  }

  function searchGifs() {
    if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
    const q = searchQuery.trim().slice(0, MAX_SEARCH_QUERY_LENGTH);
    if (q.length < 2 || !micGranted) return;
    if (isSearching && q === lastSearchQuery) return;
    lastSearchQuery = q;
    isSearching = true;
    searchNotice = "";
    clearSearchReplyTimer();
    searchReplyTimer = setTimeout(() => {
      searchReplyTimer = null;
      if (!isSearching) return;
      isSearching = false;
      searchNotice = SEARCH_ERROR_MESSAGES.search_failed;
    }, SEARCH_REPLY_TIMEOUT_MS);
    room.send("game_input", { action: "search_gifs", query: q });
  }

  function onSearchInput() {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    if (searchQuery.trim().length < 2) return;
    // Debounce so we don't spam the server on every keystroke.
    searchDebounceTimer = setTimeout(() => searchGifs(), 500);
  }

  function castVote(entry: VoteEntry) {
    if (myVoteNumber !== null || voteConfirmed || !canVote) return;
    if (entry.playerId === me?.id) return;
    myVoteNumber = entry.entryNumber;
    voteNotice = "";
    void vibrate(20);
    room.send("game_input", { action: "vote", entryNumber: entry.entryNumber });
  }

  // ── Turn-end watchdog (runs on the shared clock) ─────────────────

  function onTick() {
    now = Date.now();
    if (subPhase === "my_recording" && isMyTurn && !recordingSubmitted && turnDeadline > 0 && now >= turnDeadline) {
      if (isRecording) {
        pressing = false;
        mediaRecorder?.stop();
      } else if (audioBase64 && !recordingSubmitPending) {
        // A finished take is sent when the turn runs out.
        submitRecording();
      }
    }
  }

  // ── Message handlers ────────────────────────────────────────────

  function onCategorySelectionStart(data: {
    chooserId: string;
    chooserName: string;
    categories: CategoryInfo[];
    durationMs: number;
    elapsedMs?: number;
    round?: number;
    totalRounds?: number;
    practice?: boolean;
  }) {
    applyRound(data);
    dropDraft();
    categories = data.categories;
    categoryChooserName = data.chooserName;
    amCategoryChooser = data.chooserId === me?.id;
    chosenCategory = null;
    categoryRevealing = false;
    subPhase = amCategoryChooser ? "category_choosing" : "category_waiting";
    categoryDeadline = localDeadline(data.durationMs, data.elapsedMs);
  }

  function onCategoryChosen(data: { category: CategoryInfo; chooserName: string }) {
    chosenCategory = data.category;
    categoryRevealing = true;
    subPhase = "category_waiting";
  }

  function onGifSelectionStart(data: {
    gifs: GifEntry[];
    category: CategoryInfo;
    searchTerm?: string;
    searchMode?: "klipy" | "stock";
    durationMs: number;
    elapsedMs?: number;
    totalSelectors: number;
    round?: number;
    totalRounds?: number;
    practice?: boolean;
    recycled?: boolean;
    taken?: string[];
  }) {
    applyRound(data);
    dropDraft();
    subPhase = "gif_browsing";
    gifPool = Array.isArray(data.gifs) ? data.gifs : [];
    takenClips = Array.isArray(data.taken) ? data.taken : [];
    poolRecycled = data.recycled === true;
    gifCategoryInfo = data.category;
    searchMode = data.searchMode === "stock" ? "stock" : "klipy";
    selectedGifUrl = "";
    confirmedGifUrl = "";
    searchQuery = data.searchTerm ?? "";
    isSearching = false;
    lastSearchQuery = "";
    searchNotice = "";
    selectionNotice = "";
    clearSearchReplyTimer();
    gifDeadline = localDeadline(data.durationMs, data.elapsedMs);
    selectionsSubmitted = 0;
    selectionsTotal = data.totalSelectors;
  }

  function onGifSelectionConfirmed(data?: { gifUrl?: string }) {
    // After a refresh the server re-sends our pick so we land back here.
    if (typeof data?.gifUrl === "string") {
      selectedGifUrl = data.gifUrl;
      confirmedGifUrl = data.gifUrl;
    } else {
      confirmedGifUrl = selectedGifUrl;
    }
    selectionNotice = "";
    subPhase = "gif_confirmed";
    isSearching = false;
    clearSearchReplyTimer();
    void vibrate(20);
  }

  function onGifSelectionRejected(data: { reason?: string }) {
    selectionNotice =
      SELECTION_ERROR_MESSAGES[data?.reason ?? ""] ?? "That pick didn't go through. Try again.";
    if (data?.reason === "clip_taken" && selectedGifUrl) {
      // Lost a race for it: mark it taken and fall back to our standing pick.
      if (!takenClips.includes(selectedGifUrl)) takenClips = [...takenClips, selectedGifUrl];
      selectedGifUrl = confirmedGifUrl;
    }
  }

  function onGifSelectionUpdate(data: { submitted: number; total: number; taken?: string[] }) {
    selectionsSubmitted = data.submitted;
    selectionsTotal = data.total;
    if (Array.isArray(data.taken)) {
      takenClips = data.taken;
      // The clip we had our eye on just went to someone else.
      if (selectedGifUrl && subPhase === "gif_browsing" && isTakenByOther(selectedGifUrl, takenClips, confirmedGifUrl)) {
        selectedGifUrl = confirmedGifUrl;
        selectionNotice = "Someone else just took that clip. Pick another one.";
      }
    }
  }

  function onGifSearchResults(data: { gifs?: GifEntry[]; query?: string; error?: string; fallback?: boolean }) {
    // A reply for a query we've since replaced is stale — wait for the latest.
    if (typeof data?.query === "string" && lastSearchQuery && data.query !== lastSearchQuery) return;
    isSearching = false;
    clearSearchReplyTimer();
    if (data?.error) {
      // Keep the current grid so the player can still pick something.
      searchNotice = SEARCH_ERROR_MESSAGES[data.error] ?? SEARCH_ERROR_MESSAGES.search_failed;
      return;
    }
    const gifs = Array.isArray(data?.gifs) ? data.gifs : [];
    if (gifs.length > 0) gifPool = gifs;
    searchNotice = data?.fallback
      ? `Nothing for “${data.query ?? searchQuery}” — here are the stock clips instead.`
      : "";
  }

  function onGifAssigned(data: {
    gifUrl: string;
    gifLabel: string;
    originalPicker: string;
    maxClipDurationMs: number;
    mode: "randomized" | "record_own";
  }) {
    const key = draftKey();
    const kept = key ? peekDubDraft(key) : null;
    if (kept && kept.gifUrl && kept.gifUrl !== data.gifUrl) dropDraft(); // dubbed over another clip
    assignedGifUrl = data.gifUrl;
    assignedGifLabel = data.gifLabel;
    assignedOriginalPicker = data.originalPicker;
    assignedMode = data.mode;
    maxClipDurationMs = data.maxClipDurationMs;
    recordingSubmitted = false;
    recordingSubmitPending = false;
    resetTakeState();
  }

  function buzzOnce(key: string, pattern: number | number[]) {
    if (lastBuzzKey === key) return;
    lastBuzzKey = key;
    void vibrate(pattern);
  }

  function onRecordingPrepare(data: {
    playerId: string;
    playerName: string;
    durationMs: number;
    elapsedMs?: number;
    turnNumber?: number;
    turnCount?: number;
  }) {
    currentRecorderId = data.playerId;
    currentRecorderName = data.playerName;
    isMyTurn = data.playerId === me?.id;
    turnNumber = data.turnNumber ?? 0;
    turnCount = data.turnCount ?? 0;
    prepareDeadline = localDeadline(data.durationMs, data.elapsedMs);
    turnDeadline = 0;
    if (isMyTurn) {
      subPhase = "recording_prepare";
      buzzOnce(`prep:${data.playerId}:${turnNumber}`, 40);
      // Pre-warm: open the mic now so the first press records at once.
      void warmMic();
    } else {
      releaseMic();
      dropDraft(); // someone else's turn: ours (if any) is over
      coverStage = "prepare";
      subPhase = "cover_ears";
    }
  }

  function onRecordingTurn(data: {
    playerId: string;
    playerName: string;
    durationMs: number;
    elapsedMs?: number;
    maxClipDurationMs: number;
    mode: "randomized" | "record_own";
    turnNumber?: number;
    turnCount?: number;
  }) {
    currentRecorderId = data.playerId;
    currentRecorderName = data.playerName;
    isMyTurn = data.playerId === me?.id;
    maxClipDurationMs = data.maxClipDurationMs;
    assignedMode = data.mode;
    turnNumber = data.turnNumber ?? turnNumber;
    turnCount = data.turnCount ?? turnCount;
    turnDeadline = localDeadline(data.durationMs, data.elapsedMs);
    if (isMyTurn) {
      subPhase = "my_recording";
      if (!recordingSubmitted) {
        buzzOnce(`turn:${data.playerId}:${turnNumber}`, [60, 40, 60]);
        void warmMic();
      }
      if (!restoreChecked) {
        restoreChecked = true;
        scheduleRestore();
      }
    } else {
      releaseMic();
      dropDraft();
      coverStage = "turn";
      subPhase = "cover_ears";
      buzzOnce(`turn:${data.playerId}:${turnNumber}`, 80);
    }
  }

  function onRecordingSubmitted(data: { playerId: string }) {
    if (data.playerId === me?.id) {
      recordingSubmitted = true;
      recordingSubmitPending = false;
      dropDraft(); // the server has it
      stopPreview();
      releaseMic();
    } else if (data.playerId === currentRecorderId && subPhase === "cover_ears") {
      coverStage = "done";
    }
  }

  /** M13: the server refused the take — let the dubber record again. */
  function onRecordingRejected(data: { reason: string }) {
    recordingSubmitPending = false;
    recordingError =
      data.reason === "clip_too_large"
        ? "That take is too big to send. Try a shorter one."
        : data.reason === "recording_window_closed"
          ? "Your turn is over."
          : "Your dub couldn't be sent. Please try again.";
  }

  function onPlaybackEntry(data: {
    playerId: string;
    entryNumber?: number;
    entryCount?: number;
    gifUrl: string;
    gifLabel: string;
  }) {
    releaseMic();
    dropDraft();
    subPhase = "playback";
    playbackEntryNumber = data.entryNumber ?? 0;
    playbackEntryCount = data.entryCount ?? 0;
    playbackGifUrl = data.gifUrl;
    playbackGifLabel = data.gifLabel;
    playbackMine = data.playerId === me?.id;
  }

  function onPlaybackDone() {
    playbackGifUrl = "";
  }

  function onVotingStart(data: {
    durationMs: number;
    elapsedMs?: number;
    totalVoters: number;
    voterIds?: string[];
    reelStartDelayMs?: number;
    reelGapMs?: number;
    entries: VoteEntry[];
  }) {
    dropDraft();
    subPhase = "voting";
    canVote = !Array.isArray(data.voterIds) || data.voterIds.includes(me?.id ?? "");
    voteNotice = "";
    voteEntries = [...data.entries].sort((a, b) => a.entryNumber - b.entryNumber);
    votingStartLocal = localPhaseStart(data.elapsedMs);
    votingDeadline = votingStartLocal + Math.max(0, data.durationMs);
    reelStartDelayMs = data.reelStartDelayMs ?? reelStartDelayMs;
    reelGapMs = data.reelGapMs ?? reelGapMs;
    myVoteNumber = null;
    voteConfirmed = false;
    votesIn = 0;
    totalVoters = data.totalVoters;
  }

  function onVoteConfirmed(data?: { targetId?: string; entryNumber?: number }) {
    const fromTarget = voteEntries.find((e) => e.playerId === data?.targetId)?.entryNumber;
    myVoteNumber = data?.entryNumber ?? fromTarget ?? myVoteNumber;
    voteConfirmed = true;
    voteNotice = "";
  }

  function onVoteRejected(data: { reason?: string }) {
    myVoteNumber = null;
    if (data?.reason === "not_eligible") {
      canVote = false;
    } else if (data?.reason === "voting_closed") {
      voteNotice = "Voting has closed.";
    } else {
      voteNotice = "That vote didn't count. Try again.";
    }
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onRoundResult(data: typeof results) {
    dropDraft();
    subPhase = "results";
    results = data;
    if (data) applyRound(data);
    releaseMic();
    if (data?.winner && data.winner === me?.id) void vibrate([40, 40, 40, 40, 120]);
  }

  function onGameFinal(data: typeof finalStandings) {
    if (!data) return;
    dropDraft();
    const firstTime = subPhase !== "final";
    subPhase = "final";
    finalStandings = data;
    totalRounds = Math.max(1, data.totalRounds);
    releaseMic();
    if (firstTime && data.champions.includes(me?.id ?? "")) void vibrate([60, 40, 60, 40, 200]);
  }

  function onRoundSkipped(data: { reason: string }) {
    dropDraft();
    roundSkipped = true;
    skipReason = data.reason;
    releaseMic();
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  onMount(() => {
    mountedRoom = room;
    media = watchMediaResume({ onResume: onMediaResume });
    // M21: a remount mid-round (refresh) asks for the current phase again.
    requestRoundState(room);
    ticker = setInterval(onTick, 100);

    unsubs = [
      room.onMessage("category_selection_start", onCategorySelectionStart),
      room.onMessage("category_chosen", onCategoryChosen),
      room.onMessage("gif_selection_start", onGifSelectionStart),
      room.onMessage("gif_selection_confirmed", onGifSelectionConfirmed),
      room.onMessage("gif_selection_rejected", onGifSelectionRejected),
      room.onMessage("gif_selection_update", onGifSelectionUpdate),
      room.onMessage("gif_search_results", onGifSearchResults),
      room.onMessage("gif_assigned", onGifAssigned),
      room.onMessage("recording_prepare", onRecordingPrepare),
      room.onMessage("recording_turn", onRecordingTurn),
      room.onMessage("recording_submitted", onRecordingSubmitted),
      room.onMessage("recording_rejected", onRecordingRejected),
      room.onMessage("playback_entry", onPlaybackEntry),
      room.onMessage("playback_done", onPlaybackDone),
      room.onMessage("voting_start", onVotingStart),
      room.onMessage("vote_confirmed", onVoteConfirmed),
      room.onMessage("vote_rejected", onVoteRejected),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("game_final", onGameFinal),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    clearSearchReplyTimer();
    clearTakeTimer();
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.onstop = null;
      mediaRecorder.stop();
    }
    mediaRecorder = null;
    isRecording = false;
    stopPreview();
    revokeAudioPreview();
    releaseMic();
    media?.stop();
    media = null;
    if (restoreTimer) clearTimeout(restoreTimer);
    // A remount mid-round (a reconnect) keeps an unsent take; the game or
    // round ending doesn't.
    if (((room ?? mountedRoom)?.state as RoomState | undefined)?.phase !== "in_round") clearDubDraft();
    // C9: deregister every room.onMessage handler.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: myScore = results?.scores[me?.id ?? ""] ?? 0;
  $: myEntry = results?.entries.find((e) => e.playerId === me?.id);
  $: winnerEntry = results?.winner ? results.entries.find((e) => e.playerId === results?.winner) : undefined;
  $: iWon = !!results?.winner && results.winner === me?.id;
  $: hasTake = !!audioPreviewUrl && !isRecording;
  $: myVoteEntryNumber = voteEntries.find((e) => e.playerId === me?.id)?.entryNumber ?? null;
  /** "Round 2 of 3" (or "Practice round"); empty for a one-round game. */
  $: roundLabel = practiceRound ? "Practice round" : totalRounds > 1 && roundNumber > 0 ? `Round ${roundNumber} of ${totalRounds}` : "";
  $: multiRound = totalRounds > 1 && !practiceRound;
  $: myStanding = results?.standings?.find((row) => row.playerId === me?.id) ?? null;
  $: myFinal = finalStandings?.standings.find((row) => row.playerId === me?.id) ?? null;
  $: iAmChampion = !!finalStandings && finalStandings.champions.includes(me?.id ?? "");
  $: championNames = finalStandings
    ? finalStandings.standings.filter((row) => finalStandings?.champions.includes(row.playerId)).map((row) => row.playerName)
    : [];
</script>

<svelte:window on:pointerup={releaseRecord} on:pointercancel={releaseRecord} on:blur={releaseRecord} />

<div class="ao flex-1 w-full flex flex-col items-center justify-center gap-5 px-5 py-6" style="--game-accent: #a855f7; --game-accent-strong: #9333ea;" data-testid="audio-overlay">

  {#if roundSkipped}
    <div class="panel w-full max-w-sm p-5 text-center space-y-2" data-testid="audio-overlay-skipped">
      <h2 class="display-title">Round <span class="pop">skipped</span></h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></div>
    <p class="text-app-muted text-center">Get ready…</p>

  {:else if subPhase === "category_choosing"}
    <!-- I'm the chosen player — pick a category -->
    <div class="w-full max-w-sm flex flex-col gap-3 min-h-0" data-testid="audio-overlay-category-pick">
      <div class="text-center">
        {#if roundLabel}<span class="chip chip-accent mb-2" data-testid="audio-overlay-round">{roundLabel}</span>{/if}
        <h2 class="display-title"><span class="pop">You</span> choose!</h2>
        <p class="text-sm text-app-muted mt-1">Pick this round's theme</p>
        <span class="chip mt-2 font-mono">{fmt(categoryLeft)}</span>
      </div>
      <div class="flex flex-col gap-2 overflow-y-auto max-h-[64vh] pb-1">
        {#each categories as cat, i (cat.id)}
          <button
            type="button"
            class="cat-btn animate-rise-in"
            class:played={cat.played}
            style="animation-delay:{i * 40}ms"
            disabled={cat.played}
            aria-label={cat.played ? `${cat.name}, already played` : cat.name}
            on:click={() => pickCategory(cat.id)}
            data-testid="audio-overlay-category-{cat.id}"
            data-played={cat.played ? "true" : "false"}
          >
            <CategoryBadge icon={cat.icon} size="2.75rem" />
            <span class="min-w-0 flex-1 text-left">
              <span class="block font-bold text-app-primary">{cat.name}</span>
              <span class="block text-sm text-app-muted truncate">{cat.description}</span>
            </span>
            {#if cat.played}
              <span class="played-tag">{cat.playedRound ? `Played R${cat.playedRound}` : "Played"}</span>
            {/if}
          </button>
        {/each}
      </div>
    </div>

  {:else if subPhase === "category_waiting"}
    <div class="w-full max-w-sm text-center flex flex-col items-center gap-4" data-testid="audio-overlay-category-wait">
      {#if categoryRevealing && chosenCategory}
        <div class="animate-pop-in" data-testid="audio-overlay-category-reveal">
          <CategoryBadge icon={chosenCategory.icon} size="6.5rem" />
        </div>
        <h2 class="display-title">{chosenCategory.name}</h2>
        <p class="text-app-muted">{chosenCategory.description}</p>
        <p class="text-sm text-app-faint">Clip picking next</p>
      {:else}
        {#if roundLabel}<span class="chip chip-accent" data-testid="audio-overlay-round">{roundLabel}</span>{/if}
        <h2 class="display-title">Picking the <span class="pop">theme</span></h2>
        <p class="text-app-secondary">
          <span class="font-bold text-app-primary">{categoryChooserName}</span> is choosing
        </p>
        <span class="chip font-mono">{fmt(categoryLeft)}</span>
        <div class="grid grid-cols-4 gap-3 opacity-70 mt-2" aria-hidden="true">
          {#each categories as cat (cat.id)}
            <span class="wait-badge" class:played={cat.played}><CategoryBadge icon={cat.icon} size="3rem" /></span>
          {/each}
        </div>
      {/if}
    </div>

  {:else if subPhase === "gif_browsing" && !micGranted}
    <!-- G26-2: no mic → not in the recording rotation. -->
    <div class="panel w-full max-w-sm p-5 text-center space-y-3" data-testid="audio-overlay-no-mic">
      <h2 class="text-xl font-black text-app-primary">Watching this round</h2>
      {#if gifCategoryInfo}
        <p class="flex items-center justify-center gap-2 text-app-secondary">
          <CategoryBadge icon={gifCategoryInfo.icon} size="1.75rem" /> {gifCategoryInfo.name}
        </p>
      {/if}
      <p class="text-sm text-app-muted">Mic required — enable in lobby.</p>
      <p class="text-sm text-app-faint">
        {fmt(gifLeft)} left · {selectionsSubmitted}/{selectionsTotal} picked
      </p>
    </div>

  {:else if subPhase === "gif_browsing"}
    <div class="w-full max-w-sm flex flex-col gap-3 min-h-0 self-stretch mx-auto" data-testid="audio-overlay-clip-pick">
      <div class="text-center">
        <h2 class="display-title">Pick a <span class="pop">clip</span></h2>
        <div class="mt-2 flex items-center justify-center gap-2 flex-wrap">
          {#if roundLabel}<span class="chip chip-accent" data-testid="audio-overlay-round">{roundLabel}</span>{/if}
          {#if gifCategoryInfo}
            <span class="chip"><CategoryBadge icon={gifCategoryInfo.icon} size="1.25rem" /> {gifCategoryInfo.name}</span>
          {/if}
          <span class="chip font-mono" data-testid="audio-overlay-clip-timer">{fmt(gifLeft)}</span>
          {#if selectionsTotal > 0}
            <span class="chip">{selectionsSubmitted}/{selectionsTotal} picked</span>
          {/if}
        </div>
      </div>

      <form class="flex gap-2" on:submit|preventDefault={searchGifs}>
        <input
          type="search"
          bind:value={searchQuery}
          on:input={onSearchInput}
          maxlength={MAX_SEARCH_QUERY_LENGTH}
          placeholder={searchMode === "stock" ? "Search the clip library…" : "Search GIFs…"}
          aria-label={searchMode === "stock" ? "Search the clip library" : "Search GIFs"}
          enterkeyhint="search"
          class="field flex-1 min-w-0 text-base"
        />
        <button
          type="submit"
          class="btn btn-secondary px-4 shrink-0"
          disabled={searchQuery.trim().length < 2 || isSearching}
          aria-label="Search"
        >
          {#if isSearching}
            <span class="spinner !w-5 !h-5 !border-2" aria-hidden="true"></span>
          {:else}
            <Icon name="search" size="1.25rem" />
          {/if}
        </button>
      </form>
      {#if searchNotice}
        <p class="text-sm text-app-secondary text-center" role="status" data-testid="audio-overlay-search-notice">{searchNotice}</p>
      {:else if poolRecycled}
        <p class="text-sm text-app-muted text-center" role="status" data-testid="audio-overlay-recycled">
          Recycled clips from earlier rounds.
        </p>
      {/if}

      {#if isSearching && gifPool.length === 0}
        <div class="flex flex-col items-center gap-3 py-8" role="status">
          <span class="spinner" aria-hidden="true"></span>
          <p class="text-app-muted">Searching…</p>
        </div>
      {:else if gifPool.length === 0}
        <p class="text-center text-app-muted py-8">No clips found — try another search.</p>
      {:else}
        <div class="clip-grid-scroll overflow-y-auto max-h-[50vh] pb-1" class:searching={isSearching}>
          <div class="grid grid-cols-2 gap-2 items-start">
            {#each gifPool as gif}
              {@const taken = isTakenByOther(gif.url, takenClips, confirmedGifUrl)}
              <button
                type="button"
                class="clip-tile"
                class:picked={selectedGifUrl === gif.url}
                class:taken
                aria-pressed={selectedGifUrl === gif.url}
                aria-label={taken ? `${gif.label} (taken)` : gif.label}
                disabled={taken}
                on:click={() => selectGif(gif.url)}
                data-testid="audio-overlay-clip-option"
                data-taken={taken ? "true" : "false"}
              >
                <span class="tile-media"><ClipMedia src={gif.url} label={gif.label} lazy /></span>
                <span class="tile-label">{gif.label}</span>
                {#if taken}
                  <span class="taken-badge animate-pop-in">Taken</span>
                {:else if selectedGifUrl === gif.url}
                  <span class="tile-check animate-pop-in" aria-hidden="true"><Icon name="check" size="1.1rem" /></span>
                {/if}
              </button>
            {/each}
          </div>
        </div>
      {/if}

      <div class="space-y-2">
        {#if selectionNotice}
          <p class="form-error" role="alert">{selectionNotice}</p>
        {/if}
        <button
          type="button"
          class="btn btn-lg btn-block bg-game-accent hover:bg-game-accent-strong"
          disabled={!selectedGifUrl}
          on:click={confirmGifSelection}
          data-testid="audio-overlay-confirm-clip"
        >Use this clip</button>
      </div>
    </div>

  {:else if subPhase === "gif_confirmed"}
    <div class="w-full max-w-sm text-center flex flex-col items-center gap-4" data-testid="audio-overlay-clip-locked">
      <span class="done-badge animate-pop-in" aria-hidden="true"><Icon name="check" size="2rem" /></span>
      <h2 class="display-title">Locked <span class="pop">in!</span></h2>
      {#if confirmedGifUrl}
        <div class="clip-frame w-full max-w-xs"><ClipMedia src={confirmedGifUrl} label="Your pick" /></div>
      {/if}
      <p class="text-sm text-app-muted">Waiting on other players…</p>
      <div class="flex items-center gap-2">
        <span class="chip">{selectionsSubmitted}/{selectionsTotal} picked</span>
        <span class="chip font-mono">{fmt(gifLeft)}</span>
      </div>
      <button type="button" class="btn btn-ghost" on:click={changePick} disabled={gifLeft <= 0} data-testid="audio-overlay-change-clip">
        <Icon name="refresh" size="1.1rem" /> Change pick
      </button>
    </div>

  {:else if subPhase === "cover_ears"}
    <!-- Someone else is recording in secret. -->
    <div class="cover-card w-full max-w-sm animate-pop-in" data-testid="audio-overlay-cover-ears" data-stage={coverStage}>
      <CoverEars size="9rem" />
      {#if coverStage === "prepare"}
        <h2 class="cover-title">Cover your ears soon</h2>
        <p class="cover-sub"><b>{currentRecorderName}</b> next · {Math.ceil(prepareLeft)}</p>
      {:else if coverStage === "done"}
        <h2 class="cover-title">All clear!</h2>
        <p class="cover-sub"><b>{currentRecorderName}</b> finished.</p>
      {:else}
        <h2 class="cover-title">Cover your ears!</h2>
        <p class="cover-sub"><b>{currentRecorderName}</b> is recording</p>
        <span class="cover-chip font-mono">{fmt(turnLeft)}</span>
      {/if}
      {#if turnCount > 0}
        <p class="cover-foot">Dubber {turnNumber} of {turnCount}</p>
      {/if}
      {#if recordingSubmitted}
        <p class="cover-foot">Your dub is in.</p>
      {:else if !micGranted}
        <p class="cover-foot">Watching (no mic)</p>
      {/if}
    </div>

  {:else if subPhase === "recording_prepare"}
    <div class="w-full max-w-sm text-center flex flex-col items-center gap-3" data-testid="audio-overlay-prepare">
      {#if turnCount > 0}<span class="chip chip-accent">Dubber {turnNumber} of {turnCount}</span>{/if}
      <h2 class="display-title">You're <span class="pop">up next</span></h2>
      <p class="secret-note"><Icon name="eye" size="1.25rem" /> Record in secret.</p>
      {#if assignedGifUrl}
        <div class="clip-frame w-full max-w-xs"><ClipMedia src={assignedGifUrl} label={assignedGifLabel} /></div>
      {/if}
      <p class="text-sm text-app-muted">
        {assignedMode === "record_own" ? "Your pick" : `From ${assignedOriginalPicker}`}
      </p>
      <p class="big-count font-mono" aria-live="polite">{Math.ceil(prepareLeft)}</p>
      <span class="chip" class:chip-success={micState === "ready"} data-testid="audio-overlay-mic-state">
        <Icon name="mic" size="1rem" />
        {micState === "ready" ? "Mic ready" : micState === "warming" ? "Opening mic…" : micState === "error" ? "Mic problem" : "Mic off"}
      </span>
      {#if micNeedsTap}
        <button type="button" class="btn btn-warning" on:click={wakeMic} data-testid="audio-overlay-mic-rearm">
          <Icon name="mic" size="1.1rem" /> Tap to turn the mic back on
        </button>
      {/if}
      {#if micError}<p class="form-error" role="alert">{micError}</p>{/if}
    </div>

  {:else if subPhase === "my_recording"}
    <div class="w-full max-w-sm flex flex-col items-center gap-3 text-center" data-testid="audio-overlay-booth">
      <div class="flex items-center justify-between w-full">
        <h2 class="display-title booth-title animate-pop-in">Your <span class="pop">turn!</span></h2>
        <span class="chip font-mono" class:urgent={turnLeft <= 10} data-testid="audio-overlay-turn-timer">{fmt(turnLeft)}</span>
      </div>

      {#if assignedGifUrl}
        <div class="clip-frame w-full" class:rec={isRecording}>
          <ClipMedia src={assignedGifUrl} label={assignedGifLabel} restartKey={clipRestart} />
          {#if isRecording}
            <span class="rec-badge" aria-hidden="true"><span class="rec-dot"></span>REC</span>
          {/if}
          <span class="take-bar" aria-hidden="true">
            <span class="take-fill" style="transform:scaleX({takeFraction.toFixed(3)})"></span>
          </span>
        </div>
      {/if}

      {#if recordingSubmitted}
        <div class="panel w-full p-4 space-y-1" data-testid="audio-overlay-submitted">
          <p class="font-bold text-app-primary">Dub sent!</p>
          <p class="text-sm text-app-muted">Keep it secret!</p>
        </div>
      {:else}
        <LevelMeter read={readMicLevels} bars={14} label="Microphone level" testid="audio-overlay-mic-meter" class="w-full mic-meter" />

        {#if micError}
          <p class="form-error w-full" role="alert">{micError}</p>
        {/if}
        {#if micNeedsTap && !isRecording}
          <button type="button" class="btn btn-warning w-full" on:click={wakeMic} data-testid="audio-overlay-mic-rearm">
            <Icon name="mic" size="1.1rem" /> Tap to turn the mic back on
          </button>
        {/if}

        <div class="rec-wrap">
          <span class="rec-ring" class:on={isRecording} aria-hidden="true"></span>
          <button
            type="button"
            class="btn btn-danger rec-btn"
            class:held={pressing || isRecording}
            aria-pressed={isRecording}
            aria-label={isRecording ? "Recording, let go to stop" : "Hold to record"}
            disabled={recordingSubmitPending || turnLeft <= 0}
            on:pointerdown|preventDefault={pressRecord}
            on:contextmenu={(e) => e.preventDefault()}
            on:keydown={onRecordKey}
            on:keyup={onRecordKeyUp}
            data-testid="audio-overlay-record"
          >
            {#if pressing && !isRecording}
              <span class="spinner !w-8 !h-8 !border-[3px]" aria-hidden="true"></span>
            {:else}
              <Icon name="mic" mono size="3rem" />
            {/if}
          </button>
        </div>
        <p class="text-sm font-semibold text-app-primary" aria-live="polite">
          {#if isRecording}
            Recording — release to stop
          {:else if pressing}
            Opening mic…
          {:else if takeTooShort}
            Too short — hold while talking.
          {:else if hasTake}
            Re-record or send
          {:else}
            Hold to record · up to {Math.round(maxClipDurationMs / 1000)}s
          {/if}
        </p>

        {#if hasTake}
          <div class="w-full grid grid-cols-2 gap-2 animate-rise-in" data-testid="audio-overlay-take">
            <button type="button" class="btn btn-secondary" on:click={previewPlaying ? stopPreview : playPreview} data-testid="audio-overlay-preview">
              <Icon name={previewPlaying ? "close" : "speaker"} size="1.2rem" /> {previewPlaying ? "Stop" : "Play it back"}
            </button>
            <button
              type="button"
              class="btn btn-success"
              on:click={submitRecording}
              disabled={recordingSubmitPending || !audioBase64}
              data-testid="audio-overlay-submit"
            >{recordingSubmitPending ? "Sending…" : "Send dub"}</button>
          </div>
          {#if takeRestored}
            <p class="text-xs text-app-muted w-full" data-testid="audio-overlay-take-restored">Take restored — send or re-record.</p>
          {/if}
          {#if recordingError}
            <p class="form-error w-full" role="alert">{recordingError}</p>
          {/if}
        {:else}
          <p class="text-xs text-app-faint">Clip restarts when you press.</p>
        {/if}
      {/if}
    </div>

  {:else if subPhase === "playback"}
    <div class="w-full max-w-sm text-center flex flex-col items-center gap-3" data-testid="audio-overlay-playback">
      {#if tvConnected}
        <div class="panel w-full p-6 flex flex-col items-center gap-3">
          <Icon name="tv" size="2.5rem" />
          <span class="chip">Eyes on the TV</span>
          <h2 class="display-title">Dub <span class="pop">#{playbackEntryNumber}</span></h2>
          {#if playbackEntryCount > 0}<p class="text-app-muted -mt-2">of {playbackEntryCount}</p>{/if}
          {#if playbackMine}
            <p class="chip chip-accent animate-pop-in" data-testid="audio-overlay-playback-mine">Your dub is up!</p>
          {/if}
        </div>
      {:else}
        <span class="chip"><Icon name="speaker" size="1.1rem" /> Now playing</span>
        <h2 class="display-title">Dub <span class="pop">#{playbackEntryNumber}</span></h2>
        {#if playbackEntryCount > 0}<p class="text-app-muted -mt-2">of {playbackEntryCount}</p>{/if}
        {#if playbackGifUrl}
          <div class="clip-frame w-full max-w-xs"><ClipMedia src={playbackGifUrl} label={playbackGifLabel} /></div>
        {/if}
        {#if playbackMine}
          <p class="chip chip-accent" data-testid="audio-overlay-playback-mine">Your dub is up!</p>
        {/if}
      {/if}
    </div>

  {:else if subPhase === "voting"}
    <div class="w-full max-w-sm flex flex-col gap-3 min-h-0 self-stretch mx-auto" data-testid="audio-overlay-vote">
      <div class="text-center">
        <h2 class="display-title">Best <span class="pop">dub?</span></h2>
        <div class="mt-2 flex items-center justify-center gap-2">
          <span class="chip font-mono" class:urgent={votingLeft <= 5}>{fmt(votingLeft)}</span>
          <span class="chip">{votesIn}/{totalVoters} voted</span>
        </div>
      </div>

      {#if !canVote}
        <div class="panel p-4 text-center space-y-1" data-testid="audio-overlay-vote-spectator">
          <p class="font-bold text-app-primary">Spectating vote</p>
          <p class="text-sm text-app-muted">Dubbers only — enjoy the replays.</p>
        </div>
      {:else if voteConfirmed}
        <div class="panel p-4 text-center flex items-center justify-center gap-3" data-testid="audio-overlay-voted">
          <span class="done-badge small animate-pop-in" aria-hidden="true"><Icon name="check" size="1.25rem" /></span>
          <p class="font-bold text-app-primary">Voted for Dub #{myVoteNumber}</p>
        </div>
      {:else}
        <p class="text-sm text-app-muted text-center">Tap the funniest dub</p>
        {#if voteNotice}<p class="form-error" role="alert">{voteNotice}</p>{/if}
      {/if}

      <div class="clip-grid-scroll overflow-y-auto max-h-[58vh] pb-1">
        <div class="grid grid-cols-2 gap-2 items-start">
          {#each voteEntries as entry (entry.entryNumber)}
            {@const mine = entry.playerId === me?.id}
            {@const chosen = myVoteNumber === entry.entryNumber}
            <button
              type="button"
              class="vote-card"
              class:on-tv={nowOnTv === entry.entryNumber}
              class:chosen
              class:mine
              aria-pressed={chosen}
              aria-label={mine ? `Dub ${entry.entryNumber}, yours` : `Vote for dub ${entry.entryNumber}`}
              disabled={mine || !canVote || voteConfirmed || myVoteNumber !== null}
              on:click={() => castVote(entry)}
              data-testid="audio-overlay-vote-{entry.entryNumber}"
            >
              <span class="tile-media"><ClipMedia src={entry.gifUrl} label={entry.gifLabel} lazy /></span>
              <span class="vote-num">#{entry.entryNumber}</span>
              {#if nowOnTv === entry.entryNumber}
                <span class="on-tv-badge"><span class="live-dot"></span>On TV</span>
              {/if}
              {#if mine}
                <span class="mine-label">Yours</span>
              {/if}
              {#if chosen}
                <span class="tile-check animate-pop-in" aria-hidden="true"><Icon name="check" size="1.1rem" /></span>
              {/if}
            </button>
          {/each}
        </div>
      </div>
      {#if myVoteEntryNumber !== null && canVote && !voteConfirmed}
        <p class="text-xs text-app-faint text-center">Can't vote for yours (#{myVoteEntryNumber})</p>
      {/if}
    </div>

  {:else if subPhase === "results"}
    {#if iWon}<Confetti />{/if}
    <div class="w-full max-w-sm text-center flex flex-col items-center gap-4" data-testid="audio-overlay-results">
      {#if roundLabel}<span class="chip chip-accent" data-testid="audio-overlay-round">{roundLabel}</span>{/if}
      <h2 class="display-title">The <span class="pop">winner</span></h2>
      {#if results}
        {#if winnerEntry}
          <div class="winner-card w-full animate-pop-in" data-testid="audio-overlay-winner">
            <span class="crown-drop" aria-hidden="true"><Icon name="crown" size="2.25rem" /></span>
            <p class="text-xs uppercase tracking-widest text-app-muted">Best dub{winnerEntry.entryNumber ? ` · #${winnerEntry.entryNumber}` : ""}</p>
            <p class="text-2xl font-black text-app-primary truncate">{iWon ? "You!" : winnerEntry.playerName}</p>
            <p class="text-sm text-app-secondary">{winnerEntry.voteCount} vote{winnerEntry.voteCount === 1 ? "" : "s"}</p>
          </div>
        {:else}
          <p class="text-app-muted">No winner this time.</p>
        {/if}
        <div class="panel w-full p-4" data-testid="audio-overlay-my-score">
          <p class="text-xs text-app-muted uppercase tracking-widest mb-1">{multiRound ? "This round" : "Your score"}</p>
          <p class="text-3xl font-black {myScore > 0 ? 'text-game-accent' : 'text-app-faint'}">+{myScore}</p>
          {#if myEntry}
            <p class="text-xs text-app-muted mt-1">
              {myEntry.entryNumber ? `Dub #${myEntry.entryNumber} · ` : ""}{myEntry.voteCount} vote{myEntry.voteCount !== 1 ? "s" : ""}
            </p>
          {/if}
          {#if multiRound && myStanding}
            <p class="total-line animate-rise-in" data-testid="audio-overlay-my-total">
              Total <b>{myStanding.total}</b> · {ordinal(myStanding.rank)} of {results.standings?.length ?? 0}
            </p>
          {/if}
        </div>
        {#if practiceRound}
          <p class="text-sm text-app-faint">Practice — no points.</p>
        {:else if multiRound && !results.finalRound}
          <p class="text-sm text-app-faint" data-testid="audio-overlay-next-round">Next: Round {roundNumber + 1} of {totalRounds}</p>
        {:else if multiRound}
          <p class="text-sm text-app-faint">Final standings next…</p>
        {:else if tvConnected}
          <p class="text-sm text-app-faint">Full results on TV</p>
        {/if}
      {/if}
    </div>

  {:else if subPhase === "final"}
    {#if iAmChampion}<Confetti />{/if}
    <div class="w-full max-w-sm text-center flex flex-col items-center gap-4" data-testid="audio-overlay-final">
      <span class="chip chip-accent">After {totalRounds} rounds</span>
      <h2 class="display-title">Final <span class="pop">standings</span></h2>
      {#if finalStandings}
        <div class="winner-card w-full animate-pop-in" data-testid="audio-overlay-champion">
          <span class="crown-drop" aria-hidden="true"><Icon name="trophy" size="2.25rem" /></span>
          <p class="text-xs uppercase tracking-widest text-app-muted">{championNames.length > 1 ? "Joint champions" : "Champion"}</p>
          <p class="text-2xl font-black text-app-primary break-words">
            {#if iAmChampion}You!{#if championNames.length > 1}<span class="text-base font-bold text-app-secondary"> (tied)</span>{/if}{:else}{championNames.join(" & ") || "Nobody this time"}{/if}
          </p>
        </div>
        {#if myFinal}
          <div class="panel w-full p-4" data-testid="audio-overlay-final-score">
            <p class="text-xs text-app-muted uppercase tracking-widest mb-1">Your game</p>
            <p class="text-3xl font-black {myFinal.total > 0 ? 'text-game-accent' : 'text-app-faint'}">{myFinal.total}</p>
            <p class="text-xs text-app-muted mt-1">
              {ordinal(myFinal.rank)} of {finalStandings.standings.length} · {myFinal.roundsWon} round{myFinal.roundsWon === 1 ? "" : "s"} won
            </p>
          </div>
        {/if}
        {#if !tvConnected}
          <ol class="w-full space-y-1.5 text-left" data-testid="audio-overlay-round-winners">
            {#each finalStandings.history as entry, i (entry.round)}
              <li class="round-row animate-rise-in" style="animation-delay:{200 + i * 80}ms">
                <span class="round-num font-mono">R{entry.round}</span>
                <CategoryBadge icon={entry.category.icon} size="1.6rem" />
                <span class="min-w-0 flex-1 truncate font-semibold text-app-primary">
                  {entry.winnerNames.length > 0 ? entry.winnerNames.join(" & ") : "No votes"}
                </span>
                {#if entry.winnerIds.includes(me?.id ?? "")}<Icon name="crown" size="1.1rem" />{/if}
                <span class="text-xs text-app-muted whitespace-nowrap">{entry.votes} vote{entry.votes === 1 ? "" : "s"}</span>
              </li>
            {/each}
          </ol>
        {/if}
      {/if}
    </div>
  {/if}
</div>

<style>
  .ao { min-height: 0; }
  .big-count {
    font-size: 3.5rem;
    font-weight: 900;
    line-height: 1;
    color: var(--text-primary);
  }
  .chip.urgent { color: #ffffff; background-color: #dc2626; border-color: #dc2626; }

  /* Category buttons */
  .cat-btn {
    display: flex;
    align-items: center;
    gap: 0.85rem;
    width: 100%;
    min-height: 3.75rem;
    padding: 0.6rem 0.85rem;
    border-radius: 1rem;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    transition: transform 90ms ease, border-color 150ms ease;
  }
  .cat-btn:active:not(:disabled) { transform: scale(0.97); border-color: var(--game-accent); }
  .cat-btn.played { opacity: 0.5; cursor: not-allowed; }
  .played-tag {
    flex-shrink: 0;
    padding: 0.15rem 0.55rem;
    border-radius: 9999px;
    font-size: 0.7rem;
    font-weight: 800;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--text-muted);
    background: var(--bg-surface-dim);
  }
  .wait-badge { display: inline-grid; place-items: center; }
  .wait-badge.played { opacity: 0.35; filter: grayscale(1); }
  .clip-tile.taken { opacity: 0.5; cursor: not-allowed; }
  .taken-badge {
    position: absolute;
    top: 0.35rem;
    right: 0.35rem;
    padding: 0.15rem 0.55rem;
    border-radius: 9999px;
    font-size: 0.7rem;
    font-weight: 800;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #ffffff;
    background: rgba(20, 12, 40, 0.82);
  }
  .total-line {
    margin-top: 0.5rem;
    padding-top: 0.5rem;
    border-top: 1px solid var(--border-default);
    font-size: 0.9rem;
    color: var(--text-secondary);
  }
  .total-line b { color: var(--text-primary); font-weight: 900; }
  .round-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 2.75rem;
    padding: 0.4rem 0.75rem;
    border-radius: 0.85rem;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .round-num { font-weight: 800; color: var(--text-muted); }
  .cat-btn:focus-visible { outline: 2px solid var(--game-accent); outline-offset: 2px; }

  /* Clip frames and tiles */
  .clip-grid-scroll {
    -webkit-overflow-scrolling: touch;
  }
  .clip-frame {
    position: relative;
    flex-shrink: 0;
    width: 100%;
    border-radius: 1rem;
    overflow: hidden;
    border: 2px solid var(--border-default);
    background: #1c1530;
  }
  .clip-frame::before {
    content: "";
    display: block;
    padding-top: 62.5%; /* 16:10 — uncompressible in flex columns on iOS WebKit */
  }
  .clip-frame > :global(.clip-media) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .clip-frame.rec { border-color: #ef4444; }
  .clip-tile,
  .vote-card {
    position: relative;
    display: block;
    width: 100%;
    padding: 0;
    border-radius: 0.9rem;
    overflow: hidden;
    background: var(--bg-surface-alt);
    border: 2px solid var(--border-default);
    text-align: left;
    transition: transform 90ms ease, border-color 150ms ease, opacity 200ms ease;
  }
  .clip-tile:active:not(:disabled),
  .vote-card:active:not(:disabled) { transform: scale(0.96); }
  .clip-tile:focus-visible,
  .vote-card:focus-visible { outline: 2px solid var(--game-accent); outline-offset: 2px; }
  .clip-tile.picked,
  .vote-card.chosen { border-color: var(--game-accent); box-shadow: 0 0 0 2px var(--game-accent); }
  .tile-media {
    display: block;
    position: relative;
    width: 100%;
    overflow: hidden;
    background: #1c1530;
  }
  .tile-media::before {
    content: "";
    display: block;
    padding-top: 62.5%; /* 16:10 — immune to Safari/WebKit button flex/aspect-ratio collapse */
  }
  .tile-media > :global(.clip-media) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .tile-label {
    display: block;
    padding: 0.3rem 0.5rem 0.4rem;
    font-size: 0.75rem;
    line-height: 1.2;
    color: var(--text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .searching { opacity: 0.55; }
  .tile-check {
    position: absolute;
    top: 0.35rem;
    right: 0.35rem;
    display: grid;
    place-items: center;
    width: 1.9rem;
    height: 1.9rem;
    border-radius: 9999px;
    background: #ffffff;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  }
  .done-badge {
    display: grid;
    place-items: center;
    width: 3.5rem;
    height: 3.5rem;
    border-radius: 9999px;
    background: color-mix(in srgb, #22c55e 22%, var(--bg-surface));
    box-shadow: inset 0 0 0 2px #22c55e;
  }
  .done-badge.small { width: 2.25rem; height: 2.25rem; }

  /* Vote cards */
  .vote-card { min-height: 44px; }
  .vote-card:disabled { cursor: default; }
  .vote-card.mine { opacity: 0.55; }
  .vote-card.on-tv { border-color: var(--pop-pink); }
  .vote-num {
    position: absolute;
    left: 0.35rem;
    bottom: 0.35rem;
    padding: 0.1rem 0.55rem;
    border-radius: 0.6rem;
    font-family: var(--font-display);
    font-size: 1.6rem;
    line-height: 1.1;
    color: #ffffff;
    background: rgba(20, 12, 40, 0.78);
  }
  .on-tv-badge,
  .mine-label {
    position: absolute;
    top: 0.35rem;
    left: 0.35rem;
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.15rem 0.5rem;
    border-radius: 9999px;
    font-size: 0.7rem;
    font-weight: 800;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: #ffffff;
    background: rgba(20, 12, 40, 0.78);
  }
  .live-dot {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 9999px;
    background: var(--pop-pink);
    animation: live 1s ease-in-out infinite;
  }
  @keyframes live { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }

  /* Cover your ears */
  .cover-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    padding: 1.75rem 1.25rem;
    border-radius: var(--radius-lg, 26px);
    text-align: center;
    color: #ffffff;
    background-image: radial-gradient(120% 90% at 0% 0%, rgba(255, 255, 255, 0.16), rgba(255, 255, 255, 0) 55%), var(--tile-pop-gradient);
    box-shadow: 0 24px 50px -26px rgba(60, 20, 120, 0.8);
  }
  .cover-title {
    font-family: var(--font-display);
    font-size: clamp(2.2rem, 10vw, 3rem);
    line-height: 0.95;
    letter-spacing: 0.03em;
  }
  .cover-sub { font-size: 1.05rem; }
  .cover-chip {
    padding: 0.25rem 0.85rem;
    border-radius: 9999px;
    font-weight: 800;
    background: rgba(255, 255, 255, 0.2);
  }
  .cover-foot { font-size: 0.85rem; opacity: 0.9; }

  .secret-note {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.6rem 0.85rem;
    border-radius: 0.9rem;
    font-size: 0.9rem;
    text-align: left;
    color: var(--text-primary);
    background: color-mix(in srgb, var(--game-accent) 14%, var(--bg-surface-alt));
    border: 1px solid color-mix(in srgb, var(--game-accent) 40%, transparent);
  }

  /* Recording booth */
  .booth-title { font-size: clamp(2rem, 9vw, 2.6rem); }
  .rec-badge {
    position: absolute;
    top: 0.45rem;
    left: 0.45rem;
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.15rem 0.55rem;
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 900;
    letter-spacing: 0.08em;
    color: #ffffff;
    background: #dc2626;
  }
  .rec-dot {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 9999px;
    background: #ffffff;
    animation: live 0.9s ease-in-out infinite;
  }
  .take-bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 0.3rem;
    background: rgba(0, 0, 0, 0.35);
  }
  .take-fill {
    display: block;
    width: 100%;
    height: 100%;
    background: #ef4444;
    transform-origin: left center;
    transition: transform 100ms linear;
  }
  :global(.mic-meter) { --meter-height: 2.5rem; --meter-color: #ef4444; }

  .rec-wrap {
    position: relative;
    display: grid;
    place-items: center;
    width: 8rem;
    height: 8rem;
    margin-top: 0.25rem;
  }
  .rec-btn {
    position: relative;
    width: 8rem;
    height: 8rem;
    padding: 0;
    border-radius: 9999px;
    touch-action: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
    transition: transform 120ms ease;
  }
  .rec-btn.held { transform: scale(0.94); }
  .rec-ring {
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    border: 4px solid #ef4444;
    opacity: 0;
    transform: scale(1);
    transition: transform 400ms ease-out, opacity 300ms ease;
    pointer-events: none;
  }
  .rec-ring.on {
    opacity: 0.6;
    transform: scale(1.25);
    animation: ring 1.2s ease-out infinite;
  }
  @keyframes ring {
    0% { transform: scale(1.05); opacity: 0.7; }
    100% { transform: scale(1.3); opacity: 0; }
  }

  /* Results */
  .winner-card {
    position: relative;
    padding: 1.6rem 1rem 1rem;
    border-radius: 1.25rem;
    background: color-mix(in srgb, var(--pop-yellow) 18%, var(--bg-surface));
    border: 2px solid var(--pop-yellow);
  }
  .crown-drop {
    position: absolute;
    top: -1.3rem;
    left: 50%;
    margin-left: -1.125rem;
    animation: crown-drop 500ms 200ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes crown-drop {
    from { opacity: 0; transform: translateY(-20px); }
    to { opacity: 1; transform: translateY(0); }
  }

  @media (prefers-reduced-motion: reduce) {
    .rec-ring.on { animation: none; opacity: 0; }
    .crown-drop { animation: none; }
  }
</style>
