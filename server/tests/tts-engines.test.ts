/**
 * server/tests/tts-engines.test.ts
 *
 * The cloud speech engines (src/tts/engines.ts), with fetch stubbed: request
 * shape (URL, headers, SSML / JSON body), audio decoding, error
 * classification (auth / retryable / rejected, Retry-After), size caps, the
 * Google prosody fallback, the key probe, and engine selection from env.
 */
import { describe, expect, it, vi } from "vitest";
import {
  AzureEngine,
  buildAzureSsml,
  engineFromEnv,
  GoogleEngine,
  MAX_ENGINE_AUDIO_BYTES,
} from "../src/tts/engines";

function signal(): AbortSignal {
  return new AbortController().signal;
}

function fetchReturning(...responses: Response[]) {
  const fn = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();
  for (const res of responses) fn.mockResolvedValueOnce(res);
  return fn;
}

function audioResponse(bytes = Buffer.from("mp3-bytes")) {
  return new Response(bytes, { status: 200, headers: { "content-type": "audio/mpeg" } });
}

describe("buildAzureSsml", () => {
  it("wraps the line in voice, style and prosody, escaping XML", () => {
    const ssml = buildAzureSsml(`Cats & dogs <say> "hi"\n`, {
      name: "en-US-GuyNeural",
      style: "newscast",
      rate: 1.12,
      pitch: -2,
    });
    expect(ssml).toContain('xml:lang="en-US"');
    expect(ssml).toContain('<voice name="en-US-GuyNeural">');
    expect(ssml).toContain('<mstts:express-as style="newscast">');
    expect(ssml).toContain('<prosody rate="+12%" pitch="-2st">');
    expect(ssml).toContain("Cats &amp; dogs &lt;say&gt; &quot;hi&quot;</prosody>");
    expect(ssml).not.toContain("\n");
  });

  it("leaves out style and prosody that are not set", () => {
    const ssml = buildAzureSsml("Hello", { name: "en-GB-RyanNeural" });
    expect(ssml).toContain('xml:lang="en-GB"');
    expect(ssml).not.toContain("express-as");
    expect(ssml).not.toContain("prosody");
  });
});

describe("AzureEngine", () => {
  it("posts SSML to the regional endpoint with the key and MP3 format", async () => {
    const fetchImpl = fetchReturning(audioResponse());
    const engine = new AzureEngine("secret-key", { region: "eastus" }, fetchImpl);

    const out = await engine.synthesize("Hello", { name: "en-US-GuyNeural" }, signal());

    expect(out).toEqual({ ok: true, audio: Buffer.from("mp3-bytes"), mimeType: "audio/mpeg" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://eastus.tts.speech.microsoft.com/cognitiveservices/v1");
    const headers = init!.headers as Record<string, string>;
    expect(headers["Ocp-Apim-Subscription-Key"]).toBe("secret-key");
    expect(headers["Content-Type"]).toBe("application/ssml+xml");
    expect(headers["X-Microsoft-OutputFormat"]).toBe("audio-24khz-48kbitrate-mono-mp3");
    expect(String(init!.body)).toContain("Hello");
    expect(engine.description).toBe("azure (eastus)");
    expect(engine.description).not.toContain("secret");
  });

  it("accepts a custom endpoint, with or without the /cognitiveservices/v1 path", async () => {
    const fetchImpl = fetchReturning(audioResponse(), new Response("[]", { status: 200 }));
    const engine = new AzureEngine("k", { endpoint: "https://custom.example.com/cognitiveservices/v1/" }, fetchImpl);
    await engine.synthesize("Hi", { name: "en-US-GuyNeural" }, signal());
    await engine.probe(signal());
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://custom.example.com/cognitiveservices/v1");
    expect(fetchImpl.mock.calls[1]![0]).toBe("https://custom.example.com/cognitiveservices/voices/list");
  });

  it("classifies failures: 401 auth, 429 retryable with Retry-After, 400 rejected, network retryable", async () => {
    const fetchImpl = fetchReturning(
      new Response("bad key", { status: 401 }),
      new Response("slow down", { status: 429, headers: { "retry-after": "7" } }),
      new Response("bad ssml", { status: 400 }),
      new Response("oops", { status: 503 }),
    );
    fetchImpl.mockRejectedValueOnce(new TypeError("fetch failed"));
    const engine = new AzureEngine("k", { region: "westeurope" }, fetchImpl);
    const voice = { name: "en-US-GuyNeural" };

    expect(await engine.synthesize("a", voice, signal())).toMatchObject({ ok: false, kind: "auth", status: 401 });
    expect(await engine.synthesize("a", voice, signal())).toMatchObject({ ok: false, kind: "retryable", status: 429, retryAfterMs: 7_000 });
    expect(await engine.synthesize("a", voice, signal())).toMatchObject({ ok: false, kind: "rejected", status: 400 });
    expect(await engine.synthesize("a", voice, signal())).toMatchObject({ ok: false, kind: "retryable", status: 503 });
    expect(await engine.synthesize("a", voice, signal())).toMatchObject({ ok: false, kind: "retryable", status: 0 });
  });

  it("reports a timeout when the signal aborts", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });
    const engine = new AzureEngine("k", { region: "eastus" }, fetchImpl as unknown as typeof fetch);
    const out = await engine.synthesize("a", { name: "en-US-GuyNeural" }, controller.signal);
    expect(out).toMatchObject({ ok: false, kind: "retryable", status: 0 });
    expect(!out.ok && out.error).toContain("timed out");
  });

  it("refuses empty or oversized audio", async () => {
    const fetchImpl = fetchReturning(
      audioResponse(Buffer.alloc(0)),
      new Response(Buffer.alloc(8), { status: 200, headers: { "content-length": String(MAX_ENGINE_AUDIO_BYTES + 1) } }),
    );
    const engine = new AzureEngine("k", { region: "eastus" }, fetchImpl);
    expect(await engine.synthesize("a", { name: "v" }, signal())).toMatchObject({ ok: false, kind: "rejected" });
    expect(await engine.synthesize("a", { name: "v" }, signal())).toMatchObject({ ok: false, kind: "rejected" });
  });

  it("probes the voices list (no characters spent)", async () => {
    const fetchImpl = fetchReturning(new Response("[]", { status: 200 }), new Response("no", { status: 403 }));
    const engine = new AzureEngine("k", { region: "eastus" }, fetchImpl);
    expect(await engine.probe(signal())).toEqual({ ok: true });
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list");
    expect(await engine.probe(signal())).toMatchObject({ ok: false, kind: "auth" });
  });
});

describe("GoogleEngine", () => {
  const googleAudio = (bytes = Buffer.from("google-mp3")) =>
    new Response(JSON.stringify({ audioContent: bytes.toString("base64") }), { status: 200 });

  it("posts JSON with the API key header and decodes base64 audio", async () => {
    const fetchImpl = fetchReturning(googleAudio());
    const engine = new GoogleEngine("g-key", fetchImpl);

    const out = await engine.synthesize("Hello", { name: "en-US-Neural2-D", rate: 1.1, pitch: -2 }, signal());

    expect(out).toEqual({ ok: true, audio: Buffer.from("google-mp3"), mimeType: "audio/mpeg" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://texttospeech.googleapis.com/v1/text:synthesize");
    expect(String(url)).not.toContain("g-key");
    expect((init!.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe("g-key");
    expect(JSON.parse(String(init!.body))).toEqual({
      input: { text: "Hello" },
      voice: { languageCode: "en-US", name: "en-US-Neural2-D" },
      audioConfig: { audioEncoding: "MP3", speakingRate: 1.1, pitch: -2 },
    });
  });

  it("re-reads plainly when a voice refuses prosody, and remembers it", async () => {
    const fetchImpl = fetchReturning(
      new Response(JSON.stringify({ error: { message: "pitch not supported" } }), { status: 400 }),
      googleAudio(),
      googleAudio(),
    );
    const engine = new GoogleEngine("k", fetchImpl);
    const voice = { name: "en-US-Chirp3-HD-Charon", rate: 1.1, pitch: 2 };

    expect((await engine.synthesize("a", voice, signal())).ok).toBe(true);
    expect((await engine.synthesize("b", voice, signal())).ok).toBe(true);

    const bodies = fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).audioConfig);
    expect(bodies[0]).toMatchObject({ speakingRate: 1.1, pitch: 2 });
    expect(bodies[1]).toEqual({ audioEncoding: "MP3" });
    expect(bodies[2]).toEqual({ audioEncoding: "MP3" });
  });

  it("treats Google's 400 'API key not valid' as an auth failure", async () => {
    const body = JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key." } });
    const fetchImpl = fetchReturning(new Response(body, { status: 400 }), new Response(body, { status: 400 }));
    const engine = new GoogleEngine("bad", fetchImpl);
    expect(await engine.synthesize("a", { name: "en-US-Neural2-D" }, signal())).toMatchObject({ ok: false, kind: "auth" });
    expect(await engine.probe(signal())).toMatchObject({ ok: false, kind: "auth" });
  });

  it("refuses a response without audio", async () => {
    const fetchImpl = fetchReturning(new Response("{}", { status: 200 }));
    const engine = new GoogleEngine("k", fetchImpl);
    expect(await engine.synthesize("a", { name: "en-US-Neural2-D" }, signal())).toMatchObject({ ok: false, kind: "rejected" });
  });
});

describe("engineFromEnv", () => {
  it("is off without TTS_ENGINE, or with none/off", () => {
    expect(engineFromEnv({})).toEqual({ engine: null });
    expect(engineFromEnv({ TTS_ENGINE: "none" })).toEqual({ engine: null });
    expect(engineFromEnv({ TTS_ENGINE: " off " })).toEqual({ engine: null });
  });

  it("builds Azure from key + region, or key + endpoint", () => {
    expect(engineFromEnv({ TTS_ENGINE: "azure", AZURE_SPEECH_KEY: "k", AZURE_SPEECH_REGION: "EastUS" }).engine?.description).toBe("azure (eastus)");
    expect(
      engineFromEnv({ TTS_ENGINE: "Azure", AZURE_SPEECH_KEY: "k", AZURE_SPEECH_ENDPOINT: "https://x.example.com" }).engine?.name,
    ).toBe("azure");
  });

  it("builds Google from its API key", () => {
    expect(engineFromEnv({ TTS_ENGINE: "google", GOOGLE_TTS_API_KEY: "k" }).engine?.name).toBe("google");
  });

  it("explains a setting that cannot start an engine", () => {
    expect(engineFromEnv({ TTS_ENGINE: "azure" }).problem).toMatch(/AZURE_SPEECH_KEY/);
    expect(engineFromEnv({ TTS_ENGINE: "azure", AZURE_SPEECH_KEY: "k" }).problem).toMatch(/AZURE_SPEECH_REGION/);
    expect(engineFromEnv({ TTS_ENGINE: "azure", AZURE_SPEECH_KEY: "k", AZURE_SPEECH_REGION: "east us!" }).problem).toMatch(/AZURE_SPEECH_REGION/);
    expect(engineFromEnv({ TTS_ENGINE: "azure", AZURE_SPEECH_KEY: "k", AZURE_SPEECH_ENDPOINT: "http://plain" }).problem).toMatch(/https/);
    expect(engineFromEnv({ TTS_ENGINE: "google" }).problem).toMatch(/GOOGLE_TTS_API_KEY/);
    expect(engineFromEnv({ TTS_ENGINE: "polly" }).problem).toMatch(/not an engine/);
  });
});
