/**
 * Tests for client/app/src/lib/mediaResume.ts — the resume watcher, mic
 * re-acquisition and AudioContext resume, against mocked media APIs.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  audioContextNeedsResume,
  ensureMicStream,
  resumeAudioContext,
  streamHasLiveAudio,
  streamIsMuted,
  watchMediaResume,
  type MediaResumeReport,
} from "./mediaResume";
import {
  cacheMicStream,
  clearMicPermissionDenied,
  getCachedMicStream,
  isMicPermissionDenied,
  markMicPermissionDenied,
  releaseMicStream,
} from "./permissions";

// ── Fakes ────────────────────────────────────────────────────────────────────

class FakeTrack extends EventTarget {
  kind = "audio";
  readyState: "live" | "ended" = "live";
  muted = false;
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  end(): void {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
  setMuted(muted: boolean): void {
    this.muted = muted;
    this.dispatchEvent(new Event(muted ? "mute" : "unmute"));
  }
}

type FakeStream = MediaStream & { track: FakeTrack };

function fakeStream(readyState: "live" | "ended" = "live"): FakeStream {
  const track = new FakeTrack();
  track.readyState = readyState;
  return { track, getAudioTracks: () => [track], getTracks: () => [track] } as unknown as FakeStream;
}

type CtxState = "running" | "suspended" | "interrupted" | "closed";

class FakeContext extends EventTarget {
  state: CtxState;
  /** "ok" resumes at once; "hang" never settles (WebKit without a gesture). */
  resumeMode: "ok" | "hang" | "throw" = "ok";
  resume = vi.fn((): Promise<void> => {
    if (this.resumeMode === "throw") throw new Error("nope");
    if (this.resumeMode === "hang") return new Promise<void>(() => {});
    this.setState("running");
    return Promise.resolve();
  });
  constructor(state: CtxState = "suspended") {
    super();
    this.state = state;
  }
  setState(state: CtxState): void {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

const asCtx = (c: FakeContext) => c as unknown as AudioContext;

let visibility: DocumentVisibilityState = "visible";

function setVisibility(next: DocumentVisibilityState): void {
  visibility = next;
  document.dispatchEvent(new Event("visibilitychange"));
}

function installMedia(getUserMedia: (c: MediaStreamConstraints) => Promise<MediaStream>, permission = "prompt") {
  const gum = vi.fn(getUserMedia);
  const query = vi.fn(async () => ({ state: permission }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: gum } });
  Object.defineProperty(navigator, "permissions", { configurable: true, value: { query } });
  return { gum, query };
}

const notAllowed = () => new DOMException("Permission denied", "NotAllowedError");

beforeEach(() => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  releaseMicStream();
  clearMicPermissionDenied();
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "mediaDevices");
  Reflect.deleteProperty(navigator, "permissions");
});

// ── Small checks ─────────────────────────────────────────────────────────────

describe("stream and context checks", () => {
  it("tells live, ended and muted streams apart", () => {
    const live = fakeStream();
    const ended = fakeStream("ended");
    const muted = fakeStream();
    muted.track.muted = true;
    expect(streamHasLiveAudio(live)).toBe(true);
    expect(streamHasLiveAudio(ended)).toBe(false);
    expect(streamHasLiveAudio(null)).toBe(false);
    expect(streamIsMuted(muted)).toBe(true);
    expect(streamIsMuted(live)).toBe(false);
    expect(streamIsMuted(ended)).toBe(false);
  });

  it("treats suspended and interrupted contexts as needing a resume", () => {
    expect(audioContextNeedsResume(asCtx(new FakeContext("suspended")))).toBe(true);
    expect(audioContextNeedsResume(asCtx(new FakeContext("interrupted")))).toBe(true);
    expect(audioContextNeedsResume(asCtx(new FakeContext("running")))).toBe(false);
    expect(audioContextNeedsResume(asCtx(new FakeContext("closed")))).toBe(false);
    expect(audioContextNeedsResume(null)).toBe(false);
  });
});

// ── The watcher ──────────────────────────────────────────────────────────────

describe("watchMediaResume", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("reports ended streams and stopped contexts once the page is back", () => {
    const reports: MediaResumeReport[] = [];
    const onHide = vi.fn();
    const watcher = watchMediaResume({ onResume: (r) => reports.push(r), onHide });
    const mic = fakeStream();
    const other = fakeStream();
    const stalled = new FakeContext("running");
    const fine = new FakeContext("running");
    watcher.watchStream(mic);
    watcher.watchStream(other);
    watcher.watchContext(asCtx(stalled));
    watcher.watchContext(asCtx(fine));

    setVisibility("hidden");
    expect(onHide).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    mic.track.end(); // iOS ends the track while we're away
    stalled.setState("interrupted");
    expect(reports).toHaveLength(0); // nothing while hidden

    setVisibility("visible");
    expect(reports).toHaveLength(0); // settles first
    vi.advanceTimersByTime(300);
    expect(reports).toHaveLength(1);
    const r = reports[0];
    expect(r.trigger).toBe("visible");
    expect(r.resumed).toBe(true);
    expect(r.hiddenForMs).toBeGreaterThanOrEqual(30_000);
    expect(r.endedStreams).toEqual([mic]);
    expect(r.stalledContexts).toEqual([stalled]);
    watcher.stop();
  });

  it("reports a track that ends or mutes while visible", () => {
    const onResume = vi.fn();
    const watcher = watchMediaResume({ onResume, settleMs: 50 });
    const mic = fakeStream();
    watcher.watchStream(mic);

    mic.track.setMuted(true);
    vi.advanceTimersByTime(60);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onResume.mock.calls[0][0]).toMatchObject({ trigger: "track", resumed: false, mutedStreams: [mic], endedStreams: [] });

    mic.track.end();
    vi.advanceTimersByTime(60);
    expect(onResume).toHaveBeenCalledTimes(2);
    expect(onResume.mock.calls[1][0]).toMatchObject({ trigger: "track", endedStreams: [mic], mutedStreams: [] });
    watcher.stop();
  });

  it("coalesces events into one report", () => {
    const onResume = vi.fn();
    const watcher = watchMediaResume({ onResume });
    const ctx = new FakeContext("running");
    watcher.watchContext(asCtx(ctx));
    ctx.setState("suspended");
    setVisibility("hidden");
    setVisibility("visible");
    ctx.setState("interrupted");
    vi.advanceTimersByTime(300);
    expect(onResume).toHaveBeenCalledTimes(1);
    // The page-level trigger wins over the context event that came first.
    expect(onResume.mock.calls[0][0]).toMatchObject({ trigger: "visible", resumed: true });
    watcher.stop();
  });

  it("reports a page restored from the back/forward cache, not a first load", () => {
    const onResume = vi.fn();
    const watcher = watchMediaResume({ onResume });
    const fresh = new Event("pageshow");
    Object.defineProperty(fresh, "persisted", { value: false });
    window.dispatchEvent(fresh);
    vi.advanceTimersByTime(300);
    expect(onResume).not.toHaveBeenCalled();

    const restored = new Event("pageshow");
    Object.defineProperty(restored, "persisted", { value: true });
    window.dispatchEvent(restored);
    vi.advanceTimersByTime(300);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onResume.mock.calls[0][0]).toMatchObject({ trigger: "pageshow", resumed: true });
    watcher.stop();
  });

  it("drops a closed context and stops listening after stop()", () => {
    const onResume = vi.fn();
    const watcher = watchMediaResume({ onResume });
    const ctx = new FakeContext("running");
    const mic = fakeStream();
    watcher.watchContext(asCtx(ctx));
    watcher.watchStream(mic);
    ctx.setState("closed");
    expect(watcher.check().stalledContexts).toEqual([]);

    watcher.stop();
    mic.track.end();
    setVisibility("hidden");
    setVisibility("visible");
    vi.advanceTimersByTime(1000);
    expect(onResume).not.toHaveBeenCalled();
    expect(watcher.check().endedStreams).toEqual([]); // nothing watched any more
  });

  it("unwatching a stream leaves it out of the report", () => {
    const watcher = watchMediaResume({ onResume: () => {} });
    const mic = fakeStream("ended");
    watcher.watchStream(mic);
    expect(watcher.check().endedStreams).toEqual([mic]);
    watcher.unwatchStream(mic);
    expect(watcher.check().endedStreams).toEqual([]);
    watcher.stop();
  });

  it("survives a handler that throws", () => {
    const onResume = vi.fn(() => {
      throw new Error("game bug");
    });
    const watcher = watchMediaResume({ onResume });
    setVisibility("hidden");
    setVisibility("visible");
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    setVisibility("hidden");
    setVisibility("visible");
    vi.advanceTimersByTime(300);
    expect(onResume).toHaveBeenCalledTimes(2);
    watcher.stop();
  });
});

// ── ensureMicStream ──────────────────────────────────────────────────────────

describe("ensureMicStream", () => {
  it("keeps the caller's live stream", async () => {
    const { gum } = installMedia(async () => fakeStream());
    const mine = fakeStream();
    const r = await ensureMicStream({ current: mine });
    expect(r).toMatchObject({ status: "ok", stream: mine, source: "current" });
    expect(gum).not.toHaveBeenCalled();
  });

  it("reuses the shared cached stream before asking the browser", async () => {
    const { gum } = installMedia(async () => fakeStream());
    const cached = fakeStream();
    cacheMicStream(cached);
    const r = await ensureMicStream({ current: fakeStream("ended") });
    expect(r).toMatchObject({ status: "ok", stream: cached, source: "cache" });
    expect(gum).not.toHaveBeenCalled();
  });

  it("re-acquires an ended stream, and caches it only when asked", async () => {
    const fresh = fakeStream();
    const { gum } = installMedia(async () => fresh);
    const r = await ensureMicStream({ current: fakeStream("ended") });
    expect(r).toMatchObject({ status: "ok", stream: fresh, source: "new" });
    expect(gum).toHaveBeenCalledWith({ audio: true });
    expect(getCachedMicStream()).toBeNull();

    releaseMicStream();
    const again = await ensureMicStream({ cache: true });
    expect(again.status).toBe("ok");
    expect(getCachedMicStream()).toBe(again.stream);
  });

  it("falls back to plain audio when the constraints are rejected", async () => {
    const fresh = fakeStream();
    const { gum } = installMedia(async (c) => {
      if (c.audio !== true) throw new DOMException("bad", "OverconstrainedError");
      return fresh;
    });
    const r = await ensureMicStream({ constraints: { echoCancellation: false } });
    expect(r).toMatchObject({ status: "ok", stream: fresh });
    expect(gum).toHaveBeenCalledTimes(2);
  });

  it("asks for a tap when the browser refuses without one, then remembers a refusal from the tap", async () => {
    const { gum } = installMedia(async () => {
      throw notAllowed();
    }, "prompt");
    const auto = await ensureMicStream();
    expect(auto.status).toBe("needs-gesture");
    expect(isMicPermissionDenied()).toBe(false);

    const tapped = await ensureMicStream({ fromGesture: true });
    expect(tapped).toMatchObject({ status: "denied", errorName: "NotAllowedError" });
    expect(isMicPermissionDenied()).toBe(true);

    gum.mockClear();
    const later = await ensureMicStream();
    expect(later.status).toBe("denied");
    expect(gum).not.toHaveBeenCalled(); // no re-prompt
  });

  it("still asks when the player taps to turn the mic on after a refusal", async () => {
    markMicPermissionDenied();
    const fresh = fakeStream();
    const { gum } = installMedia(async () => fresh, "granted");
    const r = await ensureMicStream({ fromGesture: true });
    expect(r.status).toBe("ok");
    expect(gum).toHaveBeenCalledTimes(1);
    expect(isMicPermissionDenied()).toBe(false);
  });

  it("does not prompt when the Permissions API says denied", async () => {
    const { gum } = installMedia(async () => fakeStream(), "denied");
    const r = await ensureMicStream();
    expect(r.status).toBe("denied");
    expect(gum).not.toHaveBeenCalled();
    expect(isMicPermissionDenied()).toBe(true);
  });

  it("treats a NotAllowedError as a refusal when the permission is denied", async () => {
    let state = "granted";
    installMedia(async () => {
      state = "denied";
      throw notAllowed();
    });
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query: vi.fn(async () => ({ state })) },
    });
    const r = await ensureMicStream();
    expect(r.status).toBe("denied");
  });

  it("doesn't open the mic while the page is hidden", async () => {
    const { gum } = installMedia(async () => fakeStream(), "granted");
    visibility = "hidden";
    const r = await ensureMicStream();
    expect(r.status).toBe("needs-gesture");
    expect(gum).not.toHaveBeenCalled();
  });

  it("reports hardware errors, missing APIs and insecure pages", async () => {
    installMedia(async () => {
      throw new DOMException("busy", "NotReadableError");
    });
    expect(await ensureMicStream()).toMatchObject({ status: "error", errorName: "NotReadableError" });

    Reflect.deleteProperty(navigator, "mediaDevices");
    expect((await ensureMicStream()).status).toBe("unsupported");

    Object.defineProperty(window, "isSecureContext", { configurable: true, value: false });
    expect((await ensureMicStream()).status).toBe("insecure");
  });

  it("never throws, even when getUserMedia throws synchronously", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () => {
          throw new TypeError("boom");
        },
      },
    });
    await expect(ensureMicStream()).resolves.toMatchObject({ status: "error" });
  });
});

// ── resumeAudioContext ───────────────────────────────────────────────────────

describe("resumeAudioContext", () => {
  it("handles missing, closed and running contexts", async () => {
    expect(await resumeAudioContext(null)).toBe("unavailable");
    expect(await resumeAudioContext(asCtx(new FakeContext("closed")))).toBe("closed");
    const running = new FakeContext("running");
    expect(await resumeAudioContext(asCtx(running))).toBe("running");
    expect(running.resume).not.toHaveBeenCalled();
  });

  it("resumes a suspended or interrupted context", async () => {
    const suspended = new FakeContext("suspended");
    expect(await resumeAudioContext(asCtx(suspended))).toBe("running");
    const interrupted = new FakeContext("interrupted");
    expect(await resumeAudioContext(asCtx(interrupted))).toBe("running");
    expect(interrupted.resume).toHaveBeenCalledTimes(1);
  });

  it("waits for the next tap when the browser won't resume without one", async () => {
    vi.useFakeTimers();
    const ctx = new FakeContext("suspended");
    ctx.resumeMode = "hang";
    const pending = resumeAudioContext(asCtx(ctx), { timeoutMs: 200 });
    await vi.advanceTimersByTimeAsync(250);
    expect(await pending).toBe("needs-gesture");

    ctx.resumeMode = "ok";
    document.body.dispatchEvent(new Event("pointerup", { bubbles: true }));
    expect(ctx.state).toBe("running");
    expect(ctx.resume).toHaveBeenCalledTimes(2);

    // Once running, later taps leave it alone.
    await Promise.resolve();
    document.body.dispatchEvent(new Event("pointerup", { bubbles: true }));
    expect(ctx.resume).toHaveBeenCalledTimes(2);
  });

  it("never throws when resume() throws", async () => {
    const ctx = new FakeContext("suspended");
    ctx.resumeMode = "throw";
    await expect(resumeAudioContext(asCtx(ctx))).resolves.toBe("needs-gesture");
    // A later tap still tries (and copes with the throw).
    ctx.resumeMode = "ok";
    document.body.dispatchEvent(new Event("keydown", { bubbles: true }));
    expect(ctx.state).toBe("running");
  });
});
