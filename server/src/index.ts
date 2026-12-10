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

// Load .env files before anything else reads process.env (INF-31).
import "./loadEnv";

import { initTelemetry, shutdownTelemetry } from "./telemetry";
import express from "express";
import cors from "cors";
import { createServer } from "http";
import { Server, matchMaker } from "@colyseus/core";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { RedisPresence } from "@colyseus/redis-presence";
import { RedisDriver } from "@colyseus/redis-driver";
import { GammaRoom } from "./rooms/GammaRoom";
import {
  drainMaxSecondsFromEnv,
  drainRooms,
  markDraining,
  publicAddressFromEnv,
  selectProcessIdToCreateRoom,
} from "./drain";
import { isOriginAllowed, isProduction } from "./config";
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

/** SRV-04: never log credentials embedded in a connection URL. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username) url.username = "***";
    if (url.password) url.password = "***";
    return url.toString();
  } catch {
    return "<unparseable url>";
  }
}

const ROOM_CODE_PATTERN = /^[A-Z0-9]{4,8}$/;

function sanitizeTTSJobId(value: string): string | null {
  const trimmed = value.trim();
  return TTS_JOB_ID_PATTERN.test(trimmed) ? trimmed : null;
}

async function main() {
  // Initialise OpenTelemetry before setting up the server
  await initTelemetry();

  // ── HTTP layer ──────────────────────────────────────────────────────────────
  const app = express();
  app.disable("x-powered-by");
  app.use(corsMiddleware());

  /** Health probe used by Docker Compose and Kubernetes liveness checks. */
  app.get(["/health", "/ws/health"], (_req, res) => {
    res.json({ status: "ok", ts: Date.now() });
  });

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

  /**
   * SRV-06 / CLI-32: resolve a public room code to its roomId. Clients used
   * to download the full room listing (every live room code on the server)
   * and search it locally; the listing endpoint is now disabled and this
   * O(1) lookup is the only way to find a room — you must already know the
   * code.
   */
  const handleRoomLookup: express.RequestHandler = async (req, res) => {
    const code = String(req.params.code ?? "").trim().toUpperCase();
    res.setHeader("Cache-Control", "no-store");
    if (!ROOM_CODE_PATTERN.test(code)) {
      res.status(400).json({ error: "invalid room code" });
      return;
    }
    try {
      const roomId = await matchMaker.presence.get(GammaRoom.roomCodeKey(code));
      if (typeof roomId === "string" && roomId) {
        const [listing] = await matchMaker.query({ roomId });
        if (listing) {
          res.json({ roomId });
          return;
        }
      }
      res.status(404).json({ error: "room not found" });
    } catch (err) {
      console.error("[gamma] room lookup failed:", err);
      res.status(500).json({ error: "lookup failed" });
    }
  };
  app.get(["/api/rooms/:code", "/ws/api/rooms/:code"], handleRoomLookup);

  // Last-resort error handler for synchronous route errors. The async
  // handlers above never reject: every upstream read is wrapped (SRV-11).
  app.use(((err, _req, res, _next) => {
    console.error("[gamma] request failed:", err);
    if (!res.headersSent) res.status(500).json({ error: "internal error" });
  }) as express.ErrorRequestHandler);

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
    console.log(`[gamma] using Redis backend: ${redactUrl(redisURL)}`);
    serverOpts.presence = new RedisPresence(redisURL);
    serverOpts.driver = new RedisDriver(redisURL);
  } else if (stateBackend === "redis") {
    // SRV-25: asking for Redis without a URL used to fall back to memory
    // silently — in production that splits rooms across pods.
    const message = "[gamma] STATE_BACKEND=redis but REDIS_URL is empty";
    if (isProduction()) throw new Error(message);
    console.warn(`${message} — falling back to in-memory backend`);
  } else {
    console.log("[gamma] using in-memory backend (no Redis)");
  }

  // INF-10: multi-pod. Each pod advertises its own public address (per-pod
  // routing, e.g. gamma.example.com/ws/p/1), so a client always connects to
  // the pod hosting its room; new rooms go to the least-loaded pod that is
  // not draining.
  const publicAddress = publicAddressFromEnv();
  if (publicAddress) {
    serverOpts.publicAddress = publicAddress;
    console.log(`[gamma] public address: ${publicAddress}`);
  }
  serverOpts.selectProcessIdToCreateRoom = selectProcessIdToCreateRoom as NonNullable<
    typeof serverOpts.selectProcessIdToCreateRoom
  >;

  // SRV-09: Colyseus' own signal/uncaughtException handlers are disabled; this
  // file owns the whole shutdown sequence (see below).
  serverOpts.gracefullyShutdown = false;
  serverOpts.greet = false;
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
    if (!origin) return {} as { [header: string]: string };
    return {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      Vary: "Origin",
    };
  };
  // SRV-06: Colyseus merges DEFAULT_CORS_HEADERS under ours, and the default
  // carries `Access-Control-Allow-Origin: *` — which made the "no headers"
  // fail-closed branch above fall back to a wildcard. Remove it.
  delete (matchMaker.controller.DEFAULT_CORS_HEADERS as Record<string, string>)["Access-Control-Allow-Origin"];
  // SRV-06 / CLI-32: never publish the list of live rooms (and their codes).
  matchMaker.controller.getAvailableRooms = async () => [];

  // ── Boot ───────────────────────────────────────────────────────────────────
  // SRV-10: `gameServer.listen` (not `httpServer.listen`) so the matchmaker's
  // `accept()` runs — it registers this process, prunes dead rooms left in
  // Redis by a crashed pod, and makes discovery report the real port.
  await gameServer.listen(PORT);
  console.log(`[gamma] server listening on http://localhost:${PORT}`);
  console.log(`[gamma] WebSocket endpoint  ws://localhost:${PORT}`);
  console.log(`[gamma] KLIPY_API_KEY: ${process.env.KLIPY_API_KEY ? "configured" : "NOT SET — GIF search will not work"}`);
  // T14: opt-in scheduled sweep for crash-orphaned audio-overlay clips. Only
  // starts when AUDIO_OVERLAY_SWEEP_ENABLED is set; the R2 lifecycle rule is
  // the authoritative backstop.
  const sweep = startAudioOverlaySweep();
  if (sweep) {
    console.log("[gamma] audio-overlay clip sweep enabled");
  }

  // ── Graceful shutdown (D23) ───────────────────────────────────────────────
  // One coordinated handler for SIGTERM (Kubernetes pod termination) and
  // SIGINT (Ctrl-C). Previously three independent handlers existed (here, the
  // sweep, and telemetry) and `gracefullyShutdown()` was neither awaited nor
  // followed by `process.exit`, so the port stayed bound until k8s killed the
  // pod. The drain is time-bounded so a stuck room cannot hang termination.
  //
  // SRV-09: Colyseus used to register its own SIGTERM/uncaughtException
  // handlers as well; they raced this one ("already_shutting_down") and
  // exited before telemetry was flushed. They are disabled above
  // (`gracefullyShutdown: false`), so this is the only shutdown path.
  //
  // INF-10: SIGTERM first drains when GAMMA_DRAIN_MAX_SECONDS is set (the
  // operator sets it): rooms move to another server pod at their next lobby or
  // results screen (see drain.ts), and the process exits once it hosts none —
  // or at the limit. A second signal (or SIGINT) skips the rest of the drain.
  const SHUTDOWN_TIMEOUT_MS = 10_000;
  const DRAIN_MAX_SECONDS = drainMaxSecondsFromEnv();
  const drainAbort = new AbortController();
  let shuttingDown = false;
  const shutdown = (reason: string, exitCode = 0, opts: { drain?: boolean } = {}): void => {
    if (shuttingDown) {
      if (!drainAbort.signal.aborted) {
        console.log(`[gamma] ${reason} — skipping the rest of the drain`);
        drainAbort.abort();
      }
      return;
    }
    shuttingDown = true;
    const drain = opts.drain === true && DRAIN_MAX_SECONDS > 0;
    console.log(
      `[gamma] ${reason} — ${drain ? `draining (up to ${DRAIN_MAX_SECONDS}s), then ` : ""}shutting down gracefully`,
    );
    void (async () => {
      sweep?.stop();
      if (drain) {
        try {
          await markDraining(DRAIN_MAX_SECONDS);
          const { moved, remaining } = await drainRooms({ maxSeconds: DRAIN_MAX_SECONDS, signal: drainAbort.signal });
          console.log(`[gamma] drain done — ${moved} room(s) moved, ${remaining} left to close`);
        } catch (err) {
          console.error("[gamma] drain failed:", err);
        }
      }
      try {
        await Promise.race([
          gameServer.gracefullyShutdown(false),
          new Promise((resolve) => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS)),
        ]);
      } catch (err) {
        console.error("[gamma] error during game server shutdown:", err);
      }
      await shutdownTelemetry();
      process.exit(exitCode);
    })();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM received", 0, { drain: true }));
  process.on("SIGINT", () => shutdown("SIGINT received"));

  // SRV-01: a bug in one room (e.g. inside a game's own setTimeout, which the
  // room's onUncaughtException can't see) must not take down every other
  // room on the process. Log it and keep serving; only if errors keep
  // coming (a systemic fault) do we restart via a graceful shutdown.
  const crashWindow: number[] = [];
  process.on("uncaughtException", (err) => {
    console.error("[gamma] uncaught exception:", err);
    const now = Date.now();
    crashWindow.push(now);
    while (crashWindow.length && now - crashWindow[0] > 60_000) crashWindow.shift();
    if (crashWindow.length >= 20) shutdown("too many uncaught exceptions", 1);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[gamma] unhandled promise rejection:", reason);
  });
}

main().catch((err) => {
  console.error("[gamma] fatal startup error:", err);
  process.exit(1);
});
