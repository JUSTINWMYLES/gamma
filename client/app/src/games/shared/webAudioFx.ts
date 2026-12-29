/**
 * webAudioFx.ts — Shared Web Audio synthesis engine for per-game sound effects.
 *
 * Each game creates its own isolated engine with a per-device localStorage key
 * (`gamma.<game>.sound`, on by default), deterministic noise buffer (no
 * Math.random), iOS/browser gesture unlock via `resumeAudioContext`, and tiny
 * oscillator / filtered-noise primitives. Every call is a silent no-op when
 * sound is off, Web Audio is unavailable (e.g. jsdom), or audio is not yet
 * unlocked.
 */

import { resumeAudioContext } from "../../lib/mediaResume";

type AudioCtor = typeof AudioContext;

export interface ToneOpts {
  freq: number;
  endFreq?: number;
  dur: number;
  type?: OscillatorType;
  vol: number;
  delay?: number;
  attack?: number;
  lowpass?: number;
}

export interface NoiseBurstOpts {
  dur: number;
  filter: BiquadFilterType;
  from: number;
  to?: number;
  q?: number;
  vol: number;
  delay?: number;
  attack?: number;
}

export interface FxEngine {
  readonly storageKey: string;
  isEnabled(): boolean;
  setEnabled(on: boolean): void;
  resetForTests(): void;
  unlock(): void;
  installUnlock(): () => void;
  ready(): { c: AudioContext; out: GainNode } | null;
  noiseBuffer(c: AudioContext): AudioBuffer;
  tone(opts: ToneOpts): void;
  noiseBurst(opts: NoiseBurstOpts): void;
}

export function createFxEngine(
  storageKey: string,
  opts: { masterVolume?: number; onDisable?: () => void } = {},
): FxEngine {
  const masterVolume = opts.masterVolume ?? 0.55;
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let noise: AudioBuffer | null = null;
  let enabled: boolean | null = null;

  function isEnabled(): boolean {
    if (enabled === null) {
      try {
        enabled = localStorage.getItem(storageKey) !== "off";
      } catch {
        enabled = true;
      }
    }
    return enabled;
  }

  function audio(): AudioContext | null {
    if (typeof window === "undefined") return null;
    if (!ctx) {
      const Ctor: AudioCtor | undefined =
        window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
      if (!Ctor) return null;
      try {
        ctx = new Ctor();
        master = ctx.createGain();
        master.gain.value = masterVolume;
        master.connect(ctx.destination);
      } catch {
        ctx = null;
        master = null;
        return null;
      }
    }
    void resumeAudioContext(ctx);
    return ctx;
  }

  function unlock(): void {
    if (isEnabled()) audio();
  }

  function setEnabled(on: boolean): void {
    enabled = on;
    try {
      localStorage.setItem(storageKey, on ? "on" : "off");
    } catch {
      // Private mode / storage blocked: keep the in-memory choice.
    }
    if (on) unlock();
    else opts.onDisable?.();
  }

  function resetForTests(): void {
    enabled = null;
  }

  function installUnlock(): () => void {
    if (typeof window === "undefined") return () => {};
    const onGesture = (): void => unlock();
    window.addEventListener("pointerdown", onGesture, { passive: true, capture: true });
    window.addEventListener("keydown", onGesture, { passive: true, capture: true });
    return () => {
      window.removeEventListener("pointerdown", onGesture, { capture: true });
      window.removeEventListener("keydown", onGesture, { capture: true });
    };
  }

  function ready(): { c: AudioContext; out: GainNode } | null {
    if (!isEnabled()) return null;
    const c = audio();
    if (!c || !master || c.state !== "running") return null;
    return { c, out: master };
  }

  function noiseBuffer(c: AudioContext): AudioBuffer {
    if (!noise || noise.sampleRate !== c.sampleRate) {
      const len = Math.floor(c.sampleRate * 1.0);
      noise = c.createBuffer(1, len, c.sampleRate);
      const data = noise.getChannelData(0);
      // Deterministic LCG noise — avoids Math.random().
      let s = 0x13579bdf;
      for (let i = 0; i < len; i++) {
        s = (Math.imul(1664525, s) + 1013904223) >>> 0;
        data[i] = (s / 0x100000000) * 2 - 1;
      }
    }
    return noise;
  }

  function tone({
    freq,
    endFreq = freq,
    dur,
    type = "sine",
    vol,
    delay = 0,
    attack = 0.006,
    lowpass,
  }: ToneOpts): void {
    const a = ready();
    if (!a) return;
    const { c, out } = a;
    const t = c.currentTime + delay;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(20, freq), t);
    if (endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t + dur);
    }
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t + Math.min(attack, dur * 0.45));
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);

    if (lowpass) {
      const f = c.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.setValueAtTime(lowpass, t);
      osc.connect(f);
      f.connect(gain);
    } else {
      osc.connect(gain);
    }
    gain.connect(out);
    osc.start(t);
    osc.stop(t + dur + 0.04);
  }

  function noiseBurst({
    dur,
    filter,
    from,
    to = from,
    q = 1.0,
    vol,
    delay = 0,
    attack = 0.008,
  }: NoiseBurstOpts): void {
    const a = ready();
    if (!a) return;
    const { c, out } = a;
    const t = c.currentTime + delay;
    const src = c.createBufferSource();
    src.buffer = noiseBuffer(c);
    const f = c.createBiquadFilter();
    f.type = filter;
    f.frequency.setValueAtTime(Math.max(40, from), t);
    if (to !== from) {
      f.frequency.exponentialRampToValueAtTime(Math.max(40, to), t + dur);
    }
    f.Q.value = q;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t + Math.min(attack, dur * 0.45));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(out);
    src.start(t);
    src.stop(t + dur + 0.05);
  }

  return {
    storageKey,
    isEnabled,
    setEnabled,
    resetForTests,
    unlock,
    installUnlock,
    ready,
    noiseBuffer,
    tone,
    noiseBurst,
  };
}
