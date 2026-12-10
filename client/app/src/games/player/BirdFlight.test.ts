/** @vitest-environment jsdom */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { tick } from "svelte";
import BirdFlight from "./BirdFlight.svelte";
import { DEFAULT_PLAYER_STATE, type PlayerState } from "../../../../shared/types";

/** A room that records nothing: the phone only subscribes and sends. */
function fakeRoom() {
  return {
    sessionId: "p1",
    send: () => {},
    onMessage: () => () => {},
  };
}

const player = (motionPermission?: string): PlayerState =>
  ({ ...DEFAULT_PLAYER_STATE, id: "p1", name: "Avery", isConnected: true, motionPermission }) as PlayerState;

describe("Bird Flight phone: motion vs tap", () => {
  let target: HTMLElement | null = null;
  let component: BirdFlight | null = null;

  beforeAll(() => {
    // jsdom has no motion events; Android-style (no requestPermission) is the case under test.
    const g = globalThis as unknown as { DeviceMotionEvent?: unknown };
    if (!g.DeviceMotionEvent) g.DeviceMotionEvent = class {};
  });
  afterEach(() => {
    component?.$destroy();
    target?.remove();
    component = null;
    target = null;
  });

  const mount = (me: PlayerState) => {
    target = document.createElement("div");
    document.body.appendChild(target);
    component = new BirdFlight({ target, props: { room: fakeRoom() as never, me } });
    return target;
  };
  const input = (t: HTMLElement) => t.querySelector('[data-testid="bird-phone"]')?.getAttribute("data-input");

  it("flaps with motion when motion was granted in the lobby", async () => {
    const t = mount(player("granted"));
    await tick();
    expect(input(t)).toBe("motion");
  });

  it("switches to motion when the lobby's grant lands after the phone mounted", async () => {
    const t = mount(player(undefined));
    await tick();
    expect(input(t)).toBe("tap");
    component!.$set({ me: player("granted") });
    await tick();
    expect(input(t)).toBe("motion");
  });
});
