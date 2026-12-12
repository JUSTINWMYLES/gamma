<script lang="ts">
  /**
   * Phone game component for "Escape A Maze" (registry-04).
   *
   * Two modes:
   * - Individual: a "You" badge in your TV colour, a close-up map around your
   *   runner, and a four-wedge pad (tap or hold an edge to move) — or tilt
   *   steering (Controls sheet; calibrated to how you hold the phone, with
   *   Recenter). The pad stays the default and the fallback.
   * - Team: shake your phone to push the shared runner your way; a tap
   *   button appears only on phones without a motion sensor.
   *
   * Fog round ("lights out", the final round): the close-up map shows only
   * what you've explored (`maze_seen`); in team mode each teammate holds a
   * different quarter of the real map (`maze_role.section`) instead.
   *
   * Sounds (escapeMazeFx.ts, on/off in the Controls sheet / team HUD):
   * footsteps, wall thuds, fog-map reveals, the escape chime.
   *
   * After the race the server holds the round for a short recap
   * (`maze_round_over`): escaped with your place, or "N tiles from the exit",
   * plus this round's points.
   *
   * Server messages listened:
   *   maze_mode, maze_role, maze_generated, maze_positions,
   *   maze_team_positions, maze_wall_bump, maze_you_escaped, maze_timer,
   *   maze_round_over, maze_seen
   */
  import { onMount, onDestroy, tick } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { isMotionPermissionGrantedThisSession, markMotionPermissionGranted } from "../../lib/permissions";
  import { watchMediaResume, type MediaResumeWatcher } from "../../lib/mediaResume";
  import { errorHaptic, impactHaptic, successHaptic } from "../../lib/haptics";
  import { requestRoundState } from "../roundStateSync";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import Modal from "../../components/Modal.svelte";
  import MazeArrow from "../shared/MazeArrow.svelte";
  import EscapeMazeMiniMap from "../shared/EscapeMazeMiniMap.svelte";
  import {
    DIRECTIONS,
    TILE_WALL,
    TILT,
    applyTileDelta,
    directionLabel,
    formatSeconds,
    isMazeDirection,
    medalIcon,
    parseMazeLayout,
    parseSection,
    pieceLabel,
    prefersReducedMotion,
    runnerColor,
    teamColor,
    tiltDirection,
    tiltStepMs,
    type MazeDirection,
    type MazeLayout,
    type MazePhoneRecap,
    type MazeRunnerPosition,
    type MazeSection,
    type MazeTeamMember,
    type MazeTeamPosition,
  } from "../shared/escapeMaze";
  import {
    installMazeAudioUnlock,
    mazeSoundEnabled,
    playBump,
    playEscape,
    playLightsOut,
    playReveal,
    playStep,
    setMazeSoundEnabled,
    unlockMazeAudio,
  } from "../shared/escapeMazeFx";

  export let room: Room;
  export let me: PlayerState | undefined;
  export let state: RoomState | undefined = undefined;

  $: motionGranted = me?.motionPermission === "granted";
  $: myId = room?.sessionId ?? me?.id ?? "";

  const reduced = prefersReducedMotion();

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 8). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase = "waiting" | "playing" | "escaped" | "round_over";
  let subPhase: SubPhase = "waiting";

  // ── Mode state ──────────────────────────────────────────────────

  // G04-2: start from the replicated resolved mode (the old one-shot
  // `maze_mode` broadcast fired before this component mounted), then follow
  // maze_role / maze_mode.
  let gameMode: "individual" | "team" =
    state?.resolvedGameMode === "team" ? "team" : "individual";

  // ── Maze + runners ──────────────────────────────────────────────

  let maze: MazeLayout | null = null;
  let positions: MazeRunnerPosition[] = [];
  let positionsSeen = false;
  let teamPositions: MazeTeamPosition[] = [];

  // Fog round: what this runner has explored (individual), mutated in place.
  let seenMask: Uint8Array | null = null;
  let seenVersion = 0;
  $: fogRound = maze?.variant === "fog";

  /** "Lights out" intro banner at the start of the fog round. */
  let lightsOutKey = 0;
  let lightsOutVisible = false;
  let lightsOutTimer: ReturnType<typeof setTimeout> | null = null;

  $: myPos = positions.find((p) => p.id === myId) ?? null;
  $: myColor = runnerColor(myPos?.color);
  $: others = positions
    .filter((p) => p.id !== myId && !p.escaped)
    .map((p) => ({ x: p.x, y: p.y, color: runnerColor(p.color) }));
  $: runnerCount = positions.length;
  /** Individual round in progress but this phone has no runner (joined late). */
  $: watchingSolo = gameMode === "individual" && positionsSeen && !myPos;

  // ── Team state ──────────────────────────────────────────────────

  let teamId = -1;
  let myDirection = "";
  let teamMembers: MazeTeamMember[] = [];
  /** Team fog round: your quarter of the real map (map stitching). */
  let section: MazeSection | null = null;
  $: myTeam = teamColor(teamId);
  $: myTeamPos = teamPositions.find((t) => t.teamId === teamId) ?? null;
  $: otherTeams = teamPositions
    .filter((t) => t.teamId !== teamId && !t.escaped)
    .map((t) => ({ x: t.x, y: t.y, color: teamColor(t.teamId) }));

  // ── Escape / recap ──────────────────────────────────────────────

  let escaped = false;
  let escapeOrder = 0;
  let escapeTimeMs = 0;
  let shownTimeMs = 0;
  let recap: MazePhoneRecap | null = null;

  // ── Timer ───────────────────────────────────────────────────────

  let timeRemaining = (state?.roundDurationSecs ?? 60) * 1000;
  let finishCount = 0;
  $: timeLeftSecs = Math.ceil(timeRemaining / 1000);

  // ── Feedback ────────────────────────────────────────────────────

  let youDiscEl: HTMLElement | null = null;
  let padEl: HTMLElement | null = null;
  let ringEl: HTMLElement | null = null;
  let litEls: Partial<Record<MazeDirection, SVGPolygonElement | null>> = {};
  let bumpVisible = false;
  let bumpKey = 0;
  let bumpTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBumpHapticAt = 0;

  function flash(el: HTMLElement | null, keyframes: Keyframe[], duration: number) {
    if (!el || reduced || typeof el.animate !== "function") return;
    el.animate(keyframes, { duration, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
  }

  function lightWedge(dir: MazeDirection) {
    const el = litEls[dir];
    if (!el || typeof el.animate !== "function") return;
    el.animate([{ opacity: 0.4 }, { opacity: 0 }], { duration: 180, easing: "ease-out" });
  }

  function showBump(direction?: string) {
    bumpKey += 1;
    bumpVisible = true;
    if (bumpTimer) clearTimeout(bumpTimer);
    bumpTimer = setTimeout(() => (bumpVisible = false), 700);
    const now = Date.now();
    if (now - lastBumpHapticAt > 350) {
      lastBumpHapticAt = now;
      errorHaptic();
    }
    playBump();
    // Tilt: stop rolling into this wall until the player tips another way.
    if (gameMode === "individual" && effectiveMode === "tilt" && direction === tiltDir) tiltBlocked = tiltDir;
    flash(gameMode === "team" ? ringEl : effectiveMode === "tilt" ? tiltRingEl : padEl, [
      { transform: "translateX(0)" },
      { transform: "translateX(-7px)" },
      { transform: "translateX(6px)" },
      { transform: "translateX(-3px)" },
      { transform: "translateX(0)" },
    ], 300);
  }

  // ── Message handlers ────────────────────────────────────────────

  function listen(type: string, fn: (msg: any) => void) {
    unsubs.push(room.onMessage(type, fn));
  }

  onMount(() => {
    media = watchMediaResume({ onHide: onPageHide, onResume: (r) => { if (r.resumed) onPageResume(); } });
    listen("maze_mode", (msg) => {
      gameMode = msg?.mode === "team" ? "team" : "individual";
      if (gameMode !== "team") motionBlockedMsg = "";
    });

    listen("maze_role", (msg) => {
      if (msg?.mode === "team") {
        gameMode = "team";
        // G04-2: a sync for a player without a team carries no roster —
        // never hand `undefined` to the {#each} below.
        teamId = typeof msg.teamId === "number" ? msg.teamId : -1;
        myDirection = typeof msg.direction === "string" ? msg.direction : "";
        teamMembers = Array.isArray(msg.teamMembers) ? msg.teamMembers : [];
        section = parseSection(msg.section);
        if (teamId < 0) {
          stopShakeDetection();
        } else {
          startShakeDetection();
        }
      } else {
        gameMode = "individual";
        teamId = -1;
        section = null;
        motionBlockedMsg = "";
        stopShakeDetection();
      }
      if (subPhase === "waiting") subPhase = "playing";
    });

    listen("maze_generated", (msg) => {
      maze = parseMazeLayout(msg);
      positions = [];
      positionsSeen = false;
      teamPositions = [];
      escaped = false;
      escapeOrder = 0;
      escapeTimeMs = 0;
      recap = null;
      section = null;
      seenMask = maze?.variant === "fog" ? new Uint8Array(maze.width * maze.height) : null;
      seenVersion += 1;
      subPhase = "playing";
      // A new maze: level the tilt again (people hold the phone differently).
      recenterTilt();
      if (maze?.variant === "fog") showLightsOut();
    });

    listen("maze_seen", (msg) => {
      if (!seenMask || !maze) return;
      const reset = msg?.reset === true;
      const fresh = applyTileDelta(seenMask, msg);
      if (fresh.length === 0 && !reset) return;
      seenVersion += 1;
      // "Minimap reveals": a faint shimmer when new ground opens up.
      if (!reset && maze) {
        const tiles = maze.tiles;
        playReveal(fresh.filter((t) => tiles[t] !== TILE_WALL).length);
      }
    });

    listen("maze_positions", (msg) => {
      if (!Array.isArray(msg?.positions)) return;
      const before = myPos;
      positions = msg.positions;
      positionsSeen = true;
      const mine = positions.find((p) => p.id === myId);
      // V1: the "You" badge flashes on every confirmed move.
      if (before && mine && (before.x !== mine.x || before.y !== mine.y)) {
        flash(youDiscEl, [
          { transform: "scale(1)", opacity: 1 },
          { transform: "scale(1.14)", opacity: 0.6 },
          { transform: "scale(1)", opacity: 1 },
        ], 170);
        if (!mine.escaped) playStep();
      }
    });

    listen("maze_team_positions", (msg) => {
      if (!Array.isArray(msg?.teams)) return;
      const before = myTeamPos;
      teamPositions = msg.teams;
      const after = teamPositions.find((t) => t.teamId === teamId);
      if (before && after && (before.x !== after.x || before.y !== after.y) && !after.escaped) playStep();
      // V5: the ring hops your way when the runner moves in your direction.
      if (before && after && isMazeDirection(myDirection)) {
        const dx = after.x - before.x;
        const dy = after.y - before.y;
        const moved = dx === 0 && dy === -1 ? "up" : dx === 0 && dy === 1 ? "down" : dy === 0 && dx === -1 ? "left" : dy === 0 && dx === 1 ? "right" : "";
        if (moved === myDirection) nudgeRing(10);
      }
    });

    listen("maze_wall_bump", (msg) => {
      stopAllRepeats();
      showBump(typeof msg?.direction === "string" ? msg.direction : undefined);
    });

    listen("maze_you_escaped", (msg) => {
      escaped = true;
      escapeOrder = Number(msg?.order) || 0;
      escapeTimeMs = Number(msg?.timeMs) || 0;
      subPhase = "escaped";
      stopShakeDetection();
      stopAllRepeats();
      successHaptic();
      playEscape(escapeOrder);
      countUpEscapeTime();
    });

    listen("maze_timer", (msg) => {
      if (typeof msg?.timeRemaining === "number") timeRemaining = msg.timeRemaining;
      if (typeof msg?.finishCount === "number") finishCount = msg.finishCount;
    });

    listen("maze_round_over", (msg) => {
      if (!msg || typeof msg !== "object") return;
      recap = msg as MazePhoneRecap;
      if (recap.escaped && !escaped) {
        escaped = true;
        escapeOrder = recap.order;
        escapeTimeMs = recap.timeMs;
        shownTimeMs = recap.timeMs;
      }
      timeRemaining = 0;
      subPhase = "round_over";
      stopShakeDetection();
      stopAllRepeats();
    });

    // S52 (theme #1): if we (re)joined mid-round the one-shot maze_* broadcasts
    // already fired, so ask the server to replay the round state or the phone
    // would sit on "Building the maze…" for the rest of the round. Sent after
    // the listeners above are registered.
    requestRoundState(room);

    // Sounds need a gesture to start; a shaking team phone may never tap a
    // button, so any touch anywhere unlocks them.
    const removeUnlock = installMazeAudioUnlock();
    return () => removeUnlock();
  });

  onDestroy(() => {
    media?.stop();
    media = null;
    stopShakeDetection();
    stopAllRepeats();
    stopTilt();
    if (bumpTimer) clearTimeout(bumpTimer);
    if (lightsOutTimer) clearTimeout(lightsOutTimer);
    if (countRaf) cancelAnimationFrame(countRaf);
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Escape time count-up (V4) ───────────────────────────────────

  let countRaf = 0;
  function countUpEscapeTime() {
    if (countRaf) cancelAnimationFrame(countRaf);
    if (reduced || typeof requestAnimationFrame === "undefined") {
      shownTimeMs = escapeTimeMs;
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / 700);
      shownTimeMs = escapeTimeMs * (1 - (1 - t) ** 3);
      countRaf = t < 1 ? requestAnimationFrame(step) : 0;
    };
    shownTimeMs = 0;
    countRaf = requestAnimationFrame(step);
  }

  // ── Wedge pad (individual mode) ─────────────────────────────────

  const WEDGES: Record<MazeDirection, string> = {
    up: "0,0 100,0 50,50",
    right: "100,0 100,100 50,50",
    down: "100,100 0,100 50,50",
    left: "0,100 0,0 50,50",
  };

  /** Hold-to-repeat: a held wedge keeps walking at ~6 moves/s. */
  const REPEAT_DELAY_MS = 280;
  const REPEAT_EVERY_MS = 160;
  const repeats = new Map<number, { dir: MazeDirection; timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> }>();

  function sendMove(direction: MazeDirection, fromRepeat = false) {
    if (escaped || subPhase !== "playing" || gameMode !== "individual") return;
    if (!fromRepeat) unlockMazeAudio();
    room.send("game_input", { action: "move", direction });
    lightWedge(direction);
    // "Footsteps": a light tick per step (also vibrates on Android web).
    impactHaptic("light");
    if (!fromRepeat) bumpVisible = false;
  }

  /**
   * Direction from a point on the pad: its diagonals split it into four
   * triangles (normalised, so a tall pad isn't biased towards up/down).
   */
  function directionFromPoint(el: HTMLElement, clientX: number, clientY: number): MazeDirection {
    const rect = el.getBoundingClientRect();
    const ndx = (clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
    const ndy = (clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
    if (Math.abs(ndx) > Math.abs(ndy)) return ndx > 0 ? "right" : "left";
    return ndy > 0 ? "down" : "up";
  }

  function startRepeat(id: number, dir: MazeDirection) {
    stopRepeat(id);
    const entry = {
      dir,
      timer: setTimeout(() => {
        entry.timer = setInterval(() => sendMove(entry.dir, true), REPEAT_EVERY_MS);
      }, REPEAT_DELAY_MS) as ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>,
    };
    repeats.set(id, entry);
  }

  function stopRepeat(id: number) {
    const entry = repeats.get(id);
    if (!entry) return;
    clearTimeout(entry.timer as ReturnType<typeof setTimeout>);
    clearInterval(entry.timer as ReturnType<typeof setInterval>);
    repeats.delete(id);
  }

  function stopAllRepeats() {
    for (const id of [...repeats.keys()]) stopRepeat(id);
  }

  // P10: each new finger is in `changedTouches`; `touches[0]` is the oldest
  // finger still down (a resting thumb steered every tap).
  function onTouchStart(e: TouchEvent) {
    const el = e.currentTarget as HTMLElement;
    for (const touch of Array.from(e.changedTouches)) {
      const dir = directionFromPoint(el, touch.clientX, touch.clientY);
      sendMove(dir);
      startRepeat(touch.identifier, dir);
    }
  }

  function onTouchMove(e: TouchEvent) {
    const el = e.currentTarget as HTMLElement;
    for (const touch of Array.from(e.changedTouches)) {
      const entry = repeats.get(touch.identifier);
      if (entry) entry.dir = directionFromPoint(el, touch.clientX, touch.clientY);
    }
  }

  function onTouchEnd(e: TouchEvent) {
    for (const touch of Array.from(e.changedTouches)) stopRepeat(touch.identifier);
  }

  const MOUSE_ID = -1;
  function onMouseDown(e: MouseEvent) {
    if (e.button !== 0) return;
    const dir = directionFromPoint(e.currentTarget as HTMLElement, e.clientX, e.clientY);
    sendMove(dir);
    startRepeat(MOUSE_ID, dir);
  }

  function onMouseUp() {
    stopRepeat(MOUSE_ID);
  }

  function handleKeydown(e: KeyboardEvent) {
    const keyMap: Record<string, MazeDirection> = {
      ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
      w: "up", s: "down", a: "left", d: "right",
    };
    const dir = Object.prototype.hasOwnProperty.call(keyMap, e.key) ? keyMap[e.key] : undefined;
    if (dir) {
      e.preventDefault();
      sendMove(dir);
    }
  }

  // ── Lights out (fog round intro) ────────────────────────────────

  function showLightsOut() {
    lightsOutKey += 1;
    lightsOutVisible = true;
    playLightsOut();
    if (lightsOutTimer) clearTimeout(lightsOutTimer);
    lightsOutTimer = setTimeout(() => (lightsOutVisible = false), 2800);
  }

  // ── Sound switch ────────────────────────────────────────────────

  let soundOn = mazeSoundEnabled();
  function toggleSound() {
    soundOn = !soundOn;
    setMazeSoundEnabled(soundOn);
  }

  // ── Controls: pad (default) or tilt ─────────────────────────────

  type ControlMode = "pad" | "tilt";
  const CONTROL_KEY = "gamma.escapeMaze.controls";
  function loadControlMode(): ControlMode {
    try {
      return localStorage.getItem(CONTROL_KEY) === "tilt" ? "tilt" : "pad";
    } catch {
      return "pad";
    }
  }
  let controlMode: ControlMode = loadControlMode();
  let controlsOpen = false;
  let tiltNote = "";
  /** Tilt uses the motion permission the lobby asked for. */
  $: tiltAllowed = me?.motionPermission === "granted";
  $: effectiveMode = (controlMode === "tilt" && tiltAllowed ? "tilt" : "pad") as ControlMode;

  function chooseMode(m: ControlMode) {
    controlsOpen = false;
    if (m === "tilt" && !tiltAllowed) return;
    controlMode = m;
    tiltNote = "";
    unlockMazeAudio();
    try {
      localStorage.setItem(CONTROL_KEY, m);
    } catch {
      // Storage blocked: keep the choice for this session only.
    }
  }

  // ── Tilt steering ───────────────────────────────────────────────
  //
  // Level = however you held the phone when tilt started (or when you hit
  // Recenter, or a new maze began): the average of the first few readings.
  // Tip it past TILT.engage degrees to roll that way; the further you tip,
  // the faster you walk (one step every 300 ms → 130 ms). Hysteresis
  // (engage 9°, release 6°) and a sticky axis stop jitter on the diagonals
  // (escapeMaze.ts `tiltDirection`). Rolling into a wall buzzes once and
  // stops until you change direction or level the phone (no buzz-spam).

  const TILT_FULL = TILT.full;
  const TILT_CALIBRATION_SAMPLES = 5;
  const TILT_STALL_MS = 1200;

  let tiltRingEl: HTMLElement | null = null;
  let tiltOn = false;
  let tiltSeen = false;
  let tiltStalled = false;
  let tiltNeutral: { x: number; y: number } | null = null;
  let tiltSamples: Array<{ x: number; y: number }> = [];
  let tiltX = 0;
  let tiltY = 0;
  let tiltDir: MazeDirection | null = null;
  let tiltBlocked: MazeDirection | null = null;
  let lastTiltSendAt = 0;
  let tiltLoop: ReturnType<typeof setInterval> | null = null;
  let tiltWatch: ReturnType<typeof setTimeout> | null = null;

  $: tiltWanted =
    effectiveMode === "tilt" &&
    subPhase === "playing" &&
    gameMode === "individual" &&
    !watchingSolo &&
    !escaped;
  $: syncTilt(tiltWanted);

  function syncTilt(want: boolean) {
    if (want && !tiltOn) startTilt();
    else if (!want && tiltOn) stopTilt();
  }

  function onOrientation(e: DeviceOrientationEvent) {
    if (!tiltOn || e.beta === null || e.gamma === null) return;
    tiltSeen = true;
    tiltStalled = false;
    // Portrait: gamma = tip left/right, beta = tip the top towards/away.
    const reading = { x: e.gamma, y: e.beta };
    if (!tiltNeutral) {
      tiltSamples = [...tiltSamples, reading];
      if (tiltSamples.length >= TILT_CALIBRATION_SAMPLES) {
        tiltNeutral = {
          x: tiltSamples.reduce((sum, r) => sum + r.x, 0) / tiltSamples.length,
          y: tiltSamples.reduce((sum, r) => sum + r.y, 0) / tiltSamples.length,
        };
      }
      tiltX = 0;
      tiltY = 0;
      return;
    }
    tiltX = reading.x - tiltNeutral.x;
    tiltY = reading.y - tiltNeutral.y;
  }

  function tiltTick() {
    if (!tiltOn || !tiltNeutral) return;
    const dir = tiltDirection(tiltX, tiltY, tiltDir);
    if (dir !== tiltDir) {
      tiltDir = dir;
      tiltBlocked = null;
      lastTiltSendAt = 0;
    }
    if (!dir || dir === tiltBlocked) return;
    const every = tiltStepMs(dir === "left" || dir === "right" ? tiltX : tiltY);
    const now = performance.now();
    if (now - lastTiltSendAt >= every) {
      lastTiltSendAt = now;
      sendMove(dir, true);
    }
  }

  function startTilt() {
    if (typeof window === "undefined") return;
    stopTilt();
    tiltOn = true;
    tiltSeen = false;
    tiltStalled = false;
    recenterTilt();
    window.addEventListener("deviceorientation", onOrientation);
    tiltLoop = setInterval(tiltTick, 40);
    tiltWatch = setTimeout(() => {
      if (!tiltSeen) tiltStalled = true;
    }, TILT_STALL_MS);
  }

  function stopTilt() {
    tiltOn = false;
    if (typeof window !== "undefined") window.removeEventListener("deviceorientation", onOrientation);
    if (tiltLoop) clearInterval(tiltLoop);
    tiltLoop = null;
    if (tiltWatch) clearTimeout(tiltWatch);
    tiltWatch = null;
    tiltX = 0;
    tiltY = 0;
    tiltDir = null;
  }

  /** Take the way the phone is held now as level. */
  function recenterTilt() {
    tiltNeutral = null;
    tiltSamples = [];
    tiltX = 0;
    tiltY = 0;
    tiltDir = null;
    tiltBlocked = null;
  }

  /**
   * Background / lock (lib/mediaResume.ts): stop rolling while away; on the
   * way back, listen afresh, take the way the phone is held now as level,
   * and restart the "no motion?" probes.
   */
  let media: MediaResumeWatcher | null = null;
  function onPageHide() {
    if (!tiltOn) return;
    tiltX = 0;
    tiltY = 0;
    tiltDir = null;
  }
  function onPageResume() {
    if (tiltOn) startTilt();
    if (shakeListening) startShakeDetection();
  }

  type PermissionApi = { requestPermission?: () => Promise<string> };

  /** iOS needs the orientation permission asked from a tap in this page session. */
  async function enableTilt() {
    unlockMazeAudio();
    const orientation = (typeof DeviceOrientationEvent !== "undefined" ? DeviceOrientationEvent : undefined) as unknown as PermissionApi | undefined;
    const motion = (typeof DeviceMotionEvent !== "undefined" ? DeviceMotionEvent : undefined) as unknown as PermissionApi | undefined;
    const api = typeof orientation?.requestPermission === "function"
      ? orientation
      : typeof motion?.requestPermission === "function" ? motion : null;
    if (api?.requestPermission) {
      try {
        if ((await api.requestPermission()) === "granted") {
          markMotionPermissionGranted();
          startTilt();
          return;
        }
      } catch {
        // Denied: fall through to the pad.
      }
    }
    chooseMode("pad");
    tiltNote = "Tilt isn't available on this phone, so you're on the pad.";
  }

  // ── Shake detection (team mode) ─────────────────────────────────

  /** Peak detection with hysteresis (S1): fire above ARM, re-arm below REARM. */
  const SHAKE_ARM = 18;
  const SHAKE_REARM = 11;
  /** P7: the tap button only appears when no motion arrives this soon. */
  const MOTION_PROBE_MS = 2000;

  let shakeListening = false;
  let shakeArmed = true;
  let shakeLevel = 0;
  let lastMotionAt = 0;
  let showTapFallback = false;
  let motionProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let motionBlockedMsg = "";
  let needsMotionTap = false;

  type MotionPermissionApi = { requestPermission?: () => Promise<string> };

  function startShakeDetection() {
    if (typeof window === "undefined") return;
    if (!shakeListening) {
      shakeListening = true;
      shakeArmed = true;
      window.addEventListener("devicemotion", onDeviceMotion);
    }
    needsMotionTap = !isMotionPermissionGrantedThisSession();
    motionBlockedMsg = needsMotionTap
      ? "Your phone needs motion turned on again for this game."
      : motionGranted ? "" : "Motion was off in the lobby — use the tap button.";
    const probeStart = Date.now();
    if (motionProbeTimer) clearTimeout(motionProbeTimer);
    motionProbeTimer = setTimeout(() => {
      if (lastMotionAt < probeStart) showTapFallback = true;
    }, MOTION_PROBE_MS);
  }

  function stopShakeDetection() {
    if (motionProbeTimer) clearTimeout(motionProbeTimer);
    motionProbeTimer = null;
    if (!shakeListening) return;
    shakeListening = false;
    window.removeEventListener("devicemotion", onDeviceMotion);
  }

  async function enableMotion() {
    const motion = (typeof DeviceMotionEvent !== "undefined" ? DeviceMotionEvent : undefined) as unknown as MotionPermissionApi | undefined;
    try {
      const result = typeof motion?.requestPermission === "function" ? await motion.requestPermission() : "granted";
      if (result === "granted") {
        markMotionPermissionGranted();
        needsMotionTap = false;
        motionBlockedMsg = "";
      }
    } catch {
      // Denied or not from a gesture — the tap button stays available.
    }
  }

  function onDeviceMotion(e: DeviceMotionEvent) {
    if (!shakeListening || escaped) return;
    const accel = e.accelerationIncludingGravity;
    if (!accel || (accel.x == null && accel.y == null && accel.z == null)) return;
    lastMotionAt = Date.now();
    if (showTapFallback) showTapFallback = false;

    const x = accel.x ?? 0;
    const y = accel.y ?? 0;
    const z = accel.z ?? 0;
    const magnitude = Math.sqrt(x * x + y * y + z * z);

    // Live meter so players learn how hard to shake (decays between peaks).
    const level = Math.min(1, Math.max(0, (magnitude - 9.8) / (SHAKE_ARM - 9.8)));
    shakeLevel = Math.max(level, shakeLevel * 0.85);

    if (shakeArmed && magnitude > SHAKE_ARM) {
      shakeArmed = false;
      sendShake();
    } else if (!shakeArmed && magnitude < SHAKE_REARM) {
      shakeArmed = true;
    }
  }

  function sendShake() {
    if (escaped || subPhase !== "playing" || teamId < 0) return;
    room.send("game_input", { action: "shake" });
    impactHaptic("medium");
    nudgeRing(8);
  }

  /** V5: nudge the direction ring towards your direction and back. */
  function nudgeRing(px: number) {
    const dx = myDirection === "left" ? -px : myDirection === "right" ? px : 0;
    const dy = myDirection === "up" ? -px : myDirection === "down" ? px : 0;
    flash(ringEl, [
      { transform: "translate(0, 0)" },
      { transform: `translate(${dx}px, ${dy}px)` },
      { transform: "translate(0, 0)" },
    ], 140);
  }

  // Keep the pad focusable for keyboards once it's on screen.
  $: if (subPhase === "playing" && gameMode === "individual" && !watchingSolo) {
    void tick().then(() => padEl?.focus({ preventScroll: true }));
  }

  $: placeIcon = medalIcon(escapeOrder) ?? "flag";
  $: recapProgress = recap && recap.startTiles > 0
    ? Math.min(1, Math.max(0, 1 - recap.tilesFromExit / recap.startTiles))
    : 0;
</script>

<div class="maze-phone flex-1 flex flex-col select-none" style="--game-accent: #10b981; --game-accent-strong: #059669; --game-accent-contrast: #052e1f;">
{#if subPhase === "waiting"}
  <div class="flex-1 flex flex-col items-center justify-center gap-4 p-6" data-testid="maze-waiting">
    <span class="spinner" aria-hidden="true"></span>
    <p class="text-app-muted text-lg">Building the maze…</p>
  </div>

{:else if subPhase === "round_over" && recap}
  <!-- Recap (P12): how this round went, before the shared round-end screen. -->
  <div class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center" data-testid="maze-round-over">
    {#if recap.spectator}
      <IconTile name="flag" size="4.5rem" class="animate-pop-in" />
      <h2 class="display-title">Round over</h2>
    {:else if recap.escaped}
      <IconTile name={placeIcon} size="5rem" class="animate-pop-in" label={`Place ${recap.order}`} />
      <h2 class="display-title">{recap.mode === "team" ? "Your team escaped" : "Escaped"} <span class="pop">#{recap.order}</span></h2>
      <p class="text-app-secondary text-lg font-mono">{formatSeconds(recap.timeMs)}</p>
    {:else}
      <IconTile name="timer" size="4.5rem" class="animate-pop-in" />
      <h2 class="display-title">Time's up</h2>
      <p class="text-app-secondary text-lg" data-testid="maze-tiles-from-exit">
        {recap.mode === "team" ? "Your team was" : "You were"}
        <strong class="text-app-primary">{recap.tilesFromExit}</strong>
        {recap.tilesFromExit === 1 ? "tile" : "tiles"} from the exit
      </p>
      <div class="progress" aria-hidden="true"><span style="transform: scaleX({recapProgress})"></span></div>
    {/if}
    {#if !recap.spectator}
      <p class="chip chip-accent mt-1" data-testid="maze-round-points">
        {recap.practice ? "Practice round — no points" : `+${recap.points} points`}
      </p>
    {/if}
    {#if recap.fastest}
      <p class="text-sm text-app-muted mt-2">Fastest: <strong class="text-app-primary">{recap.fastest.name}</strong> · {formatSeconds(recap.fastest.timeMs)}</p>
    {/if}
  </div>

{:else if subPhase === "escaped"}
  <!-- Escaped! (V4) -->
  {#if escapeOrder === 1 && !reduced}<Confetti />{/if}
  <div class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center escaped-bg" data-testid="maze-escaped">
    <IconTile name={placeIcon} size="5.5rem" class="animate-pop-in" label={`Place ${escapeOrder}`} />
    <h2 class="display-title">{gameMode === "team" ? "Team escaped!" : "Escaped!"}</h2>
    <p class="text-app-secondary text-xl">
      <span class="font-black text-app-primary">#{escapeOrder}</span> finish ·
      <span class="font-mono" data-testid="maze-escape-time">{formatSeconds(shownTimeMs)}</span>
    </p>
    <p class="text-app-faint text-sm mt-2">Waiting for the others… {finishCount}{runnerCount ? ` of ${runnerCount}` : ""} out</p>
  </div>

{:else if subPhase === "playing" && (watchingSolo || (gameMode === "team" && teamId < 0))}
  <!-- No runner this round (joined late, or no team — G04-2) -->
  <div class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center" data-testid="maze-team-spectator">
    <IconTile name="tv" size="4rem" />
    <p class="text-lg font-bold text-app-primary">Watching this round</p>
    <p class="text-sm text-app-muted">Follow the race on the big screen — you're in next round.</p>
    <p class="text-2xl font-mono font-black {timeLeftSecs < 10 ? 'text-red-400' : 'text-app-primary'}">{timeLeftSecs}</p>
  </div>

{:else if subPhase === "playing" && gameMode === "individual"}
  <!-- Individual mode: identity, close-up map, wedge pad -->
  <div class="flex-1 flex flex-col gap-2 px-3 pb-3 min-h-0" data-testid="maze-individual">
    <div class="hud" data-testid="maze-hud">
      <div class="you" data-testid="maze-you">
        <span class="you-disc" bind:this={youDiscEl} style="--you:{myColor.fill}">
          <PlayerIcon player={me} size={30} />
        </span>
        <span class="flex flex-col leading-tight min-w-0">
          <span class="text-base font-black text-app-primary">You</span>
          <span class="text-xs font-semibold text-app-muted truncate">{myPos ? myColor.name : "…"} runner</span>
        </span>
      </div>
      <span class="chip" title="Escaped so far"><Icon name="flag" class="chip-icon" />{finishCount}{runnerCount ? `/${runnerCount}` : ""}</span>
      <span class="timer font-mono {timeLeftSecs < 10 ? 'text-red-400' : 'text-app-primary'}" aria-label="Seconds left">{timeLeftSecs}</span>
      <button
        type="button"
        class="icon-btn"
        aria-label="Controls and sound: {effectiveMode === 'tilt' ? 'tilt' : 'pad'}, sound {soundOn ? 'on' : 'off'}"
        on:click={() => (controlsOpen = true)}
        data-testid="maze-controls-btn"
      >
        <Icon name={effectiveMode === "tilt" ? "motion" : "dpad"} size="1.35rem" />
      </button>
    </div>

    <div class="map-slot">
      <EscapeMazeMiniMap {maze} me={myPos} meColor={myColor} {others} seen={seenMask} {seenVersion} />
      {#if fogRound}
        <span class="fog-chip" data-testid="maze-fog-chip"><Icon name="torch" size="1rem" /> Lights out</span>
      {/if}
      {#if lightsOutVisible}
        {#key lightsOutKey}
          <div class="lights-out animate-pop-in" role="status" data-testid="maze-lights-out">
            <Icon name="torch" size="2rem" />
            <span class="display-title">Lights out!</span>
            <span class="text-sm">Final round: you only see where you've been. The flag still glows.</span>
          </div>
        {/key}
      {/if}
    </div>

    {#if effectiveMode === "tilt"}
      <div class="tilt" role="group" aria-label="Tilt steering" data-testid="maze-tilt-panel">
        <div class="tilt-ring" class:live={tiltOn && tiltSeen && !!tiltNeutral} bind:this={tiltRingEl}>
          {#each DIRECTIONS as dir}
            <span class="tilt-arrow tilt-arrow-{dir}" class:on={tiltDir === dir && tiltBlocked !== dir} aria-hidden="true">
              <MazeArrow direction={dir} size="1.9rem" fill="#5ee07e" outline="#14532d" />
            </span>
          {/each}
          <span class="tilt-cross" aria-hidden="true"></span>
          <span
            class="tilt-dot"
            style="transform: translate({Math.max(-1, Math.min(1, tiltX / TILT_FULL)) * 2.6}rem, {Math.max(-1, Math.min(1, tiltY / TILT_FULL)) * 2.6}rem); --you:{myColor.fill}"
            data-testid="maze-tilt-dot"
          ></span>
        </div>
        {#if tiltStalled}
          <p class="text-sm text-app-muted text-center">No tilt readings yet.</p>
          <div class="flex flex-wrap justify-center gap-2">
            <button type="button" class="btn btn-primary" on:click={enableTilt} data-testid="maze-enable-tilt">
              <Icon name="motion" size="1.2rem" mono /> Tap to enable tilt
            </button>
            <button type="button" class="btn btn-ghost" on:click={() => chooseMode("pad")} data-testid="maze-use-pad">
              <Icon name="dpad" size="1.2rem" /> Use the pad
            </button>
          </div>
        {:else}
          <p class="text-sm text-app-muted text-center" data-testid="maze-tilt-status">
            {!tiltSeen || !tiltNeutral ? "Hold your phone how you like…" : tiltBlocked ? "Wall! Tip another way" : "Tip your phone to roll · tip further to go faster"}
          </p>
          <button type="button" class="btn btn-secondary" on:click={recenterTilt} data-testid="maze-recenter">
            <Icon name="refresh" size="1.2rem" /> Recenter
          </button>
        {/if}
        {#if bumpVisible}
          <div class="toast-wrap">
            {#key bumpKey}
              <div class="bump-toast animate-pop-in" role="status" data-testid="maze-wall-bump">
                <Icon name="strike" size="1.1rem" /> Wall!
              </div>
            {/key}
          </div>
        {/if}
      </div>
    {:else}
    <div
      class="pad"
      bind:this={padEl}
      role="button"
      tabindex="0"
      aria-label="Move pad: tap or hold the top, bottom, left or right side. Arrow keys work too."
      data-testid="maze-tap-zone"
      on:touchstart|preventDefault={onTouchStart}
      on:touchmove|preventDefault={onTouchMove}
      on:touchend={onTouchEnd}
      on:touchcancel={onTouchEnd}
      on:mousedown={onMouseDown}
      on:mouseup={onMouseUp}
      on:mouseleave={onMouseUp}
      on:keydown={handleKeydown}
    >
      <svg class="wedges" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {#each DIRECTIONS as dir}
          <polygon points={WEDGES[dir]} class="wedge wedge-{dir}" />
        {/each}
        {#each DIRECTIONS as dir}
          <polygon points={WEDGES[dir]} class="wedge-lit" bind:this={litEls[dir]} />
        {/each}
        <line x1="0" y1="0" x2="100" y2="100" class="seam" />
        <line x1="100" y1="0" x2="0" y2="100" class="seam" />
      </svg>
      {#each DIRECTIONS as dir}
        <span class="edge edge-{dir}" aria-hidden="true">
          <MazeArrow direction={dir} size="2.75rem" fill="#5ee07e" outline="#14532d" />
        </span>
      {/each}
      <span class="hub" aria-hidden="true"><Icon name="dpad" size="1.6rem" /></span>
      {#if bumpVisible}
        <div class="toast-wrap">
          {#key bumpKey}
            <div class="bump-toast animate-pop-in" role="status" data-testid="maze-wall-bump">
              <Icon name="strike" size="1.1rem" /> Wall!
            </div>
          {/key}
        </div>
      {/if}
      {#if tiltNote}
        <p class="pad-note" role="status">{tiltNote}</p>
      {/if}
    </div>
    {/if}
  </div>

{:else if subPhase === "playing" && gameMode === "team"}
  <!-- Team mode: shake controls -->
  <div class="flex-1 flex flex-col gap-3 px-4 pb-4 min-h-0" data-testid="maze-team">
    <div class="hud">
      <span class="chip" style="border-color:{myTeam.fill}">
        <span class="team-dot" style="background:{myTeam.fill}"></span>
        Team {teamId + 1}
      </span>
      <span class="flex-1"></span>
      <span class="timer font-mono {timeLeftSecs < 10 ? 'text-red-400' : 'text-app-primary'}" aria-label="Seconds left">{timeLeftSecs}</span>
      <button
        type="button"
        class="icon-btn"
        aria-pressed={soundOn}
        aria-label={soundOn ? "Sound on" : "Sound off"}
        on:click={toggleSound}
        data-testid="maze-sound-toggle"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.3rem" />
      </button>
    </div>

    {#if section}
      <!-- Team fog round: your quarter of the real map (map stitching). -->
      <div class="piece" data-testid="maze-map-piece">
        <div class="piece-head">
          <span class="locator" aria-hidden="true">
            {#each ["top-left", "top-right", "bottom-left", "bottom-right"] as q}
              <i class:on={section.piece === q}></i>
            {/each}
          </span>
          <span class="text-sm font-bold text-app-primary">Your map piece: {pieceLabel(section.piece)}</span>
        </div>
        <p class="text-xs text-app-muted">The TV only shows where teams have been. Teammates hold the other pieces: talk it through.</p>
        <div class="piece-map">
          <EscapeMazeMiniMap {maze} me={myTeamPos} meColor={myTeam} others={otherTeams} {section} testId="maze-map-piece-map" />
          {#if lightsOutVisible}
            {#key lightsOutKey}
              <div class="lights-out animate-pop-in" role="status" data-testid="maze-lights-out">
                <Icon name="torch" size="2rem" />
                <span class="display-title">Lights out!</span>
                <span class="text-sm">Final round: you hold one piece of the map.</span>
              </div>
            {/key}
          {/if}
        </div>
      </div>
    {/if}

    <div class="flex-1 flex flex-col items-center justify-center gap-4 relative" class:compact={!!section}>
      <div class="ring" bind:this={ringEl} style="--team:{myTeam.fill}" data-testid="maze-team-direction">
        <MazeArrow direction={myDirection} size="4.75rem" fill={myTeam.fill} outline="#14101f" label={`Your direction: ${directionLabel(myDirection)}`} />
      </div>
      {#if bumpVisible}
        <div class="toast-wrap">
          {#key bumpKey}
            <div class="bump-toast animate-pop-in" role="status" data-testid="maze-wall-bump">
              <Icon name="strike" size="1.1rem" /> Wall! Can't go {myDirection}
            </div>
          {/key}
        </div>
      {/if}

      <div class="text-center">
        <h2 class="display-title">You push {directionLabel(myDirection)}</h2>
        <p class="text-app-muted text-sm mt-1">
          {showTapFallback ? "Tap the button when your team needs you." : "Shake your phone hard when your team calls your direction."}
        </p>
      </div>

      {#if !showTapFallback}
        <div class="meter" aria-hidden="true" data-testid="maze-shake-meter">
          <span style="transform: scaleX({shakeLevel})"></span>
          <i style="left: 100%"></i>
        </div>
      {/if}

      {#if motionBlockedMsg}
        <p class="text-sm text-app-secondary text-center max-w-xs">{motionBlockedMsg}</p>
      {/if}
      {#if needsMotionTap}
        <button type="button" class="btn btn-secondary" on:click={enableMotion} data-testid="maze-enable-motion">
          <Icon name="motion" size="1.2em" /> Turn motion on
        </button>
      {/if}

      {#if showTapFallback}
        <!-- P7: only for phones that sent no motion in the first 2 s. -->
        <p class="eyebrow">No motion sensor? Tap instead</p>
        <button
          type="button"
          class="btn btn-lg btn-block max-w-xs bg-game-accent"
          style="touch-action:manipulation"
          on:touchstart|preventDefault={sendShake}
          on:click={sendShake}
          data-testid="maze-shake-button"
        >
          <MazeArrow direction={myDirection} size="1.3em" fill="#052e1f" outline="#052e1f" /> Push {directionLabel(myDirection)}
        </button>
      {/if}
    </div>

    <div class="panel w-full p-3">
      <p class="eyebrow mb-2">Your team</p>
      <ul class={section ? "grid grid-cols-2 gap-x-3 gap-y-1" : "space-y-1"}>
        {#each teamMembers as member (member.id)}
          <li class="flex items-center gap-2 text-sm {member.id === myId ? 'font-bold text-app-primary' : 'text-app-secondary'}">
            <MazeArrow direction={member.direction} size="1.15rem" fill={myTeam.fill} outline="#14101f" />
            <span class="truncate">{member.name}{member.id === myId ? " (you)" : ""}</span>
            <span class="ml-auto text-xs text-app-faint">{directionLabel(member.direction)}</span>
          </li>
        {/each}
      </ul>
    </div>
  </div>
{/if}
</div>

{#if controlsOpen}
  <Modal title="Controls & sound" description="How you steer your runner." testId="maze-controls-sheet" on:close={() => (controlsOpen = false)}>
    <div class="grid gap-2">
      <button
        type="button"
        class="btn btn-block {effectiveMode === 'pad' ? 'btn-primary' : 'btn-secondary'}"
        aria-pressed={effectiveMode === "pad"}
        on:click={() => chooseMode("pad")}
        data-testid="maze-mode-pad"
      >
        <Icon name="dpad" size="1.2rem" mono={effectiveMode === "pad"} /> Pad: tap or hold a side
      </button>
      <button
        type="button"
        class="btn btn-block {effectiveMode === 'tilt' ? 'btn-primary' : 'btn-secondary'}"
        aria-pressed={effectiveMode === "tilt"}
        disabled={!tiltAllowed}
        on:click={() => chooseMode("tilt")}
        data-testid="maze-mode-tilt"
      >
        <Icon name="motion" size="1.2rem" mono={effectiveMode === "tilt"} /> Tilt your phone to roll
      </button>
      {#if !tiltAllowed}
        <p class="text-xs text-app-muted">Tilt needs motion turned on in the lobby.</p>
      {/if}
      <button
        type="button"
        class="btn btn-block btn-ghost mt-2"
        aria-pressed={soundOn}
        on:click={toggleSound}
        data-testid="maze-sound-toggle"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.2rem" /> {soundOn ? "Sound on" : "Sound off"}
      </button>
    </div>
  </Modal>
{/if}

<style>
  .maze-phone {
    min-height: 0;
  }

  .hud {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 3.25rem;
  }
  .you {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex: 1;
    min-width: 0;
  }
  .you-disc {
    display: inline-grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 9999px;
    background: var(--you);
    box-shadow: 0 0 0 3px #ffffff, 0 0 0 5px color-mix(in srgb, var(--you) 55%, transparent), 0 6px 16px rgba(0, 0, 0, 0.25);
    flex: none;
  }
  .timer {
    font-size: 2rem;
    font-weight: 900;
    min-width: 2.5ch;
    text-align: right;
  }
  .team-dot {
    width: 0.7rem;
    height: 0.7rem;
    border-radius: 9999px;
  }

  .map-slot {
    position: relative;
    flex: none;
    height: clamp(170px, 31vh, 290px);
  }
  .fog-chip {
    position: absolute;
    top: 0.5rem;
    left: 0.5rem;
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.2rem 0.55rem;
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 800;
    color: #f4f1ff;
    background: rgba(10, 12, 22, 0.72);
    box-shadow: inset 0 0 0 1px rgba(255, 216, 77, 0.45);
    pointer-events: none;
  }
  /* Fog round intro, over the map (the map is dark in both themes). */
  .lights-out {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    padding: 1rem;
    text-align: center;
    color: #f4f1ff;
    border-radius: 1rem;
    background: radial-gradient(circle at 50% 45%, rgba(255, 216, 77, 0.16), rgba(6, 9, 18, 0.9) 70%);
    pointer-events: none;
  }
  .lights-out .display-title {
    font-size: 2.2rem;
    line-height: 1;
    color: #ffd84d;
  }

  /* ── Tilt steering ── */
  .tilt {
    position: relative;
    flex: 1;
    min-height: 13rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 0.75rem;
    border-radius: 1.25rem;
    background: var(--bg-surface);
    box-shadow: inset 0 0 0 1px var(--border-default);
  }
  .tilt-ring {
    position: relative;
    width: 9rem;
    height: 9rem;
    flex: none;
    border-radius: 9999px;
    background: radial-gradient(circle, color-mix(in srgb, var(--game-accent) 12%, var(--bg-surface-alt)) 0 55%, var(--bg-surface-alt) 56%);
    box-shadow: inset 0 0 0 2px var(--border-default);
    transition: box-shadow 200ms ease;
  }
  .tilt-ring.live {
    box-shadow: inset 0 0 0 2px var(--game-accent);
  }
  .tilt-cross {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 1.6rem;
    height: 1.6rem;
    transform: translate(-50%, -50%);
    border-radius: 9999px;
    box-shadow: inset 0 0 0 2px var(--border-strong);
  }
  .tilt-dot {
    position: absolute;
    left: calc(50% - 0.8rem);
    top: calc(50% - 0.8rem);
    width: 1.6rem;
    height: 1.6rem;
    border-radius: 9999px;
    background: var(--you);
    box-shadow: 0 0 0 3px #ffffff, 0 4px 10px rgba(0, 0, 0, 0.3);
    transition: transform 90ms linear;
  }
  .tilt-arrow {
    position: absolute;
    display: grid;
    place-items: center;
    opacity: 0.35;
    transition: opacity 120ms ease, transform 120ms ease;
  }
  .tilt-arrow.on {
    opacity: 1;
  }
  .tilt-arrow-up { top: -0.4rem; left: 50%; transform: translate(-50%, -50%); }
  .tilt-arrow-down { bottom: -0.4rem; left: 50%; transform: translate(-50%, 50%); }
  .tilt-arrow-left { left: -0.4rem; top: 50%; transform: translate(-50%, -50%); }
  .tilt-arrow-right { right: -0.4rem; top: 50%; transform: translate(50%, -50%); }
  .pad-note {
    position: absolute;
    left: 0.75rem;
    right: 0.75rem;
    bottom: 0.5rem;
    text-align: center;
    font-size: 0.75rem;
    color: var(--text-muted);
    pointer-events: none;
  }

  /* ── Team fog round: map piece ── */
  .piece {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    flex: none;
  }
  .piece-head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .piece-map {
    position: relative;
    height: clamp(130px, 22vh, 210px);
  }
  .locator {
    display: grid;
    grid-template-columns: repeat(2, 0.6rem);
    gap: 2px;
  }
  .locator i {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 2px;
    background: var(--bg-surface-alt);
    box-shadow: inset 0 0 0 1px var(--border-strong);
  }
  .locator i.on {
    background: var(--game-accent);
    box-shadow: none;
  }
  .compact .ring {
    width: 6.5rem;
    height: 6.5rem;
  }
  .compact {
    gap: 0.6rem;
  }

  /* ── Wedge pad ── */
  .pad {
    position: relative;
    flex: 1;
    min-height: 13rem;
    border-radius: 1.25rem;
    overflow: hidden;
    touch-action: none;
    background: var(--bg-surface);
    box-shadow: inset 0 0 0 1px var(--border-default);
    cursor: pointer;
  }
  .pad:focus-visible {
    outline: 2px solid var(--game-accent);
    outline-offset: 2px;
  }
  .wedges {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .wedge {
    fill: color-mix(in srgb, var(--game-accent) 9%, transparent);
  }
  .wedge-left,
  .wedge-right {
    fill: color-mix(in srgb, var(--game-accent) 4%, transparent);
  }
  .wedge-lit {
    fill: var(--game-accent);
    opacity: 0;
  }
  .seam {
    stroke: var(--border-default);
    stroke-width: 1.5;
    vector-effect: non-scaling-stroke;
  }
  .edge {
    position: absolute;
    pointer-events: none;
    display: grid;
    place-items: center;
    filter: drop-shadow(0 3px 4px rgba(0, 0, 0, 0.22));
  }
  .edge-up { top: 0.6rem; left: 50%; transform: translateX(-50%); }
  .edge-down { bottom: 0.6rem; left: 50%; transform: translateX(-50%); }
  .edge-left { left: 0.6rem; top: 50%; transform: translateY(-50%); }
  .edge-right { right: 0.6rem; top: 50%; transform: translateY(-50%); }
  .hub {
    position: absolute;
    top: 50%;
    left: 50%;
    width: 3rem;
    height: 3rem;
    transform: translate(-50%, -50%);
    display: grid;
    place-items: center;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    box-shadow: inset 0 0 0 1px var(--border-default);
    pointer-events: none;
  }

  /* Wall bump: an overlay toast, so nothing below it moves. */
  .toast-wrap {
    position: absolute;
    top: 0.75rem;
    left: 0;
    right: 0;
    display: flex;
    justify-content: center;
    pointer-events: none;
    z-index: 2;
  }
  .bump-toast {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    padding: 0.4rem 0.75rem;
    border-radius: 9999px;
    font-weight: 800;
    font-size: 0.9rem;
    color: #ffc2c2;
    background: rgba(127, 29, 29, 0.85);
    box-shadow: 0 0 0 1px rgba(255, 107, 107, 0.6), 0 6px 18px rgba(0, 0, 0, 0.25);
    white-space: nowrap;
  }
  :global(.light) .bump-toast {
    color: #7f1d1d;
    background: rgba(254, 226, 226, 0.95);
    box-shadow: 0 0 0 1px rgba(220, 38, 38, 0.5), 0 6px 18px rgba(0, 0, 0, 0.12);
  }

  /* ── Team ring + shake meter ── */
  .ring {
    width: 8.5rem;
    height: 8.5rem;
    border-radius: 9999px;
    display: grid;
    place-items: center;
    background: color-mix(in srgb, var(--team) 16%, var(--bg-surface));
    box-shadow: inset 0 0 0 4px var(--team), 0 10px 26px rgba(0, 0, 0, 0.25);
  }
  .meter {
    position: relative;
    width: min(16rem, 80%);
    height: 0.75rem;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    box-shadow: inset 0 0 0 1px var(--border-default);
    overflow: hidden;
  }
  .meter span {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: linear-gradient(90deg, var(--game-accent), #ffd84d);
    transition: transform 90ms linear;
  }

  /* ── Recap / escaped ── */
  .escaped-bg {
    background: radial-gradient(ellipse at top, color-mix(in srgb, var(--game-accent) 22%, transparent), transparent 65%);
  }
  .progress {
    position: relative;
    width: min(16rem, 80%);
    height: 0.6rem;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    overflow: hidden;
  }
  .progress span {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: var(--game-accent);
  }

  @media (prefers-reduced-motion: reduce) {
    .meter span { transition: none; }
    .tilt-dot, .tilt-arrow, .tilt-ring { transition: none; }
  }
</style>
