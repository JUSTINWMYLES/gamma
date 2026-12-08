/**
 * client/app/src/lib/countdown.ts
 *
 * CLI-17: countdowns used `Date.now() - state.phaseStartedAt`, mixing the
 * device clock with the server's. A phone whose clock is a few seconds off
 * showed "3" for the whole countdown, or skipped straight to "1".
 *
 * The server timestamp is trusted only while it is consistent with the local
 * clock (elapsed within the countdown window, small tolerance); otherwise the
 * time since this screen mounted is used, which is accurate to network
 * latency because the countdown screen mounts when the phase flips.
 */
export function countdownElapsedMs(
  nowMs: number,
  phaseStartedAtMs: number,
  mountedAtMs: number,
  durationMs: number,
  toleranceMs = 750,
): number {
  const serverElapsed = nowMs - phaseStartedAtMs;
  if (Number.isFinite(serverElapsed) && serverElapsed >= -toleranceMs && serverElapsed <= durationMs + toleranceMs) {
    return Math.max(0, serverElapsed);
  }
  return Math.max(0, nowMs - mountedAtMs);
}

/** Whole seconds left to show (never below 1 while the phase lasts). */
export function countdownValue(elapsedMs: number, totalSecs = 3): number {
  return Math.max(1, totalSecs - Math.floor(elapsedMs / 1000));
}
