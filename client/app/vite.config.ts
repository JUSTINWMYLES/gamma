import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { resolve } from "path";
import fs from "fs";
import type { Plugin } from "vite";

/**
 * §8.8 (mobile-app-design): `audio/` is ~90 MB of background music + SFX.
 * Vite only supports one publicDir, so this plugin serves extra static
 * directories for dev (middleware) and copies them into the build output.
 * `allow` (when given) filters which files are copied — without it, the whole
 * dir ships and the mobile binary balloons.
 *
 * Two build profiles (same source, one dist):
 *   • Web/TV build (default): ships every referenced track. The TV is a
 *     browser; ~90 MB of music is fine to stream from the web server.
 *   • Mobile build (VITE_MOBILE_BUILD=1): ships ONLY the SFX that actually
 *     plays on a phone. The 15 background tracks are viewer-only (musicManager
 *     returns null for any non-viewer role) and would be dead weight in every
 *     phone download. Keep whip_crack.wav — Western Standoff plays it on the
 *     player device at duel draws. This is set by mobile-release.yml and
 *     `make ios-build`; dev (`npm run dev`) always serves the full set.
 *
 * Keep REFERENCED_AUDIO in sync with the app: the 15 TRACK_CONFIG files in
 * src/lib/musicManager.ts, the SFX <audio>/new Audio() call sites, and the CC
 * BY license file (ATTRIBUTION.txt) that must ship with the music in builds
 * that include it. Adding an unused file here ships dead MB; adding a used one
 * without listing it breaks playback in production.
 */
const REFERENCED_AUDIO = new Set([
  // musicManager.ts TRACK_CONFIG (15 tracks — viewer-only)
  "cloud_dancer.mp3", "discovery_hit.mp3", "farting_around.mp3",
  "newer_wave.mp3", "zazie.mp3", "pixelland.mp3", "vivacity.mp3",
  "le_grand_chase.mp3", "thinking_music.mp3", "the_entertainer.mp3",
  "ouroboros.mp3", "two_finger_johnny.mp3", "pinball_spring_160.mp3",
  "hyperfun.mp3", "celebration.mp3",
  // SFX: SoundReplication targets (phone + TV), WesternStandoff player + TV, LowballMarketplaceTV + PaintMatchTV (viewer)
  "whoosh.flac", "whip_crack.wav", "disco_clap.wav", "men_shouting_hey.wav",
  // LowballMarketplaceTV: the SOLD! results sting (viewer only)
  "cash_register.mp3",
  // CC BY 4.0 attribution — required with the Kevin MacLeod tracks
  "ATTRIBUTION.txt",
]);

/** §8.8: audio that actually plays on a phone (Western Standoff draw; Sound Replication targets, played by the phones when there's no TV and on "Hear it"). */
const MOBILE_ONLY_AUDIO = new Set(["whip_crack.wav", "whoosh.flac", "disco_clap.wav", "men_shouting_hey.wav"]);

/**
 * LAUNCH-04: the app's version, sent to the server with every join so it can
 * turn away builds older than MIN_CLIENT_VERSION. One source of truth: this
 * package.json, which release-please bumps with every release (its version
 * equals the release tag, which is also what the store builds carry).
 */
const APP_VERSION: string = JSON.parse(fs.readFileSync(resolve(__dirname, "package.json"), "utf8")).version;

/** Build-profile switch: mobile release builds ship only phone-played SFX. */
const MOBILE_BUILD = process.env.VITE_MOBILE_BUILD === "1";
const AUDIO_ALLOWLIST = MOBILE_BUILD ? MOBILE_ONLY_AUDIO : REFERENCED_AUDIO;

function extraStaticDir(dir: string, allow?: (name: string) => boolean): Plugin {
  const absDir = resolve(__dirname, dir);
  return {
    name: "extra-static-dir",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url) return next();
        const filePath = resolve(absDir, req.url.slice(1).split("?")[0]);
        if (filePath.startsWith(absDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          res.setHeader("Content-Type", getMime(filePath));
          fs.createReadStream(filePath).pipe(res);
        } else {
          next();
        }
      });
    },
    async generateBundle() {
      // Copy extra static files into the build output
      if (!fs.existsSync(absDir)) return;
      for (const file of fs.readdirSync(absDir)) {
        if (allow && !allow(file)) continue; // §8.8: skip unreferenced assets
        const full = resolve(absDir, file);
        if (fs.statSync(full).isFile()) {
          this.emitFile({
            type: "asset",
            fileName: file,
            source: fs.readFileSync(full),
          });
        }
      }
    },
  };
}

/**
 * Workaround for vite-plugin-svelte <4 (svelte-plugin#1325): on cold starts the
 * virtual CSS module `Foo.svelte?svelte&type=style&lang.css` can be resolved by
 * an unversioned id before the compiled CSS is in the plugin cache. The load
 * then falls through to reading the raw `.svelte` file, which PostCSS chokes on
 * (`Unknown word` at the first `<script>` import). This post-load hook serves
 * empty CSS for those cache-missed virtual style modules instead of the raw
 * source. It never fires on cache hits — the svelte plugin's own `load` returns
 * the compiled CSS first.
 */
function svelteStyleCacheFallback(): Plugin {
  return {
    name: "svelte-virtual-style-cache-fallback",
    enforce: "post",
    load(id: string) {
      if (/[?&]svelte&type=style&lang\.css/.test(id)) {
        return { code: "" };
      }
    },
  };
}

function getMime(f: string): string {
  const ext = f.split(".").pop()?.toLowerCase();
  const map: Record<string, string> = {
    html: "text/html", css: "text/css", js: "application/javascript",
    json: "application/json", png: "image/png", svg: "image/svg+xml",
    mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg",
    glb: "model/gltf-binary",
    txt: "text/plain",
  };
  return map[ext ?? ""] ?? "application/octet-stream";
}

/**
 * Serve MapLibre GL JS's pre-bundled worker verbatim under `/assets/` with a
 * `.js` extension (not `.mjs`).
 *
 * Why not `?worker&url`? Vite 5 re-minifies the already-minified worker bundle,
 * breaking internal worker variables (`Error: e is not defined`).
 * Why not `?url` directly or a `blob:` URL? Raw `.mjs` fails under `nosniff` on
 * WebViews/proxies without a `.mjs` MIME mapping, and `blob:` module workers
 * can fail in WebKit / Capacitor `capacitor://localhost`.
 */
function maplibreWorkerAsset(): Plugin {
  const pkgPath = resolve(__dirname, "../../node_modules/maplibre-gl/package.json");
  const localPkgPath = resolve(__dirname, "node_modules/maplibre-gl/package.json");
  const resolvedPkg = fs.existsSync(pkgPath) ? pkgPath : localPkgPath;
  const version: string = JSON.parse(fs.readFileSync(resolvedPkg, "utf8")).version;
  const workerSrcPath = resolve(resolvedPkg, "../dist/maplibre-gl-worker.mjs");
  const publicPath = `/assets/maplibre-gl-worker-${version}.js`;
  const bundleFileName = `assets/maplibre-gl-worker-${version}.js`;

  return {
    name: "maplibre-worker-asset",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || req.url.split("?")[0] !== publicPath) return next();
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        fs.createReadStream(workerSrcPath).pipe(res);
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: bundleFileName,
        source: fs.readFileSync(workerSrcPath),
      });
    },
  };
}

// Unified client Vite config — serves both viewer and player roles from one port
export default defineConfig({
  root: ".",
  publicDir: "public",
  plugins: [
    // Preprocessing comes from svelte.config.js (shared with svelte-check).
    svelte(),
    extraStaticDir("../../audio", (name) => AUDIO_ALLOWLIST.has(name)),
    extraStaticDir("../../models"),
    maplibreWorkerAsset(),
    svelteStyleCacheFallback(),
  ],
  server: {
    port: 5173,
    host: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // 2.12: split three.js (~1.2 MB) into its own chunk so it can be
        // loaded lazily and cached separately from the app code. Combined with
        // the dynamic `import("three")` in the 3D components, a phone that
        // never plays Western Standoff / Medical Story / Shave-the-Yak never
        // downloads it.
        //
        // colyseus.js is deliberately NOT split into its own chunk: its CJS
        // deps (httpie/xhr etc.) land in "vendor", and Rollup then routes the
        // `require$$1` interop binding across the colyseus↔vendor boundary in
        // both directions — a circular chunk dependency that throws
        // `Cannot access 'require$$1' before initialization` on load. Keeping
        // colyseus in the shared vendor chunk (it is eagerly imported anyway,
        // so splitting gains nothing) avoids the cycle entirely.
        manualChunks(id) {
          if (id.includes("node_modules/three") || id.includes("node_modules/@react-three")) {
            return "three";
          }
          if (id.includes("node_modules/maplibre-gl")) {
            return "maplibre";
          }
          if (id.includes("node_modules/mapillary-js")) {
            return "mapillary";
          }
          if (id.includes("node_modules")) {
            return "vendor";
          }
        },
      },
    },
  },
  define: {
    // Only inject __SERVER_URL__ when explicitly set via env var.
    // In dev mode this is left undefined so colyseusClient.ts auto-derives
    // the URL from window.location.hostname — enabling LAN phone access.
    __SERVER_URL__: process.env.VITE_SERVER_URL
      ? JSON.stringify(process.env.VITE_SERVER_URL)
      : "undefined",
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
});
