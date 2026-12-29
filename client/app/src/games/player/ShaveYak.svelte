<script lang="ts">
  /**
   * client/app/src/games/player/ShaveYak.svelte
   *
   * "Shave The Yak" — full 3D version with Three.js.
   *
   * Visual approach:
   *   - Three.js scene with procedurally built yak model from basic geometries
   *   - Fur texture: a canvas texture painted brown, erased along swipe paths
   *   - Pink "skin" material underneath, revealed when fur is shaved
   *   - A swipe that starts on the fur shaves (raycast to UV, erase the fur
   *     texture); a drag that starts beside the yak turns the camera
   *     (OrbitControls; two fingers on the grass also zoom)
   *   - Slipping off the yak mid-swipe is a miss: the server shoves the yak
   *     (whole-group pose only) and it starts to wobble — it teeters on its
   *     hooves, so the next swipe slips more easily. Left alone it settles
   *     slowly; shaking the phone (devicemotion) steadies it fast, and a
   *     phone without motion gets a "Hold to steady" button instead
   *   - Fur clippings fall from the razor; "+N %" floaters, a rank ladder and
   *     a combo multiplier on the HUD; a "time's up" reveal that turns the
   *     camera once around the shaved yak
   *   - Photo finish: at time's up the phone renders one three-quarter view
   *     of its shaved yak (the same scene, renderer and lights — never the
   *     camera) and sends a small JPEG for the TV's results
   *
   * THE YAK'S LOOK IS FROZEN: YAK_W / YAK_H / SHAVE_RADIUS, createFurCanvas(),
   * eraseSwipeLine(), buildYak(), the renderer settings (createRenderer) and
   * the lights must not change. Only the pose of the whole yakGroup and the
   * camera may move.
   *
   * Swipe coords are mapped to YAK_W x YAK_H space per fur shell (body or
   * head). Per-frame samples are batched into polylines sent at most every
   * SEND_INTERVAL_MS (G19-1: 90–120 Hz phones used to exceed the room's
   * 60 msg/s limit), tagged with a per-gesture strokeId and the shell they
   * were erased on (G19-3). A miss is sent as two points in viewport space
   * (scaled to YAK_W × YAK_H, centred on the yak) so the server can read the
   * push's direction and torque.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import * as THREE from "three";
  import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
  import Icon from "../../components/Icon.svelte";
  import { errorHaptic, impactHaptic, successHaptic } from "../../lib/haptics";
  import { markMotionPermissionGranted } from "../../lib/permissions";
  import { watchMediaResume, type MediaResumeWatcher } from "../../lib/mediaResume";
  import {
    installYakAudioUnlock,
    playYakRankUp,
    playYakSlip,
    playYakSteady,
    setClipperSpeed,
    setYakSoundEnabled,
    startClipper,
    stopClipper,
    unlockYakAudio,
    yakSoundEnabled,
  } from "../shared/shaveYakFx";

  export let room: Room;
  export let state: RoomState;

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setYakSoundEnabled(soundOn);
  }

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked both). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Yak canvas virtual dimensions (must match server YAK_W / YAK_H) ──
  const YAK_W = 300;
  const YAK_H = 280;
  const SHAVE_RADIUS = 8;
  const MIN_SWIPE_SEGMENT_SQ = 9;
  /** G19-1: at most one swipe message per 50 ms (≤ 20 msg/s). */
  const SEND_INTERVAL_MS = 50;
  /** Must match the server's MAX_PATH_POINTS (anchor + queued points). */
  const MAX_PATH_POINTS = 32;
  /** A jump of more than half the texture in U is the sphere's UV seam. */
  const SEAM_JUMP_U = 0.5;
  /** Fur clippings per erased sample (1 with reduced motion). */
  const CLIPPINGS_PER_SAMPLE = 3;
  const MAX_CLIPPINGS = 60;
  const CLIPPING_LIFE_MS = 900;
  /** The fur's own browns, copied as values (createFurCanvas is untouched). */
  const CLIPPING_COLORS = [0x8b6914, 0x7c5b3a, 0x6b4f0a];
  /** Height of the ground disc; clippings settle on it. */
  const GROUND_Y = -0.75;
  /** A shove of this many viewport px (YAK_W space) moves the yak 1 world unit. */
  const SHOVE_PX_PER_UNIT = 150;
  /** Fallback until yak_round_start brings the server's rules. */
  const DEFAULT_POSE_RECOVER_MS = 3000;
  /**
   * Camera: orbit target and the phone's view, exactly as the yak was always
   * shown (it must not change). Only the photo finish fits the whole body.
   */
  const CAMERA_TARGET = new THREE.Vector3(0, 0.3, 0);
  const CAMERA_HOME = new THREE.Vector3(0, 1.5, 3.5);
  const CAMERA_DIR = CAMERA_HOME.clone().sub(CAMERA_TARGET).normalize();
  const CAMERA_BASE_DISTANCE = Math.hypot(1.2, 3.5);
  const CAMERA_FOV = 50;
  /** Half the fur body's width (1.42) plus a margin, kept inside the photo. */
  const FIT_HALF_WIDTH = 1.42 * 1.12;
  /** Reveal (P4): when the slow turn around the yak starts and how long it takes. */
  const REVEAL_SPIN_DELAY_MS = 450;
  const REVEAL_SPIN_MS = 2700;
  /** A drag beside the yak longer than this counts as "turned" (hides the hint). */
  const DRAG_TURN_PX = 12;
  /** Floaters and rank pops only follow fresh local shaving (not a resync). */
  const LIVE_FEEDBACK_MS = 800;
  /**
   * Shake to steady: a wobbly yak teeters on its hooves — a roll about the
   * ground under it plus a small extra yaw (whole-group pose only). Radians
   * at full wobble; reduced motion gets a still lean instead of the sway.
   */
  const WOBBLE_ROLL = 0.2;
  const WOBBLE_YAW = 0.14;
  const WOBBLE_LEAN = 0.12;
  const WOBBLE_HZ = 1.2;
  /** A shake peak: |accelerationIncludingGravity| above ARM, re-armed below REARM (m/s²). */
  const SHAKE_ARM = 15;
  const SHAKE_REARM = 11.5;
  /** Motion counts as working while events keep arriving this recently. */
  const MOTION_LIVE_MS = 1500;
  /** Holding the Steady button sends a jolt this often. */
  const STEADY_HOLD_REPEAT_MS = 200;
  /** Fallbacks until yak_round_start brings the server's rules. */
  const DEFAULT_STEADY_EPSILON = 0.06;
  const DEFAULT_STEADY_MIN_INTERVAL_MS = 90;
  /** Photo finish: taken this long after time's up (the yak has settled). */
  const PHOTO_DELAY_MS = 500;
  const PHOTO_W = 240;
  const PHOTO_H = 180;
  /** Must match the server's PHOTO_MAX_CHARS. */
  const PHOTO_MAX_CHARS = 60_000;
  /** The photo's three-quarter view: the default camera direction turned this far. */
  const PHOTO_TURN = 0.6;
  const Y_AXIS = new THREE.Vector3(0, 1, 0);
  /** The yak teeters about the ground point under its middle. */
  const WOBBLE_PIVOT = new THREE.Vector3(0, GROUND_Y, 0);

  type Rank = "S" | "A" | "B" | "C" | "D";
  const RANK_ORDER: Rank[] = ["S", "A", "B", "C", "D"];
  interface RankRung {
    rank: Rank;
    min: number;
  }
  /** The server's rules (shavedPercent.ts) — the phone keeps no copy. */
  interface YakRules {
    ranks: RankRung[];
    comboCap: number;
    comboStepPercent: number;
    bonusPerLevel: number;
    poseRecoverMs: number;
    steadyEpsilon?: number;
    steadyMinIntervalMs?: number;
  }
  /** Pose fields of shave_update / yak_nudge / yak_steady (absolute at send time). */
  interface PoseMessage {
    yakOffsetX?: unknown;
    yakOffsetY?: unknown;
    yakRotation?: unknown;
    wobble?: unknown;
    unsteady?: unknown;
  }
  interface RoundResult {
    playerId: string;
    playerName: string;
    slot: number;
    shavedPercent: number;
    rank: Rank;
    score: number;
    comboMax: number;
    hits: number;
    misses: number;
    place: number;
  }
  interface Floater {
    id: number;
    x: number;
    y: number;
    text: string;
  }

  // ── Reactive state ────────────────────────────────────────────────────
  let shavedPercent = 0;
  let rank: Rank = "D";
  let score = 0;
  let combo = 0;
  let multiplier = 1;
  let timeLeft = 0;
  /** G19-2: false when this phone sits out the round (bracket bye / eliminated). */
  let participating = true;
  /** Shaving starts once the server's yak_round_start arrives (not in the grace). */
  let roundReady = false;
  let bracketInfo: { wave: number; totalWaves: number } | null = null;
  let currentRoundNum: number | null = null;
  let rules: YakRules | null = null;
  /** P4: this phone's result once time is up (null while shaving). */
  let result: RoundResult | null = null;
  let resultOf = 0;
  let practiceResult = false;
  /** Hint stays until the player has shaved or turned the yak (P6). */
  let hasShaved = false;
  let hasTurned = false;
  /** Keys that replay one-shot animations. */
  let missFlash = 0;
  let rankPop = 0;
  let comboAnim: "" | "pop" | "shake" = "";
  let comboKey = 0;
  let floaters: Floater[] = [];
  let floaterSeq = 0;
  let lastFloaterPct = 0;
  let webglFailed = false;
  const reducedMotion =
    typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  // ── Yak pose (P1) ─────────────────────────────────────────────────────
  /**
   * Server pose (viewport px + yaw), wobble (0–1) and overall unsteadiness
   * (0–1) as of `at`; all decay toward 0 by the same factor.
   */
  let pose = { x: 0, y: 0, rot: 0, wobble: 0, unsteady: 0, at: 0 };
  let hopAt = -Infinity;
  const poseTarget = new THREE.Vector3();
  const camForward = new THREE.Vector3();
  const camRight = new THREE.Vector3();
  const yakCentre = new THREE.Vector3();
  /** The eased shove (position and yaw) before the wobble is added on top. */
  const basePos = new THREE.Vector3();
  let baseYaw = 0;
  let wobbleShown = 0;
  const pivotTurned = new THREE.Vector3();

  // ── Shake to steady ───────────────────────────────────────────────────
  /** How rattled the yak is now (0–1), refreshed ten times a second. */
  let steadyLevel = 0;
  /** True while devicemotion events with data keep arriving. */
  let motionLive = false;
  let lastMotionAt = -Infinity;
  let shakeArmed = true;
  let lastSteadySentAt = -Infinity;
  /** Replays the icon's jolt wiggle on every jolt sent. */
  let joltKey = 0;
  let steadyPopKey = 0;
  let steadyPopVisible = false;
  let steadyPopTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTimer: ReturnType<typeof setInterval> | null = null;
  let motionNote = "";
  type MotionPermissionApi = { requestPermission?: () => Promise<string> };
  const hasMotionApi = typeof DeviceMotionEvent !== "undefined";
  /**
   * iOS gates motion behind requestPermission() from a tap, per page session.
   * The lobby asks once; if no motion arrives here (skipped, or lost on a
   * reload) the Steady button offers to ask again.
   */
  const canRequestMotion =
    hasMotionApi && typeof (DeviceMotionEvent as unknown as MotionPermissionApi).requestPermission === "function";

  // ── Photo finish ──────────────────────────────────────────────────────
  /** performance.now() at which to take the photo (null = none due). */
  let photoAt: number | null = null;
  const photoCamera = new THREE.PerspectiveCamera(CAMERA_FOV, 1, 0.1, 100);
  const photoDir = new THREE.Vector3();
  const photoBox = new THREE.Box3();
  const photoCorner = new THREE.Vector3();

  // ── Three.js refs ─────────────────────────────────────────────────────
  let containerEl: HTMLDivElement;
  let renderer: THREE.WebGLRenderer;
  let scene: THREE.Scene;
  let camera: THREE.PerspectiveCamera;
  let controls: OrbitControls;
  let yakGroup: THREE.Group;
  let furMesh: THREE.Mesh;
  let furCanvas: HTMLCanvasElement;
  let furCtx: CanvasRenderingContext2D;
  let furTexture: THREE.CanvasTexture;
  let headFurMesh: THREE.Mesh;
  let headFurCanvas: HTMLCanvasElement;
  let headFurCtx: CanvasRenderingContext2D;
  let headFurTexture: THREE.CanvasTexture;
  let raycaster: THREE.Raycaster;
  let animFrameId: number;
  let lastFrameAt = 0;
  let containerRect: DOMRect | null = null;
  let resizeObserver: ResizeObserver | null = null;
  /** P4: the camera's turn around the shaved yak. */
  let revealAt: number | null = null;
  let revealSpherical: THREE.Spherical | null = null;
  const spinSpherical = new THREE.Spherical();

  const pointerNdc = new THREE.Vector2();
  const raycastTargets: THREE.Object3D[] = [];
  const raycastHits: THREE.Intersection[] = [];

  // Swipe tracking
  let swiping = false;
  let swipingHead = false; // tracks whether the current swipe is on the head
  let lastUV: { u: number; v: number } | null = null;
  let lastPt: { x: number; y: number } | null = null; // in YAK_W/YAK_H space for server
  /** Incremented once per finger-down gesture; sent with every message. */
  let strokeId = 0;
  /** Last point the server already has for this segment (polyline start). */
  let sendAnchor: { x: number; y: number } | null = null;
  /** Flattened [x, y, …] points erased locally but not yet sent. */
  let pathPoints: number[] = [];
  let lastSendAt = 0;
  /** Set after crossing a non-fur part: the next fur hit starts a new segment. */
  let needsRestart = false;
  /**
   * What the current non-shaving gesture is: "orbit" (started beside the
   * yak; OrbitControls turns the camera) or "locked" (a slip or a second
   * finger ended a shave — the camera stays still until the finger lifts).
   */
  let gesture: "none" | "orbit" | "locked" = "none";
  let orbitFrom: { x: number; y: number } | null = null;
  /** Client px of the finger's last spot on the fur (start of a miss). */
  let lastFurClient: { x: number; y: number } | null = null;
  /** Container-relative px of the last shaving pointer (floaters spawn here). */
  let lastPointer: { x: number; y: number } | null = null;
  let lastPointerAt = -Infinity;

  interface PendingSwipeSegment {
    u: number;
    v: number;
    x: number;
    y: number;
    pointX: number;
    pointY: number;
    pointZ: number;
  }
  let pendingSwipe: PendingSwipeSegment | null = null;

  // ── Fur canvas initialization ─────────────────────────────────────────
  function createFurCanvas(): HTMLCanvasElement {
    const c = document.createElement("canvas");
    c.width = YAK_W;
    c.height = YAK_H;
    const ctx = c.getContext("2d")!;

    // Fill with brown fur color
    ctx.fillStyle = "#8b6914";
    ctx.fillRect(0, 0, YAK_W, YAK_H);

    // Add texture variation
    ctx.fillStyle = "#7c5b3a";
    for (let i = 0; i < 200; i++) {
      const x = Math.random() * YAK_W;
      const y = Math.random() * YAK_H;
      ctx.beginPath();
      ctx.ellipse(x, y, 3 + Math.random() * 8, 1 + Math.random() * 4, Math.random() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }

    // Wavy fur strokes
    ctx.strokeStyle = "#6b4f0a";
    ctx.lineWidth = 1.5;
    ctx.globalAlpha = 0.4;
    for (let i = 0; i < 60; i++) {
      const x1 = Math.random() * YAK_W;
      const y1 = Math.random() * YAK_H;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo(
        x1 + (Math.random() - 0.5) * 20,
        y1 + (Math.random() - 0.5) * 20,
        x1 + (Math.random() - 0.5) * 30,
        y1 + (Math.random() - 0.5) * 10,
      );
      ctx.stroke();
    }
    ctx.globalAlpha = 1.0;

    return c;
  }

  function updateContainerRect() {
    containerRect = containerEl?.getBoundingClientRect() ?? null;
  }

  /** Erase circles along a line on a fur canvas (UV space mapped to pixels). */
  function eraseSwipeLine(u1: number, v1: number, u2: number, v2: number, ctx: CanvasRenderingContext2D, texture: THREE.CanvasTexture) {
    if (!ctx) return;
    // UV to pixel coords
    const x1 = u1 * YAK_W;
    const y1 = (1 - v1) * YAK_H; // V is flipped in Three.js
    const x2 = u2 * YAK_W;
    const y2 = (1 - v2) * YAK_H;

    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "rgba(0,0,0,1)";

    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const steps = Math.max(1, Math.ceil(dist / (SHAVE_RADIUS * 0.5)));

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      ctx.beginPath();
      ctx.arc(x1 + dx * t, y1 + dy * t, SHAVE_RADIUS, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
    texture.needsUpdate = true;
  }

  // ── Build the 3D yak model ────────────────────────────────────────────
  function buildYak(): THREE.Group {
    const group = new THREE.Group();
    const skinColor = 0xf9b4c2;
    const hoofColor = 0x6b4f3a;
    const hornColor = 0xc9a96e;

    const skinMat = new THREE.MeshStandardMaterial({ color: skinColor, roughness: 0.7 });
    const hoofMat = new THREE.MeshStandardMaterial({ color: hoofColor, roughness: 0.8 });
    const hornMat = new THREE.MeshStandardMaterial({ color: hornColor, roughness: 0.5, metalness: 0.1 });
    const eyeWhiteMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.3 });
    const pupilMat = new THREE.MeshStandardMaterial({ color: 0x333333, roughness: 0.3 });

    // Body — elongated ellipsoid
    const bodyGeom = new THREE.SphereGeometry(1, 32, 24);
    bodyGeom.scale(1.4, 1.0, 1.0);
    const body = new THREE.Mesh(bodyGeom, skinMat);
    body.position.set(0, 0.3, 0);
    group.add(body);

    // Fur shell — slightly larger body with fur texture
    furCanvas = createFurCanvas();
    furCtx = furCanvas.getContext("2d")!;
    furTexture = new THREE.CanvasTexture(furCanvas);
    furTexture.wrapS = THREE.RepeatWrapping;
    furTexture.wrapT = THREE.RepeatWrapping;

    const furMat = new THREE.MeshStandardMaterial({
      map: furTexture,
      transparent: true,
      roughness: 0.9,
      side: THREE.DoubleSide,
    });
    const furGeom = new THREE.SphereGeometry(1, 32, 24);
    furGeom.scale(1.42, 1.02, 1.02);
    furMesh = new THREE.Mesh(furGeom, furMat);
    furMesh.position.set(0, 0.3, 0);
    group.add(furMesh);

    // Head
    const headGeom = new THREE.SphereGeometry(0.55, 24, 20);
    headGeom.scale(1.0, 0.9, 0.9);
    const head = new THREE.Mesh(headGeom, skinMat);
    head.position.set(0, 0.95, 0.8);
    group.add(head);

    // Head fur
    headFurCanvas = createFurCanvas();
    headFurCtx = headFurCanvas.getContext("2d")!;
    headFurTexture = new THREE.CanvasTexture(headFurCanvas);
    headFurTexture.wrapS = THREE.RepeatWrapping;
    headFurTexture.wrapT = THREE.RepeatWrapping;

    const headFurGeom = new THREE.SphereGeometry(0.57, 24, 20);
    headFurGeom.scale(1.0, 0.92, 0.92);
    const headFurMat = new THREE.MeshStandardMaterial({
      map: headFurTexture,
      transparent: true,
      roughness: 0.9,
    });
    headFurMesh = new THREE.Mesh(headFurGeom, headFurMat);
    headFurMesh.position.set(0, 0.95, 0.8);
    group.add(headFurMesh);

    // Snout
    const snoutGeom = new THREE.SphereGeometry(0.22, 16, 12);
    snoutGeom.scale(1.2, 0.8, 1.0);
    const snoutMat = new THREE.MeshStandardMaterial({ color: 0xfcd5de, roughness: 0.6 });
    const snout = new THREE.Mesh(snoutGeom, snoutMat);
    snout.position.set(0, 0.78, 1.25);
    group.add(snout);

    // Nostrils
    const nostrilGeom = new THREE.SphereGeometry(0.04, 8, 8);
    const nostrilMat = new THREE.MeshStandardMaterial({ color: 0xd97890 });
    const nostrilL = new THREE.Mesh(nostrilGeom, nostrilMat);
    nostrilL.position.set(-0.08, 0.78, 1.42);
    group.add(nostrilL);
    const nostrilR = new THREE.Mesh(nostrilGeom, nostrilMat);
    nostrilR.position.set(0.08, 0.78, 1.42);
    group.add(nostrilR);

    // Eyes
    const eyeGeom = new THREE.SphereGeometry(0.1, 12, 10);
    const eyeL = new THREE.Mesh(eyeGeom, eyeWhiteMat);
    eyeL.position.set(-0.2, 1.05, 1.15);
    group.add(eyeL);
    const eyeR = new THREE.Mesh(eyeGeom, eyeWhiteMat);
    eyeR.position.set(0.2, 1.05, 1.15);
    group.add(eyeR);

    // Pupils
    const pupilGeom = new THREE.SphereGeometry(0.055, 10, 8);
    const pupilL = new THREE.Mesh(pupilGeom, pupilMat);
    pupilL.position.set(-0.2, 1.05, 1.24);
    group.add(pupilL);
    const pupilR = new THREE.Mesh(pupilGeom, pupilMat);
    pupilR.position.set(0.2, 1.05, 1.24);
    group.add(pupilR);

    // Eye highlights
    const highlightGeom = new THREE.SphereGeometry(0.025, 8, 6);
    const highlightMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.5 });
    const hlL = new THREE.Mesh(highlightGeom, highlightMat);
    hlL.position.set(-0.17, 1.08, 1.24);
    group.add(hlL);
    const hlR = new THREE.Mesh(highlightGeom, highlightMat);
    hlR.position.set(0.23, 1.08, 1.24);
    group.add(hlR);

    // Horns — curved using TubeGeometry
    const hornCurveL = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(-0.25, 1.3, 0.75),
      new THREE.Vector3(-0.45, 1.7, 0.6),
      new THREE.Vector3(-0.35, 1.85, 0.5),
    );
    const hornGeomL = new THREE.TubeGeometry(hornCurveL, 12, 0.06, 8, false);
    const hornL = new THREE.Mesh(hornGeomL, hornMat);
    group.add(hornL);

    const hornCurveR = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(0.25, 1.3, 0.75),
      new THREE.Vector3(0.45, 1.7, 0.6),
      new THREE.Vector3(0.35, 1.85, 0.5),
    );
    const hornGeomR = new THREE.TubeGeometry(hornCurveR, 12, 0.06, 8, false);
    const hornR = new THREE.Mesh(hornGeomR, hornMat);
    group.add(hornR);

    // Ears
    const earGeom = new THREE.SphereGeometry(0.12, 10, 8);
    earGeom.scale(1.6, 0.6, 1.0);
    const earL = new THREE.Mesh(earGeom, skinMat);
    earL.position.set(-0.45, 1.05, 0.65);
    earL.rotation.z = 0.3;
    group.add(earL);
    const earR = new THREE.Mesh(earGeom, skinMat);
    earR.position.set(0.45, 1.05, 0.65);
    earR.rotation.z = -0.3;
    group.add(earR);

    // Legs — 4 cylinders
    const legGeom = new THREE.CylinderGeometry(0.12, 0.1, 0.7, 12);
    const legPositions = [
      [-0.55, -0.4, 0.4],  // front-left
      [0.55, -0.4, 0.4],   // front-right
      [-0.5, -0.4, -0.5],  // back-left
      [0.5, -0.4, -0.5],   // back-right
    ];
    for (const pos of legPositions) {
      const leg = new THREE.Mesh(legGeom, skinMat);
      leg.position.set(pos[0], pos[1], pos[2]);
      group.add(leg);

      // Hoof
      const hoofGeom = new THREE.CylinderGeometry(0.12, 0.13, 0.12, 12);
      const hoof = new THREE.Mesh(hoofGeom, hoofMat);
      hoof.position.set(pos[0], pos[1] - 0.4, pos[2]);
      group.add(hoof);
    }

    // Tail — curved tube
    const tailCurve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(0, 0.5, -1.0),
      new THREE.Vector3(0, 1.0, -1.3),
      new THREE.Vector3(0.1, 1.2, -1.15),
    );
    const tailGeom = new THREE.TubeGeometry(tailCurve, 10, 0.05, 8, false);
    const tail = new THREE.Mesh(tailGeom, skinMat);
    group.add(tail);

    // Tail tuft
    const tuftGeom = new THREE.SphereGeometry(0.1, 10, 8);
    const tuft = new THREE.Mesh(tuftGeom, skinMat);
    tuft.position.set(0.1, 1.2, -1.15);
    group.add(tuft);

    raycastTargets.length = 0;
    raycastTargets.push(...group.children);

    return group;
  }

  /** The renderer, exactly as it has always been set up (frozen). */
  function createRenderer(w: number, h: number) {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
  }

  // ── Fur clippings (scene FX, outside yakGroup) ────────────────────────
  interface Clipping {
    mesh: THREE.Mesh;
    material: THREE.MeshBasicMaterial;
    velocity: THREE.Vector3;
    spin: THREE.Vector3;
    bornAt: number;
    active: boolean;
    landed: boolean;
  }

  let clippingGeometry: THREE.BoxGeometry | null = null;
  const clippingPool: Clipping[] = [];
  let nextClipping = 0;

  function initClippingPool() {
    if (!scene || clippingPool.length > 0) return;
    clippingGeometry = new THREE.BoxGeometry(1, 0.22, 0.5);
    for (let i = 0; i < MAX_CLIPPINGS; i++) {
      const material = new THREE.MeshBasicMaterial({
        color: CLIPPING_COLORS[i % CLIPPING_COLORS.length],
        transparent: true,
        opacity: 0,
      });
      const mesh = new THREE.Mesh(clippingGeometry, material);
      mesh.visible = false;
      scene.add(mesh);
      clippingPool.push({
        mesh,
        material,
        velocity: new THREE.Vector3(),
        spin: new THREE.Vector3(),
        bornAt: 0,
        active: false,
        landed: false,
      });
    }
  }

  /** Snip a few clippings off at a world-space hit point; they tumble down. */
  function spawnClippings(pointX: number, pointY: number, pointZ: number) {
    if (clippingPool.length === 0) return;
    const now = performance.now();
    // Outward from the yak's middle, so they fly off the fur, not into it.
    yakCentre.set(pointX, pointY, pointZ).sub(yakGroup.position);
    yakCentre.y -= 0.3;
    yakCentre.normalize();
    const count = reducedMotion ? 1 : CLIPPINGS_PER_SAMPLE;
    for (let i = 0; i < count; i++) {
      const c = clippingPool[nextClipping];
      nextClipping = (nextClipping + 1) % clippingPool.length;
      c.active = true;
      c.landed = false;
      c.bornAt = now;
      c.mesh.visible = true;
      c.mesh.position.set(pointX, pointY, pointZ);
      c.mesh.scale.setScalar(0.05 + Math.random() * 0.04);
      c.mesh.rotation.set(Math.random() * Math.PI, Math.random() * Math.PI, 0);
      c.velocity.set(
        yakCentre.x * 0.9 + (Math.random() - 0.5) * 0.8,
        yakCentre.y * 0.9 + Math.random() * 0.6,
        yakCentre.z * 0.9 + (Math.random() - 0.5) * 0.8,
      );
      c.spin.set((Math.random() - 0.5) * 12, (Math.random() - 0.5) * 12, (Math.random() - 0.5) * 12);
      c.material.opacity = 1;
    }
  }

  /** Time-based (not per frame), so 120 Hz screens look the same as 60 Hz. */
  function updateClippings(now: number, dt: number) {
    for (const c of clippingPool) {
      if (!c.active) continue;
      const age = now - c.bornAt;
      if (age > CLIPPING_LIFE_MS) {
        c.active = false;
        c.mesh.visible = false;
        c.material.opacity = 0;
        continue;
      }
      if (!c.landed) {
        c.velocity.y -= 6 * dt; // gravity
        c.mesh.position.addScaledVector(c.velocity, dt);
        c.mesh.rotation.x += c.spin.x * dt;
        c.mesh.rotation.y += c.spin.y * dt;
        c.mesh.rotation.z += c.spin.z * dt;
        if (c.mesh.position.y <= GROUND_Y + 0.01) {
          // Settle flat on the grass for the rest of its short life.
          c.mesh.position.y = GROUND_Y + 0.01;
          c.mesh.rotation.x = 0;
          c.mesh.rotation.z = 0;
          c.landed = true;
        }
      }
      c.material.opacity = Math.min(1, (1 - age / CLIPPING_LIFE_MS) / 0.4);
    }
  }

  // ── Hit-test / raycast ────────────────────────────────────────────────
  interface FurHit {
    uv: THREE.Vector2;
    point: THREE.Vector3;
    isHead: boolean;
  }

  /**
   * null = the pointer is off the yak; "blocked" = the nearest surface is a
   * non-fur part (snout, eyes, horns, ears, legs, tail). G19-3: those parts'
   * UVs used to be treated as body fur, erasing fur the server never shaved.
   */
  function getUVFromPointer(clientX: number, clientY: number): FurHit | "blocked" | null {
    if (!containerEl || !furMesh || !headFurMesh || raycastTargets.length === 0) return null;
    if (!containerRect) updateContainerRect();
    const rect = containerRect;
    if (!rect || rect.width === 0 || rect.height === 0) return null;

    pointerNdc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    raycaster.setFromCamera(pointerNdc, camera);

    raycastHits.length = 0;
    raycaster.intersectObjects(raycastTargets, false, raycastHits);
    const nearest = raycastHits[0];
    if (!nearest) return null;
    if ((nearest.object === furMesh || nearest.object === headFurMesh) && nearest.uv) {
      return { uv: nearest.uv, point: nearest.point, isHead: nearest.object === headFurMesh };
    }
    return "blocked";
  }

  function uvToYakCoords(uv: THREE.Vector2): { x: number; y: number } {
    return {
      x: uv.x * YAK_W,
      y: (1 - uv.y) * YAK_H, // flip V
    };
  }

  // ── Touch / pointer handlers ──────────────────────────────────────────
  /** Begin a new segment (same stroke) at `hit` — no line from the old point. */
  function startSegment(hit: FurHit) {
    swipingHead = hit.isHead;
    lastUV = { u: hit.uv.x, v: hit.uv.y };
    lastPt = uvToYakCoords(hit.uv);
    sendAnchor = { x: lastPt.x, y: lastPt.y };
    pathPoints = [];
    pendingSwipe = null;
    needsRestart = false;
  }

  /** End the shaving stroke. The camera stays put until the finger lifts (P6). */
  function resetStroke() {
    swiping = false;
    swipingHead = false;
    lastUV = null;
    lastPt = null;
    pendingSwipe = null;
    sendAnchor = null;
    pathPoints = [];
    needsRestart = false;
    stopClipper();
  }

  function rememberPointer(e: PointerEvent) {
    if (!containerRect) return;
    lastPointer = { x: e.clientX - containerRect.left, y: e.clientY - containerRect.top };
    lastPointerAt = performance.now();
  }

  /**
   * Capture phase on the viewport, so it runs BEFORE OrbitControls' own
   * pointerdown on the canvas: a finger that lands on fur switches the
   * controls off before they ever track it (P6), and a finger beside the yak
   * leaves them on to turn the camera.
   */
  function onPointerDownCapture(e: PointerEvent) {
    if (!renderer || e.target !== renderer.domElement || !controls) return;
    if (result) {
      controls.enabled = false;
      return;
    }
    if (e.pointerType === "touch" && !e.isPrimary) {
      // A second finger mid-shave ends the stroke; the rest of the gesture
      // does nothing. Two fingers that start beside the yak still zoom/turn.
      if (swiping) {
        flushStroke();
        resetStroke();
        gesture = "locked";
      }
      return;
    }
    updateContainerRect();
    const hit = participating && roundReady ? getUVFromPointer(e.clientX, e.clientY) : null;
    if (hit && hit !== "blocked") {
      controls.enabled = false; // before OrbitControls sees this pointer
      try {
        renderer.domElement.setPointerCapture(e.pointerId);
      } catch {
        // Pointer already gone — the move/up handlers cope.
      }
      swiping = true;
      gesture = "none";
      strokeId++;
      startSegment(hit);
      lastFurClient = { x: e.clientX, y: e.clientY };
      rememberPointer(e);
      impactHaptic("light");
      unlockYakAudio();
      startClipper();
    } else {
      controls.enabled = true;
      gesture = "orbit";
      orbitFrom = { x: e.clientX, y: e.clientY };
    }
  }

  /** Erase the latest frame sample locally and queue it for the server. */
  function consumePendingSwipe() {
    if (!pendingSwipe || !lastUV || !lastPt) return;

    const ctx = swipingHead ? headFurCtx : furCtx;
    const tex = swipingHead ? headFurTexture : furTexture;
    eraseSwipeLine(lastUV.u, lastUV.v, pendingSwipe.u, pendingSwipe.v, ctx, tex);
    spawnClippings(pendingSwipe.pointX, pendingSwipe.pointY, pendingSwipe.pointZ);
    pathPoints.push(pendingSwipe.x, pendingSwipe.y);
    hasShaved = true;

    lastUV = { u: pendingSwipe.u, v: pendingSwipe.v };
    lastPt = { x: pendingSwipe.x, y: pendingSwipe.y };
    pendingSwipe = null;
  }

  /** Send the queued points as one polyline (anchor + points). */
  function sendPath() {
    if (!sendAnchor || pathPoints.length === 0) return;
    room.send("game_input", {
      action: "swipe",
      strokeId,
      part: swipingHead ? "head" : "body",
      points: [sendAnchor.x, sendAnchor.y, ...pathPoints],
      onTarget: true,
    });
    sendAnchor = { x: pathPoints[pathPoints.length - 2], y: pathPoints[pathPoints.length - 1] };
    pathPoints = [];
    lastSendAt = performance.now();
  }

  /** Per-frame: erase locally right away, but send at most every SEND_INTERVAL_MS. */
  function pumpSwipe() {
    consumePendingSwipe();
    if (pathPoints.length === 0) return;
    const full = pathPoints.length / 2 >= MAX_PATH_POINTS - 1;
    if (full || performance.now() - lastSendAt >= SEND_INTERVAL_MS) sendPath();
  }

  /** Flush everything queued for the current segment. */
  function flushStroke() {
    consumePendingSwipe();
    sendPath();
  }

  // C10: one named pointermove handler so every listener can be removed on
  // teardown.
  function onPointerMove(e: PointerEvent) {
    if (e.pointerType === "touch" && e.isPrimary === false) return;
    if (gesture === "orbit" && orbitFrom && !hasTurned) {
      if (Math.hypot(e.clientX - orbitFrom.x, e.clientY - orbitFrom.y) > DRAG_TURN_PX) hasTurned = true;
    }
    if (!swiping) return;
    const hit = getUVFromPointer(e.clientX, e.clientY);

    if (hit === null) {
      onMissSwipe(e);
      return;
    }
    if (hit === "blocked") {
      // Over a horn/snout/leg: stop shaving until the finger is back on fur.
      flushStroke();
      needsRestart = true;
      setClipperSpeed(0.08);
      return;
    }
    lastFurClient = { x: e.clientX, y: e.clientY };
    rememberPointer(e);

    const refU = pendingSwipe ? pendingSwipe.u : lastUV?.u;
    const seamJump = refU !== undefined && Math.abs(hit.uv.x - refU) > SEAM_JUMP_U;
    if (needsRestart || !lastPt || hit.isHead !== swipingHead || seamJump) {
      // G19-3: never draw (or send) a segment across shells or the UV seam.
      flushStroke();
      startSegment(hit);
      return;
    }

    const currentPt = uvToYakCoords(hit.uv);
    const dx = currentPt.x - lastPt.x;
    const dy = currentPt.y - lastPt.y;
    if (dx * dx + dy * dy < MIN_SWIPE_SEGMENT_SQ) return;
    setClipperSpeed(Math.min(1, Math.hypot(dx, dy) / 22));

    pendingSwipe = {
      u: hit.uv.x,
      v: hit.uv.y,
      x: currentPt.x,
      y: currentPt.y,
      pointX: hit.point.x,
      pointY: hit.point.y,
      pointZ: hit.point.z,
    };
  }

  function onPointerUp(e: PointerEvent) {
    if (e.pointerType === "touch" && e.isPrimary === false) return;
    if (swiping) {
      flushStroke();
      resetStroke();
    }
    gesture = "none";
    orbitFrom = null;
    if (controls) controls.enabled = !result;
  }

  /** Where the yak's middle is on screen now (client px). */
  function yakScreenCentre(rect: DOMRect): { x: number; y: number } {
    if (!camera || !yakGroup) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    yakCentre.set(yakGroup.position.x, yakGroup.position.y + 0.3, yakGroup.position.z).project(camera);
    return {
      x: rect.left + ((yakCentre.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - yakCentre.y) / 2) * rect.height,
    };
  }

  // Off-target swipe: the finger left the yak mid-stroke (P1).
  function onMissSwipe(e: PointerEvent) {
    flushStroke();
    if (!containerRect) updateContainerRect();
    const rect = containerRect;
    if (lastFurClient && rect && rect.width > 0 && rect.height > 0) {
      // Viewport space scaled to YAK_W × YAK_H, with the yak's centre in the
      // middle: start = last spot on the fur, end = where the finger left.
      const c = yakScreenCentre(rect);
      const toYak = (cx: number, cy: number) => [
        ((cx - c.x) / rect.width) * YAK_W + YAK_W / 2,
        ((cy - c.y) / rect.height) * YAK_H + YAK_H / 2,
      ];
      room.send("game_input", {
        action: "swipe",
        strokeId,
        part: swipingHead ? "head" : "body",
        points: [...toYak(lastFurClient.x, lastFurClient.y), ...toYak(e.clientX, e.clientY)],
        onTarget: false,
      });
    }
    resetStroke();
    gesture = "locked"; // P6: no camera swing under the finger after a slip
    missFlash++;
    errorHaptic();
    playYakSlip();
  }

  // ── Server messages ───────────────────────────────────────────────────
  function isRank(v: unknown): v is Rank {
    return typeof v === "string" && (RANK_ORDER as string[]).includes(v);
  }

  /** The server's absolute pose (null = back to the centre, calm). */
  function setPose(d: PoseMessage | null) {
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const unit = (v: unknown) => Math.max(0, Math.min(1, num(v)));
    pose = {
      x: num(d?.yakOffsetX),
      y: num(d?.yakOffsetY),
      rot: num(d?.yakRotation),
      wobble: unit(d?.wobble),
      unsteady: unit(d?.unsteady),
      at: performance.now(),
    };
    refreshSteadyLevel(pose.at);
  }

  function poseDecay(now: number): number {
    const recover = rules?.poseRecoverMs ?? DEFAULT_POSE_RECOVER_MS;
    return Math.exp(-Math.max(0, now - pose.at) / recover);
  }

  function refreshSteadyLevel(now: number) {
    const level = Math.round(pose.unsteady * poseDecay(now) * 100) / 100;
    if (level !== steadyLevel) steadyLevel = level;
  }

  // ── Shake to steady ───────────────────────────────────────────────────
  /** One jolt to the server, if the yak needs steadying (throttled like the server). */
  function sendSteady(): boolean {
    const now = performance.now();
    if (!participating || !roundReady || result) return false;
    if (pose.unsteady * poseDecay(now) < steadyEps) return false;
    const gap = (rules?.steadyMinIntervalMs ?? DEFAULT_STEADY_MIN_INTERVAL_MS) + 15;
    if (now - lastSteadySentAt < gap) return false;
    lastSteadySentAt = now;
    room.send("game_input", { action: "steady" });
    joltKey++;
    impactHaptic("light");
    return true;
  }

  /** A shake peak (with hysteresis, so one shake is one jolt) steadies the yak. */
  function onDeviceMotion(e: DeviceMotionEvent) {
    const a = e.accelerationIncludingGravity;
    if (!a || (a.x == null && a.y == null && a.z == null)) return;
    lastMotionAt = performance.now();
    if (!motionLive) motionLive = true;
    const mag = Math.hypot(a.x ?? 0, a.y ?? 0, a.z ?? 0);
    if (shakeArmed && mag > SHAKE_ARM) {
      shakeArmed = false;
      sendSteady();
    } else if (!shakeArmed && mag < SHAKE_REARM) {
      shakeArmed = true;
    }
  }

  /**
   * Background / lock (lib/mediaResume.ts): a held Steady button whose
   * release the OS swallowed would keep jolting, so stop it; on the way back
   * listen for motion afresh.
   */
  let media: MediaResumeWatcher | null = null;
  function onPageHide() {
    stopHold();
  }
  function onPageResume() {
    window.removeEventListener("devicemotion", onDeviceMotion);
    window.addEventListener("devicemotion", onDeviceMotion);
  }

  /** No motion: holding the button jolts every STEADY_HOLD_REPEAT_MS. */
  function startHold() {
    stopHold();
    sendSteady();
    holdTimer = setInterval(() => {
      if (!sendSteady() && pose.unsteady * poseDecay(performance.now()) < steadyEps) stopHold();
    }, STEADY_HOLD_REPEAT_MS);
  }

  function stopHold() {
    if (holdTimer) clearInterval(holdTimer);
    holdTimer = null;
  }

  function onSteadyKey(e: KeyboardEvent) {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    sendSteady();
  }

  /** iOS: motion was skipped or lost this page session — ask from this tap. */
  async function enableMotion() {
    const motion = hasMotionApi ? (DeviceMotionEvent as unknown as MotionPermissionApi) : null;
    try {
      const answer = typeof motion?.requestPermission === "function" ? await motion.requestPermission() : "granted";
      if (answer === "granted") {
        markMotionPermissionGranted(); // other motion games skip the prompt now
        motionNote = "";
      } else {
        motionNote = "Motion is blocked on this phone — hold the button instead.";
      }
    } catch {
      motionNote = "Couldn't turn on motion — hold the button instead.";
    }
  }

  function onYakSteady(data: PoseMessage & { steadied?: unknown }) {
    if (!data || result) return;
    setPose(data);
    if (data.steadied === true) {
      stopHold();
      steadyPopKey++;
      steadyPopVisible = true;
      if (steadyPopTimer) clearTimeout(steadyPopTimer);
      steadyPopTimer = setTimeout(() => {
        steadyPopVisible = false;
      }, 1100);
      successHaptic();
      playYakSteady();
    }
  }

  function setCombo(next: number, nextMultiplier: number, anim: "pop" | "shake") {
    if (next === combo && anim === "pop") return;
    combo = next;
    multiplier = nextMultiplier;
    comboAnim = anim;
    comboKey++;
  }

  function spawnFloater(text: string) {
    if (!lastPointer || reducedMotion) return;
    const id = ++floaterSeq;
    floaters = [...floaters.slice(-2), { id, x: lastPointer.x, y: lastPointer.y, text }];
    setTimeout(() => {
      floaters = floaters.filter((f) => f.id !== id);
    }, 700);
  }

  function onShaveUpdate(data: PoseMessage & {
    shavedPercent: number;
    score: number;
    combo: number;
    multiplier?: number;
    rank?: string;
  }) {
    if (!data || typeof data.shavedPercent !== "number" || result) return;
    const live = performance.now() - lastPointerAt < LIVE_FEEDBACK_MS;
    const prevRank = rank;
    shavedPercent = data.shavedPercent;
    score = data.score;
    if (isRank(data.rank)) rank = data.rank;
    if (typeof data.combo === "number") setCombo(data.combo, data.multiplier ?? 1, "pop");
    setPose(data);

    // "+N %" at the finger for every whole percent gained (P1-2).
    if (!live) {
      lastFloaterPct = shavedPercent;
    } else if (shavedPercent - lastFloaterPct >= 1) {
      spawnFloater(`+${Math.floor(shavedPercent - lastFloaterPct)}%`);
      lastFloaterPct = shavedPercent;
    }
    // Climbing a rank: the chip pops (P1-3).
    if (live && RANK_ORDER.indexOf(rank) < RANK_ORDER.indexOf(prevRank)) {
      rankPop++;
      successHaptic();
      playYakRankUp(rank);
    }
  }

  function onYakNudge(data: PoseMessage & {
    combo?: number;
    multiplier?: number;
  }) {
    if (!data || result) return;
    // P1: the server's ABSOLUTE pose; animate() eases toward it, sways it by
    // the wobble and lets it drift back to the centre. A hop sells the shove.
    setPose(data);
    hopAt = performance.now();
    // P5: the combo resets on the miss itself, not on the next hit.
    if (typeof data.combo === "number") setCombo(data.combo, data.multiplier ?? 1, "shake");
  }

  function onYakRoundStart(data: {
    round: number;
    participantIds: string[];
    bracket: { wave: number; totalWaves: number } | null;
    rules?: YakRules;
  }) {
    if (!data || !Array.isArray(data.participantIds)) return;
    if (data.round !== currentRoundNum) {
      currentRoundNum = data.round;
      shavedPercent = 0;
      rank = "D";
      score = 0;
      combo = 0;
      multiplier = 1;
      lastFloaterPct = 0;
      result = null;
      revealAt = null;
      photoAt = null;
      setPose(null);
    }
    participating = data.participantIds.includes(room.sessionId);
    bracketInfo = data.bracket ?? null;
    if (data.rules && Array.isArray(data.rules.ranks)) rules = data.rules;
    roundReady = true;
    if (!participating && swiping) resetStroke();
  }

  /** P4: time's up — stop shaving, stamp the result, turn once around the yak. */
  function onYakRoundOver(data: { round: number; practice?: boolean; players: RoundResult[] }) {
    if (!data || !Array.isArray(data.players)) return;
    if (swiping) {
      flushStroke();
      resetStroke();
    }
    gesture = "none";
    const mine = data.players.find((p) => p.playerId === room.sessionId);
    if (!mine || result) return;
    result = mine;
    resultOf = data.players.length;
    practiceResult = data.practice === true;
    shavedPercent = mine.shavedPercent;
    if (isRank(mine.rank)) rank = mine.rank;
    score = mine.score;
    floaters = [];
    stopHold();
    setPose(null); // the yak settles back to the middle (and calms) for its close-up
    if (controls) controls.enabled = false;
    // Photo finish: once it has settled, photograph the shaved yak for the TV.
    if (renderer && !webglFailed) photoAt = performance.now() + PHOTO_DELAY_MS;
    if (camera && !reducedMotion) {
      revealSpherical = new THREE.Spherical().setFromVector3(camera.position.clone().sub(CAMERA_TARGET));
      revealAt = performance.now();
    }
    if (mine.place === 1 && resultOf > 1) successHaptic();
    else impactHaptic("medium");
  }

  /** P8: a refresh mid-round — clear what the server says is already shaved. */
  function onMaskSync(data: { bodyWidth: number; headWidth: number; body: number[]; head: number[] }) {
    if (!data || !furCtx || !headFurCtx) return;
    clearShavedRuns(data.body, data.bodyWidth, furCtx, furTexture);
    clearShavedRuns(data.head, data.headWidth, headFurCtx, headFurTexture);
    hasShaved = true;
  }

  /**
   * Replay run lengths (fur, shaved, fur, … — server `encodeMaskRuns`) onto a
   * fur canvas: every shaved cell becomes transparent, exactly as the brush
   * left it. The fur drawing itself (createFurCanvas) is untouched.
   */
  function clearShavedRuns(
    runs: unknown,
    maskW: unknown,
    ctx: CanvasRenderingContext2D,
    texture: THREE.CanvasTexture,
  ) {
    if (!Array.isArray(runs) || typeof maskW !== "number" || !(maskW > 0)) return;
    const scale = YAK_W / maskW;
    const total = maskW * Math.round(YAK_H / scale);
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "rgba(0,0,0,1)";
    let idx = 0;
    let fur = true;
    for (const raw of runs) {
      const n = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
      if (!fur && n > 0) {
        let start = idx;
        const end = Math.min(total, idx + n);
        while (start < end) {
          const row = Math.floor(start / maskW);
          const rowEnd = Math.min(end, (row + 1) * maskW);
          ctx.fillRect((start - row * maskW) * scale, row * scale, (rowEnd - start) * scale, scale);
          start = rowEnd;
        }
      }
      idx += n;
      fur = !fur;
      if (idx >= total) break;
    }
    ctx.restore();
    texture.needsUpdate = true;
  }

  // ── Photo camera ──────────────────────────────────────────────────────
  /** Far enough that the fur body fits the photo's width (the live view is untouched). */
  function fittedDistance(aspect: number): number {
    const tanHalfW = Math.tan(THREE.MathUtils.degToRad(CAMERA_FOV / 2)) * Math.max(0.2, aspect);
    return Math.max(CAMERA_BASE_DISTANCE, FIT_HALF_WIDTH / tanHalfW);
  }

  // ── Animation loop ────────────────────────────────────────────────────
  /** P1: ease the whole yak toward its (decaying) shove and sway it by its wobble; pose only. */
  function updatePose(now: number) {
    if (!yakGroup) return;
    const k = poseDecay(now);
    // Screen right → the camera's right on the ground; screen down → toward
    // the camera. The yak skids across the grass and never leaves it.
    camera.getWorldDirection(camForward);
    camForward.y = 0;
    if (camForward.lengthSq() < 1e-6) camForward.set(0, 0, -1);
    camForward.normalize();
    camRight.set(-camForward.z, 0, camForward.x);
    poseTarget
      .copy(camRight)
      .multiplyScalar((pose.x * k) / SHOVE_PX_PER_UNIT)
      .addScaledVector(camForward, -(pose.y * k) / SHOVE_PX_PER_UNIT);
    const hop = (now - hopAt) / 280;
    poseTarget.y = !reducedMotion && hop >= 0 && hop < 1 ? 0.09 * Math.sin(Math.PI * hop) : 0;
    basePos.lerp(poseTarget, 0.22);
    baseYaw += (pose.rot * k - baseYaw) * 0.22;

    // Shake to steady: a rattled yak teeters on its hooves — it rolls about
    // the ground under it, with a small extra yaw. Reduced motion: a still
    // lean that eases away as the yak calms.
    wobbleShown += (pose.wobble * k - wobbleShown) * 0.12;
    let roll = 0;
    let wiggle = 0;
    if (wobbleShown > 0.002) {
      if (reducedMotion) {
        roll = WOBBLE_LEAN * wobbleShown;
      } else {
        const phase = (now / 1000) * Math.PI * 2 * WOBBLE_HZ;
        roll = WOBBLE_ROLL * wobbleShown * Math.sin(phase);
        wiggle = WOBBLE_YAW * wobbleShown * Math.sin(phase * 0.6 + 1);
      }
    }
    yakGroup.rotation.set(0, baseYaw + wiggle, roll);
    // Keep the hooves planted: turn about the pivot, not the yak's origin.
    pivotTurned.copy(WOBBLE_PIVOT).applyEuler(yakGroup.rotation);
    yakGroup.position.copy(basePos).add(WOBBLE_PIVOT).sub(pivotTurned);
  }

  /**
   * Photo finish: render one three-quarter view of the settled, shaved yak
   * from the default framing, copy it into a small JPEG and send it for the
   * TV. Same scene, renderer, lights and materials as the game view — only
   * the viewpoint differs, like a turn of the camera. The frame the player
   * sees is rendered straight after this in the same task, so the photo
   * view never reaches the screen (and no renderer setting changes).
   */
  function takePhoto() {
    if (!renderer || !scene || !yakGroup) return;
    try {
      const src = renderer.domElement;
      const W = src.width;
      const H = src.height;
      if (W === 0 || H === 0) return;
      photoCamera.aspect = W / H;
      photoCamera.updateProjectionMatrix();
      photoDir.copy(CAMERA_DIR).applyAxisAngle(Y_AXIS, PHOTO_TURN);
      photoCamera.position.copy(CAMERA_TARGET).addScaledVector(photoDir, fittedDistance(photoCamera.aspect));
      photoCamera.lookAt(CAMERA_TARGET);
      photoCamera.updateMatrixWorld();
      renderer.render(scene, photoCamera);

      // Crop to the yak's projected bounding box, at the photo's 4:3.
      photoBox.setFromObject(yakGroup);
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < 8; i++) {
        photoCorner
          .set(
            i & 1 ? photoBox.max.x : photoBox.min.x,
            i & 2 ? photoBox.max.y : photoBox.min.y,
            i & 4 ? photoBox.max.z : photoBox.min.z,
          )
          .project(photoCamera);
        const px = ((photoCorner.x + 1) / 2) * W;
        const py = ((1 - photoCorner.y) / 2) * H;
        minX = Math.min(minX, px);
        maxX = Math.max(maxX, px);
        minY = Math.min(minY, py);
        maxY = Math.max(maxY, py);
      }
      const aspect = PHOTO_W / PHOTO_H;
      let sw = Math.max(1, (maxX - minX) * 1.08);
      let sh = Math.max(1, (maxY - minY) * 1.08);
      if (sw / sh < aspect) sw = sh * aspect;
      else sh = sw / aspect;
      if (sw > W) {
        sw = W;
        sh = sw / aspect;
      }
      if (sh > H) {
        sh = H;
        sw = sh * aspect;
      }
      const sx = Math.min(Math.max(0, (minX + maxX) / 2 - sw / 2), W - sw);
      const sy = Math.min(Math.max(0, (minY + maxY) / 2 - sh / 2), H - sh);

      const out = document.createElement("canvas");
      out.width = PHOTO_W;
      out.height = PHOTO_H;
      const ctx = out.getContext("2d");
      if (!ctx) return;
      // The game's sky behind the (transparent) 3D view.
      const sky = ctx.createLinearGradient(0, 0, 0, PHOTO_H);
      sky.addColorStop(0, "#0c4a6e");
      sky.addColorStop(1, "#064e3b");
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, PHOTO_W, PHOTO_H);
      ctx.drawImage(src, sx, sy, sw, sh, 0, 0, PHOTO_W, PHOTO_H);
      let image = out.toDataURL("image/jpeg", 0.78);
      if (image.length > PHOTO_MAX_CHARS) image = out.toDataURL("image/jpeg", 0.5);
      if (!image.startsWith("data:image/jpeg;base64,") || image.length > PHOTO_MAX_CHARS) return;
      room.send("game_input", { action: "yak_photo", image });
    } catch (err) {
      console.warn("[ShaveYak] photo finish failed:", err);
    }
  }

  function easeInOutCubic(t: number): number {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  /** P4: one slow turn around the frozen, shaved yak, ending where it began. */
  function spinCamera(now: number) {
    if (!revealSpherical || revealAt === null) return;
    const t = (now - revealAt - REVEAL_SPIN_DELAY_MS) / REVEAL_SPIN_MS;
    if (t <= 0) return;
    spinSpherical.copy(revealSpherical);
    spinSpherical.theta += easeInOutCubic(Math.min(1, t)) * Math.PI * 2;
    camera.position.setFromSpherical(spinSpherical).add(CAMERA_TARGET);
    camera.lookAt(CAMERA_TARGET);
  }

  function animate(now: number) {
    animFrameId = requestAnimationFrame(animate);
    const dt = lastFrameAt ? Math.min(0.05, (now - lastFrameAt) / 1000) : 1 / 60;
    lastFrameAt = now;
    pumpSwipe();
    updatePose(now);
    if (revealAt !== null) spinCamera(now);
    else controls.update();
    updateClippings(now, dt);
    if (photoAt !== null && now >= photoAt) {
      photoAt = null;
      takePhoto(); // must stay before the frame below, in the same task
    }
    renderer.render(scene, camera);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────
  let timerInterval: ReturnType<typeof setInterval>;

  function onResize() {
    if (!containerEl || !renderer || !camera) return;
    const nw = containerEl.clientWidth;
    const nh = containerEl.clientHeight;
    if (nw === 0 || nh === 0) return;
    camera.aspect = nw / nh;
    camera.updateProjectionMatrix();
    renderer.setSize(nw, nh);
    updateContainerRect();
  }

  onMount(() => {
    soundOn = yakSoundEnabled();
    removeAudioUnlock = installYakAudioUnlock();
    // M21 (theme #1): a refresh mid-round lost the player's shave progress;
    // ask the server to re-send the current shavedPercent/score/combo.
    requestRoundState(room);

    // Server messages (the HUD works even if 3D can't start)
    unsubs = [
      room.onMessage("shave_update", onShaveUpdate),
      room.onMessage("yak_nudge", onYakNudge),
      room.onMessage("yak_round_start", onYakRoundStart),
      room.onMessage("yak_round_over", onYakRoundOver),
      room.onMessage("yak_mask_sync", onMaskSync),
      room.onMessage("yak_steady", onYakSteady),
    ];

    // Timer, the steady meter and whether motion is coming in
    timerInterval = setInterval(() => {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
      const now = performance.now();
      refreshSteadyLevel(now);
      const live = now - lastMotionAt < MOTION_LIVE_MS;
      if (live !== motionLive) motionLive = live;
    }, 100);

    // Shake to steady: listen whenever the game is on screen. Phones without
    // motion (or with it blocked) never fire, and get the Steady button.
    window.addEventListener("devicemotion", onDeviceMotion);
    media = watchMediaResume({ onHide: onPageHide, onResume: (r) => { if (r.resumed) onPageResume(); } });

    // Setup Three.js
    const w = containerEl.clientWidth;
    const h = containerEl.clientHeight;

    try {
      createRenderer(w, h);
    } catch (err) {
      // P15: no WebGL2 (old iOS, GPU blocklist) — say so instead of a blank view.
      console.warn("[ShaveYak] WebGL unavailable:", err);
      webglFailed = true;
      return;
    }
    containerEl.appendChild(renderer.domElement);

    scene = new THREE.Scene();

    // Lighting
    const ambient = new THREE.AmbientLight(0xffffff, 0.6);
    scene.add(ambient);
    const dirLight = new THREE.DirectionalLight(0xffffff, 0.8);
    dirLight.position.set(2, 3, 4);
    scene.add(dirLight);
    const fillLight = new THREE.DirectionalLight(0x8888ff, 0.3);
    fillLight.position.set(-2, 1, -2);
    scene.add(fillLight);

    // Camera — the original view of the yak, unchanged.
    camera = new THREE.PerspectiveCamera(CAMERA_FOV, h > 0 ? w / h : 0.6, 0.1, 100);
    camera.position.copy(CAMERA_HOME);
    camera.lookAt(CAMERA_TARGET);

    // Controls — a drag that starts beside the yak turns it; two fingers on
    // the grass zoom and turn.
    controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(CAMERA_TARGET);
    controls.enableDamping = true;
    controls.dampingFactor = 0.1;
    controls.minDistance = 1.5;
    controls.maxDistance = 6;
    controls.maxPolarAngle = Math.PI * 0.85;
    controls.touches = {
      ONE: THREE.TOUCH.ROTATE, // switched off for a finger that lands on fur
      TWO: THREE.TOUCH.DOLLY_ROTATE,
    };

    // Raycaster
    raycaster = new THREE.Raycaster();

    // Build yak
    yakGroup = buildYak();
    scene.add(yakGroup);
    initClippingPool();
    updateContainerRect();

    // Ground plane
    const groundGeom = new THREE.CircleGeometry(3, 32);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x2d5a3d,
      roughness: 0.9,
    });
    const ground = new THREE.Mesh(groundGeom, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = GROUND_Y;
    scene.add(ground);

    // Pointer events (pointerdown in the capture phase — see onPointerDownCapture)
    containerEl.addEventListener("pointerdown", onPointerDownCapture, { capture: true });
    renderer.domElement.addEventListener("pointermove", onPointerMove);
    renderer.domElement.addEventListener("pointerup", onPointerUp);
    renderer.domElement.addEventListener("pointercancel", onPointerUp);
    renderer.domElement.style.touchAction = "none"; // prevent browser scroll

    // Start render loop
    animate(performance.now());

    // Handle resize (P15: the viewport, not just the window)
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => onResize());
      resizeObserver.observe(containerEl);
    } else {
      window.addEventListener("resize", onResize);
    }

    return () => {
      resizeObserver?.disconnect();
      resizeObserver = null;
      window.removeEventListener("resize", onResize);
      // C10: remove the pointer listeners added above.
      containerEl?.removeEventListener("pointerdown", onPointerDownCapture, { capture: true });
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      renderer.domElement.removeEventListener("pointercancel", onPointerUp);
    };
  });

  onDestroy(() => {
    stopClipper();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    cancelAnimationFrame(animFrameId);
    clearInterval(timerInterval);
    media?.stop();
    media = null;
    window.removeEventListener("devicemotion", onDeviceMotion);
    stopHold();
    if (steadyPopTimer) clearTimeout(steadyPopTimer);
    controls?.dispose();
    if (furTexture) furTexture.dispose();
    if (headFurTexture) headFurTexture.dispose();
    if (renderer) {
      renderer.dispose();
    }
    // M24: dispose the ~30 procedural geometries/materials in the yak group —
    // previously only the fur textures, renderer, and particles were released,
    // leaking every body/head/horn mesh across playlist games.
    if (yakGroup) {
      yakGroup.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(material)) {
          material.forEach((m) => m.dispose());
        } else if (material) {
          material.dispose();
        }
      });
      scene?.remove(yakGroup);
      yakGroup = null as unknown as THREE.Group;
    }
    for (const clipping of clippingPool) {
      scene?.remove(clipping.mesh);
      clipping.material.dispose();
      clipping.active = false;
    }
    clippingPool.length = 0;
    clippingGeometry?.dispose();
    clippingGeometry = null;
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived values ────────────────────────────────────────────────────
  function ordinal(n: number): string {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  function multiplierText(m: number): string {
    return `×${m.toFixed(2)}`;
  }

  $: urgentTimer = timeLeft < 6 && !result;
  $: timerSecs = Math.ceil(timeLeft);
  $: amEliminated = !!state.players.get(room.sessionId)?.isEliminated;
  $: comboMaxed = !!rules && combo >= rules.comboCap;
  $: comboTier = combo === 0 ? "0" : comboMaxed ? "max" : combo >= 3 ? "hi" : "lo";
  $: rungs = rules ? rules.ranks.filter((r) => r.min > 0 && r.min < 100) : [];
  $: fill = Math.max(0, Math.min(1, shavedPercent / 100));
  $: bestMultiplier = result && rules ? 1 + Math.min(result.comboMax, rules.comboCap) * rules.bonusPerLevel : 1;
  $: steadyEps = rules?.steadyEpsilon ?? DEFAULT_STEADY_EPSILON;
  /** Shake to steady: the prompt (or the button) shows while the yak is rattled. */
  $: showSteady = participating && roundReady && !result && !webglFailed && steadyLevel >= steadyEps;
  $: if (!showSteady && holdTimer) stopHold();
  $: showEnableMotion = !motionLive && canRequestMotion && !motionNote;
  $: showHint = participating && !result && !webglFailed && !hasShaved && !hasTurned && !showSteady;
</script>

<div
  class="yak-root flex-1 flex flex-col select-none overflow-hidden bg-gradient-to-b from-sky-900 via-sky-900 to-emerald-900"
  data-testid="shave-yak-game"
>
  <!-- Top HUD -->
  <div class="px-4 pt-2.5 pb-2 bg-black/40 z-10">
    <div class="flex items-center gap-3">
      <!-- Shaved % with the rank ladder (P1-3) -->
      <div class="flex-1 min-w-0">
        <div class="flex items-baseline justify-between gap-2">
          <p class="text-xs font-bold tracking-wide text-app-secondary truncate">
            Shaved{#if bracketInfo}<span class="ml-2 font-mono" data-testid="yak-wave-label">· Wave {bracketInfo.wave}/{bracketInfo.totalWaves}</span>{/if}
          </p>
          <p class="hud-pct text-app-primary" data-testid="yak-percent">{shavedPercent.toFixed(1)}%</p>
        </div>
        <div class="bar-track" data-testid="shave-progress-track">
          <div
            class="bar-fill"
            style="transform: scaleX({fill});"
            data-testid="shave-progress"
            data-percent={shavedPercent.toFixed(1)}
          ></div>
          {#each rungs as rung (rung.rank)}
            <span class="bar-tick" class:passed={shavedPercent >= rung.min} style="left: {rung.min}%;"></span>
          {/each}
        </div>
        {#if rungs.length > 0}
          <div class="tick-labels" aria-hidden="true">
            {#each rungs as rung (rung.rank)}
              <span class="tick-label" class:passed={shavedPercent >= rung.min} style="left: {rung.min}%;">{rung.rank}</span>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Current rank -->
      {#key rankPop}
        <div
          class="rank-chip rank-{rank}"
          class:rank-pop={rankPop > 0}
          data-testid="yak-rank"
          aria-label="Rank {rank}"
        >{rank}</div>
      {/key}

      <!-- Timer -->
      <div class="w-9 text-right">
        {#key urgentTimer ? timerSecs : -1}
          <p
            class="timer-num {urgentTimer ? 'text-red-400 timer-tick' : 'text-app-primary'}"
            data-testid="yak-timer"
          >{timerSecs}</p>
        {/key}
      </div>
    </div>

    <!-- Score + combo multiplier (P1-6) -->
    <div class="mt-1.5 flex items-center justify-between gap-2">
      <span class="text-sm font-mono font-bold text-app-secondary" data-testid="yak-score">
        <Icon name="star" size={14} /> {score} pts
      </span>
      <div class="flex items-center gap-2">
        {#key comboKey}
          <span
            class="combo-pill combo-{comboTier}"
            class:animate-pop-in={comboAnim === "pop" && combo > 0}
            class:animate-shake={comboAnim === "shake"}
            data-testid="combo-badge"
            data-combo={combo}
            aria-label="Combo multiplier {multiplierText(multiplier)}"
          >
            <Icon name="flame" mono size={14} />
            {multiplierText(multiplier)}{#if comboMaxed}<span class="ml-1">MAX</span>{/if}
          </span>
        {/key}
        <button
          type="button"
          class="btn btn-ghost btn-sm px-1.5 py-0.5"
          aria-pressed={soundOn}
          aria-label={soundOn ? "Sound on (tap to mute)" : "Sound off (tap to unmute)"}
          on:click={toggleSound}
          data-testid="yak-sound"
        >
          <Icon name={soundOn ? "speaker" : "speaker-off"} size={15} />
        </button>
      </div>
    </div>
  </div>

  <!-- 3D viewport -->
  <div
    bind:this={containerEl}
    class="flex-1 relative touch-none overflow-hidden"
    data-testid="yak-3d-viewport"
  >
    <!-- Miss: a pink flash around the edge (P1-1) -->
    {#key missFlash}
      {#if missFlash > 0}
        <div class="miss-vignette" aria-hidden="true" data-testid="yak-miss-flash"></div>
      {/if}
    {/key}

    <!-- "+N %" floaters at the finger (P1-2) -->
    {#each floaters as f (f.id)}
      <span class="floater" style="left: {f.x}px; top: {f.y}px;" aria-hidden="true">{f.text}</span>
    {/each}

    <!-- How to play, until the first shave or turn (P6). Fixed dark scrim:
         `bg-black/60` turns near-transparent in light mode. -->
    {#if showHint}
      <div class="hint" data-testid="yak-hint">
        <span class="hint-pill">
          <Icon name="swipe" size={20} />
          <span>Swipe fur to shave · Drag grass to turn</span>
        </span>
      </div>
    {/if}

    <!-- Shake to steady: after a slip the yak wobbles until it's steadied.
         Motion working → a prompt (shake the phone); otherwise a button to
         hold. The meter is how rattled the yak still is. -->
    {#if showSteady}
      <div
        class="steady"
        data-testid="yak-steady"
        data-mode={motionLive ? "shake" : "button"}
        data-level={steadyLevel.toFixed(2)}
      >
        {#if motionLive}
          <div class="steady-card" role="status">
            {#key joltKey}
              <span class="steady-icon" class:jolt={joltKey > 0}><Icon name="motion" size={26} /></span>
            {/key}
            <span class="steady-body">
              <span class="steady-title">Wobbly! Shake to steady</span>
              <span class="steady-meter" aria-hidden="true"><span style="transform: scaleX({steadyLevel});"></span></span>
            </span>
          </div>
        {:else}
          <button
            type="button"
            class="steady-card steady-btn"
            data-testid="yak-steady-btn"
            aria-label="Wobbly yak: hold to steady it"
            on:pointerdown|preventDefault={startHold}
            on:pointerup={stopHold}
            on:pointercancel={stopHold}
            on:pointerleave={stopHold}
            on:keydown={onSteadyKey}
            on:contextmenu|preventDefault
          >
            {#key joltKey}
              <span class="steady-icon" class:jolt={joltKey > 0}><Icon name="tap" size={26} /></span>
            {/key}
            <span class="steady-body">
              <span class="steady-title">Wobbly! Hold to steady</span>
              <span class="steady-meter" aria-hidden="true"><span style="transform: scaleX({steadyLevel});"></span></span>
            </span>
          </button>
          {#if showEnableMotion}
            <button type="button" class="btn btn-secondary btn-sm steady-extra" data-testid="yak-enable-motion" on:click={enableMotion}>
              <Icon name="motion" size={18} /> Shake instead: turn on motion
            </button>
          {/if}
          {#if motionNote}<p class="steady-note">{motionNote}</p>{/if}
        {/if}
      </div>
    {/if}

    <!-- Steadied: the yak is back in the middle and calm -->
    {#if steadyPopVisible && !result}
      {#key steadyPopKey}
        <div class="steady-pop" data-testid="yak-steady-pop" role="status">Steady!</div>
      {/key}
    {/if}

    {#if webglFailed}
      <div class="absolute inset-0 z-20 flex items-center justify-center p-6 text-center" data-testid="yak-webgl-error">
        <p class="hint-pill">This phone can't draw the 3D yak. Try another browser next round.</p>
      </div>
    {/if}

    <!-- P4: time's up — rank stamp, place and score over the spinning yak -->
    {#if result}
      <div class="reveal" data-testid="yak-reveal" role="status">
        <p class="reveal-stamp" data-testid="yak-times-up">Time's up!</p>
        <div class="reveal-card">
          <div class="reveal-rank rank-{result.rank}" data-testid="yak-reveal-rank">{result.rank}</div>
          <div class="min-w-0">
            <p class="reveal-place" data-testid="yak-reveal-place">
              {#if resultOf > 1}{ordinal(result.place)} of {resultOf} · {/if}{result.shavedPercent.toFixed(1)}% shaved
            </p>
            <p class="reveal-sub">
              <Icon name="star" size={14} /> {result.score} pts{#if practiceResult}&nbsp;(practice){/if}
              · <Icon name="flame" size={14} /> best {multiplierText(bestMultiplier)}
            </p>
          </div>
        </div>
      </div>
    {/if}

    <!-- G19-2: bracket bye / eliminated players watch instead of shaving -->
    {#if !participating}
      <div
        class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 p-6 text-center"
        style="background: rgba(2, 6, 23, 0.78);"
        data-testid="yak-sitting-out"
      >
        <Icon name="eye" size={40} />
        <p class="text-2xl font-black text-white">
          {amEliminated ? "You're out of the bracket" : "Sitting out this wave"}
        </p>
        <p class="text-sm text-white/80">
          {amEliminated ? "Watch the TV to see who wins." : "Waiting for your heat — watch the TV."}
        </p>
      </div>
    {/if}
  </div>
</div>

<style>
  :global(body) {
    overscroll-behavior: none;
  }

  /* Accent = the game card's mint (P13). Fills carry dark text; the deeper
     light-mode stops keep the bar visible on pastel. */
  .yak-root {
    --game-accent: #40f0a0;
    --game-accent-strong: #1fc47f;
    --game-accent-contrast: #062a1b;
    --yak-fill-from: #40f0a0;
    --yak-fill-to: #b6f24a;
    --yak-track: rgba(255, 255, 255, 0.16);
    --yak-ink: #16141f;
  }
  :global(:root.light) .yak-root {
    --game-accent-strong: #0b7a4b;
    --yak-fill-from: #0b8a55;
    --yak-fill-to: #4d8a0c;
    --yak-track: rgba(22, 20, 31, 0.12);
  }

  .hud-pct {
    font-family: var(--font-display);
    font-size: 1.35rem;
    line-height: 1;
    letter-spacing: 0.03em;
  }

  /* Progress bar: transform only (P1-3), with rank ticks. */
  .bar-track {
    position: relative;
    height: 0.75rem;
    margin-top: 0.25rem;
    border-radius: 9999px;
    background: var(--yak-track);
    overflow: hidden;
  }
  .bar-fill {
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    background: linear-gradient(90deg, var(--yak-fill-from), var(--yak-fill-to));
    transform-origin: left center;
    transition: transform 220ms ease-out;
  }
  .bar-tick {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    margin-left: -1px;
    background: var(--text-primary);
    opacity: 0.35;
  }
  .bar-tick.passed {
    background: var(--yak-ink);
    opacity: 0.55;
  }
  .tick-labels {
    position: relative;
    height: 0.8rem;
  }
  .tick-label {
    position: absolute;
    top: 0.05rem;
    transform: translateX(-50%);
    font-size: 0.62rem;
    font-weight: 800;
    line-height: 1;
    color: var(--text-muted);
  }
  .tick-label.passed {
    color: var(--text-primary);
  }

  /* Rank colours: solid fills with dark letters (AA in both themes). */
  .rank-S { background: #ffd84d; color: #16141f; }
  .rank-A { background: #b6f24a; color: #16141f; }
  .rank-B { background: #3cf2dc; color: #16141f; }
  .rank-C { background: #a5b4fc; color: #16141f; }
  .rank-D { background: var(--bg-surface-dim); color: var(--text-primary); }

  .rank-chip {
    display: grid;
    place-items: center;
    width: 2.6rem;
    height: 2.6rem;
    flex: none;
    border-radius: 0.85rem;
    border: 2px solid rgba(22, 20, 31, 0.35);
    font-family: var(--font-display);
    font-size: 1.7rem;
    line-height: 1;
  }
  .rank-pop {
    animation: yak-rank-pop 260ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes yak-rank-pop {
    0% { transform: scale(1); }
    50% { transform: scale(1.25); }
    100% { transform: scale(1); }
  }

  .timer-num {
    font-family: var(--font-display);
    font-size: 2rem;
    line-height: 1;
  }
  .timer-tick {
    animation: yak-tick 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  @keyframes yak-tick {
    0% { transform: scale(1.22); }
    100% { transform: scale(1); }
  }

  .combo-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 1.75rem;
    padding: 0.15rem 0.6rem;
    border-radius: 9999px;
    font-size: 0.8rem;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: #16141f;
  }
  .combo-0 { background: var(--bg-surface-dim); color: var(--text-secondary); }
  .combo-lo { background: #ffd84d; }
  .combo-hi { background: #b6f24a; }
  .combo-max { background: #ff8a3d; }

  .miss-vignette {
    position: absolute;
    inset: 0;
    z-index: 15;
    pointer-events: none;
    box-shadow: inset 0 0 0 6px var(--pop-pink), inset 0 0 48px 10px rgba(255, 92, 200, 0.55);
    opacity: 0;
    animation: yak-vignette 300ms ease-out both;
  }
  @keyframes yak-vignette {
    0% { opacity: 0; }
    25% { opacity: 0.95; }
    100% { opacity: 0; }
  }

  .floater {
    position: absolute;
    z-index: 16;
    pointer-events: none;
    font-family: var(--font-display);
    font-size: 1.7rem;
    line-height: 1;
    color: #ffd84d;
    -webkit-text-stroke: 2px #16141f;
    paint-order: stroke fill;
    animation: yak-float 650ms ease-out both;
  }
  @keyframes yak-float {
    0% { opacity: 0; transform: translate(-50%, -70%) scale(0.8); }
    20% { opacity: 1; transform: translate(-50%, -100%) scale(1.05); }
    100% { opacity: 0; transform: translate(-50%, calc(-100% - 28px)) scale(1); }
  }

  .hint {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 1rem;
    z-index: 10;
    display: flex;
    justify-content: center;
    padding: 0 1rem;
    pointer-events: none;
    animation: rise-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .hint-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    max-width: 100%;
    padding: 0.55rem 1rem;
    border-radius: 1.25rem;
    background: rgba(0, 0, 0, 0.68);
    color: #fff;
    font-size: 0.875rem;
    font-weight: 700;
    text-align: center;
  }

  /* P4 reveal: stamp at the top, result card at the bottom, the yak between. */
  .reveal {
    position: absolute;
    inset: 0;
    z-index: 18;
    pointer-events: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
    padding: 1.25rem 1rem 1.25rem;
  }
  .reveal-stamp {
    font-family: var(--font-display);
    font-size: clamp(2.6rem, 13vw, 3.6rem);
    line-height: 1;
    letter-spacing: 0.04em;
    color: #16141f;
    background: #ffd84d;
    padding: 0.12em 0.45em 0.05em;
    border: 3px solid #16141f;
    border-radius: 14px;
    box-shadow: 0 6px 0 rgba(22, 20, 31, 0.35);
    transform: rotate(-4deg);
    animation: yak-stamp 420ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes yak-stamp {
    0% { opacity: 0; transform: rotate(-4deg) scale(0.6); }
    100% { opacity: 1; transform: rotate(-4deg) scale(1); }
  }
  .reveal-card {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    width: 100%;
    max-width: 22rem;
    padding: 0.75rem 1rem;
    border-radius: 20px;
    border: 2px solid var(--game-accent);
    background: rgba(10, 12, 28, 0.84);
    color: #fff;
    animation: rise-in 420ms 650ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .reveal-rank {
    display: grid;
    place-items: center;
    width: 3.6rem;
    height: 3.6rem;
    flex: none;
    border-radius: 16px;
    border: 2px solid rgba(255, 255, 255, 0.5);
    font-family: var(--font-display);
    font-size: 2.6rem;
    line-height: 1;
    animation: yak-stamp-in 380ms 900ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  .reveal-card .rank-D {
    background: #2a2840;
    color: #fff;
  }
  @keyframes yak-stamp-in {
    0% { opacity: 0; transform: scale(1.6) rotate(-8deg); }
    100% { opacity: 1; transform: scale(1) rotate(0); }
  }
  .reveal-place {
    font-family: var(--font-display);
    font-size: 1.5rem;
    line-height: 1.05;
    letter-spacing: 0.02em;
  }
  .reveal-sub {
    margin-top: 0.15rem;
    font-size: 0.8rem;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.85);
  }

  /* Shake to steady: a fixed dark card over the grass (reads in both themes,
     like the reveal card); a pink meter of how rattled the yak still is. */
  .steady {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0.9rem;
    z-index: 12;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4rem;
    padding: 0 1rem;
    pointer-events: none;
    animation: rise-in 300ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .steady-card {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    width: 100%;
    max-width: 20rem;
    min-height: 3.4rem;
    padding: 0.55rem 0.9rem;
    border-radius: 18px;
    border: 2px solid var(--pop-pink);
    background: rgba(10, 12, 28, 0.86);
    color: #fff;
    text-align: left;
    pointer-events: none;
  }
  .steady-btn {
    pointer-events: auto;
    cursor: pointer;
    touch-action: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
    transition: transform 120ms ease-out;
  }
  .steady-btn:active {
    transform: translateY(1px) scale(0.98);
  }
  .steady-btn:focus-visible {
    outline: 3px solid #ffd84d;
    outline-offset: 2px;
  }
  .steady-icon {
    display: inline-grid;
    flex: none;
  }
  .steady-icon.jolt {
    animation: yak-jolt 280ms ease-out both;
  }
  @keyframes yak-jolt {
    0% { transform: rotate(0) scale(1); }
    30% { transform: rotate(-16deg) scale(1.15); }
    65% { transform: rotate(12deg) scale(1.05); }
    100% { transform: rotate(0) scale(1); }
  }
  .steady-body {
    display: block;
    flex: 1;
    min-width: 0;
  }
  .steady-title {
    display: block;
    font-family: var(--font-display);
    font-size: 1.3rem;
    line-height: 1.05;
    letter-spacing: 0.03em;
  }
  .steady-meter {
    position: relative;
    display: block;
    height: 0.55rem;
    margin-top: 0.3rem;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.18);
    overflow: hidden;
  }
  .steady-meter > span {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: var(--pop-pink);
    transform-origin: left center;
    transition: transform 160ms ease-out;
  }
  .steady-extra {
    pointer-events: auto;
  }
  .steady-note {
    padding: 0.2rem 0.7rem;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.68);
    color: #fff;
    font-size: 0.75rem;
    font-weight: 700;
  }
  .steady-pop {
    position: absolute;
    left: 50%;
    top: 14%;
    z-index: 17;
    pointer-events: none;
    font-family: var(--font-display);
    font-size: 2.4rem;
    line-height: 1;
    letter-spacing: 0.04em;
    padding: 0.1em 0.45em 0.02em;
    color: #062a1b;
    background: #40f0a0;
    border: 3px solid #16141f;
    border-radius: 14px;
    box-shadow: 0 5px 0 rgba(22, 20, 31, 0.35);
    animation: yak-steady-pop 1100ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes yak-steady-pop {
    0% { opacity: 0; transform: translateX(-50%) rotate(-3deg) scale(0.6); }
    18% { opacity: 1; transform: translateX(-50%) rotate(-3deg) scale(1.08); }
    32% { opacity: 1; transform: translateX(-50%) rotate(-3deg) scale(1); }
    80% { opacity: 1; transform: translateX(-50%) rotate(-3deg) scale(1); }
    100% { opacity: 0; transform: translateX(-50%) rotate(-3deg) scale(1); }
  }

  /* Reduced motion: no shakes or pops; the miss flash shows still for 400 ms. */
  @media (prefers-reduced-motion: reduce) {
    /* The global rule would jump to the last (invisible) frame: show it still. */
    .steady-pop {
      animation: none !important;
      opacity: 1;
      transform: translateX(-50%) rotate(-3deg);
    }
    .miss-vignette {
      animation: yak-vignette-still 400ms steps(1, end) both !important;
      animation-duration: 400ms !important;
    }
    @keyframes yak-vignette-still {
      0% { opacity: 0.9; }
      100% { opacity: 0; }
    }
  }
</style>
