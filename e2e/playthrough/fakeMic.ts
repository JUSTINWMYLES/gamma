/**
 * e2e/playthrough/fakeMic.ts
 *
 * WAV files for Chromium's fake microphone
 * (--use-file-for-fake-audio-capture, which loops the file). Generated at
 * run time so no recordings need to live in the repo:
 *
 *  - clap:  audio/disco_clap.wav (a Sound Replication target) as 16-bit mono,
 *           then 1 s of silence, so the mic hears a clap every ~1.4 s.
 *  - noise: two 1 s puffs of noise in 3 s, loud enough to read as blowing.
 */
import fs from "fs";
import path from "path";

const REPO = path.resolve(__dirname, "../..");

function wav16(samples: Int16Array, rate: number): Buffer {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Read an integer-PCM WAV (16/24/32-bit, any channel count) as mono floats. */
function readPcm(file: string): { rate: number; mono: Float32Array } {
  const b = fs.readFileSync(file);
  let off = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      channels = b.readUInt16LE(body + 2);
      rate = b.readUInt32LE(body + 4);
      bits = b.readUInt16LE(body + 14);
    } else if (id === "data") {
      const bytes = bits / 8;
      const frames = Math.floor(size / (bytes * channels));
      const mono = new Float32Array(frames);
      const full = 2 ** (bits - 1);
      for (let f = 0; f < frames; f++) {
        let acc = 0;
        for (let c = 0; c < channels; c++) acc += b.readIntLE(body + (f * channels + c) * bytes, bytes);
        mono[f] = acc / channels / full;
      }
      return { rate, mono };
    }
    off = body + size + (size % 2);
  }
  throw new Error(`no PCM data in ${file}`);
}

function clap(): Buffer {
  const { rate, mono } = readPcm(path.join(REPO, "audio/disco_clap.wav"));
  const out = new Int16Array(mono.length + rate);
  for (let i = 0; i < mono.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(mono[i] * 32768)));
  return wav16(out, rate);
}

function noise(): Buffer {
  const rate = 44100;
  const out = new Int16Array(rate * 3);
  let seed = 1234567; // fixed seed: the same file every run
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  const puff = (t: number, start: number) => {
    const u = t - start;
    if (u < 0 || u > 1) return 0;
    return Math.min(1, u / 0.15, (1 - u) / 0.2); // 150 ms in, hold, 200 ms out
  };
  for (let i = 0; i < out.length; i++) {
    const t = i / rate;
    const level = 0.002 + 0.36 * Math.max(puff(t, 0.15), puff(t, 1.65));
    out[i] = Math.round(rnd() * level * 32767);
  }
  return wav16(out, rate);
}

/** Write the fake mic file into dir and return its path. */
export function writeFakeMic(kind: "clap" | "noise", dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `fake-mic-${kind}.wav`);
  fs.writeFileSync(file, kind === "clap" ? clap() : noise());
  return file;
}
