/**
 * shaveYakFx.ts — Shave The Yak's sound effects, synthesised with WebAudio (no
 * audio files ship):
 *
 *   startClipper() / setClipperSpeed(v) / stopClipper()
 *                      phone: continuous electric clipper buzz modulated by
 *                      swipe speed (plus soft snip texture)
 *   playYakRankUp(r)   phone: rising sparkle chime on rank promotion (C → S)
 *   playYakSlip()      phone: cartoon wobble boing + low yak grumble on miss
 *   playYakSteady()    phone: relief chime when shaking steadies the yak
 *   playShutterClick() TV: mechanical camera shutter click on photo finish
 *   playYakFanfare()   TV: celebratory winner fanfare at round end
 */

import { createFxEngine } from "./webAudioFx";

export const YAK_SOUND_STORAGE_KEY = "gamma.shaveYak.sound";

interface Clipper {
  osc: OscillatorNode;
  sub: OscillatorNode;
  noiseSrc: AudioBufferSourceNode;
  filter: BiquadFilterNode;
  gain: GainNode;
  noiseGain: GainNode;
  ctx: AudioContext;
}

let clipper: Clipper | null = null;
let lastShutterAt = 0;

export function stopClipper(): void {
  const cl = clipper;
  clipper = null;
  if (!cl) return;
  const t = cl.ctx.currentTime;
  try {
    cl.gain.gain.setTargetAtTime(0.0001, t, 0.025);
    cl.noiseGain.gain.setTargetAtTime(0.0001, t, 0.025);
    cl.osc.stop(t + 0.12);
    cl.sub.stop(t + 0.12);
    cl.noiseSrc.stop(t + 0.12);
  } catch {
    // Already stopped.
  }
}

const fx = createFxEngine(YAK_SOUND_STORAGE_KEY, {
  masterVolume: 0.52,
  onDisable: stopClipper,
});

export function yakSoundEnabled(): boolean {
  return fx.isEnabled();
}

export function setYakSoundEnabled(on: boolean): void {
  fx.setEnabled(on);
}

export function resetYakSoundForTests(): void {
  lastShutterAt = 0;
  stopClipper();
  fx.resetForTests();
}

export function unlockYakAudio(): void {
  fx.unlock();
}

export function installYakAudioUnlock(): () => void {
  return fx.installUnlock();
}

/** Start the continuous electric clipper hum while swiping fur. */
export function startClipper(): void {
  if (clipper) return;
  const a = fx.ready();
  if (!a) return;
  const { c, out } = a;

  const osc = c.createOscillator();
  osc.type = "sawtooth";
  osc.frequency.value = 114;

  const sub = c.createOscillator();
  sub.type = "triangle";
  sub.frequency.value = 228;

  const filter = c.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.value = 780;
  filter.Q.value = 2.0;

  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, c.currentTime);
  gain.gain.setTargetAtTime(0.11, c.currentTime, 0.025);

  osc.connect(filter);
  sub.connect(filter);
  filter.connect(gain);
  gain.connect(out);

  // Soft high-passed snip texture while blades cut fur.
  const noiseSrc = c.createBufferSource();
  noiseSrc.buffer = fx.noiseBuffer(c);
  noiseSrc.loop = true;
  const nFilter = c.createBiquadFilter();
  nFilter.type = "bandpass";
  nFilter.frequency.value = 2600;
  nFilter.Q.value = 1.6;
  const noiseGain = c.createGain();
  noiseGain.gain.setValueAtTime(0.0001, c.currentTime);
  noiseGain.gain.setTargetAtTime(0.035, c.currentTime, 0.03);
  noiseSrc.connect(nFilter);
  nFilter.connect(noiseGain);
  noiseGain.connect(out);

  osc.start();
  sub.start();
  noiseSrc.start();

  clipper = { osc, sub, noiseSrc, filter, gain, noiseGain, ctx: c };
}

/** 0–1: modulate clipper pitch & bite as the razor moves across fur. */
export function setClipperSpeed(speed: number): void {
  if (!clipper) return;
  const v = Math.max(0, Math.min(1, speed));
  const t = clipper.ctx.currentTime;
  clipper.osc.frequency.setTargetAtTime(112 + v * 36, t, 0.04);
  clipper.sub.frequency.setTargetAtTime(224 + v * 72, t, 0.04);
  clipper.filter.frequency.setTargetAtTime(720 + v * 950, t, 0.04);
  clipper.gain.gain.setTargetAtTime(0.09 + v * 0.09, t, 0.03);
  clipper.noiseGain.gain.setTargetAtTime(0.025 + v * 0.07, t, 0.03);
}

/** Rank promotion chime: rises from C → B → A → S. */
export function playYakRankUp(rank: "S" | "A" | "B" | "C" | "D"): void {
  const base = rank === "S" ? 880 : rank === "A" ? 740 : rank === "B" ? 622 : 523;
  fx.tone({ freq: base, dur: 0.14, type: "triangle", vol: 0.18 });
  fx.tone({ freq: base * 1.25, dur: 0.2, type: "triangle", vol: 0.2, delay: 0.07 });
  if (rank === "S") {
    fx.tone({ freq: base * 1.5, dur: 0.3, type: "sine", vol: 0.22, delay: 0.14 });
  }
}

/** Comedic wobble boing + low yak grumble when a swipe slips off the fur. */
export function playYakSlip(): void {
  stopClipper();
  fx.tone({ freq: 290, endFreq: 135, dur: 0.18, type: "sine", vol: 0.22 });
  fx.tone({ freq: 140, endFreq: 215, dur: 0.16, type: "sine", vol: 0.18, delay: 0.09 });
  fx.tone({ freq: 92, endFreq: 74, dur: 0.22, type: "sawtooth", vol: 0.11, lowpass: 340, delay: 0.03 });
}

/** Crisp two-note settle chime when shaking steadies the yak. */
export function playYakSteady(): void {
  fx.tone({ freq: 587, dur: 0.11, type: "sine", vol: 0.16 });
  fx.tone({ freq: 880, dur: 0.18, type: "sine", vol: 0.18, delay: 0.07 });
}

/** Mechanical camera shutter click for the TV photo finish (throttled). */
export function playShutterClick(): void {
  const now = Date.now();
  if (now - lastShutterAt < 140) return;
  lastShutterAt = now;
  fx.noiseBurst({ dur: 0.035, filter: "highpass", from: 2800, to: 1600, q: 1.2, vol: 0.24, attack: 0.002 });
  fx.noiseBurst({ dur: 0.045, filter: "bandpass", from: 2200, to: 900, q: 1.5, vol: 0.2, delay: 0.045, attack: 0.002 });
  fx.tone({ freq: 180, endFreq: 85, dur: 0.05, type: "triangle", vol: 0.14, delay: 0.04 });
}

/** Celebratory TV winner fanfare at round end. */
export function playYakFanfare(): void {
  [523, 659, 784, 1047].forEach((f, i) =>
    fx.tone({ freq: f, dur: i === 3 ? 0.38 : 0.16, type: "triangle", vol: 0.2, delay: i * 0.085 }),
  );
}
