/**
 * The News Broadcast voice catalogue: each Gamma voice preset and the cloud
 * voice that reads it on each engine.
 *
 * Preset ids are stable (phones store the player's pick by id); labels and
 * tones are what the voice picker shows. To change how a preset sounds, change
 * its `azure` or `google` entry here: any en-US neural voice name works.
 *
 *  - Azure: https://learn.microsoft.com/azure/ai-services/speech-service/language-support?tabs=tts
 *    `style` is an `mstts:express-as` speaking style; a voice that does not
 *    have the style reads in its default style.
 *  - Google: https://cloud.google.com/text-to-speech/docs/voices
 *    Neural2 and WaveNet voices are in the 1M-characters-a-month free tier;
 *    Standard voices have 4M but sound flatter.
 *
 * `rate` is a speed multiplier (1 = normal) and `pitch` a shift in semitones.
 */
import type { VoiceOption } from "../games/registry-45-news-broadcast/newsBroadcastLogic";

export type TTSEngineName = "azure" | "google";

export interface EngineVoice {
  /** The engine's voice name, e.g. "en-US-GuyNeural" or "en-US-Neural2-D". */
  name: string;
  /** Azure only: speaking style (`mstts:express-as`). */
  style?: string;
  /** Speed multiplier, 0.5–2 (1 = normal). */
  rate?: number;
  /** Pitch shift in semitones, -12..12 (0 = normal). */
  pitch?: number;
}

export interface VoicePreset {
  id: string;
  label: string;
  tone: string;
  azure: EngineVoice;
  google: EngineVoice;
}

export const VOICE_PRESETS: readonly VoicePreset[] = [
  {
    id: "anchor_classic_a",
    label: "Classic Anchor",
    tone: "Formal nightly news",
    azure: { name: "en-US-GuyNeural", style: "newscast" },
    google: { name: "en-US-Neural2-D" },
  },
  {
    id: "anchor_classic_b",
    label: "Veteran Anchor",
    tone: "Older and steady",
    azure: { name: "en-US-DavisNeural", rate: 0.94, pitch: -1 },
    google: { name: "en-US-Neural2-J", rate: 0.93, pitch: -2 },
  },
  {
    id: "anchor_local_fast",
    label: "Local Reporter",
    tone: "Fast and energetic",
    azure: { name: "en-US-JennyNeural", style: "newscast", rate: 1.12 },
    google: { name: "en-US-Neural2-F", rate: 1.12 },
  },
  {
    id: "anchor_tabloid",
    label: "Tabloid Host",
    tone: "Dramatic and urgent",
    azure: { name: "en-US-JasonNeural", style: "excited", rate: 1.05 },
    google: { name: "en-US-Neural2-A", rate: 1.06, pitch: 1 },
  },
  {
    id: "anchor_calm_night",
    label: "Overnight Desk",
    tone: "Calm and dry",
    azure: { name: "en-US-AriaNeural", style: "newscast-formal", rate: 0.92 },
    google: { name: "en-US-Neural2-C", rate: 0.9, pitch: -1 },
  },
  {
    id: "anchor_breaking",
    label: "Breaking News",
    tone: "High urgency",
    azure: { name: "en-US-TonyNeural", style: "excited", rate: 1.12 },
    google: { name: "en-US-Neural2-I", rate: 1.15 },
  },
  {
    id: "anchor_morning",
    label: "Morning Show",
    tone: "Lighter delivery",
    azure: { name: "en-US-SaraNeural", style: "cheerful" },
    google: { name: "en-US-Neural2-H", rate: 1.04, pitch: 2 },
  },
  {
    id: "anchor_deadpan",
    label: "Deadpan Desk",
    tone: "Flat comedic contrast",
    azure: { name: "en-US-JaneNeural", rate: 0.9, pitch: -2 },
    google: { name: "en-US-Neural2-G", rate: 0.9, pitch: -3 },
  },
];

const PRESETS_BY_ID = new Map(VOICE_PRESETS.map((preset) => [preset.id, preset]));

export function voicePresetById(id: string): VoicePreset | undefined {
  return PRESETS_BY_ID.get(id);
}

/** The engine voice that reads `presetId`, or undefined for an unknown preset. */
export function engineVoiceFor(engine: TTSEngineName, presetId: string): EngineVoice | undefined {
  return PRESETS_BY_ID.get(presetId)?.[engine];
}

/** The voice picker's options: every preset, all available when an engine is on. */
export function voiceOptions(): VoiceOption[] {
  return VOICE_PRESETS.map((preset) => ({
    id: preset.id,
    label: preset.label,
    tone: preset.tone,
    source: "cloud",
    available: true,
  }));
}
