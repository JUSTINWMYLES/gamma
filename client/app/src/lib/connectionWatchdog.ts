/**
 * client/app/src/lib/connectionWatchdog.ts
 *
 * RES-04: spot a dead connection the browser hasn't noticed.
 *
 * A socket can die without a close event: Wi-Fi to cellular hand-over, a
 * router that drops idle flows, a phone that slept with the app open. The
 * page then shows a live game while every tap goes nowhere until the OS
 * gives up on the TCP connection (often a minute or more). The server sends
 * a heartbeat ("hb") every few seconds; if a visible page hears nothing for
 * HEARTBEAT_SILENCE_MS, the connection is treated as lost and the normal
 * reconnect flow starts.
 *
 * - Armed only after the first heartbeat: an older server sends none, and a
 *   healthy but quiet connection must never be cut.
 * - Ignores time spent hidden (timers are throttled in the background) and
 *   gives a resumed page RESUME_GRACE_MS to hear the next beat.
 */

/** The server beats every 4 s (HEARTBEAT_INTERVAL_MS); three missed beats. */
export const HEARTBEAT_SILENCE_MS = 12_000;
/** After coming back to the foreground, wait this long for a beat. */
export const RESUME_GRACE_MS = 6_000;
const CHECK_EVERY_MS = 1_000;

export interface ConnectionWatchdog {
  /** Call on every heartbeat or state patch from the server. */
  heard(): void;
  stop(): void;
}

export interface WatchdogOptions {
  silenceMs?: number;
  resumeGraceMs?: number;
  now?: () => number;
  isVisible?: () => boolean;
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

export function createConnectionWatchdog(onDead: () => void, opts: WatchdogOptions = {}): ConnectionWatchdog {
  const silenceMs = opts.silenceMs ?? HEARTBEAT_SILENCE_MS;
  const resumeGraceMs = opts.resumeGraceMs ?? RESUME_GRACE_MS;
  const now = opts.now ?? (() => Date.now());
  const isVisible = opts.isVisible ?? pageVisible;

  let armed = false;
  let stopped = false;
  let lastHeard = now();
  let wasVisible = isVisible();
  let visibleSince = now();

  const check = () => {
    if (stopped) return;
    const t = now();
    const visible = isVisible();
    if (visible && !wasVisible) visibleSince = t;
    wasVisible = visible;
    if (!armed || !visible) return;
    if (t - lastHeard < silenceMs || t - visibleSince < resumeGraceMs) return;
    stop();
    onDead();
  };

  const timer = setInterval(check, CHECK_EVERY_MS);
  const onVisibility = () => check();
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  }

  return {
    heard() {
      armed = true;
      lastHeard = now();
    },
    stop,
  };
}
