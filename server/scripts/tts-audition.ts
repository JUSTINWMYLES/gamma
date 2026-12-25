/**
 * Hear every News Broadcast voice with your own speech key before launch
 * (docs/launch-runbook.md, "Choose the speech provider").
 *
 *   TTS_ENGINE=azure AZURE_SPEECH_KEY=… AZURE_SPEECH_REGION=eastus \
 *     npm run tts:audition --workspace=server -- ./voices
 *   TTS_ENGINE=google GOOGLE_TTS_API_KEY=… npm run tts:audition --workspace=server -- ./voices
 *
 * Writes one MP3 per preset (anchor_classic_a.mp3, …) into the folder given
 * (default ./tts-audition) using the same engine code and voice settings as
 * the game, one request at a time. Eight short lines: about 1,500 characters
 * of your monthly allowance. Swap a voice you dislike in src/tts/voices.ts.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { engineFromEnv } from "../src/tts/engines";
import { mp3DurationMs } from "../src/tts/mp3";
import { engineVoiceFor, VOICE_PRESETS } from "../src/tts/voices";

const SAMPLE = (label: string, tone: string) =>
  `Good evening, I'm your ${label.toLowerCase()}. ${tone}. Tonight: a local cat has been elected mayor, ` +
  "and experts say the toaster shortage is finally over. More after the break.";

async function main(): Promise<void> {
  const config = engineFromEnv(process.env);
  if (!config.engine) {
    console.error(`No speech engine: ${config.problem}`);
    console.error("Set TTS_ENGINE=azure with AZURE_SPEECH_KEY and AZURE_SPEECH_REGION, or TTS_ENGINE=google with GOOGLE_TTS_API_KEY.");
    process.exit(2);
  }
  const engine = config.engine;
  const outDir = path.resolve(process.argv[2] ?? "tts-audition");
  await mkdir(outDir, { recursive: true });
  console.log(`${engine.description} → ${outDir}`);

  const probe = await engine.probe(AbortSignal.timeout(15_000));
  if (!probe.ok) {
    console.error(`The key was refused (${probe.kind}, HTTP ${probe.status}): ${probe.error}`);
    process.exit(1);
  }

  let failures = 0;
  let characters = 0;
  for (const preset of VOICE_PRESETS) {
    const voice = engineVoiceFor(engine.name, preset.id);
    if (!voice) continue;
    const text = SAMPLE(preset.label, preset.tone);
    characters += text.length;
    const outcome = await engine.synthesize(text, voice, AbortSignal.timeout(30_000));
    if (!outcome.ok) {
      failures++;
      console.log(`FAIL  ${preset.id.padEnd(18)} ${voice.name}: ${outcome.kind}, HTTP ${outcome.status}: ${outcome.error}`);
      continue;
    }
    const file = path.join(outDir, `${preset.id}.mp3`);
    await writeFile(file, outcome.audio);
    const seconds = ((mp3DurationMs(outcome.audio) ?? 0) / 1000).toFixed(1);
    console.log(`ok    ${preset.id.padEnd(18)} ${preset.label.padEnd(16)} ${voice.name.padEnd(22)} ${seconds}s  ${path.basename(file)}`);
  }
  console.log(`${characters} characters sent.`);
  process.exit(failures > 0 ? 1 : 0);
}

void main();
