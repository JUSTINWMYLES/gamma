/**
 * server/src/matchmakeGuards.ts
 *
 * Checks every client matchmaking request runs before Colyseus acts on it
 * (LAUNCH-02, LAUNCH-04):
 *
 *   • an app build below MIN_CLIENT_VERSION is refused (4013) on create,
 *     join and reconnect — view screens never;
 *   • `create` (and `joinOrCreate`, which may create) counts against the
 *     per-address room-creation limit (4014), given back if no room results.
 *
 * Why here: Colyseus 0.15's Server takes over the HTTP server's `request`
 * listeners and answers `/matchmake/*` itself (Server.attachMatchMakingRoutes),
 * so Express middleware never sees those requests. Every one of them ends in
 * `matchMaker.controller.invokeMethod(method, roomName, options, { request })`
 * — the one place that knows the method (create vs join vs reconnect), the
 * client's options (its version) and the raw HTTP request (its address).
 * The alternatives fall short: the static `onAuth(token, request)` runs before
 * Colyseus decides whether to create and, when it returns data, skips
 * GammaRoom's own onAuth checks; `onCreate` never sees the request; and the
 * instance `onAuth` is not called on a reconnect.
 *
 * Hand-offs between pods (ADR-009) call `matchMaker.createRoom()` in-process
 * and never pass through here, so they are never counted or refused. Joins
 * and reconnects are never counted. The per-process room cap is enforced at
 * placement (drain.ts `selectProcessIdToCreateRoom`), which is where the
 * room counts of every process are known.
 */
import { matchMaker } from "@colyseus/core";
import type { IncomingMessage } from "http";
import {
  addressLimitKey,
  clientAddressConfigFromEnv,
  resolveClientAddress,
  type ClientAddressConfig,
} from "./clientAddress";
import {
  assertClientVersionAllowed,
  clientConfigFromEnv,
  isViewScreenRequest,
  type ClientConfig,
} from "./clientVersion";
import {
  AppCheckVerifier,
  appCheckConfigFromEnv,
  extractAppCheckToken,
  stripAppCheckToken,
  type AppCheckConfig,
} from "./appCheck";
import { matchmakeRefusal } from "./matchmakeRefusals";
import {
  MemoryCreationCountStore,
  RedisCreationCountStore,
  RoomCreationLimiter,
  isAtomicCounter,
  roomCreateLimitFromEnv,
  type CreationTicket,
} from "./roomCreationLimit";
import {
  extractTurnstileToken,
  stripTurnstileToken,
  turnstileConfigFromEnv,
  verifyTurnstileToken,
  type TurnstileConfig,
} from "./turnstile";

/** Methods that can create a room. */
const CREATING_METHODS = new Set(["create", "joinOrCreate"]);

const defaultAppCheckVerifiers = new WeakMap<AppCheckConfig, AppCheckVerifier>();

function resolveAppCheckVerifier(opts: MatchmakeGuardOptions): AppCheckVerifier | null {
  if (!opts.appCheck) return null;
  if (opts.appCheckVerifier) return opts.appCheckVerifier;
  if (opts.appCheckFetch) return new AppCheckVerifier(opts.appCheck, opts.appCheckFetch);
  let verifier = defaultAppCheckVerifiers.get(opts.appCheck);
  if (!verifier) {
    verifier = new AppCheckVerifier(opts.appCheck);
    defaultAppCheckVerifiers.set(opts.appCheck, verifier);
  }
  return verifier;
}

export interface MatchmakeGuardOptions {
  clientConfig: Pick<ClientConfig, "minClientVersion">;
  addressConfig: ClientAddressConfig;
  /** Null (or a limiter with limit 0) = no per-address limit. */
  createLimiter: RoomCreationLimiter | null;
  /** Null/undefined = Cloudflare Turnstile verification is disabled. */
  turnstile?: TurnstileConfig | null;
  /** Injectable fetch implementation for Turnstile unit tests. */
  turnstileFetch?: typeof fetch;
  /** Null/undefined = Firebase App Check verification is disabled. */
  appCheck?: AppCheckConfig | null;
  /** Optional shared verifier instance (primarily for tests / custom JWKS cache control). */
  appCheckVerifier?: AppCheckVerifier | null;
  /** Injectable fetch implementation for App Check JWKS unit tests. */
  appCheckFetch?: typeof fetch;
}

/**
 * Run the checks for one request. Resolves to the creation ticket to give
 * back if the request fails (null when nothing was counted); throws the
 * refusal otherwise.
 */
export async function guardMatchmakeRequest(
  method: string,
  clientOptions: unknown,
  request: IncomingMessage | undefined,
  opts: MatchmakeGuardOptions,
): Promise<CreationTicket | null> {
  assertClientVersionAllowed(clientOptions, opts.clientConfig);

  const isCreating = CREATING_METHODS.has(method);
  const isViewScreen = isViewScreenRequest(clientOptions);
  let appCheckVerified = false;

  if (opts.appCheck) {
    if (isCreating) {
      // View screens only display existing rooms and must never create one.
      if (isViewScreen) throw matchmakeRefusal("app_check_failed");
      const verifier = resolveAppCheckVerifier(opts)!;
      const token = extractAppCheckToken(request, clientOptions);
      const outcome = await verifier.verify(token);
      if (outcome === "invalid") throw matchmakeRefusal("app_check_failed");
      if (outcome === "unavailable") throw matchmakeRefusal("app_check_unavailable");
      appCheckVerified = true;
    } else if (opts.appCheck.enforcePlayerJoins) {
      // Exempt TV/laptop browser display joins (joinById with role view_screen/viewer).
      const exemptViewerJoin = method === "joinById" && isViewScreen;
      if (!exemptViewerJoin) {
        const verifier = resolveAppCheckVerifier(opts)!;
        const token = extractAppCheckToken(request, clientOptions);
        const outcome = await verifier.verify(token);
        if (outcome === "invalid") throw matchmakeRefusal("app_check_failed");
        if (outcome === "unavailable") throw matchmakeRefusal("app_check_unavailable");
        appCheckVerified = true;
      }
    }
  }

  if (!isCreating) return null;

  // When App Check already cryptographically attested a native mobile app
  // request, skip Turnstile (Turnstile cannot run in Capacitor WebViews).
  const needsTurnstile = !!opts.turnstile && !appCheckVerified;
  const needsLimiter = !!opts.createLimiter?.enabled;
  if (!needsTurnstile && !needsLimiter) return null;

  const address = resolveClientAddress(request, opts.addressConfig);

  if (needsTurnstile && opts.turnstile) {
    const token = extractTurnstileToken(clientOptions);
    const outcome = await verifyTurnstileToken(token, address, opts.turnstile, opts.turnstileFetch);
    if (outcome === "invalid") throw matchmakeRefusal("turnstile_failed");
    if (outcome === "unavailable") throw matchmakeRefusal("turnstile_unavailable");
  }

  if (!needsLimiter) return null;
  const ticket = await opts.createLimiter!.tryCreate(addressLimitKey(address));
  if (!ticket.allowed) throw matchmakeRefusal("room_create_limited");
  return ticket;
}

type InvokeMethod = typeof matchMaker.controller.invokeMethod;
let originalInvokeMethod: InvokeMethod | null = null;

/**
 * Wrap the matchmaking controller. Returns a function that restores the
 * original (tests). Installing again replaces the previous guards.
 */
export function installMatchmakeGuards(opts: MatchmakeGuardOptions): () => void {
  const controller = matchMaker.controller;
  const original = originalInvokeMethod ?? controller.invokeMethod;
  originalInvokeMethod = original;
  controller.invokeMethod = async function guardedInvokeMethod(method, roomName, clientOptions = {}, authOptions) {
    const ticket = await guardMatchmakeRequest(method, clientOptions, authOptions?.request, opts);
    const sanitizedOptions = stripAppCheckToken(stripTurnstileToken(clientOptions));
    try {
      return await original.call(controller, method, roomName, sanitizedOptions, authOptions);
    } catch (err) {
      await ticket?.release();
      throw err;
    }
  };
  return () => {
    if (originalInvokeMethod) controller.invokeMethod = originalInvokeMethod;
    originalInvokeMethod = null;
  };
}

/**
 * The per-address creation limiter from ROOM_CREATE_PER_ADDRESS_LIMIT /
 * ROOM_CREATE_WINDOW_SECONDS, or null when it is off. `presence` is the
 * server's presence: with Redis (GammaRedisPresence) the counts are shared by
 * every pod; otherwise they are kept in this process and swept.
 */
export function createLimiterFromEnv(
  presence: unknown,
  env: NodeJS.ProcessEnv = process.env,
): RoomCreationLimiter | null {
  const config = roomCreateLimitFromEnv(env);
  if (config.limit <= 0) return null;
  if (isAtomicCounter(presence)) return new RoomCreationLimiter(config, new RedisCreationCountStore(presence));
  const memory = new MemoryCreationCountStore();
  memory.startSweeping(Math.min(config.windowSeconds, 60) * 1000);
  return new RoomCreationLimiter(config, memory);
}

/** Every guard as configured by the environment (see createLimiterFromEnv). */
export function matchmakeGuardOptionsFromEnv(
  presence: unknown,
  env: NodeJS.ProcessEnv = process.env,
): MatchmakeGuardOptions {
  return {
    clientConfig: clientConfigFromEnv(env),
    addressConfig: clientAddressConfigFromEnv(env),
    createLimiter: createLimiterFromEnv(presence, env),
    turnstile: turnstileConfigFromEnv(env),
    appCheck: appCheckConfigFromEnv(env),
  };
}
