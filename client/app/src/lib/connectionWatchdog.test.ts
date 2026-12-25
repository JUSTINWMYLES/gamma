/**
 * @vitest-environment jsdom
 *
 * RES-04: the heartbeat watchdog, on its own and wired into a room.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConnectionWatchdog, HEARTBEAT_SILENCE_MS, RESUME_GRACE_MS } from "./connectionWatchdog";
import { wireRoom } from "./roomConnector";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("createConnectionWatchdog", () => {
  it("never fires before the first heartbeat (older servers send none)", () => {
    const onDead = vi.fn();
    const dog = createConnectionWatchdog(onDead, { isVisible: () => true });
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS * 10);
    expect(onDead).not.toHaveBeenCalled();
    dog.stop();
  });

  it("fires once after the silence window while visible", () => {
    const onDead = vi.fn();
    const dog = createConnectionWatchdog(onDead, { isVisible: () => true });
    dog.heard();
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS - 1_000);
    expect(onDead).not.toHaveBeenCalled();
    dog.heard();
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS - 1_000);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(onDead).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS * 3);
    expect(onDead).toHaveBeenCalledTimes(1);
  });

  it("ignores time spent hidden and gives a resumed page a grace", () => {
    const onDead = vi.fn();
    let visible = true;
    const dog = createConnectionWatchdog(onDead, { isVisible: () => visible });
    dog.heard();
    visible = false;
    vi.advanceTimersByTime(5 * 60_000);
    expect(onDead).not.toHaveBeenCalled();

    visible = true;
    vi.advanceTimersByTime(RESUME_GRACE_MS - 1_500);
    expect(onDead).not.toHaveBeenCalled();
    // The poll notices the page is visible again within a second (the
    // visibilitychange listener does it at once in a browser).
    vi.advanceTimersByTime(3_000);
    expect(onDead).toHaveBeenCalledTimes(1);
  });

  it("a beat after resuming keeps the connection", () => {
    const onDead = vi.fn();
    let visible = false;
    const dog = createConnectionWatchdog(onDead, { isVisible: () => visible });
    dog.heard();
    vi.advanceTimersByTime(60_000);
    visible = true;
    vi.advanceTimersByTime(3_000);
    dog.heard();
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS - 1_000);
    expect(onDead).not.toHaveBeenCalled();
    dog.stop();
  });

  it("stop() disarms it", () => {
    const onDead = vi.fn();
    const dog = createConnectionWatchdog(onDead, { isVisible: () => true });
    dog.heard();
    dog.stop();
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS * 3);
    expect(onDead).not.toHaveBeenCalled();
  });
});

describe("wireRoom heartbeat", () => {
  function fakeRoom() {
    const messages = new Map<string, (payload?: unknown) => void>();
    let leave: ((code: number) => void) | null = null;
    const room = {
      onStateChange: vi.fn(),
      onError: vi.fn(),
      onMessage: (type: string, cb: (payload?: unknown) => void) => messages.set(type, cb),
      onLeave: (cb: (code: number) => void) => { leave = cb; },
      removeAllListeners: vi.fn(),
      leave: vi.fn(() => Promise.resolve(1000)),
    };
    return {
      room,
      message: (type: string, payload?: unknown) => messages.get(type)?.(payload),
      close: (code: number) => leave?.(code),
    };
  }

  it("treats a silent socket as dropped and leaves without consent", () => {
    const fake = fakeRoom();
    const onLeave = vi.fn();
    wireRoom(fake.room as never, { onStateChange: vi.fn(), onServerMessage: vi.fn(), onLeave }, { isVisible: () => true });
    fake.message("hb");
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS + 2_000);
    expect(onLeave).toHaveBeenCalledWith("Lost connection to the game server.", "dropped");
    expect(fake.room.leave).toHaveBeenCalledWith(false);
    expect(fake.room.removeAllListeners).toHaveBeenCalled();
  });

  it("keeps quiet while heartbeats arrive, and stops on a real close", () => {
    const fake = fakeRoom();
    const onLeave = vi.fn();
    const cleanup = wireRoom(fake.room as never, { onStateChange: vi.fn(), onServerMessage: vi.fn(), onLeave }, { isVisible: () => true });
    for (let i = 0; i < 10; i++) {
      fake.message("hb");
      vi.advanceTimersByTime(4_000);
    }
    expect(onLeave).not.toHaveBeenCalled();
    fake.close(1006);
    expect(onLeave).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HEARTBEAT_SILENCE_MS * 3);
    expect(onLeave).toHaveBeenCalledTimes(1);
    cleanup();
  });
});
