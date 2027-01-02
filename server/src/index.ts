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
import { RedisDriver } from "@colyseus/redis-driver";
import { GammaRoom } from "./rooms/GammaRoom";
import {
  drainMaxSecondsFromEnv,
  drainRooms,
  markDraining,
  maxRoomsPerProcessFromEnv,
  publicAddressFromEnv,
  selectProcessIdToCreateRoom,
  stripPerPodPrefix,
} from "./drain";
import { isOriginAllowed, isProduction, WS_PING_INTERVAL_MS, WS_PING_MAX_RETRIES } from "./config";
import { GammaRedisPresence } from "./redisPresence";
import { clientAddressConfigFromEnv } from "./clientAddress";
import { clientConfigFromEnv } from "./clientVersion";
import { appCheckConfigFromEnv } from "./appCheck";
import { createLimiterFromEnv, installMatchmakeGuards, type MatchmakeGuardOptions } from "./matchmakeGuards";
import { turnstileConfigFromEnv } from "./turnstile";
import { SERVER_VERSION } from "./version";
import { ttsService } from "./tts";
import { handleTTSAudio } from "./tts/audioRoute";
import {
  fetchAudioOverlayClip,
  isAudioOverlayObjectStoreEnabled,
  sanitizeAudioOverlayClipId,
  startAudioOverlaySweep,
} from "./utils/audioOverlayObjectStore";

const PORT = Number(process.env.PORT ?? 2567);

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

/** One boot line per launch guard, so a misconfigured pod is easy to spot. */
function logLaunchGuards(guards: MatchmakeGuardOptions, webViewerOnly: boolean): void {
  const header = guards.addressConfig.header;
  console.log(`[gamma] client address: ${header ? `${header} from trusted proxies` : "socket address"}`);
  const limiter = guards.createLimiter;
  if (limiter) {
    console.log(
      `[gamma] room creation: ${limiter.config.limit} per address per ${limiter.config.windowSeconds}s`,
    );
    // Behind a proxy with no header every player shares the proxy's address,
    // so the whole service would share one allowance.
    if (!header && isProduction()) {
      console.warn("[gamma] ROOM_CREATE_PER_ADDRESS_LIMIT is set but CLIENT_IP_HEADER is not — behind a proxy every player counts as one address");
    }
  }
  const cap = maxRoomsPerProcessFromEnv();
  if (cap > 0) console.log(`[gamma] room cap: ${cap} per server process`);
  if (guards.clientConfig.minClientVersion) {
    console.log(`[gamma] minimum app version: ${guards.clientConfig.minClientVersion}`);
  }
  if (guards.turnstile) {
    const hostInfo = guards.turnstile.expectedHostname
      ? `hostname=${guards.turnstile.expectedHostname}`
      : "any hostname";
    console.log(`[gamma] turnstile: enabled (${hostInfo}, timeout=${guards.turnstile.timeoutMs}ms)`);
  }
  if (guards.appCheck) {
    const scope = guards.appCheck.enforcePlayerJoins
      ? "create + player joins/reconnects (view_screen exempt)"
      : "create only";
    const appIds = guards.appCheck.allowedAppIds
      ? `, appIds=${guards.appCheck.allowedAppIds.length}`
      : "";
    console.log(`[gamma] app check: enabled (project=${guards.appCheck.projectNumber}, ${scope}${appIds})`);
  }
  if (webViewerOnly) {
    console.log("[gamma] web viewer only: enabled (web UI shows TV display + store links)");
  }
}

async function main() {
  // Initialise OpenTelemetry before setting up the server
  await initTelemetry();

  // LAUNCH-01/04: read once, shared by the HTTP routes, the matchmaking
  // guards and GammaRoom. A proxy-header or App Check setting it cannot use
  // stops the boot.
  const clientConfig = clientConfigFromEnv();
  const addressConfig = clientAddressConfigFromEnv();
  const appCheckConfig = appCheckConfigFromEnv();

  // ── HTTP layer ──────────────────────────────────────────────────────────────
  const app = express();
  app.disable("x-powered-by");
  app.use(corsMiddleware());
  // Per-pod routing: the Ingress forwards /ws/p/<n>/… to pod n unchanged, so
  // a request sent through a pod's public path (a speech clip held in that
  // pod's memory) is served by the ordinary /ws/… routes.
  app.use(stripPerPodPrefix);

  /** Health probe used by Docker Compose and Kubernetes liveness checks. */
  app.get(["/health", "/ws/health"], (_req, res) => {
    res.json({ status: "ok", ts: Date.now() });
  });

  /**
   * LAUNCH-04: what the app reads before it joins — the oldest build allowed
   * in (MIN_CLIENT_VERSION, null = none), store links, and optional TV-only
   * web mode. Same CORS policy as every other route; never cached, so a
   * raised minimum or policy toggle applies at once.
   */
  app.get(["/api/client-config", "/ws/api/client-config"], (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      minClientVersion: clientConfig.minClientVersion,
      appStoreUrl: clientConfig.appStoreUrl,
      playStoreUrl: clientConfig.playStoreUrl,
      webViewerOnly: clientConfig.webViewerOnly,
      appCheckRequired: !!appCheckConfig,
      serverVersion: SERVER_VERSION,
    });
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

  app.get([
    "/api/audio-overlay/clips/:clipId",
    "/ws/api/audio-overlay/clips/:clipId",
  ], handleAudioOverlayClipProxy);
  // News Broadcast speech clips, served from this process (ADR-010).
  app.get(["/api/tts/audio/:jobId", "/ws/api/tts/audio/:jobId"], handleTTSAudio);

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
      // §7.4 / RES-05: the defaults (3 s × 2) dropped a phone after a 6–9 s
      // screen lock; 12 s × 4 kept a phone that had really vanished looking
      // "connected" for up to a minute, and everyone waited on it. 6 s × 3
      // notices a dead socket in ~18–24 s. A phone dropped while locked just
      // reconnects on resume (token, or name + device key).
      pingInterval: WS_PING_INTERVAL_MS,
      pingMaxRetries: WS_PING_MAX_RETRIES,
    }),
  };

  if (stateBackend === "redis" && redisURL) {
    console.log(`[gamma] using Redis backend: ${redactUrl(redisURL)}`);
    // RedisPresence + an atomic INCR-with-expiry for the shared room-creation limit.
    serverOpts.presence = new GammaRedisPresence(redisURL);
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
      "Access-Control-Allow-Headers":
        "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Firebase-AppCheck",
      Vary: "Origin",
    };
  };
  // SRV-06: Colyseus merges DEFAULT_CORS_HEADERS under ours, and the default
  // carries `Access-Control-Allow-Origin: *` — which made the "no headers"
  // fail-closed branch above fall back to a wildcard. Remove it, and add
  // `X-Firebase-AppCheck` so native WebView preflight OPTIONS requests pass.
  delete (matchMaker.controller.DEFAULT_CORS_HEADERS as Record<string, string>)["Access-Control-Allow-Origin"];
  (matchMaker.controller.DEFAULT_CORS_HEADERS as Record<string, string>)["Access-Control-Allow-Headers"] =
    "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Firebase-AppCheck";
  // SRV-06 / CLI-32: never publish the list of live rooms (and their codes).
  matchMaker.controller.getAvailableRooms = async () => [];

  // LAUNCH-02/04: refuse app builds below MIN_CLIENT_VERSION and count room
  // creation per client address (see matchmakeGuards.ts for why it sits on
  // the matchmaking controller). The per-process room cap (LAUNCH-03) is in
  // selectProcessIdToCreateRoom above.
  const guards: MatchmakeGuardOptions = {
    clientConfig,
    addressConfig,
    createLimiter: createLimiterFromEnv(serverOpts.presence),
    turnstile: turnstileConfigFromEnv(),
    appCheck: appCheckConfig,
  };
  installMatchmakeGuards(guards);
  GammaRoom.clientAccess = guards;
  logLaunchGuards(guards, clientConfig.webViewerOnly);

  // ── Boot ───────────────────────────────────────────────────────────────────
  // SRV-10: `gameServer.listen` (not `httpServer.listen`) so the matchmaker's
  // `accept()` runs — it registers this process, prunes dead rooms left in
  // Redis by a crashed pod, and makes discovery report the real port.
  await gameServer.listen(PORT);
  console.log(`[gamma] server listening on http://localhost:${PORT}`);
  console.log(`[gamma] WebSocket endpoint  ws://localhost:${PORT}`);
  console.log(`[gamma] KLIPY_API_KEY: ${process.env.KLIPY_API_KEY ? "configured" : "NOT SET — GIF search will not work"}`);
  console.log(`[gamma] MAPILLARY_TOKEN: ${process.env.MAPILLARY_TOKEN ? "configured" : "NOT SET — Street Match will use built-in stock locations"}`);
  // ADR-010: News Broadcast speech runs in this process. Check the key once
  // (costs no characters) so a bad key shows up in the logs at boot.
  const tts = ttsService();
  console.log(`[gamma] TTS: ${tts.describe()}`);
  void tts.probe().catch((error: unknown) => console.warn("[tts] startup check failed:", error));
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
