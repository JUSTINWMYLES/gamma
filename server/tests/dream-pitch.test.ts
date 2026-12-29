import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { Room, Client } from "@colyseus/core";
import { RoomState } from "../src/schema/RoomState";
import { PlayerState } from "../src/schema/PlayerState";
import { seededRng, stringSeed } from "../src/utils/rng";
import { STOCK_LOCATIONS } from "../src/games/registry-46-street-match/streetMatchLogic";
import { stockMediaCatalogue } from "../src/games/registry-45-news-broadcast/newsBroadcastLogic";
import DreamPitchGame from "../src/games/registry-47-dream-pitch";
import {
  FALLBACK_OUTFIT_DESIGN,
  PARTICIPATION_POINTS,
  PITCH_STEPS,
  VOTE_RECEIVED_POINTS,
  WINNER_BONUS,
  buildFallbackPitch,
  clampBuildSecs,
  isValidCategory,
  pickCategorySuggestions,
  pickNextCategoryChooser,
  sanitizeCategoryText,
  tallyPitchVotes,
  validateOutfitDesign,
  validatePitchParts,
  type PitchEntry,
} from "../src/games/registry-47-dream-pitch/dreamPitchLogic";

// ── Test harness helpers ─────────────────────────────────────────────────────

interface MockClient {
  sessionId: string;
  messages: { type: string; payload: unknown }[];
  send: (type: string, payload: unknown) => void;
}

function makeMockRoom(playerIds: string[], includeTV = true) {
  const state = new RoomState();
  state.roomCode = "DP47";
  state.selectedGame = "registry-47-dream-pitch";
  state.gameConfig.roundCount = 1;
  state.gameConfig.timeLimitSecs = 120;
  state.phase = "in_round";

  const clients: MockClient[] = [];
  const broadcasts: { type: string; payload: unknown }[] = [];
  const tvIds = new Set<string>();

  state.hostSessionId = playerIds[0] ?? "";
  for (let i = 0; i < playerIds.length; i++) {
    const id = playerIds[i];
    const p = new PlayerState();
    p.id = id;
    p.name = `Player${i + 1}`;
    p.isConnected = true;
    p.isReady = true;
    p.score = 0;
    state.players.set(id, p);

    const mc: MockClient = {
      sessionId: id,
      messages: [],
      send(type: string, payload: unknown) {
        mc.messages.push({ type, payload });
      },
    };
    clients.push(mc);
  }

  if (includeTV) {
    const tv: MockClient = {
      sessionId: "tv-1",
      messages: [],
      send(type: string, payload: unknown) {
        tv.messages.push({ type, payload });
      },
    };
    clients.push(tv);
    tvIds.add("tv-1");
  }

  const room = {
    state,
    clients,
    broadcast(type: string, payload: unknown) {
      broadcasts.push({ type, payload });
      for (const c of clients) c.send(type, payload);
    },
    getViewScreenSessionIds() {
      return tvIds;
    },
  } as unknown as Room<RoomState>;

  return { room, state, clients, broadcasts, tvIds };
}

function sampleSpot(index = 0) {
  const loc = STOCK_LOCATIONS[index % STOCK_LOCATIONS.length];
  return {
    provider: "stock" as const,
    imageId: loc.id,
    lat: loc.lat,
    lng: loc.lng,
    centerX: 0.5,
    centerY: 0.5,
    zoom: 0,
    stepIndex: 0,
    placeLabel: loc.placeLabel,
  };
}

function sampleMedia(index = 0) {
  const catalogue = stockMediaCatalogue();
  return catalogue[index % catalogue.length];
}

// ── Pure logic tests ─────────────────────────────────────────────────────────

describe("dreamPitchLogic", () => {
  it("sanitizes and validates event categories", () => {
    expect(sanitizeCategoryText("   Ideal   First   Date  ")).toBe("Ideal First Date");
    expect(isValidCategory(sanitizeCategoryText("hi"))).toBe(false);
    expect(isValidCategory(sanitizeCategoryText("Best Vacation Ever"))).toBe(true);
    expect(sanitizeCategoryText("x".repeat(100)).length).toBe(60);
  });

  it("clamps build timer within 90–300 seconds", () => {
    expect(clampBuildSecs(undefined)).toBe(180);
    expect(clampBuildSecs(20)).toBe(90);
    expect(clampBuildSecs(150)).toBe(150);
    expect(clampBuildSecs(900)).toBe(300);
  });

  it("rotates category choosers fairly across rounds before repeating", () => {
    const ids = ["p1", "p2", "p3", "p4"];
    const history = new Set<string>();
    const chosen: string[] = [];

    for (let r = 0; r < 4; r++) {
      const pick = pickNextCategoryChooser(ids, history, stringSeed(`rot-${r}`));
      expect(pick).not.toBeNull();
      expect(pick!.resetHistory).toBe(false);
      history.add(pick!.chooserId);
      chosen.push(pick!.chooserId);
    }

    expect(new Set(chosen).size).toBe(4);

    // 5th round resets the history bag cleanly
    const fifth = pickNextCategoryChooser(ids, history, stringSeed("rot-4"));
    expect(fifth).not.toBeNull();
    expect(fifth!.resetHistory).toBe(true);
  });

  it("excludes previously played categories from round suggestions", () => {
    const used = new Set(["Ideal First Date", "Best Vacation Ever"]);
    const suggestions = pickCategorySuggestions(8, stringSeed("sugg"), used);
    expect(suggestions.length).toBe(8);
    expect(suggestions).not.toContain("Ideal First Date");
    expect(suggestions).not.toContain("Best Vacation Ever");
  });

  it("validates compact and v1 outfit designs and rejects blank/malformed payloads", () => {
    expect(validateOutfitDesign(FALLBACK_OUTFIT_DESIGN, true).ok).toBe(true);

    const compactValid = JSON.stringify({ v: 2, b: "#112233", s: [["#ffffff", 8, "0,0"]] });
    expect(validateOutfitDesign(compactValid, true).ok).toBe(true);

    const compactEmpty = JSON.stringify({ v: 2, b: "#112233", s: [] });
    expect(validateOutfitDesign(compactEmpty, true).ok).toBe(false);
    expect(validateOutfitDesign(compactEmpty, false).ok).toBe(true);

    expect(validateOutfitDesign("{bad-json", true).ok).toBe(false);
    expect(validateOutfitDesign(JSON.stringify({ v: 2, b: "javascript:alert(1)", s: [["#fff", 8, "0,0"]] }), true).ok).toBe(false);
  });

  it("validates all 3 parts of a pitch submission together", () => {
    const valid = validatePitchParts(
      {
        spot: sampleSpot(0),
        media: sampleMedia(0),
        outfitDesign: FALLBACK_OUTFIT_DESIGN,
      },
      false,
      new Map(),
    );
    expect(valid.ok).toBe(true);

    // Missing outfit rejected
    const noOutfit = validatePitchParts(
      {
        spot: sampleSpot(0),
        media: sampleMedia(0),
        outfitDesign: "",
      },
      false,
      new Map(),
    );
    expect(noOutfit.ok).toBe(false);

    // Untrusted external media URL rejected
    const fakeMedia = validatePitchParts(
      {
        spot: sampleSpot(0),
        media: {
          provider: "klipy",
          providerAssetId: "spoofed",
          label: "Spoof",
          previewUrl: "https://evil.example/a.gif",
          playbackUrl: "https://evil.example/a.mp4",
          fallbackImageUrl: "https://evil.example/a.jpg",
          mimeType: "image/gif",
        },
        outfitDesign: FALLBACK_OUTFIT_DESIGN,
      },
      false,
      new Map(),
    );
    expect(fakeMedia.ok).toBe(false);
  });

  it("fills missing draft parts cleanly on build timeout", () => {
    const rng = seededRng(stringSeed("fallback-test"));
    const usedSpots = new Set<string>();
    const usedMedia = new Set<string>();
    const entry = buildFallbackPitch(
      "p1",
      "Alice",
      { spot: sampleSpot(1) }, // only location drafted
      rng,
      usedSpots,
      usedMedia,
      1000,
    );
    expect(entry.spot.imageId).toBe(sampleSpot(1).imageId);
    expect(entry.autoFilledParts).toEqual(["activity", "outfit"]);
    expect(entry.media.providerAssetId).toMatch(/^stock:/);
    expect(validateOutfitDesign(entry.outfitDesign, true).ok).toBe(true);
  });

  it("tallies votes, ignores self-votes, and awards winner bonus correctly", () => {
    const pitches: PitchEntry[] = [
      { playerId: "p1", playerName: "Alice", spot: sampleSpot(0), media: sampleMedia(0), outfitDesign: FALLBACK_OUTFIT_DESIGN, submittedAt: 100, autoFilledParts: [] },
      { playerId: "p2", playerName: "Bob", spot: sampleSpot(1), media: sampleMedia(1), outfitDesign: FALLBACK_OUTFIT_DESIGN, submittedAt: 200, autoFilledParts: [] },
      { playerId: "p3", playerName: "Cara", spot: sampleSpot(2), media: sampleMedia(2), outfitDesign: FALLBACK_OUTFIT_DESIGN, submittedAt: 300, autoFilledParts: [] },
    ];
    const names = new Map([["p1", "Alice"], ["p2", "Bob"], ["p3", "Cara"]]);
    const votes = new Map<string, string>([
      ["p1", "p2"],
      ["p2", "p2"], // illegal self-vote — must be ignored
      ["p3", "p2"],
    ]);

    const tallied = tallyPitchVotes(pitches, votes, names);
    expect(tallied.winnerIds).toEqual(["p2"]);
    expect(tallied.results[0].playerId).toBe("p2");
    expect(tallied.results[0].voteCount).toBe(2);
    expect(tallied.roundPoints["p2"]).toBe(PARTICIPATION_POINTS + 2 * VOTE_RECEIVED_POINTS + WINNER_BONUS);
    expect(tallied.roundPoints["p1"]).toBe(PARTICIPATION_POINTS);
    expect(tallied.roundPoints["p3"]).toBe(PARTICIPATION_POINTS);
  });
});

// ── Full round lifecycle tests ───────────────────────────────────────────────

describe("DreamPitchGame lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs full round: category -> 3-part build -> slide-by-slide pitches -> post-pitch voting -> results", async () => {
    const { room, state, clients, broadcasts } = makeMockRoom(["p1", "p2", "p3"]);
    const game = new DreamPitchGame(room);

    await (game as unknown as { onLoad: () => Promise<void> }).onLoad();
    const roundPromise = (game as unknown as { runRound: (r: number) => Promise<void> }).runRound(1);

    // 1. Category stage started
    const catStart = broadcasts.find((b) => b.type === "dp_category_start")?.payload as {
      chooserId: string;
      roundToken: number;
    };
    expect(catStart).toBeDefined();
    const chooserClient = clients.find((c) => c.sessionId === catStart.chooserId)!;

    // Non-chooser trying to set category is ignored
    const nonChooser = clients.find((c) => c.sessionId !== catStart.chooserId && c.sessionId !== "tv-1")!;
    game.handleInput(nonChooser as unknown as Client, {
      action: "dp_set_category",
      category: "Hijacked Category",
      roundToken: catStart.roundToken,
    });

    // Chooser sets category
    game.handleInput(chooserClient as unknown as Client, {
      action: "dp_set_category",
      category: "Ideal First Date",
      roundToken: catStart.roundToken,
    });

    await vi.advanceTimersByTimeAsync(3_200);

    // 2. Build stage started
    const buildStart = broadcasts.find((b) => b.type === "dp_build_start")?.payload as {
      category: string;
      roundToken: number;
    };
    expect(buildStart?.category).toBe("Ideal First Date");

    // Search media works in stock fallback mode
    game.handleInput(clients[0] as unknown as Client, {
      action: "dp_search_media",
      query: "dance",
      roundToken: buildStart.roundToken,
    });
    const mediaRes = clients[0].messages.find((m) => m.type === "dp_media_results");
    expect(mediaRes).toBeDefined();

    // All 3 players submit complete 3-part pitches
    for (let i = 0; i < 3; i++) {
      game.handleInput(clients[i] as unknown as Client, {
        action: "dp_submit_pitch",
        roundToken: buildStart.roundToken,
        spot: sampleSpot(i),
        media: sampleMedia(i),
        outfitDesign: FALLBACK_OUTFIT_DESIGN,
      });
    }

    await vi.advanceTimersByTimeAsync(500);

    // 3. Live Pitch Presentations (3 presenters one by one, before voting starts)
    for (let pIdx = 0; pIdx < 3; pIdx++) {
      const pitchMsgs = broadcasts.filter((b) => b.type === "dp_pitch_start");
      expect(pitchMsgs.length).toBe(pIdx + 1);
      // Voting must NOT have started while presenters remain
      expect(broadcasts.some((b) => b.type === "dp_voting_start")).toBe(false);

      const pitchPayload = pitchMsgs[pIdx].payload as {
        pitchIndex: number;
        pitch: PitchEntry;
      };
      const presenter = clients.find((c) => c.sessionId === pitchPayload.pitch.playerId)!;
      const audience = clients.find((c) => c.sessionId !== presenter.sessionId && c.sessionId !== "tv-1")!;

      // Audience sends reaction
      game.handleInput(audience as unknown as Client, {
        action: "dp_react",
        kind: "fire",
        roundToken: buildStart.roundToken,
      });
      expect(broadcasts.some((b) => b.type === "dp_reaction")).toBe(true);

      // Presenter clicks Next through all 3 parts (location -> activity -> outfit -> recap)
      for (let step = 1; step < PITCH_STEPS.length; step++) {
        game.handleInput(presenter as unknown as Client, {
          action: "dp_pitch_step",
          direction: "next",
          pitchIndex: pitchPayload.pitchIndex,
          roundToken: buildStart.roundToken,
        });
      }

      // Finish pitch
      game.handleInput(presenter as unknown as Client, {
        action: "dp_pitch_done",
        pitchIndex: pitchPayload.pitchIndex,
        roundToken: buildStart.roundToken,
      });
      await vi.advanceTimersByTimeAsync(500);
    }

    // 4. Voting starts AFTER all 3 players presented
    const votingStart = broadcasts.find((b) => b.type === "dp_voting_start")?.payload as {
      pitches: PitchEntry[];
    };
    expect(votingStart).toBeDefined();
    expect(votingStart.pitches.length).toBe(3);

    // Self-vote rejected
    game.handleInput(clients[0] as unknown as Client, {
      action: "dp_vote",
      targetId: "p1",
      roundToken: buildStart.roundToken,
    });
    const selfVoteAck = clients[0].messages.filter((m) => m.type === "dp_vote_ack").pop()?.payload as { accepted: boolean };
    expect(selfVoteAck.accepted).toBe(false);

    // Everyone votes for an opponent (p1 & p3 vote for p2, p2 votes for p1)
    game.handleInput(clients[0] as unknown as Client, { action: "dp_vote", targetId: "p2", roundToken: buildStart.roundToken });
    game.handleInput(clients[1] as unknown as Client, { action: "dp_vote", targetId: "p1", roundToken: buildStart.roundToken });
    game.handleInput(clients[2] as unknown as Client, { action: "dp_vote", targetId: "p2", roundToken: buildStart.roundToken });

    await vi.advanceTimersByTimeAsync(9_000);
    await roundPromise;

    // 5. Results & scoring
    const resultMsg = broadcasts.find((b) => b.type === "dp_round_result")?.payload as {
      winnerIds: string[];
      results: { playerId: string; voteCount: number }[];
    };
    expect(resultMsg).toBeDefined();
    expect(resultMsg.winnerIds).toEqual(["p2"]);

    (game as unknown as { scoreRound: (r: number) => void }).scoreRound(1);
    expect(state.players.get("p2")!.score).toBe(PARTICIPATION_POINTS + 2 * VOTE_RECEIVED_POINTS + WINNER_BONUS);
    expect(state.players.get("p1")!.score).toBe(PARTICIPATION_POINTS + VOTE_RECEIVED_POINTS);
    expect(state.players.get("p3")!.score).toBe(PARTICIPATION_POINTS);

    game.teardown();
  });

  it("migrates sessionId cleanly on reconnect and resyncs active stage", async () => {
    const { room, state, clients, broadcasts } = makeMockRoom(["p1", "p2", "p3"]);
    const game = new DreamPitchGame(room);

    await (game as unknown as { onLoad: () => Promise<void> }).onLoad();
    const roundPromise = (game as unknown as { runRound: (r: number) => Promise<void> }).runRound(1);

    const catStart = broadcasts.find((b) => b.type === "dp_category_start")?.payload as {
      chooserId: string;
      roundToken: number;
    };
    const chooserClient = clients.find((c) => c.sessionId === catStart.chooserId)!;
    game.handleInput(chooserClient as unknown as Client, {
      action: "dp_set_category",
      category: "Best Vacation",
      roundToken: catStart.roundToken,
    });
    await vi.advanceTimersByTimeAsync(3_200);

    // p1 submits pitch before disconnecting
    game.handleInput(clients[0] as unknown as Client, {
      action: "dp_submit_pitch",
      roundToken: catStart.roundToken,
      spot: sampleSpot(0),
      media: sampleMedia(0),
      outfitDesign: FALLBACK_OUTFIT_DESIGN,
    });

    // Simulate p1 reconnecting under new sessionId "p1-new"
    const oldPlayer = state.players.get("p1")!;
    state.players.delete("p1");
    oldPlayer.id = "p1-new";
    state.players.set("p1-new", oldPlayer);

    const reconnectedClient: MockClient = {
      sessionId: "p1-new",
      messages: [],
      send(type, payload) {
        reconnectedClient.messages.push({ type, payload });
      },
    };
    clients[0] = reconnectedClient;

    game.onPlayerReconnected("p1", "p1-new", reconnectedClient as unknown as Client);
    game.sendRoundStateSync(reconnectedClient as unknown as Client);

    const syncMsg = reconnectedClient.messages.find((m) => m.type === "dp_build_start")?.payload as {
      alreadySubmitted?: boolean;
      submittedPitch?: PitchEntry;
    };
    expect(syncMsg?.alreadySubmitted).toBe(true);
    expect(syncMsg?.submittedPitch?.playerId).toBe("p1-new");

    game.teardown();
    await vi.advanceTimersByTimeAsync(500);
    await roundPromise.catch(() => {});
  });
});
