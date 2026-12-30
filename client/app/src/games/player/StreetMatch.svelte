<script lang="ts">
  /**
   * StreetMatch.svelte — Phone controller for Street Match (`registry-46-street-match`).
   *
   * Phases:
   *  1. Prompt writing — write a prompt (or tap Inspire Me); unsent text persists via drafts.ts.
   *  2. Hunt & Frame — search the world (Photon) + explore MapLibre GL map (with Mapillary
   *     coverage overlay or curated stock locations) + walk down the street in Street View
   *     and lock in the exact view.
   *  3. Tour & Guess — watch TV fly-in, then pick which prompt matches each spot (picking
   *     the same prompt again on a later spot is allowed, with a soft "Picked for Spot #N" chip).
   *  4. Reveal & Summary — see each reveal and final round standings.
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import Icon from "../../components/Icon.svelte";
  import StandingsList from "../../components/StandingsList.svelte";
  import { impactHaptic, successHaptic, errorHaptic, tapHaptic } from "../../lib/haptics";
  import {
    installStreetMatchAudioUnlock,
    playConfirmTock,
    playShutterSnap,
    setStreetMatchSoundEnabled,
    streetMatchSoundEnabled,
    unlockStreetMatchAudio,
  } from "../shared/streetMatchFx";
  import { isString, openDrafts, roundKey } from "../../lib/drafts";
  import { requestRoundState } from "../roundStateSync";
  import StreetMatchMap from "../shared/StreetMatchMap.svelte";
  import StreetMatchViewer from "../shared/StreetMatchViewer.svelte";
  import {
    QUICK_JUMP_CITIES,
    findNearestMapillaryImage,
    formatCoordLabel,
    reverseGeocodePhoton,
    searchPlacesPhoton,
    searchStockLocations,
    type PlaceSearchResult,
    type PublicPromptChoice,
    type SpotRevealDetail,
    type StockLocationItem,
    type StreetSpot,
  } from "../shared/streetMatch";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: tvConnected = !!state?.viewScreenConnected;

  type Stage = "waiting" | "prompt" | "hunt" | "fly_in" | "guess" | "reveal" | "summary" | "skipped";

  let stage: Stage = "waiting";
  let roundNum = 1;
  let totalRounds = 1;
  let isPractice = false;
  let skippedReason = "";

  // Countdown clock
  let deadlineMs = 0;
  let remainingSecs = 0;
  let clockHandle: ReturnType<typeof setInterval> | null = null;

  // Stage 1: Prompt
  let promptText = "";
  let promptSubmitted = false;
  let promptError = "";
  let promptDoneCount = 0;
  let promptTotalCount = 0;
  let inspirePrompts: string[] = [];
  let inspireIndex = 0;

  // Stage 3: Hunt & Frame
  let assignedPromptText = "";
  let mapillaryToken: string | null = null;
  let stockLocations: StockLocationItem[] = [];
  let huntDoneCount = 0;
  let huntTotalCount = 0;
  let spotSubmitted = false;
  let spotError = "";
  let huntSubView: "map" | "street" = "map";
  let mapRef: StreetMatchMap | null = null;
  let selectedSpot: StreetSpot | null = null;
  let searchingSpot = false;
  let spotLookupHint = "";
  let searchQuery = "";
  let searchResults: PlaceSearchResult[] = [];
  let searchBusy = false;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let searchAbort: AbortController | null = null;
  let lookupAbort: AbortController | null = null;
  let reverseAbort: AbortController | null = null;
  let previewDebounce: ReturnType<typeof setTimeout> | null = null;

  // Stage 4: Tour & Guess
  let currentSpotIndex = 0;
  let currentSpotCount = 0;
  let currentSpotId = "";
  let currentSpot: StreetSpot | null = null;
  let promptChoices: PublicPromptChoice[] = [];
  let isPicker = false;
  let previousPicks: Record<string, number[]> = {};
  let myGuessPromptId = "";
  let guessError = "";
  let guessedCount = 0;
  let totalGuessers = 0;

  // Stage 5: Reveal & Summary
  let activeReveal: SpotRevealDetail | null = null;
  let revealIndex = 0;
  let revealCount = 0;
  let myRoundPoints = 0;

  const initialRoundKey = roundKey(state);
  const drafts = openDrafts(() => ({
    roomCode: state?.roomCode,
    player: me?.name,
    game: state?.selectedGame || "registry-46-street-match",
    round: initialRoundKey,
  }));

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

  function formatTimer(secs: number): string {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
  }

  // ── Stage 1 actions ────────────────────────────────────────────────────────
  function onPromptInput(): void {
    promptError = "";
    drafts.saveSoon("prompt", () => promptText, 250);
  }

  function pickInspirePrompt(): void {
    if (inspirePrompts.length === 0) return;
    tapHaptic();
    promptText = inspirePrompts[inspireIndex % inspirePrompts.length];
    inspireIndex++;
    promptError = "";
    drafts.save("prompt", promptText);
  }

  function submitPrompt(): void {
    const cleaned = promptText.replace(/\s+/g, " ").trim();
    if (cleaned.length < 3) {
      promptError = "Write at least 3 characters.";
      errorHaptic();
      return;
    }
    impactHaptic();
    promptError = "";
    room.send("game_input", { action: "submit_prompt", text: cleaned });
  }

  // ── Stage 3 actions (Map, Search, Street View) ─────────────────────────────
  function sendPreviewDebounced(spot: StreetSpot): void {
    if (spotSubmitted) return;
    if (previewDebounce) clearTimeout(previewDebounce);
    previewDebounce = setTimeout(() => {
      if (!spotSubmitted && stage === "hunt") {
        room.send("game_input", { action: "preview_spot", spot });
      }
    }, 350);
  }

  function onSearchInput(): void {
    if (searchTimer) clearTimeout(searchTimer);
    const q = searchQuery.trim();
    if (!mapillaryToken) {
      searchResults = searchStockLocations(q, stockLocations);
      return;
    }
    if (q.length < 2) {
      searchResults = [];
      return;
    }
    searchBusy = true;
    searchTimer = setTimeout(async () => {
      searchAbort?.abort();
      searchAbort = new AbortController();
      const hits = await searchPlacesPhoton(q, searchAbort.signal);
      searchResults = hits;
      searchBusy = false;
    }, 320);
  }

  async function selectSearchResult(res: PlaceSearchResult): Promise<void> {
    tapHaptic();
    searchResults = [];
    searchQuery = res.label;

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
    spotError = "";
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
    huntSubView = "street";
    mapRef?.flyToLocation(loc.lat, loc.lng, 12);
    sendPreviewDebounced(spot);
  }

  async function lookupMapillaryAt(lat: number, lng: number, labelHint?: string): Promise<void> {
    if (!mapillaryToken) return;
    lookupAbort?.abort();
    lookupAbort = new AbortController();
    searchingSpot = true;
    spotLookupHint = "Finding nearest street view…";
    spotError = "";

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
    huntSubView = "street";
    successHaptic();
    sendPreviewDebounced(spot);

    // Reverse-geocode exact street coordinates for an accurate location name
    void resolvePlaceName(hit.lat, hit.lng, hit.id);
  }

  async function resolvePlaceName(lat: number, lng: number, expectedImageId: string): Promise<void> {
    reverseAbort?.abort();
    reverseAbort = new AbortController();
    const label = await reverseGeocodePhoton(lat, lng, reverseAbort.signal);
    if (reverseAbort.signal.aborted) return;
    if (selectedSpot && selectedSpot.imageId === expectedImageId && label) {
      selectedSpot = { ...selectedSpot, placeLabel: label };
      sendPreviewDebounced(selectedSpot);
    }
  }

  function handleMapPick(e: CustomEvent<{ lat: number; lng: number; stockLocation?: StockLocationItem }>): void {
    if (spotSubmitted) return;
    const { lat, lng, stockLocation } = e.detail;

    if (stockLocation) {
      selectStockLocation(stockLocation);
      return;
    }

    if (mapillaryToken) {
      void lookupMapillaryAt(lat, lng);
    } else if (stockLocations.length > 0) {
      // Snap to nearest stock location when clicking map in stock mode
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

  function handleViewerChange(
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
    if (!selectedSpot || spotSubmitted) return;
    const d = e.detail;
    const updated: StreetSpot = {
      ...selectedSpot,
      imageId: d.imageId,
      lat: d.lat,
      lng: d.lng,
      centerX: d.centerX,
      centerY: d.centerY,
      zoom: d.zoom,
      stepIndex: d.stepIndex,
    };
    selectedSpot = updated;
    sendPreviewDebounced(updated);
    if (d.movedImage && updated.provider === "mapillary") {
      void resolvePlaceName(d.lat, d.lng, d.imageId);
    }
  }

  function pickRandomSpot(): void {
    tapHaptic();
    if (!mapillaryToken && stockLocations.length > 0) {
      const chosen = stockLocations[Math.floor(Math.random() * stockLocations.length)];
      selectStockLocation(chosen);
      return;
    }
    const city = QUICK_JUMP_CITIES[Math.floor(Math.random() * QUICK_JUMP_CITIES.length)];
    mapRef?.flyToLocation(city.lat, city.lng, city.zoom);
    void lookupMapillaryAt(city.lat, city.lng, city.label);
  }

  function lockInSpot(): void {
    if (!selectedSpot || spotSubmitted) return;
    impactHaptic();
    spotError = "";
    room.send("game_input", { action: "submit_spot", spot: selectedSpot });
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setStreetMatchSoundEnabled(soundOn);
  }

  // ── Stage 4 actions (Guessing) ─────────────────────────────────────────────
  function submitGuess(promptId: string): void {
    if (isPicker || myGuessPromptId || !currentSpotId) return;
    unlockStreetMatchAudio();
    impactHaptic();
    guessError = "";
    room.send("game_input", { action: "submit_guess", spotId: currentSpotId, promptId });
  }

  // ── Room listeners ─────────────────────────────────────────────────────────
  const unsubs: Array<() => void> = [];

  onMount(() => {
    soundOn = streetMatchSoundEnabled();
    removeAudioUnlock = installStreetMatchAudioUnlock();
    const savedDraft = drafts.load("prompt", isString);
    if (savedDraft) promptText = savedDraft;

    unsubs.push(
      room.onMessage("sm_prompt_start", (msg: Record<string, unknown>) => {
        stage = "prompt";
        roundNum = Number(msg.round ?? 1);
        totalRounds = Number(msg.totalRounds ?? 1);
        isPractice = Boolean(msg.practice);
        promptSubmitted = false;
        promptError = "";
        promptDoneCount = Number(msg.submitted ?? 0);
        promptTotalCount = Number(msg.total ?? 0);
        inspirePrompts = Array.isArray(msg.inspirePrompts)
          ? (msg.inspirePrompts as unknown[]).filter((s): s is string => typeof s === "string")
          : [];
        startClock(Number(msg.durationMs ?? 45_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_prompt_progress", (msg: { submitted?: number; total?: number }) => {
        promptDoneCount = Number(msg.submitted ?? promptDoneCount);
        promptTotalCount = Number(msg.total ?? promptTotalCount);
      }),
    );

    unsubs.push(
      room.onMessage("sm_prompt_confirmed", (msg: { text?: string }) => {
        promptSubmitted = true;
        if (typeof msg.text === "string") promptText = msg.text;
        promptError = "";
        drafts.clear("prompt");
        successHaptic();
        playConfirmTock();
      }),
    );

    unsubs.push(
      room.onMessage("sm_prompt_rejected", (msg: { reason?: string }) => {
        promptError = msg.reason ?? "Could not submit prompt.";
        errorHaptic();
      }),
    );

    unsubs.push(
      room.onMessage("sm_hunt_start", (msg: Record<string, unknown>) => {
        stage = "hunt";
        roundNum = Number(msg.round ?? roundNum);
        totalRounds = Number(msg.totalRounds ?? totalRounds);
        isPractice = Boolean(msg.practice);
        const assigned = msg.assignedPrompt as { text?: string } | null | undefined;
        assignedPromptText = assigned?.text ?? "";
        mapillaryToken = typeof msg.mapillaryToken === "string" && msg.mapillaryToken ? msg.mapillaryToken : null;
        stockLocations = Array.isArray(msg.stockLocations) ? (msg.stockLocations as StockLocationItem[]) : [];
        huntDoneCount = Number(msg.submitted ?? 0);
        huntTotalCount = Number(msg.total ?? 0);
        spotSubmitted = false;
        spotError = "";
        spotLookupHint = "";
        selectedSpot = null;
        huntSubView = "map";
        searchQuery = "";
        searchResults = !mapillaryToken ? stockLocations.slice(0, 6).map((loc) => ({
          label: loc.placeLabel,
          sublabel: loc.caption,
          lat: loc.lat,
          lng: loc.lng,
          stockLocation: loc,
        })) : [];
        drafts.clear("prompt");
        startClock(Number(msg.durationMs ?? 120_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_hunt_progress", (msg: { submitted?: number; total?: number }) => {
        huntDoneCount = Number(msg.submitted ?? huntDoneCount);
        huntTotalCount = Number(msg.total ?? huntTotalCount);
      }),
    );

    unsubs.push(
      room.onMessage("sm_spot_confirmed", (msg: { spot?: StreetSpot }) => {
        spotSubmitted = true;
        if (msg.spot) selectedSpot = msg.spot;
        spotError = "";
        successHaptic();
        playShutterSnap();
      }),
    );

    unsubs.push(
      room.onMessage("sm_spot_rejected", (msg: { reason?: string }) => {
        spotError = msg.reason ?? "Could not lock in location.";
        errorHaptic();
      }),
    );

    unsubs.push(
      room.onMessage("sm_spot_fly_in", (msg: Record<string, unknown>) => {
        stage = "fly_in";
        currentSpotIndex = Number(msg.spotIndex ?? 0);
        currentSpotCount = Number(msg.spotCount ?? 0);
        currentSpotId = String(msg.spotId ?? "");
        currentSpot = (msg.spot as StreetSpot) ?? null;
        myGuessPromptId = "";
        guessError = "";
        startClock(Number(msg.durationMs ?? 3800), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_spot_guess_start", (msg: Record<string, unknown>) => {
        stage = "guess";
        currentSpotIndex = Number(msg.spotIndex ?? 0);
        currentSpotCount = Number(msg.spotCount ?? 0);
        currentSpotId = String(msg.spotId ?? "");
        currentSpot = (msg.spot as StreetSpot) ?? null;
        promptChoices = Array.isArray(msg.prompts) ? (msg.prompts as PublicPromptChoice[]) : [];
        isPicker = Boolean(msg.isPicker);
        previousPicks = (msg.previousPicks as Record<string, number[]>) ?? {};
        myGuessPromptId = "";
        guessError = "";
        guessedCount = Number(msg.guessed ?? 0);
        totalGuessers = Number(msg.totalGuessers ?? 0);
        startClock(Number(msg.durationMs ?? 25_000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_guess_progress", (msg: { guessed?: number; totalGuessers?: number }) => {
        guessedCount = Number(msg.guessed ?? guessedCount);
        totalGuessers = Number(msg.totalGuessers ?? totalGuessers);
      }),
    );

    unsubs.push(
      room.onMessage("sm_guess_confirmed", (msg: { promptId?: string }) => {
        if (typeof msg.promptId === "string") myGuessPromptId = msg.promptId;
        guessError = "";
        successHaptic();
        playConfirmTock();
      }),
    );

    unsubs.push(
      room.onMessage("sm_guess_rejected", (msg: { reason?: string }) => {
        guessError = msg.reason ?? "Guess not accepted.";
        errorHaptic();
      }),
    );

    unsubs.push(
      room.onMessage("sm_reveal_spot", (msg: Record<string, unknown>) => {
        stage = "reveal";
        revealIndex = Number(msg.revealIndex ?? 0);
        revealCount = Number(msg.revealCount ?? 0);
        activeReveal = (msg.reveal as SpotRevealDetail) ?? null;
        startClock(Number(msg.durationMs ?? 6500), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_round_result", (msg: Record<string, unknown>) => {
        stage = "summary";
        const rp = (msg.roundPoints as Record<string, number>) ?? {};
        myRoundPoints = me?.id ? (rp[me.id] ?? 0) : 0;
        startClock(Number(msg.durationMs ?? 6000), Number(msg.elapsedMs ?? 0));
      }),
    );

    unsubs.push(
      room.onMessage("sm_round_skipped", (msg: { reason?: string }) => {
        stage = "skipped";
        skippedReason = msg.reason ?? "Round skipped.";
      }),
    );

    requestRoundState(room);
  });

  onDestroy(() => {
    for (const u of unsubs) u();
    if (clockHandle) clearInterval(clockHandle);
    if (searchTimer) clearTimeout(searchTimer);
    if (previewDebounce) clearTimeout(previewDebounce);
    searchAbort?.abort();
    lookupAbort?.abort();
    reverseAbort?.abort();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    drafts.close();
  });

  $: myRevealHit =
    activeReveal && me?.id
      ? activeReveal.correctGuessers.find((g) => g.playerId === me?.id) ?? null
      : null;
  $: myRevealIsPicker = Boolean(activeReveal && me?.id && activeReveal.pickerId === me.id);
</script>

<div
  class="sm-player-root flex-1 flex flex-col w-full min-h-0 px-3 py-3 gap-3 max-w-lg mx-auto"
  style="--game-accent: #14b8a6; --game-accent-strong: #0d9488;"
  data-testid="street-match-player"
>
  <!-- Top compact header bar -->
  <div class="flex items-center justify-between gap-2 shrink-0">
    <div class="flex items-center gap-2">
      <Icon name="mark-street-match" size={22} />
      <span class="eyebrow text-app-muted">
        {isPractice ? "Practice" : `Round ${roundNum}/${totalRounds}`}
      </span>
    </div>
    <div class="flex items-center gap-1.5">
      <button
        type="button"
        class="btn btn-ghost btn-sm px-1.5"
        aria-pressed={soundOn}
        aria-label={soundOn ? "Sound on (tap to mute)" : "Sound off (tap to unmute)"}
        on:click={toggleSound}
        data-testid="sm-sound"
      >
        <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.05em" />
      </button>
      {#if stage !== "waiting" && stage !== "skipped"}
        <span
          class="chip text-xs font-extrabold tabular-nums"
          class:text-amber-400={remainingSecs <= 10}
        >
          {formatTimer(remainingSecs)}
        </span>
      {/if}
    </div>
  </div>

  <!-- ── STAGE: WAITING ───────────────────────────────────────────────────── -->
  {#if stage === "waiting"}
    <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-3">
      <span class="spinner"></span>
      <p class="text-base font-bold">Getting the globe ready…</p>
    </div>

  <!-- ── STAGE 1: WRITE PROMPT ────────────────────────────────────────────── -->
  {:else if stage === "prompt"}
    {#if promptSubmitted}
      <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-4">
        <div class="w-12 h-12 rounded-2xl bg-teal-500/20 text-teal-400 flex items-center justify-center">
          <Icon name="check" size={28} />
        </div>
        <div>
          <p class="eyebrow text-teal-400 mb-1">Prompt Locked In</p>
          <p class="text-lg font-extrabold leading-snug">“{promptText}”</p>
        </div>
        <p class="text-sm text-app-muted">{promptDoneCount}/{promptTotalCount} in</p>
      </div>
    {:else}
      <div class="panel p-5 flex flex-col gap-4">
        <div>
          <p class="eyebrow text-teal-400 mb-1">Step 1 · Write a prompt</p>
          <h2 class="text-xl font-black leading-tight">Write a Street View prompt</h2>
          <p class="text-xs text-app-muted mt-1">Someone else finds a spot for it.</p>
        </div>

        <div class="flex flex-col gap-1.5">
          <textarea
            bind:value={promptText}
            on:input={onPromptInput}
            maxlength="90"
            rows="3"
            data-testid="sm-prompt-input"
            placeholder="e.g. Worst possible place for a first date…"
            class="field w-full resize-none text-base"
          ></textarea>
          <div class="flex items-center justify-between text-xs text-app-muted">
            <span>{promptText.trim().length} / 90</span>
            <button
              type="button"
              data-testid="sm-inspire-btn"
              class="text-teal-400 font-bold underline underline-offset-2 py-1"
              on:click={pickInspirePrompt}
            >
              Inspire Me
            </button>
          </div>
        </div>

        {#if promptError}
          <p class="form-error">{promptError}</p>
        {/if}

        <button
          type="button"
          data-testid="sm-submit-prompt"
          class="btn btn-primary btn-lg btn-block"
          disabled={promptText.trim().length < 3}
          on:click={submitPrompt}
        >
          Submit Prompt
        </button>
      </div>
    {/if}

  <!-- ── STAGE 3: HUNT & FRAME ────────────────────────────────────────────── -->
  {:else if stage === "hunt"}
    {#if spotSubmitted}
      <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-4">
        <div class="w-12 h-12 rounded-2xl bg-teal-500/20 text-teal-400 flex items-center justify-center">
          <Icon name="check" size={28} />
        </div>
        <div>
          <p class="eyebrow text-teal-400 mb-1">Location Locked In</p>
          <p class="text-lg font-extrabold">{selectedSpot?.placeLabel ?? "Location locked"}</p>
          {#if assignedPromptText}
            <p class="text-xs text-app-muted mt-1">Prompt: “{assignedPromptText}”</p>
          {/if}
        </div>
        <p class="text-sm text-app-muted">{huntDoneCount}/{huntTotalCount} locked in</p>
      </div>
    {:else}
      <!-- Assigned prompt card -->
      <div class="panel px-3.5 py-2.5 shrink-0 border-l-4 border-l-teal-400">
        <p class="text-[11px] uppercase tracking-wider font-bold text-teal-400">Find a Street View For</p>
        <p class="text-sm font-black leading-snug" data-testid="sm-assigned-prompt">
          “{assignedPromptText || "Explore the world and pick a spot"}”
        </p>
      </div>

      <!-- Search bar + view toggle -->
      <div class="flex flex-col gap-2 shrink-0 relative z-20">
        <div class="flex items-center gap-2">
          <input
            type="search"
            bind:value={searchQuery}
            on:input={onSearchInput}
            data-testid="sm-search-input"
            placeholder={mapillaryToken ? "Search any city, street, or landmark…" : "Search destinations…"}
            class="field flex-1 text-sm !py-2"
          />
          <button
            type="button"
            data-testid="sm-random-spot"
            class="btn btn-secondary btn-sm shrink-0"
            title="Jump to a random spot"
            on:click={pickRandomSpot}
          >
            Random
          </button>
        </div>

        {#if searchBusy && huntSubView === "map"}
          <div class="panel px-3 py-2 text-xs text-app-muted flex items-center gap-2">
            <span class="spinner !w-3.5 !h-3.5"></span>
            <span>Searching places…</span>
          </div>
        {:else if searchResults.length > 0 && huntSubView === "map"}
          <div class="panel p-1.5 max-h-44 overflow-y-auto flex flex-col gap-1 shadow-xl">
            {#each searchResults as res}
              <button
                type="button"
                data-testid="sm-search-result"
                class="w-full text-left px-3 py-2 rounded-lg bg-app-surface hover:bg-teal-500/15 active:bg-teal-500/25 transition-colors"
                on:click={() => selectSearchResult(res)}
              >
                <div class="text-xs font-bold truncate">{res.label}</div>
                {#if res.sublabel}
                  <div class="text-[11px] text-app-muted truncate">{res.sublabel}</div>
                {/if}
              </button>
            {/each}
          </div>
        {/if}

        <!-- Sub-view tabs (Map vs Street View) -->
        <div class="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            data-testid="sm-tab-map"
            class="py-2 rounded-xl text-xs font-extrabold border transition-colors"
            class:bg-teal-500={huntSubView === "map"}
            class:text-slate-950={huntSubView === "map"}
            class:border-teal-400={huntSubView === "map"}
            class:bg-app-surface={huntSubView !== "map"}
            class:border-app={huntSubView !== "map"}
            on:click={() => {
              huntSubView = "map";
              requestAnimationFrame(() => mapRef?.resize());
            }}
          >
            2D World Map
          </button>
          <button
            type="button"
            data-testid="sm-tab-street"
            class="py-2 rounded-xl text-xs font-extrabold border transition-colors"
            class:bg-teal-500={huntSubView === "street"}
            class:text-slate-950={huntSubView === "street"}
            class:border-teal-400={huntSubView === "street"}
            class:bg-app-surface={huntSubView !== "street"}
            class:border-app={huntSubView !== "street"}
            disabled={!selectedSpot}
            on:click={() => {
              if (selectedSpot) huntSubView = "street";
            }}
          >
            Street View {selectedSpot ? "✓" : ""}
          </button>
        </div>
      </div>

      <!-- Main interactive viewport (Map or Street View) -->
      <div class="relative flex-1 min-h-[260px] rounded-xl overflow-hidden border border-app">
        <div class="absolute inset-0" class:hidden={huntSubView !== "map"}>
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
          {#if mapillaryToken}
            <div class="absolute top-2 left-2 px-2.5 py-1 rounded-full bg-black/70 text-emerald-300 text-[11px] font-bold pointer-events-none">
              Tap green roads for Street View
            </div>
          {:else}
            <div class="absolute top-2 left-2 px-2.5 py-1 rounded-full bg-black/70 text-amber-300 text-[11px] font-bold pointer-events-none">
              Tap a pin or search
            </div>
          {/if}
        </div>

        {#if huntSubView === "street"}
          <div class="absolute inset-0">
            <StreetMatchViewer
              spot={selectedSpot}
              {mapillaryToken}
              {stockLocations}
              interactive={true}
              on:viewchange={handleViewerChange}
            />
          </div>
        {/if}

        {#if searchingSpot}
          <div class="absolute inset-0 bg-black/50 flex items-center justify-center pointer-events-none">
            <div class="px-3.5 py-2 rounded-full bg-black/80 text-white text-xs font-bold flex items-center gap-2">
              <span class="spinner !w-4 !h-4"></span>
              <span>Finding street view…</span>
            </div>
          </div>
        {/if}
      </div>

      {#if spotLookupHint}
        <p class="text-xs text-amber-400 font-semibold text-center shrink-0">{spotLookupHint}</p>
      {/if}
      {#if spotError}
        <p class="form-error shrink-0">{spotError}</p>
      {/if}

      <!-- Bottom lock-in bar -->
      <div class="flex items-center justify-between gap-2 shrink-0 pt-0.5">
        <div class="min-w-0 flex-1">
          {#if selectedSpot}
            <p class="text-[11px] text-app-muted uppercase font-bold tracking-wider">Selected Spot</p>
            <p class="text-xs font-extrabold truncate" data-testid="sm-selected-label">
              {selectedSpot.placeLabel}
            </p>
          {:else}
            <p class="text-xs text-app-muted">Pick a spot or tap Random</p>
          {/if}
        </div>
        <button
          type="button"
          data-testid="sm-lock-spot"
          class="btn btn-primary shrink-0"
          disabled={!selectedSpot}
          on:click={lockInSpot}
        >
          Lock In Spot
        </button>
      </div>
    {/if}

  <!-- ── STAGE 4A: TV FLY-IN ──────────────────────────────────────────────── -->
  {:else if stage === "fly_in"}
    <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-3">
      <Icon name="compass" size={44} />
      <p class="eyebrow text-teal-400">Spot {currentSpotIndex + 1} of {currentSpotCount}</p>
      <h2 class="text-2xl font-black">{tvConnected ? "Eyes on the TV" : "Flying to spot…"}</h2>
      <p class="text-sm text-app-muted">Zooming in…</p>
    </div>

  <!-- ── STAGE 4B: GUESSING ───────────────────────────────────────────────── -->
  {:else if stage === "guess"}
    {#if isPicker}
      <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-3">
        <Icon name="mark-street-match" size={44} />
        <p class="eyebrow text-teal-400">Spot {currentSpotIndex + 1} of {currentSpotCount}</p>
        <h2 class="text-xl font-black">That’s your spot!</h2>
        {#if currentSpot}
          <p class="text-sm font-bold text-teal-300">{currentSpot.placeLabel}</p>
        {/if}
        <p class="text-sm text-app-muted">
          Everyone is guessing… ({guessedCount}/{totalGuessers})
        </p>
      </div>
    {:else if myGuessPromptId}
      <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-3">
        <div class="w-12 h-12 rounded-2xl bg-teal-500/20 text-teal-400 flex items-center justify-center">
          <Icon name="check" size={28} />
        </div>
        <p class="eyebrow text-teal-400">Guess Locked In</p>
        <p class="text-base font-extrabold">
          “{promptChoices.find((p) => p.promptId === myGuessPromptId)?.text ?? ""}”
        </p>
        <p class="text-sm text-app-muted">{guessedCount}/{totalGuessers} guessed</p>
      </div>
    {:else}
      <div class="flex flex-col gap-2.5 flex-1 min-h-0">
        <div class="panel px-4 py-3 shrink-0">
          <p class="eyebrow text-teal-400">Spot {currentSpotIndex + 1} of {currentSpotCount}</p>
          <h2 class="text-base font-black leading-snug">Match the prompt</h2>
          {#if currentSpot}
            <p class="text-xs text-app-muted mt-0.5 truncate">{currentSpot.placeLabel}</p>
          {/if}
        </div>

        {#if guessError}
          <p class="form-error shrink-0">{guessError}</p>
        {/if}

        <div class="flex-1 overflow-y-auto flex flex-col gap-2 pb-2">
          {#each promptChoices as choice (choice.promptId)}
            {@const priorSpots = previousPicks[choice.promptId]}
            <button
              type="button"
              data-testid="sm-guess-option"
              class="panel w-full text-left px-4 py-3.5 border border-app active:scale-[0.99] transition-transform flex flex-col gap-1"
              on:click={() => submitGuess(choice.promptId)}
            >
              <span class="text-sm font-extrabold leading-snug">“{choice.text}”</span>
              {#if priorSpots && priorSpots.length > 0}
                <span class="text-[11px] font-semibold text-amber-400">
                  Also picked on Spot #{priorSpots.join(", #")}
                </span>
              {/if}
            </button>
          {/each}
        </div>
      </div>
    {/if}

  <!-- ── STAGE 5A: REVEAL ─────────────────────────────────────────────────── -->
  {:else if stage === "reveal" && activeReveal}
    <div class="panel p-5 flex-1 flex flex-col justify-center gap-4 text-center">
      {#if tvConnected}
        <div class="flex justify-center"><Icon name="tv" size={36} /></div>
        <p class="eyebrow text-teal-400">Eyes on the TV · Reveal {revealIndex + 1}/{revealCount}</p>
      {:else}
        <p class="eyebrow text-teal-400">Reveal {revealIndex + 1} of {revealCount}</p>
        <div>
          <p class="text-xs text-app-muted uppercase font-bold tracking-wider">Location</p>
          <p class="text-lg font-black">{activeReveal.spot.placeLabel}</p>
        </div>
        <div class="rounded-xl bg-teal-500/15 border border-teal-400/40 p-3.5">
          <p class="text-[11px] text-teal-300 uppercase font-bold tracking-wider mb-1">True Prompt</p>
          <p class="text-base font-black leading-snug">“{activeReveal.promptText}”</p>
          <p class="text-xs text-app-muted mt-1.5">
            Written by <strong class="text-app-text">{activeReveal.authorName}</strong> • Found by
            <strong class="text-app-text">{activeReveal.pickerName}</strong>
          </p>
        </div>
      {/if}

      {#if myRevealIsPicker}
        <p class="text-lg font-black text-teal-300">
          {activeReveal.pickerPoints > 0
            ? `Your spot! +${activeReveal.pickerPoints} pts`
            : "Your spot · 0 matches"}
        </p>
        {#if activeReveal.pickerPoints > 0}
          <p class="text-xs text-app-muted">{activeReveal.correctGuessers.length} matched it</p>
        {/if}
      {:else if myRevealHit}
        <p class="text-xl font-black text-emerald-400">Hit! +{myRevealHit.points} pts</p>
      {:else}
        <p class="text-base font-bold text-app-muted">Miss · +0 pts</p>
      {/if}
    </div>

  <!-- ── STAGE 5B: ROUND SUMMARY ──────────────────────────────────────────── -->
  {:else if stage === "summary"}
    <div class="panel p-5 flex-1 flex flex-col gap-4 overflow-y-auto" class:justify-center={tvConnected}>
      <div class="text-center space-y-2">
        <p class="eyebrow text-teal-400">Round Complete</p>
        <h2 class="text-2xl font-black">
          {isPractice ? "Practice complete" : `+${myRoundPoints} pts this round`}
        </h2>
        {#if tvConnected}
          <p class="text-xs text-app-muted">Full standings on TV</p>
        {/if}
      </div>
      {#if !tvConnected}
        <StandingsList
          players={[...state.players.values()]}
          meId={me?.id}
        />
      {/if}
    </div>

  <!-- ── SKIPPED ──────────────────────────────────────────────────────────── -->
  {:else if stage === "skipped"}
    <div class="panel p-6 flex-1 flex flex-col items-center justify-center text-center gap-3">
      <p class="text-lg font-black">Round Skipped</p>
      <p class="text-sm text-app-muted">{skippedReason}</p>
    </div>
  {/if}
</div>
