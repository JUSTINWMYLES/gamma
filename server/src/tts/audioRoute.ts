/**
 * GET /api/tts/audio/:id — a News Broadcast speech clip for the TV.
 *
 * Supports single byte ranges (206), which Safari needs to play and seek
 * media, and which a TV rejoining mid-segment uses to resume.
 */
import type { RequestHandler } from "express";
import { fetchTTSArtifact } from "./index";

const CLIP_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,127})$/;

/** One `bytes=` range against a body of `size` bytes; null = whole body, "invalid" = 416. */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null; // multi-range or odd: send everything
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

export const handleTTSAudio: RequestHandler = async (req, res) => {
  const id = String(req.params.jobId ?? "").trim();
  if (!CLIP_ID_PATTERN.test(id)) {
    res.status(400).json({ error: "invalid clip id" });
    return;
  }
  const clip = await fetchTTSArtifact(id);
  if (!clip.ok) {
    res.status(clip.status).json({ error: clip.error });
    return;
  }

  const size = clip.bytes.byteLength;
  res.setHeader("Content-Type", clip.contentType);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", clip.cacheControl ?? "private, max-age=3600");
  res.setHeader("X-Content-Type-Options", "nosniff");

  const range = parseByteRange(req.headers.range, size);
  if (range === "invalid") {
    res.setHeader("Content-Range", `bytes */${size}`);
    res.status(416).end();
    return;
  }
  if (range) {
    res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    res.setHeader("Content-Length", String(range.end - range.start + 1));
    res.status(206).end(clip.bytes.subarray(range.start, range.end + 1));
    return;
  }
  res.setHeader("Content-Length", String(size));
  res.status(200).end(clip.bytes);
};
