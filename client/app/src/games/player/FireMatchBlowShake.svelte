<script context="module" lang="ts">
  /** Sensors this player turned on from the game screen. The component
   * remounts every round, so the answer lives for the page session (the
   * phone re-reports it to the server each round when the mic opens). */
  let sessionMicGranted = false;
  let sessionMotionGranted = false;
</script>

<script lang="ts">
  /**
   * Camp Fire — phone. A race through four stages on your own fire:
   * strike (swipe across the striker, or tap), blow (mic), shake (motion),
   * douse (tap). Blow and shake fall back to slower tapping when the sensor
   * is off, blocked or dead, and either sensor can be turned on mid-game.
   * The server is authoritative; local inputs move the bar and fire at once.
   *
   * After a background or a call (lib/mediaResume.ts): an ended mic track is
   * dropped and a fresh meter opens when this stage uses the mic (a tap if the
   * phone wants one), a stopped AudioContext resumes, and the time away
   * doesn't count as "no blow / no shake".
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import CampfireCanvas from "../shared/CampfireCanvas.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import type { IconName } from "../../lib/icons";
  import { requestRoundState } from "../roundStateSync";
  import { impactHaptic, successHaptic, tapHaptic, vibrate, warningHaptic } from "../../lib/haptics";
  import { isMotionPermissionGrantedThisSession, markMotionPermissionGranted } from "../../lib/permissions";
  import { resumeAudioContext, watchMediaResume, type MediaResumeReport, type MediaResumeWatcher } from "../../lib/mediaResume";
  import {
    fireSoundEnabled,
    installFireAudioUnlock,
    playDouseSizzle,
    playFireFinish,
    playMatchStrike,
    playShakeFan,
    playStageComplete,
    setFireSoundEnabled,
    unlockFireAudio,
  } from "../shared/fireMatchFx";
  import {
    BlowDetector,
    FIRE_STAGES,
    GAINS,
    LocalProgress,
    STAGE_META,
    StrokeCounter,
    blowAmplitude,
    formatSecs,
    initialRemainingMs,
    isFireStage,
    ordinal,
    reanchorEnd,
    shakeGain,
    stageVisual,
    type FireEndReason,
    type FireFinishedMsg,
    type FirePlayerSnapshot,
    type FireRoundEndMsg,
    type FireRoundStartMsg,
    type FireStage,
    type FireStageCompleteMsg,
    type FireUpdateMsg,
  } from "../shared/campfire";
  import { CampfireMic } from "../shared/campfireMic";

  export let room: Room;
  export let me: PlayerState | undefined;
  /** Passed by the GameScreen; used to word the "sitting out" screen. */
  export let state: RoomState | undefined = undefined;

  type GamePhase = "waiting" | "active" | "finished" | "round_end" | "spectating";
  /** needs_tap: the phone took the mic back (background, a call) and wants a tap to reopen it. */
  type MicStatus = "idle" | "opening" | "ready" | "needs_tap" | "blocked" | "unavailable";

  /** No usable blow / shake for this long → offer the tap fallback. */
  const NO_INPUT_MS = 5000;
  /** No devicemotion event at all for this long → motion is dead. */
  const MOTION_STALL_MS = 3000;
  const BLOW_SEND_MS = 150;

  let unsubs: Array<() => void> = [];

  // ── Round / progress ──────────────────────────────────────────────────────
  let phase: GamePhase = "waiting";
  let myStageIndex = 0;
  let myStage: FireStage = "strike";
  let myTarget = 0;
  let myFinished = false;
  let totalStages = 4;
  let stageTargets: number[] = [];
  let displayCurrent = 0;
  const local = new LocalProgress();

  let myPlace = 0;
  let myTimeMs = 0;
  let showConfetti = false;
  let racerCount = 0;
  let finishedCount = 0;
  let endReason: FireEndReason | null = null;
  let endStages = 0;

  // ── Timer (counts down locally from the server's time left) ───────────────
  let endAt = 0;
  let timeLeftMs = 0;
  let lastCall = false;
  let uiTimer: ReturnType<typeof setInterval> | null = null;

  // ── Fire effects ──────────────────────────────────────────────────────────
  let sparkKey = 0;
  let gustKey = 0;
  let shakeKey = 0;
  let dropKey = 0;
  let puffKey = 0;
  let banner: { key: number; word: string; stage: FireStage; next: FireStage | null } | null = null;
  let bannerSeq = 0;
  let bannerTimer: ReturnType<typeof setTimeout> | null = null;
  const celebrated = new Set<number>();

  let innerHeight = 0;
  $: compact = innerHeight > 0 && innerHeight < 720;
  $: fireW = compact ? 180 : 210;
  $: fireH = compact ? 160 : 196;

  $: progress = myTarget > 0 ? Math.min(1, displayCurrent / myTarget) : 0;
  $: pct = Math.round(progress * 100);
  $: visual = stageVisual(myStage, progress, myFinished || phase === "spectating" || phase === "waiting");
  $: meta = STAGE_META[myStage];
  $: secs = Math.ceil(timeLeftMs / 1000);
  $: timerVisible = endAt > 0 && (phase === "active" || phase === "finished");
  $: othersLeft = Math.max(0, racerCount - finishedCount);
  $: isBracket = state?.gameConfig?.matchMode === "1v1_bracket" && (state?.bracket?.totalWaves ?? 0) > 0;

  function refreshDisplay(): void {
    displayCurrent = local.value(myTarget);
  }

  function canInput(stage: FireStage): boolean {
    return phase === "active" && !myFinished && myStage === stage;
  }

  function medalIcon(place: number): IconName {
    return place === 1 ? "medal-1" : place === 2 ? "medal-2" : "medal-3";
  }

  // ── Sensor reports ────────────────────────────────────────────────────────
  // `available: true` also tells the server we turned the sensor on here (a
  // game-scoped grant for players who skipped the lobby consent); `false`
  // shows "no mic / no motion" on our TV tile.
  const reported = new Map<"mic" | "motion", boolean>();

  function reportSensor(sensor: "mic" | "motion", available: boolean): void {
    if (reported.get(sensor) === available) return;
    reported.set(sensor, available);
    room.send("game_input", { action: "fire_sensor_status", sensor, available });
  }

  // ── Strike: swipe across the striker strip (or tap it) ────────────────────
  let stripEl: HTMLDivElement;
  let strikeCount = 0;
  let matchX = 0.18;
  const gestures = new Map<number, { counter: StrokeCounter; struck: number }>();
  let stripSparks: Array<{ id: number; x: number; y: number }> = [];
  let sparkSeq = 0;

  function stripPoint(e: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = stripEl?.getBoundingClientRect();
    return r ? { x: e.clientX - r.left, y: e.clientY - r.top } : { x: 0, y: 0 };
  }

  function moveMatch(clientX: number): void {
    const r = stripEl?.getBoundingClientRect();
    if (!r || r.width <= 0) return;
    matchX = Math.max(0.08, Math.min(0.92, (clientX - r.left) / r.width));
  }

  function strike(swipe: boolean, at: { x: number; y: number }): void {
    if (!canInput("strike")) return;
    unlockFireAudio();
    playMatchStrike(swipe);
    room.send("game_input", { action: "fire_strike", swipe });
    strikeCount++;
    local.add(swipe ? GAINS.strikeSwipe : GAINS.strikeTap, Date.now());
    refreshDisplay();
    sparkKey++;
    stripSparks = [...stripSparks.slice(-5), { id: ++sparkSeq, x: at.x, y: at.y }];
    if (swipe) impactHaptic("light");
    else tapHaptic();
  }

  function onStrikeDown(e: PointerEvent): void {
    if (!canInput("strike")) return;
    e.preventDefault();
    if (micStatus === "needs_tap" && micAllowed) void reopenMic(true);
    else mic?.unlock(); // a real gesture: wake the breath meter for the next stage
    try { stripEl.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    const width = stripEl?.clientWidth ?? 300;
    const counter = new StrokeCounter(Math.max(48, width * 0.22));
    counter.start(e.clientX);
    gestures.set(e.pointerId, { counter, struck: 0 });
    moveMatch(e.clientX);
  }

  function onStrikeMove(e: PointerEvent): void {
    const g = gestures.get(e.pointerId);
    if (!g) return;
    moveMatch(e.clientX);
    if (g.counter.move(e.clientX)) {
      g.struck++;
      strike(true, stripPoint(e));
    }
  }

  function onStrikeUp(e: PointerEvent): void {
    const g = gestures.get(e.pointerId);
    if (!g) return;
    if (micStatus === "needs_tap" && micAllowed) void reopenMic(true);
    else mic?.unlock(); // iOS counts the touch's end as the gesture
    gestures.delete(e.pointerId);
    if (g.struck === 0) strike(false, stripPoint(e));
  }

  function onStrikeCancel(e: PointerEvent): void {
    gestures.delete(e.pointerId);
  }

  function onStrikeKey(e: KeyboardEvent): void {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    mic?.unlock();
    const w = stripEl?.clientWidth ?? 0;
    const h = stripEl?.clientHeight ?? 0;
    strike(false, { x: w * matchX, y: h / 2 });
  }

  function removeStripSpark(id: number): void {
    stripSparks = stripSparks.filter((s) => s.id !== id);
  }

  // ── Blow: the breath meter ────────────────────────────────────────────────
  let mic: CampfireMic | null = null;
  let micStatus: MicStatus = "idle";
  let micLoop: ReturnType<typeof setInterval> | null = null;
  let localMicGranted = sessionMicGranted;
  const detector = new BlowDetector();
  let blowCalStarted = false;
  let blowStageStart = 0;
  let lastBlowAt = 0;
  let lastBlowSentAt = 0;
  let pendingStrength = 0;
  let blowingUntil = 0;
  let blowingNow = false;
  let calibrating = false;
  let meterLevel = 0;
  let thresholdLevel: number | null = null;
  let needsUnlock = false;
  let micDead = false;
  let triedPlainAudio = false;
  let blowFallback = false;
  let micNote = "";

  $: micAllowed = me?.micPermission === "granted" || localMicGranted;
  $: micOff = !micAllowed || micStatus === "blocked" || micStatus === "unavailable" || micDead;

  /** Opens the breath meter; resolves true once it is listening. `fromGesture`: the player tapped for it. */
  async function openMic(fromGesture = false, rawAudio = true): Promise<boolean> {
    if (micStatus === "ready") return true;
    if (micStatus === "opening") return false;
    if (!mic) mic = new CampfireMic();
    const m = mic;
    micStatus = "opening";
    const result = await m.open({ fromGesture, rawAudio });
    if (mic !== m) return false; // closed or replaced while opening
    if (result === "ok") {
      micStatus = "ready";
      micDead = false;
      micNote = "";
      reportSensor("mic", true);
      media?.watchStream(m.mediaStream);
      media?.watchContext(m.audioContext);
      if (!micLoop) micLoop = setInterval(micFrame, 50);
      return true;
    }
    if (result === "needs-gesture") {
      // Not refused: the phone wants a tap first ("Tap to turn the mic back on").
      micStatus = "needs_tap";
      micNote = "";
      return false;
    }
    micStatus = result === "denied" ? "blocked" : "unavailable";
    micNote =
      result === "denied"
        ? "Your browser is blocking the mic."
        : result === "insecure"
          ? "The mic needs a secure (https) page."
          : "Couldn't open your mic.";
    blowFallback = true;
    reportSensor("mic", false);
    return false;
  }

  function closeMic(): void {
    if (micLoop) { clearInterval(micLoop); micLoop = null; }
    media?.unwatchStream(mic?.mediaStream);
    media?.unwatchContext(mic?.audioContext);
    mic?.close();
    mic = null;
    if (micStatus === "opening" || micStatus === "ready" || micStatus === "needs_tap") micStatus = "idle";
    blowingNow = false;
    meterLevel = 0;
    needsUnlock = false;
  }

  function micFrame(): void {
    const m = mic;
    if (!m) return;
    const db = m.readDb();
    if (db === null) return;
    const now = Date.now();
    if (!canInput("blow")) {
      detector.observeAmbient(db); // the room during Strike, for calibration
      return;
    }
    if (!blowCalStarted) {
      detector.startStage(now);
      blowCalStarted = true;
    }
    const f = detector.feed(db, now);
    calibrating = f.calibrating;
    meterLevel = f.level;
    thresholdLevel = f.thresholdLevel;
    if (f.dead && !micDead) {
      if (!triedPlainAudio) {
        // Some mobile browsers yield silence when raw audio constraints are applied;
        // automatically retry once with plain audio before telling the player the mic is dead.
        triedPlainAudio = true;
        void reopenMic(false, false);
        return;
      }
      micDead = true;
      blowFallback = true;
      reportSensor("mic", false);
    } else if (!f.dead && micDead && Number.isFinite(db)) {
      micDead = false;
    }
    if (f.blowing) {
      lastBlowAt = now;
      blowingUntil = now + 260;
      pendingStrength = Math.max(pendingStrength, f.strength);
      if (now - lastBlowSentAt >= BLOW_SEND_MS) {
        const amplitude = blowAmplitude(pendingStrength);
        room.send("game_input", { action: "fire_blow", amplitude });
        local.add(amplitude, now);
        refreshDisplay();
        gustKey++;
        lastBlowSentAt = now;
        pendingStrength = 0;
      }
    }
    blowingNow = now < blowingUntil;
  }

  function enterBlow(): void {
    blowStageStart = Date.now();
    lastBlowAt = 0;
    blowCalStarted = false;
    calibrating = true;
    triedPlainAudio = false;
    thresholdLevel = null;
    blowFallback = !micAllowed || micStatus === "blocked" || micStatus === "unavailable";
    if (micAllowed) void openMic();
  }

  /** A fresh breath meter (new stream and context). `fromGesture`: the player tapped for it. */
  async function reopenMic(fromGesture: boolean, rawAudio = true): Promise<void> {
    closeMic(); // a retry starts from a fresh stream and context
    mic = new CampfireMic();
    if (fromGesture) mic.unlock();
    micStatus = "idle";
    micDead = false;
    if (await openMic(fromGesture, rawAudio)) {
      if (fromGesture) {
        localMicGranted = true;
        sessionMicGranted = true;
      }
      blowFallback = false;
      blowStageStart = Date.now();
      lastBlowAt = 0;
      blowCalStarted = false;
    }
  }

  /** "Turn on mic" / "Tap to turn the mic back on" — from a tap, so the AudioContext may start too. */
  function enableMic(): Promise<void> {
    return reopenMic(true);
  }

  // ── Back from the background / an interruption ────────────────────────────
  let media: MediaResumeWatcher | null = null;

  function onMediaResume(r: MediaResumeReport): void {
    const needsMic = micAllowed && (setupStage === "strike" || setupStage === "blow");
    const m = mic;
    if (m && (m.ended || (!!m.mediaStream && r.endedStreams.includes(m.mediaStream)))) {
      // The phone ended the track while we were away: drop it, and open a
      // fresh one now if this stage listens (otherwise the next Strike does).
      closeMic();
      if (needsMic) void reopenMic(false);
    } else if (micStatus === "needs_tap" && r.resumed && needsMic) {
      void reopenMic(false); // it was asked for while hidden: try again now
    } else if (m?.audioContext && r.stalledContexts.includes(m.audioContext)) {
      // Without a tap it stays stopped; the "light your breath meter" button shows.
      void resumeAudioContext(m.audioContext);
    }
    if (!r.resumed) return;
    // Time spent away is not "no blow / no shake": restart the grace windows.
    const now = Date.now();
    if (setupStage === "blow") blowStageStart = now;
    if (setupStage === "shake") {
      shakeStageStart = now;
      motionStalled = false;
    }
    window.removeEventListener("devicemotion", onMotion);
    window.addEventListener("devicemotion", onMotion);
  }

  /** "Tap to light your breath meter": resume a suspended AudioContext. */
  function unlockBreath(): void {
    mic?.unlock();
    blowStageStart = Date.now();
    setTimeout(() => {
      if (mic && mic.state !== "running") blowFallback = true;
    }, 600);
  }

  function blowTap(): void {
    if (!canInput("blow")) return;
    room.send("game_input", { action: "fire_blow_tap" });
    local.add(GAINS.blowTap, Date.now());
    refreshDisplay();
    gustKey++;
  }

  // ── Shake: motion ─────────────────────────────────────────────────────────
  let localMotionGranted = sessionMotionGranted;
  let motionListening = false;
  let lastMotionEventAt = 0;
  let shakeStageStart = 0;
  let lastShakeAt = 0;
  let motionStalled = false;
  let shakeFallback = false;
  let motionNote = "";
  let wiggleKey = 0;

  $: motionAllowed = me?.motionPermission === "granted" || localMotionGranted;
  $: canRequestMotion =
    typeof window !== "undefined" &&
    typeof (window as unknown as { DeviceMotionEvent?: { requestPermission?: unknown } }).DeviceMotionEvent
      ?.requestPermission === "function";
  $: showMotionEnable = !motionAllowed || (motionStalled && canRequestMotion);

  function refreshMotionListening(): void {
    // iOS needs DeviceMotionEvent.requestPermission() in this page session.
    motionListening = motionAllowed && isMotionPermissionGrantedThisSession();
  }

  function enterShake(): void {
    shakeStageStart = Date.now();
    lastShakeAt = 0;
    motionStalled = false;
    refreshMotionListening();
    shakeFallback = !motionAllowed;
  }

  function onMotion(e: DeviceMotionEvent): void {
    const now = Date.now();
    lastMotionEventAt = now;
    if (motionListening && reported.get("motion") === false) reportSensor("motion", true);
    if (!motionListening || !canInput("shake")) return;
    const ax = e.accelerationIncludingGravity?.x ?? 0;
    const ay = e.accelerationIncludingGravity?.y ?? 0;
    const az = e.accelerationIncludingGravity?.z ?? 0;
    const mag = Math.sqrt(ax * ax + ay * ay + az * az) / 9.81;
    if (mag > 1.45 && now - lastShakeAt > 220) {
      lastShakeAt = now;
      const magnitude = Math.min(2.5, mag);
      room.send("game_input", { action: "fire_shake", magnitude });
      local.add(shakeGain(magnitude), now);
      refreshDisplay();
      shakeKey++;
      wiggleKey++;
      impactHaptic("light");
      playShakeFan();
    }
  }

  /** "Turn on motion" — iOS asks from this tap; elsewhere it just listens. */
  async function enableMotion(): Promise<void> {
    const motion =
      typeof DeviceMotionEvent !== "undefined"
        ? (DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> })
        : null;
    try {
      if (typeof motion?.requestPermission === "function") {
        const result = await motion.requestPermission();
        if (result !== "granted") {
          motionNote = "Motion is blocked on this phone.";
          shakeFallback = true;
          reportSensor("motion", false);
          return;
        }
        markMotionPermissionGranted();
      }
      localMotionGranted = true;
      sessionMotionGranted = true;
      motionListening = true;
      motionStalled = false;
      motionNote = "";
      shakeStageStart = Date.now();
      lastShakeAt = 0;
      reportSensor("motion", true);
    } catch {
      motionNote = "Couldn't turn on motion here.";
      shakeFallback = true;
      reportSensor("motion", false);
    }
  }

  function shakeTap(): void {
    if (!canInput("shake")) return;
    unlockFireAudio();
    playShakeFan();
    room.send("game_input", { action: "fire_shake_tap" });
    local.add(GAINS.shakeTap, Date.now());
    refreshDisplay();
    shakeKey++;
    wiggleKey++;
  }

  // ── Douse ─────────────────────────────────────────────────────────────────
  let douseCount = 0;
  let drops: Array<{ id: number; x: number }> = [];
  let dropSeq = 0;

  function douse(): void {
    if (!canInput("extinguish")) return;
    unlockFireAudio();
    playDouseSizzle();
    room.send("game_input", { action: "fire_tap" });
    douseCount++;
    local.add(GAINS.extinguishTap, Date.now());
    refreshDisplay();
    dropKey++;
    drops = [...drops.slice(-5), { id: ++dropSeq, x: 30 + ((dropSeq * 37) % 40) }];
  }

  function removeDrop(id: number): void {
    drops = drops.filter((d) => d.id !== id);
  }

  function onTapKey(e: KeyboardEvent, action: () => void): void {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    action();
  }

  // ── Per-stage setup ───────────────────────────────────────────────────────
  let setupStage: FireStage | null = null;

  function syncStageSetup(): void {
    const stage = phase === "active" && !myFinished ? myStage : null;
    if (stage === setupStage) return;
    const prev = setupStage;
    setupStage = stage;
    if (prev === "blow" || stage === null || (stage !== "strike" && stage !== "blow")) closeMic();
    if (stage === "strike" && micAllowed) void openMic(); // any permission prompt lands now, not mid-blow
    if (stage === "blow") enterBlow();
    if (stage === "shake") enterShake();
  }

  // ── Watchdogs + timer ─────────────────────────────────────────────────────
  function uiTick(): void {
    const now = Date.now();
    timeLeftMs = endAt > 0 ? Math.max(0, endAt - now) : 0;
    if (phase !== "active" || myFinished) return;
    if (myStage === "blow") {
      needsUnlock = micStatus === "ready" && !!mic && mic.state === "suspended";
      if (!blowFallback && !calibrating && !needsUnlock && micStatus !== "opening" && now - Math.max(blowStageStart, lastBlowAt) > NO_INPUT_MS) {
        blowFallback = true;
      }
    } else if (myStage === "shake") {
      const stalled = motionListening && now - Math.max(shakeStageStart, lastMotionEventAt) > MOTION_STALL_MS;
      if (stalled !== motionStalled) motionStalled = stalled;
      if (stalled) reportSensor("motion", false);
      if (!shakeFallback && (stalled || now - Math.max(shakeStageStart, lastShakeAt) > NO_INPUT_MS)) shakeFallback = true;
    }
  }

  // ── Messages ──────────────────────────────────────────────────────────────
  function applyMine(mine: FirePlayerSnapshot, fresh: boolean): void {
    const stage = isFireStage(mine.stage) ? mine.stage : "strike";
    if (fresh || mine.stageIndex !== myStageIndex) {
      myStageIndex = mine.stageIndex;
      myStage = stage;
      local.reset(mine.current);
    } else {
      local.sync(mine.current, Date.now());
    }
    myTarget = mine.target;
    if (mine.finished && !myFinished) {
      myFinished = true;
      myPlace = mine.place ?? myPlace;
      myTimeMs = mine.timeMs ?? myTimeMs;
    }
    if (myFinished) phase = "finished";
    refreshDisplay();
  }

  function countFinished(players: FirePlayerSnapshot[]): void {
    racerCount = players.length;
    finishedCount = players.filter((p) => p.finished).length;
  }

  function showBanner(stage: FireStage, stageIndex: number): void {
    banner = { key: ++bannerSeq, word: STAGE_META[stage].done, stage, next: FIRE_STAGES[stageIndex + 1] ?? null };
    if (bannerTimer) clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => { banner = null; }, 1200);
  }

  onMount(() => {
    refreshMotionListening();
    media = watchMediaResume({ onResume: onMediaResume });

    unsubs.push(room.onMessage("fire_round_start", (d: FireRoundStartMsg) => {
      const now = Date.now();
      endAt = now + initialRemainingMs(d, now);
      lastCall = !!d.lastCall;
      totalStages = d.totalStages || FIRE_STAGES.length;
      stageTargets = Array.isArray(d.stageTargets) ? d.stageTargets : [];
      countFinished(d.players);
      strikeCount = 0;
      douseCount = 0;
      drops = [];
      banner = null;
      celebrated.clear();
      showConfetti = false;
      endReason = null;
      myFinished = false;
      myPlace = 0;
      myTimeMs = 0;
      uiTick();

      const mine = d.players.find((p) => p.playerId === me?.id);
      if (!mine) {
        // Not in this round (bracket-eliminated, no heat this wave, or
        // joined mid-game): no dead controls.
        phase = "spectating";
        myStageIndex = 0;
        myStage = "strike";
        myTarget = 0;
        local.reset(0);
        refreshDisplay();
        syncStageSetup();
        return;
      }
      phase = "active";
      applyMine(mine, true);
      syncStageSetup();
    }));

    unsubs.push(room.onMessage("fire_update", (d: FireUpdateMsg) => {
      endAt = reanchorEnd(endAt, Date.now(), d.timeLeftMs);
      if (d.lastCall && !lastCall && phase === "active" && !myFinished) warningHaptic();
      lastCall = !!d.lastCall;
      countFinished(d.players);
      if (phase !== "active" && phase !== "finished") return;
      const mine = d.players.find((p) => p.playerId === me?.id);
      if (!mine) return;
      applyMine(mine, false);
      syncStageSetup();
    }));

    unsubs.push(room.onMessage("fire_player_stage_complete", (d: FireStageCompleteMsg) => {
      if (!isFireStage(d.stage) || celebrated.has(d.stageIndex)) return;
      celebrated.add(d.stageIndex);
      showBanner(d.stage, d.stageIndex);
      successHaptic();
      playStageComplete(d.stage);
      if (d.stage === "extinguish") puffKey++;
      // Move on now so the next stage's controls don't wait for fire_update.
      if (d.stageIndex === myStageIndex && d.stageIndex + 1 < FIRE_STAGES.length) {
        myStageIndex = d.stageIndex + 1;
        myStage = FIRE_STAGES[myStageIndex];
        myTarget = stageTargets[myStageIndex] ?? myTarget;
        local.reset(0);
        refreshDisplay();
        syncStageSetup();
      }
    }));

    unsubs.push(room.onMessage("fire_player_finished", (d: FireFinishedMsg) => {
      myFinished = true;
      phase = "finished";
      myPlace = typeof d.place === "number" ? d.place : 0;
      myTimeMs = typeof d.timeMs === "number" ? d.timeMs : 0;
      syncStageSetup();
      playFireFinish(myPlace === 1);
      if (myPlace === 1) {
        showConfetti = true;
        void vibrate([40, 60, 40, 60, 120]);
      } else {
        successHaptic();
      }
    }));

    unsubs.push(room.onMessage("fire_round_end", (d: FireRoundEndMsg) => {
      endAt = 0;
      endReason = d.reason ?? (d.allFinished ? "all_finished" : "time_up");
      const mine = d.playerResults.find((r) => r.playerId === me?.id);
      if (mine) {
        endStages = mine.stagesCompleted;
        if (mine.finished) {
          myFinished = true;
          myPlace = mine.rank ?? myPlace;
          myTimeMs = mine.timeMs ?? myTimeMs;
        }
      }
      if (phase !== "spectating") phase = "round_end";
      syncStageSetup();
    }));

    // Theme #1: if this phone remounted mid-round (page refresh), the
    // one-shot `fire_round_start` has already been broadcast. Ask the server
    // to re-send the current round state so we don't sit on "waiting".
    requestRoundState(room);

    soundOn = fireSoundEnabled();
    removeAudioUnlock = installFireAudioUnlock();
    window.addEventListener("devicemotion", onMotion);
    uiTimer = setInterval(uiTick, 200);
  });

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setFireSoundEnabled(soundOn);
  }

  onDestroy(() => {
    if (uiTimer) clearInterval(uiTimer);
    if (bannerTimer) clearTimeout(bannerTimer);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    closeMic();
    media?.stop();
    media = null;
    window.removeEventListener("devicemotion", onMotion);
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<svelte:window bind:innerHeight />

<div
  class="cf-phone theme-dark"
  style="--game-accent: #ffc94a; --game-accent-strong: #f59e0b;"
  data-testid="fire-phone"
  data-phase={phase}
  data-stage={myStage}
>
  <header class="cf-head">
    <span class="cf-brand"><Icon name="mark-fire-match-blow-shake" size={26} /><span class="cf-title">Camp Fire</span></span>
    <div class="flex items-center gap-2">
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        aria-pressed={soundOn}
        aria-label={soundOn ? "Sound on (tap to mute)" : "Sound off (tap to unmute)"}
        on:click={toggleSound}
        data-testid="fire-sound"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.15em" />
      </button>
      {#if timerVisible}
        <span class="cf-timer" class:low={secs <= 10} class:last={lastCall} data-testid="fire-timer" role="timer" aria-label="{secs} seconds left">
          <Icon name="timer" size="1.05em" />
          {#if lastCall}<span class="cf-timer-tag">Last call</span>{/if}
          <span class="cf-timer-num">{secs}</span>
        </span>
      {/if}
    </div>
  </header>

  <ol class="cf-chips" aria-label="Stages">
    {#each FIRE_STAGES as st, i}
      {@const done = i < myStageIndex || myFinished}
      {@const current = i === myStageIndex && phase === "active" && !myFinished}
      <li class="cf-chip" class:done class:current data-testid="fire-chip-{st}" aria-current={current ? "step" : undefined}>
        <span class="cf-chip-disc">
          <Icon name={STAGE_META[st].icon} size={22} />
          {#if done}<span class="cf-chip-check"><Icon name="check" size={15} /></span>{/if}
        </span>
        <span class="cf-chip-label">{STAGE_META[st].short}</span>
      </li>
    {/each}
  </ol>

  <div class="cf-stage">
    <div class="cf-fire" style="width:{fireW}px; height:{fireH}px">
      <CampfireCanvas
        intensity={visual.intensity}
        kindling={visual.kindling}
        steam={visual.steam}
        width={fireW}
        height={fireH}
        {sparkKey}
        {gustKey}
        {shakeKey}
        {dropKey}
        {puffKey}
      />
      {#if blowingNow && canInput("blow")}
        <div class="cf-wind" aria-hidden="true">
          <span style="top:30%"></span><span style="top:48%; animation-delay:120ms"></span><span style="top:64%; animation-delay:240ms"></span>
        </div>
      {/if}
      {#each drops as d (d.id)}
        <span class="cf-drop" style="left:{d.x}%" aria-hidden="true" on:animationend={() => removeDrop(d.id)}><Icon name="drop" size={26} /></span>
      {/each}
      {#if banner}
        {#key banner.key}
          <div class="cf-banner" data-testid="fire-stage-done" data-stage={banner.stage} role="status">
            <span class="cf-banner-word">{banner.word}</span>
            {#if banner.next}
              <span class="cf-banner-next"><Icon name={STAGE_META[banner.next].icon} size={30} /></span>
            {/if}
          </div>
        {/key}
      {/if}
    </div>

    {#if canInput("blow") && micStatus === "ready" && !micDead}
      <div class="cf-meter" class:hot={blowingNow} data-testid="fire-blow-meter" aria-hidden="true">
        <span class="cf-meter-track">
          <span class="cf-meter-fill" style="transform: scaleY({meterLevel})"></span>
          {#if thresholdLevel !== null}<span class="cf-meter-tick" style="bottom: {thresholdLevel * 100}%"></span>{/if}
        </span>
        <Icon name="mic" size={18} />
      </div>
    {/if}
  </div>

  {#if phase === "active" && !myFinished}
    <section class="cf-info" data-testid="fire-stage" data-stage={myStage}>
      <p class="cf-stage-title">{meta.title}</p>
      <p class="cf-stage-hint">{meta.hint}</p>
      <div class="cf-bar" data-testid="fire-progress" role="progressbar" aria-label="Stage progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span class="cf-bar-fill" class:water={myStage === "extinguish"} style="transform: scaleX({progress})"></span>
      </div>
      <p class="cf-bar-meta"><span>{pct}%</span><span>Stage {myStageIndex + 1}/{totalStages}</span></p>
    </section>

    <section class="cf-controls">
      {#if myStage === "strike" && micStatus === "needs_tap"}
        <button type="button" class="btn btn-warning btn-block mb-3" data-testid="fire-mic-rearm" on:click={enableMic}>
          <Icon name="mic" mono /> Tap to turn the mic back on
        </button>
      {/if}
      {#if myStage === "strike"}
        <div
          bind:this={stripEl}
          class="cf-striker"
          role="button"
          tabindex="0"
          aria-label="Strike the match: swipe across the striker, or tap it"
          data-testid="fire-strike-btn"
          on:pointerdown={onStrikeDown}
          on:pointermove={onStrikeMove}
          on:pointerup={onStrikeUp}
          on:pointercancel={onStrikeCancel}
          on:keydown={onStrikeKey}
        >
          <span class="cf-striker-band" aria-hidden="true"></span>
          <span class="cf-striker-match" style="left:{matchX * 100}%" aria-hidden="true"><Icon name="match" size={44} /></span>
          <span class="cf-striker-hint"><Icon name="swipe" size={18} /> Swipe to strike <b>{strikeCount}</b></span>
          {#each stripSparks as sp (sp.id)}
            <span class="cf-strip-spark" style="left:{sp.x}px; top:{sp.y}px" aria-hidden="true" on:animationend={() => removeStripSpark(sp.id)}>
              {#each [0, 72, 144, 216, 288] as a}<i style="--a:{a}deg"></i>{/each}
            </span>
          {/each}
        </div>

      {:else if myStage === "blow"}
        <div class="cf-sensor" data-testid="fire-blow-status">
          {#if micStatus === "ready" && !micDead}
            {#if needsUnlock}
              <button type="button" class="btn btn-warning btn-block" data-testid="fire-mic-unlock" on:click={unlockBreath}>
                <Icon name="mic" mono /> Tap to light your breath meter
              </button>
            {:else}
              <p class="cf-status" class:live={blowingNow}>
                {calibrating ? "Listening to the room…" : blowingNow ? "That's it — keep blowing!" : "Blow at the bottom of your phone"}
              </p>
            {/if}
          {:else if micStatus === "opening"}
            <p class="cf-status">Opening your mic…</p>
          {:else if micStatus === "needs_tap"}
            <button type="button" class="btn btn-warning btn-block" data-testid="fire-mic-rearm" on:click={enableMic}>
              <Icon name="mic" mono /> Tap to turn the mic back on
            </button>
          {/if}

          {#if blowFallback}
            <div class="panel cf-fallback" data-testid="fire-blow-fallback">
              <p class="cf-fallback-text">
                {#if !micAllowed}
                  Your mic is off — you skipped it in the lobby. Turn it on, or tap fast to blow (slower).
                {:else if micOff}
                  {micNote || "Your mic isn't working."} Tap fast to blow instead.
                {:else}
                  Having trouble blowing? Tap fast to blow instead — blowing is quicker.
                {/if}
              </p>
              {#if micOff}
                <button type="button" class="btn btn-secondary btn-block" data-testid="fire-enable-mic" on:click={enableMic}>
                  <Icon name="mic" /> {micAllowed ? "Try the mic again" : "Turn on mic"}
                </button>
              {/if}
              <button
                type="button"
                class="btn btn-primary btn-lg btn-block"
                style="touch-action:manipulation"
                data-testid="fire-blow-tap-btn"
                on:pointerdown|preventDefault={blowTap}
                on:keydown={(e) => onTapKey(e, blowTap)}
              ><Icon name="wind" mono /> Tap fast to blow</button>
            </div>
          {/if}
        </div>

      {:else if myStage === "shake"}
        <div class="cf-sensor" data-testid="fire-shake-status">
          {#if motionAllowed && !motionStalled}
            <p class="cf-status" class:live={wiggleKey > 0}>
              {#key wiggleKey}<span class="cf-wiggle"><Icon name="motion" size={26} /></span>{/key}
              {wiggleKey > 0 ? "Keep shaking!" : "Shake your phone!"}
            </p>
          {/if}
          {#if shakeFallback || showMotionEnable}
            <div class="panel cf-fallback" data-testid="fire-shake-fallback">
              <p class="cf-fallback-text">
                {#if !motionAllowed}
                  Motion is off — you skipped it in the lobby. Turn it on, or tap fast to fan (slower).
                {:else if motionNote}
                  {motionNote} Tap fast to fan instead.
                {:else}
                  No shake detected? Tap fast to fan — shaking is quicker.
                {/if}
              </p>
              {#if showMotionEnable}
                <button type="button" class="btn btn-secondary btn-block" data-testid="fire-enable-motion" on:click={enableMotion}>
                  <Icon name="motion" /> {motionAllowed ? "Turn motion back on" : "Turn on motion"}
                </button>
              {/if}
              {#if shakeFallback}
                <button
                  type="button"
                  class="btn btn-primary btn-lg btn-block"
                  style="touch-action:manipulation"
                  data-testid="fire-shake-tap-btn"
                  on:pointerdown|preventDefault={shakeTap}
                  on:keydown={(e) => onTapKey(e, shakeTap)}
                ><Icon name="motion" mono /> Tap fast to fan</button>
              {/if}
            </div>
          {/if}
        </div>

      {:else}
        <button
          type="button"
          class="btn btn-lg btn-block cf-water"
          style="touch-action:manipulation"
          data-testid="fire-extinguish-btn"
          on:pointerdown|preventDefault={douse}
          on:keydown={(e) => onTapKey(e, douse)}
        ><Icon name="drop" mono size="1.4em" /> Douse it! <b>{douseCount}</b></button>
      {/if}
    </section>

  {:else if phase === "finished"}
    <section class="cf-card animate-pop-in" data-testid="fire-finished" data-place={myPlace}>
      {#if myPlace >= 1 && myPlace <= 3}
        <IconTile name={medalIcon(myPlace)} size="4.25rem" label="{ordinal(myPlace)} place" />
      {:else if myPlace > 3}
        <span class="cf-place">{ordinal(myPlace)}</span>
      {/if}
      <p class="cf-card-head">{myPlace > 0 ? `${ordinal(myPlace)}!` : "Fire's out!"} <span class="cf-card-time">{formatSecs(myTimeMs)}</span></p>
      <p class="cf-card-sub">
        {#if othersLeft > 0}
          {lastCall ? `Last call — ${othersLeft} still going` : `Waiting for ${othersLeft} other${othersLeft === 1 ? "" : "s"}…`}
        {:else}
          Everyone's done!
        {/if}
      </p>
    </section>

  {:else if phase === "spectating"}
    <section class="cf-card" data-testid="fire-spectating">
      <p class="cf-card-head">
        {#if me?.isEliminated}You're out of the bracket{:else if isBracket}Sitting out this wave{:else}You'll join next round{/if}
      </p>
      <p class="cf-card-sub">Watch the fires on the TV.</p>
    </section>

  {:else if phase === "round_end"}
    <section class="cf-card" data-testid="fire-round-end">
      {#if myFinished}
        <p class="cf-card-head">{myPlace > 0 ? `${ordinal(myPlace)} place` : "Fire's out!"} <span class="cf-card-time">{formatSecs(myTimeMs)}</span></p>
        <p class="cf-card-sub">Round complete</p>
      {:else}
        <p class="cf-card-head cf-late">{endReason === "last_call" ? "Last call's over!" : "Time's up!"}</p>
        <p class="cf-card-sub">Stages done: {Math.min(endStages, totalStages)}/{totalStages}</p>
      {/if}
    </section>

  {:else}
    <section class="cf-card" data-testid="fire-waiting">
      <p class="cf-card-sub">Gather round — the race starts in a moment…</p>
    </section>
  {/if}

  {#if showConfetti}<Confetti />{/if}
</div>

<style>
  .cf-phone {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    padding: 0.75rem 1rem 1rem;
    overflow: hidden;
    color: var(--text-primary);
    background:
      radial-gradient(circle at 18% 9%, rgba(255, 243, 196, 0.85) 0 1px, transparent 1.6px),
      radial-gradient(circle at 74% 6%, rgba(255, 243, 196, 0.7) 0 1px, transparent 1.6px),
      radial-gradient(circle at 88% 22%, rgba(255, 243, 196, 0.6) 0 1px, transparent 1.6px),
      radial-gradient(circle at 34% 18%, rgba(255, 243, 196, 0.5) 0 0.8px, transparent 1.4px),
      radial-gradient(ellipse 70% 40% at 50% 46%, rgba(255, 140, 50, 0.16), transparent 70%),
      linear-gradient(180deg, #14163f 0%, #241638 48%, #2c1408 100%);
  }

  .cf-head {
    width: 100%;
    max-width: 24rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    min-height: 2.5rem;
  }
  .cf-brand { display: inline-flex; align-items: center; gap: 0.45rem; }
  .cf-title {
    font-family: var(--font-display);
    font-size: 1.6rem;
    letter-spacing: 0.04em;
    line-height: 1;
    color: #ffd98a;
  }
  .cf-timer {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.3rem 0.75rem;
    border-radius: 9999px;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.16);
  }
  .cf-timer-num { font-size: 1.15rem; min-width: 1.6ch; text-align: right; }
  .cf-timer.low .cf-timer-num { color: #ffb4a8; }
  .cf-timer.last { background: rgba(255, 138, 61, 0.22); border-color: var(--pop-orange); animation: cf-breathe 1s ease-in-out infinite alternate; }
  .cf-timer-tag { font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.08em; color: #ffd0a8; }

  .cf-chips {
    display: flex;
    gap: 0.9rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .cf-chip { display: flex; flex-direction: column; align-items: center; gap: 0.2rem; }
  .cf-chip-disc {
    position: relative;
    display: grid;
    place-items: center;
    width: 2.6rem;
    height: 2.6rem;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.07);
    border: 2px solid rgba(255, 255, 255, 0.14);
    opacity: 0.55;
    transition: opacity 200ms ease, transform 200ms ease;
  }
  .cf-chip.done .cf-chip-disc { opacity: 0.85; border-color: rgba(182, 242, 74, 0.6); }
  .cf-chip.current .cf-chip-disc {
    opacity: 1;
    border-color: var(--game-accent);
    background: rgba(255, 201, 74, 0.16);
    animation: cf-chip-pulse 1.1s ease-in-out infinite alternate;
  }
  .cf-chip-check { position: absolute; right: -0.35rem; bottom: -0.3rem; line-height: 0; }
  .cf-chip-label { font-size: 0.68rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-muted); }
  .cf-chip.current .cf-chip-label { color: #ffd98a; }

  .cf-stage { position: relative; width: 100%; max-width: 24rem; display: flex; align-items: center; justify-content: center; flex: none; }
  .cf-fire { position: relative; flex: none; }

  .cf-wind { position: absolute; inset: 0; pointer-events: none; overflow: hidden; }
  .cf-wind span {
    position: absolute;
    left: 0;
    width: 46%;
    height: 3px;
    border-radius: 9999px;
    background: linear-gradient(90deg, transparent, rgba(207, 232, 255, 0.85), transparent);
    animation: cf-wind 520ms ease-out infinite;
  }

  .cf-drop {
    position: absolute;
    top: 0;
    line-height: 0;
    pointer-events: none;
    animation: cf-drop 520ms cubic-bezier(0.45, 0, 0.9, 0.6) both;
  }

  .cf-banner {
    position: absolute;
    left: 50%;
    top: 34%;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.35rem 0.9rem 0.35rem 1.1rem;
    border-radius: 9999px;
    background: rgba(18, 14, 40, 0.82);
    border: 2px solid var(--pop-lime);
    box-shadow: 0 10px 30px -12px rgba(182, 242, 74, 0.6);
    transform: translateX(-50%);
    animation: cf-banner 1.2s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
    white-space: nowrap;
    pointer-events: none;
  }
  .cf-banner-word { font-family: var(--font-display); font-size: 2rem; line-height: 1; letter-spacing: 0.04em; color: var(--pop-lime); }
  .cf-banner-next { line-height: 0; animation: cf-next 520ms 180ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both; }

  .cf-meter { position: absolute; right: 0.5rem; top: 50%; transform: translateY(-50%); display: flex; flex-direction: column; align-items: center; gap: 0.35rem; }
  .cf-meter-track {
    position: relative;
    width: 0.9rem;
    height: 7.5rem;
    border-radius: 9999px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.1);
    border: 1px solid rgba(255, 255, 255, 0.18);
  }
  .cf-meter-fill {
    position: absolute;
    inset: 0;
    background: linear-gradient(0deg, #5ad1ff, #cfe8ff);
    transform-origin: bottom;
    transition: transform 60ms linear;
  }
  .cf-meter.hot .cf-meter-fill { background: linear-gradient(0deg, #0e8a80, var(--pop-teal)); }
  .cf-meter-tick { position: absolute; left: -2px; right: -2px; height: 2px; background: #fff; box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.4); }

  .cf-info { width: 100%; max-width: 24rem; text-align: center; }
  .cf-stage-title { font-family: var(--font-display); font-size: 1.85rem; line-height: 1; letter-spacing: 0.04em; color: #ffd98a; }
  .cf-stage-hint { margin-top: 0.15rem; font-size: 0.85rem; color: var(--text-muted); }
  .cf-bar {
    position: relative;
    height: 0.75rem;
    margin-top: 0.5rem;
    border-radius: 9999px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.1);
  }
  .cf-bar-fill {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: linear-gradient(90deg, #ff5a1f, #ffc94a);
    transform-origin: left;
    transition: transform 160ms ease-out;
  }
  .cf-bar-fill.water { background: linear-gradient(90deg, #1d6fe0, #3cf2dc); }
  .cf-bar-meta { display: flex; justify-content: space-between; margin-top: 0.25rem; font-size: 0.75rem; color: var(--text-faint); }

  .cf-controls { width: 100%; max-width: 24rem; }

  .cf-striker {
    position: relative;
    height: 7.25rem;
    border-radius: 1.25rem;
    overflow: hidden;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
    cursor: grab;
    background: linear-gradient(180deg, #3a2414, #24150b);
    border: 2px solid rgba(255, 201, 74, 0.45);
    box-shadow: 0 5px 0 0 #140b05, inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }
  .cf-striker:focus-visible { outline: 3px solid var(--game-accent); outline-offset: 3px; }
  .cf-striker-band {
    position: absolute;
    left: 0.75rem;
    right: 0.75rem;
    top: 50%;
    height: 2.4rem;
    border-radius: 0.6rem;
    transform: translateY(-50%);
    background:
      repeating-linear-gradient(115deg, rgba(0, 0, 0, 0.28) 0 3px, transparent 3px 7px),
      linear-gradient(180deg, #a0412a, #6e2a1a);
    box-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.45);
  }
  .cf-striker-match {
    position: absolute;
    top: 50%;
    line-height: 0;
    transform: translate(-50%, -50%) rotate(-30deg);
    transition: left 60ms linear;
    filter: drop-shadow(0 3px 2px rgba(0, 0, 0, 0.5));
  }
  .cf-striker-hint {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0.4rem;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    font-size: 0.8rem;
    font-weight: 700;
    color: #ffe2b0;
    pointer-events: none;
  }
  .cf-striker-hint b { font-variant-numeric: tabular-nums; color: #fff; }
  .cf-strip-spark { position: absolute; width: 0; height: 0; pointer-events: none; animation: cf-fade 420ms linear both; }
  .cf-strip-spark i {
    position: absolute;
    left: -3px;
    top: -3px;
    width: 6px;
    height: 6px;
    border-radius: 9999px;
    background: #ffe680;
    box-shadow: 0 0 6px #ffb02e;
    animation: cf-spark 420ms ease-out both;
  }

  .cf-sensor { display: flex; flex-direction: column; gap: 0.6rem; }
  .cf-status {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    min-height: 2.75rem;
    font-weight: 700;
    color: var(--text-secondary);
    text-align: center;
  }
  .cf-status.live { color: var(--pop-teal); }
  .cf-wiggle { display: inline-flex; line-height: 0; animation: cf-wiggle 240ms ease-in-out both; }
  .cf-fallback { display: flex; flex-direction: column; gap: 0.55rem; padding: 0.8rem; }
  .cf-fallback-text { font-size: 0.88rem; color: var(--text-secondary); text-align: center; }

  .cf-water {
    --btn-depth: 4px;
    --btn-edge: #0a5a6e;
    color: #ffffff;
    font-size: 1.3rem;
    min-height: 4.5rem;
    text-shadow: 0 1px 2px rgba(0, 40, 50, 0.35);
    background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.16), rgba(255, 255, 255, 0) 55%), var(--tile-teal-gradient);
  }
  .cf-water b { font-variant-numeric: tabular-nums; }

  .cf-card { display: flex; flex-direction: column; align-items: center; gap: 0.45rem; text-align: center; margin-top: 0.25rem; }
  .cf-card-head { font-family: var(--font-display); font-size: 2.3rem; line-height: 1; letter-spacing: 0.04em; color: var(--pop-lime); }
  .cf-card-head.cf-late { color: #ffb4a8; }
  .cf-card-time { color: #ffd98a; margin-left: 0.25rem; }
  .cf-card-sub { color: var(--text-muted); font-size: 0.95rem; }
  .cf-place {
    display: grid;
    place-items: center;
    min-width: 4.25rem;
    height: 4.25rem;
    padding: 0 0.6rem;
    border-radius: 1.4rem;
    font-family: var(--font-display);
    font-size: 2rem;
    color: #ffd98a;
    background: rgba(255, 201, 74, 0.14);
    border: 2px solid rgba(255, 201, 74, 0.45);
  }

  @keyframes cf-breathe { from { opacity: 0.8; } to { opacity: 1; } }
  @keyframes cf-chip-pulse { from { transform: scale(1); } to { transform: scale(1.09); } }
  @keyframes cf-wind {
    0% { opacity: 0; transform: translateX(-40%); }
    30% { opacity: 1; }
    100% { opacity: 0; transform: translateX(160%); }
  }
  @keyframes cf-drop {
    0% { opacity: 0; transform: translate(-50%, -30px) scale(0.8); }
    20% { opacity: 1; }
    100% { opacity: 0; transform: translate(-50%, 110px) scale(1); }
  }
  @keyframes cf-banner {
    0% { opacity: 0; transform: translateX(-50%) scale(0.6); }
    18% { opacity: 1; transform: translateX(-50%) scale(1.08); }
    30% { transform: translateX(-50%) scale(1); }
    80% { opacity: 1; transform: translateX(-50%) translateY(0); }
    100% { opacity: 0; transform: translateX(-50%) translateY(-14px); }
  }
  @keyframes cf-next { from { opacity: 0; transform: scale(0.6); } to { opacity: 1; transform: scale(1); } }
  @keyframes cf-spark {
    from { opacity: 1; transform: rotate(var(--a)) translateX(0); }
    to { opacity: 0; transform: rotate(var(--a)) translateX(30px); }
  }
  @keyframes cf-fade { from { opacity: 1; } to { opacity: 1; } }
  @keyframes cf-wiggle {
    0%, 100% { transform: rotate(0deg); }
    25% { transform: rotate(-16deg); }
    75% { transform: rotate(16deg); }
  }

  @media (prefers-reduced-motion: reduce) {
    .cf-chip.current .cf-chip-disc,
    .cf-timer.last { animation: none; }
    .cf-wind { display: none; }
    /* Shown still for its 1.2 s, then removed. */
    .cf-banner,
    .cf-banner-next { animation: none; }
  }
</style>
