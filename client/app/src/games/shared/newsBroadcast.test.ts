import { describe, expect, it } from "vitest";
import {
  audioProgress,
  CAPTION_LEAD_MS,
  captionsProgress,
  describeParts,
  FALLBACK_MEDIA,
  isStockClipMedia,
  isStockFrame,
  mediaUrl,
  sameMedia,
  spokenWords,
  wordsReadAt,
  type MediaEntry,
} from "./newsBroadcast";

const klipy: MediaEntry = {
  provider: "klipy",
  providerAssetId: "42",
  label: "Cat",
  previewUrl: "https://static.example/cat.webp",
  playbackUrl: "https://static.example/cat.mp4",
  fallbackImageUrl: "https://static.example/cat.jpg",
  mimeType: "video/mp4",
};

const stock: MediaEntry = {
  provider: "gamma_stock",
  providerAssetId: "stock:dance-frog",
  label: "Frog drops the beat",
  previewUrl: "",
  playbackUrl: "",
  fallbackImageUrl: "/news-broadcast-default-frame.svg",
  mimeType: "application/x-gamma-stock-clip",
};

describe("news broadcast media helpers", () => {
  it("grids use the small preview, the air uses the clip", () => {
    expect(mediaUrl(klipy, "thumb")).toBe(klipy.previewUrl);
    expect(mediaUrl(klipy, "full")).toBe(klipy.playbackUrl);
    expect(mediaUrl(null)).toBe(FALLBACK_MEDIA.previewUrl);
  });

  it("tells stock clips and the stock frame apart", () => {
    expect(isStockClipMedia(stock)).toBe(true);
    expect(isStockClipMedia(klipy)).toBe(false);
    expect(isStockFrame(FALLBACK_MEDIA)).toBe(true);
    expect(isStockFrame(stock)).toBe(false);
    expect(sameMedia(stock, { ...stock })).toBe(true);
    expect(sameMedia(stock, null)).toBe(false);
  });
});

describe("news broadcast read-out pacing", () => {
  it("reads the spoken text, else headline + script", () => {
    expect(spokenWords({ spokenText: "A b. C d.", assignedHeadline: "x", script: "y" })).toEqual(["A", "b.", "C", "d."]);
    expect(spokenWords({ assignedHeadline: "Big news", script: "It happened." })).toEqual(["Big", "news", "It", "happened."]);
  });

  it("maps progress to words read", () => {
    expect(wordsReadAt(0, 10)).toBe(0);
    expect(wordsReadAt(0.5, 10)).toBe(5);
    expect(wordsReadAt(1.4, 10)).toBe(10);
    expect(wordsReadAt(Number.NaN, 10)).toBe(0);
  });

  it("captions wait for the lower third, then finish before the segment ends", () => {
    expect(captionsProgress(CAPTION_LEAD_MS - 1, 8_000)).toBe(0);
    expect(captionsProgress(8_000 * 0.9, 8_000)).toBe(1);
    const mid = captionsProgress(4_000, 8_000);
    expect(mid).toBeGreaterThan(0.4);
    expect(mid).toBeLessThan(0.6);
  });

  it("audio progress needs a real duration", () => {
    expect(audioProgress(2, 4)).toBe(0.5);
    expect(audioProgress(1, Number.NaN)).toBeNull();
    expect(audioProgress(1, 0)).toBeNull();
  });

  it("describes stood-in parts", () => {
    expect(describeParts(["script"])).toBe("script");
    expect(describeParts(["script", "visual", "logo"])).toBe("script, visual and logo");
    expect(describeParts([])).toBe("");
  });
});
