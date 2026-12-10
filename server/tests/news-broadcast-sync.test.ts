/**
 * server/tests/news-broadcast-sync.test.ts
 *
 * News Broadcast round-state resync (GX-02 / G45-4), reconnect id migration
 * (G45-2 / GX-08), media allowlist enforcement in the game (G45-3) and the
 * cross-cutting practice / score / player-bound fixes (GX-05/06/07).
 * TTS is disabled here (no TTS_API_URL), so no network is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import NewsBroadcastGame from "../src/games/registry-45-news-broadcast";
import {
  FALLBACK_MEDIA_ENTRY,
  MAX_PLAYERS,
  MIN_PLAYERS,
  mediaSelectionKey,
} from "../src/games/registry-45-news-broadcast/newsBroadcastLogic";

function createPlayer(id: string, name: string, score = 0) {
  return {
    id,
    name,
    score,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2", "p3"], tvIds: string[] = []) {
  const players = new Map(playerIds.map((id, i) => [id, createPlayer(id, `Player${i + 1}`)]));
  const clients = [...playerIds, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() }));
  return {
    roomId: "room-nb",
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
    clients,
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
}

function client(room: any, id: string) {
  return room.clients.find((c: any) => c.sessionId === id);
}

function sentTypes(c: { send: ReturnType<typeof vi.fn> }): string[] {
  return c.send.mock.calls.map((call: unknown[]) => call[0] as string);
}

function sentPayload(c: { send: ReturnType<typeof vi.fn> }, type: string): any {
  const call = [...c.send.mock.calls].reverse().find((entry: unknown[]) => entry[0] === type);
  return call?.[1];
}

/** Drive a round with fake timers until `predicate` holds. */
async function advanceUntil(predicate: () => boolean, stepMs = 250, maxMs = 900_000) {
  let elapsed = 0;
  while (!predicate() && elapsed < maxMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
    elapsed += stepMs;
  }
  expect(predicate()).toBe(true);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("NewsBroadcastGame metadata (GX-07)", () => {
  it("declares the design player bounds so GammaRoom enforces them", () => {
    expect(NewsBroadcastGame.minPlayers).toBe(MIN_PLAYERS);
    expect(NewsBroadcastGame.maxPlayers).toBe(MAX_PLAYERS);
    expect(NewsBroadcastGame.minPlayers).toBe(2);
    expect(NewsBroadcastGame.maxPlayers).toBe(12);
  });
});

describe("NewsBroadcastGame onLoad (GX-06)", () => {
  it("keeps cumulative playlist scores", async () => {
    const room = createRoomStub();
    room.state.players.get("p1").score = 420;
    const game = new NewsBroadcastGame(room) as any;
    await game.onLoad();
    expect(room.state.players.get("p1").score).toBe(420);
  });
});

describe("NewsBroadcastGame practice isolation (GX-05)", () => {
  it("clears practice pendingScores when the scored round starts", () => {
    const room = createRoomStub(["p1"]); // < MIN_PLAYERS → round skipped synchronously
    const game = new NewsBroadcastGame(room) as any;
    game.pendingScores.set("p1", 225); // left over from a practice round
    void game.runRound(1);
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
  });

  it("uses a distinct TTS round id for the practice round", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    room.state.isPracticeRound = true;
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    expect(game.session.roundId).toBe("run1-practice-1");
    game.teardown();
  });

  it("Play Again in the same room gets new TTS round ids (no reused idempotency keys)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const first = new NewsBroadcastGame(room) as any;
    void first.runRound(1);
    expect(first.session.roundId).toBe("run1-round-1");
    first.teardown();
    const again = new NewsBroadcastGame(room) as any;
    void again.runRound(1);
    expect(again.session.roundId).toBe("run2-round-1");
    again.teardown();
  });
});

describe("NewsBroadcastGame round-state sync (GX-02 / G45-4)", () => {
  it("sends a TV only the shared stage snapshot with the remaining time", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(10_000);

    const tv = client(room, "tv");
    game.requestRoundStateSync(tv);

    expect(sentTypes(tv)).toEqual(["headline_submission_start"]);
    const payload = sentPayload(tv, "headline_submission_start");
    expect(payload.durationMs).toBeGreaterThan(49_000);
    expect(payload.durationMs).toBeLessThanOrEqual(50_000);
    expect(payload.totalPlayers).toBe(2);
    game.teardown();
  });

  it("re-sends the latest progress counter after the stage snapshot", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.handleInput(client(room, "p1"), { action: "nb_submit_headline", text: "Raccoon elected mayor of the city park" });

    const tv = client(room, "tv");
    game.requestRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["headline_submission_start", "headline_submission_update"]);
    expect(sentPayload(tv, "headline_submission_update")).toEqual({ submitted: 1, submittedIds: ["p1"], total: 2 });
    game.teardown();
  });

  it("tells the TV a refreshed player's new id, so their tile stays turned in", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.handleInput(client(room, "p1"), { action: "nb_submit_headline", text: "Raccoon elected mayor of the city park" });

    const slot = room.state.players.get("p1");
    room.state.players.delete("p1");
    slot.id = "p1b";
    room.state.players.set("p1b", slot);
    room.clients.push({ sessionId: "p1b", send: vi.fn() });
    room.broadcast.mockClear();
    game.onPlayerReconnected("p1", "p1b", client(room, "p1b"));

    const updates = room.broadcast.mock.calls.filter(([type]: [string]) => type === "headline_submission_update");
    expect(updates.at(-1)?.[1]).toEqual({ submitted: 1, submittedIds: ["p1b"], total: 2 });
    game.teardown();
  });

  it("gives a refreshed phone the voting entries, its vote and private state (G45-4)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await advanceUntil(() => game.session?.stage === "voting", 1_000);

    game.handleInput(client(room, "p1"), { action: "nb_vote", targetId: "p2" });
    const p1 = client(room, "p1");
    p1.send.mockClear();
    game.requestRoundStateSync(p1);

    expect(sentTypes(p1)).toEqual(["voting_start", "vote_count_update", "news_broadcast_sync"]);
    const voting = sentPayload(p1, "voting_start");
    expect(voting.entries.map((entry: any) => entry.playerId).sort()).toEqual(["p1", "p2", "p3"]);
    expect(voting.durationMs).toBeGreaterThan(0);
    const sync = sentPayload(p1, "news_broadcast_sync");
    expect(sync.stage).toBe("voting");
    expect(sync.votedFor).toBe("p2");
    expect(sync.scriptVoiceSubmitted).toBe(true);
    game.teardown();
  });

  it("does not replay a previous round's state during the next countdown", () => {
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new NewsBroadcastGame(room) as any;
    game.stageSnapshot = { type: "round_result", payload: { winner: "p1" } };
    room.state.phase = "countdown";
    game.requestRoundStateSync(client(room, "tv"));
    expect(client(room, "tv").send).not.toHaveBeenCalled();
  });
});

describe("NewsBroadcastGame reconnect migration (G45-2 / GX-08)", () => {
  it("migrates expectedPlayerIds so stages don't wait out their full timeout", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);

    // p2 refreshes: GammaRoom moves the PlayerState to the new id first.
    const slot = room.state.players.get("p2");
    room.state.players.delete("p2");
    slot.id = "p2b";
    room.state.players.set("p2b", slot);
    room.clients.push({ sessionId: "p2b", send: vi.fn() });
    game.onPlayerReconnected("p2", "p2b", client(room, "p2b"));

    expect(game.session.expectedPlayerIds).toEqual(["p1", "p2b"]);

    game.handleInput(client(room, "p1"), { action: "nb_submit_headline", text: "Raccoon elected mayor of the city park" });
    game.handleInput(client(room, "p2b"), { action: "nb_submit_headline", text: "Penguins blamed for commuter rail chaos" });
    await vi.advanceTimersByTimeAsync(1_000);

    // Both responded → the headline stage ended early (60 s window).
    expect(game.session.stage).toBe("assignment_reveal");
    expect([...game.session.assignedHeadlines.keys()].sort()).toEqual(["p1", "p2b"]);
    game.teardown();
  });

  it("a vote naming a refreshed player's old id counts; a bad vote is answered", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await advanceUntil(() => game.session?.stage === "voting", 1_000);

    // p2 refreshes during voting; p1's entry list still says "p2".
    const slot = room.state.players.get("p2");
    room.state.players.delete("p2");
    slot.id = "p2b";
    room.state.players.set("p2b", slot);
    room.clients.push({ sessionId: "p2b", send: vi.fn() });
    game.onPlayerReconnected("p2", "p2b", client(room, "p2b"));

    const p1 = client(room, "p1");
    game.handleInput(p1, { action: "nb_vote", targetId: "p2" });
    expect(sentPayload(p1, "vote_confirmed")).toEqual({ targetId: "p2b" });
    expect(game.session.votes.get("p1")).toBe("p2b");

    // A vote for nobody gets an explicit rejection so the phone unlocks.
    const p3 = client(room, "p3");
    game.handleInput(p3, { action: "nb_vote", targetId: "ghost" });
    expect(sentPayload(p3, "vote_rejected")).toEqual({ reason: "invalid_target" });
    game.teardown();
  });

  it("a stage with nobody to wait on runs to its timeout instead of ending at once", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await vi.advanceTimersByTimeAsync(0);
    const session = game.session;
    // Nobody is blocking the wait (e.g. everyone away, still in grace).
    game.isPlayerBlockingWait = () => false;
    expect(game._waitIds(session)).toEqual([]);
    expect(game._allResponded(new Set(), session)).toBe(false);
    game.isPlayerBlockingWait = () => true;
    expect(game._allResponded(new Set(["p1", "p2"]), session)).toBe(true);
    game.teardown();
  });

  it("rewrites ids inside the cached stage snapshot", () => {
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new NewsBroadcastGame(room) as any;
    game.stageSnapshot = {
      type: "voting_start",
      payload: { entries: [{ playerId: "p2", playerName: "Player2" }], durationMs: 1000, serverTimestamp: Date.now() },
    };
    game.onPlayerReconnected("p2", "p2b", { sessionId: "p2b" });
    expect(game.stageSnapshot.payload.entries[0].playerId).toBe("p2b");
  });

  it("keeps the same submission object so an in-flight TTS job id still lands", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    const submission = { playerId: "p2", playerName: "Player2" };
    game.session.broadcastSubmissions.set("p2", submission);
    game.onPlayerReconnected("p2", "p2b", { sessionId: "p2b" });
    expect(game.session.broadcastSubmissions.get("p2b")).toBe(submission);
    expect(submission.playerId).toBe("p2b");
    game.teardown();
  });
});

describe("NewsBroadcastGame media allowlist (G45-3)", () => {
  function gifStageGame() {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.session.stage = "gif_selection";
    return { room, game };
  }

  it("rejects the built-in provider id paired with foreign URLs being aired verbatim", () => {
    const { room, game } = gifStageGame();
    game.handleInput(client(room, "p1"), {
      action: "nb_select_gif",
      media: { ...FALLBACK_MEDIA_ENTRY, playbackUrl: "https://evil.example/x.mp4", mimeType: "video/mp4" },
    });
    const draft = game.session.broadcastDrafts.get("p1");
    expect(draft.media.playbackUrl).toBe(FALLBACK_MEDIA_ENTRY.playbackUrl);
    expect(draft.media.mimeType).toBe(FALLBACK_MEDIA_ENTRY.mimeType);
    game.teardown();
  });

  it("rejects an unknown entry that reuses one allowlisted URL", () => {
    const { room, game } = gifStageGame();
    const known = {
      ...FALLBACK_MEDIA_ENTRY,
      provider: "klipy",
      providerAssetId: "42",
      previewUrl: "https://static.klipy.com/a.webp",
      playbackUrl: "https://static.klipy.com/a.mp4",
      fallbackImageUrl: "https://static.klipy.com/a.jpg",
      mimeType: "video/mp4",
    };
    game.session.allowedMedia.set(mediaSelectionKey(known), known);
    game.handleInput(client(room, "p1"), {
      action: "nb_select_gif",
      media: { ...known, providerAssetId: "43", playbackUrl: "https://evil.example/x.mp4" },
    });
    expect(sentPayload(client(room, "p1"), "gif_select_confirmed")).toMatchObject({ accepted: false });

    game.handleInput(client(room, "p1"), {
      action: "nb_select_gif",
      media: { ...known, playbackUrl: "https://evil.example/x.mp4" },
    });
    expect(sentPayload(client(room, "p1"), "gif_select_confirmed")).toMatchObject({ accepted: true });
    expect(game.session.broadcastDrafts.get("p1").media.playbackUrl).toBe(known.playbackUrl);
    game.teardown();
  });

  it("never stores unvetted media from a draft update", () => {
    const { room, game } = gifStageGame();
    game.handleInput(client(room, "p1"), {
      action: "nb_draft_broadcast",
      media: { provider: "klipy", providerAssetId: "x", label: "x", playbackUrl: "https://evil.example/x.mp4" },
    });
    expect(game.session.broadcastDrafts.get("p1").media).toBeNull();
    game.teardown();
  });

  it("ignores non-string text fields instead of throwing", () => {
    const { room, game } = gifStageGame();
    expect(() => {
      game.handleInput(client(room, "p1"), { action: "nb_headline_draft", text: 5 });
      game.handleInput(client(room, "p1"), { action: "nb_draft_broadcast", script: 7, voicePresetId: {}, logoDesign: [] });
      game.handleInput(client(room, "p1"), { action: "nb_vote", targetId: 3 });
      game.handleInput(client(room, "p1"), { action: 9 });
    }).not.toThrow();
    game.teardown();
  });
});

// ── Drafts, stock clips, last call, credits (2026-12 polish) ────────────────

function broadcasts(room: any, type: string): any[] {
  return room.broadcast.mock.calls.filter((call: unknown[]) => call[0] === type).map((call: unknown[]) => call[1]);
}

const HEADLINES = [
  "Raccoon elected mayor of the city park",
  "Penguins blamed for commuter rail chaos",
  "Sandwich declared legally suspicious at fair",
  "Local goose demands a seat on the council",
];

/** Everyone submits a headline; advance to the script stage. */
async function toScriptStage(game: any, room: any, ids: string[]) {
  ids.forEach((id, i) => game.handleInput(client(room, id), { action: "nb_submit_headline", text: HEADLINES[i] }));
  await advanceUntil(() => game.session?.stage === "script_voice_submission", 250, 20_000);
}

describe("NewsBroadcastGame practice toggle", () => {
  it("never runs a practice round (the creative flow would play twice)", () => {
    const room = createRoomStub(["p1", "p2"]);
    room.state.gameConfig.practiceRoundEnabled = true;
    const game = new NewsBroadcastGame(room) as any;
    expect(game.hasPracticeRound()).toBe(false);
  });
});

describe("NewsBroadcastGame drafts are filed at the deadline", () => {
  it("files a typed-but-unsubmitted script; only an empty one gets a stand-in", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await toScriptStage(game, room, ["p1", "p2"]);

    game.handleInput(client(room, "p1"), { action: "nb_draft_broadcast", script: "Witnesses say the raccoon wore a tiny sash.", voicePresetId: "anchor_classic_b" });
    await advanceUntil(() => game.session?.stage === "gif_selection", 1_000, 120_000);

    const p1 = game.session.broadcastSubmissions.get("p1");
    expect(p1.script).toBe("Witnesses say the raccoon wore a tiny sash.");
    expect(p1.voicePresetId).toBe("anchor_classic_b");
    expect(p1.autoFiled).toEqual(["script"]);
    expect(p1.standIns ?? []).toEqual([]);
    expect(sentPayload(client(room, "p1"), "nb_autofiled")).toEqual({ part: "script", used: "draft" });

    const p2 = game.session.broadcastSubmissions.get("p2");
    expect(p2.standIns).toEqual(["script"]);
    expect(p2.script.length).toBeGreaterThan(0);
    // The stand-in no longer repeats the headline (the anchor reads it first).
    expect(p2.script).not.toContain(p2.assignedHeadline);
    expect(sentPayload(client(room, "p2"), "nb_autofiled")).toEqual({ part: "script", used: "stand_in" });
    game.teardown();
  });

  it("an emptied script box clears the draft", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.session.stage = "script_voice_submission";
    game.handleInput(client(room, "p1"), { action: "nb_draft_broadcast", script: "First take." });
    game.handleInput(client(room, "p1"), { action: "nb_draft_broadcast", script: "" });
    expect(game.session.broadcastDrafts.get("p1").script).toBe("");
    game.teardown();
  });

  it("files a tapped visual and a drawn logo; the idle producer airs the stock frame", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await toScriptStage(game, room, ["p1", "p2"]);
    for (const id of ["p1", "p2"]) {
      game.handleInput(client(room, id), { action: "nb_submit_script_voice", script: "Details are developing.", voicePresetId: "anchor_classic_a" });
    }
    await advanceUntil(() => game.session?.stage === "gif_selection", 250, 10_000);

    const stockPick = { provider: "gamma_stock", providerAssetId: "stock:penguin-conga", label: "x", fallbackImageUrl: "https://evil.example/x.jpg" };
    game.handleInput(client(room, "p1"), { action: "nb_draft_broadcast", media: stockPick });
    await advanceUntil(() => game.session?.stage === "logo_creation", 1_000, 150_000);

    const p1 = game.session.broadcastSubmissions.get("p1");
    expect(p1.selectedMedia.providerAssetId).toBe("stock:penguin-conga");
    expect(p1.selectedMedia.fallbackImageUrl).toBe(FALLBACK_MEDIA_ENTRY.previewUrl);
    expect(p1.autoFiled).toContain("visual");
    const p2 = game.session.broadcastSubmissions.get("p2");
    expect(p2.selectedMedia.providerAssetId).toBe(FALLBACK_MEDIA_ENTRY.providerAssetId);
    expect(p2.standIns).toContain("visual");

    game.handleInput(client(room, "p1"), { action: "nb_draft_broadcast", logoDesign: "{\"v\":1}" });
    await advanceUntil(() => game.session?.stage !== "logo_creation", 1_000, 150_000);
    expect(game.session.broadcastSubmissions.get("p1").logoDesign).toBe("{\"v\":1}");
    expect(game.session.broadcastSubmissions.get("p1").autoFiled).toContain("logo");
    expect(game.session.broadcastSubmissions.get("p2").standIns).toContain("logo");
    expect(sentPayload(client(room, "p2"), "nb_autofiled")).toEqual({ part: "logo", used: "stand_in" });
    game.teardown();
  });

  it("restores the tapped visual and logo draft to a refreshed phone after the script was submitted", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.session.stage = "gif_selection";
    game.session.broadcastSubmissions.set("p1", { playerId: "p1", script: "x" });
    game.handleInput(client(room, "p1"), { action: "nb_draft_broadcast", media: { provider: "gamma_stock", providerAssetId: "stock:race-car", label: "Race", fallbackImageUrl: "/x.svg" } });
    game._sendSync(client(room, "p1"));
    const sync = sentPayload(client(room, "p1"), "news_broadcast_sync");
    expect(sync.draft.media.providerAssetId).toBe("stock:race-car");
    expect(sync.searchProvider).toBe("stock");
    expect(sync.stockMedia.length).toBeGreaterThan(0);
    game.teardown();
  });
});

describe("NewsBroadcastGame visual stage without a GIF service", () => {
  function gifStage() {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.session.stage = "gif_selection";
    return { room, game };
  }

  it("announces the stock shelf with the visual stage", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await toScriptStage(game, room, ["p1", "p2"]);
    for (const id of ["p1", "p2"]) {
      game.handleInput(client(room, id), { action: "nb_submit_script_voice", script: "Developing.", voicePresetId: "anchor_classic_a" });
    }
    await advanceUntil(() => game.session?.stage === "gif_selection", 250, 10_000);
    const start = broadcasts(room, "gif_selection_start")[0];
    expect(start.searchProvider).toBe("stock");
    expect(start.stockMedia.length).toBeGreaterThanOrEqual(18);
    expect(start.stockFrame.providerAssetId).toBe(FALLBACK_MEDIA_ENTRY.providerAssetId);
    game.teardown();
  });

  it("answers a search with matching stock clips", async () => {
    const { room, game } = gifStage();
    game.handleInput(client(room, "p1"), { action: "nb_search_media", query: "penguin" });
    await vi.advanceTimersByTimeAsync(0);
    const reply = sentPayload(client(room, "p1"), "media_search_results");
    expect(reply.source).toBe("stock");
    expect(reply.fallback).toBe(false);
    expect(reply.media[0].providerAssetId).toBe("stock:penguin-conga");
    game.teardown();
  });

  it("falls back to the whole stock shelf when nothing matches", async () => {
    const { room, game } = gifStage();
    game.handleInput(client(room, "p1"), { action: "nb_search_media", query: "qqzzxx" });
    await vi.advanceTimersByTimeAsync(0);
    const reply = sentPayload(client(room, "p1"), "media_search_results");
    expect(reply.fallback).toBe(true);
    expect(reply.media.length).toBeGreaterThanOrEqual(18);
    game.teardown();
  });

  it("accepts a stock clip and the stock frame as explicit picks", () => {
    const { room, game } = gifStage();
    game.handleInput(client(room, "p1"), {
      action: "nb_select_gif",
      media: { provider: "gamma_stock", providerAssetId: "stock:slam-dunk", label: "Dunk", fallbackImageUrl: "/news-broadcast-default-frame.svg" },
    });
    expect(sentPayload(client(room, "p1"), "gif_select_confirmed")).toEqual({ accepted: true });
    expect(game.session.broadcastDrafts.get("p1").media.providerAssetId).toBe("stock:slam-dunk");

    game.handleInput(client(room, "p2"), { action: "nb_select_gif", media: FALLBACK_MEDIA_ENTRY });
    expect(sentPayload(client(room, "p2"), "gif_select_confirmed")).toEqual({ accepted: true });
    expect(game.session.gifSelectedPlayers.has("p2")).toBe(true);
    game.teardown();
  });
});

describe("NewsBroadcastGame last call", () => {
  it("cuts the clock to 20 s once all but one producer has turned in (3+ players)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"], ["tv"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.handleInput(client(room, "p1"), { action: "nb_submit_headline", text: HEADLINES[0] });
    game.handleInput(client(room, "p2"), { action: "nb_submit_headline", text: HEADLINES[1] });
    await vi.advanceTimersByTimeAsync(500);

    const call = broadcasts(room, "stage_last_call")[0];
    expect(call).toMatchObject({ stage: "headline_submission", durationMs: 20_000 });
    // A refresh sees the cut clock too.
    const tv = client(room, "tv");
    game.requestRoundStateSync(tv);
    const replay = sentPayload(tv, "headline_submission_start");
    expect(replay.lastCall).toBe(true);
    expect(replay.durationMs).toBeLessThanOrEqual(20_000);

    await vi.advanceTimersByTimeAsync(20_500);
    expect(game.session.stage).toBe("assignment_reveal");
    // p3's empty headline came off the wire, and they were told.
    expect(game.session.headlineSubmissions.get("p3").source).toBe("wire");
    expect(sentPayload(client(room, "p3"), "nb_autofiled")).toEqual({ part: "headline", used: "stand_in" });
    game.teardown();
  });

  it("does not cut a two-player stage", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.handleInput(client(room, "p1"), { action: "nb_submit_headline", text: HEADLINES[0] });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(broadcasts(room, "stage_last_call")).toEqual([]);
    expect(game.session.stage).toBe("headline_submission");
    game.teardown();
  });
});

describe("NewsBroadcastGame on air", () => {
  it("reads the headline then the script, credits the headline's author, and paces captions-only segments", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    await toScriptStage(game, room, ["p1", "p2", "p3"]);
    for (const id of ["p1", "p2", "p3"]) {
      game.handleInput(client(room, id), { action: "nb_submit_script_voice", script: "Witnesses say it happened twice.", voicePresetId: "anchor_classic_a" });
    }
    await advanceUntil(() => broadcasts(room, "presentation_start").length > 0, 1_000, 400_000);

    const start = broadcasts(room, "presentation_start")[0];
    const entry = start.entry;
    expect(entry.spokenText.startsWith(entry.assignedHeadline)).toBe(true);
    expect(entry.spokenText.endsWith("Witnesses say it happened twice.")).toBe(true);
    expect(entry.headlineWordCount).toBe(entry.assignedHeadline.split(/\s+/).length);
    const authorId = game.session.headlineAssignments.get(entry.playerId);
    expect(entry.headlineAuthorId).toBe(authorId);
    expect(entry.headlineAuthorName).toBe(room.state.players.get(authorId).name);
    expect(entry.headlineAuthorId).not.toBe(entry.playerId);
    expect(entry.captionsOnly).toBe(true);
    expect(start.durationMs).toBeGreaterThanOrEqual(5_000);
    expect(start.durationMs).toBeLessThanOrEqual(14_000);
    expect(broadcasts(room, "presentation_prepare")[0].upNext).toHaveProperty("logoDesign");

    await advanceUntil(() => broadcasts(room, "round_result").length > 0, 1_000, 200_000);
    const result = broadcasts(room, "round_result")[0];
    for (const row of result.entries) {
      expect(row.headlineAuthorId).toBe(game.session.headlineAssignments.get(row.playerId));
      expect(row.headlineAuthorName).toBeTruthy();
    }
    game.teardown();
  });
});
