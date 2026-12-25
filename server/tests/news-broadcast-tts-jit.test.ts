/**
 * server/tests/news-broadcast-tts-jit.test.ts
 *
 * News Broadcast against the REAL speech queue (src/tts) with a fake engine.
 * Memory only: clips are made just ahead of airing and freed once aired, so a
 * room holds at most about two clips, every segment still airs with audio,
 * and a room that ends early never pays for the segments that did not air.
 * With a bucket: every clip is made as soon as scripts are filed and waits in
 * the bucket; memory still holds about two clips, and nothing is left behind.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import NewsBroadcastGame from "../src/games/registry-45-news-broadcast";
import { setTTSServiceForTests, TTSService } from "../src/tts";
import { ClipStore, MemoryClips, type ClipBucket, type StoredClip } from "../src/tts/clipStore";
import type { SynthesisOutcome, TTSEngine } from "../src/tts/engines";

/** MPEG-2 Layer III, 48 kbps, 24 kHz: 144-byte frames of 24 ms. 250 frames = 6 s, 36 KB. */
const CLIP_FRAMES = 250;
const CLIP_BYTES = 144 * CLIP_FRAMES;
function mp3(): Buffer {
  const frame = Buffer.alloc(144);
  frame.set([0xff, 0xf3, 0x64, 0xc4]);
  return Buffer.concat(Array.from({ length: CLIP_FRAMES }, () => frame));
}

function createRoomStub(playerIds: string[]) {
  const players = new Map(
    playerIds.map((id) => [id, {
      id,
      name: id,
      score: 0,
      isReady: false,
      isEliminated: false,
      isConnected: true,
      disconnectedAt: 0,
      currentMatchOpponentId: "",
      micPermission: "granted",
      motionPermission: "granted",
    }]),
  );
  return {
    roomId: "room-jit",
    state: {
      phase: "in_round",
      selectedGame: "registry-45-news-broadcast",
      hostSessionId: playerIds[0],
      roomCode: "JITS",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: { roundCount: 1, timeLimitSecs: 60, practiceRoundEnabled: false, matchMode: "all" },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function fakeBucket() {
  const objects = new Map<string, StoredClip>();
  const bucket: ClipBucket = {
    description: "fake bucket",
    put: vi.fn(async (id, clip) => void objects.set(id, clip)),
    get: vi.fn(async (id) => objects.get(id) ?? null),
    stat: vi.fn(async (id) => (objects.has(id) ? {} : null)),
    remove: vi.fn(async (id) => void objects.delete(id)),
  };
  return { bucket, objects };
}

function setup(players: number, bucket: ClipBucket | null = null) {
  vi.useFakeTimers();
  // Each synthesis takes 1.5 s, like a real cloud call.
  const engine: TTSEngine = {
    name: "azure",
    description: "fake",
    synthesize: vi.fn(
      () => new Promise<SynthesisOutcome>((resolve) => {
        setTimeout(() => resolve({ ok: true, audio: mp3(), mimeType: "audio/mpeg" }), 1_500);
      }),
    ),
    probe: vi.fn(async () => ({ ok: true as const })),
  };
  const service = new TTSService({ engine, store: new ClipStore(new MemoryClips(64 * 1024 * 1024), bucket) });
  setTTSServiceForTests(service);

  const room = createRoomStub(Array.from({ length: players }, (_, i) => `p${i + 1}`));
  // Memory held at each moment a segment goes on air.
  const heldAtAir: number[] = [];
  /** Syntheses started before the broadcast began (made ahead). */
  let madeBeforeBuffering = -1;
  const broadcast = room.broadcast;
  room.broadcast = vi.fn((type: string, payload: unknown) => {
    if (type === "presentation_start") heldAtAir.push(service.store.memory.usedBytes);
    if (type === "broadcast_buffering_start") madeBeforeBuffering = (engine.synthesize as any).mock.calls.length;
    return broadcast(type, payload);
  });
  const game = new NewsBroadcastGame(room) as any;
  return { engine, service, room, game, heldAtAir, madeBefore: () => madeBeforeBuffering };
}

function presentations(room: any) {
  return room.broadcast.mock.calls
    .filter((call: unknown[]) => call[0] === "presentation_start")
    .map((call: unknown[]) => (call[1] as any).entry);
}

afterEach(() => {
  setTTSServiceForTests(null);
  vi.useRealTimers();
});

describe("News Broadcast speech, just in time", () => {
  it("airs every segment with audio while holding at most two clips", async () => {
    const { engine, service, room, game, heldAtAir } = setup(6);

    const round = game.runRound(1);
    // Nobody types: every stage files stand-ins at its deadline.
    await vi.advanceTimersByTimeAsync(1_200_000);
    await round;

    const aired = presentations(room);
    expect(aired).toHaveLength(6);
    expect(aired.every((entry: any) => entry.artifactReady && !entry.captionsOnly)).toBe(true);
    // Six segments, six syntheses: none wasted, none repeated.
    expect(engine.synthesize).toHaveBeenCalledTimes(6);
    // On air: the current clip, plus the next one once it is ready.
    expect(Math.max(...heldAtAir)).toBeLessThanOrEqual(2 * CLIP_BYTES);
    // Round over: nothing left behind.
    expect(service.store.memory.usedBytes).toBe(0);
    game.teardown();
  });

  it("never synthesises the segments of a room that ends early", async () => {
    const { engine, service, room, game } = setup(6);

    void game.runRound(1);
    for (let t = 0; t < 1_200_000 && presentations(room).length < 2; t += 500) {
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(presentations(room)).toHaveLength(2);
    game.teardown(); // the host ends the game during the second segment
    await vi.advanceTimersByTimeAsync(60_000);

    // Segments 1–2 aired and segment 3 was being prepared; 4–6 were never made.
    expect((engine.synthesize as any).mock.calls.length).toBeLessThanOrEqual(3);
    expect(service.store.memory.usedBytes).toBe(0);
  });

  it("with a bucket, makes every clip as soon as scripts are filed, yet holds at most two in memory", async () => {
    const { bucket, objects } = fakeBucket();
    const { engine, service, room, game, heldAtAir, madeBefore } = setup(6, bucket);

    const round = game.runRound(1);
    await vi.advanceTimersByTimeAsync(1_200_000);
    await round;

    // All six were made ahead, during the visual and logo stages.
    expect(madeBefore()).toBe(6);
    expect(engine.synthesize).toHaveBeenCalledTimes(6);
    const aired = presentations(room);
    expect(aired).toHaveLength(6);
    expect(aired.every((entry: any) => entry.artifactReady && !entry.captionsOnly)).toBe(true);
    expect(Math.max(...heldAtAir)).toBeLessThanOrEqual(2 * CLIP_BYTES);
    // Every clip is already in memory when it airs (pulled from the bucket on
    // promotion; segments 1–2 were made in the window), so the TV never waits
    // on the bucket.
    expect(Math.min(...heldAtAir)).toBeGreaterThanOrEqual(CLIP_BYTES);
    expect(bucket.get).toHaveBeenCalledTimes(4);
    expect(service.store.memory.usedBytes).toBe(0);
    expect(objects.size).toBe(0);
    game.teardown();
  });

  it("with a bucket, a room that ends early leaves nothing behind", async () => {
    const { bucket, objects } = fakeBucket();
    const { room, game, service } = setup(6, bucket);

    void game.runRound(1);
    for (let t = 0; t < 1_200_000 && presentations(room).length < 2; t += 500) {
      await vi.advanceTimersByTimeAsync(500);
    }
    game.teardown();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(objects.size).toBe(0);
    expect(service.store.memory.usedBytes).toBe(0);
  });
});
