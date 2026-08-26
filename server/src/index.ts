/**
 * server/src/index.ts
 *
 * Entry point for the Gamma game server.
 * Sets up Express HTTP (health + static monitoring endpoint) and
 * attaches the Colyseus WebSocket transport on the same port.
 *
 * OpenTelemetry is initialised before any other server setup so that
 * all spans/metrics are captured from the start.
 *
 * Port defaults to 2567 (standard Colyseus port).
 * Override with the PORT environment variable.
 */

// Load the repo-root `.env` (documented: `cp .env.example .env` then `make dev`).
// The npm-workspace script runs with cwd=server/, so the default dotenv/config
// path would look for server/.env — a file the docs never create. Resolving
// from __dirname keeps the same file in dev (ts-node, src/) and compiled
// (dist/) runs. dotenv never overrides an already-set env var, so real
// cloud/k8s environment injection still wins.
import dotenv from "dotenv";
import { resolve } from "path";
dotenv.config({ path: resolve(__dirname, "../../.env") });

import { initTelemetry, shutdownTelemetry } from "./telemetry";
import express from "express";
import cors from "cors";
import { createServer } from "http";
import { Server, matchMaker } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { RedisPresence } from "@colyseus/redis-presence";
import { RedisDriver } from "@colyseus/redis-driver";
import { appendFile } from "fs";
import { GammaRoom } from "./rooms/GammaRoom";
import { isOriginAllowed, getAllowedOrigins } from "./config";

// TEMPORARY: on-device tap diagnostic log. The iOS/Google-app client POSTs raw
// touch/tap events here via navigator.sendBeacon (a fresh HTTP request, NOT the
// Colyseus WebSocket that GSA drops), so we can see the exact point a tap breaks
// on a physical device without the user reading on-screen counters. Stripped
// once the issue is confirmed fixed. See client/app/src/lib/browserEnv.ts.
const diagLogPath = resolve(__dirname, "../../diag-tap.log");
import { fetchTTSArtifact, isTTSEnabled } from "./games/registry-45-news-broadcast/ttsApiClient";
import {
  fetchAudioOverlayClip,
  isAudioOverlayObjectStoreEnabled,
  sanitizeAudioOverlayClipId,
  startAudioOverlaySweep,
} from "./utils/audioOverlayObjectStore";

const PORT = Number(process.env.PORT ?? 2567);
const TTS_JOB_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,127})$/;

/**
 * Fail-closed CORS middleware (D19). Delegates the origin decision to
 * `isOriginAllowed` so HTTP and WebSocket share one policy:
 * non-browser requests (no Origin header) and — when ALLOWED_ORIGINS is
 * unset — same-origin requests pass; arbitrary origins are never reflected.
 */
function corsMiddleware(): express.RequestHandler {
  return (req, res, next) => {
    cors({
      origin: (origin, cb) => cb(null, isOriginAllowed(origin, req.headers.host)),
    })(req, res, next);
  };
}

function sanitizeTTSJobId(value: string): string | null {
  const trimmed = value.trim();
  return TTS_JOB_ID_PATTERN.test(trimmed) ? trimmed : null;
}

async function main() {
  // Initialise OpenTelemetry before setting up the server
  await initTelemetry();

  // ── HTTP layer ──────────────────────────────────────────────────────────────
  const app = express();
  app.use(corsMiddleware());
  app.use(express.json());

  /** Health probe used by Docker Compose and Kubernetes liveness checks. */
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", ts: Date.now() });
  });

  // TEMPORARY on-device tap diagnostic sink (see diagLogPath above). The iOS
  // client POSTs raw touch/tap events here via navigator.sendBeacon so we can
  // see the exact point a tap breaks on a physical device. If this log stays
  // empty after the user reloads their phone, the fresh code never loaded
  // (stale client cache) — the single most useful signal. Stripped once fixed.
  //
  // HIGH fix: the endpoint is now gated behind ENABLE_DIAG (default off) so it
  // never runs in production, caps the body at 4 KB (abort + destroy the socket
  // past that so an uncapped multi-GB body can't exhaust the heap), and appends
  // asynchronously so a flood cannot stall the event loop.
  const diagEnabled =
    process.env.ENABLE_DIAG === "1" || process.env.ENABLE_DIAG === "true";
  if (diagEnabled) {
    const DIAG_MAX_BODY_BYTES = 4 * 1024;
    app.post("/__diag", (req, res) => {
      // Read the raw body ourselves: the client beacons the JSON as `text/plain`
      // (a CORS-simple request — sendBeacon with application/json triggers a
      // preflight that iOS Safari silently drops cross-origin), so the global
      // express.json() middleware doesn't parse it and req.body is empty. This
      // async reader handles text/plain AND application/json identically.
      void (async () => {
        try {
          let raw = "";
          for await (const chunk of req) {
            raw += chunk;
            if (raw.length > DIAG_MAX_BODY_BYTES) {
              res.destroy();
              return;
            }
          }
          let parsed: Record<string, unknown> = {};
          if (raw) {
            try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { /* keep {} */ }
          } else if (req.body && typeof req.body === "object") {
            // Application/json was already consumed+parsed by express.json().
            parsed = req.body as Record<string, unknown>;
          }
          // Async append so a flood cannot block the event loop.
          await new Promise<void>((resolve) => {
            appendFile(diagLogPath, JSON.stringify({ t: Date.now(), ...parsed }) + "\n", () => resolve());
          });
        } catch {
          /* diagnostic only — never fail the request */
        }
      })().finally(() => {
        if (!res.destroyed && !res.writableEnded) res.status(204).end();
      });
    });
    app.get("/__diag", (_req, res) => {
      res.type("text/plain").send("diag sink ready\n");
    });
  }

  const handleAudioOverlayClipProxy: express.RequestHandler = async (req, res) => {
    const clipId = sanitizeAudioOverlayClipId(req.params.clipId ?? "");
    if (!clipId) {
      res.status(400).json({ error: "invalid clipId" });
      return;
    }

    if (!isAudioOverlayObjectStoreEnabled()) {
      res.status(404).json({ error: "Audio Overlay object store is not enabled" });
      return;
    }

    const clip = await fetchAudioOverlayClip(clipId);
    if (!clip) {
      res.status(502).json({ error: "Failed to reach audio clip storage" });
      return;
    }

    if (!clip.ok) {
      res.status(clip.status).json({ error: clip.error });
      return;
    }

    res.setHeader("Content-Type", clip.contentType);
    res.setHeader("Content-Length", clip.bytes.byteLength.toString());
    res.setHeader("Cache-Control", clip.cacheControl ?? "private, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).send(clip.bytes);
  };

  const handleTTSAudioProxy: express.RequestHandler = async (req, res) => {
    const jobId = sanitizeTTSJobId(req.params.jobId ?? "");
    if (!jobId) {
      res.status(400).json({ error: "invalid jobId" });
      return;
    }

    if (!isTTSEnabled()) {
      res.status(503).json({ error: "TTS is not enabled" });
      return;
    }

    const artifact = await fetchTTSArtifact(jobId);
    if (!artifact) {
      res.status(502).json({ error: "Failed to reach TTS artifact service" });
      return;
    }

    if (!artifact.ok) {
      res.status(artifact.status).json({ error: artifact.error });
      return;
    }

    res.setHeader("Content-Type", artifact.contentType);
    res.setHeader("Content-Length", artifact.bytes.byteLength.toString());
    res.setHeader("Cache-Control", artifact.cacheControl ?? "private, max-age=30");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).send(artifact.bytes);
  };

  app.get([
    "/api/audio-overlay/clips/:clipId",
    "/ws/api/audio-overlay/clips/:clipId",
  ], handleAudioOverlayClipProxy);
  app.get(["/api/tts/audio/:jobId", "/ws/api/tts/audio/:jobId"], handleTTSAudioProxy);

  const httpServer = createServer(app);

  // ── Colyseus WebSocket layer ────────────────────────────────────────────────
  const stateBackend = process.env.STATE_BACKEND ?? "memory";
  const redisURL = process.env.REDIS_URL;

  const serverOpts: ConstructorParameters<typeof Server>[0] = {
    transport: new WebSocketTransport({
      server: httpServer,
      maxPayload: 4 * 1024 * 1024, // 4 MB – accommodates large game state payloads
      // §7.4: mobile tolerance. Defaults are pingInterval 3000ms / pingMaxRetries
      // 2 → a backgrounded iOS app (pongs suspended) is dropped in ~6–9s. Raising
      // both gives the app time to survive screen-lock / brief backgrounding
      // without spurious drops; RECONNECT_GRACE_MS (30s) still covers reconnect.
      pingInterval: 12_000,
      pingMaxRetries: 4,
    }),
  };

  if (stateBackend === "redis" && redisURL) {
    console.log(`[gamma] using Redis backend: ${redisURL}`);
    serverOpts.presence = new RedisPresence(redisURL);
    serverOpts.driver = new RedisDriver(redisURL);
  } else {
    console.log("[gamma] using in-memory backend (no Redis)");
  }

  const gameServer = new Server(serverOpts);

  /** Register all Colyseus rooms. Game plugins are loaded inside GammaRoom. */
  gameServer.define("gamma_room", GammaRoom);

  // §7.3: Colyseus core intercepts /matchmake/* before Express middleware and
  // its default handler reflects ANY origin. Override the controller so the
  // whole HTTP+WS surface shares the same fail-closed origin policy (D19).
  matchMaker.controller.getCorsHeaders = (req) => {
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, req.headers.host)) {
      // Fail closed: no CORS headers → the browser blocks the response.
      return {} as { [header: string]: string };
    }
    return {
      "Access-Control-Allow-Origin": origin ?? "*",
      "Access-Control-Allow-Credentials": "true",
    };
  };

  // ── Boot ───────────────────────────────────────────────────────────────────
  let sweep: ReturnType<typeof startAudioOverlaySweep> = null;
  httpServer.listen(PORT, () => {
    console.log(`[gamma] server listening on http://localhost:${PORT}`);
    console.log(`[gamma] WebSocket endpoint  ws://localhost:${PORT}`);
    const allowedOrigins = getAllowedOrigins();
    console.log(
      `[gamma] CORS origin policy: ${allowedOrigins.length > 0 ? `allowlist (${allowedOrigins.length}) ${allowedOrigins.join(", ")}` : "fail-closed same-origin (ALLOWED_ORIGINS unset)"}`,
    );
    console.log(`[gamma] state backend: ${stateBackend}${stateBackend === "redis" && redisURL ? ` → ${redisURL}` : ""}`);
    console.log(`[gamma] KLIPY_API_KEY: ${process.env.KLIPY_API_KEY ? "configured" : "NOT SET — GIF search will not work"}`);
    // T14: scheduled sweep for crash-orphaned audio-overlay clips. Runs by
    // default whenever the object store is configured (the iOS mic permission
    // string promises 24h retention); set AUDIO_OVERLAY_SWEEP_ENABLED=0 to opt
    // out. The R2 lifecycle rule remains the authoritative backstop.
    sweep = startAudioOverlaySweep();
    if (sweep) {
      console.log("[gamma] audio-overlay clip sweep enabled");
    }
  });

  // ── Graceful shutdown (D23) ───────────────────────────────────────────────
  // One coordinated handler for SIGTERM (Kubernetes pod termination) and
  // SIGINT (Ctrl-C). Previously three independent handlers existed (here, the
  // sweep, and telemetry) and `gracefullyShutdown()` was neither awaited nor
  // followed by `process.exit`, so the port stayed bound until k8s killed the
  // pod. The drain is time-bounded so a stuck room cannot hang termination.
  const SHUTDOWN_TIMEOUT_MS = 10_000;
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[gamma] ${signal} received — shutting down gracefully`);
    void (async () => {
      sweep?.stop();
      try {
        await Promise.race([
          gameServer.gracefullyShutdown(),
          new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
        ]);
      } catch (err) {
        console.error("[gamma] error during game server shutdown:", err);
      }
      await shutdownTelemetry();
      process.exit(0);
    })();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[gamma] fatal startup error:", err);
  process.exit(1);
});
