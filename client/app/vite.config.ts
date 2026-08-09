import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { resolve } from "path";
import fs from "fs";
import type { Plugin } from "vite";

/**
 * Serve an additional static directory alongside the main publicDir.
 * Vite only supports one publicDir, so this plugin adds a second one
 * for dev (middleware) and build (copy to outDir).
 */
function extraStaticDir(dir: string): Plugin {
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

// Unified client Vite config — serves both viewer and player roles from one port
export default defineConfig({
  root: ".",
  publicDir: "public",
  plugins: [
    svelte({
      preprocess: (await import("svelte-preprocess")).default(),
    }),
    extraStaticDir("../../audio"),
    extraStaticDir("../../models"),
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
  },
});
