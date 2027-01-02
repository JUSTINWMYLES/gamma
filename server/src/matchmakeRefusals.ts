/**
 * server/src/matchmakeRefusals.ts
 *
 * Why the server turns a client away before it gets into a room (LAUNCH-02/
 * 03/04). Same 4xxx space as the close / ServerError codes in GammaRoom.ts
 * (4001…4012) and mirrored in client/app/src/lib/roomConnector.ts. The client
 * treats all three as final (never retried by the reconnect loop).
 *
 * The messages are written for people: a build that predates a code shows
 * only the message text.
 */
import { ServerError } from "@colyseus/core";
import { meter } from "./telemetry";

/** Create, join or reconnect from an app build older than MIN_CLIENT_VERSION. */
export const ERROR_CODE_UPDATE_REQUIRED = 4013;
/** This address started ROOM_CREATE_PER_ADDRESS_LIMIT rooms in the window. */
export const ERROR_CODE_ROOM_CREATE_LIMITED = 4014;
/** Every server process is at MAX_ROOMS_PER_PROCESS (new rooms only). */
export const ERROR_CODE_SERVERS_BUSY = 4015;
/** Turnstile verification failed or could not be completed (new rooms only). */
export const ERROR_CODE_TURNSTILE_FAILED = 4016;
/** Firebase App Check verification failed or could not be completed. */
export const ERROR_CODE_APP_CHECK_FAILED = 4017;

export const UPDATE_REQUIRED_MESSAGE =
  "This version of Gamma is out of date. Please update the app (or reload the page) to keep playing.";
export const ROOM_CREATE_LIMITED_MESSAGE =
  "You've started a lot of rooms — try again in a few minutes.";
export const SERVERS_BUSY_MESSAGE = "Servers are busy — try again shortly.";
export const TURNSTILE_FAILED_MESSAGE =
  "Verification failed — please complete the check and try again.";
export const TURNSTILE_UNAVAILABLE_MESSAGE =
  "Verification is temporarily unavailable — please try again shortly.";
export const APP_CHECK_FAILED_MESSAGE =
  "App verification failed — please use the official Gamma Party app and try again.";
export const APP_CHECK_UNAVAILABLE_MESSAGE =
  "App verification is temporarily unavailable — please try again shortly.";

export type RefusalReason =
  | "update_required"
  | "room_create_limited"
  | "servers_busy"
  | "turnstile_failed"
  | "turnstile_unavailable"
  | "app_check_failed"
  | "app_check_unavailable";

const REFUSALS: Record<RefusalReason, { code: number; message: string }> = {
  update_required: { code: ERROR_CODE_UPDATE_REQUIRED, message: UPDATE_REQUIRED_MESSAGE },
  room_create_limited: { code: ERROR_CODE_ROOM_CREATE_LIMITED, message: ROOM_CREATE_LIMITED_MESSAGE },
  servers_busy: { code: ERROR_CODE_SERVERS_BUSY, message: SERVERS_BUSY_MESSAGE },
  turnstile_failed: { code: ERROR_CODE_TURNSTILE_FAILED, message: TURNSTILE_FAILED_MESSAGE },
  turnstile_unavailable: { code: ERROR_CODE_TURNSTILE_FAILED, message: TURNSTILE_UNAVAILABLE_MESSAGE },
  app_check_failed: { code: ERROR_CODE_APP_CHECK_FAILED, message: APP_CHECK_FAILED_MESSAGE },
  app_check_unavailable: { code: ERROR_CODE_APP_CHECK_FAILED, message: APP_CHECK_UNAVAILABLE_MESSAGE },
};

const refusals = meter.createCounter("gamma.matchmake.refused", {
  description: "Create/join/reconnect requests refused before reaching a room, by reason",
});

/** Count the refusal (OTEL, `reason` only) and build the error to throw. */
export function matchmakeRefusal(reason: RefusalReason): ServerError {
  refusals.add(1, { reason });
  const { code, message } = REFUSALS[reason];
  return new ServerError(code, message);
}
