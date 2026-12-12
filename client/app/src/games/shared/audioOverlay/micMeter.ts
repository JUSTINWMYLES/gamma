/**
 * micMeter.ts — a live level meter on the phone's mic stream while the
 * dubber records. The stream feeds an AnalyserNode and then a silent gain to
 * the speakers (so the graph runs without echoing the mic back).
 *
 * Browsers start an AudioContext suspended until a gesture: call `resume()`
 * from the record button's press. A call or a background can leave it
 * suspended or interrupted again; `resume()` handles both.
 */
import { resumeAudioContext } from "../../../lib/mediaResume";
import { configureMeterAnalyser, createAudioContext, readMeterBars } from "./levels";

export class MicMeter {
  private ctx: AudioContext | null;
  private analyser: AnalyserNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private sink: GainNode | null = null;
  private scratch: Uint8Array<ArrayBuffer> | null = null;

  constructor(stream: MediaStream) {
    this.ctx = createAudioContext();
    if (!this.ctx) return;
    try {
      this.analyser = this.ctx.createAnalyser();
      configureMeterAnalyser(this.analyser);
      this.scratch = new Uint8Array(this.analyser.frequencyBinCount);
      this.source = this.ctx.createMediaStreamSource(stream);
      this.sink = this.ctx.createGain();
      this.sink.gain.value = 0;
      this.source.connect(this.analyser);
      this.analyser.connect(this.sink);
      this.sink.connect(this.ctx.destination);
    } catch {
      this.close();
    }
    this.resume();
  }

  resume(): void {
    void resumeAudioContext(this.ctx);
  }

  /** The meter's AudioContext (null where Web Audio is missing or after close). */
  get context(): AudioContext | null {
    return this.ctx;
  }

  /** Fill `out` with 0–1 levels; false when the meter isn't running. */
  readLevels(out: Float32Array): boolean {
    if (!this.ctx || this.ctx.state !== "running" || !this.scratch) return false;
    return readMeterBars(this.analyser, this.scratch, out);
  }

  close(): void {
    try { this.source?.disconnect(); } catch { /* already gone */ }
    try { this.sink?.disconnect(); } catch { /* already gone */ }
    this.source = null;
    this.sink = null;
    this.analyser = null;
    if (this.ctx) void this.ctx.close().catch(() => {});
    this.ctx = null;
  }
}
