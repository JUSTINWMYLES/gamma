<script lang="ts">
  /**
   * DreamPitch.svelte — Phone controller for Dream Pitch (`registry-47-dream-pitch`).
   *
   * Reuses existing Gamma tooling end-to-end:
   *  - Location: StreetMatchMap + StreetMatchViewer + Photon / Mapillary / stock locations
   *  - Activity GIF: Klipy search + built-in StockClip fallback rendered via NewsBroadcastMedia
   *  - Outfit Drawing: IconDesignEditor (rounded square canvas + outfit guide) + DreamPitchDrawing
   *
   * Stages:
   *  1. Category — one player picks or writes the event category
   *  2. Build — 3-tab builder (Location, Activity GIF, Outfit) + Lock In Pitch
   *  3. Pitch — active presenter gets a slide clicker remote; audience gets live reactions
   *  4. Voting — after all pitches finish, pick your favorite opponent's pitch
   *  5. Results — winner banner, vote tally, and round standings
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import {
    createEmptyIconDesign,
    iconDesignHasVisibleContent,
    parseIconDesign,
    serializeIconDesign,
    type IconDesign,
  } from "../../../../shared/playerIconDesign";
  import Icon from "../../components/Icon.svelte";
  import IconDesignEditor from "../../components/IconDesignEditor.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import StandingsList from "../../components/StandingsList.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import Modal from "../../components/Modal.svelte";
  import {
    dreamPitchSoundEnabled,
    installDreamPitchAudioUnlock,
    playPitchConfirm,
    playSlideClick,
    setDreamPitchSoundEnabled,
    unlockDreamPitchAudio,
  } from "../shared/dreamPitchFx";
  import { errorHaptic, impactHaptic, successHaptic, tapHaptic } from "../../lib/haptics";
  import { isRecord, isString, openDrafts, roundKey } from "../../lib/drafts";
  import { requestRoundState } from "../roundStateSync";
  import StreetMatchMap from "../shared/StreetMatchMap.svelte";
  import StreetMatchViewer from "../shared/StreetMatchViewer.svelte";
  import NewsBroadcastMedia from "../shared/NewsBroadcastMedia.svelte";
  import DreamPitchDrawing from "../shared/DreamPitchDrawing.svelte";
  import { sameMedia, type MediaEntry } from "../shared/newsBroadcast";
  import {
    QUICK_JUMP_CITIES,
    findNearestMapillaryImage,
    formatCoordLabel,
    reverseGeocodePhoton,
    searchPlacesPhoton,
    searchStockLocations,
    type PlaceSearchResult,
    type StockLocationItem,
    type StreetSpot,
  } from "../shared/streetMatch";
  import {
    ACTIVITY_QUICK_QUERIES,
    PITCH_REACTIONS,
    PITCH_STEPS,
    STEP_META,
    formatPitchTimer,
    pitchCompletionCount,
    type PitchDraft,
    type PitchEntry,
    type PitchStep,
    type PitchVoteResult,
    type ReactionKind,
  } from "../shared/dreamPitch";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  type Stage =
    | "waiting"
    | "category"
    | "category_reveal"
    | "build"
    | "pitch"
    | "voting"
    | "results"
    | "skipped";

  type BuildTab = "location" | "activity" | "outfit";

  let stage: Stage = "waiting";
  let roundNum = 1;
  let totalRounds = 1;
  let isPractice = false;
  let roundToken = 0;
  let skippedReason = "";

  // Countdown clock
  let deadlineMs = 0;
  let remainingSecs = 0;
  let clockHandle: ReturnType<typeof setInterval> | null = null;

  // Stage 1: Category selection
  let chooserId = "";
  let chooserName = "";
  let categorySuggestions: string[] = [];
  let categoryInput = "";
  let categoryError = "";
  let categoryText = "";
  let categoryAuto = false;

  // Stage 2: Build 3-part pitch
  let buildTab: BuildTab = "location";
  let buildDoneCount = 0;
  let buildTotalCount = 0;
  let pitchSubmitted = false;
  let submittedPitch: PitchEntry | null = null;
  let submitError = "";

  // Part 1: Location (Street Match map + street view tooling)
  let mapillaryToken: string | null = null;
  let stockLocations: StockLocationItem[] = [];
  let locSubView: "map" | "street" = "map";
  let mapRef: StreetMatchMap | null = null;
  let selectedSpot: StreetSpot | null = null;
  let searchingSpot = false;
  let spotLookupHint = "";
  let placeQuery = "";
  let placeResults: PlaceSearchResult[] = [];
  let placeSearchBusy = false;
  let placeSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let placeSearchAbort: AbortController | null = null;
  let lookupAbort: AbortController | null = null;
  let reverseAbort: AbortController | null = null;

  // Part 2: Activity GIF (Klipy + StockClip tooling)
  let klipyEnabled = false;
  let stockClips: MediaEntry[] = [];
  let mediaQuery = "";
  let mediaResults: MediaEntry[] = [];
  let mediaSource: "klipy" | "stock" = "stock";
  let mediaFallback = false;
  let mediaSearching = false;
  let mediaSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let selectedMedia: MediaEntry | null = null;

  // Part 3: Outfit Drawing (IconDesignEditor tooling)
  let outfitDesign: IconDesign = createEmptyIconDesign("#1e293b");
  let draftSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let lastOutfitSerialized = "";

  // Stage 3: Live Pitch Presentation
  let activePitchIndex = 0;
  let pitchCount = 0;
  let activePitch: PitchEntry | null = null;
  let activeStepIndex = 0;
  let activeStep: PitchStep = "location";
  let reactionCooldownUntil = 0;

  // Stage 4: Voting
  let votingPitches: PitchEntry[] = [];
  let selectedVoteId = "";
  let myVoteId = "";
  let voteError = "";
  let votedCount = 0;
  let totalVoters = 0;
  let inspectPitch: PitchEntry | null = null;

  // Stage 5: Results
  let roundResults: PitchVoteResult[] = [];
  let winnerIds: string[] = [];
  let myRoundPoints = 0;
  let celebrate = false;

  const initialRoundKey = roundKey(state);
  const drafts = openDrafts(() => ({
    roomCode: state?.roomCode,
    player: me?.name,
    game: state?.selectedGame || "registry-47-dream-pitch",
    round: initialRoundKey,
  }));

  $: myId = me?.id ?? room?.sessionId ?? "";
  $: isChooser = Boolean(myId && myId === chooserId);
  $: isPresenter = Boolean(myId && activePitch && activePitch.playerId === myId);
  $: isHost = Boolean(myId && state?.hostSessionId === myId);
  $: canControlPitch = isPresenter || isHost;

  $: hasSpot = selectedSpot !== null;
  $: hasMedia = selectedMedia !== null;
  $: hasOutfit = iconDesignHasVisibleContent(outfitDesign);
  $: completedParts = pitchCompletionCount({ hasSpot, hasMedia, hasOutfit });
  $: readyToLockIn = hasSpot && hasMedia && hasOutfit;

  // Persist outfit drafts automatically when strokes/bg change
  $: if (stage === "build" && !pitchSubmitted) {
    const serialized = serializeIconDesign(outfitDesign);
    if (serialized !== lastOutfitSerialized) {
      lastOutfitSerialized = serialized;
      if (hasOutfit) {
        drafts.saveSoon("outfit", () => serialized, 400);
        scheduleDraftSync();
      }
    }
  }

  $: opponentPitches = votingPitches.filter((p) => p.playerId !== myId);
  $: stepInfo = STEP_META[activeStep] ?? STEP_META.location;
  $: isLastStep = activeStepIndex >= PITCH_STEPS.length - 1;

  function startClock(durationMs: number, elapsedMs = 0): void {
    const remaining = Math.max(0, durationMs - Math.max(0, elapsedMs));
    deadlineMs = Date.now() + remaining;
    remainingSecs = Math.ceil(remaining / 1000);
    if (clockHandle) clearInterval(clockHandle);
    clockHandle = setInterval(() => {
      const left = Math.max(0, deadlineMs - Date.now());
      remainingSecs = Math.ceil(left / 1000);
      if (left <= 0 && clockHandle) {
        clearInterval(clockHandle);
        clockHandle = null;
      }
    }, 250);
  }

  function findPlayer(playerId: string): PlayerState | undefined {
    return state?.players?.get(playerId);
  }

  // ── Draft Persistence ──────────────────────────────────────────────────────

  function scheduleDraftSync(): void {
    if (pitchSubmitted || stage !== "build") return;
    if (draftSyncTimer) clearTimeout(draftSyncTimer);
    draftSyncTimer = setTimeout(() => {
      if (pitchSubmitted || stage !== "build") return;
      const payload: Record<string, unknown> = {
        action: "dp_save_draft",
        roundToken,
      };
      if (selectedSpot) payload.spot = selectedSpot;
      if (selectedMedia) payload.media = selectedMedia;
      if (hasOutfit) payload.outfitDesign = serializeIconDesign(outfitDesign);
      room.send("game_input", payload);
    }, 450);
  }

  function restoreLocalDrafts(serverDraft?: PitchDraft): void {
    if (!selectedSpot) {
      if (serverDraft?.spot) {
        selectedSpot = serverDraft.spot;
      } else {
        const savedSpot = drafts.load("spot", isRecord);
        if (savedSpot && typeof savedSpot.imageId === "string" && typeof savedSpot.provider === "string") {
          selectedSpot = savedSpot as unknown as StreetSpot;
        }
      }
    }
    if (!selectedMedia) {
      if (serverDraft?.media) {
        selectedMedia = serverDraft.media;
      } else {
        const savedMedia = drafts.load("media", isRecord);
        if (savedMedia && typeof savedMedia.providerAssetId === "string") {
          selectedMedia = savedMedia as unknown as MediaEntry;
        }
      }
    }
    if (!hasOutfit) {
      const rawOutfit = serverDraft?.outfitDesign ?? drafts.load("outfit", isString);
      if (rawOutfit) {
        const parsed = parseIconDesign(rawOutfit);
        if (parsed) {
          outfitDesign = parsed;
          lastOutfitSerialized = rawOutfit;
        }
      }
    }
  }

  function clearLocalDrafts(): void {
    drafts.clear("spot");
    drafts.clear("media");
    drafts.clear("outfit");
  }

  // ── Stage 1: Category Actions ──────────────────────────────────────────────

  function pickSuggestion(suggestion: string): void {
    tapHaptic();
    categoryInput = suggestion;
    categoryError = "";
  }

  function submitCategory(): void {
    const cleaned = categoryInput.replace(/\s+/g, " ").trim();
    if (cleaned.length < 3) {
      categoryError = "Enter at least 3 characters.";
      errorHaptic();
      return;
    }
    impactHaptic();
    categoryError = "";
    room.send("game_input", {
      action: "dp_set_category",
      category: cleaned,
      roundToken,
    });
  }

  // ── Stage 2 Part 1: Location Actions (Street Match Tooling) ────────────────

  function onPlaceSearchInput(): void {
    if (placeSearchTimer) clearTimeout(placeSearchTimer);
    const q = placeQuery.trim();
    if (!mapillaryToken) {
      placeResults = searchStockLocations(q, stockLocations);
      return;
    }
    if (q.length < 2) {
      placeResults = [];
      return;
    }
    placeSearchBusy = true;
    placeSearchTimer = setTimeout(async () => {
      placeSearchAbort?.abort();
      placeSearchAbort = new AbortController();
      const hits = await searchPlacesPhoton(q, placeSearchAbort.signal);
      placeResults = hits;
      placeSearchBusy = false;
    }, 320);
  }

  async function selectPlaceResult(res: PlaceSearchResult): Promise<void> {
    tapHaptic();
    placeResults = [];
    placeQuery = res.label;
    if (res.stockLocation) {
      selectStockLocation(res.stockLocation);
      return;
    }
    mapRef?.flyToLocation(res.lat, res.lng, 14.5);
    if (mapillaryToken) {
      await lookupMapillaryAt(res.lat, res.lng, res.label);
    }
  }

  function selectStockLocation(loc: StockLocationItem): void {
    submitError = "";
    spotLookupHint = "";
    const spot: StreetSpot = {
      provider: "stock",
      imageId: loc.id,
      lat: loc.lat,
      lng: loc.lng,
      centerX: 0.5,
      centerY: 0.5,
      zoom: 0,
      stepIndex: 0,
      placeLabel: loc.placeLabel,
    };
    selectedSpot = spot;
    locSubView = "street";
    mapRef?.flyToLocation(loc.lat, loc.lng, 12);
    drafts.save("spot", spot as unknown as Record<string, unknown>);
    scheduleDraftSync();
  }

  async function lookupMapillaryAt(lat: number, lng: number, labelHint?: string): Promise<void> {
    if (!mapillaryToken) return;
    lookupAbort?.abort();
    lookupAbort = new AbortController();
    searchingSpot = true;
    spotLookupHint = "Finding nearest street view…";
    submitError = "";

    const hit = await findNearestMapillaryImage(lat, lng, mapillaryToken, lookupAbort.signal);
    if (lookupAbort.signal.aborted) return;

    if (!hit) {
      searchingSpot = false;
      spotLookupHint = "No street imagery right there — zoom in and tap a green road line!";
      errorHaptic();
      return;
    }

    const initialLabel = labelHint?.trim() || formatCoordLabel(hit.lat, hit.lng);
    const spot: StreetSpot = {
      provider: "mapillary",
      imageId: hit.id,
      lat: hit.lat,
      lng: hit.lng,
      centerX: 0.5,
      centerY: 0.5,
      zoom: 0,
      placeLabel: initialLabel,
    };
    selectedSpot = spot;
    searchingSpot = false;
    spotLookupHint = "";
    locSubView = "street";
    successHaptic();
    drafts.save("spot", spot as unknown as Record<string, unknown>);
    scheduleDraftSync();
    void resolvePlaceName(hit.lat, hit.lng, hit.id);
  }

  async function resolvePlaceName(lat: number, lng: number, expectedImageId: string): Promise<void> {
    reverseAbort?.abort();
    reverseAbort = new AbortController();
    const label = await reverseGeocodePhoton(lat, lng, reverseAbort.signal);
    if (reverseAbort.signal.aborted) return;
    if (selectedSpot && selectedSpot.imageId === expectedImageId && label) {
      selectedSpot = { ...selectedSpot, placeLabel: label };
      drafts.save("spot", selectedSpot as unknown as Record<string, unknown>);
      scheduleDraftSync();
    }
  }

  function handleMapPick(e: CustomEvent<{ lat: number; lng: number; stockLocation?: StockLocationItem }>): void {
    if (pitchSubmitted) return;
    const { lat, lng, stockLocation } = e.detail;
    if (stockLocation) {
      selectStockLocation(stockLocation);
      return;
    }
    if (mapillaryToken) {
      void lookupMapillaryAt(lat, lng);
    } else if (stockLocations.length > 0) {
      let best = stockLocations[0];
      let bestDist = Infinity;
      for (const loc of stockLocations) {
        const d = (loc.lat - lat) ** 2 + (loc.lng - lng) ** 2;
        if (d < bestDist) {
          bestDist = d;
          best = loc;
        }
      }
      selectStockLocation(best);
    }
  }

  function handleStreetViewChange(
    e: CustomEvent<{
      imageId: string;
      lat: number;
      lng: number;
      centerX: number;
      centerY: number;
      zoom: number;
      stepIndex?: number;
      movedImage: boolean;
    }>,
  ): void {
    if (!selectedSpot || pitchSubmitted) return;
    const d = e.detail;
    selectedSpot = {
      ...selectedSpot,
      imageId: d.imageId,
      lat: d.lat,
      lng: d.lng,
      centerX: d.centerX,
      centerY: d.centerY,
      zoom: d.zoom,
      stepIndex: d.stepIndex,
    };
    drafts.save("spot", selectedSpot as unknown as Record<string, unknown>);
    scheduleDraftSync();
    if (d.movedImage && selectedSpot.provider === "mapillary") {
      void resolvePlaceName(d.lat, d.lng, d.imageId);
    }
  }

  function pickRandomLocation(): void {
    tapHaptic();
    if (!mapillaryToken && stockLocations.length > 0) {
      const idx = Math.floor(Math.random() * stockLocations.length);
      selectStockLocation(stockLocations[idx]);
      return;
    }
    const city = QUICK_JUMP_CITIES[Math.floor(Math.random() * QUICK_JUMP_CITIES.length)];
    mapRef?.flyToLocation(city.lat, city.lng, 14.5);
    void lookupMapillaryAt(city.lat, city.lng, city.label);
  }

  function jumpToCity(city: { label: string; lat: number; lng: number }): void {
    tapHaptic();
    locSubView = "map";
    mapRef?.flyToLocation(city.lat, city.lng, 14);
    if (mapillaryToken) {
      void lookupMapillaryAt(city.lat, city.lng, city.label);
    }
  }

  // ── Stage 2 Part 2: Activity GIF Actions ───────────────────────────────────

  function triggerMediaSearch(query: string): void {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      mediaResults = stockClips;
      mediaSource = "stock";
      mediaFallback = false;
      mediaSearching = false;
      return;
    }
    mediaSearching = true;
    room.send("game_input", {
      action: "dp_search_media",
      query: trimmed,
      roundToken,
    });
  }

  function onMediaQueryInput(): void {
    if (mediaSearchTimer) clearTimeout(mediaSearchTimer);
    const q = mediaQuery;
    mediaSearchTimer = setTimeout(() => triggerMediaSearch(q), 280);
  }

  function quickSearchMedia(term: string): void {
    tapHaptic();
    mediaQuery = term;
    triggerMediaSearch(term);
  }

  function selectActivityMedia(entry: MediaEntry): void {
    if (pitchSubmitted) return;
    tapHaptic();
    selectedMedia = entry;
    submitError = "";
    drafts.save("media", entry as unknown as Record<string, unknown>);
    scheduleDraftSync();
  }

  // ── Stage 2 Submit Pitch ───────────────────────────────────────────────────

  function submitPitch(): void {
    if (pitchSubmitted) return;
    if (!selectedSpot) {
      submitError = "Pick a Location on the map first.";
      buildTab = "location";
      errorHaptic();
      return;
    }
    if (!selectedMedia) {
      submitError = "Pick an Activity GIF or clip first.";
      buildTab = "activity";
      errorHaptic();
      return;
    }
    if (!hasOutfit) {
      submitError = "Draw your Outfit on the canvas first.";
      buildTab = "outfit";
      errorHaptic();
      return;
    }

    impactHaptic();
    submitError = "";
    unlockDreamPitchAudio();
    playPitchConfirm();
    room.send("game_input", {
      action: "dp_submit_pitch",
      roundToken,
      spot: selectedSpot,
      media: selectedMedia,
      outfitDesign: serializeIconDesign(outfitDesign),
    });
  }

  // ── Stage 3: Pitch Remote & Audience Reactions ─────────────────────────────

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setDreamPitchSoundEnabled(soundOn);
  }

  function stepPitch(direction: "next" | "prev"): void {
    if (!canControlPitch) return;
    unlockDreamPitchAudio();
    playSlideClick();
    tapHaptic();
    room.send("game_input", {
      action: "dp_pitch_step",
      roundToken,
      pitchIndex: activePitchIndex,
      direction,
    });
  }

  function jumpPitchStep(stepIndex: number): void {
    if (!canControlPitch) return;
    unlockDreamPitchAudio();
    playSlideClick();
    tapHaptic();
    room.send("game_input", {
      action: "dp_pitch_step",
      roundToken,
      pitchIndex: activePitchIndex,
      stepIndex,
    });
  }

  function finishPitch(): void {
    if (!canControlPitch) return;
    unlockDreamPitchAudio();
    playPitchConfirm();
    successHaptic();
    room.send("game_input", {
      action: "dp_pitch_done",
      roundToken,
      pitchIndex: activePitchIndex,
    });
  }

  function sendReaction(kind: ReactionKind): void {
    const now = Date.now();
    if (now < reactionCooldownUntil) return;
    reactionCooldownUntil = now + 850;
    tapHaptic();
    room.send("game_input", {
      action: "dp_react",
      roundToken,
      kind,
    });
  }

  // ── Stage 4: Voting Actions ────────────────────────────────────────────────

  function submitVote(targetId: string): void {
    if (myVoteId) return;
    unlockDreamPitchAudio();
    playPitchConfirm();
    impactHaptic();
    selectedVoteId = targetId;
    voteError = "";
    room.send("game_input", {
      action: "dp_vote",
      roundToken,
      targetId,
    });
  }

  // ── Server Message Wiring ──────────────────────────────────────────────────

  const unsubs: Array<() => void> = [];

  onMount(() => {
    soundOn = dreamPitchSoundEnabled();
    removeAudioUnlock = installDreamPitchAudioUnlock();
    unsubs.push(
      room.onMessage("dp_category_start", (msg: Record<string, unknown>) => {
        stage = "category";
        roundNum = Number(msg.round ?? 1);
        totalRounds = Number(msg.totalRounds ?? 1);
        isPractice = Boolean(msg.practice);
        roundToken = Number(msg.roundToken ?? 0);
        chooserId = String(msg.chooserId ?? "");
        chooserName = String(msg.chooserName ?? "Player");
        categorySuggestions = Array.isArray(msg.suggestions) ? (msg.suggestions as string[]) : [];
        categoryInput = "";
        categoryError = "";
        categoryText = "";
        // Reset per-round builder state cleanly
        pitchSubmitted = false;
        submittedPitch = null;
        selectedSpot = null;
        selectedMedia = null;
        outfitDesign = createEmptyIconDesign("#1e293b");
        lastOutfitSerialized = "";
        buildTab = "location";
        locSubView = "map";
        myVoteId = "";
        selectedVoteId = "";
        celebrate = false;
        startClock(Number(msg.durationMs ?? 40_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_category_ack", (msg: { accepted?: boolean; reason?: string; category?: string }) => {
        if (msg.accepted) {
          successHaptic();
          categoryError = "";
          if (msg.category) categoryText = msg.category;
        } else {
          errorHaptic();
          categoryError = msg.reason ?? "Could not set category.";
        }
      }),
    );

    unsubs.push(
      room.onMessage("dp_category_chosen", (msg: Record<string, unknown>) => {
        stage = "category_reveal";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        roundToken = Number(msg.roundToken ?? roundToken);
        categoryText = String(msg.category ?? "");
        chooserId = String(msg.chooserId ?? chooserId);
        chooserName = String(msg.chooserName ?? chooserName);
        categoryAuto = Boolean(msg.auto);
        startClock(Number(msg.durationMs ?? 2_800), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_build_start", (msg: Record<string, unknown>) => {
        stage = "build";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        roundToken = Number(msg.roundToken ?? roundToken);
        categoryText = String(msg.category ?? categoryText);
        buildDoneCount = Number(msg.submitted ?? 0);
        buildTotalCount = Number(msg.total ?? 0);
        mapillaryToken = typeof msg.mapillaryToken === "string" && msg.mapillaryToken ? msg.mapillaryToken : null;
        stockLocations = Array.isArray(msg.stockLocations) ? (msg.stockLocations as StockLocationItem[]) : [];
        klipyEnabled = Boolean(msg.klipyEnabled);
        stockClips = Array.isArray(msg.stockClips) ? (msg.stockClips as MediaEntry[]) : [];
        if (mediaResults.length === 0) {
          mediaResults = stockClips;
          mediaSource = "stock";
        }
        submitError = "";

        if (msg.alreadySubmitted && msg.submittedPitch) {
          pitchSubmitted = true;
          submittedPitch = msg.submittedPitch as PitchEntry;
          clearLocalDrafts();
        } else {
          pitchSubmitted = false;
          submittedPitch = null;
          restoreLocalDrafts(msg.draft as PitchDraft | undefined);
        }

        startClock(Number(msg.durationMs ?? 180_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_build_progress", (msg: { submitted?: number; total?: number }) => {
        buildDoneCount = Number(msg.submitted ?? buildDoneCount);
        buildTotalCount = Number(msg.total ?? buildTotalCount);
      }),
    );

    unsubs.push(
      room.onMessage("dp_media_results", (msg: { media?: MediaEntry[]; source?: "klipy" | "stock"; fallback?: boolean }) => {
        mediaSearching = false;
        mediaResults = Array.isArray(msg.media) ? msg.media : stockClips;
        mediaSource = msg.source === "klipy" ? "klipy" : "stock";
        mediaFallback = Boolean(msg.fallback);
      }),
    );

    unsubs.push(
      room.onMessage("dp_pitch_submit_ack", (msg: { accepted?: boolean; reason?: string; pitch?: PitchEntry }) => {
        if (msg.accepted) {
          pitchSubmitted = true;
          submittedPitch = msg.pitch ?? null;
          submitError = "";
          clearLocalDrafts();
          successHaptic();
        } else {
          submitError = msg.reason ?? "Finish all 3 parts before locking in.";
          errorHaptic();
        }
      }),
    );

    unsubs.push(
      room.onMessage("dp_pitch_start", (msg: Record<string, unknown>) => {
        stage = "pitch";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        roundToken = Number(msg.roundToken ?? roundToken);
        categoryText = String(msg.category ?? categoryText);
        activePitchIndex = Number(msg.pitchIndex ?? 0);
        pitchCount = Number(msg.pitchCount ?? 1);
        activePitch = (msg.pitch as PitchEntry) ?? null;
        activeStepIndex = Number(msg.stepIndex ?? 0);
        activeStep = (msg.step as PitchStep) ?? "location";
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        startClock(Number(msg.durationMs ?? 90_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_pitch_step", (msg: { pitchIndex?: number; stepIndex?: number; step?: PitchStep }) => {
        if (typeof msg.pitchIndex === "number" && msg.pitchIndex !== activePitchIndex) return;
        activeStepIndex = Number(msg.stepIndex ?? activeStepIndex);
        activeStep = (msg.step as PitchStep) ?? PITCH_STEPS[activeStepIndex] ?? "location";
      }),
    );

    unsubs.push(
      room.onMessage("dp_voting_start", (msg: Record<string, unknown>) => {
        stage = "voting";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        roundToken = Number(msg.roundToken ?? roundToken);
        categoryText = String(msg.category ?? categoryText);
        votingPitches = Array.isArray(msg.pitches) ? (msg.pitches as PitchEntry[]) : [];
        votedCount = Number(msg.votedCount ?? 0);
        totalVoters = Number(msg.totalVoters ?? 0);
        myVoteId = typeof msg.myVoteTargetId === "string" ? msg.myVoteTargetId : "";
        selectedVoteId = myVoteId;
        voteError = "";
        inspectPitch = null;
        if (typeof msg.mapillaryToken === "string" && msg.mapillaryToken) mapillaryToken = msg.mapillaryToken;
        if (Array.isArray(msg.stockLocations)) stockLocations = msg.stockLocations as StockLocationItem[];
        startClock(Number(msg.durationMs ?? 35_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_voting_progress", (msg: { votedCount?: number; totalVoters?: number }) => {
        votedCount = Number(msg.votedCount ?? votedCount);
        totalVoters = Number(msg.totalVoters ?? totalVoters);
      }),
    );

    unsubs.push(
      room.onMessage("dp_vote_ack", (msg: { accepted?: boolean; reason?: string; targetId?: string }) => {
        if (msg.accepted) {
          myVoteId = msg.targetId ?? selectedVoteId;
          voteError = "";
          successHaptic();
        } else {
          voteError = msg.reason ?? "Vote could not be counted.";
          errorHaptic();
        }
      }),
    );

    unsubs.push(
      room.onMessage("dp_round_result", (msg: Record<string, unknown>) => {
        stage = "results";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        categoryText = String(msg.category ?? categoryText);
        roundResults = Array.isArray(msg.results) ? (msg.results as PitchVoteResult[]) : [];
        winnerIds = Array.isArray(msg.winnerIds) ? (msg.winnerIds as string[]) : [];
        const ptsMap = (msg.roundPoints as Record<string, number>) ?? {};
        myRoundPoints = ptsMap[myId] ?? 0;
        celebrate = winnerIds.includes(myId);
        inspectPitch = null;
        startClock(Number(msg.durationMs ?? 8_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("dp_round_skipped", (msg: { reason?: string }) => {
        stage = "skipped";
        skippedReason = msg.reason ?? "Round skipped.";
      }),
    );

    requestRoundState(room);
  });

  onDestroy(() => {
    for (const u of unsubs) u();
    if (clockHandle) clearInterval(clockHandle);
    if (placeSearchTimer) clearTimeout(placeSearchTimer);
    if (mediaSearchTimer) clearTimeout(mediaSearchTimer);
    if (draftSyncTimer) clearTimeout(draftSyncTimer);
    placeSearchAbort?.abort();
    lookupAbort?.abort();
    reverseAbort?.abort();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
  });
</script>

<div
  class="w-full max-w-lg mx-auto flex flex-col gap-3 px-3 pb-6 pt-1"
  style="--game-accent: #f43f5e; --game-accent-strong: #e11d48;"
  data-testid="dream-pitch-player"
>
  {#if celebrate}
    <Confetti />
  {/if}

  <!-- Top HUD bar -->
  <div class="flex items-center justify-between gap-2">
    <div class="flex items-center gap-2 min-w-0">
      <Icon name="mark-dream-pitch" size={22} />
      <span class="chip text-xs font-bold truncate">
        {isPractice ? "Practice" : `Round ${roundNum}/${totalRounds}`}
      </span>
      {#if categoryText && stage !== "category"}
        <span class="chip text-xs font-semibold text-rose-400 border-rose-500/30 truncate max-w-[180px]" title={categoryText}>
          {categoryText}
        </span>
      {/if}
    </div>
    <div class="flex items-center gap-1.5 shrink-0">
      <button
        type="button"
        class="btn btn-ghost btn-sm px-1.5"
        aria-pressed={soundOn}
        aria-label={soundOn ? "Sound on (tap to mute)" : "Sound off (tap to unmute)"}
        on:click={toggleSound}
        data-testid="dp-sound"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.05em" />
      </button>
      {#if stage !== "waiting" && stage !== "skipped"}
        <span
          class="chip font-black tabular-nums text-xs shrink-0"
          class:text-amber-400={remainingSecs <= 15}
        >
          {formatPitchTimer(remainingSecs)}
        </span>
      {/if}
    </div>
  </div>

  <!-- ══ WAITING ════════════════════════════════════════════════════════════ -->
  {#if stage === "waiting"}
    <div class="panel p-6 text-center space-y-3">
      <div class="flex justify-center"><Icon name="mark-dream-pitch" size={44} /></div>
      <h2 class="display-title text-2xl">Dream Pitch</h2>
      <p class="text-sm text-app-muted">Setting up the stage…</p>
    </div>

  <!-- ══ STAGE 1: CATEGORY SELECTION ════════════════════════════════════════ -->
  {:else if stage === "category"}
    {#if isChooser}
      <div class="panel p-4 space-y-4">
        <div class="space-y-1">
          <span class="eyebrow text-rose-400">You're the Event Host!</span>
          <h2 class="display-title text-2xl">Define the Event Category</h2>
          <p class="text-sm text-app-muted">
            Everyone will pitch their ideal version of your category — with a Location, Activity GIF, and Outfit!
          </p>
        </div>

        <div class="space-y-2">
          <label class="field-label" for="dp-category-input">Your Event Category</label>
          <input
            id="dp-category-input"
            data-testid="dp-category-input"
            class="field w-full"
            type="text"
            maxlength="60"
            placeholder="e.g. Ideal First Date, Best Vacation Ever…"
            bind:value={categoryInput}
            on:input={() => (categoryError = "")}
            on:keydown={(e) => {
              if (e.key === "Enter") submitCategory();
            }}
          />
          {#if categoryError}
            <p class="form-error">{categoryError}</p>
          {/if}
        </div>

        <div class="space-y-1.5">
          <p class="text-xs font-semibold uppercase tracking-wider text-app-muted">Or tap a quick idea</p>
          <div class="flex flex-wrap gap-1.5">
            {#each categorySuggestions as suggestion}
              <button
                type="button"
                data-testid="dp-category-suggestion"
                class="px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors min-h-[36px] {categoryInput === suggestion ? 'bg-rose-500 text-white border-rose-400' : 'bg-app-surface-alt border-app text-app-secondary active:bg-app-dim'}"
                on:click={() => pickSuggestion(suggestion)}
              >
                {suggestion}
              </button>
            {/each}
          </div>
        </div>

        <button
          type="button"
          data-testid="dp-category-submit"
          class="btn btn-primary btn-lg btn-block"
          disabled={categoryInput.trim().length < 3}
          on:click={submitCategory}
        >
          Lock In Category
        </button>
      </div>
    {:else}
      <div class="panel p-6 text-center space-y-3">
        <div class="flex justify-center">
          <PlayerIcon player={findPlayer(chooserId)} size={56} />
        </div>
        <span class="eyebrow text-rose-400">Picking the Theme</span>
        <h2 class="display-title text-2xl">{chooserName} is choosing…</h2>
        <p class="text-sm text-app-muted">
          Get ready to design your ideal Location, Activity GIF, and Outfit!
        </p>
      </div>
    {/if}

  <!-- ══ STAGE 1B: CATEGORY REVEAL ══════════════════════════════════════════ -->
  {:else if stage === "category_reveal"}
    <div class="panel p-6 text-center space-y-3 animate-pop-in">
      <span class="eyebrow text-amber-400">
        {categoryAuto ? "House Pick" : `${chooserName}'s Category`}
      </span>
      <h2 class="display-title text-3xl text-rose-400">{categoryText}</h2>
      <p class="text-sm text-app-muted">Get ready to build your 3-part pitch!</p>
    </div>

  <!-- ══ STAGE 2: BUILD 3-PART PITCH ════════════════════════════════════════ -->
  {:else if stage === "build"}
    {#if pitchSubmitted}
      <div class="panel p-5 space-y-4 text-center" data-testid="dp-build-submitted">
        <div class="flex justify-center"><Icon name="check" size={40} /></div>
        <div class="space-y-1">
          <span class="eyebrow text-emerald-400">Pitch Locked In!</span>
          <h2 class="display-title text-2xl">{categoryText}</h2>
          <p class="text-sm text-app-muted">
            {buildDoneCount} of {buildTotalCount} pitches ready — warm up your presentation voice!
          </p>
        </div>

        {#if submittedPitch}
          <div class="grid grid-cols-3 gap-2 text-left">
            <div class="rounded-xl border border-app bg-app-surface-alt p-2 space-y-1">
              <span class="text-[10px] font-bold uppercase tracking-wider text-teal-400">1. Location</span>
              <p class="text-xs font-semibold line-clamp-2">{submittedPitch.spot.placeLabel}</p>
            </div>
            <div class="rounded-xl border border-app bg-app-surface-alt p-2 space-y-1">
              <span class="text-[10px] font-bold uppercase tracking-wider text-amber-400">2. Activity</span>
              <div class="h-12 rounded-lg overflow-hidden">
                <NewsBroadcastMedia media={submittedPitch.media} variant="thumb" playing={false} />
              </div>
            </div>
            <div class="rounded-xl border border-app bg-app-surface-alt p-2 space-y-1">
              <span class="text-[10px] font-bold uppercase tracking-wider text-rose-400">3. Outfit</span>
              <DreamPitchDrawing serialized={submittedPitch.outfitDesign} class="w-12 h-12 rounded-lg mx-auto" />
            </div>
          </div>
        {/if}
      </div>
    {:else}
      <!-- Category header + completion progress -->
      <div class="panel p-3 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <span class="text-[10px] font-bold uppercase tracking-wider text-rose-400">Pitching Your</span>
          <h2 class="font-black text-base leading-tight truncate">{categoryText}</h2>
        </div>
        <span class="chip text-xs font-bold shrink-0">
          {completedParts}/3 Parts
        </span>
      </div>

      <!-- 3-Part Builder Tabs -->
      <div class="grid grid-cols-3 gap-1.5" role="tablist" aria-label="Pitch parts">
        <button
          type="button"
          role="tab"
          aria-selected={buildTab === "location"}
          data-testid="dp-tab-location"
          class="flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl text-xs font-bold border transition-colors min-h-[44px] {buildTab === 'location' ? 'bg-teal-500/20 border-teal-400 text-teal-300' : 'bg-app-surface border-app text-app-secondary'}"
          on:click={() => {
            tapHaptic();
            buildTab = "location";
          }}
        >
          <span>{hasSpot ? "✓" : "1."}</span>
          <span>Location</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={buildTab === "activity"}
          data-testid="dp-tab-activity"
          class="flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl text-xs font-bold border transition-colors min-h-[44px] {buildTab === 'activity' ? 'bg-amber-500/20 border-amber-400 text-amber-300' : 'bg-app-surface border-app text-app-secondary'}"
          on:click={() => {
            tapHaptic();
            buildTab = "activity";
          }}
        >
          <span>{hasMedia ? "✓" : "2."}</span>
          <span>Activity</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={buildTab === "outfit"}
          data-testid="dp-tab-outfit"
          class="flex items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl text-xs font-bold border transition-colors min-h-[44px] {buildTab === 'outfit' ? 'bg-rose-500/20 border-rose-400 text-rose-300' : 'bg-app-surface border-app text-app-secondary'}"
          on:click={() => {
            tapHaptic();
            buildTab = "outfit";
          }}
        >
          <span>{hasOutfit ? "✓" : "3."}</span>
          <span>Outfit</span>
        </button>
      </div>

      <!-- TAB 1: LOCATION (Street Match Map + Street View Tooling) -->
      {#if buildTab === "location"}
        <div class="panel p-3 space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div>
              <h3 class="font-bold text-sm">1. Pick the Location</h3>
              <p class="text-xs text-app-muted">Search the globe or tap the map to pick your spot.</p>
            </div>
            <button
              type="button"
              data-testid="dp-random-location"
              class="btn btn-secondary btn-sm shrink-0"
              on:click={pickRandomLocation}
            >
              Surprise Me
            </button>
          </div>

          <!-- Search bar -->
          <div class="relative">
            <input
              type="text"
              data-testid="dp-location-search"
              class="field w-full text-sm"
              placeholder={mapillaryToken ? "Search any city, landmark, or address…" : "Search destinations (Tokyo, Venice, Paris…)"}
              bind:value={placeQuery}
              on:input={onPlaceSearchInput}
              on:focus={() => {
                if (!mapillaryToken && placeResults.length === 0) {
                  placeResults = searchStockLocations(placeQuery, stockLocations);
                }
              }}
            />
            {#if placeSearchBusy}
              <span class="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-app-muted">…</span>
            {/if}
          </div>

          {#if placeResults.length > 0}
            <div class="rounded-xl border border-app bg-app-surface-alt divide-y divide-white/10 max-h-44 overflow-y-auto">
              {#each placeResults as res}
                <button
                  type="button"
                  data-testid="dp-location-result"
                  class="w-full text-left px-3 py-2 text-xs active:bg-app-dim flex flex-col gap-0.5 min-h-[44px] justify-center"
                  on:click={() => selectPlaceResult(res)}
                >
                  <span class="font-bold">{res.label}</span>
                  {#if res.sublabel}
                    <span class="text-app-muted truncate">{res.sublabel}</span>
                  {/if}
                </button>
              {/each}
            </div>
          {/if}

          <!-- Quick jump cities (Mapillary mode) -->
          {#if mapillaryToken}
            <div class="flex gap-1.5 overflow-x-auto pb-1">
              {#each QUICK_JUMP_CITIES as city}
                <button
                  type="button"
                  class="chip text-xs shrink-0 min-h-[34px]"
                  on:click={() => jumpToCity(city)}
                >
                  {city.label}
                </button>
              {/each}
            </div>
          {/if}

          <!-- Map / Street View toggle -->
          <div class="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              class="py-2 rounded-xl text-xs font-bold border min-h-[40px] {locSubView === 'map' ? 'bg-teal-500/20 border-teal-400 text-teal-300' : 'bg-app-surface-alt border-app text-app-secondary'}"
              on:click={() => {
                tapHaptic();
                locSubView = "map";
              }}
            >
              World Map
            </button>
            <button
              type="button"
              class="py-2 rounded-xl text-xs font-bold border min-h-[40px] {locSubView === 'street' ? 'bg-teal-500/20 border-teal-400 text-teal-300' : 'bg-app-surface-alt border-app text-app-secondary'}"
              disabled={!selectedSpot}
              on:click={() => {
                tapHaptic();
                locSubView = "street";
              }}
            >
              Street View
            </button>
          </div>

          {#if spotLookupHint}
            <p class="text-xs text-amber-400 font-medium">{spotLookupHint}</p>
          {/if}

          <!-- Interactive Map or Street View (data-allow-pinch enables mobile map zooming) -->
          <div class="relative w-full h-64 rounded-2xl overflow-hidden border border-app bg-[#0b1726]" data-allow-pinch>
            {#if locSubView === "map"}
              <StreetMatchMap
                bind:this={mapRef}
                mode="picker"
                {mapillaryToken}
                {stockLocations}
                pinLat={selectedSpot?.lat ?? null}
                pinLng={selectedSpot?.lng ?? null}
                pinLabel={selectedSpot?.placeLabel ?? ""}
                on:pick={handleMapPick}
              />
            {:else if selectedSpot}
              <StreetMatchViewer
                spot={selectedSpot}
                {mapillaryToken}
                {stockLocations}
                interactive={true}
                on:viewchange={handleStreetViewChange}
              />
            {/if}
            {#if searchingSpot}
              <div class="absolute inset-0 bg-black/50 flex items-center justify-center text-white text-xs font-bold">
                Finding street view…
              </div>
            {/if}
          </div>

          {#if selectedSpot}
            <div class="flex items-center justify-between gap-2 rounded-xl bg-teal-500/15 border border-teal-400/40 px-3 py-2">
              <div class="min-w-0">
                <span class="text-[10px] font-bold uppercase tracking-wider text-teal-300">Selected Spot</span>
                <p class="text-xs font-bold truncate">{selectedSpot.placeLabel}</p>
              </div>
              <button
                type="button"
                class="btn btn-secondary btn-sm shrink-0"
                on:click={() => {
                  tapHaptic();
                  buildTab = "activity";
                }}
              >
                Next: Activity →
              </button>
            </div>
          {/if}
        </div>

      <!-- TAB 2: ACTIVITY GIF (News Broadcast / Klipy + StockClip Tooling) -->
      {:else if buildTab === "activity"}
        <div class="panel p-3 space-y-3">
          <div>
            <h3 class="font-bold text-sm">2. Pick the Activity GIF</h3>
            <p class="text-xs text-app-muted">
              {klipyEnabled
                ? "Search GIFs to show what you'll be doing or how you'll pull it off."
                : "Search or browse built-in animated clips for your activity."}
            </p>
          </div>

          <div class="flex gap-2">
            <input
              type="text"
              data-testid="dp-gif-search"
              class="field flex-1 text-sm"
              placeholder="Search GIFs (e.g. skydiving, bowling, dancing)…"
              bind:value={mediaQuery}
              on:input={onMediaQueryInput}
              on:keydown={(e) => {
                if (e.key === "Enter") triggerMediaSearch(mediaQuery);
              }}
            />
            <button
              type="button"
              class="btn btn-secondary btn-sm shrink-0"
              on:click={() => triggerMediaSearch(mediaQuery)}
            >
              Search
            </button>
          </div>

          <!-- Quick query chips -->
          <div class="flex gap-1.5 overflow-x-auto pb-1">
            {#each ACTIVITY_QUICK_QUERIES as term}
              <button
                type="button"
                class="chip text-xs shrink-0 min-h-[34px]"
                on:click={() => quickSearchMedia(term)}
              >
                {term}
              </button>
            {/each}
          </div>

          {#if mediaFallback}
            <p class="text-xs text-amber-400">No exact match — showing studio clips instead.</p>
          {/if}

          <!-- Selected GIF Preview -->
          {#if selectedMedia}
            <div class="rounded-xl border border-amber-400/50 bg-amber-500/10 p-2 flex items-center gap-3">
              <div class="w-20 h-14 rounded-lg overflow-hidden shrink-0">
                <NewsBroadcastMedia media={selectedMedia} variant="thumb" playing={true} />
              </div>
              <div class="min-w-0 flex-1">
                <span class="text-[10px] font-bold uppercase tracking-wider text-amber-300">Selected Activity</span>
                <p class="text-xs font-bold truncate">{selectedMedia.label}</p>
              </div>
              <button
                type="button"
                class="btn btn-secondary btn-sm shrink-0"
                on:click={() => {
                  tapHaptic();
                  buildTab = "outfit";
                }}
              >
                Next: Outfit →
              </button>
            </div>
          {/if}

          <!-- GIF / Clip Results Grid -->
          {#if mediaSearching}
            <div class="py-8 text-center text-xs text-app-muted">Searching GIFs…</div>
          {:else}
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-64 overflow-y-auto pr-0.5">
              {#each mediaResults as item (`${item.provider}:${item.providerAssetId}`)}
                {@const isPicked = sameMedia(selectedMedia, item)}
                <button
                  type="button"
                  data-testid="dp-gif-option"
                  class="relative rounded-xl overflow-hidden border-2 text-left transition-transform active:scale-95 {isPicked ? 'border-amber-400 ring-2 ring-amber-400/40' : 'border-transparent'}"
                  on:click={() => selectActivityMedia(item)}
                >
                  <div class="w-full h-24 bg-[#0b1230]">
                    <NewsBroadcastMedia media={item} variant="thumb" playing={isPicked} />
                  </div>
                  <div class="px-2 py-1 bg-black/75 text-white text-[11px] font-semibold truncate">
                    {item.label}
                  </div>
                </button>
              {/each}
            </div>
            {#if mediaSource === "klipy"}
              <p class="text-[10px] text-app-muted text-right">GIFs via Klipy</p>
            {/if}
          {/if}
        </div>

      <!-- TAB 3: OUTFIT DRAWING (IconDesignEditor Tooling) -->
      {:else if buildTab === "outfit"}
        <div class="panel p-3 space-y-3">
          <div>
            <h3 class="font-bold text-sm">3. Draw the Outfit</h3>
            <p class="text-xs text-app-muted">Sketch what you're wearing for this event — follow the faint outline or go wild!</p>
          </div>

          <IconDesignEditor
            bind:design={outfitDesign}
            shape="rounded"
            showPreview={false}
            guideKind="outfit"
            canvasClass="w-56 h-56 sm:w-64 sm:h-64"
            canvasAriaLabel="Outfit drawing canvas"
            canvasTestId="dp-outfit-canvas"
          />
        </div>
      {/if}

      <!-- Lock In Pitch CTA -->
      {#if submitError}
        <p class="form-error text-center">{submitError}</p>
      {/if}

      <button
        type="button"
        data-testid="dp-submit-pitch"
        class="btn btn-primary btn-lg btn-block"
        disabled={!readyToLockIn}
        on:click={submitPitch}
      >
        {#if readyToLockIn}
          Lock In Pitch ({completedParts}/3 Ready)
        {:else}
          Complete All 3 Parts ({completedParts}/3)
        {/if}
      </button>

      <p class="text-center text-xs text-app-muted">
        {buildDoneCount} of {buildTotalCount} players locked in
      </p>
    {/if}

  <!-- ══ STAGE 3: LIVE PITCH PRESENTATION ═══════════════════════════════════ -->
  {:else if stage === "pitch" && activePitch}
    {#if isPresenter}
      <!-- PRESENTER CLICKER REMOTE -->
      <div class="panel p-4 space-y-4 border-rose-500/40" data-testid="dp-presenter-remote">
        <div class="flex items-center justify-between gap-2">
          <div>
            <span class="eyebrow text-rose-400">You're On Stage! ({activePitchIndex + 1}/{pitchCount})</span>
            <h2 class="display-title text-2xl">Stand Up &amp; Pitch!</h2>
          </div>
          <span class="chip text-xs font-bold bg-rose-500/20 border-rose-400/40 text-rose-300">
            {stepInfo.badge}
          </span>
        </div>

        <!-- Step indicator pills -->
        <div class="grid grid-cols-4 gap-1.5">
          {#each PITCH_STEPS as stepKey, idx}
            <button
              type="button"
              class="py-1.5 px-1 rounded-lg text-[11px] font-bold border min-h-[36px] {idx === activeStepIndex ? 'bg-rose-500 text-white border-rose-400' : idx < activeStepIndex ? 'bg-emerald-500/20 border-emerald-400/40 text-emerald-300' : 'bg-app-surface-alt border-app text-app-muted'}"
              on:click={() => jumpPitchStep(idx)}
            >
              {idx + 1}. {stepKey === "location" ? "Spot" : stepKey === "activity" ? "GIF" : stepKey === "outfit" ? "Outfit" : "Recap"}
            </button>
          {/each}
        </div>

        <!-- Live preview of what is currently on the TV -->
        <div class="rounded-2xl border border-app bg-app-surface-alt p-3 space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold uppercase tracking-wider text-app-muted">Now on the TV</span>
            <span class="text-xs font-bold">{stepInfo.title}</span>
          </div>

          {#if activeStep === "location"}
            <div class="space-y-1.5">
              <p class="font-bold text-sm text-teal-300">{activePitch.spot.placeLabel}</p>
              <p class="text-xs text-app-muted">Tell everyone why this is the ultimate setting for "{categoryText}"!</p>
            </div>
          {:else if activeStep === "activity"}
            <div class="space-y-2">
              <div class="h-36 rounded-xl overflow-hidden">
                <NewsBroadcastMedia media={activePitch.media} variant="full" />
              </div>
              <p class="text-xs text-app-muted">Sell the main activity: <strong class="text-app-primary">{activePitch.media.label}</strong></p>
            </div>
          {:else if activeStep === "outfit"}
            <div class="flex items-center gap-3">
              <DreamPitchDrawing serialized={activePitch.outfitDesign} class="w-24 h-24 rounded-xl shrink-0" />
              <p class="text-xs text-app-muted">Walk the crowd through every detail of this iconic outfit!</p>
            </div>
          {:else}
            <div class="grid grid-cols-3 gap-2">
              <div class="rounded-lg bg-app-surface p-2 text-[11px] font-semibold truncate">{activePitch.spot.placeLabel}</div>
              <div class="h-14 rounded-lg overflow-hidden">
                <NewsBroadcastMedia media={activePitch.media} variant="thumb" playing={false} />
              </div>
              <DreamPitchDrawing serialized={activePitch.outfitDesign} class="w-14 h-14 rounded-lg mx-auto" />
            </div>
            <p class="text-xs text-app-muted">Give your closing pitch — then tap Finish Pitch for the next presenter!</p>
          {/if}
        </div>

        <!-- Big Clicker Controls -->
        <div class="grid grid-cols-3 gap-2">
          <button
            type="button"
            data-testid="dp-pitch-prev"
            class="btn btn-secondary btn-lg"
            disabled={activeStepIndex === 0}
            on:click={() => stepPitch("prev")}
          >
            ← Back
          </button>

          {#if !isLastStep}
            <button
              type="button"
              data-testid="dp-pitch-next"
              class="btn btn-primary btn-lg col-span-2"
              on:click={() => stepPitch("next")}
            >
              Next Slide →
            </button>
          {:else}
            <button
              type="button"
              data-testid="dp-pitch-finish"
              class="btn btn-success btn-lg col-span-2"
              on:click={finishPitch}
            >
              Finish Pitch ✓
            </button>
          {/if}
        </div>
      </div>
    {:else}
      <!-- AUDIENCE VIEW + LIVE REACTIONS -->
      <div class="panel p-5 space-y-4 text-center" data-testid="dp-audience-view">
        <div class="flex justify-center">
          <PlayerIcon player={findPlayer(activePitch.playerId)} size={56} />
        </div>
        <div class="space-y-1">
          <span class="eyebrow text-amber-400">Pitch {activePitchIndex + 1} of {pitchCount}</span>
          <h2 class="display-title text-2xl">{activePitch.playerName} is Pitching!</h2>
          <p class="text-sm text-app-muted">
            Watch the TV — currently showing <strong>{stepInfo.title}</strong>.
          </p>
        </div>

        <div class="space-y-2 pt-1">
          <p class="text-xs font-semibold uppercase tracking-wider text-app-muted">Send a live crowd reaction</p>
          <div class="grid grid-cols-4 gap-2">
            {#each PITCH_REACTIONS as rx}
              <button
                type="button"
                data-testid={`dp-react-${rx.kind}`}
                class="flex flex-col items-center justify-center gap-1 py-2.5 rounded-xl bg-app-surface-alt border border-app active:scale-95 min-h-[56px]"
                on:click={() => sendReaction(rx.kind)}
              >
                <span class="text-2xl leading-none">{rx.emoji}</span>
                <span class="text-[10px] font-semibold text-app-muted">{rx.label}</span>
              </button>
            {/each}
          </div>
        </div>

        {#if isHost}
          <div class="pt-2 border-t border-app flex items-center justify-between gap-2">
            <span class="text-xs text-app-muted">Host controls:</span>
            <div class="flex gap-2">
              {#if !isLastStep}
                <button type="button" class="btn btn-secondary btn-sm" on:click={() => stepPitch("next")}>
                  Next Slide
                </button>
              {/if}
              <button type="button" class="btn btn-ghost btn-sm" on:click={finishPitch}>
                End Pitch
              </button>
            </div>
          </div>
        {/if}
      </div>
    {/if}

  <!-- ══ STAGE 4: VOTING (AFTER ALL PRESENTATIONS) ══════════════════════════ -->
  {:else if stage === "voting"}
    <div class="space-y-3" data-testid="dp-voting-screen">
      <div class="panel p-4 space-y-1">
        <div class="flex items-center justify-between gap-2">
          <span class="eyebrow text-rose-400">Voting Open</span>
          <span class="chip text-xs font-bold">{votedCount}/{totalVoters} voted</span>
        </div>
        <h2 class="display-title text-2xl">Best {categoryText}?</h2>
        <p class="text-xs text-app-muted">
          {myVoteId ? "Your vote is locked in! Waiting for the rest of the room…" : "Pick the pitch that won you over (you can't vote for yourself)."}
        </p>
      </div>

      {#if voteError}
        <p class="form-error text-center">{voteError}</p>
      {/if}

      <div class="space-y-2.5">
        {#each opponentPitches as pitch (pitch.playerId)}
          {@const isChosen = myVoteId === pitch.playerId}
          <div
            class="panel p-3 space-y-2.5 border transition-colors {isChosen ? 'border-emerald-400 bg-emerald-500/10' : 'border-app'}"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <PlayerIcon player={findPlayer(pitch.playerId)} size={32} />
                <span class="font-bold text-sm truncate">{pitch.playerName}</span>
              </div>
              <button
                type="button"
                class="btn btn-ghost btn-sm text-xs"
                on:click={() => {
                  tapHaptic();
                  inspectPitch = pitch;
                }}
              >
                Inspect
              </button>
            </div>

            <!-- 3-Part Mini Preview -->
            <div class="grid grid-cols-3 gap-2">
              <div class="rounded-xl bg-app-surface-alt border border-app p-2 flex flex-col justify-between min-h-[72px]">
                <span class="text-[10px] font-bold uppercase text-teal-400">Location</span>
                <p class="text-[11px] font-semibold line-clamp-2 leading-snug">{pitch.spot.placeLabel}</p>
              </div>
              <div class="rounded-xl overflow-hidden border border-app h-[72px] bg-[#0b1230]">
                <NewsBroadcastMedia media={pitch.media} variant="thumb" playing={false} />
              </div>
              <div class="flex items-center justify-center rounded-xl border border-app bg-app-surface-alt p-1 h-[72px]">
                <DreamPitchDrawing serialized={pitch.outfitDesign} class="h-full rounded-lg" />
              </div>
            </div>

            <button
              type="button"
              data-testid="dp-vote-option"
              class="btn btn-block {isChosen ? 'btn-success' : 'btn-primary'}"
              disabled={Boolean(myVoteId)}
              on:click={() => submitVote(pitch.playerId)}
            >
              {isChosen ? `Voted for ${pitch.playerName} ✓` : `Vote for ${pitch.playerName}`}
            </button>
          </div>
        {/each}
      </div>
    </div>

  <!-- ══ STAGE 5: ROUND RESULTS ═════════════════════════════════════════════ -->
  {:else if stage === "results"}
    <div class="space-y-3" data-testid="dp-results-screen">
      <div class="panel p-5 text-center space-y-2">
        <div class="flex justify-center"><Icon name="trophy" size={40} /></div>
        <span class="eyebrow text-amber-400">
          {winnerIds.length > 1 ? "It's a Tie!" : "Winning Pitch"}
        </span>
        <h2 class="display-title text-2xl">
          {#if winnerIds.length > 0}
            {roundResults.filter((r) => r.isWinner).map((r) => r.playerName).join(" & ")}
          {:else}
            Round Complete!
          {/if}
        </h2>
        <p class="text-sm text-app-muted">
          You earned <strong class="text-emerald-400">+{myRoundPoints} pts</strong> this round!
        </p>
      </div>

      <!-- Vote breakdown -->
      <div class="panel p-3 space-y-2">
        <p class="text-xs font-bold uppercase tracking-wider text-app-muted">Vote Tally</p>
        {#each roundResults as res (res.playerId)}
          <div class="flex items-center justify-between gap-2 py-1.5 border-b border-app last:border-b-0">
            <div class="flex items-center gap-2 min-w-0">
              <PlayerIcon player={findPlayer(res.playerId)} size={28} />
              <div class="min-w-0">
                <p class="text-sm font-bold truncate">
                  {res.playerName} {res.isWinner ? "👑" : ""}
                </p>
                <p class="text-[11px] text-app-muted truncate">{res.spot.placeLabel}</p>
              </div>
            </div>
            <div class="text-right shrink-0">
              <span class="text-xs font-black text-amber-400">{res.voteCount} {res.voteCount === 1 ? "vote" : "votes"}</span>
              <p class="text-[11px] text-emerald-400 font-semibold">+{res.roundPoints} pts</p>
            </div>
          </div>
        {/each}
      </div>

      {#if state?.players}
        <StandingsList
          players={[...state.players.values()].sort((a, b) => b.score - a.score)}
          meId={myId}
        />
      {/if}
    </div>

  <!-- ══ SKIPPED ════════════════════════════════════════════════════════════ -->
  {:else if stage === "skipped"}
    <div class="panel p-6 text-center space-y-2">
      <h2 class="display-title text-2xl">Round Skipped</h2>
      <p class="text-sm text-app-muted">{skippedReason}</p>
    </div>
  {/if}
</div>

<!-- Pitch Inspect Modal during Voting -->
{#if inspectPitch}
  <Modal title={`${inspectPitch.playerName}'s Pitch`} size="md" on:close={() => (inspectPitch = null)}>
    <div class="space-y-3">
      <div class="space-y-1">
        <span class="text-xs font-bold uppercase tracking-wider text-teal-400">1. Location</span>
        <p class="text-sm font-bold">{inspectPitch.spot.placeLabel}</p>
        <div class="h-40 rounded-xl overflow-hidden border border-app">
          <StreetMatchViewer
            spot={inspectPitch.spot}
            {mapillaryToken}
            {stockLocations}
            interactive={false}
            compact={true}
          />
        </div>
      </div>

      <div class="space-y-1">
        <span class="text-xs font-bold uppercase tracking-wider text-amber-400">2. Activity</span>
        <div class="h-40 rounded-xl overflow-hidden border border-app">
          <NewsBroadcastMedia media={inspectPitch.media} variant="full" />
        </div>
        <p class="text-xs text-app-muted">{inspectPitch.media.label}</p>
      </div>

      <div class="space-y-1">
        <span class="text-xs font-bold uppercase tracking-wider text-rose-400">3. Outfit</span>
        <DreamPitchDrawing serialized={inspectPitch.outfitDesign} class="w-44 h-44 rounded-xl mx-auto border border-app" />
      </div>

      {#if !myVoteId && inspectPitch.playerId !== myId}
        <button
          type="button"
          class="btn btn-primary btn-block"
          on:click={() => {
            if (inspectPitch) {
              const target = inspectPitch.playerId;
              inspectPitch = null;
              submitVote(target);
            }
          }}
        >
          Vote for {inspectPitch.playerName}
        </button>
      {/if}
    </div>
  </Modal>
{/if}
