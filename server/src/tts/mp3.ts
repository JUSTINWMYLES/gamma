/**
 * Playing time of an MP3 clip, by walking its frame headers (exact for CBR
 * and VBR). Both engines return MPEG Layer III; News Broadcast sizes each
 * on-air segment from this.
 */

const BITRATES_KBPS: Record<"v1" | "v2", readonly number[]> = {
  v1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES: Record<number, readonly number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
};

/** Bytes to skip for a leading ID3v2 tag. */
function id3Length(buf: Buffer): number {
  if (buf.length < 10 || buf.toString("latin1", 0, 3) !== "ID3") return 0;
  const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  const footer = (buf[5] & 0x10) !== 0 ? 10 : 0;
  return 10 + size + footer;
}

/** Duration in ms, or undefined when no Layer III frame is found. */
export function mp3DurationMs(buf: Buffer): number | undefined {
  let offset = id3Length(buf);
  let seconds = 0;
  let frames = 0;
  // Resync budget: junk between frames is skipped, but a non-MP3 buffer
  // must not cost a full byte-by-byte scan.
  let resyncBytes = 0;
  while (offset + 4 <= buf.length) {
    const b1 = buf[offset + 1];
    const b2 = buf[offset + 2];
    const version = (b1 >> 3) & 0x03;
    const layer = (b1 >> 1) & 0x03;
    const bitrateIndex = (b2 >> 4) & 0x0f;
    const rateIndex = (b2 >> 2) & 0x03;
    const synced = buf[offset] === 0xff && (b1 & 0xe0) === 0xe0;
    if (!synced || version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) {
      offset++;
      if (++resyncBytes > 4096) break;
      continue;
    }
    const mpeg1 = version === 3;
    const bitrate = BITRATES_KBPS[mpeg1 ? "v1" : "v2"][bitrateIndex] * 1000;
    const sampleRate = SAMPLE_RATES[version][rateIndex];
    const padding = (b2 >> 1) & 0x01;
    const samples = mpeg1 ? 1152 : 576;
    const frameLength = Math.floor(((mpeg1 ? 144 : 72) * bitrate) / sampleRate) + padding;
    if (frameLength < 4) break;
    seconds += samples / sampleRate;
    frames++;
    offset += frameLength;
  }
  return frames > 0 ? Math.round(seconds * 1000) : undefined;
}
