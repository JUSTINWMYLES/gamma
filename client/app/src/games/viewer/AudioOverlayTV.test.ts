/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";

// The TV's audio engine: record what it is asked to keep and play.
const dub = vi.hoisted(() => ({
  cache: vi.fn(async () => "blob:dub"),
  has: vi.fn(() => false),
  play: vi.fn(async () => "playing"),
  stop: vi.fn(),
  dispose: vi.fn(),
  unlock: vi.fn(),
  blip: vi.fn(),
  readLevels: vi.fn(() => false),
}));
vi.mock("../shared/audioOverlay/dubAudio", () => ({ DubAudio: vi.fn(() => dub) }));
vi.mock("../../../../shared/colyseusClient", () => ({ getServerHttpBaseUrl: vi.fn(async () => "") }));
// Vitest resolves `svelte` to its SSR entry, where onMount is a no-op; the TV
// subscribes to the room in onMount, so give it the client lifecycle.
vi.mock("svelte", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("svelte");
  const client = await vi.importActual<Record<string, unknown>>("svelte/internal");
  return { ...actual, onMount: client.onMount, onDestroy: client.onDestroy, createEventDispatcher: client.createEventDispatcher };
});

import AudioOverlayTV from "./AudioOverlayTV.svelte";

/** A room the TV only listens to (displays never send). */
function fakeRoom() {
  const handlers = new Map<string, (data: unknown) => void>();
  return {
    send: vi.fn(),
    onMessage: (type: string, cb: (data: unknown) => void) => {
      handlers.set(type, cb);
      return () => handlers.delete(type);
    },
    emit: (type: string, data: unknown) => handlers.get(type)?.(data),
  };
}

describe("Audio Overlay TV: a mid-round (re)join", () => {
  let target: HTMLElement | null = null;
  let component: AudioOverlayTV | null = null;
  const mount = () => {
    const room = fakeRoom();
    target = document.createElement("div");
    document.body.appendChild(target);
    component = new AudioOverlayTV({ target, props: { room: room as never, state: { players: new Map() } as never } });
    return room;
  };
  afterEach(() => {
    component?.$destroy();
    target?.remove();
    component = null;
    target = null;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("keeps the dubs the server re-sends, for the voting reel and the encore", () => {
    const room = mount();
    room.emit("dub_audio", { entryNumber: 1, audioBase64: "QUFB", audioMimeType: "audio/mp4" });
    room.emit("dub_audio", { entryNumber: 2, audioClipPath: "/api/audio-overlay/clips/c2", audioMimeType: "audio/webm" });
    room.emit("dub_audio", { entryNumber: 3 }); // no audio: nothing to keep
    room.emit("dub_audio", { audioBase64: "QUFB" }); // no entry number

    expect(dub.cache).toHaveBeenCalledTimes(2);
    expect(dub.cache).toHaveBeenCalledWith(1, expect.objectContaining({ audioBase64: "QUFB", audioMimeType: "audio/mp4" }));
    expect(dub.cache).toHaveBeenCalledWith(2, expect.objectContaining({ audioClipPath: "/api/audio-overlay/clips/c2" }));
    expect(room.send).not.toHaveBeenCalled();
  });

  it("plays the winner's encore even when its audio is still on the way", async () => {
    vi.useFakeTimers();
    const room = mount();
    dub.has.mockReturnValue(false); // a clip-proxy fetch still in flight
    room.emit("round_result", {
      winner: "p1",
      scores: { p1: 225 },
      category: "animals",
      entries: [{ playerId: "p1", playerName: "Alex", entryNumber: 2, gifUrl: "stock:cat", gifLabel: "Cat", voteCount: 2 }],
    });
    await vi.advanceTimersByTimeAsync(1_300);
    expect(dub.play).toHaveBeenCalledWith(2, expect.anything());
  });
});
