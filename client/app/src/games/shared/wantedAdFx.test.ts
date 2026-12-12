import { afterEach, describe, expect, it, vi } from "vitest";

function storageMock(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => (data.has(k) ? (data.get(k) as string) : null),
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    data,
  };
}

/** A fresh copy of the module (its switch is cached per module instance). */
async function freshFx() {
  vi.resetModules();
  return import("./wantedAdFx");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("wantedAdFx switch", () => {
  it("is on by default and remembers being turned off", async () => {
    const store = storageMock();
    vi.stubGlobal("localStorage", store);
    let fx = await freshFx();
    expect(fx.wantedSoundEnabled()).toBe(true);
    fx.setWantedSoundEnabled(false);
    expect(fx.wantedSoundEnabled()).toBe(false);
    expect(store.data.get("gamma.wantedAd.sound")).toBe("off");

    fx = await freshFx();
    expect(fx.wantedSoundEnabled()).toBe(false);
    fx.setWantedSoundEnabled(true);
    expect(store.data.get("gamma.wantedAd.sound")).toBe("on");
  });

  it("falls back to on when storage is blocked", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    const fx = await freshFx();
    expect(fx.wantedSoundEnabled()).toBe(true);
    expect(() => fx.setWantedSoundEnabled(false)).not.toThrow();
    expect(fx.wantedSoundEnabled()).toBe(false);
  });

  it("every cue is a silent no-op without WebAudio", async () => {
    vi.stubGlobal("localStorage", storageMock());
    const fx = await freshFx();
    expect(() => {
      fx.unlockWantedAudio();
      fx.installWantedAudioUnlock()();
      fx.playPinThunk();
      fx.playStamp();
      fx.playWinnerSting();
      fx.playConfirm();
    }).not.toThrow();
  });
});

describe("cue timing and replay guards", () => {
  it("lands each cue with its animation", async () => {
    const { cueDelayMs } = await freshFx();
    // The tack pops on at ~330 ms (its delay survives reduced motion).
    expect(cueDelayMs("pin", false)).toBeGreaterThanOrEqual(330);
    expect(cueDelayMs("pin", true)).toBe(330);
    // The stamp hits the paper ~60 % into its 340 ms thump; instant when reduced.
    expect(cueDelayMs("stamp", false)).toBeLessThan(340);
    expect(cueDelayMs("stamp", true)).toBe(0);
    // The sting follows the stamp.
    expect(cueDelayMs("sting", false)).toBeGreaterThan(cueDelayMs("stamp", false) + 340);
    expect(cueDelayMs("sting", true)).toBeGreaterThan(cueDelayMs("stamp", true));
  });

  it("a gate lets each key through once", async () => {
    const { createCueGate } = await freshFx();
    const gate = createCueGate(3);
    expect(gate("round:1:pin:0")).toBe(true);
    expect(gate("round:1:pin:0")).toBe(false);
    expect(gate("round:1:pin:1")).toBe(true);
    expect(gate("practice:1:pin:0")).toBe(true);
    // Bounded memory: the oldest key falls out.
    expect(gate("round:1:result")).toBe(true);
    expect(gate("round:1:pin:0")).toBe(true);
  });

  it("cue timers fire in order and can all be cancelled", async () => {
    vi.useFakeTimers();
    const { createCueTimers } = await freshFx();
    const cues = createCueTimers();
    const fired: string[] = [];
    cues.after(190, () => fired.push("stamp"));
    cues.after(640, () => fired.push("sting"));
    vi.advanceTimersByTime(200);
    expect(fired).toEqual(["stamp"]);
    cues.clear();
    vi.advanceTimersByTime(1000);
    expect(fired).toEqual(["stamp"]);
  });
});
