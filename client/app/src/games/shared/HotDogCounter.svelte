<script lang="ts">
  /**
   * HotDogCounter.svelte — Hot Dog Shop's playable counter (phone).
   *
   * A 3D hot dog (hotDogScene.ts; an SVG dog when WebGL is unavailable)
   * slides in from the left. Pick up the ketchup or mustard (tap a bottle, or
   * press on it and drag straight onto the dog), then drag across the dog: a
   * stream lands where your finger is, and the faster you drag the harder the
   * bottle squirts. Condiment that lands on the dog fills the meter; a miss
   * splats on the counter. Past the fill line it overflows and drips off.
   * Once the meter has reached the line and you let go, the dog slides off to
   * the right (it is reported with `serve`) and the next one slides in.
   *
   * Input: Pointer Events only, so mouse, touch and pen all play the same way
   * (no precision tricks). A browser driver can play it by dragging over the
   * `hds-dog` box; holding Space/Enter with the counter focused squeezes
   * across the middle of the dog (keyboard play).
   *
   * Events: `serve` { dogIndex, ketchup, mustard, spill, ms, mess, points,
   * grade } and `fill` { dogIndex, fill } (live meter, throttled).
   */
  import { createEventDispatcher, onDestroy, onMount, tick } from "svelte";
  import HotDogSvg from "./HotDogSvg.svelte";
  import HotDogBottle from "./HotDogBottle.svelte";
  import { HotDogScene } from "./hotDogScene";
  import {
    BOTH_MIN_SHARE,
    FLOW_MAX_ML_S,
    GRADE_LABEL,
    METER_MAX_RATIO,
    METER_SCALE_ML,
    ORDER_LABEL,
    READY_RATIO,
    SETTLE_MS,
    SIZE_LABEL,
    SIZE_SCALE,
    STREAM_LAG_MS,
    capReport,
    dogGrade,
    dogMessPct,
    dogPoints,
    dogZone,
    flowRate,
    meterLineFrac,
    onDog,
    orderSatisfied,
    wantedAndWrong,
    type Condiment,
    type DogGrade,
    type DogSpec,
    type DogZone,
  } from "./hotDogShop";
  import {
    playLineDing,
    playOverflow,
    playServe,
    playSplat,
    setSquirtFlow,
    startSquirt,
    stopSquirt,
    unlockHotDogAudio,
  } from "./hotDogShopFx";
  import { impactHaptic, successHaptic, tapHaptic, vibrate, warningHaptic } from "../../lib/haptics";

  export let dogs: DogSpec[] = [];
  /** Where to (re)start the dog queue; bump `resetKey` to jump there. */
  export let startIndex = 0;
  export let resetKey = 0;
  /** The shop is open (the heat's window is running). */
  export let active = false;
  export let reducedMotion = false;

  const dispatch = createEventDispatcher<{
    serve: {
      dogIndex: number;
      ketchup: number;
      mustard: number;
      spill: number;
      ms: number;
      mess: number;
      points: number;
      grade: DogGrade;
    };
    fill: { dogIndex: number; fill: number };
  }>();

  // ── Timing ────────────────────────────────────────────────────────────
  const ENTER_MS = 480;
  const LEAVE_MS = 420;
  /** The nozzle hangs this far above where the stream lands (px). */
  const NOZZLE_DY = 34;
  /** Pour directly where the finger touches on touchscreens (no upward offset). */
  const TOUCH_LIFT_PX = 0;
  const FILL_SEND_MS = 150;
  /**
   * Never report dogs closer together than this (the server refuses dogs
   * under 1 s apart on its clock; this leaves room for network jitter).
   */
  const MIN_DOG_GAP_MS = 1250;
  const MAX_SPLATS = 160;
  const MAX_DRIPS = 60;

  const COLORS: Record<Condiment, { base: string; shine: string; deep: string }> = {
    ketchup: { base: "#c81d14", shine: "#ff7b6b", deep: "#8e110b" },
    mustard: { base: "#e3aa00", shine: "#fff1a6", deep: "#9a7300" },
  };

  // ── Elements ──────────────────────────────────────────────────────────
  let stageEl: HTMLDivElement;
  let glEl: HTMLDivElement;
  let canvasEl: HTMLCanvasElement;
  let fallbackEl: HTMLDivElement | undefined;
  let dogBoxEl: HTMLDivElement | undefined;
  let bottleEl: HTMLDivElement | undefined;
  let ctx2d: CanvasRenderingContext2D | null = null;
  let scene: HotDogScene | null = null;
  let webglFailed = false;
  let resizeObserver: ResizeObserver | null = null;
  let frameId = 0;
  let mounted = false;
  let destroyed = false;

  let W = 0;
  let H = 0;
  let zone: DogZone = { cx: 0, cy: 0, w: 1, h: 1 };
  let dpr = 1;

  // ── Dog state ─────────────────────────────────────────────────────────
  type DogState = "entering" | "ready" | "settling" | "leaving" | "closed";
  let dogState: DogState = "entering";
  let stateAt = 0;
  let readyAt = 0;
  let settleUntil = 0;
  let dogIndex = 0;
  let amounts: Record<Condiment, number> = { ketchup: 0, mustard: 0 };
  let spill = 0;
  let squash = 0;
  let lineHit = false;
  let overflowStep = 0;
  let dripBank = 0;
  let lastSplatSoundAt = 0;
  let lastFillSentAt = 0;
  let lastFillSent = -1;
  let lastServeAt = 0;

  /** Reactive mirrors for the DOM (meter, labels). */
  let fillView = 0;
  let kMlView = 0;
  let mMlView = 0;
  let orderReadyView = false;
  let wrongWarning = "";
  let wrongWarnTimer: ReturnType<typeof setTimeout> | null = null;
  let lastWrongSoundAt = 0;
  let stateView: DogState = "entering";
  let everSqueezed = false;

  // ── Gesture ───────────────────────────────────────────────────────────
  interface Gesture {
    id: number;
    kind: Condiment;
    /** Landing point, stage px. */
    x: number;
    y: number;
    lift: number;
    inStage: boolean;
    speed: number;
    vx: number;
    lastX: number;
    lastY: number;
    lastMoveAt: number;
    /** When the stream started (flow ramps up); 0 = not squeezing yet. */
    squeezeAt: number;
    /** Keyboard squeeze: sweeps across the dog by itself. */
    virtual: boolean;
  }
  let gesture: Gesture | null = null;
  let held: Condiment = "ketchup";
  let flow01 = 0;
  let squeezingView = false;

  interface InFlight { at: number; x: number; y: number; ml: number; kind: Condiment; w: number }
  let inflight: InFlight[] = [];

  interface Pt { x: number; y: number; w: number; pool: number }
  interface Stroke { kind: Condiment; pts: Pt[] }
  let strokes: Stroke[] = [];
  let outgoing: Stroke[] = [];
  interface Splat { x: number; y: number; r: number; kind: Condiment }
  let splats: Splat[] = [];
  interface Drip { x: number; y: number; vy: number; r: number; kind: Condiment; floor: number }
  let drips: Drip[] = [];

  interface Floater { id: number; text: string; grade: DogGrade }
  let floaters: Floater[] = [];
  let floaterSeq = 0;

  const FALLBACK_DOG: DogSpec = { size: "classic", target: 44, order: "ketchup" };
  $: spec = dogs[dogIndex] ?? dogs[dogs.length - 1] ?? FALLBACK_DOG;
  $: scale = SIZE_SCALE[spec.size] ?? 1;

  const now = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

  function showWrongWarning(msg: string): void {
    wrongWarning = msg;
    if (wrongWarnTimer) clearTimeout(wrongWarnTimer);
    wrongWarnTimer = setTimeout(() => {
      wrongWarning = "";
      wrongWarnTimer = null;
    }, 1400);
  }

  // ── Reset / lifecycle ─────────────────────────────────────────────────
  let lastResetKey = -1;
  $: if (resetKey !== lastResetKey) {
    lastResetKey = resetKey;
    resetTo(startIndex, true);
  }

  let wasActive = false;
  $: if (active !== wasActive) {
    wasActive = active;
    if (!active) closeShop();
    else if (dogState === "closed") setState("entering");
  }

  function setState(s: DogState): void {
    dogState = s;
    stateView = s;
    stateAt = now();
    if (s === "ready") readyAt = stateAt;
    if (dogBoxEl) dogBoxEl.dataset.state = s;
    ensureLoop();
  }

  function clearDog(): void {
    amounts = { ketchup: 0, mustard: 0 };
    spill = 0;
    lineHit = false;
    overflowStep = 0;
    dripBank = 0;
    strokes = [];
    inflight = [];
    wrongWarning = "";
    if (wrongWarnTimer) {
      clearTimeout(wrongWarnTimer);
      wrongWarnTimer = null;
    }
    updateMeter(true);
  }

  function resetTo(index: number, wipeCounter: boolean): void {
    dogIndex = Math.max(0, index);
    outgoing = [];
    clearDog();
    if (wipeCounter) {
      splats = [];
      drips = [];
      lastServeAt = now(); // the server times the first dog from the heat's start
    }
    setState(active ? "entering" : "closed");
    sendFill(true);
  }

  /** Jump to the server's dog count (a rejected report, a reconnect). */
  export function resync(index: number): void {
    if (index === dogIndex && dogState !== "leaving") return;
    resetTo(index, false);
  }

  // ── Meter + live fill ─────────────────────────────────────────────────
  function currentFill(): number {
    const { wanted } = wantedAndWrong(amounts.ketchup, amounts.mustard, spec.order);
    return wanted / Math.max(1, spec.target);
  }

  function isOrderReady(): boolean {
    return orderSatisfied(amounts.ketchup, amounts.mustard, spec, READY_RATIO);
  }

  function updateMeter(force = false): void {
    const f = currentFill();
    const ready = isOrderReady();
    if (force || Math.abs(f - fillView) > 0.003 || ready !== orderReadyView) {
      fillView = f;
      kMlView = spec.order === "mustard" ? 0 : amounts.ketchup;
      mMlView = spec.order === "ketchup" ? 0 : amounts.mustard;
      orderReadyView = ready;
    }
  }

  function sendFill(force = false): void {
    const t = now();
    const f = Math.round(currentFill() * 100) / 100;
    if (!force && (t - lastFillSentAt < FILL_SEND_MS || Math.abs(f - lastFillSent) < 0.02)) return;
    lastFillSentAt = t;
    lastFillSent = f;
    dispatch("fill", { dogIndex, fill: f });
  }

  // ── Pointer input ─────────────────────────────────────────────────────
  function stagePoint(clientX: number, clientY: number): { x: number; y: number; inside: boolean } {
    const r = stageEl.getBoundingClientRect();
    const x = clientX - r.left;
    const y = clientY - r.top;
    return { x, y, inside: x >= 0 && y >= 0 && x <= r.width && y <= r.height };
  }

  function beginGesture(e: PointerEvent, kind: Condiment): void {
    if (!active || dogState === "closed") return;
    if (gesture && !gesture.virtual) return; // one finger squeezes
    unlockHotDogAudio();
    held = kind;
    const p = stagePoint(e.clientX, e.clientY);
    const lift = e.pointerType === "touch" ? TOUCH_LIFT_PX : 0;
    const t = now();
    gesture = {
      id: e.pointerId,
      kind,
      x: p.x,
      y: p.y - lift,
      lift,
      inStage: p.inside,
      speed: 0,
      vx: 0,
      lastX: p.x,
      lastY: p.y,
      lastMoveAt: t,
      squeezeAt: 0,
      virtual: false,
    };
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    if (dogState === "settling") setState("ready"); // squeezing again: keep this dog
    tapHaptic();
    ensureLoop();
  }

  function onStageDown(e: PointerEvent): void {
    if (e.button !== undefined && e.button > 0) return;
    e.preventDefault();
    beginGesture(e, held);
  }

  function onBottleDown(e: PointerEvent, kind: Condiment): void {
    if (e.button !== undefined && e.button > 0) return;
    e.preventDefault();
    held = kind;
    beginGesture(e, kind);
  }

  function pick(kind: Condiment): void {
    held = kind;
    unlockHotDogAudio();
  }

  function onPointerMove(e: PointerEvent): void {
    const g = gesture;
    if (!g || g.virtual || e.pointerId !== g.id) return;
    if (e.cancelable) e.preventDefault();
    const p = stagePoint(e.clientX, e.clientY);
    const t = now();
    const dt = Math.max(1, t - g.lastMoveAt);
    const dist = Math.hypot(p.x - g.lastX, p.y - g.lastY);
    const inst = (dist / dt) * 1000;
    const k = 1 - Math.exp(-dt / 70);
    g.speed += (inst - g.speed) * k;
    g.vx += (((p.x - g.lastX) / dt) * 1000 - g.vx) * k;
    g.lastX = p.x;
    g.lastY = p.y;
    g.lastMoveAt = t;
    g.x = p.x;
    g.y = p.y - g.lift;
    g.inStage = p.inside;
  }

  function onPointerUp(e: PointerEvent): void {
    const g = gesture;
    if (!g || g.virtual || e.pointerId !== g.id) return;
    endGesture();
  }

  function detachWindow(): void {
    if (typeof window === "undefined") return;
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", onPointerUp);
  }

  function endGesture(): void {
    const wasSqueezing = !!gesture && gesture.squeezeAt > 0;
    gesture = null;
    squeezingView = false;
    flow01 = 0;
    detachWindow();
    stopSquirt();
    if (bottleEl) bottleEl.style.opacity = "0";
    if (!wasSqueezing && !(dogState === "ready" && isOrderReady())) return;
    // Let go: once the stream in the air has landed, a dog matching the order at the line is served.
    if (dogState === "ready") {
      settleUntil = now() + SETTLE_MS;
      setState("settling");
    }
  }

  /** Pick the condiment a keyboard squeeze should pour right now. */
  function virtualKind(): Condiment {
    if (spec.order === "ketchup") return "ketchup";
    if (spec.order === "mustard") return "mustard";
    const half = spec.target * 0.5;
    return amounts.ketchup < half ? "ketchup" : "mustard";
  }

  // Keyboard play: hold Space / Enter with the counter focused.
  function onKeyDown(e: KeyboardEvent): void {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    if (e.repeat || gesture || !active || dogState === "closed") return;
    unlockHotDogAudio();
    const kind = virtualKind();
    held = kind;
    const t = now();
    gesture = {
      id: -1,
      kind,
      x: zone.cx,
      y: zone.cy,
      lift: 0,
      inStage: true,
      speed: W * 0.9,
      vx: 0,
      lastX: zone.cx,
      lastY: zone.cy,
      lastMoveAt: t,
      squeezeAt: 0,
      virtual: true,
    };
    if (dogState === "settling") setState("ready");
    ensureLoop();
  }

  function onKeyUp(e: KeyboardEvent): void {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    if (gesture?.virtual) endGesture();
  }

  // ── The loop ──────────────────────────────────────────────────────────
  let lastFrame = 0;

  function ensureLoop(): void {
    if (!frameId && mounted && !destroyed) {
      lastFrame = 0;
      frameId = requestAnimationFrame(frame);
    }
  }

  function frame(t: number): void {
    frameId = 0;
    if (destroyed) return;
    // Physics steps are capped at 50 ms so drips stay stable; the pour uses
    // real elapsed time (up to 250 ms), so a phone that drops frames still
    // pours at the rate the finger asks for, which is what the server checks.
    const elapsed = lastFrame ? Math.min(0.25, (t - lastFrame) / 1000) : 0;
    const dt = Math.min(0.05, elapsed);
    lastFrame = t;
    step(now(), dt, elapsed);
    draw(now());
    if (needsFrames()) frameId = requestAnimationFrame(frame);
  }

  function needsFrames(): boolean {
    return (
      !!gesture ||
      inflight.length > 0 ||
      drips.length > 0 ||
      squash > 0.01 ||
      dogState === "entering" ||
      dogState === "leaving" ||
      dogState === "settling" ||
      (active && dogState === "ready")
    );
  }

  function step(t: number, dt: number, pourDt: number = dt): void {
    const g = gesture;
    // Streaming.
    if (g) {
      if (g.virtual) {
        const nextKind = virtualKind();
        if (nextKind !== g.kind) {
          g.kind = nextKind;
          held = nextKind;
        }
        const sweep = (t - stateAt) / 1000;
        g.x = zone.cx + Math.sin(sweep * 3.1) * zone.w * scale * 0.4;
        g.y = zone.cy + Math.sin(sweep * 7.3) * zone.h * 0.12;
        g.speed = W * 0.9;
        g.vx = Math.cos(sweep * 3.1) * 300;
      } else if (t - g.lastMoveAt > 50) {
        g.speed *= Math.exp(-dt / 0.08);
        g.vx *= Math.exp(-dt / 0.08);
      }
      const canPour = active && dogState === "ready" && g.inStage;
      if (canPour) {
        if (!g.squeezeAt) {
          g.squeezeAt = t;
          everSqueezed = true;
          startSquirt(g.kind);
        }
        const flow = flowRate(g.speed, W, t - g.squeezeAt);
        flow01 = flow / FLOW_MAX_ML_S;
        const ml = flow * pourDt;
        if (ml > 0) {
          inflight.push({ at: t + STREAM_LAG_MS, x: g.x, y: g.y, ml, kind: g.kind, w: (4 + 7 * flow01) * (zone.w / 300) });
        }
        setSquirtFlow(flow01);
      } else {
        flow01 = 0;
        if (g.squeezeAt) setSquirtFlow(0);
      }
      squeezingView = canPour;
      placeBottle(g);
    }

    // Landing.
    while (inflight.length > 0 && inflight[0].at <= t) land(inflight.shift()!);

    // Drips fall to the counter and become puddles.
    if (drips.length > 0) {
      for (const d of drips) {
        d.vy += 900 * dt;
        d.y += d.vy * dt;
      }
      const landed = drips.filter((d) => d.y >= d.floor);
      if (landed.length > 0) {
        for (const d of landed) addSplat(d.x, d.floor, d.r * 1.6, d.kind);
        drips = drips.filter((d) => d.y < d.floor);
      }
    }

    squash *= Math.exp(-dt / 0.09);

    // State machine.
    if (dogState === "entering" && t - stateAt >= (reducedMotion ? 150 : ENTER_MS)) {
      setState("ready");
      sendFill(true);
    } else if (dogState === "settling" && t >= settleUntil && inflight.length === 0) {
      if (!isOrderReady()) setState("ready");
      else if (t - lastServeAt >= MIN_DOG_GAP_MS) serve(t);
      // else: a very quick dog waits a moment on the counter before it goes.
    } else if (dogState === "leaving" && t - stateAt >= (reducedMotion ? 150 : LEAVE_MS)) {
      outgoing = [];
      dogIndex = Math.min(dogIndex + 1, Math.max(0, dogs.length - 1));
      clearDog();
      setState(active ? "entering" : "closed");
    }

    updateMeter();
    if (dogState === "ready" || dogState === "settling") sendFill();
  }

  function land(item: InFlight): void {
    const resting = dogState === "ready" || dogState === "settling";
    if (resting && onDog(item.x, item.y, zone, scale)) {
      const before = currentFill();
      amounts[item.kind] += item.ml;
      addSauce(item.x - zone.cx, item.y - zone.cy, item.w, item.kind);
      squash = Math.min(1, squash + item.ml * 0.06);
      const isWrong =
        (spec.order === "ketchup" && item.kind === "mustard") ||
        (spec.order === "mustard" && item.kind === "ketchup");
      if (isWrong) {
        const wantedName = spec.order === "ketchup" ? "Ketchup" : "Mustard";
        showWrongWarning(`Customer wants ${wantedName}!`);
        const t = now();
        if (t - lastWrongSoundAt > 500) {
          lastWrongSoundAt = t;
          playSplat();
          warningHaptic();
        }
        return;
      }
      const after = currentFill();
      if (!lineHit && isOrderReady()) {
        lineHit = true;
        playLineDing();
        impactHaptic("medium");
      }
      if (after > 1) {
        // Overflow drips off the bun.
        dripBank += item.ml;
        if (dripBank > 1.4 && drips.length < MAX_DRIPS && !reducedMotion) {
          dripBank = 0;
          const halfW = (zone.w * scale) / 2;
          const x = Math.max(zone.cx - halfW + 10, Math.min(zone.cx + halfW - 10, item.x));
          drips.push({ x, y: zone.cy + zone.h * scale * 0.34, vy: 40, r: 2.5 + item.w * 0.25, kind: item.kind, floor: zone.cy + zone.h * scale * 0.9 + (x % 7) });
        }
        const stepNow = Math.floor((after - 1) / 0.15);
        if (stepNow > overflowStep && before < after) {
          overflowStep = stepNow;
          playOverflow();
          if (after - 1 > 0.4) warningHaptic();
          else void vibrate(18);
        }
      }
    } else if (resting) {
      spill += item.ml;
      addSplat(item.x, item.y, 3 + item.w * 0.5, item.kind);
      const t = now();
      if (t - lastSplatSoundAt > 260) {
        lastSplatSoundAt = t;
        playSplat();
      }
    }
  }

  function addSauce(x: number, y: number, w: number, kind: Condiment): void {
    const last = strokes[strokes.length - 1];
    const lp = last?.pts[last.pts.length - 1];
    if (last && lp && last.kind === kind && Math.hypot(lp.x - x, lp.y - y) < 26) {
      if (Math.hypot(lp.x - x, lp.y - y) < 1.5) {
        lp.pool = Math.min(40, lp.pool + 1);
        return;
      }
      last.pts.push({ x, y, w, pool: 0 });
      if (last.pts.length > 400) strokes.push({ kind, pts: [{ x, y, w, pool: 0 }] });
      return;
    }
    if (strokes.length > 80) strokes.shift();
    strokes.push({ kind, pts: [{ x, y, w, pool: 0 }] });
  }

  function addSplat(x: number, y: number, r: number, kind: Condiment): void {
    const last = splats[splats.length - 1];
    if (last && last.kind === kind && Math.hypot(last.x - x, last.y - y) < last.r * 0.8) {
      last.r = Math.min(26, last.r + 0.35);
      return;
    }
    if (splats.length >= MAX_SPLATS) splats.shift();
    splats.push({ x, y, r, kind });
  }

  function serve(t: number): void {
    const target = spec.target;
    const report = capReport({ ketchup: amounts.ketchup, mustard: amounts.mustard, spill }, target);
    const { wanted, wrong } = wantedAndWrong(report.ketchup, report.mustard, spec.order);
    const mess = dogMessPct(wanted, report.spill + wrong, target);
    const points = dogPoints(mess);
    const grade = dogGrade(mess);
    lastServeAt = t;
    dispatch("serve", {
      dogIndex,
      ketchup: report.ketchup,
      mustard: report.mustard,
      spill: report.spill,
      ms: Math.round(t - readyAt),
      mess,
      points,
      grade,
    });
    floaters = [...floaters.slice(-3), { id: ++floaterSeq, text: `+${points} ${GRADE_LABEL[grade]}`, grade }];
    playServe(grade === "perfect");
    if (grade === "perfect") successHaptic();
    else impactHaptic("light");
    outgoing = strokes;
    strokes = [];
    setState("leaving");
  }

  /** The buzzer: a dog already matching its order at the line still counts; then the shop shuts. */
  function closeShop(): void {
    const g = gesture;
    if (g) {
      gesture = null;
      detachWindow();
      stopSquirt();
      squeezingView = false;
      if (bottleEl) bottleEl.style.opacity = "0";
    }
    if (dogState === "ready" || dogState === "settling") {
      while (inflight.length > 0) land(inflight.shift()!);
      if (isOrderReady()) {
        serve(now());
        return; // leaving → closed
      }
    }
    if (dogState !== "leaving") setState("closed");
  }

  // ── Drawing ───────────────────────────────────────────────────────────
  function easeOutBack(p: number): number {
    const c1 = 1.4;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
  }

  function pose(t: number): { dx: number; dy: number; roll: number } {
    const L = zone.w * scale;
    if (reducedMotion) return { dx: 0, dy: 0, roll: 0 };
    if (dogState === "entering") {
      const p = Math.min(1, (t - stateAt) / ENTER_MS);
      return { dx: -(W / 2 + L * 0.75) * (1 - easeOutBack(p)), dy: -Math.sin(p * Math.PI) * 10, roll: 0.06 * Math.sin(p * Math.PI) };
    }
    if (dogState === "leaving") {
      const p = Math.min(1, (t - stateAt) / LEAVE_MS);
      return { dx: (W / 2 + L * 0.8) * p * p * p, dy: -Math.sin(p * Math.PI) * 22, roll: -0.14 * Math.sin(p * Math.PI) };
    }
    return { dx: 0, dy: Math.sin(t / 420) * 1.2, roll: 0 };
  }

  function drawStrokes(c: CanvasRenderingContext2D, list: Stroke[]): void {
    for (const pass of [0, 1] as const) {
      for (const s of list) {
        const col = COLORS[s.kind];
        c.strokeStyle = pass === 0 ? col.base : col.shine;
        c.fillStyle = pass === 0 ? col.base : col.shine;
        c.lineCap = "round";
        c.lineJoin = "round";
        const pts = s.pts;
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i];
          const w = pass === 0 ? p.w : Math.max(1, p.w * 0.28);
          const oy = pass === 0 ? 0 : -p.w * 0.22;
          if (i > 0) {
            const q = pts[i - 1];
            c.lineWidth = w;
            c.beginPath();
            c.moveTo(q.x, q.y + oy);
            c.lineTo(p.x, p.y + oy);
            c.stroke();
          } else {
            c.beginPath();
            c.arc(p.x, p.y + oy, w / 2, 0, Math.PI * 2);
            c.fill();
          }
          if (p.pool > 0 && pass === 0) {
            c.beginPath();
            c.arc(p.x, p.y, p.w / 2 + Math.sqrt(p.pool) * 1.6, 0, Math.PI * 2);
            c.fill();
          }
        }
      }
    }
  }

  function draw(t: number): void {
    const { dx, dy, roll } = pose(t);
    if (scene) {
      scene.render({ dx, dy, scale, squash, roll });
    } else if (fallbackEl) {
      fallbackEl.style.transform = `translate(${dx}px, ${dy}px) rotate(${roll}rad) scale(${1 + squash * 0.03}, ${1 - squash * 0.06})`;
    }
    if (dogBoxEl) dogBoxEl.style.transform = `translateX(${dx}px)`;

    const c = ctx2d;
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);

    // Counter splats and puddles.
    for (const s of splats) {
      c.fillStyle = COLORS[s.kind].base;
      c.globalAlpha = 0.92;
      c.beginPath();
      c.ellipse(s.x, s.y, s.r, s.r * 0.72, 0, 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = 1;

    // The dog's sauce rides along with it.
    c.save();
    c.translate(zone.cx + dx, zone.cy + dy);
    c.rotate(roll);
    drawStrokes(c, dogState === "leaving" ? outgoing : strokes);
    c.restore();

    for (const d of drips) {
      c.fillStyle = COLORS[d.kind].base;
      c.beginPath();
      c.ellipse(d.x, d.y, d.r, d.r * 1.35, 0, 0, Math.PI * 2);
      c.fill();
    }

    // The stream from the nozzle to where it lands.
    const g = gesture;
    if (g && squeezingView && flow01 > 0.02) {
      const col = COLORS[g.kind];
      const wobble = reducedMotion ? 0 : Math.sin(t / 22) * (1.5 + flow01 * 3);
      c.strokeStyle = col.base;
      c.lineCap = "round";
      c.lineWidth = 2 + flow01 * 6;
      c.beginPath();
      c.moveTo(g.x, g.y - NOZZLE_DY);
      c.quadraticCurveTo(g.x + wobble, g.y - NOZZLE_DY / 2, g.x, g.y);
      c.stroke();
      c.strokeStyle = col.shine;
      c.lineWidth = Math.max(1, flow01 * 2);
      c.beginPath();
      c.moveTo(g.x - 1, g.y - NOZZLE_DY);
      c.quadraticCurveTo(g.x - 1 + wobble, g.y - NOZZLE_DY / 2, g.x - 1, g.y - 3);
      c.stroke();
    }
  }

  function placeBottle(g: Gesture): void {
    if (!bottleEl) return;
    const lean = Math.max(-0.4, Math.min(0.4, g.vx / 1400));
    const p = squeezingView ? 0.35 + flow01 * 0.65 : 0;
    const sx = 1 + p * 0.14;
    const sy = 1 - p * 0.1;
    bottleEl.style.opacity = g.inStage ? "1" : "0.55";
    bottleEl.style.transform = `translate(${g.x}px, ${g.y - NOZZLE_DY}px) rotate(${lean}rad) scale(${sx}, ${sy})`;
  }

  // ── Resize ────────────────────────────────────────────────────────────
  function resize(): void {
    if (!stageEl) return;
    W = stageEl.clientWidth;
    H = stageEl.clientHeight;
    if (W <= 0 || H <= 0) return;
    zone = dogZone(W, H);
    dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    if (canvasEl) {
      canvasEl.width = Math.round(W * dpr);
      canvasEl.height = Math.round(H * dpr);
      canvasEl.style.width = `${W}px`;
      canvasEl.style.height = `${H}px`;
    }
    scene?.resize(W, H, zone);
    draw(now());
  }

  function dropFloater(id: number): void {
    floaters = floaters.filter((f) => f.id !== id);
  }

  onMount(() => {
    mounted = true;
    ctx2d = canvasEl.getContext("2d");
    resize();
    resizeObserver = new ResizeObserver(() => resize());
    resizeObserver.observe(stageEl);
    ensureLoop();
    void HotDogScene.create(glEl).then(async (s) => {
      if (destroyed) {
        s?.dispose();
        return;
      }
      if (!s) {
        webglFailed = true;
        await tick();
        resize();
        return;
      }
      scene = s;
      resize();
      ensureLoop();
    });
  });

  onDestroy(() => {
    destroyed = true;
    if (frameId) cancelAnimationFrame(frameId);
    frameId = 0;
    if (wrongWarnTimer) clearTimeout(wrongWarnTimer);
    wrongWarnTimer = null;
    detachWindow();
    stopSquirt();
    resizeObserver?.disconnect();
    resizeObserver = null;
    scene?.dispose();
    scene = null;
  });

  $: lineFrac = meterLineFrac(spec.target);
  $: kFrac = Math.min(1, kMlView / METER_SCALE_ML);
  $: mFrac = Math.max(0, Math.min(1 - kFrac, mMlView / METER_SCALE_ML));
  $: meterFill = Math.min(1, kFrac + mFrac);
  $: minBothMl = spec.target * BOTH_MIN_SHARE * READY_RATIO;
  $: ketchupMet = spec.order === "both" ? kMlView >= minBothMl : spec.order === "ketchup" && fillView >= READY_RATIO;
  $: mustardMet = spec.order === "both" ? mMlView >= minBothMl : spec.order === "mustard" && fillView >= READY_RATIO;
  $: atLine = orderReadyView;
  $: missingCondiment =
    spec.order === "both" && fillView >= READY_RATIO && !orderReadyView
      ? kMlView < minBothMl
        ? "Ketchup"
        : "Mustard"
      : "";
  $: overPct = Math.max(0, Math.round((fillView - 1) * 100));
  $: zoneW = zone.w * scale;
  $: zoneH = zone.h * scale;
</script>

<div class="counter" class:reduced={reducedMotion} data-testid="hds-counter">
  <div class="dog-label" aria-live="polite">
    <span class="chip size-chip" data-testid="hds-dog-label">#{dogIndex + 1} &middot; {SIZE_LABEL[spec.size]}</span>
    <span class="order-pill order-{spec.order}" data-testid="hds-order-label" aria-label="Order: {ORDER_LABEL[spec.order]}">
      {#if spec.order === "ketchup"}
        <span class="order-dot dot-k" aria-hidden="true"></span>
        <span>Ketchup</span>
      {:else if spec.order === "mustard"}
        <span class="order-dot dot-m" aria-hidden="true"></span>
        <span>Mustard</span>
      {:else}
        <span class="order-part" class:done={ketchupMet}>
          <span class="order-dot dot-k" aria-hidden="true"></span>Ketchup{#if ketchupMet} ✓{/if}
        </span>
        <span class="order-plus" aria-hidden="true">+</span>
        <span class="order-part" class:done={mustardMet}>
          <span class="order-dot dot-m" aria-hidden="true"></span>Mustard{#if mustardMet} ✓{/if}
        </span>
      {/if}
    </span>
  </div>

  <!-- svelte-ignore a11y-no-noninteractive-tabindex a11y-no-noninteractive-element-interactions -->
  <div
    class="stage"
    bind:this={stageEl}
    on:pointerdown={onStageDown}
    on:contextmenu|preventDefault
    on:keydown={onKeyDown}
    on:keyup={onKeyUp}
    tabindex="0"
    role="application"
    aria-label="Hot dog counter: drag across the hot dog to squeeze, or hold Space"
    data-testid="hds-stage"
  >
    <div class="counter-top" aria-hidden="true"></div>
    <div class="gl" bind:this={glEl}></div>
    {#if webglFailed}
      <div
        class="fallback-dog"
        bind:this={fallbackEl}
        style="left:{zone.cx - zoneW * 0.56}px; top:{zone.cy - zoneW * 0.31}px; width:{zoneW * 1.12}px; height:{zoneW * 0.62}px"
        data-testid="hds-dog-fallback"
      >
        <HotDogSvg />
      </div>
    {/if}
    <canvas class="sauce" bind:this={canvasEl} aria-hidden="true"></canvas>

    <!-- The hit box (what a driver drags across); it slides with the dog. -->
    <div
      class="dog-box"
      bind:this={dogBoxEl}
      style="left:{zone.cx - zoneW / 2}px; top:{zone.cy - zoneH / 2}px; width:{zoneW}px; height:{zoneH}px"
      data-testid="hds-dog"
      data-state={stateView}
      data-dog-index={dogIndex}
      data-size={spec.size}
      data-target={spec.target}
      data-order={spec.order}
      aria-hidden="true"
    ></div>

    <div class="held-bottle" bind:this={bottleEl} aria-hidden="true">
      <div class="held-inner"><HotDogBottle kind={gesture?.kind ?? held} flipped /></div>
    </div>

    {#if !everSqueezed && stateView === "ready"}
      <p class="hint" data-testid="hds-hint">Drag across the hot dog to squeeze</p>
    {/if}
    {#if wrongWarning}
      <p class="wrong-pill" data-testid="hds-wrong-order">{wrongWarning}</p>
    {:else if missingCondiment}
      <p class="wrong-pill" data-testid="hds-missing-condiment">Add {missingCondiment} too!</p>
    {:else if atLine && squeezingView}
      <p class="letgo" data-testid="hds-letgo">{overPct > 15 ? `${overPct}% over — let go!` : "Let go to serve!"}</p>
    {/if}
    {#each floaters as f (f.id)}
      <span class="floater grade-{f.grade}" on:animationend={() => dropFloater(f.id)} data-testid="hds-floater">{f.text}</span>
    {/each}
    {#if stateView === "closed"}
      <div class="closed" data-testid="hds-closed"><span>Shop closed!</span></div>
    {/if}
  </div>

  <div
    class="meter"
    class:ready={atLine}
    class:over={overPct > 15}
    data-testid="hds-meter"
    data-fill={fillView.toFixed(2)}
    data-ready={atLine ? "true" : "false"}
    data-line-frac={lineFrac.toFixed(3)}
    role="meter"
    aria-label="Condiment on the hot dog"
    aria-valuemin={0}
    aria-valuemax={Math.round(METER_MAX_RATIO * 100)}
    aria-valuenow={Math.round(fillView * 100)}
  >
    <div class="meter-track">
      <div class="seg seg-k" style="transform: scaleX({kFrac})"></div>
      <div class="seg seg-m" style="left:{kFrac * 100}%; transform: scaleX({mFrac > 0 ? 1 : 0}); width:{mFrac * 100}%"></div>
      <div class="over-zone" style="left:{lineFrac * 100}%"></div>
      <div class="line" style="left:{lineFrac * 100}%" data-testid="hds-meter-line"></div>
    </div>
    <div class="meter-legend">
      <span>{Math.round(Math.min(fillView, 9.99) * 100)}%</span>
      <span class="line-label" style="left:{lineFrac * 100}%">Fill line</span>
    </div>
    <span class="sr-only">{atLine ? "At the line — let go to serve" : `${Math.round(meterFill * 100)}% of the meter`}</span>
  </div>

  <div class="tray" role="group" aria-label="Bottles">
    {#each ["ketchup", "mustard"] as k (k)}
      {@const kind = k === "ketchup" ? "ketchup" : "mustard"}
      {@const wanted = spec.order === "both" || spec.order === kind}
      <button
        type="button"
        class="bottle-btn bottle-{kind}"
        class:held={held === kind}
        class:wanted
        class:unwanted={!wanted}
        aria-pressed={held === kind}
        on:pointerdown={(e) => onBottleDown(e, kind)}
        on:click={() => pick(kind)}
        on:contextmenu|preventDefault
        data-testid="hds-bottle-{kind}"
        data-selected={held === kind ? "true" : "false"}
        data-wanted={wanted ? "true" : "false"}
      >
        <span class="bottle-art"><HotDogBottle {kind} /></span>
        <span class="bottle-text">
          <span class="bottle-name">{kind === "ketchup" ? "Ketchup" : "Mustard"}</span>
          {#if wanted}
            <span class="bottle-tag">Order</span>
          {/if}
        </span>
      </button>
    {/each}
  </div>
</div>

<style>
  .counter {
    --hds-ketchup: #e0231b;
    --hds-mustard: #f5c400;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
    width: 100%;
    flex: 1;
    min-height: 0;
    -webkit-user-select: none;
    user-select: none;
  }
  .dog-label {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .size-chip { font-weight: 800; }
  .order-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.28rem 0.72rem;
    border-radius: 999px;
    font-size: 0.85rem;
    font-weight: 900;
    background: var(--bg-surface);
    border: 2px solid var(--border-strong);
    color: var(--text-primary);
  }
  .order-pill.order-ketchup {
    border-color: var(--hds-ketchup);
    background: color-mix(in srgb, var(--hds-ketchup) 14%, var(--bg-surface));
  }
  .order-pill.order-mustard {
    border-color: #d4a800;
    background: color-mix(in srgb, var(--hds-mustard) 16%, var(--bg-surface));
  }
  .order-pill.order-both {
    border-color: var(--pop-amber);
    background: linear-gradient(
      90deg,
      color-mix(in srgb, var(--hds-ketchup) 14%, var(--bg-surface)),
      color-mix(in srgb, var(--hds-mustard) 18%, var(--bg-surface))
    );
  }
  .order-dot {
    width: 0.65rem;
    height: 0.65rem;
    border-radius: 999px;
    flex: none;
    border: 1px solid rgba(0, 0, 0, 0.25);
  }
  .dot-k { background: var(--hds-ketchup); }
  .dot-m { background: var(--hds-mustard); }
  .order-part {
    display: inline-flex;
    align-items: center;
    gap: 0.28rem;
  }
  .order-part.done { opacity: 0.72; }
  .order-plus { opacity: 0.6; font-weight: 800; }

  .stage {
    position: relative;
    flex: 1;
    min-height: 15rem;
    border-radius: 1.4rem;
    overflow: hidden;
    touch-action: none;
    cursor: crosshair;
    outline: none;
    background:
      radial-gradient(120% 70% at 50% 0%, rgba(255, 255, 255, 0.5), rgba(255, 255, 255, 0) 60%),
      linear-gradient(180deg, #ffe9c7 0%, #ffd79a 58%, #e9b26a 58.2%, #d99a50 100%);
    box-shadow: inset 0 -6px 0 rgba(120, 60, 10, 0.25), 0 10px 24px -14px rgba(0, 0, 0, 0.5);
  }
  .stage:focus-visible { box-shadow: 0 0 0 3px var(--game-accent), inset 0 -6px 0 rgba(120, 60, 10, 0.25); }
  .counter-top {
    position: absolute;
    left: 0;
    right: 0;
    top: 58%;
    height: 6px;
    background: rgba(120, 60, 10, 0.25);
  }
  .gl, .sauce {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .fallback-dog {
    position: absolute;
    pointer-events: none;
    will-change: transform;
  }
  .dog-box {
    position: absolute;
    pointer-events: none;
    border-radius: 999px;
  }
  .held-bottle {
    position: absolute;
    left: 0;
    top: 0;
    width: 0;
    height: 0;
    opacity: 0;
    pointer-events: none;
    will-change: transform;
    transition: opacity 120ms ease;
  }
  .held-inner {
    position: absolute;
    width: 3.4rem;
    height: 5.6rem;
    left: -1.7rem;
    bottom: 0;
    filter: drop-shadow(0 6px 6px rgba(0, 0, 0, 0.28));
  }

  .hint, .letgo, .wrong-pill {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    margin: 0;
    padding: 0.35rem 0.8rem;
    border-radius: 999px;
    font-weight: 900;
    font-size: 0.95rem;
    white-space: nowrap;
    pointer-events: none;
  }
  .hint {
    bottom: 0.8rem;
    color: #5a2d06;
    background: rgba(255, 255, 255, 0.78);
    animation: hint-bob 1.6s ease-in-out infinite;
  }
  @keyframes hint-bob {
    0%, 100% { transform: translate(-50%, 0); }
    50% { transform: translate(-50%, -4px); }
  }
  .letgo {
    top: 0.8rem;
    color: #12300a;
    background: var(--pop-lime);
    animation: pop-in 300ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  .wrong-pill {
    top: 0.8rem;
    color: #fff;
    background: #c81d14;
    box-shadow: 0 4px 12px -4px rgba(0, 0, 0, 0.45);
    animation: pop-in 240ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  .floater {
    position: absolute;
    left: 50%;
    top: 22%;
    font-family: var(--font-display);
    font-size: 2.2rem;
    letter-spacing: 0.03em;
    white-space: nowrap;
    color: #fff;
    -webkit-text-stroke: 1px rgba(0, 0, 0, 0.25);
    text-shadow: 0 3px 0 rgba(90, 20, 0, 0.45);
    pointer-events: none;
    animation: float-up 1100ms cubic-bezier(0.2, 0.8, 0.3, 1) forwards;
  }
  .floater.grade-perfect { color: #fff6b0; }
  .floater.grade-sloppy { color: #ffd0c8; }
  @keyframes float-up {
    0% { opacity: 0; transform: translate(-50%, 10px) scale(0.6); }
    18% { opacity: 1; transform: translate(-50%, 0) scale(1.15); }
    70% { opacity: 1; transform: translate(-50%, -26px) scale(1); }
    100% { opacity: 0; transform: translate(-50%, -44px) scale(1); }
  }
  .closed {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    background: rgba(40, 18, 4, 0.35);
    pointer-events: none;
    animation: fade-in 200ms ease both;
  }
  .closed span {
    font-family: var(--font-display);
    font-size: 3rem;
    color: #fff;
    padding: 0.1em 0.5em;
    border-radius: 0.3em;
    background: #c81d14;
    transform: rotate(-6deg);
    box-shadow: 0 8px 20px -8px rgba(0, 0, 0, 0.5);
  }
  @keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }

  /* ── Meter ── */
  .meter { position: relative; width: 100%; }
  .meter-track {
    position: relative;
    height: 1.3rem;
    border-radius: 999px;
    background: var(--bg-surface-dim);
    border: 1px solid var(--border-default);
    overflow: hidden;
  }
  .seg {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 100%;
    transform-origin: left center;
  }
  .seg-k { background: linear-gradient(180deg, #ff5a4e, var(--hds-ketchup)); }
  .seg-m { background: linear-gradient(180deg, #ffe066, var(--hds-mustard)); }
  .over-zone {
    position: absolute;
    top: 0;
    bottom: 0;
    right: 0;
    background: repeating-linear-gradient(135deg, rgba(200, 29, 20, 0.16) 0 6px, transparent 6px 12px);
    pointer-events: none;
    transition: left 220ms cubic-bezier(0.2, 0.9, 0.3, 1);
  }
  .line {
    position: absolute;
    top: -2px;
    bottom: -2px;
    width: 4px;
    margin-left: -2px;
    border-radius: 2px;
    background: var(--text-primary);
    box-shadow: 0 0 0 2px var(--bg-surface);
    transition: left 220ms cubic-bezier(0.2, 0.9, 0.3, 1);
  }
  .meter.ready .meter-track { box-shadow: 0 0 0 3px color-mix(in srgb, var(--pop-lime) 70%, transparent); }
  .meter.over .meter-track { animation: meter-shake 260ms linear infinite; }
  @keyframes meter-shake {
    0%, 100% { transform: translateX(0); }
    25% { transform: translateX(-2px); }
    75% { transform: translateX(2px); }
  }
  .meter-legend {
    position: relative;
    height: 1.1rem;
    font-size: 0.75rem;
    font-weight: 800;
    color: var(--text-muted);
  }
  .meter-legend > span:first-child { position: absolute; left: 0.2rem; top: 0.1rem; }
  .line-label {
    position: absolute;
    top: 0.1rem;
    transform: translateX(-50%);
    text-transform: uppercase;
    letter-spacing: 0.1em;
    color: var(--text-primary);
    white-space: nowrap;
    transition: left 220ms cubic-bezier(0.2, 0.9, 0.3, 1);
  }

  /* ── Bottle tray ── */
  .tray { display: grid; grid-template-columns: 1fr 1fr; gap: 0.7rem; }
  .bottle-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    min-height: 4.6rem;
    padding: 0.4rem 0.6rem;
    border-radius: 1.2rem;
    border: 2px solid var(--border-default);
    background: var(--bg-surface);
    color: var(--text-primary);
    font-weight: 900;
    font-size: 1rem;
    touch-action: none;
    -webkit-tap-highlight-color: transparent;
    transition: transform 160ms cubic-bezier(0.2, 0.9, 0.3, 1.3), border-color 160ms ease, box-shadow 160ms ease, opacity 160ms ease;
  }
  .bottle-btn.unwanted:not(.held) { opacity: 0.52; }
  .bottle-text {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    line-height: 1.1;
  }
  .bottle-tag {
    font-size: 0.64rem;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-muted);
    margin-top: 0.15rem;
  }
  .bottle-art { width: 2.2rem; height: 3.7rem; flex: none; transition: transform 200ms cubic-bezier(0.2, 0.9, 0.3, 1.4); }
  .bottle-btn.held { transform: translateY(-4px); }
  .bottle-btn.held .bottle-art { transform: translateY(-6px) rotate(-8deg) scale(1.08); }
  .bottle-ketchup.held { border-color: var(--hds-ketchup); box-shadow: 0 8px 18px -10px var(--hds-ketchup); }
  .bottle-mustard.held { border-color: #d4a800; box-shadow: 0 8px 18px -10px #d4a800; }
  .bottle-btn:active .bottle-art { transform: scale(1.12, 0.9); }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }

  @media (prefers-reduced-motion: reduce) {
    .hint, .meter.over .meter-track { animation: none; }
    .over-zone, .line, .line-label { transition: none; }
    .floater { animation: float-fade 900ms ease forwards; }
    @keyframes float-fade {
      0% { opacity: 0; transform: translate(-50%, 0); }
      20%, 70% { opacity: 1; transform: translate(-50%, 0); }
      100% { opacity: 0; transform: translate(-50%, 0); }
    }
  }
</style>
