/**
 * server/tests/sound-replication.test.ts
 *
 * Coverage for registry-06-sound-replication.
 *
 * Covers:
 *   - plugin metadata (round limits, instructions, TV requirements)
 *   - the envelope scorer on synthetic takes: silence, a steady tone, random
 *     noise and talking score low; a take shaped like the target scores
 *     high, a little faster/slower still scores well, extra noise costs
 *     points, and nothing rewards stopping at a particular time
 *   - envelope sanity checks (length vs duration and the observed window,
 *     value range, missing data)
 *   - the target library: real measured clips, easy → tricky across rounds,
 *     practice never spoils round 1
 *   - input gating: only the current-turn player may submit/retry/report,
 *     duplicate submits rejected, oversize audio rejected, retry cap
 *   - live level relay and the "reviewing" broadcast (TV no longer says REC
 *     during review)
 *   - full runRound with fake timers: turn order, per-turn flow, timeout,
 *     reveal (worst → best) with curves, TV-only take audio, leaderboard
 *   - round skipped when no microphone-ready players; mic-less players listed
 *   - reconnect migration and audit regressions: G06-1 (malformed
 *     submissions can't wedge the room), G06-2 (mid-turn refresh keeps the
 *     turn), G06-3 (duration validated + clamped), G06-5 (no participation
 *     bonus without an audible take), GX-02 (display snapshot), GX-05
 *     (practice scores never leak into round 1), GX-07 (player caps)
 *   - parity with the phone's measuring code (soundReplicationEnvelope.ts):
 *     same frame rate and thresholds, its envelopes pass the server checks
 *   - brightness (timbre): a clap can't pass for a shout or a whoosh, a whip
 *     for a whoosh; small colour differences are tolerated; old clients
 *     without brightness get a low credit; payload validation
 *   - the stored target envelopes/brightness match a fresh measurement of
 *     the WAV clips with the phone's own code, and the real clips measured
 *     that way match themselves and not each other
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import SoundReplicationGame from "../src/games/registry-06-sound-replication";
import {
  ENVELOPE_HZ,
  FLAT_RANGE_DB,
  MISSING_TIMBRE_CREDIT,
  SILENT_RMS,
  checkBrightness,
  checkEnvelope,
  matchEnvelope,
  takeQuality,
} from "../src/games/registry-06-sound-replication/envelopeScore";
// The phone's measuring code (the client build can't import server code).
import {
  ENVELOPE_HZ as CLIENT_ENVELOPE_HZ,
  FLAT_RANGE_DB as CLIENT_FLAT_RANGE_DB,
  SILENT_RMS as CLIENT_SILENT_RMS,
  binBrightness,
  binEnvelope,
  brightnessFromSamples,
  brightnessOfHz,
  displayCurve,
  envelopeFromSamples,
  spectrumBrightness,
  isPlayableTargetFile,
  levelStep,
  takeQuality as clientTakeQuality,
} from "../../client/app/src/games/shared/soundReplicationEnvelope";
import {
  SOUND_TARGETS,
  type SoundTarget,
  getSoundTarget,
  targetSequence,
} from "../src/games/registry-06-sound-replication/targets";

// ── Stubs (same shape as tap-speed.test.ts) ─────────────────────────────────

function createPlayer(id: string, name: string, micPermission = "granted") {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    currentMatchOpponentId: "",
    micPermission,
    motionPermission: "granted",
  };
}

function createRoomStub(
  playerSpecs: Array<[string, string, string?]> = [
    ["p1", "Alice"],
    ["p2", "Bob"],
  ],
  viewScreenIds: string[] = [],
) {
  const players = new Map(
    playerSpecs.map(([id, name, mic]) => [id, createPlayer(id, name, mic ?? "granted")]),
  );

  return {
    roomId: "room-1",
    state: {
      phase: "in_round",
      selectedGame: "registry-06-sound-replication",
      hostSessionId: playerSpecs[0]?.[0] ?? "",
      roomCode: "ABCD",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "all",
      },
      players,
    },
    broadcast: vi.fn(),
    clients: [...playerSpecs.map(([id]) => id), ...viewScreenIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(viewScreenIds),
  } as any;
}

/** What GammaRoom does on a name-reclaim: move the slot + swap the client. */
function reclaimSlot(room: ReturnType<typeof createRoomStub>, oldId: string, newId: string) {
  const slot = room.state.players.get(oldId);
  room.state.players.delete(oldId);
  slot.id = newId;
  room.state.players.set(newId, slot);
  const client = { sessionId: newId, send: vi.fn() };
  room.clients = room.clients.filter((c: { sessionId: string }) => c.sessionId !== oldId).concat(client);
  return client;
}

function sentTypes(client: { send: { mock: { calls: unknown[][] } } }): string[] {
  return client.send.mock.calls.map((call) => call[0] as string);
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

/** Base64 of pseudo-audio bytes (playback only — never scored). */
function fakeAudioBase64(size = 2_000): string {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 11) % 256;
  return bytes.toString("base64");
}

function broadcastCalls(room: ReturnType<typeof createRoomStub>, type: string) {
  return room.broadcast.mock.calls.filter((call: unknown[]) => call[0] === type);
}

// ── Synthetic takes (25 Hz frame RMS, like the phone sends) ────────────────

/** Small seeded LCG so every synthetic take is reproducible. */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function stretchEnvelope(env: readonly number[], factor: number): number[] {
  const n = Math.max(1, Math.round(env.length * factor));
  return Array.from({ length: n }, (_, k) => {
    const x = (k * (env.length - 1)) / Math.max(1, n - 1);
    const i = Math.floor(x);
    const f = x - i;
    return env[i] + ((env[i + 1] ?? env[i]) - env[i]) * f;
  });
}

interface TakeSpec {
  /** Sound to imitate: its envelope AND brightness (a faithful imitation). */
  src?: SoundTarget | null;
  /** Envelope to imitate without a known brightness (0.5 is used). */
  base?: readonly number[] | null;
  totalSecs?: number;
  /** Reaction time before the sound starts. */
  delaySecs?: number;
  /** Mic level of the sound's loudest frame (linear RMS). */
  gain?: number;
  /** >1 = slower imitation. */
  stretch?: number;
  /** Room noise level (linear RMS). */
  noise?: number;
  /** Random per-frame level wobble (± dB). */
  jitterDb?: number;
  /** Room/mic decay smear per frame (0–1). */
  reverb?: number;
  /** Added to the imitated sound's brightness (+ = brighter / hissier). */
  brightShift?: number;
  /** Random per-frame brightness wobble (±). */
  brightJitter?: number;
  /**
   * Extra sounds: [startSecs, lengthSecs, level, "flat" | "random",
   * brightness?]. Without a brightness, "flat" sounds are voice-like
   * (0.35–0.55) and "random" ones hissy (0.5–0.9).
   */
  extra?: Array<[number, number, number, "flat" | "random", number?]>;
  seed?: number;
}

/** A synthetic take as the phone sends it: envelope + brightness per frame. */
interface TakePair {
  envelope: number[];
  brightness: number[];
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

function synthPair(spec: TakeSpec): TakePair {
  const rnd = lcg(spec.seed ?? 7);
  const n = Math.round((spec.totalSecs ?? 3) * ENVELOPE_HZ);
  const noise = spec.noise ?? 0.003;
  const out = Array.from({ length: n }, () => noise * (0.7 + 0.6 * rnd()));
  // Room noise: mid brightness (too quiet to count unless it's all there is).
  const bright = Array.from({ length: n }, () => 0.35 + 0.2 * rnd());
  const base = spec.src?.envelope ?? spec.base ?? null;
  if (base) {
    const factor = spec.stretch ?? 1;
    const env = stretchEnvelope(base, factor);
    const srcBright = spec.src?.brightness ?? null;
    const d = Math.round((spec.delaySecs ?? 0.6) * ENVELOPE_HZ);
    const jitter = spec.jitterDb ?? 2;
    let lastB = 0.5;
    for (let i = 0; i < env.length && d + i < n; i++) {
      const wobble = 10 ** (((rnd() * 2 - 1) * jitter) / 20);
      const v = (spec.gain ?? 0.15) * env[i] * wobble;
      const si = Math.min(base.length - 1, Math.round(i / factor));
      const sb = srcBright ? (srcBright[si] > 0 ? srcBright[si] : lastB) : 0.5;
      lastB = sb;
      const b = clamp01(sb + (spec.brightShift ?? 0) + (rnd() * 2 - 1) * (spec.brightJitter ?? 0.03));
      if (v > out[d + i]) {
        out[d + i] = v;
        bright[d + i] = b;
      }
    }
  }
  for (const [start, len, level, kind, b] of spec.extra ?? []) {
    const a = Math.round(start * ENVELOPE_HZ);
    const m = Math.round(len * ENVELOPE_HZ);
    for (let i = 0; i < m && a + i < n; i++) {
      const v = kind === "random" ? level * rnd() : level * (0.85 + 0.3 * rnd());
      if (v > out[a + i]) {
        out[a + i] = v;
        bright[a + i] = b ?? (kind === "random" ? 0.5 + 0.4 * rnd() : 0.35 + 0.2 * rnd());
      }
    }
  }
  // Reverb smear: a frame dominated by the previous one's tail keeps its colour.
  const reverb = spec.reverb ?? 0.5;
  let prev = 0;
  let prevB = 0.5;
  const envelope: number[] = [];
  const brightness: number[] = [];
  for (let i = 0; i < n; i++) {
    if (out[i] >= prev * reverb) {
      prev = out[i];
      prevB = bright[i];
    } else {
      prev *= reverb;
    }
    envelope.push(prev);
    brightness.push(Math.round(prevB * 1000) / 1000);
  }
  return { envelope, brightness };
}

/** Just the envelope of a synthetic take. */
function synthTake(spec: TakeSpec): number[] {
  return synthPair(spec).envelope;
}

/** Score a synthetic take against a target the way the server does. */
function scoreTake(target: SoundTarget, take: TakePair | number[]) {
  const pair = Array.isArray(take) ? { envelope: take, brightness: null } : take;
  return matchEnvelope(target.envelope, pair.envelope, { target: target.brightness, take: pair.brightness });
}

const TALKING: TakeSpec["extra"] = [
  [0.3, 0.3, 0.2, "flat"], [0.8, 0.25, 0.15, "flat"], [1.3, 0.4, 0.25, "flat"],
  [2.0, 0.3, 0.2, "flat"], [2.6, 0.5, 0.2, "flat"], [3.4, 0.3, 0.15, "flat"],
];

/** A valid submit payload for a take of `secs` (envelope sized to match). */
function takeInput(secs = 1.5, envelope?: number[], brightness?: number[]) {
  const pair = envelope
    ? { envelope, brightness }
    : synthPair({ src: SOUND_TARGETS[0], totalSecs: secs, delaySecs: 0.3 });
  return {
    action: "submit_recording",
    audioBase64: fakeAudioBase64(),
    envelope: pair.envelope,
    ...(pair.brightness ? { brightness: pair.brightness } : {}),
    durationSecs: pair.envelope.length / ENVELOPE_HZ,
    mimeType: "audio/webm;codecs=opus",
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Metadata ─────────────────────────────────────────────────────────────────

describe("SoundReplicationGame metadata", () => {
  it("requiresTV is false (phones play the target when no TV — G06-4)", () => {
    expect(SoundReplicationGame.requiresTV).toBe(false);
  });

  it("declares 2..12 players to match the client catalog (GX-07)", () => {
    expect(SoundReplicationGame.minPlayers).toBe(2);
    expect(SoundReplicationGame.maxPlayers).toBe(12);
  });

  it("supportsBracket is false", () => {
    expect(SoundReplicationGame.supportsBracket).toBe(false);
  });

  it("round count bounds are 1..5 with default 2", () => {
    expect(SoundReplicationGame.defaultRoundCount).toBe(2);
    expect(SoundReplicationGame.minRounds).toBe(1);
    expect(SoundReplicationGame.maxRounds).toBe(5);
  });

  it("has broadcast instructions phase", () => {
    expect(SoundReplicationGame.hasInstructionsPhase).toBe(true);
    expect(SoundReplicationGame.instructionsDelivery).toBe("broadcast");
  });
});

// ── Target library ──────────────────────────────────────────────────────────

describe("target library", () => {
  it("holds several real, measured clips (not a 1.5 s model)", () => {
    expect(SOUND_TARGETS.length).toBeGreaterThanOrEqual(4);
    for (const t of SOUND_TARGETS) {
      expect(t.file).toMatch(/^\/[a-z0-9_]+\.(flac|wav)$/);
      // 25 Hz frames covering the clip (trailing digital silence dropped).
      expect(t.envelope.length).toBeLessThanOrEqual(Math.ceil((t.durationMs / 1000) * ENVELOPE_HZ));
      expect(t.envelope.length).toBeGreaterThanOrEqual(6);
      expect(Math.max(...t.envelope)).toBe(1);
      expect(t.waveform).toHaveLength(64);
    }
    // The whoosh really is ~0.43 s (the old model assumed 1.5 s).
    expect(getSoundTarget("whoosh")?.durationMs).toBe(426);
  });

  it("orders rounds easy → tricky, and practice never uses round 1's sound", () => {
    for (const pick of [0, 1]) {
      const { rounds, practice } = targetSequence(pick);
      expect(rounds.map((t) => t.tier).slice(0, 3)).toEqual([1, 2, 3]);
      expect(new Set(rounds.map((t) => t.id)).size).toBe(SOUND_TARGETS.length);
      expect(practice.id).not.toBe(rounds[0].id);
    }
  });

  it("plays a different sound in round 1 and round 2 of a game", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const ids: string[] = [];
    for (const round of [1, 2]) {
      const p = game.runRound(round);
      ids.push(broadcastCalls(room, "sound_target_play").at(-1)[1].target.id);
      await vi.advanceTimersByTimeAsync(300_000);
      await p;
    }
    game.teardown();
    expect(ids[0]).not.toBe(ids[1]);
    // Round 1 is an easy one, round 2 the medium one.
    expect(getSoundTarget(ids[0])?.tier).toBe(1);
    expect(getSoundTarget(ids[1])?.tier).toBe(2);
  });
});

// ── Envelope + brightness scorer (synthetic takes) ──────────────────────────

describe("matchEnvelope", () => {
  for (const target of SOUND_TARGETS) {
    describe(`target "${target.id}"`, () => {
      const score = (spec: TakeSpec) => scoreTake(target, synthPair(spec));

      it("silence scores 0 and is flagged silent", () => {
        const m = score({ totalSecs: 3, noise: 0.002 });
        expect(m.score).toBe(0);
        expect(m.hint).toBe("silent");
      });

      it("room noise with no sound (mic gain turned up) scores low", () => {
        for (const noise of [0.01, 0.02, 0.03]) {
          expect(score({ totalSecs: 2.5, noise, jitterDb: 0 }).score).toBeLessThan(20);
        }
      });

      it("a steady tone scores low", () => {
        expect(score({ totalSecs: 5, extra: [[0, 5, 0.2, "flat", 0.53]] }).score).toBeLessThan(15);
        expect(score({ totalSecs: 0.5, noise: 0.2, jitterDb: 0 }).hint).toBe("flat");
      });

      it("random noise scores low", () => {
        for (const seed of [1, 2, 3]) {
          expect(score({ totalSecs: 5, extra: [[0, 5, 0.3, "random"]], seed }).score).toBeLessThan(25);
        }
      });

      it("talking scores low", () => {
        expect(score({ totalSecs: 5, extra: TALKING }).score).toBeLessThan(30);
      });

      it("an imitation scores high (≥ 85), whatever the reaction time or level", () => {
        for (const [seed, delaySecs, gain] of [[1, 0.2, 0.1], [2, 0.9, 0.3], [3, 0.5, 0.05], [4, 0, 0.15]] as const) {
          const m = score({ src: target, delaySecs, gain, jitterDb: 3, reverb: 0.3, seed });
          expect(m.score).toBeGreaterThanOrEqual(85);
          expect(m.timbre).toBeGreaterThan(0.7);
        }
      });

      it("tolerates a slightly faster or slower imitation", () => {
        for (const stretch of [0.85, 1.15]) {
          expect(score({ src: target, stretch, jitterDb: 2 }).score).toBeGreaterThanOrEqual(target.id === "whip" ? 70 : 80);
        }
      });

      it("a much slower imitation scores below a faithful one", () => {
        const faithful = score({ src: target }).score;
        const slow = score({ src: target, stretch: 2, totalSecs: 6 }).score;
        expect(slow).toBeLessThan(faithful - 15);
      });

      it("extra sound after the imitation costs points but beats talking", () => {
        const clean = score({ src: target, totalSecs: 4 }).score;
        const giggle = score({ src: target, totalSecs: 4, extra: [[2.6, 0.4, 0.08, "flat"]] });
        const talking = score({ totalSecs: 5, extra: TALKING }).score;
        expect(giggle.score).toBeLessThan(clean - 10);
        expect(giggle.score).toBeGreaterThan(talking);
        expect(giggle.hint).toBe("extra_noise");
      });

      it("an imitation beats silence, a tone, noise and talking by 50+", () => {
        const imitation = score({ src: target, jitterDb: 3 }).score;
        const bad: TakeSpec[] = [
          { totalSecs: 3 },
          { totalSecs: 5, extra: [[0, 5, 0.2, "flat", 0.53]] },
          { totalSecs: 5, extra: [[0, 5, 0.3, "random"]] },
          { totalSecs: 5, extra: TALKING },
        ];
        for (const spec of bad) expect(imitation).toBeGreaterThan(score(spec).score + 50);
      });

      it("doesn't care when the player stops recording (no hidden length reward)", () => {
        const short = score({ src: target, totalSecs: 0.6 + target.envelope.length / ENVELOPE_HZ + 0.3 });
        const long = score({ src: target, totalSecs: 6 });
        expect(Math.abs(short.score - long.score)).toBeLessThanOrEqual(3);
      });

      it("is deterministic and returns curves of equal length for drawing", () => {
        const take = synthPair({ src: target, jitterDb: 3, seed: 9 });
        const a = scoreTake(target, take);
        const b = scoreTake(target, take);
        expect(a).toEqual(b);
        expect(a.targetCurve.length).toBeGreaterThan(3);
        expect(a.takeCurve).toHaveLength(a.targetCurve.length);
        expect(a.matchEndSec).toBeGreaterThan(a.matchStartSec);
        // The matched part sits where the sound was made (0.6 s in).
        expect(a.matchStartSec).toBeGreaterThan(0.3);
        expect(a.matchStartSec).toBeLessThan(1.0);
      });
    });
  }

  it("the whip crack is told apart from the single-hit sounds", () => {
    const whip = getSoundTarget("whip")!;
    const own = scoreTake(whip, synthPair({ src: whip })).score;
    for (const t of SOUND_TARGETS.filter((x) => x.id !== "whip")) {
      expect(own).toBeGreaterThan(scoreTake(whip, synthPair({ src: t })).score + 20);
    }
  });

  it("never throws on degenerate input", () => {
    const t = SOUND_TARGETS[0];
    expect(matchEnvelope([], [0.1, 0.2]).score).toBe(0);
    expect(matchEnvelope(t.envelope, []).score).toBe(0);
    expect(matchEnvelope(t.envelope, [0.5]).score).toBeGreaterThanOrEqual(0);
    expect(matchEnvelope(t.envelope, [0.5], { target: t.brightness, take: [0.5] }).score).toBeGreaterThanOrEqual(0);
    // Mismatched lengths fall back safely instead of reading past the end.
    expect(() => matchEnvelope(t.envelope, synthTake({ src: t }), { target: [0.5], take: [0.5] })).not.toThrow();
    expect(takeQuality([])).toBe("silent");
  });
});

// ── Brightness: the kind of sound matters, not just its loudness shape ──────

describe("brightness (timbre)", () => {
  const clap = getSoundTarget("clap")!;
  const hey = getSoundTarget("hey")!;
  const whoosh = getSoundTarget("whoosh")!;
  const whip = getSoundTarget("whip")!;
  const takes = (src: SoundTarget, extra: Partial<TakeSpec> = {}) =>
    [[1, 0.3, 0.15], [2, 0.8, 0.3], [3, 0.5, 0.06], [4, 1.2, 0.2], [5, 0.2, 0.1]].map(([seed, delaySecs, gain]) =>
      synthPair({ src, seed, delaySecs, gain, jitterDb: 3, reverb: 0.3, ...extra }),
    );

  it("every target carries a measured brightness contour aligned with its envelope", () => {
    for (const t of SOUND_TARGETS) {
      expect(t.brightness).toHaveLength(t.envelope.length);
      expect(t.brightness.every((b) => b >= 0 && b <= 1)).toBe(true);
      // The loud frames all have a brightness.
      t.envelope.forEach((v, i) => { if (v >= 0.1) expect(t.brightness[i]).toBeGreaterThan(0); });
    }
  });

  it("a clap (clap-shaped, clap-bright) can't pass for a shout or a whoosh: ≤ 40", () => {
    for (const take of takes(clap)) {
      const vsHey = scoreTake(hey, take);
      const vsWhoosh = scoreTake(whoosh, take);
      expect(vsHey.score).toBeLessThanOrEqual(40);
      expect(vsWhoosh.score).toBeLessThanOrEqual(40);
      expect(vsHey.hint).toBe("too_bright");
      expect(vsWhoosh.hint).toBe("too_bright");
      // Loudness alone was far more generous (the play-through bug).
      expect(matchEnvelope(hey.envelope, take.envelope).score).toBeGreaterThan(vsHey.score + 10);
    }
  });

  it("a shout can't pass for a clap, and a whoosh can't pass for either", () => {
    for (const take of takes(hey)) expect(scoreTake(clap, take).score).toBeLessThanOrEqual(40);
    for (const take of takes(whoosh)) {
      expect(scoreTake(clap, take).score).toBeLessThanOrEqual(40);
      expect(scoreTake(hey, take).score).toBeLessThanOrEqual(40);
      expect(scoreTake(clap, take).hint).toBe("too_dark");
    }
  });

  it("a whip take scores clearly lower against the whoosh than against the whip", () => {
    for (const take of takes(whip)) {
      const own = scoreTake(whip, take).score;
      const vsWhoosh = scoreTake(whoosh, take).score;
      expect(own).toBeGreaterThanOrEqual(85);
      expect(vsWhoosh).toBeLessThanOrEqual(50);
      expect(own - vsWhoosh).toBeGreaterThanOrEqual(40);
      // Loudness alone matched the whip's swish to the whoosh (~95).
      expect(matchEnvelope(whoosh.envelope, take.envelope).score).toBeGreaterThan(vsWhoosh + 30);
    }
  });

  it("small colour differences are tolerated; a clearly wrong colour is capped", () => {
    for (const t of SOUND_TARGETS) {
      const exact = scoreTake(t, synthPair({ src: t, reverb: 0.3 })).score;
      const slightlyBrighter = scoreTake(t, synthPair({ src: t, reverb: 0.3, brightShift: 0.03 })).score;
      const slightlyDarker = scoreTake(t, synthPair({ src: t, reverb: 0.3, brightShift: -0.03 })).score;
      const farOff = scoreTake(t, synthPair({ src: t, reverb: 0.3, brightShift: 0.2 }));
      expect(slightlyBrighter).toBeGreaterThanOrEqual(80);
      expect(slightlyDarker).toBeGreaterThanOrEqual(80);
      expect(farOff.score).toBeLessThanOrEqual(30);
      expect(farOff.hint).toBe("too_bright");
      expect(scoreTake(t, synthPair({ src: t, reverb: 0.3, brightShift: -0.2 })).hint).toBe("too_dark");
      expect(exact).toBeGreaterThan(farOff.score + 55);
    }
  });

  it("silence, a steady tone and noise stay low whatever brightness they claim", () => {
    for (const t of SOUND_TARGETS) {
      for (const b of [0.1, 0.5, 0.9]) {
        expect(scoreTake(t, synthPair({ totalSecs: 3, noise: 0.002 })).score).toBe(0);
        expect(scoreTake(t, synthPair({ totalSecs: 5, extra: [[0, 5, 0.2, "flat", b]] })).score).toBeLessThan(15);
        expect(scoreTake(t, synthPair({ totalSecs: 5, extra: [[0, 5, 0.3, "random", b]] })).score).toBeLessThan(25);
      }
    }
  });

  it("a take without brightness (old client) is scored with a low credit, never trusted", () => {
    expect(MISSING_TIMBRE_CREDIT).toBeLessThan(0.5);
    for (const t of SOUND_TARGETS) {
      const pair = synthPair({ src: t });
      const withB = scoreTake(t, pair);
      const without = matchEnvelope(t.envelope, pair.envelope, { target: t.brightness, take: null });
      expect(without.timbre).toBeNull();
      expect(without.score).toBeLessThan(withB.score - 15);
      expect(without.score).toBeLessThanOrEqual(80);
      // All-zero brightness where the take is loud counts as missing too.
      const zeros = matchEnvelope(t.envelope, pair.envelope, { target: t.brightness, take: pair.brightness.map(() => 0) });
      expect(zeros.score).toBe(without.score);
    }
  });

  it("the reveal hint names a wrong colour before anything else but extra noise", () => {
    const m = scoreTake(hey, synthPair({ src: clap }));
    expect(m.hint).toBe("too_bright");
    expect(m.brightnessShift).toBeGreaterThan(0.06);
  });
});

describe("checkBrightness", () => {
  it("is optional: missing means old client", () => {
    expect(checkBrightness(undefined, 10)).toEqual({ ok: true, brightness: null });
    expect(checkBrightness(null, 10)).toEqual({ ok: true, brightness: null });
  });

  it("accepts a contour the length of the envelope, rounded", () => {
    const r = checkBrightness([0, 0.12345, 1, 0.5], 4);
    expect(r).toEqual({ ok: true, brightness: [0, 0.123, 1, 0.5] });
  });

  it.each([
    ["0.1,0.2", 2, "Invalid sound data"],
    [[0.1, 0.2], 3, "Sound data doesn't match the recording length"],
    [[0.1, 0.2, 0.3, 0.4], 3, "Sound data doesn't match the recording length"],
    [[0.1, Number.NaN], 2, "Invalid sound data"],
    [[0.1, -0.01], 2, "Invalid sound data"],
    [[0.1, 1.2], 2, "Invalid sound data"],
    [[0.1, "0.2"], 2, "Invalid sound data"],
  ])("rejects %j (envelope length %s)", (raw, len, reason) => {
    expect(checkBrightness(raw, len as number)).toEqual({ ok: false, reason });
  });
});

describe("checkEnvelope", () => {
  const env = (n: number, v = 0.1) => Array.from({ length: n }, () => v);

  it("accepts a sane envelope and clamps values to 1", () => {
    const r = checkEnvelope([...env(24), 1.5], 1, 3.5);
    expect(r.ok).toBe(true);
    if (r.ok) expect(Math.max(...r.envelope)).toBe(1);
  });

  it.each([
    [undefined, 1, "No sound data"],
    ["0.1,0.2", 1, "No sound data"],
    [[], 1, "No sound data"],
    [env(5), 0.2, "Recording too short"],
    [env(200), 8, "Recording too long"],
    [[...env(20), Number.NaN], 0.84, "Invalid sound data"],
    [[...env(20), -0.1], 0.84, "Invalid sound data"],
    [[...env(20), 3], 0.84, "Invalid sound data"],
    [[...env(20), "0.1"], 0.84, "Invalid sound data"],
    [env(75), 1, "Sound data doesn't match the recording length"],
  ])("rejects %j (duration %s)", (raw, secs, reason) => {
    expect(checkEnvelope(raw, secs as number, 3.5)).toEqual({ ok: false, reason });
  });
});

// ── Input gating ────────────────────────────────────────────────────────────

describe("handleInput gating", () => {
  function gameAtTurn(playerIds: string[] = ["p1", "p2"], turnIndex = 0, viewScreens: string[] = []) {
    const room = createRoomStub(playerIds.map((id, i) => [id, `Player${i}`] as [string, string]), viewScreens);
    const game = new SoundReplicationGame(room) as any;
    game.turnOrder = [...playerIds];
    game.currentTurnIndex = turnIndex;
    game.currentPlayerId = playerIds[turnIndex];
    game.stage = "recording";
    game.recordStartedAt = Date.now() - 2_000;
    game.submissionDeadline = Date.now() + 10_000;
    game.currentRetries = 0;
    game.currentSubmitted = false;
    return { room, game };
  }

  it("ignores submissions from players whose turn it is not", () => {
    const { room, game } = gameAtTurn();
    const bystander = getClient(room, "p2");

    game.handleInput(bystander, takeInput(1));

    expect(game.attempts.has("p2")).toBe(false);
    expect(bystander.send).not.toHaveBeenCalledWith("sound_submit_confirmed", expect.anything());
  });

  it("accepts submission from the current-turn player and confirms it", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, takeInput(1.2));

    expect(game.attempts.has("p1")).toBe(true);
    expect(game.attempts.get("p1").durationSecs).toBe(1.2);
    expect(game.attempts.get("p1").envelope).toHaveLength(30);
    expect(game.attempts.get("p1").brightness).toHaveLength(30);
    expect(current.send).toHaveBeenCalledWith("sound_submit_confirmed", {});
    expect(room.broadcast).toHaveBeenCalledWith("sound_player_submitted", {
      playerId: "p1",
      playerName: "Player0",
    });
  });

  it("accepts a take without brightness (older phone) and stores none", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");
    const { brightness: _drop, ...old } = takeInput(1.2);
    game.handleInput(current, old);
    expect(game.attempts.get("p1").brightness).toBeNull();
    expect(current.send).toHaveBeenCalledWith("sound_submit_confirmed", {});
  });

  it.each([
    [(n: number) => Array(n - 1).fill(0.5), "Sound data doesn't match the recording length"],
    [(n: number) => Array(n).fill(1.5), "Invalid sound data"],
    [() => "bright", "Invalid sound data"],
  ])("rejects a brightness contour that doesn't fit the envelope (%#)", (make, reason) => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");
    const input = takeInput(1.2);
    game.handleInput(current, { ...input, brightness: make(input.envelope.length) });
    expect(game.attempts.has("p1")).toBe(false);
    expect(current.send).toHaveBeenCalledWith("sound_submit_rejected", { reason });
  });

  it("accepts a take without audio (the envelope is what's scored)", () => {
    const { room, game } = gameAtTurn();
    const { audioBase64: _drop, ...noAudio } = takeInput(1);
    game.handleInput(getClient(room, "p1"), noAudio);
    expect(game.attempts.get("p1").audioBase64).toBe("");
    expect(game.attempts.get("p1").envelope.length).toBe(25);
  });

  it("ignores a duplicate submission after the first is accepted", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    const first = takeInput(1);
    game.handleInput(current, first);
    const firstSubmittedAt = game.attempts.get("p1").submittedAt;
    game.handleInput(current, { ...takeInput(1.5), audioBase64: fakeAudioBase64(3_000) });

    expect(game.attempts.get("p1").audioBase64).toBe(first.audioBase64);
    expect(game.attempts.get("p1").submittedAt).toBe(firstSubmittedAt);
  });

  it("rejects audio over the size cap with sound_submit_rejected", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, { ...takeInput(1), audioBase64: "A".repeat(500_001) });

    expect(game.attempts.has("p1")).toBe(false);
    expect(current.send).toHaveBeenCalledWith("sound_submit_rejected", { reason: "Audio too large" });
  });

  it("rejects a take longer than the window that was open (fake / stale data)", () => {
    const { room, game } = gameAtTurn();
    game.recordStartedAt = Date.now() - 1_000; // opened 1 s ago
    const current = getClient(room, "p1");
    game.handleInput(current, takeInput(3));
    expect(game.attempts.has("p1")).toBe(false);
    expect(current.send).toHaveBeenCalledWith("sound_submit_rejected", expect.objectContaining({ reason: expect.any(String) }));
  });

  it("allows exactly one retry (MAX_RETRIES) and ignores further retries", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, { action: "retry_recording" });
    expect(game.currentRetries).toBe(1);
    expect(current.send).toHaveBeenCalledWith("sound_record_start", expect.objectContaining({ retriesUsed: 1 }));

    game.handleInput(current, { action: "retry_recording" });
    expect(game.currentRetries).toBe(1);
  });

  it("ignores retry after the player has submitted", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, takeInput(1));
    game.handleInput(current, { action: "retry_recording" });

    expect(game.currentRetries).toBe(0);
  });

  it("ignores submissions outside the recording window (prepare/countdown/after timeout)", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");
    for (const stage of ["prepare", "countdown", "turn_complete", "scoring"]) {
      game.stage = stage;
      game.handleInput(current, takeInput(1));
      game.handleInput(current, { action: "retry_recording" });
    }
    expect(game.attempts.size).toBe(0);
    expect(game.currentRetries).toBe(0);
  });

  // G06-1: wrong-typed fields used to be accepted and throw later inside the
  // async runRound (Buffer.from(1) / mimeType.includes), wedging the room.
  it.each([
    [{ envelope: undefined }, "No sound data"],
    [{ envelope: "0.1,0.2" }, "No sound data"],
    [{ envelope: [0.1, Number.NaN, ...Array(23).fill(0.1)] }, "Invalid sound data"],
    [{ audioBase64: 1 }, "Invalid audio data"],
    [{ audioBase64: { length: 5 } }, "Invalid audio data"],
    [{ audioBase64: "not base64 at all!" }, "Invalid audio data"],
    [{ audioBase64: "AAAA" }, "Recording too short"],
    [{ durationSecs: "1.5" }, "Invalid recording length"],
    [{ durationSecs: null }, "Invalid recording length"],
    [{ durationSecs: undefined }, "Invalid recording length"],
  ])("rejects malformed submission %j synchronously (G06-1/G06-3)", (fields, reason) => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    expect(() => game.handleInput(current, { ...takeInput(1), ...fields })).not.toThrow();

    expect(game.attempts.has("p1")).toBe(false);
    expect(game.currentSubmitted).toBe(false);
    expect(current.send).toHaveBeenCalledWith("sound_submit_rejected", { reason });
  });

  it("drops a non-string or non-audio mimeType instead of storing it (G06-1)", () => {
    const { room, game } = gameAtTurn(["p1", "p2"]);
    game.handleInput(getClient(room, "p1"), { ...takeInput(1), mimeType: 1 });
    expect(game.attempts.get("p1").mimeType).toBeUndefined();
    game.currentPlayerId = "p2";
    game.currentSubmitted = false;
    game.handleInput(getClient(room, "p2"), { ...takeInput(1), mimeType: "text/html" });
    expect(game.attempts.get("p2").mimeType).toBeUndefined();
    expect(() => game._computeScores()).not.toThrow();
  });

  it("clamps the reported duration to the observed recording window (G06-3)", () => {
    const { room, game } = gameAtTurn(["p1", "p2", "p3"]);
    const windowSecs = game.recordingMs / 1000;
    game.recordStartedAt = Date.now() - 1_000; // window opened 1 s ago
    game.handleInput(getClient(room, "p1"), { ...takeInput(1), durationSecs: 999 });
    expect(game.attempts.get("p1").durationSecs).toBeLessThanOrEqual(1.1);

    game.currentTurnIndex = 1;
    game.currentPlayerId = "p2";
    game.currentSubmitted = false;
    game.recordStartedAt = Date.now() - 60_000;
    game.handleInput(getClient(room, "p2"), { ...takeInput(windowSecs), durationSecs: 999 });
    expect(game.attempts.get("p2").durationSecs).toBe(windowSecs);

    game.currentTurnIndex = 2;
    game.currentPlayerId = "p3";
    game.currentSubmitted = false;
    game.handleInput(getClient(room, "p3"), { ...takeInput(0.4), durationSecs: -4 });
    expect(game.attempts.get("p3").durationSecs).toBe(0);
  });

  it("ignores malformed input without throwing", () => {
    const { room, game } = gameAtTurn();
    expect(() => game.handleInput(getClient(room, "p1"), null)).not.toThrow();
    expect(() => game.handleInput(getClient(room, "p1"), {})).not.toThrow();
    expect(() => game.handleInput(getClient(room, "p1"), { action: "nonsense" })).not.toThrow();
    expect(() => game.handleInput(getClient(room, "p1"), { action: "level", v: "loud" })).not.toThrow();
  });

  it("relays the recorder's live level (clamped, throttled) and nobody else's", () => {
    vi.useFakeTimers();
    const { room, game } = gameAtTurn();
    game.handleInput(getClient(room, "p2"), { action: "level", v: 9 });
    expect(broadcastCalls(room, "sound_level")).toHaveLength(0);

    game.handleInput(getClient(room, "p1"), { action: "level", v: 99 });
    game.handleInput(getClient(room, "p1"), { action: "level", v: 3 }); // too soon
    expect(broadcastCalls(room, "sound_level")).toEqual([["sound_level", { playerId: "p1", v: 15 }]]);

    vi.advanceTimersByTime(100);
    game.handleInput(getClient(room, "p1"), { action: "level", v: -2 });
    game.handleInput(getClient(room, "p1"), { action: "level", v: Number.NaN });
    expect(broadcastCalls(room, "sound_level").map((c: unknown[]) => (c[1] as { v: number }).v)).toEqual([15, 0]);
  });

  it("tells everyone the recorder is reviewing (once), and stops level relays", () => {
    const { room, game } = gameAtTurn();
    game.handleInput(getClient(room, "p2"), { action: "recording_stopped" });
    expect(broadcastCalls(room, "sound_player_reviewing")).toHaveLength(0);

    game.handleInput(getClient(room, "p1"), { action: "recording_stopped" });
    game.handleInput(getClient(room, "p1"), { action: "recording_stopped" });
    const reviewing = broadcastCalls(room, "sound_player_reviewing");
    expect(reviewing).toHaveLength(1);
    expect(reviewing[0][1]).toMatchObject({ playerId: "p1", playerName: "Player0" });
    expect(reviewing[0][1].remainingMs).toBeGreaterThan(0);

    game.handleInput(getClient(room, "p1"), { action: "level", v: 5 });
    expect(broadcastCalls(room, "sound_level")).toHaveLength(0);

    // A retry goes back to recording.
    game.handleInput(getClient(room, "p1"), { action: "retry_recording" });
    expect(game.currentReviewing).toBe(false);
  });
});

// ── Scoring ─────────────────────────────────────────────────────────────────

describe("_computeScores", () => {
  function gameWithAttempts(
    attempts: Array<{ playerId: string; envelope?: number[]; brightness?: number[]; audioBase64?: string }>,
  ) {
    const room = createRoomStub(attempts.map((a) => [a.playerId, a.playerId] as [string, string]));
    const game = new SoundReplicationGame(room) as any;
    game.currentTarget = getSoundTarget("whoosh");
    for (const a of attempts) {
      const envelope = a.envelope ?? [];
      game.attempts.set(a.playerId, {
        playerId: a.playerId,
        playerName: a.playerId,
        audioBase64: a.audioBase64 ?? (envelope.length ? fakeAudioBase64() : ""),
        envelope,
        brightness: a.brightness ?? null,
        durationSecs: envelope.length / ENVELOPE_HZ,
        similarityScore: 0,
        match: null,
        retries: 0,
        submittedAt: Date.now(),
      });
    }
    return { room, game };
  }

  const whooshTarget = getSoundTarget("whoosh")!;

  it("empty attempts (no recording) score 0 and earn no participation bonus (G06-5)", () => {
    const { game } = gameWithAttempts([{ playerId: "p1" }]);
    game._computeScores();

    expect(game.attempts.get("p1").similarityScore).toBe(0);
    expect(game.pendingScores.get("p1")).toBe(0);
  });

  it("a real imitation earns participation + similarity points and the best-match bonus", () => {
    const { game } = gameWithAttempts([
      { playerId: "p1", ...synthPair({ src: whooshTarget }) },
      { playerId: "p2" },
    ]);
    game._computeScores();

    const similarity = game.attempts.get("p1").similarityScore;
    expect(similarity).toBeGreaterThan(85);
    expect(similarity).toBeLessThanOrEqual(100);
    expect(game.pendingScores.get("p1")).toBe(50 + similarity * 10 + 200);
    // p2 (no recording) gets nothing — no participation, no best-match bonus.
    expect(game.pendingScores.get("p2")).toBe(0);
  });

  it("ranks an imitation above talking, a steady tone and silence", () => {
    const { game } = gameWithAttempts([
      { playerId: "mimic", ...synthPair({ src: whooshTarget, jitterDb: 3 }) },
      { playerId: "talker", ...synthPair({ totalSecs: 5, extra: TALKING }) },
      { playerId: "hummer", ...synthPair({ totalSecs: 5, extra: [[0, 5, 0.2, "flat"]] }) },
      { playerId: "quiet", envelope: synthTake({ totalSecs: 1.5, noise: 0.002 }) },
    ]);
    game._computeScores();
    const s = (id: string) => game.attempts.get(id).similarityScore;
    expect(s("mimic")).toBeGreaterThan(s("talker") + 50);
    expect(s("mimic")).toBeGreaterThan(s("hummer") + 50);
    expect(s("quiet")).toBe(0);
    expect(game.pendingScores.get("mimic")).toBeGreaterThan(game.pendingScores.get("talker"));
  });

  it("a silent take scores 0 and earns no participation bonus, even with audio and a perfect length", () => {
    const { game } = gameWithAttempts([
      { playerId: "p1", envelope: synthTake({ totalSecs: 0.43, noise: 0.001 }).concat(Array(8).fill(0.001)) },
    ]);
    game._computeScores();
    expect(game.attempts.get("p1").similarityScore).toBe(0);
    expect(game.pendingScores.get("p1")).toBe(0);
    expect(game.attempts.get("p1").match.hint).toBe("silent");
  });

  it("never throws or produces NaN on corrupt stored attempts (G06-1)", () => {
    const { game } = gameWithAttempts([
      { playerId: "p1", ...synthPair({ src: whooshTarget }) },
      { playerId: "p2" },
    ]);
    game.attempts.get("p1").mimeType = 7;
    game.attempts.get("p1").brightness = ["x"];
    game.attempts.get("p2").envelope = "nope";

    expect(() => game._computeScores()).not.toThrow();
    for (const [, points] of game.pendingScores) expect(Number.isFinite(points)).toBe(true);
    for (const attempt of game.attempts.values()) expect(Number.isFinite(attempt.similarityScore)).toBe(true);
  });
});

describe("scoreRound", () => {
  it("applies pending scores to player state and clears the map", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.pendingScores.set("p1", 500);
    game.pendingScores.set("p2", 50);
    game.pendingScores.set("ghost", 999); // no matching player — skipped

    game.scoreRound(1);

    expect(room.state.players.get("p1").score).toBe(500);
    expect(room.state.players.get("p2").score).toBe(50);
    expect(game.pendingScores.size).toBe(0);
  });
});

// ── Full round flow (fake timers) ───────────────────────────────────────────

/** Step fake time until `pred` holds (fails loudly if it never does). */
async function advanceUntil(pred: () => boolean, maxMs = 120_000, stepMs = 100) {
  for (let t = 0; t < maxMs && !pred(); t += stepMs) await vi.advanceTimersByTimeAsync(stepMs);
  if (!pred()) throw new Error("condition not reached");
}

/** Run a round where each player's take comes from `takeFor(id)` (null = no-show). */
async function playRound(
  room: ReturnType<typeof createRoomStub>,
  game: any,
  takeFor: (id: string) => TakePair | number[] | null,
) {
  const roundPromise = game.runRound(1);
  const done = new Set<string>();
  for (let elapsed = 0; elapsed < 300_000; elapsed += 100) {
    await vi.advanceTimersByTimeAsync(100);
    if (game.stage === "leaderboard" || game.stage === "idle") break;
    const id = game.currentPlayerId;
    if (game.stage !== "recording" || !id || done.has(id) || game.currentSubmitted) continue;
    const take = takeFor(id);
    done.add(id);
    if (!take) continue;
    const pair = Array.isArray(take) ? { envelope: take, brightness: undefined } : take;
    const env = pair.envelope;
    // Wait as long as the take lasts, like a real phone would.
    await vi.advanceTimersByTimeAsync(Math.ceil((env.length / ENVELOPE_HZ) * 1000) + 50);
    game.handleInput(getClient(room, id), takeInput(env.length / ENVELOPE_HZ, env, pair.brightness));
  }
  await vi.advanceTimersByTimeAsync(300_000);
  await roundPromise;
}

describe("runRound", () => {
  it("skips the round when no players have mic permission", async () => {
    const room = createRoomStub([
      ["p1", "Alice", "denied"],
      ["p2", "Bob", "prompt"],
    ]);
    const game = new SoundReplicationGame(room) as any;

    await game.runRound(1);

    expect(room.broadcast).toHaveBeenCalledWith("round_skipped", {
      reason: "No microphone-ready players",
    });
    expect(broadcastCalls(room, "sound_target_play")).toHaveLength(0);
  });

  it("announces the target with its clip, repeats and waveform, and who sits out", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"], ["p3", "Cleo", "denied"]]);
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);

    const [, payload] = broadcastCalls(room, "sound_target_play")[0];
    const target = getSoundTarget(payload.target.id)!;
    expect(target).toBeDefined();
    expect(payload.target).toMatchObject({ file: target.file, durationMs: target.durationMs, label: target.label });
    expect(payload.target.waveform).toHaveLength(64);
    expect(payload.target.envelope).toBeUndefined(); // scoring data stays on the server
    expect(payload.plays).toBe(target.durationMs <= 1_000 ? 3 : 2);
    expect(payload.durationMs).toBe(
      payload.leadInMs + payload.plays * target.durationMs + (payload.plays - 1) * payload.gapMs + 1_000,
    );
    expect(payload.sittingOut).toEqual([{ id: "p3", name: "Cleo" }]);
    expect(payload.turnOrder.map((t: { id: string }) => t.id).sort()).toEqual(["p1", "p2"]);

    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    game.teardown();
  });

  it("auto-submits empty attempts on timeout and still reveals results", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;

    const roundPromise = game.runRound(1);
    // Nobody submits — each turn runs to the recording+review timeout.
    await vi.advanceTimersByTimeAsync(120_000);
    await roundPromise;

    // Both players got a turn; both timed out into empty attempts.
    expect(broadcastCalls(room, "sound_turn_start")).toHaveLength(2);
    const completes = broadcastCalls(room, "sound_turn_complete");
    expect(completes).toHaveLength(2);
    for (const [, c] of completes) expect(c).toMatchObject({ submitted: false, skipped: false });

    // Scoring + reveal happened for both players (worst-first).
    expect(broadcastCalls(room, "sound_scoring")).toHaveLength(1);
    const reveals = broadcastCalls(room, "sound_result_reveal");
    expect(reveals).toHaveLength(2);
    for (const [, payload] of reveals) {
      expect(payload.similarityScore).toBe(0);
      expect(payload.hasAudio).toBe(false);
      expect(payload.hint).toBe("no_take");
    }

    const leaderboard = broadcastCalls(room, "sound_round_leaderboard");
    expect(leaderboard).toHaveLength(1);
    expect(leaderboard[0][1].results).toHaveLength(2);

    game.teardown();
  });

  it("the player who imitates the target wins; reveals run worst → best with curves", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"], ["p3", "Cleo"]]);
    const game = new SoundReplicationGame(room) as any;

    await playRound(room, game, (id) => {
      if (id === "p1") return synthPair({ src: game.currentTarget, totalSecs: 2.5, jitterDb: 3 });
      if (id === "p2") return synthPair({ totalSecs: 3, extra: TALKING });
      return synthPair({ totalSecs: 1.2, noise: 0.002 }); // said nothing
    });

    const reveals = broadcastCalls(room, "sound_result_reveal").map((c: unknown[]) => c[1] as any);
    expect(reveals.map((r: { playerId: string }) => r.playerId)).toEqual(["p3", "p2", "p1"]);
    expect(reveals[2]).toMatchObject({ isLast: true, rank: 1 });
    expect(reveals[2].similarityScore).toBeGreaterThan(reveals[1].similarityScore + 40);
    expect(reveals[0]).toMatchObject({ similarityScore: 0, hint: "silent" });
    // The imitation's brightness matched too (−1 would mean none was sent).
    expect(reveals[2].timbre).toBeGreaterThan(70);
    expect(reveals[2].targetCurve.length).toBeGreaterThan(3);
    expect(reveals[2].takeCurve).toHaveLength(reveals[2].targetCurve.length);
    expect(reveals[2].targetLabel).toBe(game.currentTarget.label);
    // No TV: nothing to play, standard reveal length.
    for (const r of reveals) expect(r).toMatchObject({ playToMs: 0, revealMs: 5_000 });

    const lb = broadcastCalls(room, "sound_round_leaderboard")[0][1];
    expect(lb.results[0].playerId).toBe("p1");
    expect(lb.results[0].points).toBe(50 + lb.results[0].similarityScore * 10 + 200);
    game.teardown();
  });

  it("sends each take's audio to the TV only, and lengthens the reveal to play it", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"]], ["tv"]);
    const game = new SoundReplicationGame(room) as any;
    await playRound(room, game, (id) => (id === "p1" ? synthPair({ src: game.currentTarget, totalSecs: 2.5 }) : null));

    const tv = getClient(room, "tv");
    const audioMsgs = tv.send.mock.calls.filter((c: unknown[]) => c[0] === "sound_reveal_audio");
    expect(audioMsgs).toHaveLength(1);
    expect(audioMsgs[0][1]).toMatchObject({ playerId: "p1", mimeType: "audio/webm;codecs=opus" });
    expect(audioMsgs[0][1].audioBase64.length).toBeGreaterThan(0);
    for (const id of ["p1", "p2"]) {
      expect(sentTypes(getClient(room, id))).not.toContain("sound_reveal_audio");
    }
    const reveal = broadcastCalls(room, "sound_result_reveal").map((c: unknown[]) => c[1] as any).find((r: { playerId: string }) => r.playerId === "p1");
    expect(reveal.playToMs).toBeGreaterThan(0);
    expect(reveal.playToMs).toBeLessThanOrEqual(2_500);
    expect(reveal.revealMs).toBeGreaterThanOrEqual(5_000);
    expect(reveal.countUpAtMs).toBeGreaterThan(reveal.playToMs);
    // Perf: once the reveal is over the takes are freed.
    expect(game.attempts.size).toBe(2);
    for (const attempt of game.attempts.values()) expect(attempt.audioBase64).toBe("");
    game.teardown();
  });

  it("produces a deterministic turn order and target for the same room code and round", async () => {
    vi.useFakeTimers();
    const runs: Array<{ order: string[]; target: string }> = [];
    for (let run = 0; run < 2; run++) {
      const room = createRoomStub([
        ["p1", "Alice"],
        ["p2", "Bob"],
        ["p3", "Cleo"],
        ["p4", "Drew"],
      ]);
      const game = new SoundReplicationGame(room) as any;
      const roundPromise = game.runRound(1);
      await vi.advanceTimersByTimeAsync(300_000);
      await roundPromise;
      const targetPlay = broadcastCalls(room, "sound_target_play")[0][1];
      runs.push({ order: targetPlay.turnOrder.map((t: { id: string }) => t.id), target: targetPlay.target.id });
      game.teardown();
    }
    expect(runs[0]).toEqual(runs[1]);
    expect([...runs[0].order].sort()).toEqual(["p1", "p2", "p3", "p4"]);
  });

  it("a player offline when their turn comes is marked skipped (no row, no 'Waiting')", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);
    const second = game.turnOrder[1];
    room.state.players.get(second).isConnected = false;

    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    const skipped = broadcastCalls(room, "sound_turn_complete").map((c: unknown[]) => c[1] as any).find((c: { playerId: string }) => c.playerId === second);
    expect(skipped).toMatchObject({ skipped: true, submitted: false });
    expect(game.skippedTurnIds).toEqual([second]);
    expect(broadcastCalls(room, "sound_round_leaderboard")[0][1].results.map((r: { playerId: string }) => r.playerId)).not.toContain(second);
    game.teardown();
  });

  it("tells phones who is up next", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"], ["p3", "Cleo"]]);
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);
    await advanceUntil(() => game.stage === "prepare");
    const [, start] = broadcastCalls(room, "sound_turn_start")[0];
    expect(start.nextPlayerId).toBe(game.turnOrder[1]);
    expect(start.nextPlayerName).toBe(room.state.players.get(game.turnOrder[1]).name);
    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    const last = broadcastCalls(room, "sound_turn_complete").at(-1)[1];
    expect(last.nextPlayerId).toBe("");
    game.teardown();
  });
});

// ── Reconnect migration ─────────────────────────────────────────────────────

describe("onPlayerReconnected", () => {
  it("migrates turn order, in-flight attempt, and pending score to the new session id", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.turnOrder = ["p1", "p2"];
    game.attempts.set("p1", {
      playerId: "p1",
      playerName: "Alice",
      audioBase64: "AAAA",
      envelope: [0.1],
      durationSecs: 1,
      similarityScore: 42,
      match: null,
      retries: 0,
      submittedAt: Date.now(),
    });
    game.pendingScores.set("p1", 470);

    game.currentPlayerId = "p1";
    game.completedTurnIds = ["p1"];
    game.skippedTurnIds = ["p1"];
    game.onPlayerReconnected("p1", "p1-new");

    expect(game.turnOrder).toEqual(["p1-new", "p2"]);
    expect(game.currentPlayerId).toBe("p1-new");
    expect(game.completedTurnIds).toEqual(["p1-new"]);
    expect(game.skippedTurnIds).toEqual(["p1-new"]);
    expect(game.attempts.has("p1")).toBe(false);
    expect(game.attempts.get("p1-new").playerId).toBe("p1-new");
    expect(game.pendingScores.has("p1")).toBe(false);
    expect(game.pendingScores.get("p1-new")).toBe(470);
  });

  it("merges pending scores when the new id already has some", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.turnOrder = [];
    game.pendingScores.set("p1", 100);
    game.pendingScores.set("p1-new", 50);

    game.onPlayerReconnected("p1", "p1-new");

    expect(game.pendingScores.get("p1-new")).toBe(150);
  });
});

// ── Audit regressions: mid-round reconnect / display sync / drops ───────────

describe("mid-turn reconnect (G06-2 / GX-08)", () => {
  it("a refresh mid-recording keeps the turn, resumes the window, and adds no phantom row", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);

    await advanceUntil(() => game.stage === "recording");
    const oldId = game.currentPlayerId;
    const otherId = oldId === "p1" ? "p2" : "p1";
    const newId = `${oldId}-new`;
    const client = reclaimSlot(room, oldId, newId);
    game.onPlayerReconnected(oldId, newId, client);
    expect(game.currentPlayerId).toBe(newId);

    // The remounted phone asks for state and gets its recording window back.
    game.sendRoundStateSync(client);
    expect(sentTypes(client)).toEqual(["sound_round_sync", "sound_record_start"]);
    const snapshot = client.send.mock.calls[0][1];
    expect(snapshot).toMatchObject({ stage: "recording", currentPlayerId: newId, submitted: false, reviewing: false });
    expect(client.send.mock.calls[1][1].endsAt).toBe(game.submissionDeadline);

    await vi.advanceTimersByTimeAsync(1_500);
    game.handleInput(client, takeInput(1.4));
    expect(client.send).toHaveBeenCalledWith("sound_submit_confirmed", {});

    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;

    expect(game.attempts.has(oldId)).toBe(false);
    expect(game.attempts.get(newId).envelope.length).toBeGreaterThan(0);
    const leaderboard = broadcastCalls(room, "sound_round_leaderboard")[0][1];
    expect(leaderboard.results.map((r: { playerId: string }) => r.playerId).sort()).toEqual([newId, otherId].sort());
    const turnCompletes = broadcastCalls(room, "sound_turn_complete").map((c: unknown[]) => (c[1] as { playerId: string }).playerId);
    expect(turnCompletes).not.toContain(oldId);
    game.teardown();
  });

  it("a refresh during the prepare phase still delivers countdown + record window to the new id", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);

    await advanceUntil(() => game.stage === "prepare");
    const oldId = game.currentPlayerId;
    const newId = `${oldId}-new`;
    const client = reclaimSlot(room, oldId, newId);
    game.onPlayerReconnected(oldId, newId, client);

    game.sendRoundStateSync(client);
    expect(client.send.mock.calls[0][1]).toMatchObject({ stage: "prepare", currentPlayerId: newId });

    await advanceUntil(() => game.stage === "recording");
    expect(sentTypes(client)).toEqual(
      expect.arrayContaining(["sound_round_sync", "sound_countdown", "sound_record_start"]),
    );

    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    game.teardown();
  });
});

describe("display snapshot (GX-02)", () => {
  it("sends a TV the shared round snapshot at every stage — never the recorder's private window", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"]], ["tv"]);
    const game = new SoundReplicationGame(room) as any;
    const tv = getClient(room, "tv");
    const roundPromise = game.runRound(1);

    const syncAt = () => {
      tv.send.mockClear();
      game.sendRoundStateSync(tv);
      expect(sentTypes(tv)).toEqual(["sound_round_sync"]);
      return tv.send.mock.calls[0][1];
    };

    // Target playback (no TV was mounted when sound_target_play went out).
    const target = syncAt();
    expect(target).toMatchObject({ stage: "target", targetId: game.currentTarget.id, totalTurns: 2 });
    expect(target.target).toMatchObject({ id: game.currentTarget.id, file: game.currentTarget.file });
    expect(target.plays).toBeGreaterThanOrEqual(2);
    expect(target.turnOrder.map((t: { id: string }) => t.id).sort()).toEqual(["p1", "p2"]);
    expect(target.targetRemainingMs).toBeGreaterThan(0);

    await advanceUntil(() => game.stage === "recording");
    const recording = syncAt();
    expect(recording).toMatchObject({ stage: "recording", currentPlayerId: game.currentPlayerId, submitted: false });
    expect(recording.recordingRemainingMs).toBeGreaterThan(0);
    expect(recording.recordingMs).toBe(game.recordingMs);
    // Idempotent: the same moment yields the same snapshot.
    expect(syncAt()).toEqual(recording);

    // The recorder stops: the snapshot says "reviewing", not REC.
    game.handleInput(getClient(room, game.currentPlayerId), { action: "recording_stopped" });
    expect(syncAt().reviewing).toBe(true);

    await advanceUntil(() => game.stage === "turn_complete");
    expect(syncAt().completedPlayerIds).toHaveLength(1);

    await advanceUntil(() => game.stage === "reveal");
    const reveal = syncAt();
    expect(reveal.reveal).toMatchObject({ revealIndex: 0, totalPlayers: 2 });

    await advanceUntil(() => game.stage === "leaderboard");
    expect(syncAt().leaderboard.results).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(60_000);
    await roundPromise;
    game.teardown();
  });

  it("sends a non-recording phone only the shared snapshot", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);
    await advanceUntil(() => game.stage === "recording");
    const bystanderId = game.currentPlayerId === "p1" ? "p2" : "p1";
    const bystander = getClient(room, bystanderId);
    bystander.send.mockClear();

    game.sendRoundStateSync(bystander);
    expect(sentTypes(bystander)).toEqual(["sound_round_sync"]);

    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    game.teardown();
  });

  it("reports a skipped round in the snapshot", async () => {
    const room = createRoomStub([["p1", "Alice", "denied"], ["p2", "Bob", "denied"]], ["tv"]);
    const game = new SoundReplicationGame(room) as any;
    await game.runRound(1);
    const tv = getClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(tv.send.mock.calls[0][1]).toMatchObject({ stage: "skipped", skipReason: "No microphone-ready players" });
  });
});

describe("round robustness (G06-1 / G06-5 / GX-05)", () => {
  it("a malformed submission mid-round is rejected and the round still completes", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);

    await advanceUntil(() => game.stage === "recording");
    const current = getClient(room, game.currentPlayerId);
    game.handleInput(current, { action: "submit_recording", envelope: 1, audioBase64: 1, mimeType: 1, durationSecs: 1 });
    expect(current.send).toHaveBeenCalledWith("sound_submit_rejected", { reason: "No sound data" });

    await vi.advanceTimersByTimeAsync(300_000);
    await expect(roundPromise).resolves.toBeUndefined();
    expect(broadcastCalls(room, "sound_round_leaderboard")).toHaveLength(1);
    game.teardown();
  });

  it("players who never submit score 0 points (no participation bonus)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);
    await vi.advanceTimersByTimeAsync(120_000);
    await roundPromise;

    const leaderboard = broadcastCalls(room, "sound_round_leaderboard")[0][1];
    for (const row of leaderboard.results) expect(row.points).toBe(0);
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
    expect(room.state.players.get("p2").score).toBe(0);
    game.teardown();
  });

  it("practice-round pending scores never reach round 1, even when round 1 is skipped", async () => {
    const room = createRoomStub([["p1", "Alice", "denied"], ["p2", "Bob", "denied"]]);
    const game = new SoundReplicationGame(room) as any;
    game.pendingScores.set("p1", 999); // left over from the unscored practice round

    await game.runRound(1);
    game.scoreRound(1);

    expect(room.state.players.get("p1").score).toBe(0);
  });

  it("the practice round plays a different sound from round 1", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    room.state.isPracticeRound = true;
    const game = new SoundReplicationGame(room) as any;
    const practice = game.runRound(1);
    const practiceTarget = broadcastCalls(room, "sound_target_play")[0][1];
    expect(practiceTarget.practice).toBe(true);
    await vi.advanceTimersByTimeAsync(300_000);
    await practice;

    room.state.isPracticeRound = false;
    const round1 = game.runRound(1);
    const round1Target = broadcastCalls(room, "sound_target_play")[1][1];
    expect(round1Target.practice).toBe(false);
    expect(round1Target.target.id).not.toBe(practiceTarget.target.id);
    await vi.advanceTimersByTimeAsync(300_000);
    await round1;
    game.teardown();
  });

  it("a current player who drops for good ends their turn without a placeholder row", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);

    await advanceUntil(() => game.stage === "recording");
    const goneId = game.currentPlayerId;
    // GammaRoom: onPlayerDropped, then the slot is deleted.
    game.onPlayerDropped(goneId);
    room.state.players.delete(goneId);
    await vi.advanceTimersByTimeAsync(0);
    expect(game.stage).toBe("turn_complete");

    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    expect(game.attempts.has(goneId)).toBe(false);
    const leaderboard = broadcastCalls(room, "sound_round_leaderboard")[0][1];
    expect(leaderboard.results.map((r: { playerId: string }) => r.playerId)).not.toContain(goneId);
    game.teardown();
  });

  it("a player dropped before their turn is shown as skipped, not left 'Waiting'", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"], ["p3", "Cleo"]]);
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);
    const [first, second, third] = game.turnOrder;
    // `second`'s grace runs out while the target plays (GammaRoom: hook, then delete).
    game.onPlayerDropped(second);
    room.state.players.delete(second);

    await advanceUntil(() => game.stage === "prepare");
    expect(broadcastCalls(room, "sound_turn_start")[0][1]).toMatchObject({ playerId: first, nextPlayerId: third });
    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    const complete = broadcastCalls(room, "sound_turn_complete").map((c: unknown[]) => c[1] as any);
    expect(complete.find((c: { playerId: string }) => c.playerId === second)).toMatchObject({ skipped: true, submitted: false });
    expect(game.skippedTurnIds).toEqual([second]);
    expect(broadcastCalls(room, "sound_turn_start").map((c: unknown[]) => (c[1] as any).playerId)).toEqual([first, third]);
    game.teardown();
  });

  it("a sitting-out or eliminated player is never handed a turn or named as next", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"], ["p3", "Cleo"]]);
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);
    const [first, second, third] = game.turnOrder;
    // Connected, but the room ignores their input: a turn would only time out.
    room.state.players.get(second).sittingOut = true;
    room.state.players.get(third).isEliminated = true;

    await advanceUntil(() => game.stage === "prepare");
    expect(broadcastCalls(room, "sound_turn_start")[0][1]).toMatchObject({ playerId: first, nextPlayerId: "" });
    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    expect(broadcastCalls(room, "sound_turn_start")).toHaveLength(1);
    expect(game.skippedTurnIds).toEqual([second, third]);
    game.teardown();
  });

  it("a take submitted before its player dropped is still revealed and its points reach them", async () => {
    vi.useFakeTimers();
    const room = createRoomStub([["p1", "Alice"], ["p2", "Bob"]]);
    room.creditPoints = vi.fn(() => true);
    const game = new SoundReplicationGame(room) as any;
    const roundPromise = game.runRound(1);

    await advanceUntil(() => game.stage === "recording");
    const firstId = game.currentPlayerId;
    const firstName = room.state.players.get(firstId).name;
    const take = synthPair({ src: game.currentTarget, totalSecs: 2.5 });
    await vi.advanceTimersByTimeAsync(Math.ceil((take.envelope.length / ENVELOPE_HZ) * 1000) + 50);
    game.handleInput(getClient(room, firstId), takeInput(take.envelope.length / ENVELOPE_HZ, take.envelope, take.brightness));
    // Their phone locks and the grace runs out during the next turn.
    await advanceUntil(() => game.stage === "recording" && game.currentPlayerId !== firstId);
    game.onPlayerDropped(firstId);
    room.state.players.delete(firstId);

    await vi.advanceTimersByTimeAsync(300_000);
    await roundPromise;
    const row = broadcastCalls(room, "sound_round_leaderboard")[0][1].results.find((r: { playerId: string }) => r.playerId === firstId);
    expect(row).toMatchObject({ playerName: firstName, rank: 1 });
    expect(row.points).toBeGreaterThan(200);

    game.scoreRound(1);
    expect(room.creditPoints).toHaveBeenCalledWith(firstId, row.points);
    game.teardown();
  });
});

// ── Teardown ────────────────────────────────────────────────────────────────

describe("teardown", () => {
  it("clears attempts and pending scores", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.attempts.set("p1", { playerId: "p1" });
    game.pendingScores.set("p1", 100);

    game.teardown();

    expect(game.attempts.size).toBe(0);
    expect(game.pendingScores.size).toBe(0);
    expect(game.isCancelled()).toBe(true);
  });
});

describe("phone measuring code (soundReplicationEnvelope.ts parity)", () => {
  it("uses the server's frame rate and silence/flat thresholds", () => {
    expect(CLIENT_ENVELOPE_HZ).toBe(ENVELOPE_HZ);
    expect(CLIENT_SILENT_RMS).toBe(SILENT_RMS);
    expect(CLIENT_FLAT_RANGE_DB).toBe(FLAT_RANGE_DB);
  });

  it("bins ~20 ms analyser readings into 40 ms frames the server accepts", () => {
    const target = getSoundTarget("whoosh")!;
    // Readings every 20 ms (with jitter and a dropped timer tick) of a take
    // shaped like the target, starting 0.6 s in, inside a 4 s window.
    const readings: Array<[number, number]> = [];
    for (let t = 0; t < 4000; t += 20 + (t % 7)) {
      if (t > 1500 && t < 1600) continue; // a hiccup: no readings for 100 ms
      const frame = Math.floor((t - 600) / (1000 / ENVELOPE_HZ));
      const v = frame >= 0 && frame < target.envelope.length ? 0.2 * target.envelope[frame] : 0;
      const rms = Math.max(0.003, v);
      readings.push([t, rms * rms]);
    }
    const { envelope, coverage } = binEnvelope(readings, 4000);
    expect(envelope).toHaveLength(100);
    expect(coverage).toBeGreaterThan(0.9);
    expect(envelope.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
    const check = checkEnvelope(envelope, envelope.length / ENVELOPE_HZ, 6);
    expect(check.ok).toBe(true);
    expect(matchEnvelope(target.envelope, envelope).score).toBeGreaterThanOrEqual(80);
  });

  it("fills gaps by interpolation and reports zero coverage with no readings", () => {
    const { envelope } = binEnvelope([[0, 0.01], [200, 0.09]], 240);
    expect(envelope).toHaveLength(6);
    expect(envelope[0]).toBeCloseTo(0.1, 3);
    expect(envelope[5]).toBeCloseTo(0.3, 3);
    expect(envelope[2]).toBeGreaterThan(envelope[0]);
    expect(envelope[2]).toBeLessThan(envelope[5]);
    expect(binEnvelope([], 1000)).toEqual({ envelope: [], coverage: 0 });
  });

  it("decode fallback: frame RMS of PCM matches the 25 Hz envelope", () => {
    const rate = 48_000;
    const samples = new Float32Array(rate); // 1 s
    for (let i = rate / 2; i < rate; i++) samples[i] = (i % 2 ? 0.5 : -0.5);
    const env = envelopeFromSamples(samples, rate);
    expect(env).toHaveLength(25);
    expect(env[0]).toBe(0);
    expect(env[24]).toBeCloseTo(0.5, 3);
  });

  it("the review screen's silent/flat warning agrees with the server", () => {
    const tone = Array.from({ length: 60 }, (_, i) => 0.05 * (1 + 0.05 * Math.sin(i)));
    const silence = Array.from({ length: 60 }, () => 0.002);
    const real = [...Array(10).fill(0.003), ...getSoundTarget("clap")!.envelope.map((v) => 0.3 * v), ...Array(10).fill(0.003)];
    for (const env of [tone, silence, real]) {
      const server = takeQuality(env);
      const client = clientTakeQuality(env);
      expect(client === "quiet" ? "" : client).toBe(server);
    }
    expect(clientTakeQuality(real)).toBe("");
    expect(clientTakeQuality(real.map((v) => v * 0.05))).toBe("quiet");
  });

  it("level steps stay inside the server's 0–15 relay range", () => {
    for (const rms of [0, 1e-6, 0.001, 0.01, 0.1, 0.5, 1, 2]) {
      const v = levelStep(rms);
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(15);
    }
    expect(levelStep(0.3)).toBeGreaterThan(levelStep(0.01));
  });

  it("plays only the game's own clip paths, and draws curves in 0–1", () => {
    for (const t of SOUND_TARGETS) expect(isPlayableTargetFile(t.file)).toBe(true);
    for (const bad of ["https://evil.example/x.wav", "/../secret.wav", "/a.exe", "", 42, null]) {
      expect(isPlayableTargetFile(bad)).toBe(false);
    }
    const curve = displayCurve(getSoundTarget("whip")!.envelope, 40);
    expect(curve).toHaveLength(40);
    expect(Math.max(...curve)).toBe(1);
    expect(curve.every((v) => v >= 0 && v <= 1)).toBe(true);
    expect(displayCurve([], 40)).toEqual([]);
  });
});

// ── Brightness on the phone, and the real clips ──────────────────────────────

/** Minimal WAV reader (PCM 16/24-bit, float32) → mono samples. */
function readWav(file: string): { rate: number; samples: Float32Array } {
  const buf = readFileSync(join(__dirname, "../../audio", file));
  let off = 12;
  let tag = 1;
  let ch = 1;
  let rate = 44_100;
  let bits = 16;
  let dataStart = 0;
  let dataSize = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString("latin1", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      tag = buf.readUInt16LE(body);
      ch = buf.readUInt16LE(body + 2);
      rate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
      if (tag === 0xfffe) tag = buf.readUInt16LE(body + 24);
    } else if (id === "data") {
      dataStart = body;
      dataSize = Math.min(size, buf.length - body);
    }
    off = body + size + (size & 1);
  }
  const bps = bits / 8;
  const n = Math.floor(dataSize / (bps * ch));
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let c = 0; c < ch; c++) {
      const p = dataStart + (i * ch + c) * bps;
      if (tag === 3) sum += buf.readFloatLE(p);
      else if (bps === 2) sum += buf.readInt16LE(p) / 32768;
      else sum += buf.readIntLE(p, 3) / 8388608;
    }
    samples[i] = sum / ch;
  }
  return { rate, samples };
}

/** The phone's decode-fallback measurement of a clip, as a take. */
function measureClip(samples: Float32Array, rate: number): TakePair {
  return { envelope: envelopeFromSamples(samples, rate), brightness: brightnessFromSamples(samples, rate) };
}

/** A clip as a take: 0.5 s of quiet room before and 1 s after it. */
function clipAsTake(file: string): TakePair {
  const { rate, samples } = readWav(file);
  const take = new Float32Array(samples.length + Math.round(rate * 1.5));
  const rnd = lcg(3);
  for (let i = 0; i < take.length; i++) take[i] = (rnd() * 2 - 1) * 0.002;
  take.set(samples.map((v) => v * 0.5), Math.round(rate * 0.5));
  return measureClip(take, rate);
}

const WAV_TARGETS: Array<[string, string]> = [
  ["clap", "disco_clap.wav"],
  ["hey", "men_shouting_hey.wav"],
  ["whip", "whip_crack.wav"],
];

describe("phone brightness measurement (soundReplicationEnvelope.ts)", () => {
  const sine = (hz: number, secs: number, amp: number, rate = 48_000) =>
    Float32Array.from({ length: Math.round(secs * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));

  it("places frequencies on the 100 Hz–8 kHz log scale", () => {
    expect(brightnessOfHz(100)).toBe(0);
    expect(brightnessOfHz(8000)).toBe(1);
    expect(brightnessOfHz(50)).toBe(0);
    expect(brightnessOfHz(20_000)).toBe(1);
    expect(brightnessOfHz(Math.sqrt(100 * 8000))).toBeCloseTo(0.5, 6);
  });

  it("measures a pure tone at its own frequency, frame for frame with the envelope", () => {
    for (const hz of [300, 1000, 3000]) {
      const s = sine(hz, 1, 0.3);
      const b = brightnessFromSamples(s, 48_000);
      expect(b).toHaveLength(envelopeFromSamples(s, 48_000).length);
      for (const v of b.slice(1)) expect(v).toBeCloseTo(brightnessOfHz(hz), 1);
    }
    // A bright tone reads brighter than a dark one.
    expect(brightnessFromSamples(sine(3000, 0.5, 0.3), 48_000)[5]).toBeGreaterThan(
      brightnessFromSamples(sine(300, 0.5, 0.3), 48_000)[5] + 0.4,
    );
  });

  it("gives quiet frames no brightness (0)", () => {
    expect(brightnessFromSamples(new Float32Array(48_000), 48_000).every((v) => v === 0)).toBe(true);
    expect(brightnessFromSamples(sine(1000, 1, 0.001), 48_000).every((v) => v === 0)).toBe(true);
  });

  it("ignores silent analyser bins and averages readings by power", () => {
    expect(spectrumBrightness(new Float32Array(512).fill(-Infinity), 48_000)).toBeNull();
    expect(binBrightness([[10, 0.2, 1], [30, 0.8, 3], [130, 0.5, 1]], 4)).toEqual([0.65, 0, 0, 0.5]);
    expect(binBrightness([], 3)).toEqual([0, 0, 0]);
  });

  for (const [id, file] of WAV_TARGETS) {
    it(`targets.ts holds a fresh measurement of ${file} (envelope + brightness)`, () => {
      const target = getSoundTarget(id)!;
      const { rate, samples } = readWav(file);
      const m = measureClip(samples, rate);
      const peak = Math.max(...m.envelope);
      const env = m.envelope.slice(0, target.envelope.length).map((v) => Math.round((v / peak) * 10_000) / 10_000);
      env.forEach((v, i) => expect(Math.abs(v - target.envelope[i])).toBeLessThan(0.002));
      m.brightness.slice(0, target.envelope.length).forEach((b, i) => {
        const expected = env[i] >= 10 ** (-30 / 20) ? b : 0;
        expect(Math.abs(expected - target.brightness[i])).toBeLessThan(0.002);
      });
    });
  }

  it("the real clips, measured the phone's way, match themselves and not each other", () => {
    const takes = Object.fromEntries(WAV_TARGETS.map(([id, file]) => [id, clipAsTake(file)]));
    for (const [id] of WAV_TARGETS) {
      const target = getSoundTarget(id)!;
      expect(scoreTake(target, takes[id]).score).toBeGreaterThanOrEqual(85);
    }
    const clap = getSoundTarget("clap")!;
    const hey = getSoundTarget("hey")!;
    const whoosh = getSoundTarget("whoosh")!;
    const whip = getSoundTarget("whip")!;
    expect(scoreTake(hey, takes.clap).score).toBeLessThanOrEqual(40);
    expect(scoreTake(whoosh, takes.clap).score).toBeLessThanOrEqual(40);
    expect(scoreTake(clap, takes.hey).score).toBeLessThanOrEqual(40);
    expect(scoreTake(whoosh, takes.whip).score).toBeLessThan(scoreTake(whip, takes.whip).score - 40);
    // The measured contour passes the server's payload check.
    expect(checkBrightness(takes.clap.brightness, takes.clap.envelope.length).ok).toBe(true);
  });
});
