/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi } from "vitest";
import { tap, isTapMovement, TAP_MOVE_TOLERANCE_PX, SUPPRESS_CLICK_WINDOW_MS } from "./tapAction";

describe("isTapMovement", () => {
  it("treats a touch that stays put as a tap", () => {
    expect(isTapMovement(100, 200, 100, 200)).toBe(true);
  });

  it("treats small movement within tolerance as a tap", () => {
    expect(isTapMovement(100, 200, 105, 204)).toBe(true);
  });

  it("rejects movement beyond the default tolerance as a swipe", () => {
    expect(isTapMovement(100, 200, 130, 200)).toBe(false); // 30px > 10
  });

  it("honours a custom tolerance", () => {
    expect(isTapMovement(100, 200, 130, 200, 40)).toBe(true);
  });

  it("uses hypotenuse distance, not per-axis", () => {
    // 6px x + 6px y = ~8.5px < 10 → tap
    expect(isTapMovement(0, 0, 6, 6)).toBe(true);
    // 8px x + 8px y = ~11.3px > 10 → swipe
    expect(isTapMovement(0, 0, 8, 8)).toBe(false);
  });

  it("default tolerance is 10px", () => {
    expect(TAP_MOVE_TOLERANCE_PX).toBe(10);
  });
});

describe("tap action (click fallback)", () => {
  it("fires the handler on a mouse click", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  it("update() swaps the handler without re-binding", () => {
    const el = document.createElement("button");
    const h1 = vi.fn();
    const h2 = vi.fn();
    const api = tap(el, h1);
    api.update(h2);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(h1).not.toHaveBeenCalled();
    expect(h2).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  it("destroy() removes the click listener", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    api.destroy();
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(handler).not.toHaveBeenCalled();
  });
});

// ── Touch path ──────────────────────────────────────────────────────────────
// This is the path the iOS/Google-app fix depends on: GSA delivers touchend
// (but not click), so the handler must fire from touchend. jsdom supports
// TouchEvent construction with plain-object touch dicts, so we exercise the
// real onTouchStart/onTouchEnd code here — not just the isTapMovement helper.

interface TouchDict { clientX: number; clientY: number; identifier: number; }

function touchEvent(
  type: "touchstart" | "touchend" | "touchcancel",
  opts: { touches?: TouchDict[]; changedTouches?: TouchDict[] },
): TouchEvent {
  return new TouchEvent(type, {
    touches: opts.touches ?? [],
    changedTouches: opts.changedTouches ?? [],
    bubbles: true,
    cancelable: true,
  });
}

const T0: TouchDict = { clientX: 50, clientY: 50, identifier: 0 };

describe("tap action (touch path)", () => {
  it("fires the handler on touchstart→touchend at the same point", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  it("rejects a swipe (touchend far from touchstart)", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [{ clientX: 150, clientY: 50, identifier: 0 }] }));
    expect(handler).not.toHaveBeenCalled();
    api.destroy();
  });

  it("does not double-fire on the synthesized click after touchend", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(handler).toHaveBeenCalledTimes(1); // not 2 — click was suppressed
    api.destroy();
  });

  it("stopPropagation on touchend keeps the document shim from double-firing", () => {
    const parent = document.createElement("div");
    const el = document.createElement("button");
    parent.appendChild(el);
    const handler = vi.fn();
    const api = tap(el, handler);
    let parentHeard = false;
    parent.addEventListener("touchend", () => { parentHeard = true; });
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(parentHeard).toBe(false);
    api.destroy();
  });

  it("ignores touchend while another finger is still down", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", {
      changedTouches: [T0],
      touches: [{ clientX: 120, clientY: 120, identifier: 1 }], // second finger still down
    }));
    expect(handler).not.toHaveBeenCalled();
    api.destroy();
  });

  it("fires even if touchstart was missed (GSA quirk fallback)", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    // No touchstart dispatched — armed is false. The hardened onTouchEnd still
    // fires (zero-movement) because no fingers remain down.
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  it("fires when touchend has an empty changedTouches (GSA quirk fallback)", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [], touches: [] }));
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  it("exposes __gammaTapHandler so the global shim can invoke it directly", () => {
    const el = document.createElement("button") as HTMLElement & { __gammaTapHandler?: () => void };
    const handler = vi.fn();
    const api = tap(el, handler);
    expect(typeof el.__gammaTapHandler).toBe("function");
    el.__gammaTapHandler!();
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
    expect(el.__gammaTapHandler).toBeUndefined();
  });

  it("update() refreshes __gammaTapHandler", () => {
    const el = document.createElement("button") as HTMLElement & { __gammaTapHandler?: () => void };
    const h1 = vi.fn();
    const h2 = vi.fn();
    const api = tap(el, h1);
    api.update(h2);
    el.__gammaTapHandler!();
    expect(h1).not.toHaveBeenCalled();
    expect(h2).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  // ── touchcancel path (iOS Safari scroll-claim) ──────────────────────────────
  // iOS can cancel a touch instead of ending it when the scroll gesture
  // recognizer claims a tap inside an overflow:auto container. The handler must
  // still fire for a still-armed, within-tolerance cancel.

  it("fires the handler on touchstart→touchcancel at the same point", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchcancel", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  it("rejects a swipe that is cancelled (touchcancel far from touchstart)", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchcancel", { changedTouches: [{ clientX: 150, clientY: 50, identifier: 0 }] }));
    expect(handler).not.toHaveBeenCalled();
    api.destroy();
  });

  it("ignores a trailing touchend after touchcancel already fired", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchcancel", { changedTouches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1); // not 2
    api.destroy();
  });

  it("stopPropagation on the trailing touchend after touchcancel keeps the shim from double-firing", () => {
    const parent = document.createElement("div");
    const el = document.createElement("button");
    parent.appendChild(el);
    const handler = vi.fn();
    const api = tap(el, handler);
    let parentHeard = false;
    parent.addEventListener("touchend", () => { parentHeard = true; });
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchcancel", { changedTouches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(parentHeard).toBe(false); // the trailing touchend must not bubble to the shim
    api.destroy();
  });

  it("does not fire when a multi-touch gesture ends over the button (disarmed)", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    // Two fingers land → disarmed.
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0, { clientX: 120, clientY: 120, identifier: 1 }] }));
    // First finger lifts, second still down.
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0], touches: [{ clientX: 120, clientY: 120, identifier: 1 }] }));
    // Final lift over the button — must NOT fire via the GSA fallback.
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [{ clientX: 120, clientY: 120, identifier: 1 }] }));
    expect(handler).not.toHaveBeenCalled();
    api.destroy();
  });

  it("resets multi-touch disarm on the next single-touch gesture", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0, { clientX: 120, clientY: 120, identifier: 1 }] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [{ clientX: 120, clientY: 120, identifier: 1 }] }));
    expect(handler).not.toHaveBeenCalled();
    // Next gesture is a clean single-finger tap.
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
  });

  it("expires click suppression after the window (stale suppression can't swallow a later click)", () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    // A click arriving within the window is suppressed (double-fire guard).
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(handler).toHaveBeenCalledTimes(1);
    // After the window expires, a legitimate click fires the handler.
    vi.advanceTimersByTime(SUPPRESS_CLICK_WINDOW_MS + 50);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(handler).toHaveBeenCalledTimes(2);
    api.destroy();
    vi.useRealTimers();
  });

  it("resets firedByCancel on the next touchstart (a later tap still fires)", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    // First gesture: cancelled → fires.
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchcancel", { changedTouches: [T0] }));
    // Second gesture: normal touchend → must fire again.
    el.dispatchEvent(touchEvent("touchstart", { touches: [T0] }));
    el.dispatchEvent(touchEvent("touchend", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(2);
    api.destroy();
  });

  it("fires on touchcancel even if touchstart was missed (GSA fallback path)", () => {
    const el = document.createElement("button");
    const handler = vi.fn();
    const api = tap(el, handler);
    el.dispatchEvent(touchEvent("touchcancel", { changedTouches: [T0] }));
    expect(handler).toHaveBeenCalledTimes(1);
    api.destroy();
  });
});