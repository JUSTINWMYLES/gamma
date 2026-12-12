import { afterEach, describe, expect, it } from "vitest";
import { clearDubDraft, dubDraftKey, peekDubDraft, saveDubDraft, type DubDraft } from "./dubDraft";

function draft(gifUrl = "https://clips.example/a.gif"): DubDraft {
  return {
    blob: new Blob(["take"], { type: "audio/webm" }),
    audioBase64: "dGFrZQ==",
    mimeType: "audio/webm",
    durationSecs: 2.5,
    gifUrl,
  };
}

afterEach(() => clearDubDraft());

describe("dubDraft", () => {
  it("keys by room code, player and round", () => {
    expect(dubDraftKey(" abcd ", "Sam", 2)).toBe("ABCD|Sam|2");
    expect(dubDraftKey("ABCD", "Sam", "practice")).toBe("ABCD|Sam|practice");
    expect(dubDraftKey("ABCD", "Sam", 2)).not.toBe(dubDraftKey("ABCD", "Sam", 3));
  });

  it("gives the take back only under the same key", () => {
    const key = dubDraftKey("ABCD", "Sam", 1);
    const take = draft();
    saveDubDraft(key, take);
    expect(peekDubDraft(key)).toBe(take);
    expect(peekDubDraft(dubDraftKey("ABCD", "Sam", 2))).toBeNull();
    expect(peekDubDraft(dubDraftKey("ABCD", "Alex", 1))).toBeNull();
    expect(peekDubDraft(dubDraftKey("WXYZ", "Sam", 1))).toBeNull();
    // Peeking doesn't consume it (a remount may look twice).
    expect(peekDubDraft(key)).toBe(take);
  });

  it("keeps one take: a new one replaces the old", () => {
    const first = dubDraftKey("ABCD", "Sam", 1);
    const second = dubDraftKey("ABCD", "Sam", 2);
    saveDubDraft(first, draft("a"));
    saveDubDraft(second, draft("b"));
    expect(peekDubDraft(first)).toBeNull();
    expect(peekDubDraft(second)?.gifUrl).toBe("b");
  });

  it("clears by key, or everything", () => {
    const key = dubDraftKey("ABCD", "Sam", 1);
    saveDubDraft(key, draft());
    clearDubDraft(dubDraftKey("ABCD", "Sam", 9));
    expect(peekDubDraft(key)).not.toBeNull();
    clearDubDraft(key);
    expect(peekDubDraft(key)).toBeNull();

    saveDubDraft(key, draft());
    clearDubDraft();
    expect(peekDubDraft(key)).toBeNull();
  });
});
