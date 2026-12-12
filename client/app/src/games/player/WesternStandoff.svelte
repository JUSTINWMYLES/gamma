<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { markMotionPermissionGranted } from "../../lib/permissions";
  import { watchMediaResume, type MediaResumeWatcher } from "../../lib/mediaResume";
  import { errorHaptic, impactHaptic, selectionHaptic, successHaptic, vibrate, warningHaptic } from "../../lib/haptics";
  import { requestRoundState } from "../roundStateSync";
  import RevolverModel from "../../components/RevolverModel.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import WesternStandoffGrip from "../shared/WesternStandoffGrip.svelte";
  import WesternStandoffPick from "../shared/WesternStandoffPick.svelte";
  import {
    FALSE_START_HOLD_MS,
    MIN_TURN_DELTA_DEG,
    facingHeadingDeg,
    isCalibrationPose,
    isFalseStartPose,
    isPhoneRaised,
    validateShotPose,
  } from "../shared/westernStandoffPose";
  import type { OrientationSnapshot } from "../shared/westernStandoffPose";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  type SubPhase =
    | "intro"
    | "waiting"
    | "preview"
    | "calibrating"
    | "countdown"
    | "foul"
    | "draw"
    | "between_duels"
    | "resolved"
    | "eliminated"
    | "champion"
    | "tournament_over"
    | "skipped";

  type Unsubscribe = () => void;
  type PickSide = 0 | 1 | 2;
  /** How this phone's "Who wins?" pick went in the last duel. */
  type PickOutcome = "" | "right" | "wrong" | "none" | "void";
  interface PicksMessage { matchId?: string; side1?: string[]; side2?: string[]; locked?: boolean; bonus?: number }
  interface PickVerdict { settled?: boolean; correctIds?: string[]; wrongIds?: string[]; bonus?: number }

  /** No valid orientation event this long after listening → offer the no-motion lock-in. */
  const SENSOR_GRACE_MS = 1_500;
  /** The server's full draw window; a resync with less than this is a late join. */
  const LIVE_DUEL_MS = 12_000;
  const REASON_LABEL: Record<string, string> = {
    shot: "Clean shot",
    timeout: "Out of time",
    disconnect: "Rival left",
    foul: "Two false starts",
  };

  function reasonLabel(reason: string, foulIds: string[]): string {
    if (reason === "foul" && foulIds.length >= 2) return "False starts · tiebreak";
    return REASON_LABEL[reason] ?? reason;
  }

  let subPhase: SubPhase = "intro";
  let bracketRound = 0;
  let totalPlayers = 0;
  let totalBracketRounds = 0;
  let isPractice = false;
  let isInMatch = false;
  let opponentId = "";
  let opponentName = "";
  let duelNames = "";
  let calibrationReady = false;
  let readyCount = 0;
  let totalReady = 2;
  let countdownValue = 0;
  let steady = false;
  let timeRemaining = 0;
  let reactionMs = 0;
  let resultText = "";
  let resultReason = "";
  let wonLastDuel = false;
  let invalidMessage = "";
  let invalidReason = "";
  /** Bumped on every rejection so the shake animation restarts. */
  let invalidKey = 0;
  let championName = "";
  let runnerUpName = "";
  let runnerUpId = "";
  let championBonus = 0;
  let runnerUpBonus = 0;
  let latestOrientation: OrientationSnapshot = { alpha: 0, beta: 0, gamma: 0 };
  let pendingOrientation: OrientationSnapshot | null = null;
  let orientationFrame = 0;
  let orientationSeen = false;
  let sensorMissing = false;
  let sensorWatchdog: ReturnType<typeof setTimeout> | null = null;
  let motionDenied = false;
  let eliminatedLocally = false;
  let showCalibrationDebug = false;
  let motionListenerAttached = false;
  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let previewTimer: ReturnType<typeof setInterval> | null = null;
  let drawAudio: HTMLAudioElement | null = null;
  let audioPrimed = false;
  let calibrationBaseline: OrientationSnapshot | null = null;
  /** G44-1: locked in without a motion sensor — FIRE unlocks after a handicap. */
  let noMotionMode = false;
  let handicapMs = 0;
  let drawStartedAt = 0;
  let handicapRemainingMs = 0;
  let handicapInterval: ReturnType<typeof setInterval> | null = null;
  /** Bumped on each fresh draw: restarts the red flash and FIRE's pop-in. */
  let drawKey = 0;
  /** Bumped on each FIRE tap: the button's muzzle flash. */
  let shotKey = 0;
  // ── "Who wins?" (spectators) ──
  let duelP1Id = "";
  let duelP2Id = "";
  let duelP1Name = "";
  let duelP2Name = "";
  let pickSide1: string[] = [];
  let pickSide2: string[] = [];
  let picksLocked = false;
  let pickBonus = 0;
  /** Tapped but not yet echoed by the server's split. */
  let pendingPick: PickSide = 0;
  let pickOutcome: PickOutcome = "";
  let pickOutcomeBonus = 0;
  // ── False starts (duelists) ──
  let strikes: Record<string, number> = {};
  let strikesToLose = 2;
  let steadyRestart = 0;
  let falseStartOffenders: string[] = [];
  let falseStartDouble = false;
  /** Bumped on each "False start!" so its shake restarts. */
  let falseStartKey = 0;
  let falseStartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Sent this early turn already (cleared when the player faces away again). */
  let falseStartReported = false;
  let resultFoulIds: string[] = [];
  let reducedMotion = false;
  let unsubs: Unsubscribe[] = [];

  $: myId = me?.id ?? "";
  $: livePose = !noMotionMode && calibrationBaseline && orientationSeen
    ? validateShotPose(calibrationBaseline, latestOrientation)
    : null;
  $: liveTurnDeg = livePose?.turnDeg ?? null;
  $: turnedAround = livePose?.turnedAround ?? false;
  $: phoneRaised = orientationSeen && isPhoneRaised(latestOrientation);
  $: drawReady = livePose?.valid ?? false;
  $: canCalibrateWithMotion = orientationSeen && isCalibrationPose(latestOrientation);
  $: turnPercent = liveTurnDeg === null ? 0 : Math.min(100, (liveTurnDeg / 180) * 100);
  $: targetPercent = (MIN_TURN_DELTA_DEG / 180) * 100;
  /** Turned toward the rival before the draw: warn at once… */
  $: turnedEarly = (subPhase === "countdown" || subPhase === "foul") && isInMatch && turnedAround;
  /** …and in a pose that could fire, held FALSE_START_HOLD_MS, it's a false start (the server rules). */
  $: earlyFiringPose = subPhase === "countdown" && isInMatch && !noMotionMode && !!calibrationBaseline && orientationSeen
    && isFalseStartPose(calibrationBaseline, latestOrientation);
  $: watchFalseStart(earlyFiringPose);
  $: myStrikes = strikes[myId] ?? 0;
  $: rivalStrikes = opponentId ? strikes[opponentId] ?? 0 : 0;
  $: falseStartWho = falseStartDouble ? "both" : falseStartOffenders.includes(myId) ? "me" : "rival";
  $: falseStartNames = falseStartOffenders.map((id) => state.players.get(id)?.name ?? "A duelist").join(" & ");
  $: showRevolver = subPhase === "intro" || subPhase === "waiting" || subPhase === "between_duels" || (subPhase === "preview" && isInMatch);
  $: inDuelControls = isInMatch && (subPhase === "calibrating" || subPhase === "countdown" || subPhase === "foul" || subPhase === "draw");
  /** Spectators: the "Who wins?" view from the preview to the draw. */
  $: spectating = !isInMatch && !!duelP1Id && (subPhase === "preview" || subPhase === "calibrating" || subPhase === "countdown" || subPhase === "foul" || subPhase === "draw");
  $: serverPick = (pickSide1.includes(myId) ? 1 : pickSide2.includes(myId) ? 2 : 0) as PickSide;
  $: myPick = picksLocked ? serverPick : pendingPick || serverPick;
  $: canPick = spectating && !picksLocked && !!me && (subPhase === "preview" || subPhase === "calibrating" || (subPhase === "countdown" && !steady));
  $: spectateEyebrow = subPhase === "preview"
    ? isPractice ? "Practice duel" : "Up next"
    : subPhase === "calibrating"
      ? "Duelists locking in"
      : subPhase === "countdown"
        ? steady ? "Hold it…" : "Three paces"
        : subPhase === "foul"
          ? "Called off"
          : "Watch the TV";
  $: foulCopy = falseStartWho === "both"
    ? "You both turned before the draw. No strike this time: face away again."
    : falseStartWho === "me"
      ? myStrikes >= strikesToLose - 1
        ? "You turned before the draw. One more and you lose this duel."
        : "You turned before the draw."
      : `${falseStartNames} turned before the draw. Stay facing away: Steady… restarts.`;
  $: duelP1 = duelP1Id ? state.players.get(duelP1Id) : undefined;
  $: duelP2 = duelP2Id ? state.players.get(duelP2Id) : undefined;
  $: canPromptMotion = motionPermissionRequesters().length > 0;
  $: opponent = opponentId ? state.players.get(opponentId) : undefined;

  /** My bye in the bracket's current round (the server already banked its points). */
  function hasByeThisRound(roomState: RoomState, playerId: string): boolean {
    const bracket = roomState.bracket;
    const round = bracket?.rounds?.[bracket.currentRound];
    if (!round || !playerId) return false;
    for (const heat of round.heats) {
      if (heat.playerIds.length === 1 && heat.playerIds[0] === playerId) return true;
    }
    return false;
  }
  $: myBye = hasByeThisRound(state, myId);

  $: roundLabel = isPractice
    ? "Practice duel"
    : bracketRound > 0
      ? totalBracketRounds > 0 && bracketRound >= totalBracketRounds
        ? "The final"
        : `Round ${bracketRound}${totalBracketRounds > 0 ? ` of ${totalBracketRounds}` : ""}`
      : "Tournament";

  type PermissionRequester = { requestPermission?: () => Promise<string> };

  /** iOS Safari gates motion behind `requestPermission()` (called from a tap). */
  function motionPermissionRequesters(): Array<() => Promise<string>> {
    const requesters: Array<() => Promise<string>> = [];
    if (typeof window === "undefined") return requesters;
    const owners: unknown[] = [
      typeof DeviceMotionEvent !== "undefined" ? DeviceMotionEvent : null,
      typeof DeviceOrientationEvent !== "undefined" ? DeviceOrientationEvent : null,
    ];
    for (const owner of owners) {
      const requester = owner as PermissionRequester | null;
      const request = requester?.requestPermission;
      if (requester && typeof request === "function") requesters.push(() => request.call(requester));
    }
    return requesters;
  }

  function clearCountdown() {
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  }

  function clearHandicapTimer() {
    if (handicapInterval) {
      clearInterval(handicapInterval);
      handicapInterval = null;
    }
  }

  function clearFalseStartTimer() {
    if (falseStartTimer) {
      clearTimeout(falseStartTimer);
      falseStartTimer = null;
    }
  }

  /**
   * Server-enforced false start: once the player has been turned round (in a
   * pose that could fire) for FALSE_START_HOLD_MS before the draw, report it
   * with the current reading. The server re-checks the pose and rules.
   */
  function watchFalseStart(turned: boolean) {
    if (!turned) {
      clearFalseStartTimer();
      falseStartReported = false;
      return;
    }
    if (falseStartReported || falseStartTimer) return;
    falseStartTimer = setTimeout(() => {
      falseStartTimer = null;
      const baseline = calibrationBaseline;
      if (subPhase !== "countdown" || !isInMatch || noMotionMode || !baseline || falseStartReported) return;
      const pose = currentOrientation();
      if (!isFalseStartPose(baseline, pose)) return;
      falseStartReported = true;
      room.send("game_input", { action: "standoff_false_start", ...pose });
    }, FALSE_START_HOLD_MS);
  }

  function clearTimers() {
    clearCountdown();
    clearHandicapTimer();
    clearFalseStartTimer();
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
    if (previewTimer) {
      clearInterval(previewTimer);
      previewTimer = null;
    }
  }

  function stopAudio() {
    if (drawAudio) {
      drawAudio.pause();
      drawAudio.currentTime = 0;
    }
  }

  /**
   * iOS only lets audio play after a user gesture: play the whip-crack muted
   * once inside a tap so the draw can play it later from a socket message.
   */
  function primeDrawAudio() {
    const audio = drawAudio;
    if (!audio || audioPrimed) return;
    audioPrimed = true;
    audio.muted = true;
    const started = audio.play();
    const restore = () => {
      audio.pause();
      audio.currentTime = 0;
      audio.muted = false;
    };
    if (started && typeof started.then === "function") {
      started.then(restore).catch(() => {
        audio.muted = false;
        audioPrimed = false;
      });
    } else {
      restore();
    }
  }

  function resetDuelState() {
    calibrationReady = false;
    calibrationBaseline = null;
    noMotionMode = false;
    handicapMs = 0;
    handicapRemainingMs = 0;
    readyCount = 0;
    totalReady = 2;
    reactionMs = 0;
    resultReason = "";
    resultText = "";
    invalidMessage = "";
    invalidReason = "";
    steady = false;
    strikes = {};
    steadyRestart = 0;
    falseStartOffenders = [];
    falseStartDouble = false;
    falseStartReported = false;
    resultFoulIds = [];
    clearFalseStartTimer();
    detachMotionListener();
    stopAudio();
  }

  function resetPicks() {
    pickSide1 = [];
    pickSide2 = [];
    picksLocked = false;
    pickBonus = 0;
    pendingPick = 0;
    pickOutcome = "";
    pickOutcomeBonus = 0;
  }

  function startPreviewTimer(durationMs: number) {
    if (previewTimer) clearInterval(previewTimer);
    const endsAt = Date.now() + durationMs;
    timeRemaining = durationMs / 1000;
    previewTimer = setInterval(() => {
      const remaining = Math.max(0, endsAt - Date.now());
      timeRemaining = remaining / 1000;
      if (remaining <= 0 && previewTimer) {
        clearInterval(previewTimer);
        previewTimer = null;
      }
    }, 100);
  }

  function startDrawTimer(durationMs: number) {
    if (timerInterval) clearInterval(timerInterval);
    const endsAt = Date.now() + durationMs;
    timeRemaining = durationMs / 1000;
    timerInterval = setInterval(() => {
      const remaining = Math.max(0, endsAt - Date.now());
      timeRemaining = remaining / 1000;
      if (remaining <= 0 && timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
    }, 100);
  }

  function maybePlay(audio: HTMLAudioElement | null) {
    if (!audio) return;
    audio.currentTime = 0;
    audio.play().catch(() => {});
  }

  // ── Motion sensor ─────────────────────────────────────────────────────────
  // Listen from the duel preview on, so the sensor is awake (and a missing
  // one is detected) before the calibrate step. Events with null axes
  // (desktop, accelerometer-only phones) don't count as a reading.

  function armSensorWatchdog() {
    if (sensorWatchdog) clearTimeout(sensorWatchdog);
    sensorMissing = false;
    sensorWatchdog = setTimeout(() => {
      sensorWatchdog = null;
      if (!orientationSeen) sensorMissing = true;
    }, SENSOR_GRACE_MS);
  }

  function attachMotionListener() {
    if (motionListenerAttached || !isInMatch || typeof window === "undefined") return;
    window.addEventListener("deviceorientation", onDeviceOrientation);
    motionListenerAttached = true;
    if (!orientationSeen) armSensorWatchdog();
  }

  function detachMotionListener() {
    if (sensorWatchdog) {
      clearTimeout(sensorWatchdog);
      sensorWatchdog = null;
    }
    if (orientationFrame) {
      cancelAnimationFrame(orientationFrame);
      orientationFrame = 0;
    }
    pendingOrientation = null;
    orientationSeen = false;
    sensorMissing = false;
    if (!motionListenerAttached) return;
    window.removeEventListener("deviceorientation", onDeviceOrientation);
    motionListenerAttached = false;
  }

  function commitOrientation() {
    orientationFrame = 0;
    if (!pendingOrientation) return;
    latestOrientation = pendingOrientation;
    pendingOrientation = null;
  }

  function onDeviceOrientation(event: DeviceOrientationEvent) {
    if (event.alpha === null || event.beta === null || event.gamma === null) return;
    // Keep the freshest reading for a shot; repaint at most once a frame.
    pendingOrientation = { alpha: event.alpha, beta: event.beta, gamma: event.gamma };
    if (!orientationSeen) {
      orientationSeen = true;
      sensorMissing = false;
      commitOrientation();
      return;
    }
    if (!orientationFrame) orientationFrame = requestAnimationFrame(commitOrientation);
  }

  /** The newest reading, even if the screen hasn't repainted with it yet. */
  function currentOrientation(): OrientationSnapshot {
    return pendingOrientation ?? latestOrientation;
  }

  /**
   * Back from the background (lib/mediaResume.ts): listen afresh and re-arm
   * the sensor watchdog, so a sensor that stays quiet offers the motion
   * button instead of judging the duel on a stale reading.
   */
  let media: MediaResumeWatcher | null = null;
  function onPageResume() {
    if (!motionListenerAttached || !isInMatch) return;
    detachMotionListener();
    attachMotionListener();
  }

  /** iPhone: ask for motion access from this tap, then listen again. */
  async function enableMotion() {
    primeDrawAudio();
    const requesters = motionPermissionRequesters();
    // Ask even if this session was marked granted: Safari resolves at once
    // when it still holds the grant, and re-prompts when a reload dropped it.
    if (requesters.length > 0) {
      // Start every request inside the tap before awaiting (Safari drops the
      // gesture after the first await).
      const pending = requesters.map((request) => {
        try {
          return request();
        } catch {
          return Promise.resolve("denied");
        }
      });
      const results = await Promise.all(pending.map((p) => p.catch(() => "denied")));
      if (results.some((result) => result !== "granted")) {
        motionDenied = true;
        return;
      }
      markMotionPermissionGranted();
    }
    motionDenied = false;
    detachMotionListener();
    attachMotionListener();
  }

  // ── Server messages ───────────────────────────────────────────────────────

  function setWaitingState(message = "") {
    subPhase = "waiting";
    isInMatch = false;
    resultText = message;
    clearTimers();
  }

  function handleBracketInit(data: { totalPlayers: number; totalRounds: number }) {
    resetDuelState();
    totalPlayers = data.totalPlayers;
    totalBracketRounds = data.totalRounds;
    bracketRound = 0;
    championName = "";
    runnerUpId = "";
    runnerUpName = "";
    eliminatedLocally = false;
    setWaitingState("");
  }

  function handlePreview(data: {
    matchId: string;
    player1Id: string;
    player1Name: string;
    player2Id: string;
    player2Name: string;
    bracketRound: number;
    previewMs: number;
    isPractice: boolean;
  }) {
    clearTimers();
    resetDuelState();
    bracketRound = data.bracketRound;
    isPractice = data.isPractice;
    championName = "";
    runnerUpId = "";
    runnerUpName = "";
    duelNames = `${data.player1Name} vs ${data.player2Name}`;
    duelP1Id = data.player1Id;
    duelP2Id = data.player2Id;
    duelP1Name = data.player1Name;
    duelP2Name = data.player2Name;
    resetPicks();

    if (myId === data.player1Id) {
      isInMatch = true;
      opponentId = data.player2Id;
      opponentName = data.player2Name;
    } else if (myId === data.player2Id) {
      isInMatch = true;
      opponentId = data.player1Id;
      opponentName = data.player1Name;
    } else {
      isInMatch = false;
      opponentId = "";
      opponentName = "";
    }

    subPhase = "preview";
    startPreviewTimer(data.previewMs);
    if (isInMatch) attachMotionListener();
  }

  function handleCalibrateStart() {
    clearTimers();
    readyCount = 0;
    totalReady = 2;
    invalidMessage = "";
    subPhase = "calibrating";
    if (isInMatch) attachMotionListener();
  }

  function handleReady(data: { readyCount: number; totalCount: number }) {
    readyCount = data.readyCount;
    totalReady = data.totalCount;
  }

  function handleCalibrationSaved(data: {
    baseline?: OrientationSnapshot;
    noMotion?: boolean;
    handicapMs?: number;
  } = {}) {
    const wasReady = calibrationReady;
    calibrationReady = true;
    // The server's copy wins: after a refresh this restores the baseline the
    // aim feedback compares against.
    if (data.baseline) calibrationBaseline = { ...data.baseline };
    noMotionMode = data.noMotion === true;
    handicapMs = noMotionMode ? data.handicapMs ?? 0 : 0;
    invalidMessage = "";
    if (!wasReady) successHaptic();
  }

  function handleCountdown(data: { seconds: number }) {
    clearTimers();
    countdownValue = data.seconds;
    steady = false;
    subPhase = "countdown";
    countdownInterval = setInterval(() => {
      countdownValue = Math.max(0, countdownValue - 1);
      if (countdownValue <= 0) {
        // Never show "DRAW" from the local clock — only the server calls it.
        steady = true;
        clearCountdown();
      }
    }, 1000);
  }

  function handleSteady(data: { restart?: number; strikes?: Record<string, number>; strikesToLose?: number } = {}) {
    clearCountdown();
    clearFalseStartTimer();
    falseStartReported = false;
    countdownValue = 0;
    steady = true;
    steadyRestart = data.restart ?? 0;
    if (data.strikes) strikes = { ...data.strikes };
    if (data.strikesToLose) strikesToLose = data.strikesToLose;
    if (subPhase !== "countdown") subPhase = "countdown";
  }

  function handlePicks(data: PicksMessage) {
    pickSide1 = Array.isArray(data.side1) ? data.side1.filter((id) => typeof id === "string") : [];
    pickSide2 = Array.isArray(data.side2) ? data.side2.filter((id) => typeof id === "string") : [];
    picksLocked = data.locked === true;
    pickBonus = data.bonus ?? 0;
    const confirmed: PickSide = pickSide1.includes(myId) ? 1 : pickSide2.includes(myId) ? 2 : 0;
    if (picksLocked || confirmed === pendingPick) pendingPick = 0;
  }

  /** The server called a false start (one duelist, or both) and will restart "Steady…". */
  function handleFalseStart(data: {
    offenderIds?: string[];
    double?: boolean;
    strikes?: Record<string, number>;
    strikesToLose?: number;
  }) {
    clearTimers();
    steady = false;
    countdownValue = 0;
    falseStartReported = false;
    falseStartOffenders = Array.isArray(data.offenderIds) ? data.offenderIds : [];
    falseStartDouble = data.double === true;
    strikes = { ...(data.strikes ?? {}) };
    if (data.strikesToLose) strikesToLose = data.strikesToLose;
    falseStartKey += 1;
    subPhase = "foul";
    if (isInMatch) {
      if (falseStartDouble || falseStartOffenders.includes(myId)) {
        errorHaptic();
        void vibrate([120, 60, 120]);
      } else {
        warningHaptic();
      }
    }
  }

  function pickWinner(side: 1 | 2) {
    if (!canPick || myPick === side) return;
    pendingPick = side;
    selectionHaptic();
    room.send("game_input", { action: "standoff_pick", side });
  }

  function handleDraw(data: { timeoutMs: number; serverTimestamp?: number; strikes?: Record<string, number> }) {
    clearTimers();
    if (data.strikes) strikes = { ...data.strikes };
    invalidMessage = "";
    invalidReason = "";
    const fresh = data.timeoutMs >= LIVE_DUEL_MS - 1_000;
    if (isInMatch && !noMotionMode) {
      // A phone that refreshed mid-duel never saw calibrate_start.
      attachMotionListener();
    }
    subPhase = "draw";
    steady = false;
    // A late resync doesn't flash or crack — the draw happened a while ago.
    if (fresh) drawKey += 1;
    startDrawTimer(data.timeoutMs);
    if (isInMatch && noMotionMode && handicapMs > 0) {
      // Count the handicap from the server's draw time when we have it.
      const sinceDraw = data.serverTimestamp ? Math.max(0, Date.now() - data.serverTimestamp) : 0;
      drawStartedAt = Date.now() - sinceDraw;
      handicapRemainingMs = Math.max(0, handicapMs - sinceDraw);
      clearHandicapTimer();
      if (handicapRemainingMs > 0) {
        handicapInterval = setInterval(() => {
          handicapRemainingMs = Math.max(0, handicapMs - (Date.now() - drawStartedAt));
          if (handicapRemainingMs <= 0) clearHandicapTimer();
        }, 50);
      }
    }
    if (isInMatch && fresh) {
      maybePlay(drawAudio);
      void vibrate([200]);
    }
  }

  function handleInvalidShot(data: { message: string; reason?: string }) {
    invalidMessage = data.message;
    invalidReason = data.reason ?? "";
    invalidKey += 1;
    errorHaptic();
  }

  function handleResult(data: {
    winnerId: string;
    loserId: string;
    reactionMs: number;
    reason: string;
    isPractice: boolean;
    winnerName?: string;
    loserName?: string;
    foulIds?: string[];
    picks?: PickVerdict;
  }) {
    clearTimers();
    stopAudio();
    detachMotionListener();
    const wasDuelist = isInMatch;
    isInMatch = false;
    reactionMs = data.reactionMs;
    resultReason = data.reason;
    resultFoulIds = Array.isArray(data.foulIds) ? data.foulIds : [];
    invalidMessage = "";
    wonLastDuel = data.winnerId === myId;
    const foulDouble = data.reason === "foul" && resultFoulIds.length >= 2;

    // "Who wins?" verdict for a spectator.
    const verdict = data.picks;
    const picked = myPick !== 0 || (verdict?.correctIds ?? []).includes(myId) || (verdict?.wrongIds ?? []).includes(myId);
    pickOutcomeBonus = verdict?.bonus ?? 0;
    pickOutcome = wasDuelist
      ? ""
      : !picked
        ? "none"
        : !verdict?.settled
          ? "void"
          : (verdict.correctIds ?? []).includes(myId)
            ? "right"
            : "wrong";
    if (pickOutcome === "right") successHaptic();

    if (data.winnerId === myId) {
      eliminatedLocally = false;
      resultText = data.isPractice ? "Practice duel won!" : "You won the duel!";
      subPhase = "resolved";
      successHaptic();
    } else if (data.loserId === myId) {
      if (data.isPractice) {
        resultText = data.reason === "disconnect"
          ? "Practice duel ended on a disconnect."
          : data.reason === "timeout"
            ? "Nobody landed a clean shot in time."
            : data.reason === "foul"
              ? "False starts decided it. Face away until DRAW! next time."
              : `${data.winnerName ?? "Your rival"} drew first. It's only practice!`;
        subPhase = "resolved";
      } else {
        eliminatedLocally = true;
        resultText = data.reason === "disconnect"
          ? "You were out of the duel too long."
          : data.reason === "timeout"
            ? "Time ran out before a clean shot — the tiebreak went their way."
            : data.reason === "foul"
              ? foulDouble
                ? "You both kept turning early — the tiebreak went their way."
                : "Two false starts: you turned before the draw."
              : `${data.winnerName ?? "Your rival"} drew first.`;
        subPhase = "eliminated";
        impactHaptic("heavy");
      }
    } else {
      resultText = data.reason === "foul" && !foulDouble
        ? `${data.winnerName ?? "Winner"} wins — ${data.loserName ?? "their rival"} false-started twice.`
        : `${data.winnerName ?? "Winner"} beat ${data.loserName ?? "their rival"}.`;
      subPhase = "between_duels";
    }
  }

  function handleAdvance(data: { newRound: number; remainingPlayers: number }) {
    clearTimers();
    stopAudio();
    detachMotionListener();
    isInMatch = false;
    bracketRound = data.newRound;
    pickOutcome = "";
    resultText = `Round ${data.newRound} is forming — ${data.remainingPlayers} duelists left.`;
    invalidMessage = "";
    resultReason = "";
    reactionMs = 0;
    subPhase = eliminatedLocally || me?.isEliminated ? "eliminated" : "between_duels";
  }

  function handleRoundSkipped(data: { reason: string }) {
    clearTimers();
    stopAudio();
    detachMotionListener();
    isInMatch = false;
    resultText = data.reason;
    invalidMessage = "";
    resultReason = "";
    reactionMs = 0;
    subPhase = "skipped";
  }

  function handleTournamentComplete(data: {
    championId: string;
    championName: string;
    runnerUpId?: string;
    runnerUpName: string;
    championBonus?: number;
    runnerUpBonus?: number;
  }) {
    clearTimers();
    stopAudio();
    detachMotionListener();
    isInMatch = false;
    championName = data.championName;
    runnerUpId = data.runnerUpId ?? "";
    runnerUpName = data.runnerUpName;
    championBonus = data.championBonus ?? 0;
    runnerUpBonus = data.runnerUpBonus ?? 0;
    invalidMessage = "";
    resultReason = "";
    reactionMs = 0;

    if (data.championId === myId) {
      eliminatedLocally = false;
      subPhase = "champion";
      successHaptic();
    } else if (runnerUpId === myId) {
      resultText = `${data.championName} took the final. You finished runner-up.`;
      subPhase = "tournament_over";
    } else {
      resultText = `${data.championName} wins the tournament.`;
      subPhase = "tournament_over";
    }
  }

  // ── Player actions ────────────────────────────────────────────────────────

  function calibrateNow() {
    if (!isInMatch || calibrationReady) return;
    primeDrawAudio();

    if (orientationSeen) {
      const pose = currentOrientation();
      if (!isCalibrationPose(pose)) {
        handleInvalidShot({ message: "Hold your phone up in front of you, screen facing you, then lock again.", reason: "bad_calibration" });
        return;
      }
      calibrationBaseline = { ...pose };
      noMotionMode = false;
      room.send("game_input", { action: "standoff_calibrate_done", ...pose });
    } else if (sensorMissing) {
      // G44-1: no sensor → the server skips the pose check and applies a
      // short handicap after the draw instead of an automatic loss.
      calibrationBaseline = null;
      noMotionMode = true;
      room.send("game_input", { action: "standoff_calibrate_done", noMotion: true });
    }
    invalidMessage = "";
  }

  function shoot() {
    if (!isInMatch || subPhase !== "draw") return;
    if (noMotionMode && handicapRemainingMs > 0) return;
    shotKey += 1;
    void vibrate([40]);
    const pose = currentOrientation();
    room.send("game_input", {
      action: "standoff_shoot",
      ...pose,
      ...(noMotionMode ? { noMotion: true } : {}),
    });
  }

  // G44-4: fire on touch-down — `click` waits for the finger to lift, which
  // costs precious milliseconds in a reaction duel. Keyboard activation
  // (Enter/Space) still arrives as a click with detail 0.
  function onFirePointerDown(event: PointerEvent) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    shoot();
  }

  function onFireClick(event: MouseEvent) {
    if (event.detail === 0) shoot();
  }

  onMount(() => {
    media = watchMediaResume({ onResume: (r) => { if (r.resumed) onPageResume(); } });
    drawAudio = new Audio("/whip_crack.wav");
    drawAudio.preload = "auto";

    try {
      reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      reducedMotion = false;
    }

    try {
      const searchParams = new URLSearchParams(window.location.search);
      showCalibrationDebug = searchParams.get("standoffDebug") === "1" || window.localStorage.getItem("gamma:standoff:debug") === "1";
    } catch {
      showCalibrationDebug = false;
    }

    unsubs = [
      room.onMessage("standoff_bracket_init", handleBracketInit),
      room.onMessage("standoff_match_preview", handlePreview),
      room.onMessage("standoff_calibrate_start", handleCalibrateStart),
      room.onMessage("standoff_ready", handleReady),
      room.onMessage("standoff_calibration_saved", handleCalibrationSaved),
      room.onMessage("standoff_paces_countdown", handleCountdown),
      room.onMessage("standoff_steady", handleSteady),
      room.onMessage("standoff_picks", handlePicks),
      room.onMessage("standoff_false_start", handleFalseStart),
      room.onMessage("standoff_draw", handleDraw),
      room.onMessage("standoff_invalid_shot", handleInvalidShot),
      room.onMessage("standoff_match_result", handleResult),
      room.onMessage("standoff_bracket_round_advance", handleAdvance),
      room.onMessage("standoff_tournament_complete", handleTournamentComplete),
      room.onMessage("round_skipped", handleRoundSkipped),
    ];

    // M21 (theme #1): a refresh mid-duel missed the one-shot duel broadcasts
    // and previously meant an automatic duel loss. Ask the server to re-send
    // the current duel stage (after the handlers above are registered).
    requestRoundState(room);
  });

  onDestroy(() => {
    media?.stop();
    media = null;
    clearTimers();
    detachMotionListener();
    stopAudio();
    for (const unsub of unsubs) unsub();
    unsubs = [];
    drawAudio = null;
  });
</script>

<div class="ws-phone theme-dark western-standoff-theme flex flex-1 flex-col" style="--game-accent: #f59e0b; --game-accent-strong: #d97706;" data-testid="western-standoff-player" data-subphase={subPhase}>
  {#if subPhase === "draw" && isInMatch && drawKey > 0 && !reducedMotion}
    {#key drawKey}
      <div class="ws-red-flash" aria-hidden="true" data-testid="standoff-draw-flash"></div>
    {/key}
  {/if}

  <header class="ws-header">
    <div class="min-w-0">
      <p class="ws-eyebrow">Western Standoff</p>
      <p class="ws-header-title truncate">{roundLabel}</p>
    </div>
    <div class="ws-score" aria-label="Your score">
      <span>Score</span>
      <strong>{me?.score ?? 0}</strong>
    </div>
  </header>

  <div class="ws-revolver" class:ws-revolver-hidden={!showRevolver} aria-hidden={!showRevolver}>
    <RevolverModel compact spinning={showRevolver} />
  </div>

  <main class="ws-body">
    {#if subPhase === "intro" || subPhase === "waiting"}
      <section class="ws-card ws-center animate-rise-in" data-testid="standoff-waiting">
        <h2 class="ws-title">Holster up</h2>
        <p class="ws-text">
          {#if totalPlayers > 0}
            The bracket is live. Watch the TV — it calls the next duel.
          {:else}
            Loading the showdown…
          {/if}
        </p>
        {#if myBye}
          <span class="ws-chip ws-chip-gold" data-testid="standoff-bye"><Icon name="pass" size={18} /> Free pass this round · +50</span>
        {/if}
        {#if resultText}<p class="ws-muted">{resultText}</p>{/if}
      </section>

    {:else if spectating}
      <!-- Not in this duel: call the winner ("Who wins?"), then watch the TV. -->
      <section class="ws-stack" data-testid="standoff-spectate" data-stage={subPhase}>
        <div class="ws-spectate-head">
          <p class="ws-eyebrow">{spectateEyebrow}</p>
          {#if subPhase === "draw"}
            <p class="ws-draw-word">Draw!</p>
          {:else if subPhase === "foul"}
            {#key falseStartKey}
              <p class="ws-foul-word ws-foul-word-sm" class:ws-foul-slam={!reducedMotion}>False start!</p>
            {/key}
            <p class="ws-muted">{falseStartDouble ? "Both duelists turned early. Restarting…" : `${falseStartNames} turned early. Restarting…`}</p>
          {:else if subPhase === "countdown" && steady}
            <p class="ws-steady ws-steady-sm">Steady…</p>
          {:else if subPhase === "countdown"}
            <p class="ws-muted">The duelists are pacing apart.</p>
          {:else if subPhase === "calibrating"}
            <p class="ws-muted">Back-to-back · ready {readyCount}/{totalReady}</p>
          {:else}
            <p class="ws-muted">Duel starts in {Math.ceil(timeRemaining)}s</p>
          {/if}
        </div>
        <WesternStandoffPick
          p1={duelP1}
          p2={duelP2}
          p1Name={duelP1Name}
          p2Name={duelP2Name}
          side1Count={pickSide1.length}
          side2Count={pickSide2.length}
          {myPick}
          open={canPick}
          locked={picksLocked}
          bonus={pickBonus}
          {isPractice}
          on:pick={(event) => pickWinner(event.detail)}
        />
      </section>

    {:else if subPhase === "preview"}
      <section class="ws-card ws-center animate-rise-in" data-testid="standoff-preview">
        {#if isInMatch}
          <p class="ws-eyebrow">You're up next</p>
          <div class="ws-versus">
            <div class="ws-versus-side">
              <PlayerIcon player={me} size={56} />
              <span class="truncate">{me?.name ?? "You"}</span>
            </div>
            <span class="ws-vs">VS</span>
            <div class="ws-versus-side">
              <PlayerIcon player={opponent} size={56} />
              <span class="truncate">{opponentName}</span>
            </div>
          </div>
          <p class="ws-text">Find {opponentName} and stand back-to-back.</p>
          <p class="ws-chip"><Icon name="timer" size={18} /> Calibration in {Math.ceil(timeRemaining)}s</p>
        {:else}
          <p class="ws-eyebrow">Up next</p>
          <h2 class="ws-title">{duelNames}</h2>
        {/if}
      </section>

    {:else if subPhase === "calibrating"}
      {#if isInMatch}
        <section class="ws-stack" data-testid="standoff-calibrate">
          <div class="ws-row">
            <Icon name="compass" size={30} />
            <div class="min-w-0">
              <h2 class="ws-title ws-title-sm">Lock your direction</h2>
              <p class="ws-muted">Back-to-back with {opponentName}, facing away.</p>
            </div>
          </div>
          <WesternStandoffGrip />
          {#if showCalibrationDebug}
            <div class="ws-debug" data-testid="standoff-debug">
              <p>α {latestOrientation.alpha.toFixed(1)}° β {latestOrientation.beta.toFixed(1)}° γ {latestOrientation.gamma.toFixed(1)}°</p>
              <p>facing {facingHeadingDeg(latestOrientation)?.toFixed(0) ?? "—"}° · raised {phoneRaised ? "yes" : "no"} · sensor {orientationSeen ? "live" : sensorMissing ? "missing" : "waiting"}</p>
            </div>
          {/if}
        </section>
      {/if}

    {:else if subPhase === "countdown"}
      {#if isInMatch}
        <section class="ws-stack ws-center" data-testid="standoff-countdown">
          <p class="ws-eyebrow">{steady ? (steadyRestart > 0 ? "Again… hold it" : "Hold it…") : "Take three paces"}</p>
          {#if steady}
            <p class="ws-steady" data-testid="standoff-steady">Steady…</p>
          {:else}
            {#key countdownValue}
              <p class="ws-pace">{countdownValue}</p>
            {/key}
          {/if}
          {#if turnedEarly}
            <p class="ws-warn animate-shake" role="alert" data-testid="standoff-turn-warning">Not yet! Turn back: turning early is a false start.</p>
          {:else}
            <p class="ws-text">{noMotionMode ? "Listen for the draw." : "Keep facing away. Turn on the DRAW."}</p>
          {/if}
          {#if myStrikes > 0 || rivalStrikes > 0}
            <div class="ws-strikes" data-testid="standoff-strikes">
              {#if myStrikes > 0}
                <span class="ws-chip ws-chip-red"><Icon name="flag" size={16} /> {myStrikes} false start{myStrikes === 1 ? "" : "s"}{myStrikes >= strikesToLose - 1 ? ": one more loses" : ""}</span>
              {/if}
              {#if rivalStrikes > 0}
                <span class="ws-chip"><Icon name="flag" size={16} /> {opponentName}: {rivalStrikes} false start{rivalStrikes === 1 ? "" : "s"}</span>
              {/if}
            </div>
          {/if}
          {#if !noMotionMode}<WesternStandoffGrip compact />{/if}
        </section>
      {/if}

    {:else if subPhase === "foul" && isInMatch}
      <section class="ws-stack ws-center" data-testid="standoff-false-start" data-who={falseStartWho}>
        <p class="ws-eyebrow">{falseStartWho === "rival" ? "Hold your fire" : "Called off"}</p>
        {#key falseStartKey}
          <p class="ws-foul-word" class:ws-foul-slam={!reducedMotion}>False start!</p>
        {/key}
        <p class="ws-text">{foulCopy}</p>
        {#if myStrikes > 0}
          <span class="ws-chip ws-chip-red" data-testid="standoff-my-strikes"><Icon name="flag" size={16} /> Strike {myStrikes} of {strikesToLose}</span>
        {/if}
        {#if !noMotionMode}
          {#if turnedEarly}
            <p class="ws-warn" role="alert">Turn back: face away from {opponentName}.</p>
          {:else}
            <p class="ws-ok"><Icon name="check" size={18} /> Facing away. Steady… restarts in a moment.</p>
          {/if}
          <WesternStandoffGrip compact />
        {/if}
      </section>

    {:else if subPhase === "draw"}
      {#if isInMatch}
        <section class="ws-stack" data-testid="standoff-draw">
          <div class="ws-draw-head">
            <p class="ws-draw-word">Draw!</p>
            <p class="ws-chip" class:ws-chip-red={timeRemaining < 3}><Icon name="timer" size={18} /> {Math.ceil(timeRemaining)}s</p>
          </div>

          {#key invalidKey}
            <div class="ws-aim" class:ws-aim-ready={noMotionMode ? handicapRemainingMs <= 0 : drawReady} class:animate-shake={invalidKey > 0 && !!invalidMessage} data-testid="standoff-feedback">
              {#if noMotionMode}
                <p class="ws-aim-title">{handicapRemainingMs <= 0 ? "Fire!" : "Hold steady…"}</p>
                <p class="ws-muted" aria-live="polite">
                  {handicapRemainingMs > 0 ? `No motion sensor — FIRE unlocks in ${(handicapRemainingMs / 1000).toFixed(1)}s` : "No motion sensor — your handicap is over."}
                </p>
              {:else}
                <p class="ws-aim-title">{drawReady ? "Fire!" : !turnedAround ? "Turn around!" : "Raise your phone!"}</p>
                <div class="ws-meter" aria-hidden="true">
                  <div class="ws-meter-fill" style="transform: scaleX({turnPercent / 100})"></div>
                  <div class="ws-meter-target" style="left: {targetPercent}%"></div>
                </div>
                <div class="ws-checks">
                  <span class="ws-check" class:ws-check-on={turnedAround} class:ws-check-nag={invalidReason === "not_turned" && !turnedAround}>
                    <Icon name={turnedAround ? "check" : "swap"} size={18} /> Turned {liveTurnDeg === null ? "" : `${Math.round(liveTurnDeg)}°`}
                  </span>
                  <span class="ws-check" class:ws-check-on={phoneRaised} class:ws-check-nag={invalidReason === "not_aimed" && !phoneRaised}>
                    <Icon name={phoneRaised ? "check" : "phone"} size={18} /> Phone up
                  </span>
                </div>
              {/if}
            </div>
          {/key}
        </section>
      {/if}

    {:else if subPhase === "between_duels"}
      <section class="ws-card ws-center animate-rise-in" data-testid="standoff-between">
        <h2 class="ws-title">Next duel loading</h2>
        <p class="ws-text">{resultText || "Watch the TV while the next pair steps up."}</p>
        {#if pickOutcome}
          <span
            class="ws-chip animate-pop-in"
            class:ws-chip-gold={pickOutcome === "right"}
            data-testid="standoff-pick-result"
            data-outcome={pickOutcome}
          >
            {#if pickOutcome === "right"}
              <Icon name="star" size={18} /> You called it!{pickOutcomeBonus > 0 ? ` +${pickOutcomeBonus}` : ""}
            {:else if pickOutcome === "wrong"}
              <Icon name="vote" size={18} /> Not your pick this time
            {:else if pickOutcome === "void"}
              <Icon name="vote" size={18} /> No draw, so picks don't count
            {:else}
              <Icon name="vote" size={18} /> Pick a winner next duel{pickBonus > 0 ? ` for +${pickBonus}` : ""}
            {/if}
          </span>
        {/if}
        {#if myBye}
          <span class="ws-chip ws-chip-gold" data-testid="standoff-bye"><Icon name="pass" size={18} /> Free pass this round · +50</span>
        {/if}
      </section>

    {:else if subPhase === "resolved"}
      {#if wonLastDuel && !reducedMotion}<Confetti count={40} duration={2.4} />{/if}
      <section class="ws-card ws-center animate-pop-in" class:ws-card-win={wonLastDuel} data-testid="standoff-result" data-outcome={wonLastDuel ? "win" : "practice"}>
        <IconTile name={wonLastDuel ? "bolt" : "flag"} size="4rem" />
        <h2 class="ws-title">{resultText || "Duel complete"}</h2>
        {#if resultReason === "shot" && reactionMs > 0}
          <p class="ws-big-number">{(reactionMs / 1000).toFixed(2)}s</p>
        {/if}
        {#if resultReason}<span class="ws-chip">{reasonLabel(resultReason, resultFoulIds)}</span>{/if}
        {#if wonLastDuel && !isPractice}<p class="ws-muted">+100 points — you advance.</p>{/if}
      </section>

    {:else if subPhase === "eliminated"}
      <section class="ws-card ws-card-lose ws-center animate-rise-in" data-testid="standoff-result" data-outcome="out">
        <IconTile name="strike" size="4rem" />
        <h2 class="ws-title">Out of the bracket</h2>
        <p class="ws-text">{resultText || "Your duel is over. Watch the rest on the TV."}</p>
        {#if resultReason}<span class="ws-chip">{reasonLabel(resultReason, resultFoulIds)}</span>{/if}
        {#if !isPractice && totalBracketRounds > 0 && bracketRound < totalBracketRounds}
          <p class="ws-muted">Stick around: call the winners of the next duels for points.</p>
        {/if}
      </section>

    {:else if subPhase === "champion"}
      {#if !reducedMotion}<Confetti />{/if}
      <section class="ws-card ws-card-gold ws-center animate-pop-in" data-testid="standoff-champion">
        <IconTile name="trophy" size="5rem" />
        <p class="ws-eyebrow">Champion</p>
        <h2 class="ws-title ws-title-xl">{championName}</h2>
        <p class="ws-text">Fastest draw in the territory.</p>
        {#if championBonus > 0}<span class="ws-chip ws-chip-gold">+{championBonus} champion bonus</span>{/if}
        {#if runnerUpName}<p class="ws-muted">Final duel versus {runnerUpName}</p>{/if}
      </section>

    {:else if subPhase === "tournament_over"}
      <section class="ws-card ws-center animate-rise-in" data-testid="standoff-tournament-over">
        <IconTile name={runnerUpId === myId ? "medal-2" : "crown"} size="4rem" />
        <p class="ws-eyebrow">Tournament complete</p>
        <h2 class="ws-title ws-title-xl">{championName}</h2>
        <p class="ws-text">{resultText}</p>
        {#if runnerUpId === myId && runnerUpBonus > 0}<span class="ws-chip ws-chip-gold">+{runnerUpBonus} runner-up bonus</span>{/if}
        {#if runnerUpName && runnerUpId !== myId}<p class="ws-muted">Runner-up: {runnerUpName}</p>{/if}
      </section>

    {:else if subPhase === "skipped"}
      <section class="ws-card ws-center">
        <h2 class="ws-title">Round skipped</h2>
        <p class="ws-text">{resultText}</p>
      </section>
    {/if}
  </main>

  {#if inDuelControls}
    <!-- Thumb zone: one fixed-height bar from calibrate to draw, so nothing jumps. -->
    <footer class="ws-dock">
      {#if invalidMessage && (subPhase === "draw" || subPhase === "calibrating")}
        {#key invalidKey}
          <p class="ws-reject animate-shake" role="alert" data-testid="standoff-invalid">{invalidMessage}</p>
        {/key}
      {:else if subPhase === "calibrating" && calibrationReady}
        <p class="ws-note" aria-live="polite">
          {noMotionMode
            ? `Locked in without motion: FIRE unlocks ${Math.round(handicapMs / 1000)} s after the draw. Ready ${readyCount}/${totalReady}`
            : `Locked in — keep facing away until the draw. Ready ${readyCount}/${totalReady}`}
        </p>
      {:else if subPhase === "calibrating" && motionDenied}
        <p class="ws-note">Motion access was blocked. Allow Motion &amp; Orientation for this site in Settings, or lock in without it.</p>
      {:else if subPhase === "calibrating" && sensorMissing}
        <p class="ws-note">No motion sensor reading. {canPromptMotion ? "Tap Enable motion, or lock" : "You can lock"} in without it — FIRE then unlocks 2 s after the draw.</p>
      {:else if subPhase === "calibrating"}
        <p class="ws-note">Ready {readyCount}/{totalReady}</p>
      {/if}

      {#if subPhase === "calibrating"}
        {#if sensorMissing && canPromptMotion && !calibrationReady}
          <button type="button" class="btn btn-secondary btn-block" on:click={enableMotion} data-testid="standoff-enable-motion">
            <Icon name="motion" size={20} /> Enable motion
          </button>
        {/if}
        <button
          type="button"
          class="btn btn-lg btn-block ws-dock-btn {calibrationReady ? 'btn-success' : sensorMissing && !orientationSeen ? 'btn-secondary' : 'btn-warning'}"
          on:click={calibrateNow}
          disabled={calibrationReady || (!orientationSeen && !sensorMissing) || (orientationSeen && !canCalibrateWithMotion)}
          data-testid="standoff-lock"
          data-mode={orientationSeen ? "motion" : sensorMissing ? "no-motion" : "waiting"}
        >
          {#if calibrationReady}
            <Icon name="check" size={24} /> Locked in
          {:else if orientationSeen && !canCalibrateWithMotion}
            Hold your phone up
          {:else if orientationSeen}
            <Icon name="compass" size={24} mono /> Lock direction
          {:else if sensorMissing}
            Lock in without motion
          {:else}
            Waiting for motion sensor…
          {/if}
        </button>
      {:else if subPhase === "countdown" || subPhase === "foul"}
        <button type="button" class="btn btn-lg btn-block btn-secondary ws-dock-btn ws-fire-idle" disabled aria-disabled="true">
          Wait for the draw…
        </button>
      {:else if subPhase === "draw"}
        {#key drawKey}
          <button
            type="button"
            class="btn btn-danger btn-lg btn-block ws-dock-btn ws-fire touch-manipulation animate-pop-in"
            disabled={noMotionMode && handicapRemainingMs > 0}
            on:pointerdown={onFirePointerDown}
            on:click={onFireClick}
            data-testid="standoff-fire"
          >
            {#key shotKey}
              {#if shotKey > 0 && !reducedMotion}<span class="ws-bang" aria-hidden="true"></span>{/if}
            {/key}
            <span class="ws-fire-label">Fire</span>
          </button>
        {/key}
      {/if}
    </footer>
  {/if}
</div>

<style>
  .ws-phone {
    position: relative;
    min-height: 100%;
    padding: 0.75rem 1rem 0;
    color: #fff;
    background:
      radial-gradient(circle at 50% -10%, rgba(251, 146, 60, 0.28), transparent 55%),
      linear-gradient(180deg, #1c0f07 0%, #2b1206 45%, #0c0a09 100%);
  }

  .ws-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.55rem 0.85rem;
    border-radius: 1rem;
    border: 1px solid rgba(251, 191, 36, 0.28);
    background: rgba(0, 0, 0, 0.4);
  }
  .ws-eyebrow {
    font-size: 0.72rem;
    font-weight: 800;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    color: #fcd34d;
  }
  .ws-header-title { font-weight: 800; font-size: 0.98rem; color: #fff; }
  .ws-score { display: flex; flex-direction: column; align-items: flex-end; line-height: 1; }
  .ws-score span { font-size: 0.68rem; letter-spacing: 0.18em; text-transform: uppercase; color: #fde68a; }
  .ws-score strong { font-family: var(--font-display); font-size: 1.9rem; font-weight: 400; color: #fff; }

  .ws-revolver { margin-top: 0.75rem; }
  .ws-revolver-hidden { display: none; }

  .ws-body {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    padding: 0.75rem 0 1rem;
    min-height: 0;
  }

  .ws-card {
    flex: 1 1 auto;
    gap: 0.85rem;
    padding: 1.25rem 1.1rem;
    border-radius: 1.5rem;
    border: 1px solid rgba(251, 191, 36, 0.22);
    background: rgba(0, 0, 0, 0.32);
  }
  .ws-card-win { border-color: rgba(134, 239, 172, 0.45); box-shadow: 0 0 40px -12px rgba(74, 222, 128, 0.55); }
  .ws-card-lose { border-color: rgba(252, 165, 165, 0.35); }
  .ws-card-gold { border-color: rgba(255, 216, 77, 0.6); box-shadow: 0 0 50px -10px rgba(255, 216, 77, 0.55); }
  .ws-center { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
  .ws-stack { display: flex; flex-direction: column; gap: 0.75rem; flex: 1 1 auto; }
  .ws-row { display: flex; align-items: center; gap: 0.75rem; }

  .ws-title {
    font-family: var(--font-display);
    font-weight: 400;
    font-size: clamp(2rem, 9vw, 2.6rem);
    line-height: 0.95;
    letter-spacing: 0.03em;
    color: #fde68a;
  }
  .ws-title-sm { font-size: 1.9rem; }
  .ws-title-xl { font-size: clamp(2.6rem, 13vw, 3.6rem); color: #ffd84d; }
  .ws-text { font-size: 1rem; line-height: 1.4; color: #fff; max-width: 22rem; }
  .ws-muted { font-size: 0.88rem; line-height: 1.35; color: #fde68acc; }
  .ws-big-number { font-family: var(--font-display); font-size: 3.4rem; line-height: 1; color: #fff; }

  .ws-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.75rem;
    border-radius: 999px;
    border: 1px solid rgba(253, 230, 138, 0.35);
    background: rgba(0, 0, 0, 0.35);
    font-size: 0.85rem;
    font-weight: 800;
    color: #fef3c7;
    white-space: nowrap;
  }
  .ws-chip-gold { border-color: rgba(255, 216, 77, 0.65); background: rgba(255, 216, 77, 0.14); color: #ffe9a3; }
  .ws-chip-red { border-color: rgba(252, 165, 165, 0.7); color: #fecaca; }

  .ws-versus { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 0.5rem; width: 100%; }
  .ws-versus-side { display: flex; flex-direction: column; align-items: center; gap: 0.35rem; min-width: 0; font-weight: 800; }
  .ws-vs { font-family: var(--font-display); font-size: 2.4rem; color: #ffd84d; }

  .ws-debug {
    border-radius: 0.9rem;
    padding: 0.5rem 0.75rem;
    background: rgba(0, 0, 0, 0.55);
    font: 600 0.75rem/1.4 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #fde68a;
  }

  .ws-pace {
    font-family: var(--font-display);
    font-size: 7.5rem;
    line-height: 1;
    color: #fff;
    animation: ws-pace 600ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes ws-pace {
    from { opacity: 0; transform: scale(1.5); }
    to { opacity: 1; transform: scale(1); }
  }
  .ws-steady {
    font-family: var(--font-display);
    font-size: 4.5rem;
    line-height: 1;
    color: #fde68a;
    animation: ws-breathe 1.6s ease-in-out infinite;
  }
  @keyframes ws-breathe {
    0%, 100% { transform: scale(1); opacity: 0.85; }
    50% { transform: scale(1.04); opacity: 1; }
  }
  .ws-warn {
    padding: 0.5rem 0.9rem;
    border-radius: 0.9rem;
    background: rgba(220, 38, 38, 0.25);
    border: 1px solid rgba(252, 165, 165, 0.6);
    font-weight: 800;
    color: #fff;
  }

  .ws-spectate-head { display: flex; flex-direction: column; align-items: center; gap: 0.3rem; text-align: center; }
  .ws-steady-sm { font-size: 3rem; }
  .ws-strikes { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.45rem; }
  .ws-ok {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.5rem 0.9rem;
    border-radius: 0.9rem;
    background: rgba(34, 197, 94, 0.18);
    border: 1px solid rgba(134, 239, 172, 0.55);
    font-weight: 800;
    color: #fff;
  }
  /* "False start!": red stamp, slammed in like DRAW! but tilted the other way. */
  .ws-foul-word {
    font-family: var(--font-display);
    font-size: 3.6rem;
    line-height: 0.95;
    letter-spacing: 0.04em;
    color: #fff4e0;
    -webkit-text-stroke: 2px #b91c1c;
    paint-order: stroke fill;
    text-shadow: 0 0 24px rgba(220, 38, 38, 0.65);
  }
  .ws-foul-word-sm { font-size: 2.6rem; }
  .ws-foul-slam { animation: ws-foul-slam 460ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both; }
  @keyframes ws-foul-slam {
    0% { opacity: 0; transform: scale(1.5) rotate(4deg); }
    55% { opacity: 1; transform: scale(0.95) rotate(-2deg); }
    75% { transform: translateX(-6px) rotate(1deg); }
    90% { transform: translateX(4px); }
    100% { opacity: 1; transform: none; }
  }

  .ws-draw-head { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; }
  .ws-draw-word {
    font-family: var(--font-display);
    font-size: 3.4rem;
    line-height: 1;
    letter-spacing: 0.04em;
    color: #fff4e0;
    -webkit-text-stroke: 2px #b91c1c;
    paint-order: stroke fill;
  }

  .ws-aim {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding: 0.9rem 1rem;
    border-radius: 1.25rem;
    border: 2px solid rgba(251, 191, 36, 0.35);
    background: rgba(12, 6, 2, 0.7);
    transition: border-color 160ms ease, box-shadow 160ms ease;
  }
  .ws-aim-ready { border-color: #4ade80; box-shadow: 0 0 30px -8px rgba(74, 222, 128, 0.7); }
  .ws-aim-title { font-family: var(--font-display); font-size: 2.2rem; line-height: 1; color: #fff; }
  .ws-meter {
    position: relative;
    height: 0.7rem;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.14);
    overflow: hidden;
  }
  .ws-meter-fill {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: linear-gradient(90deg, #f59e0b, #ffd84d 70%, #4ade80);
    transition: transform 90ms linear;
  }
  .ws-meter-target { position: absolute; top: 0; bottom: 0; width: 2px; background: #fff; opacity: 0.85; }
  .ws-checks { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem; }
  .ws-check {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    min-height: 2.5rem;
    padding: 0.35rem 0.5rem;
    border-radius: 0.8rem;
    border: 1px solid rgba(251, 191, 36, 0.3);
    background: rgba(0, 0, 0, 0.3);
    font-size: 0.85rem;
    font-weight: 800;
    color: #fef3c7;
    transition: border-color 160ms ease, background-color 160ms ease;
  }
  .ws-check-on { border-color: rgba(74, 222, 128, 0.65); background: rgba(34, 197, 94, 0.18); color: #fff; }
  .ws-check-nag { animation: ws-nag 0.7s ease-in-out 3; }
  @keyframes ws-nag {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.4; }
  }

  /* Thumb zone */
  .ws-dock {
    position: sticky;
    bottom: 0;
    z-index: 5;
    margin: auto -1rem 0;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    padding: 0.7rem 1rem calc(0.9rem + env(safe-area-inset-bottom));
    background: linear-gradient(180deg, rgba(12, 10, 9, 0) 0%, rgba(12, 10, 9, 0.92) 28%);
  }
  .ws-dock-btn { min-height: 6.5rem; font-size: 1.35rem; border-radius: 1.5rem; gap: 0.5rem; }
  .ws-fire { position: relative; overflow: hidden; min-height: 7.5rem; }
  .ws-fire-label {
    position: relative;
    font-family: var(--font-display);
    font-weight: 400;
    font-size: 3.4rem;
    line-height: 1;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  /* Same height as FIRE, so the draw swaps it in place. */
  .ws-fire-idle { min-height: 7.5rem; font-weight: 800; }
  .ws-bang {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 11rem;
    height: 11rem;
    margin: -5.5rem 0 0 -5.5rem;
    border-radius: 999px;
    background: radial-gradient(circle, rgba(255, 244, 168, 0.95) 0%, rgba(255, 176, 46, 0.6) 35%, rgba(255, 176, 46, 0) 70%);
    pointer-events: none;
    animation: ws-bang 260ms ease-out forwards;
  }
  @keyframes ws-bang {
    from { opacity: 1; transform: scale(0.3); }
    to { opacity: 0; transform: scale(1.3); }
  }
  .ws-reject {
    padding: 0.65rem 0.85rem;
    border-radius: 0.9rem;
    border: 1px solid rgba(252, 165, 165, 0.6);
    background: rgba(127, 29, 29, 0.85);
    font-size: 0.95rem;
    font-weight: 700;
    line-height: 1.3;
    color: #fff;
  }
  .ws-note {
    padding: 0.55rem 0.8rem;
    border-radius: 0.9rem;
    background: rgba(0, 0, 0, 0.45);
    font-size: 0.88rem;
    font-weight: 600;
    line-height: 1.3;
    color: #fef3c7;
    text-align: center;
  }

  /* The draw: a red flash over the whole phone. */
  .ws-red-flash {
    position: fixed;
    inset: 0;
    z-index: 40;
    pointer-events: none;
    background: #dc2626;
    opacity: 0;
    animation: ws-red-flash 240ms ease-out forwards;
  }
  @keyframes ws-red-flash {
    0% { opacity: 0; }
    30% { opacity: 0.85; }
    100% { opacity: 0; }
  }

  @media (prefers-reduced-motion: reduce) {
    .ws-red-flash, .ws-bang { display: none; }
    .ws-steady, .ws-check-nag, .ws-foul-slam { animation: none; }
  }
</style>
