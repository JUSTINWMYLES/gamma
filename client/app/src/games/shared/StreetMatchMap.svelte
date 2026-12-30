<script lang="ts">
  /**
   * StreetMatchMap.svelte — Reusable MapLibre GL JS 2D map component for Street Match.
   *
   * Modes:
   *  - "picker": Interactive worldwide map on phones. Draws Mapillary coverage
   *    lines/points (when `mapillaryToken` is set) or clickable stock-location
   *    markers (when running in no-key fallback mode).
   *  - "tv_fly_in": Fullscreen TV reveal map. Starts zoomed way out on the whole
   *    world and smoothly pans & zooms (`flyTo`) right onto `(pinLat, pinLng)`.
   *  - "tv_mini": Compact docked 2D map box on the side of the TV spotlight,
   *    showing the pin and surrounding neighborhood/city context.
   *
   * Gracefully falls back to an interactive SVG globe/map if WebGL is unavailable
   * (e.g. headless CI browsers) so the game remains 100% playable everywhere.
   */
  import { createEventDispatcher, onDestroy, onMount } from "svelte";
  import type { Map as MapLibreMap, Marker as MapLibreMarker } from "maplibre-gl";
  import {
    OPENFREEMAP_STYLE_URL,
    mapillaryCoverageTileUrl,
    type StockLocationItem,
  } from "./streetMatch";

  export let mode: "picker" | "tv_fly_in" | "tv_mini" = "picker";
  export let mapillaryToken: string | null = null;
  export let stockLocations: StockLocationItem[] = [];
  export let pinLat: number | null = null;
  export let pinLng: number | null = null;
  export let pinLabel = "";
  /** Increment/change this token to trigger a fresh zoomed-out → zoomed-in flyTo on TV. */
  export let flyTargetKey = "";
  export let flyDurationMs = 3200;

  const dispatch = createEventDispatcher<{
    pick: { lat: number; lng: number; stockLocation?: StockLocationItem };
  }>();

  let mapContainer: HTMLDivElement | null = null;
  let map: MapLibreMap | null = null;
  let maplibreMod: typeof import("maplibre-gl") | null = null;
  let activePinMarker: MapLibreMarker | null = null;
  let stockMarkers: MapLibreMarker[] = [];
  let webglFallback = false;
  let mapReady = false;
  let lastFlyKey = "";
  let fallbackZoomed = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let loadTimeout: ReturnType<typeof setTimeout> | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let destroyed = false;

  const MAP_LOAD_TIMEOUT_MS = 10_000;

  /** Public helper so parent search bar / quick-jump buttons can fly the map. */
  export function flyToLocation(lat: number, lng: number, zoom = 14): void {
    if (map && mapReady) {
      map.flyTo({ center: [lng, lat], zoom, speed: 1.6, curve: 1.35, essential: true });
    }
  }

  /** Public helper so parents can re-sync canvas size after unhiding the map tab. */
  export function resize(): void {
    if (map) {
      map.resize();
    }
  }

  function clearLoadTimeout(): void {
    if (loadTimeout) {
      clearTimeout(loadTimeout);
      loadTimeout = null;
    }
  }

  function activateFallback(): void {
    if (destroyed || webglFallback) return;
    clearLoadTimeout();
    resizeObserver?.disconnect();
    resizeObserver = null;
    activePinMarker?.remove();
    activePinMarker = null;
    for (const m of stockMarkers) m.remove();
    stockMarkers = [];
    try {
      map?.remove();
    } catch {
      // ignore teardown errors on a broken WebGL context
    }
    map = null;
    mapReady = false;
    webglFallback = true;
    runTvAnimation();
  }

  function probeWebGL2(): boolean {
    try {
      const testCanvas = document.createElement("canvas");
      const gl = testCanvas.getContext("webgl2");
      if (!gl) return false;
      // Release the probe context right away so mobile Safari/WebView doesn't
      // hit its per-page WebGL context cap across rounds.
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      return true;
    } catch {
      return false;
    }
  }

  function makePinElement(isStock = false, label = ""): HTMLDivElement {
    const el = document.createElement("div");
    el.className = isStock ? "sm-stock-pin" : "sm-active-pin";
    if (label) el.title = label;
    el.innerHTML = isStock
      ? `<span class="sm-pin-dot"></span>`
      : `<span class="sm-pin-pulse"></span><span class="sm-pin-head"></span>`;
    return el;
  }

  function syncActivePin(): void {
    if (!map || !maplibreMod) return;
    if (pinLat === null || pinLng === null || !Number.isFinite(pinLat) || !Number.isFinite(pinLng)) {
      activePinMarker?.remove();
      activePinMarker = null;
      return;
    }
    if (!activePinMarker) {
      activePinMarker = new maplibreMod.Marker({ element: makePinElement(false, pinLabel), anchor: "bottom" })
        .setLngLat([pinLng, pinLat])
        .addTo(map);
    } else {
      activePinMarker.setLngLat([pinLng, pinLat]);
    }
  }

  function syncStockMarkers(): void {
    for (const m of stockMarkers) m.remove();
    stockMarkers = [];
    if (!map || !maplibreMod || mode !== "picker" || mapillaryToken) return;

    for (const loc of stockLocations) {
      const el = makePinElement(true, loc.placeLabel);
      el.setAttribute("data-testid", "sm-stock-pin");
      el.setAttribute("data-stock-id", loc.id);
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        dispatch("pick", { lat: loc.lat, lng: loc.lng, stockLocation: loc });
      });
      const marker = new maplibreMod.Marker({ element: el, anchor: "center" })
        .setLngLat([loc.lng, loc.lat])
        .addTo(map);
      stockMarkers.push(marker);
    }
  }

  function addMapillaryCoverageLayer(): void {
    if (!map || !mapillaryToken || mode !== "picker") return;
    if (map.getSource("mapillary-coverage")) return;
    try {
      map.addSource("mapillary-coverage", {
        type: "vector",
        tiles: [mapillaryCoverageTileUrl(mapillaryToken)],
        minzoom: 6,
        maxzoom: 14,
      });
      map.addLayer({
        id: "mapillary-sequences",
        type: "line",
        source: "mapillary-coverage",
        "source-layer": "sequence",
        minzoom: 6,
        layout: {
          "line-cap": "round",
          "line-join": "round",
        },
        paint: {
          "line-color": "#10b981",
          "line-width": ["interpolate", ["linear"], ["zoom"], 6, 1.2, 12, 2.5, 16, 4.5],
          "line-opacity": 0.78,
        },
      });
      map.addLayer({
        id: "mapillary-images",
        type: "circle",
        source: "mapillary-coverage",
        "source-layer": "image",
        minzoom: 13,
        paint: {
          "circle-color": "#34d399",
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 13, 2.5, 16, 5.5],
          "circle-stroke-color": "#064e3b",
          "circle-stroke-width": 1.2,
        },
      });
    } catch {
      // Coverage overlay is best-effort; clicking the map still searches Mapillary images
    }
  }

  function runTvAnimation(): void {
    if (pinLat === null || pinLng === null) return;
    if (webglFallback) {
      if (mode === "tv_fly_in") {
        fallbackZoomed = false;
        if (fallbackTimer) clearTimeout(fallbackTimer);
        fallbackTimer = setTimeout(() => {
          fallbackZoomed = true;
        }, 120);
      } else {
        fallbackZoomed = true;
      }
      return;
    }

    if (!map || !mapReady) return;
    syncActivePin();

    if (mode === "tv_fly_in") {
      // Start way zoomed out on the globe, then smoothly pan & zoom in!
      const startLng = ((pinLng + 120) % 360) - 180;
      map.jumpTo({ center: [startLng, 18], zoom: 1.35, pitch: 0, bearing: 0 });
      requestAnimationFrame(() => {
        if (!map) return;
        map.flyTo({
          center: [pinLng!, pinLat!],
          zoom: 14.2,
          pitch: 28,
          duration: Math.max(1500, flyDurationMs),
          curve: 1.55,
          essential: true,
        });
      });
    } else if (mode === "tv_mini") {
      map.jumpTo({ center: [pinLng, pinLat], zoom: 12.2, pitch: 0, bearing: 0 });
    }
  }

  // Fallback equirectangular projection for non-WebGL environments
  function lngToPct(lng: number): number {
    return ((lng + 180) / 360) * 100;
  }
  function latToPct(lat: number): number {
    return ((90 - Math.max(-85, Math.min(85, lat))) / 180) * 100;
  }

  function handleFallbackSvgClick(e: MouseEvent): void {
    if (mode !== "picker") return;
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    const lng = x * 360 - 180;
    const lat = 90 - y * 180;
    dispatch("pick", { lat, lng });
  }

  onMount(async () => {
    if (!mapContainer) return;

    // MapLibre GL JS v6 requires WebGL 2. Probe and immediately release the
    // probe context so headless browsers and non-WebGL2 devices fall back cleanly.
    if (!probeWebGL2()) {
      activateFallback();
      return;
    }

    try {
      const [mod] = await Promise.all([
        import("maplibre-gl"),
        import("maplibre-gl/dist/maplibre-gl.css"),
      ]);
      if (destroyed || !mapContainer) return;
      // Served verbatim as a same-origin `.js` asset by `maplibreWorkerAsset()`
      // in vite.config.ts (avoids `.mjs` MIME blocks, Vite worker re-minification,
      // and WebKit/Capacitor `blob:` module-worker bugs).
      const workerVersion = typeof mod.getVersion === "function" ? mod.getVersion() : "";
      if (workerVersion) {
        mod.setWorkerUrl(new URL(`/assets/maplibre-gl-worker-${workerVersion}.js`, window.location.href).href);
      }
      maplibreMod = mod;

      const interactive = mode === "picker";
      const hasPin = pinLng !== null && pinLat !== null;
      const initialCenter: [number, number] =
        hasPin && mode === "tv_mini" ? [pinLng!, pinLat!] : [10, 20];
      const initialZoom =
        mode === "tv_mini" ? (hasPin ? 12.2 : 1.7) : mode === "tv_fly_in" ? 1.35 : 1.7;

      const instance = new mod.Map({
        container: mapContainer,
        style: OPENFREEMAP_STYLE_URL,
        center: initialCenter,
        zoom: initialZoom,
        interactive,
        attributionControl: mode !== "tv_mini" ? { compact: true } : false,
      });
      map = instance;

      if (typeof ResizeObserver !== "undefined") {
        resizeObserver = new ResizeObserver((entries) => {
          const rect = entries[0]?.contentRect;
          if (rect && rect.width > 0 && rect.height > 0 && map === instance) {
            instance.resize();
          }
        });
        resizeObserver.observe(mapContainer);
      }

      if (interactive) {
        instance.addControl(new mod.NavigationControl({ showCompass: false }), "bottom-right");
        instance.on("click", (ev) => {
          dispatch("pick", { lat: ev.lngLat.lat, lng: ev.lngLat.lng });
        });
      }

      loadTimeout = setTimeout(() => {
        if (!mapReady && !destroyed) {
          activateFallback();
        }
      }, MAP_LOAD_TIMEOUT_MS);

      instance.on("load", () => {
        if (destroyed || map !== instance) return;
        clearLoadTimeout();
        mapReady = true;
        instance.resize();
        addMapillaryCoverageLayer();
        syncStockMarkers();
        syncActivePin();
        if (mode !== "picker") {
          lastFlyKey = flyTargetKey;
          runTvAnimation();
        }
      });

      instance.on("error", (ev) => {
        if (destroyed || map !== instance) return;
        // Before the base map has loaded, a fatal worker/WebGL/style failure
        // would leave an empty dark box forever — fall back to the SVG world map.
        if (!mapReady) {
          const err = (ev as { error?: { message?: string; name?: string; url?: string } })?.error;
          const msg = `${err?.name ?? ""} ${err?.message ?? ""}`;
          if (
            err?.url === OPENFREEMAP_STYLE_URL ||
            /worker|webgl|gpu|context/i.test(msg)
          ) {
            activateFallback();
          }
        }
      });

      const canvas = instance.getCanvas();
      canvas?.addEventListener(
        "webglcontextlost",
        () => {
          if (!mapReady) activateFallback();
        },
        { once: true },
      );

      requestAnimationFrame(() => {
        if (!destroyed && map === instance) instance.resize();
      });
    } catch {
      activateFallback();
    }
  });

  onDestroy(() => {
    destroyed = true;
    clearLoadTimeout();
    if (fallbackTimer) clearTimeout(fallbackTimer);
    resizeObserver?.disconnect();
    resizeObserver = null;
    activePinMarker?.remove();
    for (const m of stockMarkers) m.remove();
    stockMarkers = [];
    map?.remove();
    map = null;
  });

  $: if (mapReady && (pinLat !== null || pinLng !== null)) {
    syncActivePin();
    if (mode === "tv_mini" && map && pinLat !== null && pinLng !== null) {
      map.jumpTo({ center: [pinLng, pinLat], zoom: 12.2 });
    }
  }

  $: if (mapReady && stockLocations) {
    syncStockMarkers();
  }

  $: if (mode === "tv_fly_in" && flyTargetKey && flyTargetKey !== lastFlyKey) {
    lastFlyKey = flyTargetKey;
    runTvAnimation();
  }

  $: fallbackTransform = (() => {
    if (pinLat === null || pinLng === null || !fallbackZoomed) {
      return "translate(0%, 0%) scale(1)";
    }
    const px = lngToPct(pinLng);
    const py = latToPct(pinLat);
    const scale = mode === "tv_mini" ? 4.2 : 5.5;
    return `translate(${(50 - px) * scale}%, ${(50 - py) * scale}%) scale(${scale})`;
  })();
</script>

<div
  class="sm-map-root relative w-full h-full overflow-hidden rounded-xl bg-[#0c1b2a]"
  data-allow-pinch={mode === "picker" ? "true" : undefined}
  data-testid="sm-map-{mode}"
>
  {#if webglFallback}
    <!-- Graceful non-WebGL interactive world map fallback -->
    <div class="relative w-full h-full overflow-hidden select-none">
      <div
        class="w-full h-full relative"
        style="transform: {fallbackTransform}; transform-origin: center center; transition: transform {mode === 'tv_fly_in' ? `${Math.max(1200, flyDurationMs)}ms cubic-bezier(0.22, 1, 0.36, 1)` : '300ms ease-out'};"
      >
        {#if mode === "picker"}
          <button
            type="button"
            aria-label="Pick location on world map"
            class="absolute inset-0 w-full h-full bg-transparent border-0 p-0 cursor-crosshair z-[5]"
            on:click={handleFallbackSvgClick}
          ></button>
        {/if}
        <svg viewBox="0 0 360 180" preserveAspectRatio="none" class="w-full h-full block">
          <defs>
            <linearGradient id="sm-ocean-bg" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#0b2239" />
              <stop offset="100%" stop-color="#0f3454" />
            </linearGradient>
          </defs>
          <rect width="360" height="180" fill="url(#sm-ocean-bg)" />
          <!-- Subtle lat/lng grid -->
          {#each [30, 60, 90, 120, 150] as gy}
            <line x1="0" y1={gy} x2="360" y2={gy} stroke="#38bdf8" stroke-opacity="0.12" stroke-width="0.4" />
          {/each}
          {#each [60, 120, 180, 240, 300] as gx}
            <line x1={gx} y1="0" x2={gx} y2="180" stroke="#38bdf8" stroke-opacity="0.12" stroke-width="0.4" />
          {/each}
          <!-- Stylized continents -->
          <path
            d="M22 36 L65 24 L110 34 L106 62 L85 74 L76 92 L62 84 L48 64 L32 54 Z"
            fill="#1f4d3f"
            stroke="#34d399"
            stroke-opacity="0.35"
            stroke-width="0.6"
          />
          <path
            d="M84 96 L108 100 L124 122 L114 156 L96 164 L88 134 L80 112 Z"
            fill="#1f4d3f"
            stroke="#34d399"
            stroke-opacity="0.35"
            stroke-width="0.6"
          />
          <path
            d="M164 34 L204 28 L214 54 L196 64 L168 62 Z"
            fill="#1f4d3f"
            stroke="#34d399"
            stroke-opacity="0.35"
            stroke-width="0.6"
          />
          <path
            d="M168 68 L206 72 L222 102 L206 144 L186 146 L176 112 L162 92 Z"
            fill="#1f4d3f"
            stroke="#34d399"
            stroke-opacity="0.35"
            stroke-width="0.6"
          />
          <path
            d="M210 26 L306 28 L322 58 L294 84 L264 90 L246 74 L218 68 Z"
            fill="#1f4d3f"
            stroke="#34d399"
            stroke-opacity="0.35"
            stroke-width="0.6"
          />
          <path
            d="M286 116 L326 114 L334 140 L310 148 L286 138 Z"
            fill="#1f4d3f"
            stroke="#34d399"
            stroke-opacity="0.35"
            stroke-width="0.6"
          />
        </svg>

        {#if mode === "picker" && !mapillaryToken}
          {#each stockLocations as loc (loc.id)}
            <button
              type="button"
              data-testid="sm-stock-pin"
              data-stock-id={loc.id}
              title={loc.placeLabel}
              class="sm-fallback-stock-dot"
              style="left: {lngToPct(loc.lng)}%; top: {latToPct(loc.lat)}%;"
              on:click|stopPropagation={() => dispatch("pick", { lat: loc.lat, lng: loc.lng, stockLocation: loc })}
            >
              <span class="sr-only">{loc.placeLabel}</span>
            </button>
          {/each}
        {/if}

        {#if pinLat !== null && pinLng !== null}
          <div
            class="sm-fallback-active-pin"
            style="left: {lngToPct(pinLng)}%; top: {latToPct(pinLat)}%;"
          >
            <span class="sm-pin-pulse"></span>
            <span class="sm-pin-head"></span>
          </div>
        {/if}
      </div>
    </div>
  {:else}
    <div bind:this={mapContainer} class="absolute inset-0 w-full h-full touch-none"></div>
    {#if !mapReady}
      <div class="absolute inset-0 flex items-center justify-center pointer-events-none">
        <div class="px-3 py-1.5 rounded-full bg-black/60 text-white/80 text-xs font-semibold flex items-center gap-2">
          <span class="spinner !w-3.5 !h-3.5" aria-hidden="true"></span>
          <span>Loading map…</span>
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .sm-map-root {
    touch-action: none;
  }

  :global(.sm-active-pin),
  .sm-fallback-active-pin {
    position: relative;
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }

  .sm-fallback-active-pin {
    position: absolute;
    transform: translate(-50%, -100%);
    z-index: 20;
  }

  :global(.sm-pin-pulse) {
    position: absolute;
    width: 26px;
    height: 26px;
    border-radius: 9999px;
    background: rgba(20, 184, 166, 0.45);
    animation: sm-pulse 1.6s ease-out infinite;
  }

  :global(.sm-pin-head) {
    position: relative;
    width: 14px;
    height: 14px;
    border-radius: 9999px;
    background: #14b8a6;
    border: 2.5px solid #ffffff;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.55);
  }

  :global(.sm-stock-pin) {
    width: 18px;
    height: 18px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  :global(.sm-pin-dot) {
    width: 12px;
    height: 12px;
    border-radius: 9999px;
    background: #fbbf24;
    border: 2px solid #1e1b4b;
    box-shadow: 0 1px 6px rgba(0, 0, 0, 0.55);
    transition: transform 0.15s ease;
  }

  :global(.sm-stock-pin:active .sm-pin-dot) {
    transform: scale(1.3);
  }

  .sm-fallback-stock-dot {
    position: absolute;
    transform: translate(-50%, -50%);
    width: 16px;
    height: 16px;
    border-radius: 9999px;
    background: #fbbf24;
    border: 2px solid #0f172a;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.5);
    cursor: pointer;
    z-index: 10;
  }

  @keyframes sm-pulse {
    0% {
      transform: scale(0.7);
      opacity: 0.9;
    }
    100% {
      transform: scale(2.1);
      opacity: 0;
    }
  }
</style>
