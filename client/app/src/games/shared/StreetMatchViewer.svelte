<script lang="ts">
  /**
   * StreetMatchViewer.svelte — Reusable Street View component for Street Match.
   *
   *  - Mapillary mode (`spot.provider === "mapillary"`): runs the official
   *    `mapillary-js` WebGL viewer. On phones (`interactive=true`) players can
   *    walk down the street along adjacent frames, look around 360°, and zoom
   *    to frame their shot. On the TV (`interactive=false`) it locks to the
   *    exact `imageId`, `center`, and `zoom` the player submitted.
   *  - Stock mode (`spot.provider === "stock"`): renders an illustrated
   *    interactive street-level panorama with pan/zoom and step-forward/back
   *    walking controls so local dev without a Mapillary token (and CI
   *    playthrough tests) work out of the box.
   */
  import { createEventDispatcher, onDestroy, onMount } from "svelte";
  import type { Viewer as MapillaryViewer } from "mapillary-js";
  import {
    fetchMapillaryImageMeta,
    type StockLocationItem,
    type StockSceneKind,
    type StreetSpot,
  } from "./streetMatch";

  export let spot: StreetSpot | null = null;
  export let mapillaryToken: string | null = null;
  export let stockLocations: StockLocationItem[] = [];
  export let interactive = false;
  export let compact = false;

  const dispatch = createEventDispatcher<{
    viewchange: {
      imageId: string;
      lat: number;
      lng: number;
      centerX: number;
      centerY: number;
      zoom: number;
      stepIndex?: number;
      movedImage: boolean;
    };
  }>();

  let mlyContainer: HTMLDivElement | null = null;
  let viewer: MapillaryViewer | null = null;
  let viewerInitFailed = false;
  let fallbackThumbUrl: string | null = null;
  let loadingImage = false;
  let loadedImageId = "";
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let metaAbort: AbortController | null = null;

  // Stock panorama interactive drag state
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginCX = 0.5;
  let dragOriginCY = 0.5;

  $: stockLoc =
    spot?.provider === "stock"
      ? stockLocations.find((l) => l.id === spot?.imageId) ?? null
      : null;

  $: stockStepIndex =
    stockLoc && typeof spot?.stepIndex === "number"
      ? Math.max(0, Math.min(stockLoc.steps.length - 1, spot.stepIndex))
      : 0;

  $: activeStockStep = stockLoc ? stockLoc.steps[stockStepIndex] ?? stockLoc.steps[0] : null;

  interface ScenePalette {
    skyTop: string;
    skyBottom: string;
    horizon: string;
    ground: string;
    accent: string;
    accent2: string;
    road: string;
  }

  const SCENE_PALETTES: Record<StockSceneKind, ScenePalette> = {
    neon_crossing: {
      skyTop: "#090d24",
      skyBottom: "#2a124c",
      horizon: "#f43f5e",
      ground: "#181825",
      accent: "#38bdf8",
      accent2: "#f472b6",
      road: "#27273a",
    },
    desert_highway: {
      skyTop: "#1d4ed8",
      skyBottom: "#fbbf24",
      horizon: "#ea580c",
      ground: "#b45309",
      accent: "#fef08a",
      accent2: "#22c55e",
      road: "#374151",
    },
    alpine_lake: {
      skyTop: "#0369a1",
      skyBottom: "#bae6fd",
      horizon: "#e0f2fe",
      ground: "#0d9488",
      accent: "#f8fafc",
      accent2: "#ef4444",
      road: "#115e59",
    },
    canal_bridge: {
      skyTop: "#2563eb",
      skyBottom: "#fed7aa",
      horizon: "#f97316",
      ground: "#0f766e",
      accent: "#fef3c7",
      accent2: "#fb7185",
      road: "#134e4a",
    },
    suburban_sign: {
      skyTop: "#475569",
      skyBottom: "#cbd5e1",
      horizon: "#94a3b8",
      ground: "#365314",
      accent: "#15803d",
      accent2: "#f8fafc",
      road: "#334155",
    },
    ancient_ruins: {
      skyTop: "#0284c7",
      skyBottom: "#fde68a",
      horizon: "#f59e0b",
      ground: "#d97706",
      accent: "#b45309",
      accent2: "#fef3c7",
      road: "#92400e",
    },
    harbor_sails: {
      skyTop: "#1d4ed8",
      skyBottom: "#7dd3fc",
      horizon: "#fde68a",
      ground: "#0369a1",
      accent: "#f8fafc",
      accent2: "#f59e0b",
      road: "#075985",
    },
    cliff_village: {
      skyTop: "#1e40af",
      skyBottom: "#93c5fd",
      horizon: "#e0f2fe",
      ground: "#1d4ed8",
      accent: "#ffffff",
      accent2: "#3b82f6",
      road: "#e2e8f0",
    },
    foggy_loch: {
      skyTop: "#1e293b",
      skyBottom: "#94a3b8",
      horizon: "#cbd5e1",
      ground: "#0f172a",
      accent: "#64748b",
      accent2: "#14b8a6",
      road: "#1e293b",
    },
    jungle_ruins: {
      skyTop: "#065f46",
      skyBottom: "#a7f3d0",
      horizon: "#d1fae5",
      ground: "#14532d",
      accent: "#78716c",
      accent2: "#4ade80",
      road: "#57534e",
    },
    glacier_road: {
      skyTop: "#0f172a",
      skyBottom: "#64748b",
      horizon: "#94a3b8",
      ground: "#18181b",
      accent: "#e2e8f0",
      accent2: "#ef4444",
      road: "#27272a",
    },
    boardwalk_pier: {
      skyTop: "#7c2d12",
      skyBottom: "#fb923c",
      horizon: "#fde047",
      ground: "#0c4a6e",
      accent: "#f43f5e",
      accent2: "#fef08a",
      road: "#78350f",
    },
    red_rock_canyon: {
      skyTop: "#1e3a8a",
      skyBottom: "#fdba74",
      horizon: "#ea580c",
      ground: "#9a3412",
      accent: "#c2410c",
      accent2: "#fde047",
      road: "#292524",
    },
    cobbled_alley: {
      skyTop: "#1e1b4b",
      skyBottom: "#4c1d95",
      horizon: "#f59e0b",
      ground: "#292524",
      accent: "#fbbf24",
      accent2: "#ec4899",
      road: "#44403c",
    },
    abandoned_plaza: {
      skyTop: "#334155",
      skyBottom: "#94a3b8",
      horizon: "#cbd5e1",
      ground: "#3f3f46",
      accent: "#eab308",
      accent2: "#4d7c0f",
      road: "#52525b",
    },
    lighthouse_point: {
      skyTop: "#0f172a",
      skyBottom: "#38bdf8",
      horizon: "#e0f2fe",
      ground: "#475569",
      accent: "#ef4444",
      accent2: "#ffffff",
      road: "#334155",
    },
  };

  $: palette = stockLoc ? SCENE_PALETTES[stockLoc.scene] : SCENE_PALETTES.suburban_sign;

  function scheduleViewChange(movedImage: boolean): void {
    if (!viewer || !interactive || !spot || spot.provider !== "mapillary") return;
    if (emitTimer) clearTimeout(emitTimer);
    emitTimer = setTimeout(async () => {
      if (!viewer || !spot) return;
      try {
        const [img, center, zoom] = await Promise.all([
          viewer.getImage(),
          viewer.getCenter(),
          viewer.getZoom(),
        ]);
        if (!img) return;
        const lat = img.lngLat?.lat ?? spot.lat;
        const lng = img.lngLat?.lng ?? spot.lng;
        loadedImageId = img.id;
        dispatch("viewchange", {
          imageId: img.id,
          lat,
          lng,
          centerX: Math.max(0, Math.min(1, center?.[0] ?? 0.5)),
          centerY: Math.max(0, Math.min(1, center?.[1] ?? 0.5)),
          zoom: Math.max(0, Math.min(3, zoom ?? 0)),
          movedImage,
        });
      } catch {
        // Ignore transient reads while viewer is transitioning
      }
    }, movedImage ? 120 : 220);
  }

  async function ensureMapillaryViewer(): Promise<boolean> {
    if (viewer) return true;
    if (viewerInitFailed || !mlyContainer || !mapillaryToken) return false;

    // WebGL probe before creating Three.js/Mapillary viewer
    let hasWebGL = false;
    try {
      const c = document.createElement("canvas");
      hasWebGL = Boolean(c.getContext("webgl2") || c.getContext("webgl"));
    } catch {
      hasWebGL = false;
    }
    if (!hasWebGL) {
      viewerInitFailed = true;
      return false;
    }

    try {
      const [mly] = await Promise.all([
        import("mapillary-js"),
        import("mapillary-js/dist/mapillary.css"),
      ]);
      if (!mlyContainer) return false;

      const v = new mly.Viewer({
        container: mlyContainer,
        accessToken: mapillaryToken,
        component: {
          cover: false,
          attribution: true,
          sequence: interactive,
          direction: interactive,
          zoom: interactive,
          bearing: interactive,
          pointer: interactive,
          keyboard: false,
        },
      });
      viewer = v;

      if (interactive) {
        v.on("image", () => scheduleViewChange(true));
        v.on("pov", () => scheduleViewChange(false));
      }
      return true;
    } catch {
      viewerInitFailed = true;
      return false;
    }
  }

  async function loadMapillarySpot(target: StreetSpot): Promise<void> {
    if (!mapillaryToken) return;
    loadingImage = true;
    fallbackThumbUrl = null;

    const ready = await ensureMapillaryViewer();
    if (ready && viewer) {
      try {
        if (loadedImageId !== target.imageId) {
          await viewer.moveTo(target.imageId);
          loadedImageId = target.imageId;
        }
        if (!interactive) {
          viewer.setCenter([target.centerX, target.centerY]);
          viewer.setZoom(target.zoom);
        }
        loadingImage = false;
        return;
      } catch {
        // Fall through to static Mapillary thumbnail fallback
      }
    }

    metaAbort?.abort();
    metaAbort = new AbortController();
    const meta = await fetchMapillaryImageMeta(target.imageId, mapillaryToken, metaAbort.signal);
    fallbackThumbUrl = meta.thumbUrl;
    loadingImage = false;
  }

  // Stock panorama interaction helpers
  function onStockPointerDown(e: PointerEvent): void {
    if (!interactive || !spot || spot.provider !== "stock") return;
    dragging = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragOriginCX = spot.centerX;
    dragOriginCY = spot.centerY;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onStockPointerMove(e: PointerEvent): void {
    if (!dragging || !interactive || !spot || spot.provider !== "stock") return;
    const dx = (e.clientX - dragStartX) / 280;
    const dy = (e.clientY - dragStartY) / 240;
    const nextCX = Math.max(0.15, Math.min(0.85, dragOriginCX - dx));
    const nextCY = Math.max(0.25, Math.min(0.75, dragOriginCY - dy));
    dispatch("viewchange", {
      imageId: spot.imageId,
      lat: spot.lat,
      lng: spot.lng,
      centerX: Math.round(nextCX * 1000) / 1000,
      centerY: Math.round(nextCY * 1000) / 1000,
      zoom: spot.zoom,
      stepIndex: stockStepIndex,
      movedImage: false,
    });
  }

  function onStockPointerUp(): void {
    dragging = false;
  }

  function stepStockStreet(delta: number): void {
    if (!interactive || !spot || !stockLoc) return;
    const nextStep = (stockStepIndex + delta + stockLoc.steps.length) % stockLoc.steps.length;
    dispatch("viewchange", {
      imageId: spot.imageId,
      lat: spot.lat,
      lng: spot.lng,
      centerX: spot.centerX,
      centerY: spot.centerY,
      zoom: spot.zoom,
      stepIndex: nextStep,
      movedImage: false,
    });
  }

  function adjustStockZoom(delta: number): void {
    if (!interactive || !spot) return;
    const nextZoom = Math.max(0, Math.min(2, Math.round((spot.zoom + delta) * 10) / 10));
    dispatch("viewchange", {
      imageId: spot.imageId,
      lat: spot.lat,
      lng: spot.lng,
      centerX: spot.centerX,
      centerY: spot.centerY,
      zoom: nextZoom,
      stepIndex: stockStepIndex,
      movedImage: false,
    });
  }

  $: stockPanTransform = (() => {
    if (!spot || spot.provider !== "stock") return "";
    const stepOffset = (activeStockStep?.headingOffset ?? 0) * 0.14;
    const panX = (0.5 - spot.centerX) * 42 + stepOffset;
    const panY = (0.5 - spot.centerY) * 24;
    const scale = 1.15 + Math.max(0, Math.min(2, spot.zoom)) * 0.25;
    return `translate(${panX.toFixed(2)}%, ${panY.toFixed(2)}%) scale(${scale.toFixed(3)})`;
  })();

  let lastSpotKey = "";
  $: if (spot && spot.provider === "mapillary" && mapillaryToken) {
    const key = interactive
      ? spot.imageId
      : `${spot.imageId}:${spot.centerX}:${spot.centerY}:${spot.zoom}`;
    if (key !== lastSpotKey) {
      lastSpotKey = key;
      void loadMapillarySpot(spot);
    }
  }

  onMount(() => {
    if (spot && spot.provider === "mapillary" && mapillaryToken) {
      lastSpotKey = interactive
        ? spot.imageId
        : `${spot.imageId}:${spot.centerX}:${spot.centerY}:${spot.zoom}`;
      void loadMapillarySpot(spot);
    }
  });

  onDestroy(() => {
    if (emitTimer) clearTimeout(emitTimer);
    metaAbort?.abort();
    if (viewer) {
      try {
        viewer.remove();
      } catch {
        // Ignore cleanup errors during unmount
      }
      viewer = null;
    }
  });
</script>

<div
  class="sm-viewer-root relative w-full h-full overflow-hidden rounded-xl bg-[#090f1a]"
  data-allow-pinch={interactive ? "true" : undefined}
  data-testid="sm-street-viewer"
>
  {#if !spot}
    <div class="w-full h-full flex flex-col items-center justify-center text-white/60 gap-2 p-4 text-center">
      <div class="text-sm font-semibold">Tap a road on the map to drop into Street View</div>
    </div>
  {:else if spot.provider === "mapillary"}
    <div
      bind:this={mlyContainer}
      class="w-full h-full"
      class:pointer-events-none={!interactive}
      class:hidden={viewerInitFailed && Boolean(fallbackThumbUrl)}
    ></div>

    {#if fallbackThumbUrl}
      <img
        src={fallbackThumbUrl}
        alt={spot.placeLabel}
        class="w-full h-full object-cover"
      />
    {/if}

    {#if loadingImage}
      <div class="absolute inset-0 flex items-center justify-center bg-black/50 backdrop-blur-xs pointer-events-none">
        <div class="flex items-center gap-2 px-3 py-1.5 rounded-full bg-black/75 text-white text-xs font-semibold">
          <span class="spinner !w-4 !h-4"></span>
          <span>Loading street view…</span>
        </div>
      </div>
    {/if}
  {:else}
    <!-- Illustrated Interactive Stock Street View Panorama -->
    <div
      class="relative w-full h-full overflow-hidden select-none"
      class:cursor-grab={interactive && !dragging}
      class:cursor-grabbing={interactive && dragging}
      role="region"
      aria-label="Street view preview of {spot.placeLabel}"
      on:pointerdown={onStockPointerDown}
      on:pointermove={onStockPointerMove}
      on:pointerup={onStockPointerUp}
      on:pointercancel={onStockPointerUp}
    >
      <div
        class="w-full h-full transition-transform duration-150 ease-out"
        style="transform: {stockPanTransform}; transform-origin: center center;"
      >
        <svg viewBox="0 0 800 450" preserveAspectRatio="xMidYMid slice" class="w-full h-full block">
          <defs>
            <linearGradient id="sm-sky-{spot.imageId}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color={palette.skyTop} />
              <stop offset="70%" stop-color={palette.skyBottom} />
              <stop offset="100%" stop-color={palette.horizon} />
            </linearGradient>
            <linearGradient id="sm-ground-{spot.imageId}" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color={palette.ground} />
              <stop offset="100%" stop-color="#0a0f18" />
            </linearGradient>
          </defs>

          <!-- Sky -->
          <rect width="800" height="260" fill="url(#sm-sky-{spot.imageId})" />
          <!-- Sun / Moon / Glow -->
          <circle cx={220 + stockStepIndex * 180} cy="115" r="46" fill={palette.accent} fill-opacity="0.22" />
          <circle cx={220 + stockStepIndex * 180} cy="115" r="24" fill={palette.accent} fill-opacity="0.7" />

          <!-- Scene-specific horizon landmarks -->
          {#if stockLoc?.scene === "neon_crossing"}
            <!-- City towers + glowing billboards -->
            <rect x="40" y="75" width="110" height="190" fill="#13152a" />
            <rect x="165" y="45" width="120" height="220" fill="#1b1e3a" />
            <rect x="520" y="55" width="115" height="210" fill="#181b35" />
            <rect x="650" y="85" width="110" height="180" fill="#111326" />
            <rect x="180" y="70" width="90" height="44" rx="4" fill={palette.accent} fill-opacity="0.85" />
            <rect x="535" y="80" width="85" height="52" rx="4" fill={palette.accent2} fill-opacity="0.85" />
            <rect x="58" y="105" width="74" height="36" rx="4" fill="#facc15" fill-opacity="0.82" />
          {:else if stockLoc?.scene === "ancient_ruins"}
            <!-- Great Pyramids silhouette -->
            <polygon points="110,258 290,100 470,258" fill="#d97706" />
            <polygon points="290,100 470,258 345,258" fill="#b45309" />
            <polygon points="410,258 560,132 710,258" fill="#f59e0b" />
            <polygon points="560,132 710,258 605,258" fill="#b45309" />
          {:else if stockLoc?.scene === "alpine_lake" || stockLoc?.scene === "glacier_road" || stockLoc?.scene === "jungle_ruins"}
            <!-- Jagged mountain peaks -->
            <polygon points="-20,260 150,95 310,260" fill="#334155" />
            <polygon points="150,95 215,165 110,165" fill="#f8fafc" fill-opacity="0.88" />
            <polygon points="210,260 410,70 610,260" fill="#1e293b" />
            <polygon points="410,70 485,155 350,155" fill="#f8fafc" fill-opacity="0.92" />
            <polygon points="480,260 660,110 830,260" fill="#334155" />
            <polygon points="660,110 715,165 615,165" fill="#f8fafc" fill-opacity="0.82" />
          {:else if stockLoc?.scene === "red_rock_canyon" || stockLoc?.scene === "desert_highway"}
            <!-- Flat-topped sandstone mesas -->
            <polygon points="75,260 110,145 215,145 245,260" fill="#9a3412" />
            <polygon points="320,260 345,120 420,120 445,260" fill="#c2410c" />
            <polygon points="525,260 560,150 695,150 735,260" fill="#9a3412" />
          {:else if stockLoc?.scene === "harbor_sails"}
            <!-- Opera house white ceramic sails -->
            <path d="M160 258 Q220 115 310 258 Z" fill="#f8fafc" />
            <path d="M270 258 Q350 95 455 258 Z" fill="#f1f5f9" />
            <path d="M415 258 Q480 140 565 258 Z" fill="#e2e8f0" />
            <path d="M510 258 Q610 150 740 258" fill="none" stroke="#64748b" stroke-width="6" />
          {:else if stockLoc?.scene === "lighthouse_point"}
            <!-- Coastal lighthouse tower -->
            <polygon points="365,258 380,105 420,105 435,258" fill="#ffffff" />
            <rect x="372" y="105" width="56" height="22" fill="#ef4444" />
            <polygon points="376,105 400,78 424,105" fill="#dc2626" />
            <circle cx="400" cy="116" r="10" fill="#fef08a" />
          {:else if stockLoc?.scene === "abandoned_plaza" || stockLoc?.scene === "boardwalk_pier"}
            <!-- Giant Ferris wheel silhouette -->
            <circle cx="460" cy="155" r="76" fill="none" stroke={palette.accent} stroke-width="5" />
            <circle cx="460" cy="155" r="52" fill="none" stroke={palette.accent} stroke-width="2" stroke-opacity="0.7" />
            <line x1="460" y1="155" x2="415" y2="262" stroke={palette.accent} stroke-width="6" />
            <line x1="460" y1="155" x2="505" y2="262" stroke={palette.accent} stroke-width="6" />
            {#each [0, 45, 90, 135, 180, 225, 270, 315] as deg}
              <line
                x1="460"
                y1="155"
                x2={460 + Math.cos((deg * Math.PI) / 180) * 76}
                y2={155 + Math.sin((deg * Math.PI) / 180) * 76}
                stroke={palette.accent}
                stroke-width="2"
              />
            {/each}
          {:else if stockLoc?.scene === "cliff_village" || stockLoc?.scene === "canal_bridge" || stockLoc?.scene === "cobbled_alley"}
            <!-- Clustered pastel buildings & domes -->
            <rect x="65" y="125" width="125" height="135" fill={palette.accent} fill-opacity="0.9" />
            <rect x="195" y="145" width="110" height="115" fill={palette.accent2} fill-opacity="0.85" />
            <path d="M210 145 A40 34 0 0 1 290 145 Z" fill="#2563eb" />
            <rect x="505" y="115" width="130" height="145" fill={palette.accent} fill-opacity="0.88" />
            <rect x="640" y="140" width="115" height="120" fill={palette.accent2} fill-opacity="0.82" />
          {:else}
            <!-- Rolling hills + evergreens + town road sign -->
            <path d="M0 260 Q180 175 400 230 T800 220 L800 260 Z" fill="#1e3a2f" />
            <rect x="545" y="170" width="128" height="46" rx="5" fill="#15803d" stroke="#ffffff" stroke-width="3" />
            <rect x="572" y="216" width="6" height="46" fill="#94a3b8" />
            <rect x="640" y="216" width="6" height="46" fill="#94a3b8" />
          {/if}

          <!-- Ground / Water -->
          <rect y="258" width="800" height="192" fill="url(#sm-ground-{spot.imageId})" />

          <!-- Perspective Street / Path / Canal -->
          <polygon points="340,258 460,258 670,450 130,450" fill={palette.road} />
          <line x1="400" y1="264" x2="400" y2="448" stroke="#facc15" stroke-width="5" stroke-dasharray="18 18" stroke-opacity="0.8" />
          <line x1="340" y1="258" x2="130" y2="450" stroke="#ffffff" stroke-opacity="0.28" stroke-width="3" />
          <line x1="460" y1="258" x2="670" y2="450" stroke="#ffffff" stroke-opacity="0.28" stroke-width="3" />
        </svg>
      </div>

      <!-- Viewpoint caption bar -->
      {#if activeStockStep && !compact}
        <div class="absolute bottom-3 left-3 right-3 flex items-end justify-between gap-2 pointer-events-none">
          <div class="px-3 py-2 rounded-lg bg-black/65 backdrop-blur-sm text-white max-w-[75%]">
            <div class="text-xs font-bold uppercase tracking-wider text-teal-300">{activeStockStep.label}</div>
            <div class="text-xs text-white/85 leading-snug">{activeStockStep.caption}</div>
          </div>

          {#if interactive}
            <div class="flex items-center gap-1.5 pointer-events-auto">
              <button
                type="button"
                data-testid="sm-walk-back"
                class="px-2.5 py-2 rounded-lg bg-black/75 text-white text-xs font-bold border border-white/20 active:scale-95"
                title="Walk back along street"
                on:click|stopPropagation={() => stepStockStreet(-1)}
              >
                ← Step
              </button>
              <button
                type="button"
                data-testid="sm-walk-forward"
                class="px-2.5 py-2 rounded-lg bg-teal-600/90 text-white text-xs font-bold border border-teal-300/40 active:scale-95"
                title="Walk forward along street"
                on:click|stopPropagation={() => stepStockStreet(1)}
              >
                Walk →
              </button>
            </div>
          {/if}
        </div>
      {/if}

      {#if interactive}
        <!-- Pan / Zoom controls for stock street view -->
        <div class="absolute top-2.5 right-2.5 flex items-center gap-1.5">
          <button
            type="button"
            class="w-9 h-9 rounded-lg bg-black/70 text-white font-bold text-base border border-white/20 active:scale-95"
            aria-label="Zoom out"
            on:click|stopPropagation={() => adjustStockZoom(-0.5)}
          >
            −
          </button>
          <button
            type="button"
            class="w-9 h-9 rounded-lg bg-black/70 text-white font-bold text-base border border-white/20 active:scale-95"
            aria-label="Zoom in"
            on:click|stopPropagation={() => adjustStockZoom(0.5)}
          >
            +
          </button>
        </div>
        <div class="absolute top-2.5 left-2.5 px-2.5 py-1 rounded-full bg-black/60 text-white/90 text-[11px] font-semibold pointer-events-none">
          Drag to look around • Walk to move
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .sm-viewer-root {
    touch-action: none;
  }
</style>
