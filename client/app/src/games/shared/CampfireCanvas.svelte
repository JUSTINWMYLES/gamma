<!--
  CampfireCanvas.svelte — Camp Fire's campfire (phone and TV).

  A night-camp fire in the lobby card's style: a dark clearing, a ring of
  stones, two crossed logs and the card art's three-layer vector flame,
  with sparks, embers, steam and smoke as particles.

  Props
    intensity  0 (no flame) – 1 (roaring)
    kindling   0–1 glowing coals and sparks before the flame catches
    steam      0–1 steam while the fire is doused
    width / height  layout size in CSS px (drawing scales with width / 280)
    bleed      let the glow spill sideways too (tight TV grids)
    sparkKey / gustKey / shakeKey / dropKey / puffKey
               bump to play a one-shot effect: strike sparks, a gust that
               leans the flame, a shake flare, a hiss of steam, a smoke ring

  Every fire on the page shares one requestAnimationFrame loop; small fires
  draw at 30 fps. Physics is time-based, the backing store follows
  devicePixelRatio (capped at 2), and prefers-reduced-motion gets a still
  flame that only breathes.
-->
<script context="module" lang="ts">
  type Tick = (now: number) => void;
  const ticks = new Set<Tick>();
  let raf = 0;

  function loop(now: number): void {
    raf = 0;
    for (const tick of ticks) tick(now);
    if (ticks.size > 0) raf = requestAnimationFrame(loop);
  }

  function subscribe(tick: Tick): () => void {
    ticks.add(tick);
    if (!raf) raf = requestAnimationFrame(loop);
    return () => {
      ticks.delete(tick);
      if (ticks.size === 0 && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
  }

  /** The lobby card's flame (GameCardArt.svelte): base at 0,0, 50 units tall. */
  const FLAME_D =
    "M0 0 C-15 0 -21 -10 -18 -21 C-15 -31 -6 -35 -5 -50 C3 -43 9 -36 12 -27 " +
    "C14 -32 14 -36 13 -40 C21 -31 23 -18 19 -10 C15 -3 9 0 0 0 Z";
  let flamePath: Path2D | null = null;
  function flame(): Path2D {
    if (!flamePath) flamePath = new Path2D(FLAME_D);
    return flamePath;
  }

  const FLAME_LAYERS = [
    { scale: 1, color: "#ff5a1f", phase: 0 },
    { scale: 0.72, color: "#ff9d1f", phase: 1.7 },
    { scale: 0.42, color: "#ffe680", phase: 3.1 },
  ];

  /** Stones round the fire: angle on the ring, back ones drawn behind. */
  const STONES = Array.from({ length: 8 }, (_, i) => {
    const a = ((i * 45 + 22.5) * Math.PI) / 180;
    return { cos: Math.cos(a), sin: Math.sin(a), back: Math.sin(a) < 0 };
  });

  const TAU = Math.PI * 2;
</script>

<script lang="ts">
  import { onDestroy, onMount } from "svelte";

  export let intensity = 0;
  export let kindling = 0;
  export let steam = 0;
  export let width = 280;
  export let height = 320;
  export let bleed = false;
  export let sparkKey = 0;
  export let gustKey = 0;
  export let shakeKey = 0;
  export let dropKey = 0;
  export let puffKey = 0;
  /**
   * Backing-store density cap. The TV passes 1: its fires are soft, seen from
   * across the room, and a grid of padded 2× canvases is a lot of raster work
   * for a TV stick's GPU (measured: 61 → 15 fps under software GL).
   */
  export let maxDpr = 2;

  interface Spark { x: number; y: number; vx: number; vy: number; life: number; max: number; size: number; hot: boolean }
  interface Puff { x: number; y: number; vx: number; vy: number; r: number; grow: number; life: number; max: number; alpha: number; rgb: string }

  let canvas: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D | null = null;
  let unsubscribe: (() => void) | null = null;
  let dpr = 1;
  let reduced = false;
  let motionQuery: MediaQueryList | null = null;

  const sparks: Spark[] = [];
  const puffs: Puff[] = [];
  let sparkAcc = 0;
  let puffAcc = 0;
  let smokeAcc = 0;
  let gust = 0;
  let jolt = 0;
  let ringT = -1;
  let lastFrame = 0;

  $: s = width / 280;
  $: pad = Math.round(Math.max(14, 64 * s));
  $: cssW = width + pad * 2;
  $: cssH = height + pad * 2;
  $: small = width < 200;
  $: maxSparks = small ? 24 : 48;
  $: maxPuffs = small ? 14 : 28;

  const rand = Math.random;
  const clamp01 = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);

  function baseX(): number { return pad + width / 2; }
  function baseY(): number { return pad + height * 0.8; }

  function addSpark(sp: Spark): void {
    if (sparks.length < maxSparks) sparks.push(sp);
  }
  function addPuff(p: Puff): void {
    if (puffs.length < maxPuffs) puffs.push(p);
  }

  function flameSpark(inten: number): void {
    const spread = (16 + 26 * inten) * s;
    addSpark({
      x: baseX() + (rand() - 0.5) * spread,
      y: baseY() - (10 + 70 * inten * rand()) * s,
      vx: (rand() - 0.5) * 30 * s + gust * 70 * s,
      vy: -(40 + 90 * rand()) * s * (0.6 + inten),
      life: 0,
      max: 0.6 + rand() * 0.8,
      size: (0.9 + rand() * 1.5) * Math.max(0.7, s),
      hot: rand() < 0.3,
    });
  }

  function kindlingSpark(): void {
    addSpark({
      x: baseX() + (rand() - 0.5) * 50 * s,
      y: baseY() - 6 * s,
      vx: (rand() - 0.5) * 40 * s,
      vy: -(30 + 60 * rand()) * s,
      life: 0,
      max: 0.35 + rand() * 0.4,
      size: (0.8 + rand() * 1.2) * Math.max(0.7, s),
      hot: true,
    });
  }

  function steamPuff(y: number, strength = 1): void {
    addPuff({
      x: baseX() + (rand() - 0.5) * 40 * s,
      y,
      vx: (rand() - 0.5) * 12 * s,
      vy: -(24 + 26 * rand()) * s,
      r: (6 + 6 * rand()) * s,
      grow: (14 + 12 * rand()) * s,
      life: 0,
      max: 1.3 + rand() * 0.9,
      alpha: 0.3 * strength,
      rgb: "236,241,250",
    });
  }

  function smokeWisp(): void {
    addPuff({
      x: baseX() + (rand() - 0.5) * 8 * s,
      y: baseY() - 8 * s,
      vx: (rand() - 0.5) * 8 * s,
      vy: -(14 + 10 * rand()) * s,
      r: 3 * s,
      grow: 7 * s,
      life: 0,
      max: 2.2 + rand() * 0.8,
      alpha: 0.26,
      rgb: "176,182,204",
    });
  }

  // One-shot effects, triggered when a key prop changes.
  let seenSpark = sparkKey;
  let seenGust = gustKey;
  let seenShake = shakeKey;
  let seenDrop = dropKey;
  let seenPuff = puffKey;

  $: if (sparkKey !== seenSpark) {
    seenSpark = sparkKey;
    if (!reduced) {
      for (let i = 0; i < 10; i++) {
        addSpark({
          x: baseX() + (rand() - 0.5) * 20 * s,
          y: baseY() - 4 * s,
          vx: (rand() - 0.5) * 240 * s,
          vy: -(80 + 140 * rand()) * s,
          life: 0,
          max: 0.35 + rand() * 0.3,
          size: (1 + rand() * 1.4) * Math.max(0.7, s),
          hot: true,
        });
      }
    }
  }
  $: if (gustKey !== seenGust) {
    seenGust = gustKey;
    gust = 1;
  }
  $: if (shakeKey !== seenShake) {
    seenShake = shakeKey;
    jolt = 1;
    if (!reduced) for (let i = 0; i < 6; i++) flameSpark(Math.max(0.4, intensity));
  }
  $: if (dropKey !== seenDrop) {
    seenDrop = dropKey;
    if (!reduced) for (let i = 0; i < 2; i++) steamPuff(baseY() - (20 + 80 * clamp01(intensity)) * s, 1.2);
  }
  $: if (puffKey !== seenPuff) {
    seenPuff = puffKey;
    ringT = reduced ? -1 : 0;
    if (!reduced) for (let i = 0; i < 6; i++) steamPuff(baseY() - (10 + 20 * rand()) * s, 1.1);
  }

  function update(dt: number, inten: number, kind: number, st: number): void {
    gust *= Math.exp(-dt / 0.35);
    jolt *= Math.exp(-dt / 0.18);
    if (ringT >= 0) {
      ringT += dt;
      if (ringT > 0.9) ringT = -1;
    }
    if (reduced) {
      sparks.length = 0;
      puffs.length = 0;
      return;
    }

    sparkAcc += (inten > 0.01 ? inten * 9 : 0) * dt + (inten < 0.05 ? kind * 7 : 0) * dt;
    while (sparkAcc >= 1) {
      sparkAcc -= 1;
      if (inten > 0.01) flameSpark(inten);
      else kindlingSpark();
    }
    puffAcc += st * 9 * dt;
    while (puffAcc >= 1) {
      puffAcc -= 1;
      steamPuff(baseY() - (10 + 60 * inten) * s);
    }
    smokeAcc += (inten < 0.02 && st < 0.05 ? 1.4 + kind * 2 : 0) * dt;
    while (smokeAcc >= 1) {
      smokeAcc -= 1;
      smokeWisp();
    }

    let n = 0;
    for (const sp of sparks) {
      sp.life += dt;
      if (sp.life >= sp.max) continue;
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.vx *= Math.exp(-dt * 1.2);
      sparks[n++] = sp;
    }
    sparks.length = n;

    n = 0;
    for (const p of puffs) {
      p.life += dt;
      if (p.life >= p.max) continue;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.r += p.grow * dt;
      puffs[n++] = p;
    }
    puffs.length = n;
  }

  function drawStones(c: CanvasRenderingContext2D, back: boolean, warm: number): void {
    const cx = baseX();
    const cy = baseY() + 7 * s;
    for (const st of STONES) {
      if (st.back !== back) continue;
      const x = cx + st.cos * 64 * s;
      const y = cy + st.sin * 15 * s;
      const rx = (back ? 8.5 : 11) * s;
      const ry = (back ? 5.5 : 7) * s;
      c.beginPath();
      c.ellipse(x, y, rx, ry, 0, 0, TAU);
      c.fillStyle = "#5b5146";
      c.fill();
      if (warm > 0.01) {
        c.fillStyle = `rgba(255,140,60,${0.32 * warm})`;
        c.fill();
      }
      c.lineWidth = Math.max(0.8, 1.2 * s);
      c.strokeStyle = "#2c2620";
      c.stroke();
    }
  }

  function capsule(c: CanvasRenderingContext2D, len: number, r: number): void {
    const h = len / 2 - r;
    c.beginPath();
    c.moveTo(-h, -r);
    c.lineTo(h, -r);
    c.arc(h, 0, r, -Math.PI / 2, Math.PI / 2);
    c.lineTo(-h, r);
    c.arc(-h, 0, r, Math.PI / 2, (3 * Math.PI) / 2);
    c.closePath();
  }

  function drawLogs(c: CanvasRenderingContext2D, t: number, coal: number): void {
    const k = 2 * s;
    c.save();
    c.translate(baseX(), baseY());
    c.scale(k, k);
    const logs: Array<[number, string, number]> = [
      [-0.21, "#7a4520", 24],
      [0.21, "#8a5228", -24],
    ];
    for (const [rot, fill, endX] of logs) {
      c.save();
      c.rotate(rot);
      capsule(c, 56, 4.5);
      c.fillStyle = fill;
      c.fill();
      c.lineWidth = 1.2;
      c.strokeStyle = "#3a1d08";
      c.stroke();
      c.beginPath();
      c.arc(endX, 0, 3.4, 0, TAU);
      c.fillStyle = "#c58a4f";
      c.fill();
      c.lineWidth = 1;
      c.stroke();
      c.restore();
    }
    if (coal > 0.01) {
      const spots = [-14, -6, 2, 9, 15];
      for (let i = 0; i < spots.length; i++) {
        const pulse = reduced ? 0.8 : 0.6 + 0.4 * Math.sin(t * (3 + i * 0.7) + i);
        c.beginPath();
        c.ellipse(spots[i], -4.2 + (i % 2) * 0.8, 2.6, 1.3, 0, 0, TAU);
        c.fillStyle = `rgba(255,${120 + i * 14},40,${coal * 0.85 * pulse})`;
        c.fill();
      }
    }
    c.restore();
  }

  function drawFlame(c: CanvasRenderingContext2D, t: number, inten: number): void {
    const k = 2 * s;
    const size = k * (0.35 + 1.45 * inten) * (1 + jolt * 0.18);
    const lean = gust * 0.45;
    for (const layer of FLAME_LAYERS) {
      const ph = layer.phase;
      const fx = reduced ? 1 : 1 + 0.05 * Math.sin(t * 8.3 + ph);
      const fy = reduced ? 1 : 1 + 0.08 * Math.sin(t * 10.7 + ph * 1.3);
      const skew = lean + (reduced ? 0 : 0.07 * Math.sin(t * 6.1 + ph));
      c.save();
      c.translate(baseX(), baseY() - 2 * k);
      c.transform(1, 0, -skew, 1, 0, 0);
      c.scale(size * fx * layer.scale, size * fy * layer.scale);
      c.globalAlpha = reduced ? 0.85 + 0.15 * Math.sin(t * 1.2 + ph) : 0.96;
      c.fillStyle = layer.color;
      c.fill(flame());
      c.restore();
    }
    c.globalAlpha = 1;
  }

  function render(t: number): void {
    const c = ctx;
    if (!c) return;
    const inten = clamp01(intensity);
    const kind = clamp01(kindling);
    const cx = baseX();
    const by = baseY();

    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cssW, cssH);

    // The clearing: a dark disc of ground under the fire.
    c.save();
    c.translate(cx, by + 6 * s);
    c.scale(1, 0.3);
    const ground = c.createRadialGradient(0, 0, 0, 0, 0, 132 * s);
    ground.addColorStop(0, "rgba(6,8,28,0.7)");
    ground.addColorStop(1, "rgba(6,8,28,0)");
    c.fillStyle = ground;
    c.beginPath();
    c.arc(0, 0, 132 * s, 0, TAU);
    c.fill();
    c.restore();

    // Firelight.
    const glow = Math.max(inten, kind * 0.25);
    if (glow > 0.01) {
      const flick = reduced ? 0.9 + 0.1 * Math.sin(t * 1.3) : 0.9 + 0.1 * Math.sin(t * 7.3) * Math.sin(t * 3.1 + 1);
      const gy = by - (20 + 60 * inten) * s;
      const gr = (60 + 150 * glow) * s;
      const g = c.createRadialGradient(cx, gy, 0, cx, gy, gr);
      g.addColorStop(0, `rgba(255,176,46,${0.5 * glow * flick})`);
      g.addColorStop(0.45, `rgba(255,110,30,${0.2 * glow * flick})`);
      g.addColorStop(1, "rgba(255,90,20,0)");
      c.fillStyle = g;
      c.fillRect(cx - gr, gy - gr, gr * 2, gr * 2);
    }

    drawStones(c, true, glow);
    drawLogs(c, t, Math.max(kind, inten));
    if (inten > 0.01) drawFlame(c, t, inten);

    for (const sp of sparks) {
      const r = sp.life / sp.max;
      c.beginPath();
      c.arc(sp.x, sp.y, sp.size * (1 - r * 0.4), 0, TAU);
      c.fillStyle = sp.hot ? `rgba(255,236,150,${1 - r})` : `rgba(255,${150 + Math.round(60 * (1 - r))},50,${0.95 * (1 - r)})`;
      c.fill();
    }

    drawStones(c, false, glow);

    for (const p of puffs) {
      const r = p.life / p.max;
      const a = p.alpha * (r < 0.15 ? r / 0.15 : 1 - (r - 0.15) / 0.85);
      c.beginPath();
      c.arc(p.x, p.y, p.r, 0, TAU);
      c.fillStyle = `rgba(${p.rgb},${a})`;
      c.fill();
    }

    if (ringT >= 0) {
      const e = 1 - Math.pow(1 - ringT / 0.9, 3);
      c.save();
      c.translate(cx, by - (36 + 30 * e) * s);
      c.scale(1, 0.55);
      c.beginPath();
      c.arc(0, 0, (12 + 70 * e) * s, 0, TAU);
      c.lineWidth = Math.max(1, 9 * s * (1 - e));
      c.strokeStyle = `rgba(222,228,240,${0.6 * (1 - e)})`;
      c.stroke();
      c.restore();
    }
  }

  function tick(now: number): void {
    if (!ctx) return;
    const inten = clamp01(intensity);
    const kind = clamp01(kindling);
    const st = clamp01(steam);
    const idle = inten < 0.01 && st < 0.01 && sparks.length === 0 && ringT < 0;
    const minGap = reduced ? 100 : idle ? 66 : small ? 33 : 0;
    if (lastFrame && now - lastFrame < minGap - 2) return;
    const dt = lastFrame ? Math.min(0.05, (now - lastFrame) / 1000) : 1 / 60;
    lastFrame = now;
    update(dt, inten, kind, st);
    render(now / 1000);
  }

  function onMotionPref(e: MediaQueryListEvent): void {
    reduced = e.matches;
  }

  onMount(() => {
    dpr = Math.min(maxDpr, window.devicePixelRatio || 1);
    motionQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)") ?? null;
    reduced = !!motionQuery?.matches;
    motionQuery?.addEventListener?.("change", onMotionPref);
    ctx = canvas.getContext("2d");
    unsubscribe = subscribe(tick);
  });

  onDestroy(() => {
    unsubscribe?.();
    unsubscribe = null;
    motionQuery?.removeEventListener?.("change", onMotionPref);
    ctx = null;
    sparks.length = 0;
    puffs.length = 0;
  });
</script>

<div
  class="cf-canvas-wrap"
  style="width: {width}px; height: {height}px;"
  data-bleed={bleed ? "true" : "false"}
>
  <canvas
    bind:this={canvas}
    width={Math.round(cssW * dpr)}
    height={Math.round(cssH * dpr)}
    class="block pointer-events-none"
    aria-hidden="true"
    style="position: absolute; left: -{pad}px; top: -{pad}px; width: {cssW}px; height: {cssH}px;"
  ></canvas>
</div>

<style>
  .cf-canvas-wrap {
    position: relative;
    flex: none;
    margin: 0 auto;
    pointer-events: none;
  }
</style>
