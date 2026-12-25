import { describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  parseVoicePreviewReply,
  VoicePreviewPlayer,
  type PreviewAudioElement,
  type VoicePreviewPlayerDeps,
} from "./newsBroadcastVoicePreview";

const CLIP = btoa("fake-mp3");

class FakeAudio implements PreviewAudioElement {
  src = "";
  paused = true;
  ended = false;
  refuse: string | null = null;
  private listeners = new Map<string, Array<() => void>>();

  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  emit(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  play() {
    if (this.refuse) {
      const error = new Error("refused");
      error.name = this.refuse;
      return Promise.reject(error);
    }
    this.paused = false;
    this.ended = false;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
  }
}

function setup() {
  const audio = new FakeAudio();
  const revoked: string[] = [];
  let n = 0;
  const deps: VoicePreviewPlayerDeps = {
    createAudio: () => audio,
    createUrl: () => `blob:${++n}`,
    revokeUrl: (url) => { revoked.push(url); },
  };
  const changes: Array<[string, boolean]> = [];
  const player = new VoicePreviewPlayer((voiceId, playing) => changes.push([voiceId, playing]), deps);
  return { audio, player, changes, revoked };
}

describe("parseVoicePreviewReply", () => {
  it("accepts ready, unavailable and rate_limited replies", () => {
    expect(parseVoicePreviewReply({ voicePresetId: "a", status: "ready", audio: CLIP, mimeType: "audio/wav", source: "curated" }))
      .toEqual({ voicePresetId: "a", status: "ready", audio: CLIP, mimeType: "audio/wav", source: "curated" });
    expect(parseVoicePreviewReply({ voicePresetId: "a", status: "unavailable" })).toEqual({ voicePresetId: "a", status: "unavailable" });
    expect(parseVoicePreviewReply({ voicePresetId: "a", status: "rate_limited" })).toEqual({ voicePresetId: "a", status: "rate_limited" });
  });

  it("rejects junk, demotes a ready reply without audio and cleans the MIME type", () => {
    expect(parseVoicePreviewReply(null)).toBeNull();
    expect(parseVoicePreviewReply({ status: "ready" })).toBeNull();
    expect(parseVoicePreviewReply({ voicePresetId: "a", status: "playing" })).toBeNull();
    expect(parseVoicePreviewReply({ voicePresetId: "a", status: "ready" })).toEqual({ voicePresetId: "a", status: "unavailable" });
    expect(parseVoicePreviewReply({ voicePresetId: "a", status: "ready", audio: CLIP, mimeType: "text/html" })?.mimeType).toBe("audio/mpeg");
  });
});

describe("base64ToBytes", () => {
  it("decodes base64 and refuses garbage", () => {
    expect(Array.from(base64ToBytes(btoa("hi")) ?? [])).toEqual([104, 105]);
    expect(base64ToBytes("***not base64***")).toBeNull();
    expect(base64ToBytes("")).toBeNull();
  });
});

describe("VoicePreviewPlayer", () => {
  it("stores clips once per voice and plays them from the start", async () => {
    const { audio, player, changes, revoked } = setup();
    expect(player.has("a")).toBe(false);
    expect(player.store("a", CLIP, "audio/mpeg")).toBe(true);
    expect(player.has("a")).toBe(true);
    expect(player.store("a", CLIP, "audio/mpeg")).toBe(true);
    expect(revoked).toEqual(["blob:1"]);

    expect(await player.play("a")).toBe("playing");
    expect(audio.src).toBe("blob:2");
    audio.emit("playing");
    expect(changes).toEqual([["a", true]]);

    audio.ended = true;
    audio.paused = true;
    audio.emit("ended");
    expect(changes).toEqual([["a", true], ["a", false]]);
    expect(player.playing).toBeNull();
  });

  it("switching voices stops the first and ignores its late pause event", async () => {
    const { audio, player, changes } = setup();
    player.store("a", CLIP, "audio/mpeg");
    player.store("b", CLIP, "audio/mpeg");

    await player.play("a");
    audio.emit("playing");
    await player.play("b");
    audio.emit("pause"); // the old clip's pause arrives after b started
    audio.emit("playing");

    expect(changes).toEqual([["a", true], ["a", false], ["b", true]]);
    expect(player.playing).toBe("b");
  });

  it("stop() reports the stop at once", async () => {
    const { player, changes } = setup();
    player.store("a", CLIP, "audio/mpeg");
    await player.play("a");
    player.stop();
    expect(changes).toEqual([["a", false]]);
    expect(player.playing).toBeNull();
  });

  it("reports a refused autoplay as blocked, other errors as failed", async () => {
    const { audio, player } = setup();
    player.store("a", CLIP, "audio/mpeg");
    audio.refuse = "NotAllowedError";
    expect(await player.play("a")).toBe("blocked");
    audio.refuse = "NotSupportedError";
    expect(await player.play("a")).toBe("failed");
    expect(await player.play("missing")).toBe("failed");
    expect(player.playing).toBeNull();
  });

  it("primes the element once with a silent clip", () => {
    const { audio, player, changes } = setup();
    const play = vi.spyOn(audio, "play");
    player.prime();
    player.prime();
    expect(play).toHaveBeenCalledTimes(1);
    expect(audio.src.startsWith("data:audio/wav;base64,")).toBe(true);
    audio.emit("playing");
    audio.emit("ended");
    expect(changes).toEqual([]);
  });

  it("refuses an undecodable clip and releases everything on destroy", () => {
    const { player, revoked } = setup();
    expect(player.store("a", "%%%", "audio/mpeg")).toBe(false);
    player.store("b", CLIP, "audio/mpeg");
    player.destroy();
    expect(revoked).toEqual(["blob:1"]);
    expect(player.has("b")).toBe(false);
  });
});
