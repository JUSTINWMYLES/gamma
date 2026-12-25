/**
 * server/tests/news-broadcast-perf.test.ts
 *
 * News Broadcast load guards: an unchanged progress counter is not
 * re-broadcast to the room, and media searches run one at a time per player
 * (latest query wins). TTS is disabled (no TTS_API_URL); Klipy is mocked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const pendingFetches: Array<{ query: string; resolve: (v: unknown[]) => void }> = [];
vi.mock("../src/games/registry-45-news-broadcast/klipyMedia", () => ({
  isKlipyConfigured: () => true,
  fetchKlipyMedia: vi.fn(
    (query: string) => new Promise((resolve) => pendingFetches.push({ query, resolve })),
  ),
}));

import NewsBroadcastGame from "../src/games/registry-45-news-broadcast";
import { fetchKlipyMedia } from "../src/games/registry-45-news-broadcast/klipyMedia";

function createRoomStub(playerIds: string[] = ["p1", "p2", "p3"]) {
  const players = new Map(
    playerIds.map((id, i) => [
      id,
      { id, name: `Player${i + 1}`, score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 },
    ]),
  );
  return {
    roomId: "room-nb-perf",
    state: {
      phase: "in_round",
      selectedGame: "registry-45-news-broadcast",
      roomCode: "NEWS",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: { roundCount: 1, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set<string>(),
  } as any;
}

function client(room: any, id: string) {
  return room.clients.find((c: any) => c.sessionId === id);
}

function broadcastsOf(room: any, type: string): unknown[] {
  return room.broadcast.mock.calls.filter(([t]: [string]) => t === type).map(([, p]: [string, unknown]) => p);
}

function media(name: string) {
  return { id: name, title: name, previewUrl: `https://media.example/${name}.gif`, playbackUrl: `https://media.example/${name}.mp4` };
}

afterEach(() => {
  pendingFetches.length = 0;
  vi.mocked(fetchKlipyMedia).mockClear();
  vi.useRealTimers();
});

describe("News Broadcast perf: progress counters", () => {
  it("a headline resubmit confirms privately but does not re-broadcast the same counter", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    const p1 = client(room, "p1");

    game.handleInput(p1, { action: "nb_submit_headline", text: "Raccoon elected mayor of the city park" });
    for (let i = 0; i < 10; i++) {
      game.handleInput(p1, { action: "nb_submit_headline", text: `Raccoon elected mayor again number ${i}` });
    }
    const confirms = p1.send.mock.calls.filter(([t]: [string]) => t === "headline_submission_confirmed");
    expect(confirms).toHaveLength(11);
    expect(broadcastsOf(room, "headline_submission_update")).toEqual([
      { submitted: 1, submittedIds: ["p1"], total: 2 },
    ]);

    game.handleInput(client(room, "p2"), { action: "nb_submit_headline", text: "Local goose wins spelling bee" });
    expect(broadcastsOf(room, "headline_submission_update")).toEqual([
      { submitted: 1, submittedIds: ["p1"], total: 2 },
      { submitted: 2, submittedIds: ["p1", "p2"], total: 2 },
    ]);
    game.teardown();
  });
});

describe("News Broadcast perf: media search", () => {
  it("runs one Klipy request at a time per player and answers only the latest query", async () => {
    const room = createRoomStub();
    const game = new NewsBroadcastGame(room) as any;
    game.session = {
      stage: "gif_selection",
      allowedMedia: new Map(),
    };
    game._live = () => true;
    const p1 = client(room, "p1");

    for (const q of ["ca", "cat", "cats", "cats dancing"]) {
      game.handleInput(p1, { action: "nb_search_media", query: q });
    }
    expect(fetchKlipyMedia).toHaveBeenCalledTimes(1);
    expect(pendingFetches.map((f) => f.query)).toEqual(["ca"]);

    pendingFetches[0].resolve([media("stale")]);
    await vi.waitFor(() => expect(pendingFetches).toHaveLength(2));
    expect(pendingFetches[1].query).toBe("cats dancing");
    pendingFetches[1].resolve([media("fresh")]);
    await vi.waitFor(() =>
      expect(p1.send.mock.calls.filter(([t]: [string]) => t === "media_search_results")).toHaveLength(1),
    );

    const [, payload] = p1.send.mock.calls.find(([t]: [string]) => t === "media_search_results");
    expect(payload.query).toBe("cats dancing");
    expect(payload.media.map((m: { id: string }) => m.id)).toEqual(["fresh"]);
    expect(fetchKlipyMedia).toHaveBeenCalledTimes(2);

    // Another player's search is independent and starts immediately.
    game.handleInput(client(room, "p2"), { action: "nb_search_media", query: "dogs" });
    expect(fetchKlipyMedia).toHaveBeenCalledTimes(3);
  });
});
