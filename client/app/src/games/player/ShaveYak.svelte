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
   *   - OrbitControls for camera pan/rotate (two-finger gesture or right-drag)
   *   - Single-finger swipe = shave (raycast to UV, erase fur texture)
   *   - 3D particle puffs on shave
   *
   * Swipe coords are mapped to YAK_W x YAK_H space per fur shell (body or
   * head). Per-frame samples are batched into polylines sent at most every
   * SEND_INTERVAL_MS (G19-1: 90–120 Hz phones used to exceed the room's
   * 60 msg/s limit), tagged with a per-gesture strokeId (combo counts per
   * stroke) and the shell they were erased on (G19-3).
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import * as THREE from "three";
  import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

  export let room: Room;
  export let state: RoomState;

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
  const PARTICLES_PER_SWIPE = 4;
  const MAX_PARTICLES = 48;
  const PARTICLE_MAX_AGE = 30;

  // ── Reactive state ────────────────────────────────────────────────────
  let shavedPercent = 0;
  let score = 0;
  let combo = 0;
  let timeLeft = 0;
  /** G19-2: false when this phone sits out the round (bracket bye / eliminated). */
  let participating = true;
  let bracketInfo: { wave: number; totalWaves: number } | null = null;
  let currentRoundNum: number | null = null;
  /** Absolute yak rotation from the server; animate() eases toward it. */
  let yakTargetRotation = 0;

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
  let containerRect: DOMRect | null = null;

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

  // ── 3D Particles ──────────────────────────────────────────────────────
  interface ParticleState {
    mesh: THREE.Mesh;
    material: THREE.MeshBasicMaterial;
    velocity: THREE.Vector3;
    age: number;
    active: boolean;
  }

  let particleGeometry: THREE.SphereGeometry | null = null;
  const particlePool: ParticleState[] = [];
  let nextParticleIndex = 0;

  function initParticlePool() {
    if (!scene || particlePool.length > 0) return;

    particleGeometry = new THREE.SphereGeometry(1, 6, 4);

    for (let i = 0; i < MAX_PARTICLES; i++) {
      const material = new THREE.MeshBasicMaterial({
        color: 0xf5e6d3,
        transparent: true,
        opacity: 0,
      });
      const mesh = new THREE.Mesh(particleGeometry, material);
      mesh.visible = false;
      scene.add(mesh);
      particlePool.push({
        mesh,
        material,
        velocity: new THREE.Vector3(),
        age: 0,
        active: false,
      });
    }
  }

  function spawn3DParticles(pointX: number, pointY: number, pointZ: number) {
    if (particlePool.length === 0) return;

    for (let i = 0; i < PARTICLES_PER_SWIPE; i++) {
      const particle = particlePool[nextParticleIndex];
      nextParticleIndex = (nextParticleIndex + 1) % particlePool.length;

      const size = 0.02 + Math.random() * 0.03;
      particle.active = true;
      particle.age = 0;
      particle.mesh.visible = true;
      particle.mesh.position.set(pointX, pointY, pointZ);
      particle.mesh.scale.setScalar(size);
      particle.velocity.set(
        (Math.random() - 0.5) * 0.08,
        Math.random() * 0.06 + 0.02,
        (Math.random() - 0.5) * 0.08,
      );
      particle.material.opacity = 1;
    }
  }

  function updateParticles() {
    for (const particle of particlePool) {
      if (!particle.active) continue;

      particle.age++;
      particle.mesh.position.add(particle.velocity);
      particle.velocity.y -= 0.001; // gravity
      particle.material.opacity = Math.max(0, 1 - particle.age / PARTICLE_MAX_AGE);

      if (particle.age > PARTICLE_MAX_AGE) {
        particle.active = false;
        particle.mesh.visible = false;
        particle.material.opacity = 0;
      }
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

  function resetStroke() {
    swiping = false;
    swipingHead = false;
    lastUV = null;
    lastPt = null;
    pendingSwipe = null;
    sendAnchor = null;
    pathPoints = [];
    needsRestart = false;
    if (controls) controls.enabled = true; // re-enable orbit
  }

  function onPointerDown(e: PointerEvent) {
    if (!participating) return;
    if (e.pointerType === "touch" && e.isPrimary === false) return; // multi-touch = orbit
    updateContainerRect();
    const hit = getUVFromPointer(e.clientX, e.clientY);
    if (hit && hit !== "blocked") {
      swiping = true;
      strokeId++;
      startSegment(hit);
      controls.enabled = false; // disable orbit while shaving
    }
  }

  /** Erase the latest frame sample locally and queue it for the server. */
  function consumePendingSwipe() {
    if (!pendingSwipe || !lastUV || !lastPt) return;

    const ctx = swipingHead ? headFurCtx : furCtx;
    const tex = swipingHead ? headFurTexture : furTexture;
    eraseSwipeLine(lastUV.u, lastUV.v, pendingSwipe.u, pendingSwipe.v, ctx, tex);
    spawn3DParticles(pendingSwipe.pointX, pendingSwipe.pointY, pendingSwipe.pointZ);
    pathPoints.push(pendingSwipe.x, pendingSwipe.y);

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
      return;
    }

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

  function onPointerUp() {
    if (swiping) {
      flushStroke();
      resetStroke();
    }
  }

  // Off-target swipe: the finger left the yak mid-stroke.
  function onMissSwipe(e: PointerEvent) {
    flushStroke();
    if (!containerRect) updateContainerRect();
    const rect = containerRect;
    if (lastPt && rect && rect.width > 0 && rect.height > 0) {
      const nx = ((e.clientX - rect.left) / rect.width) * YAK_W;
      const ny = ((e.clientY - rect.top) / rect.height) * YAK_H;
      room.send("game_input", {
        action: "swipe",
        strokeId,
        part: swipingHead ? "head" : "body",
        points: [lastPt.x, lastPt.y, nx, ny],
        onTarget: false,
      });
    }
    resetStroke();
  }

  // ── Server messages ───────────────────────────────────────────────────
  function onShaveUpdate(data: {
    shavedPercent: number;
    score: number;
    combo: number;
    yakRotation?: number;
  }) {
    shavedPercent = data.shavedPercent;
    score = data.score;
    combo = data.combo;
    if (typeof data.yakRotation === "number") yakTargetRotation = data.yakRotation;
  }

  function onYakNudge(data: {
    yakRotation: number;
  }) {
    // G19-3: `yakRotation` is the server's ABSOLUTE pose (clamped ±0.5 rad).
    // It used to be added as a delta every nudge, so the phone's yak drifted
    // away from the server model. animate() eases toward the target.
    if (typeof data.yakRotation === "number") yakTargetRotation = data.yakRotation;
  }

  function onYakRoundStart(data: {
    round: number;
    participantIds: string[];
    bracket: { wave: number; totalWaves: number } | null;
  }) {
    if (!data || !Array.isArray(data.participantIds)) return;
    if (data.round !== currentRoundNum) {
      currentRoundNum = data.round;
      shavedPercent = 0;
      score = 0;
      combo = 0;
      yakTargetRotation = 0;
    }
    participating = data.participantIds.includes(room.sessionId);
    bracketInfo = data.bracket ?? null;
    if (!participating && swiping) resetStroke();
  }

  // ── Animation loop ────────────────────────────────────────────────────
  function animate() {
    animFrameId = requestAnimationFrame(animate);
    pumpSwipe();
    if (yakGroup) yakGroup.rotation.y += (yakTargetRotation - yakGroup.rotation.y) * 0.25;
    controls.update();
    updateParticles();
    renderer.render(scene, camera);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────
  let timerInterval: ReturnType<typeof setInterval>;

  onMount(() => {
    // M21 (theme #1): a refresh mid-round lost the player's shave progress;
    // ask the server to re-send the current shavedPercent/score/combo.
    requestRoundState(room);

    // Setup Three.js
    const w = containerEl.clientWidth;
    const h = containerEl.clientHeight;

    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(w, h);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);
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

    // Camera
    camera = new THREE.PerspectiveCamera(50, w / h, 0.1, 100);
    camera.position.set(0, 1.5, 3.5);
    camera.lookAt(0, 0.3, 0);

    // Controls — orbit with 2 fingers / right mouse
    controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0.3, 0);
    controls.enableDamping = true;
    controls.dampingFactor = 0.1;
    controls.minDistance = 1.5;
    controls.maxDistance = 6;
    controls.maxPolarAngle = Math.PI * 0.85;
    controls.touches = {
      ONE: THREE.TOUCH.ROTATE, // will be disabled during shaving
      TWO: THREE.TOUCH.DOLLY_ROTATE,
    };

    // Raycaster
    raycaster = new THREE.Raycaster();

    // Build yak
    yakGroup = buildYak();
    scene.add(yakGroup);
    initParticlePool();
    updateContainerRect();

    // Ground plane
    const groundGeom = new THREE.CircleGeometry(3, 32);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x2d5a3d,
      roughness: 0.9,
    });
    const ground = new THREE.Mesh(groundGeom, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.75;
    scene.add(ground);

    // Pointer events
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    renderer.domElement.addEventListener("pointermove", onPointerMove);
    renderer.domElement.addEventListener("pointerup", onPointerUp);
    renderer.domElement.addEventListener("pointercancel", onPointerUp);
    renderer.domElement.style.touchAction = "none"; // prevent browser scroll

    // Server messages
    unsubs = [
      room.onMessage("shave_update", onShaveUpdate),
      room.onMessage("yak_nudge", onYakNudge),
      room.onMessage("yak_round_start", onYakRoundStart),
    ];

    // Timer
    timerInterval = setInterval(() => {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
    }, 100);

    // Start render loop
    animate();

    // Handle resize
    const onResize = () => {
      const nw = containerEl.clientWidth;
      const nh = containerEl.clientHeight;
      camera.aspect = nw / nh;
      camera.updateProjectionMatrix();
      renderer.setSize(nw, nh);
      updateContainerRect();
    };
    window.addEventListener("resize", onResize);

    return () => {
      window.removeEventListener("resize", onResize);
      // C10: remove the pointer listeners added to the canvas above.
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      renderer.domElement.removeEventListener("pointerup", onPointerUp);
      renderer.domElement.removeEventListener("pointercancel", onPointerUp);
    };
  });

  onDestroy(() => {
    cancelAnimationFrame(animFrameId);
    clearInterval(timerInterval);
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
    for (const particle of particlePool) {
      scene?.remove(particle.mesh);
      particle.material.dispose();
      particle.active = false;
    }
    particlePool.length = 0;
    particleGeometry?.dispose();
    particleGeometry = null;
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived values ────────────────────────────────────────────────────
  $: comboColor = combo >= 8 ? "#f59e0b" : combo >= 5 ? "#a78bfa" : combo >= 3 ? "#6366f1" : "#94a3b8";
  $: urgentTimer = timeLeft < 6;
  $: amEliminated = !!state.players.get(room.sessionId)?.isEliminated;
</script>

<div class="flex-1 flex flex-col select-none overflow-hidden bg-gradient-to-b from-sky-900 via-sky-900 to-emerald-900" style="--game-accent: #f43f5e; --game-accent-strong: #e11d48;" data-testid="shave-yak-game">
  <!-- Top HUD -->
  <div class="px-4 py-3 bg-black/40 flex items-center gap-3 z-10">
    <!-- Shaved % bar -->
    <div class="flex-1">
      <p class="text-xs text-sky-300 mb-1 font-bold tracking-wide">
        Shaved{#if bracketInfo}<span class="ml-2 font-mono" data-testid="yak-wave-label">· Wave {bracketInfo.wave}/{bracketInfo.totalWaves}</span>{/if}
      </p>
      <div class="h-3 bg-app-surface-dim rounded-full overflow-hidden">
        <div
          class="h-full rounded-full transition-all duration-200"
          style="width:{shavedPercent}%;
            background: linear-gradient(90deg, #6366f1, #a78bfa, #f59e0b);"
          data-testid="shave-progress"
        ></div>
      </div>
      <p class="text-xs text-sky-200 mt-0.5 font-mono">{shavedPercent.toFixed(1)}%</p>
    </div>

    <!-- Combo -->
    {#if combo > 0}
      <div
        class="px-2 py-1 rounded-lg text-xs font-black animate-bounce"
        style="background:{comboColor}; color:#fff;"
        data-testid="combo-badge"
      >
        x{combo}
      </div>
    {/if}

    <!-- Timer -->
    <div class="text-right">
      <p
        class="text-2xl font-mono font-black transition-colors {urgentTimer ? 'text-red-400 animate-pulse' : 'text-app-primary'}"
        data-testid="yak-timer"
      >{Math.ceil(timeLeft)}</p>
    </div>
  </div>

  <!-- Score -->
  <div class="text-center py-1 bg-black/20">
    <span class="text-sm text-sky-300 font-mono font-bold">Score: {score}</span>
  </div>

  <!-- 3D viewport -->
  <div
    bind:this={containerEl}
    class="flex-1 relative touch-none"
    data-testid="yak-3d-viewport"
  >
    <!-- Orbit hint (fixed dark scrim: `bg-black/60` turns near-transparent in light mode) -->
    {#if participating && shavedPercent === 0 && timeLeft > 18}
      <div class="absolute bottom-4 left-0 right-0 text-center animate-bounce z-10 pointer-events-none">
        <span class="text-white px-4 py-2 rounded-full text-sm font-bold" style="background: rgba(0, 0, 0, 0.65);">
          Swipe on the yak to shave! Pinch to rotate.
        </span>
      </div>
    {/if}

    <!-- G19-2: bracket bye / eliminated players watch instead of shaving -->
    {#if !participating}
      <div
        class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 p-6 text-center"
        style="background: rgba(2, 6, 23, 0.78);"
        data-testid="yak-sitting-out"
      >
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
</style>
