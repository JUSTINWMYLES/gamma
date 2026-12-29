/**
 * client/app/src/lib/mediaResume.ts
 *
 * Re-arming the phone's microphone and Web Audio after the page comes back
 * from the background, a lock screen or an interruption (a call, Siri).
 *
 * What goes wrong on a phone:
 *   • iOS and Android can END a getUserMedia track after a long background
 *     (`readyState === "ended"`), or MUTE it during an interruption. An ended
 *     track never comes back: the stream has to be acquired again.
 *   • An AudioContext can be left `suspended` (or WebKit's `interrupted`), so
 *     playback and analysers go silent. `resume()` fixes it, but some
 *     browsers only allow that from a user gesture.
 *   • Motion listeners survive, but the sensor can be quiet for a moment
 *     after the page returns, so games restart their "no motion?" probes on
 *     resume instead of counting the time away as a dead sensor.
 *
 * Three tools:
 *   • `watchMediaResume()` — one watcher per game component. After the page
 *     returns (or a watched track / context changes while it is visible) it
 *     reports which watched streams ended or are muted and which contexts are
 *     not running. `onHide` fires as the page goes away.
 *   • `ensureMicStream()` — a live mic stream: the caller's own, the shared
 *     one from `permissions.ts`, or a fresh getUserMedia. It never asks again
 *     for a permission the player refused, and says when a tap is needed.
 *   • `resumeAudioContext()` — resume now, or on the next tap anywhere when
 *     the browser wants a gesture.
 *
 * Nothing here throws.
 */
import {
  cacheMicStream,
  clearMicPermissionDenied,
  getCachedMicStream,
  isMicPermissionDenied,
  markMicPermissionDenied,
} from "./permissions";
import { isNativeApp, onAppResume } from "./native";

// ── Small checks ────────────────────────────────────────────────────────────

/** True while the stream still has a live audio track. */
export function streamHasLiveAudio(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  try {
    return stream.getAudioTracks().some((t) => t.readyState === "live");
  } catch {
    return false;
  }
}

/** True when every live audio track is muted (an interruption, e.g. a call). */
export function streamIsMuted(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  try {
    const live = stream.getAudioTracks().filter((t) => t.readyState === "live");
    return live.length > 0 && live.every((t) => t.muted);
  } catch {
    return false;
  }
}

/** True for a context that is not running but could be: `suspended`, or WebKit's `interrupted`. */
export function audioContextNeedsResume(ctx: AudioContext | null | undefined): boolean {
  if (!ctx) return false;
  const state = ctx.state as string;
  return state !== "running" && state !== "closed";
}

function errorName(err: unknown): string {
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : "";
}

function pageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** Resolve with `promise`, or after `ms` if it is still pending. */
function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    promise.then(
      () => { clearTimeout(timer); resolve(); },
      () => { clearTimeout(timer); resolve(); },
    );
  });
}

// ── Audio contexts ──────────────────────────────────────────────────────────

export type AudioResumeResult = "running" | "needs-gesture" | "closed" | "unavailable";

/** Contexts waiting for the next tap to resume (the browser refused without one). */
const waitingForGesture = new Set<AudioContext>();
/** pointerup / touchend are what iOS counts as activation for a touch. */
const GESTURE_EVENTS = ["pointerdown", "pointerup", "touchend", "click", "keydown"] as const;
let gestureListening = false;

function tryResume(ctx: AudioContext): Promise<unknown> | null {
  try {
    const attempt = ctx.resume() as Promise<unknown> | undefined;
    return attempt && typeof attempt.then === "function" ? attempt : null;
  } catch {
    return null;
  }
}

function onGesture(): void {
  for (const ctx of [...waitingForGesture]) {
    if (!audioContextNeedsResume(ctx)) {
      waitingForGesture.delete(ctx);
      continue;
    }
    // Called synchronously inside the gesture, which is what the browser wants.
    tryResume(ctx)?.then(
      () => {
        if (!audioContextNeedsResume(ctx)) waitingForGesture.delete(ctx);
        if (waitingForGesture.size === 0) stopGestureListening();
      },
      () => {},
    );
  }
  if (waitingForGesture.size === 0) stopGestureListening();
}

function startGestureListening(): void {
  if (gestureListening || typeof document === "undefined") return;
  gestureListening = true;
  for (const type of GESTURE_EVENTS) document.addEventListener(type, onGesture, { capture: true, passive: true });
}

function stopGestureListening(): void {
  if (!gestureListening || typeof document === "undefined") return;
  gestureListening = false;
  for (const type of GESTURE_EVENTS) document.removeEventListener(type, onGesture, { capture: true });
}

/**
 * Resume `ctx` if it is suspended or interrupted. Call it from a tap when you
 * can (resume() runs synchronously, inside the gesture). When the browser
 * keeps it stopped, it resumes on the next tap anywhere and this resolves
 * "needs-gesture" so the game can ask for one.
 */
export async function resumeAudioContext(
  ctx: AudioContext | null | undefined,
  opts: { timeoutMs?: number } = {},
): Promise<AudioResumeResult> {
  if (!ctx) return "unavailable";
  if ((ctx.state as string) === "closed") return "closed";
  if (!audioContextNeedsResume(ctx)) return "running";
  const attempt = tryResume(ctx);
  // WebKit can leave resume() pending until a gesture: don't wait for ever.
  if (attempt) await settleWithin(attempt, opts.timeoutMs ?? 400);
  if ((ctx.state as string) === "closed") return "closed";
  if (!audioContextNeedsResume(ctx)) return "running";
  waitingForGesture.add(ctx);
  startGestureListening();
  return "needs-gesture";
}

// ── Microphone ──────────────────────────────────────────────────────────────

export type MicStreamStatus = "ok" | "needs-gesture" | "denied" | "unsupported" | "insecure" | "error";

export interface MicStreamResult {
  status: MicStreamStatus;
  /** A stream with a live audio track when `status` is "ok". */
  stream: MediaStream | null;
  /** Where it came from: the caller's own, the shared cache, or a new getUserMedia. */
  source: "current" | "cache" | "new" | null;
  /** getUserMedia's error name when it failed (NotFoundError, NotReadableError…). */
  errorName?: string;
}

export interface EnsureMicOptions {
  /** The stream the caller already holds: kept when it is still live. */
  current?: MediaStream | null;
  /** Audio constraints for a new stream (plain audio is tried if they're rejected). */
  constraints?: MediaTrackConstraints | boolean;
  /**
   * Called from a tap the player made to turn the mic on: asks even after an
   * earlier refusal (the player chose to), and a refusal now is remembered.
   */
  fromGesture?: boolean;
  /** Share a new stream through `cacheMicStream` (the game then releases it). */
  cache?: boolean;
}

const PERMISSION_ERRORS = new Set(["NotAllowedError", "SecurityError", "PermissionDeniedError"]);

async function micPermissionState(): Promise<string> {
  try {
    // "microphone" isn't in every lib.dom PermissionName union yet.
    const status = await navigator.permissions?.query({ name: "microphone" } as unknown as PermissionDescriptor);
    return status?.state ?? "unknown";
  } catch {
    return "unknown";
  }
}

const TRANSIENT_MIC_ERRORS = new Set(["NotReadableError", "AbortError"]);

async function requestStream(constraints: MediaTrackConstraints | boolean): Promise<MediaStream> {
  const attempt = async (): Promise<MediaStream> => {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: constraints });
    } catch (err) {
      // Some browsers reject the constraint set itself: try plain audio.
      if (constraints === true || PERMISSION_ERRORS.has(errorName(err))) throw err;
      return navigator.mediaDevices.getUserMedia({ audio: true });
    }
  };
  try {
    return await attempt();
  } catch (err) {
    // On mobile browsers a recently released audio track can briefly hold the
    // hardware device (NotReadableError / AbortError); wait briefly and retry once.
    if (!TRANSIENT_MIC_ERRORS.has(errorName(err))) throw err;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return attempt();
  }
}

function micResult(status: MicStreamStatus, name?: string): MicStreamResult {
  return name ? { status, stream: null, source: null, errorName: name } : { status, stream: null, source: null };
}

/**
 * A live microphone stream for a game. Order: `current` if still live, the
 * shared cached stream, then getUserMedia. Without `fromGesture` it never
 * shows a prompt for a refused permission ("denied") and doesn't open the mic
 * while the page is hidden ("needs-gesture"); a getUserMedia the browser
 * refuses for want of a gesture is "needs-gesture" too, so the game can show
 * "Tap to turn the mic back on" and call again with `fromGesture: true`.
 */
export async function ensureMicStream(opts: EnsureMicOptions = {}): Promise<MicStreamResult> {
  const { current, constraints = true, fromGesture = false, cache = false } = opts;
  try {
    if (current && streamHasLiveAudio(current)) return { status: "ok", stream: current, source: "current" };
    const cached = getCachedMicStream();
    if (cached) return { status: "ok", stream: cached, source: "cache" };

    if (typeof window === "undefined" || typeof navigator === "undefined") return micResult("unsupported");
    if (window.isSecureContext === false) return micResult("insecure");
    if (typeof navigator.mediaDevices?.getUserMedia !== "function") return micResult("unsupported");

    if (!fromGesture) {
      const permState = await micPermissionState();
      if (permState === "denied") {
        markMicPermissionDenied();
        return micResult("denied");
      }
      if (permState === "granted") {
        // The user already granted mic access in the browser — forget any stale denial flag.
        clearMicPermissionDenied();
      } else if (isMicPermissionDenied()) {
        return micResult("denied");
      }
      if (pageHidden()) return micResult("needs-gesture");
    }

    let stream: MediaStream;
    try {
      stream = await requestStream(constraints);
    } catch (err) {
      const name = errorName(err) || "Error";
      if (!PERMISSION_ERRORS.has(name)) return micResult("error", name);
      if (fromGesture || (await micPermissionState()) === "denied") {
        markMicPermissionDenied();
        return micResult("denied", name);
      }
      return micResult("needs-gesture", name);
    }
    clearMicPermissionDenied();
    if (cache) cacheMicStream(stream);
    return { status: "ok", stream, source: "new" };
  } catch (err) {
    return micResult("error", errorName(err) || "Error");
  }
}

// ── The watcher ─────────────────────────────────────────────────────────────

export type ResumeTrigger = "visible" | "pageshow" | "app" | "track" | "context" | "check";

/** Triggers that mean the page itself came back. */
const PAGE_TRIGGERS: ReadonlySet<ResumeTrigger> = new Set<ResumeTrigger>(["visible", "pageshow", "app"]);

export interface MediaResumeReport {
  trigger: ResumeTrigger;
  /** The page came back (visible / bfcache / native resume), not just a track or context event. */
  resumed: boolean;
  /** How long the page was hidden before this report (0 when it wasn't). */
  hiddenForMs: number;
  /** Watched streams with no live audio track: acquire a new one before use. */
  endedStreams: MediaStream[];
  /** Watched streams whose live tracks are muted: an interruption, may come back by itself. */
  mutedStreams: MediaStream[];
  /** Watched contexts that are suspended or interrupted (closed ones are dropped). */
  stalledContexts: AudioContext[];
}

export interface MediaResumeOptions {
  /** After the page returns, or a watched track / context changes while visible. */
  onResume: (report: MediaResumeReport) => void;
  /** The page went to the background (lock, app switch). */
  onHide?: () => void;
  /** Wait this long after the first event so late track / context events land in the same report. */
  settleMs?: number;
}

export interface MediaResumeWatcher {
  watchStream(stream: MediaStream | null | undefined): void;
  unwatchStream(stream: MediaStream | null | undefined): void;
  watchContext(ctx: AudioContext | null | undefined): void;
  unwatchContext(ctx: AudioContext | null | undefined): void;
  /** The report as of now (trigger "check"), without calling `onResume`. */
  check(): MediaResumeReport;
  /** Remove every listener. */
  stop(): void;
}

/** Watch the page and some streams / contexts; see the file header. */
export function watchMediaResume(options: MediaResumeOptions): MediaResumeWatcher {
  const settleMs = options.settleMs ?? 250;
  const streams = new Map<MediaStream, () => void>();
  const contexts = new Map<AudioContext, () => void>();
  let hiddenAt = pageHidden() ? Date.now() : 0;
  let hiddenForMs = 0;
  let pending: ResumeTrigger | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  function buildReport(trigger: ResumeTrigger): MediaResumeReport {
    const endedStreams: MediaStream[] = [];
    const mutedStreams: MediaStream[] = [];
    for (const stream of streams.keys()) {
      if (!streamHasLiveAudio(stream)) endedStreams.push(stream);
      else if (streamIsMuted(stream)) mutedStreams.push(stream);
    }
    const stalledContexts = [...contexts.keys()].filter(audioContextNeedsResume);
    return { trigger, resumed: PAGE_TRIGGERS.has(trigger), hiddenForMs, endedStreams, mutedStreams, stalledContexts };
  }

  function flush(): void {
    timer = null;
    const trigger = pending;
    if (stopped || !trigger || pageHidden()) return; // hidden again: the next "visible" reports
    pending = null;
    const report = buildReport(trigger);
    hiddenForMs = 0;
    try {
      options.onResume(report);
    } catch {
      // A game's handler must not break the watcher.
    }
  }

  function schedule(trigger: ResumeTrigger): void {
    if (stopped) return;
    if (!pending || (PAGE_TRIGGERS.has(trigger) && !PAGE_TRIGGERS.has(pending))) pending = trigger;
    if (pageHidden()) return;
    if (!timer) timer = setTimeout(flush, settleMs);
  }

  function onVisibility(): void {
    if (pageHidden()) {
      if (!hiddenAt) hiddenAt = Date.now();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        options.onHide?.();
      } catch {
        // ignore
      }
      return;
    }
    if (hiddenAt) {
      hiddenForMs += Math.max(0, Date.now() - hiddenAt);
      hiddenAt = 0;
    }
    schedule("visible");
  }

  function onPageShow(e: Event): void {
    if ((e as PageTransitionEvent).persisted) schedule("pageshow");
  }

  const offApp = isNativeApp ? onAppResume(() => schedule("app")) : () => {};
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  if (typeof window !== "undefined") window.addEventListener("pageshow", onPageShow);

  function unwatchStream(stream: MediaStream | null | undefined): void {
    if (!stream) return;
    streams.get(stream)?.();
    streams.delete(stream);
  }

  function unwatchContext(ctx: AudioContext | null | undefined): void {
    if (!ctx) return;
    contexts.get(ctx)?.();
    contexts.delete(ctx);
  }

  return {
    watchStream(stream) {
      if (stopped || !stream || streams.has(stream)) return;
      let tracks: MediaStreamTrack[] = [];
      try {
        tracks = stream.getAudioTracks();
      } catch {
        tracks = [];
      }
      const onTrack = () => schedule("track");
      for (const track of tracks) {
        for (const type of ["ended", "mute", "unmute"]) {
          try { track.addEventListener(type, onTrack); } catch { /* not an EventTarget here */ }
        }
      }
      streams.set(stream, () => {
        for (const track of tracks) {
          for (const type of ["ended", "mute", "unmute"]) {
            try { track.removeEventListener(type, onTrack); } catch { /* ignore */ }
          }
        }
      });
    },
    unwatchStream,
    watchContext(ctx) {
      if (stopped || !ctx || contexts.has(ctx) || (ctx.state as string) === "closed") return;
      const onState = () => {
        if ((ctx.state as string) === "closed") unwatchContext(ctx);
        else schedule("context");
      };
      try { ctx.addEventListener("statechange", onState); } catch { /* old WebKit: no events */ }
      contexts.set(ctx, () => {
        try { ctx.removeEventListener("statechange", onState); } catch { /* ignore */ }
      });
    },
    unwatchContext,
    check() {
      return buildReport("check");
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      pending = null;
      offApp();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
      if (typeof window !== "undefined") window.removeEventListener("pageshow", onPageShow);
      for (const off of streams.values()) off();
      for (const off of contexts.values()) off();
      streams.clear();
      contexts.clear();
    },
  };
}
