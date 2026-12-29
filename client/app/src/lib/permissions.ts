/**
 * client/app/src/lib/permissions.ts
 *
 * Centralised permission & stream management for device capabilities
 * (microphone, motion/orientation sensors).
 *
 * ## Design
 *
 * The lobby asks for permissions once via `requestAllPermissions()`.
 * The microphone stream obtained during that consent flow is kept alive
 * so that game components can reuse it without triggering a second
 * browser permission prompt.
 *
 * Motion permissions on iOS Safari must be requested via
 * `DeviceMotionEvent.requestPermission()` from a user-gesture handler.
 * Unlike mic, this cannot be "stored" — it is session-scoped.  We keep
 * a flag so that components can check whether the current page session
 * already obtained the permission.
 */

// ── Microphone stream cache ──────────────────────────────────────────────────

let _cachedMicStream: MediaStream | null = null;

/**
 * Store a microphone MediaStream so game components can reuse it
 * without calling getUserMedia again (which may re-prompt on some browsers).
 */
export function cacheMicStream(stream: MediaStream): void {
  // If we already have a different cached stream, stop the old one.
  if (_cachedMicStream && _cachedMicStream !== stream) {
    _cachedMicStream.getTracks().forEach((t) => t.stop());
  }
  _cachedMicStream = stream;
}

/**
 * Return the cached mic stream, or `null` if none is available.
 * Callers should check that the stream's tracks are still active.
 */
export function getCachedMicStream(): MediaStream | null {
  if (!_cachedMicStream) return null;
  // Verify at least one audio track is still live
  const live = _cachedMicStream.getAudioTracks().some((t) => t.readyState === "live");
  if (!live) {
    _cachedMicStream = null;
    return null;
  }
  return _cachedMicStream;
}

/**
 * Stop and discard the cached mic stream.
 */
export function releaseMicStream(): void {
  if (_cachedMicStream) {
    _cachedMicStream.getTracks().forEach((t) => t.stop());
    _cachedMicStream = null;
  }
}

/** Games that require or use the phone's microphone during play. */
const MIC_GAME_IDS = new Set([
  "registry-06-sound-replication",
  "registry-17-fire-match-blow-shake",
  "registry-26-audio-overlay",
]);

/** True when `gameId` uses the microphone during gameplay. */
export function gameUsesMic(gameId: string | undefined | null): boolean {
  return !!gameId && MIC_GAME_IDS.has(gameId);
}

// ── Microphone denial (this session) ────────────────────────────────────────

// A player who answered "Block" to the mic prompt in a game must not be asked
// again automatically (lib/mediaResume.ts re-acquires a mic stream that the
// phone ended in the background). Kept for the tab session, like the motion
// grant below; a later successful getUserMedia clears it.
const MIC_DENIED_KEY = "gamma-mic-denied";

let _micDeniedThisSession = (() => {
  try { return sessionStorage.getItem(MIC_DENIED_KEY) === "1"; } catch { return false; }
})();

/** Remember that the player refused the microphone in this session. */
export function markMicPermissionDenied(): void {
  _micDeniedThisSession = true;
  try { sessionStorage.setItem(MIC_DENIED_KEY, "1"); } catch { /* storage blocked — in-memory only */ }
}

/** The microphone works again (a getUserMedia succeeded): forget the refusal. */
export function clearMicPermissionDenied(): void {
  _micDeniedThisSession = false;
  try { sessionStorage.removeItem(MIC_DENIED_KEY); } catch { /* storage blocked */ }
}

/** Whether the player refused the microphone in this session. */
export function isMicPermissionDenied(): boolean {
  return _micDeniedThisSession;
}

// ── Motion permission session tracking ──────────────────────────────────────

// C3: the motion-granted flag was in-memory only, so a page reload or
// auto-rejoin reset it and re-showed the consent overlay even though iOS
// had already granted the permission for the session. Back it with
// sessionStorage, which survives reloads within the same tab/session (the
// exact "this session" semantics) without persisting across new sessions.
const MOTION_GRANTED_KEY = "gamma-motion-granted";

function readMotionGranted(): boolean {
  try { return sessionStorage.getItem(MOTION_GRANTED_KEY) === "1"; } catch { return false; }
}
function writeMotionGranted(value: boolean): void {
  try {
    if (value) sessionStorage.setItem(MOTION_GRANTED_KEY, "1");
    else sessionStorage.removeItem(MOTION_GRANTED_KEY);
  } catch { /* storage blocked — fall back to in-memory only */ }
}

let _motionPermissionGrantedThisSession = readMotionGranted();

/**
 * Mark that the iOS motion/orientation `requestPermission()` was called
 * and returned "granted" in the current page session.
 */
export function markMotionPermissionGranted(): void {
  _motionPermissionGrantedThisSession = true;
  writeMotionGranted(true);
}

/**
 * Whether `DeviceMotionEvent.requestPermission()` has been called and
 * returned "granted" during the current page session.
 *
 * On platforms where `requestPermission` does not exist (Android, desktop),
 * motion events fire without explicit permission — this function returns
 * `true` for convenience.
 */
export function isMotionPermissionGrantedThisSession(): boolean {
  if (_motionPermissionGrantedThisSession) return true;

  // On platforms that don't gate motion behind requestPermission, treat
  // it as implicitly granted.
  const motion = DeviceMotionEvent as unknown as {
    requestPermission?: () => Promise<string>;
  };
  return typeof motion.requestPermission !== "function";
}
