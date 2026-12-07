<script lang="ts">
  import { onDestroy, onMount, createEventDispatcher } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel, DEFAULT_PLAYER_STATE } from "../../../../shared/types";
  import { getServerHttpBaseUrl } from "../../../../shared/colyseusClient";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  const dispatch = createEventDispatcher<{
    musictrackchange: { trackId: "celebration" | null };
  }>();

  export let room: Room;
  export let state: RoomState;

  type SubPhase =
    | "waiting"
    | "headline_submission"
    | "assignment_reveal"
    | "script_voice_submission"
    | "gif_selection"
    | "logo_creation"
    | "buffering"
    | "presentation"
    | "voting"
    | "results";

  interface Unsubscribe {
    (): void;
  }

  interface MediaEntry {
    provider: string;
    providerAssetId: string;
    label: string;
    previewUrl: string;
    playbackUrl: string;
    fallbackImageUrl: string;
    mimeType: string;
    width?: number;
    height?: number;
    durationMs?: number;
  }

  interface PresentationPreparePayload {
    index: number;
    total: number;
    upNext: {
      playerId: string;
      playerName: string;
      assignedHeadline: string;
    };
    durationMs: number;
    serverTimestamp: number;
  }

  interface PresentationEntryPayload {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    script: string;
    voicePresetId: string;
    voiceLabel: string;
    selectedMedia: MediaEntry;
    logoDesign: string;
    estimatedSpeechMs: number;
    artifactJobId: string | null;
    artifactReady: boolean;
    captionsOnly: boolean;
  }

  interface VotingEntry {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    selectedMedia: MediaEntry;
  }

  interface ResultEntry {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    script: string;
    voicePresetId: string;
    voiceLabel: string;
    selectedMedia: MediaEntry;
    logoDesign?: string;
    estimatedSpeechMs: number;
    voteCount: number;
    isWinner: boolean;
  }

  function buildLogoPlayer(logoDesign: string, name: string): PlayerState {
    return {
      ...DEFAULT_PLAYER_STATE,
      id: `news-logo-${name}`,
      name,
      isConnected: true,
      iconDesign: logoDesign,
    };
  }

  const FALLBACK_MEDIA: MediaEntry = {
    provider: "gamma_builtin",
    providerAssetId: "news-broadcast-default-frame",
    label: "Technical Difficulties",
    previewUrl: "/news-broadcast-default-frame.svg",
    playbackUrl: "",
    fallbackImageUrl: "/news-broadcast-default-frame.svg",
    mimeType: "image/svg+xml",
    width: 1280,
    height: 720,
  };

  // §8.3: server URL resolution is async (native Preferences / web fallback);
  // resolve in onMount before any TTS audio playback.
  let SERVER_HTTP_BASE_URL = "";

  let subPhase: SubPhase = "waiting";
  let roundSkipped = false;
  let skipReason = "";

  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let presentationAudio: HTMLAudioElement | null = null;
  let presentationAudioJobId = "";
  let unsubs: Unsubscribe[] = [];

  let submittedCount = 0;
  // Who has turned in this stage (sent with each progress count), so a
  // headline tile can say "Turned in" rather than everyone "Writing".
  let submittedIds = new Set<string>();
  let totalPlayers = 0;
  let bufferingTargetReadyCount = 0;

  let prepareState: PresentationPreparePayload | null = null;
  let currentPresentation:
    | {
        index: number;
        total: number;
        entry: PresentationEntryPayload;
      }
    | null = null;

  let votingEntries: VotingEntry[] = [];
  let votesIn = 0;
  let totalVoters = 0;

  let results:
    | {
        winner: string | null;
        winners?: string[];
        scores: Record<string, number>;
        entries: ResultEntry[];
        presentationOrder: string[];
        totalVotes: number;
        participationPoints: number;
      }
    | null = null;

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function startTimer(serverTimestamp: number, durationMs: number) {
    const endTime = serverTimestamp + durationMs;
    clearTimer();

    const tick = () => {
      timeLeft = Math.max(0, (endTime - Date.now()) / 1000);
    };

    tick();
    timerInterval = setInterval(tick, 100);
  }

  function buildPresentationAudioUrl(jobId: string): string {
    return `${SERVER_HTTP_BASE_URL}/api/tts/audio/${encodeURIComponent(jobId)}`;
  }

  function stopPresentationAudio() {
    presentationAudioJobId = "";
    if (!presentationAudio) return;

    presentationAudio.pause();
    presentationAudio.currentTime = 0;
    presentationAudio.removeAttribute("src");
    presentationAudio.load();
    presentationAudio = null;
  }

  /**
   * @param offsetMs  GX-02: a TV that (re)joined mid-segment resumes the
   *                  read-out where the room is instead of from the start.
   */
  function playPresentationAudio(entry: PresentationEntryPayload, offsetMs = 0) {
    if (entry.captionsOnly || !entry.artifactReady || !entry.artifactJobId) {
      stopPresentationAudio();
      return;
    }

    if (presentationAudio && presentationAudioJobId === entry.artifactJobId) {
      presentationAudio.currentTime = offsetMs / 1000;
      presentationAudio.play().catch(() => {});
      return;
    }

    stopPresentationAudio();

    presentationAudioJobId = entry.artifactJobId;
    const audio = new Audio(buildPresentationAudioUrl(entry.artifactJobId));
    presentationAudio = audio;
    audio.preload = "auto";
    if (offsetMs > 0) {
      audio.addEventListener("loadedmetadata", () => {
        const offsetSecs = offsetMs / 1000;
        if (!Number.isFinite(audio.duration) || offsetSecs < audio.duration) {
          audio.currentTime = offsetSecs;
        } else {
          audio.pause();
        }
      }, { once: true });
    }
    audio.autoplay = true;
    audio.play().catch(() => {});
  }

  function resetRoundState() {
    stopPresentationAudio();
    roundSkipped = false;
    skipReason = "";
    submittedCount = 0;
    submittedIds = new Set();
    totalPlayers = 0;
    bufferingTargetReadyCount = 0;
    prepareState = null;
    currentPresentation = null;
    votingEntries = [];
    votesIn = 0;
    totalVoters = 0;
    results = null;
  }

  function isVideoMedia(media: MediaEntry | null | undefined): boolean {
    return (media?.mimeType ?? "").startsWith("video/");
  }

  function getMediaUrl(media: MediaEntry | null | undefined): string {
    const resolved = media ?? FALLBACK_MEDIA;
    if (isVideoMedia(resolved)) {
      return resolved.playbackUrl || resolved.previewUrl || resolved.fallbackImageUrl || FALLBACK_MEDIA.previewUrl;
    }
    return resolved.fallbackImageUrl || resolved.previewUrl || resolved.playbackUrl || FALLBACK_MEDIA.previewUrl;
  }

  function getPlayerName(playerId: string | null | undefined): string {
    if (!playerId) return "No winner";
    return state.players.get(playerId)?.name ?? playerId;
  }

  function onHeadlineSubmissionStart(data: { durationMs: number; serverTimestamp: number; totalPlayers: number }) {
    resetRoundState();
    subPhase = "headline_submission";
    totalPlayers = data.totalPlayers;
    submittedCount = 0;
    submittedIds = new Set();
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onHeadlineSubmissionUpdate(data: { submitted: number; total: number; submittedIds?: string[] }) {
    submittedCount = data.submitted;
    if (Array.isArray(data.submittedIds)) submittedIds = new Set(data.submittedIds);
    totalPlayers = data.total;
  }

  function onHeadlineAssignmentReveal(data: { durationMs: number; serverTimestamp: number }) {
    stopPresentationAudio();
    subPhase = "assignment_reveal";
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onScriptVoiceSubmissionStart(data: { durationMs: number; serverTimestamp: number; totalPlayers: number }) {
    stopPresentationAudio();
    subPhase = "script_voice_submission";
    submittedCount = 0;
    submittedIds = new Set();
    totalPlayers = data.totalPlayers;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onScriptVoiceUpdate(data: { submitted: number; total: number; submittedIds?: string[] }) {
    submittedCount = data.submitted;
    if (Array.isArray(data.submittedIds)) submittedIds = new Set(data.submittedIds);
    totalPlayers = data.total;
  }

  function onGifSelectionStart(data: { durationMs: number; serverTimestamp: number; totalPlayers: number }) {
    stopPresentationAudio();
    subPhase = "gif_selection";
    submittedCount = 0;
    submittedIds = new Set();
    totalPlayers = data.totalPlayers;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onGifSelectUpdate(data: { selected: number; total: number; submittedIds?: string[] }) {
    submittedCount = data.selected;
    if (Array.isArray(data.submittedIds)) submittedIds = new Set(data.submittedIds);
    totalPlayers = data.total;
  }

  function onLogoCreationStart(data: { durationMs: number; serverTimestamp: number; totalPlayers: number }) {
    stopPresentationAudio();
    subPhase = "logo_creation";
    submittedCount = 0;
    submittedIds = new Set();
    totalPlayers = data.totalPlayers;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onLogoSubmitUpdate(data: { submitted: number; total: number; submittedIds?: string[] }) {
    submittedCount = data.submitted;
    if (Array.isArray(data.submittedIds)) submittedIds = new Set(data.submittedIds);
    totalPlayers = data.total;
  }

  function onBroadcastBufferingStart(data: { durationMs: number; serverTimestamp: number; targetReadyCount: number }) {
    stopPresentationAudio();
    subPhase = "buffering";
    bufferingTargetReadyCount = data.targetReadyCount;
    prepareState = null;
    currentPresentation = null;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onPresentationPrepare(data: PresentationPreparePayload) {
    stopPresentationAudio();
    subPhase = "presentation";
    prepareState = data;
    currentPresentation = null;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onPresentationStart(data: {
    index: number;
    total: number;
    entry: PresentationEntryPayload;
    durationMs: number;
    serverTimestamp: number;
    /** Set on a resync snapshot: time already elapsed in this segment. */
    elapsedMs?: number;
  }) {
    subPhase = "presentation";
    prepareState = null;
    currentPresentation = {
      index: data.index,
      total: data.total,
      entry: data.entry,
    };
    startTimer(data.serverTimestamp, data.durationMs);
    playPresentationAudio(data.entry, data.elapsedMs ?? 0);
  }

  function onPresentationEnd() {
    stopPresentationAudio();
    clearTimer();
  }

  function onVotingStart(data: {
    durationMs: number;
    serverTimestamp: number;
    totalVoters: number;
    entries: VotingEntry[];
  }) {
    stopPresentationAudio();
    subPhase = "voting";
    votingEntries = data.entries ?? [];
    votesIn = 0;
    totalVoters = data.totalVoters;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onRoundResult(data: {
    winner: string | null;
    scores: Record<string, number>;
    entries: ResultEntry[];
    presentationOrder: string[];
    totalVotes: number;
    participationPoints: number;
  }) {
    stopPresentationAudio();
    subPhase = "results";
    results = data;
    clearTimer();
  }

  function onRoundSkipped(data: { reason: string }) {
    stopPresentationAudio();
    roundSkipped = true;
    skipReason = data.reason;
    clearTimer();
  }

  onMount(() => {
    // §8.3: resolve the HTTP base URL for TTS audio playback (async now).
    void getServerHttpBaseUrl().then((url) => {
      SERVER_HTTP_BASE_URL = url;
    });

    unsubs = [
      room.onMessage("headline_submission_start", onHeadlineSubmissionStart),
      room.onMessage("headline_submission_update", onHeadlineSubmissionUpdate),
      room.onMessage("headline_assignment_reveal", onHeadlineAssignmentReveal),
      room.onMessage("script_voice_submission_start", onScriptVoiceSubmissionStart),
      room.onMessage("script_voice_update", onScriptVoiceUpdate),
      room.onMessage("gif_selection_start", onGifSelectionStart),
      room.onMessage("gif_select_update", onGifSelectUpdate),
      room.onMessage("logo_creation_start", onLogoCreationStart),
      room.onMessage("logo_submit_update", onLogoSubmitUpdate),
      room.onMessage("broadcast_buffering_start", onBroadcastBufferingStart),
      room.onMessage("presentation_prepare", onPresentationPrepare),
      room.onMessage("presentation_start", onPresentationStart),
      room.onMessage("presentation_end", onPresentationEnd),
      room.onMessage("voting_start", onVotingStart),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    stopPresentationAudio();
    clearTimer();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: if (state.phase !== "in_round") {
    stopPresentationAudio();
  }

  $: leaderboard = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: winningEntries = results?.entries.filter((entry) => entry.isWinner) ?? [];
  $: headlinePlayers = [...state.players.values()];
  $: tilesCompact = headlinePlayers.length > 6;

  // A TV can't scroll, so lists fill the space they're given and end in
  // "+N more"; row heights here match the markup (row + gap).
  const LB_ROW_H = 42;
  let lbListH = 0;
  $: lbFits = lbListH > 0 ? Math.max(1, Math.floor((lbListH + 6) / LB_ROW_H)) : leaderboard.length;
  $: lbShown = leaderboard.length > lbFits ? leaderboard.slice(0, Math.max(1, lbFits - 1)) : leaderboard;
  $: lbHidden = leaderboard.length - lbShown.length;

  // Voting: at most two rows of cards, more columns as the room grows.
  $: voteCols = votingEntries.length <= 3 ? Math.max(1, votingEntries.length) : votingEntries.length <= 6 ? 3 : votingEntries.length <= 8 ? 4 : 6;
  $: voteCompact = votingEntries.length > 8;

  // Results: the winning segment beside a standings list.
  const RESULT_ROW_H = 46;
  let resultsListH = 0;
  $: resultEntries = results?.entries ?? [];
  $: featuredEntry = winningEntries[0] ?? null;
  $: resultFits = resultsListH > 0 ? Math.max(1, Math.floor((resultsListH + 6) / RESULT_ROW_H)) : resultEntries.length;
  $: resultShown = resultEntries.length > resultFits ? resultEntries.slice(0, Math.max(1, resultFits - 1)) : resultEntries;
  $: resultHidden = resultEntries.length - resultShown.length;

  let activeMusicTrack: "celebration" | null = null;

  $: {
    const nextMusicTrack = !roundSkipped && (
      subPhase === "waiting" ||
      subPhase === "headline_submission" ||
      subPhase === "assignment_reveal" ||
      subPhase === "script_voice_submission" ||
      subPhase === "gif_selection" ||
      subPhase === "logo_creation"
    )
      ? "celebration"
      : null;
    if (nextMusicTrack !== activeMusicTrack) {
      activeMusicTrack = nextMusicTrack;
      dispatch("musictrackchange", { trackId: nextMusicTrack });
    }
  }
</script>

<div class="flex-1 flex min-h-0" style="--game-accent: #dc2626; --game-accent-strong: #b91c1c;" data-testid="news-broadcast-tv">
    <div class="w-72 min-h-0 overflow-hidden border-r border-app bg-app-overlay px-4 pb-4 pt-6 flex flex-col gap-4 flex-shrink-0">
    <div>
      <p class="text-xs uppercase tracking-widest text-sky-300 font-semibold">Broadcast Desk</p>
      <p class="mt-1 text-sm text-app-secondary">{getRoundProgressLabel(state)}</p>
    </div>

    <div class="rounded-2xl border border-app bg-app-overlay p-4 space-y-2">
      <p class="text-xs uppercase tracking-widest text-app-secondary">Current phase</p>
      <p class="text-lg font-black text-app-primary">
        {#if subPhase === "headline_submission"}
          Headline collection
        {:else if subPhase === "assignment_reveal"}
          Story assignment
        {:else if subPhase === "script_voice_submission"}
          Script + Voice
        {:else if subPhase === "gif_selection"}
          GIF Selection
        {:else if subPhase === "logo_creation"}
          Logo Creation
        {:else if subPhase === "buffering"}
          Control room buffering
        {:else if subPhase === "presentation"}
          On air
        {:else if subPhase === "voting"}
          Audience vote
        {:else if subPhase === "results"}
          Results
        {:else}
          Getting ready
        {/if}
      </p>
      {#if timeLeft > 0}
        <p class="text-4xl font-black font-mono text-sky-200">{Math.ceil(timeLeft)}</p>
      {/if}
    </div>

    <div class="rounded-2xl border border-app bg-app-overlay p-4 space-y-3">
      <div class="flex items-center justify-between text-sm text-app-secondary">
        <span>Progress</span>
        <span class="font-black text-app-primary">{submittedCount} / {totalPlayers}</span>
      </div>
      <div class="h-3 overflow-hidden rounded-full bg-app-surface-dim">
        <div class="h-full bg-fuchsia-500 transition-all duration-500" style="width:{totalPlayers > 0 ? (submittedCount / totalPlayers) * 100 : 0}%"></div>
      </div>
    </div>

    <div class="flex min-h-0 flex-1 flex-col">
      <p class="mb-2 text-xs uppercase tracking-widest text-app-secondary">Leaderboard</p>
      <ul class="min-h-0 flex-1 space-y-1.5 overflow-hidden" bind:clientHeight={lbListH}>
        {#each lbShown as player, index (player.id)}
          <li class="flex h-9 items-center gap-2 rounded-xl bg-app-surface-alt px-2">
            <span class="w-5 text-xs font-mono text-app-muted">{index + 1}.</span>
            <PlayerIcon {player} size={20} />
            <span class="flex-1 truncate text-sm text-app-primary">{player.name}</span>
            <span class="text-sm font-bold text-app-primary">{player.score}</span>
          </li>
        {/each}
        {#if lbHidden > 0}
          <li class="flex h-9 items-center px-2 text-xs text-app-muted">+{lbHidden} more</li>
        {/if}
      </ul>
    </div>
  </div>

  <div class="flex-1 min-w-0 min-h-0 overflow-hidden flex flex-col items-center justify-center px-8 py-[4vh]">
    {#if roundSkipped}
      <div class="text-center space-y-4">
        <p class="text-7xl">🛑</p>
        <h2 class="text-5xl font-black text-yellow-300">Round Skipped</h2>
        <p class="text-xl text-app-secondary">{skipReason}</p>
      </div>

    {:else if subPhase === "waiting"}
      <div class="text-center space-y-6 max-w-4xl">
        <p class="text-lg uppercase tracking-[0.45em] text-sky-300/70">Gamma Newsroom</p>
        <h2 class="text-7xl font-black text-app-primary tracking-[0.08em]">NEWS BROADCAST</h2>
        <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">Players pitch absurd headlines, inherit someone else's story, build a fake newscast, then vote for the best on-air disaster.</p>
      </div>

    {:else if subPhase === "headline_submission"}
      <div class="w-full max-w-6xl space-y-[3vh]">
        <div class="flex items-start justify-between gap-8">
          <div class="space-y-[1.5vh] max-w-4xl">
            <p class="text-lg uppercase tracking-[0.45em] text-sky-300/70">Headline Collection</p>
            <h2 class="text-[clamp(2.25rem,7.5vh,3.75rem)] leading-tight font-black text-app-primary">Pitch tonight's ridiculous breaking news</h2>
            <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">Everyone writes a headline on their phone. The newsroom will shuffle them before the anchors go live.</p>
          </div>
          <div class="text-right shrink-0">
            <p class:animate-pulse={timeLeft < 10} class="min-w-[3ch] text-[clamp(3rem,10vh,4.5rem)] leading-none font-black font-mono text-app-primary">{Math.ceil(timeLeft)}</p>
            <p class="text-sm uppercase tracking-[0.3em] text-sky-200/60">seconds left</p>
          </div>
        </div>

        <div class="rounded-[32px] border border-sky-500/20 bg-sky-950/15 p-[3vh] space-y-[2vh]">
          <div class="flex items-center justify-between text-sky-100/85">
            <span class="text-sm uppercase tracking-[0.3em]">Headlines in</span>
            <span class="text-3xl font-black">{submittedCount} / {totalPlayers}</span>
          </div>
          <div class="h-4 overflow-hidden rounded-full bg-black/30">
            <div class="h-full bg-sky-400 transition-all duration-500" style="width:{totalPlayers > 0 ? (submittedCount / totalPlayers) * 100 : 0}%"></div>
          </div>
          <!-- Past six players the tiles go four across and compact (twelve ran
               under the music credit on a 720p TV). -->
          <div class="grid gap-[1.2vh] {tilesCompact ? 'grid-cols-4' : 'grid-cols-2 xl:grid-cols-3'}">
            {#each headlinePlayers as player (player.id)}
              {@const done = submittedIds.has(player.id)}
              <div class="flex min-w-0 items-center gap-3 rounded-2xl border bg-black/20 {tilesCompact ? 'px-3 py-2' : 'px-4 py-3'} {done ? 'border-green-400/40' : 'border-white/10'}">
                <PlayerIcon {player} size={tilesCompact ? 30 : 42} />
                <div class="min-w-0">
                  <p class="truncate font-black text-app-primary">{player.name}</p>
                  <p class="truncate text-xs uppercase tracking-[0.2em] {done ? 'text-green-300' : 'text-sky-100/55'}">{done ? "✓ Turned in" : "Writing"}</p>
                </div>
              </div>
            {/each}
          </div>
        </div>
      </div>

    {:else if subPhase === "assignment_reveal"}
      <div class="text-center space-y-6 max-w-5xl">
        <p class="text-7xl">🔀</p>
        <h2 class="text-5xl font-black text-violet-300">Headlines Reassigned</h2>
        <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">Nobody reads their own story. Each player just got somebody else's breaking headline on their phone.</p>
        <p class="text-lg text-violet-100/80">Next: pick a visual, choose a voice, and write the anchor script.</p>
      </div>

    {:else if subPhase === "script_voice_submission"}
      <div class="w-full max-w-6xl space-y-[3vh]">
        <div class="flex items-start justify-between gap-8">
          <div class="space-y-[1.5vh] max-w-4xl">
            <p class="text-lg uppercase tracking-[0.45em] text-fuchsia-300/70">Script + Voice</p>
            <h2 class="text-[clamp(2.25rem,7.5vh,3.75rem)] leading-tight font-black text-app-primary">Write the script and pick a voice</h2>
            <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">Players are writing their anchor script and choosing a voice preset. TTS processing starts as soon as they submit.</p>
          </div>
          <div class="text-right shrink-0">
            <p class:animate-pulse={timeLeft < 15} class="min-w-[3ch] text-[clamp(3rem,10vh,4.5rem)] leading-none font-black font-mono text-app-primary">{Math.ceil(timeLeft)}</p>
            <p class="text-sm uppercase tracking-[0.3em] text-fuchsia-200/60">seconds left</p>
          </div>
        </div>

        <div class="rounded-[32px] border border-fuchsia-500/20 bg-fuchsia-950/15 p-[3vh] space-y-[2vh]">
          <div class="flex items-center justify-between text-fuchsia-100/85">
            <span class="text-sm uppercase tracking-[0.3em]">Scripts submitted</span>
            <span class="text-3xl font-black">{submittedCount} / {totalPlayers}</span>
          </div>
          <div class="h-4 overflow-hidden rounded-full bg-black/30">
            <div class="h-full bg-fuchsia-400 transition-all duration-500" style="width:{totalPlayers > 0 ? (submittedCount / totalPlayers) * 100 : 0}%"></div>
          </div>
        </div>
      </div>

    {:else if subPhase === "gif_selection"}
      <div class="w-full max-w-6xl space-y-[3vh]">
        <div class="flex items-start justify-between gap-8">
          <div class="space-y-[1.5vh] max-w-4xl">
            <p class="text-lg uppercase tracking-[0.45em] text-sky-300/70">Select Visual</p>
            <h2 class="text-[clamp(2.25rem,7.5vh,3.75rem)] leading-tight font-black text-app-primary">Pick a GIF</h2>
            <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">Players are searching for and selecting the perfect visual for their broadcast segment.</p>
          </div>
          <div class="text-right shrink-0">
            <p class:animate-pulse={timeLeft < 15} class="min-w-[3ch] text-[clamp(3rem,10vh,4.5rem)] leading-none font-black font-mono text-app-primary">{Math.ceil(timeLeft)}</p>
            <p class="text-sm uppercase tracking-[0.3em] text-sky-200/60">seconds left</p>
          </div>
        </div>

        <div class="rounded-[32px] border border-sky-500/20 bg-sky-950/15 p-[3vh] space-y-[2vh]">
          <div class="flex items-center justify-between text-sky-100/85">
            <span class="text-sm uppercase tracking-[0.3em]">Visuals selected</span>
            <span class="text-3xl font-black">{submittedCount} / {totalPlayers}</span>
          </div>
          <div class="h-4 overflow-hidden rounded-full bg-black/30">
            <div class="h-full bg-sky-400 transition-all duration-500" style="width:{totalPlayers > 0 ? (submittedCount / totalPlayers) * 100 : 0}%"></div>
          </div>
        </div>
      </div>

    {:else if subPhase === "logo_creation"}
      <div class="w-full max-w-6xl space-y-[3vh]">
        <div class="flex items-start justify-between gap-8">
          <div class="space-y-[1.5vh] max-w-4xl">
            <p class="text-lg uppercase tracking-[0.45em] text-violet-300/70">Brand Your Broadcast</p>
            <h2 class="text-[clamp(2.25rem,7.5vh,3.75rem)] leading-tight font-black text-app-primary">Design a news company logo</h2>
            <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">Players are creating custom logos for their news broadcast segments.</p>
          </div>
          <div class="text-right shrink-0">
            <p class:animate-pulse={timeLeft < 15} class="min-w-[3ch] text-[clamp(3rem,10vh,4.5rem)] leading-none font-black font-mono text-app-primary">{Math.ceil(timeLeft)}</p>
            <p class="text-sm uppercase tracking-[0.3em] text-violet-200/60">seconds left</p>
          </div>
        </div>

        <div class="rounded-[32px] border border-violet-500/20 bg-violet-950/15 p-[3vh] space-y-[2vh]">
          <div class="flex items-center justify-between text-violet-100/85">
            <span class="text-sm uppercase tracking-[0.3em]">Logos submitted</span>
            <span class="text-3xl font-black">{submittedCount} / {totalPlayers}</span>
          </div>
          <div class="h-4 overflow-hidden rounded-full bg-black/30">
            <div class="h-full bg-violet-400 transition-all duration-500" style="width:{totalPlayers > 0 ? (submittedCount / totalPlayers) * 100 : 0}%"></div>
          </div>
        </div>
      </div>

    {:else if subPhase === "buffering"}
      <div class="text-center space-y-6 max-w-4xl">
        <p class="text-7xl">📡</p>
        <h2 class="text-5xl font-black text-cyan-300">Cueing the reel</h2>
        <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">The control room is lining up the first few segments before the show starts.</p>
        <p class="text-lg text-cyan-100/80">Target ready clips: {bufferingTargetReadyCount}</p>
      </div>

    {:else if subPhase === "presentation"}
      <div class="w-full max-w-7xl space-y-6">
        {#if prepareState}
          <div class="text-center space-y-5 max-w-5xl mx-auto">
            <p class="text-lg uppercase tracking-[0.45em] text-indigo-300/70">Up Next</p>
            <h2 class="text-[clamp(2.25rem,7.5vh,3.75rem)] leading-tight font-black text-app-primary">{prepareState.upNext.playerName}</h2>
            <p class="text-3xl text-indigo-100">{prepareState.upNext.assignedHeadline}</p>
            <p class="text-lg text-app-muted">Segment {prepareState.index + 1} of {prepareState.total}</p>
          </div>
        {/if}

        {#if currentPresentation}
          <div class="grid gap-8 xl:grid-cols-[1.3fr_0.7fr] items-start">
            <div class="overflow-hidden rounded-[36px] border border-app-strong bg-app-base shadow-2xl">
              {#if isVideoMedia(currentPresentation.entry.selectedMedia)}
                <video
                  class="h-[34rem] w-full object-cover"
                  src={getMediaUrl(currentPresentation.entry.selectedMedia)}
                  autoplay
                  muted
                  loop
                  playsinline
                ></video>
              {:else}
                <img
                  class="h-[34rem] w-full object-cover"
                  src={getMediaUrl(currentPresentation.entry.selectedMedia)}
                  alt={currentPresentation.entry.selectedMedia?.label ?? "News segment visual"}
                />
              {/if}
            </div>

            <div class="space-y-4">
              <div class="rounded-[32px] border border-indigo-500/20 bg-indigo-950/15 p-6 space-y-3">
                <div class="flex items-center justify-between gap-3 text-sm text-indigo-100/80">
                  <span class="uppercase tracking-[0.3em]">Now on air</span>
                  <span>{currentPresentation.index + 1} / {currentPresentation.total}</span>
                </div>
                <div class="flex items-center gap-4">
                  {#if currentPresentation.entry.logoDesign}
                    <div class="shrink-0">
                      <PlayerIcon player={buildLogoPlayer(currentPresentation.entry.logoDesign, `${currentPresentation.entry.playerName} logo`)} size={56} />
                    </div>
                  {/if}
                  <div>
                    <h2 class="text-4xl font-black text-app-primary">{currentPresentation.entry.playerName}</h2>
                    <p class="text-2xl font-semibold text-indigo-100">{currentPresentation.entry.assignedHeadline}</p>
                  </div>
                </div>
                <div class="flex flex-wrap gap-2 pt-1">
                  <span class="rounded-full border border-indigo-400/30 bg-indigo-950/30 px-3 py-1 text-xs font-semibold uppercase tracking-[0.2em] text-indigo-100">{currentPresentation.entry.voiceLabel}</span>
                  {#if currentPresentation.entry.captionsOnly}
                    <span class="rounded-full border border-amber-400/30 bg-amber-950/30 px-3 py-1 text-xs font-semibold uppercase tracking-[0.2em] text-amber-200">Captions only</span>
                  {/if}
                </div>
              </div>

              <div class="rounded-[32px] border border-app-strong bg-app-overlay p-6 space-y-3">
                <p class="text-xs uppercase tracking-[0.3em] text-app-muted">Caption script</p>
                <p class="text-2xl leading-relaxed text-app-primary">“{currentPresentation.entry.script}”</p>
              </div>

              <div class="rounded-[32px] border border-app-strong bg-app-overlay p-5 space-y-2 text-sm text-app-secondary">
                <div class="flex items-center justify-between">
                  <span>Visual label</span>
                  <span class="font-semibold text-app-primary">{currentPresentation.entry.selectedMedia.label}</span>
                </div>
                <div class="flex items-center justify-between">
                  <span>Estimated read time</span>
                  <span class="font-semibold text-app-primary">{Math.max(1, Math.round(currentPresentation.entry.estimatedSpeechMs / 1000))}s</span>
                </div>
                <div class="flex items-center justify-between">
                  <span>Screen timer</span>
                  <span class="font-semibold text-app-primary">{Math.ceil(timeLeft)}s</span>
                </div>
              </div>
            </div>
          </div>
        {/if}
      </div>

    {:else if subPhase === "voting"}
      <!-- At most two rows of cards, more columns as the room grows: twelve
           full cards in three columns ran four rows deep. -->
      <div class="w-full max-w-7xl space-y-[2.5vh]">
        <div class="flex items-start justify-between gap-8">
          <div class="space-y-[1vh] max-w-4xl">
            <p class="text-lg uppercase tracking-[0.45em] text-amber-300/70">Audience Vote</p>
            <h2 class="text-[clamp(2rem,6.5vh,3.75rem)] leading-tight font-black text-app-primary">Which segment wins the night?</h2>
            <p class="text-[clamp(1.125rem,3.3vh,1.5rem)] text-app-secondary">Vote on your phone for the funniest complete broadcast.</p>
          </div>
          <div class="text-right shrink-0">
            <p class:animate-pulse={timeLeft < 10} class="min-w-[3ch] text-[clamp(3rem,10vh,4.5rem)] leading-none font-black font-mono text-app-primary">{Math.ceil(timeLeft)}</p>
            <p class="text-sm uppercase tracking-[0.3em] text-amber-200/60">seconds left</p>
            <p class="mt-2 text-lg font-black text-amber-100">{votesIn} / {totalVoters} <span class="text-sm font-semibold uppercase tracking-[0.2em] text-amber-100/70">votes in</span></p>
          </div>
        </div>

        <div class="grid {voteCompact ? 'gap-3' : 'gap-5'}" style="grid-template-columns: repeat({voteCols}, minmax(0, 1fr));">
          {#each votingEntries as entry (entry.playerId)}
            <div class="min-w-0 overflow-hidden rounded-[24px] border border-app-strong bg-app-overlay">
              {#if isVideoMedia(entry.selectedMedia)}
                <video class="w-full object-cover {voteCompact ? 'h-[12vh]' : 'h-[18vh]'}" src={getMediaUrl(entry.selectedMedia)} autoplay muted loop playsinline></video>
              {:else}
                <img class="w-full object-cover {voteCompact ? 'h-[12vh]' : 'h-[18vh]'}" src={getMediaUrl(entry.selectedMedia)} alt={entry.selectedMedia.label} />
              {/if}
              <div class={voteCompact ? "space-y-1 px-3 py-2" : "space-y-1.5 px-4 py-3"}>
                <p class="truncate font-black text-app-primary {voteCompact ? 'text-base' : 'text-xl'}">{entry.playerName}</p>
                <p class="line-clamp-2 break-words font-semibold text-amber-100 {voteCompact ? 'text-xs' : 'text-base'}">{entry.assignedHeadline}</p>
              </div>
            </div>
          {/each}
        </div>
      </div>

    {:else if subPhase === "results"}
      <!-- The winning segment beside the standings (every segment already
           played in full on air). Each entry used to get a full card with
           its media and whole script, six rows deep for twelve players. -->
      <div class="flex min-h-0 w-full max-w-7xl flex-1 flex-col gap-[2.5vh]">
        <div class="flex-none space-y-[1vh]">
          <p class="text-lg uppercase tracking-[0.45em] text-emerald-300/70">Final Results</p>
          <h2 class="text-[clamp(2rem,6.5vh,3.75rem)] leading-tight font-black text-app-primary line-clamp-2">
            {#if winningEntries.length > 0}
              {winningEntries.map((entry) => entry.playerName).join(" & ")} won the broadcast
            {:else}
              No clear winner tonight
            {/if}
          </h2>
          <p class="text-[clamp(1rem,3vh,1.5rem)] text-app-secondary">{results?.totalVotes ?? 0} total vote{(results?.totalVotes ?? 0) === 1 ? "" : "s"} cast. Each submitted segment still earns +{results?.participationPoints ?? 0} participation points.</p>
        </div>

        <div class="grid min-h-0 flex-1 grid-rows-1 gap-[3vw] {featuredEntry ? 'grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]' : 'grid-cols-1'}">
          {#if featuredEntry}
            <div class="flex min-h-0 flex-col overflow-hidden rounded-[28px] border border-amber-400/40 bg-amber-950/15">
              <div class="min-h-0 flex-1 overflow-hidden bg-app-base">
                {#if isVideoMedia(featuredEntry.selectedMedia)}
                  <video class="h-full w-full object-cover" src={getMediaUrl(featuredEntry.selectedMedia)} autoplay muted loop playsinline></video>
                {:else}
                  <img class="h-full w-full object-cover" src={getMediaUrl(featuredEntry.selectedMedia)} alt={featuredEntry.selectedMedia.label} />
                {/if}
              </div>
              <div class="flex-none space-y-2 px-5 py-[2vh]">
                <div class="flex items-center gap-3">
                  {#if featuredEntry.logoDesign}
                    <PlayerIcon player={buildLogoPlayer(featuredEntry.logoDesign, `${featuredEntry.playerName} logo`)} size={34} />
                  {/if}
                  <h3 class="min-w-0 flex-1 truncate text-2xl font-black text-app-primary">{featuredEntry.playerName}</h3>
                  <p class="flex-none text-lg font-black text-app-primary">{featuredEntry.voteCount} 🗳️ <span class="text-emerald-300">+{results?.scores[featuredEntry.playerId] ?? 0}</span></p>
                </div>
                <p class="line-clamp-2 break-words text-lg font-semibold text-app-primary">{featuredEntry.assignedHeadline}</p>
                <p class="line-clamp-2 break-words text-sm leading-relaxed text-app-secondary">“{featuredEntry.script}”</p>
                <div class="flex flex-wrap gap-2 text-xs">
                  <span class="rounded-full border border-app bg-app-surface px-3 py-1 font-semibold uppercase tracking-[0.2em] text-app-secondary">{featuredEntry.voiceLabel}</span>
                  <span class="max-w-full truncate rounded-full border border-app bg-app-surface px-3 py-1 font-semibold uppercase tracking-[0.2em] text-app-secondary">{featuredEntry.selectedMedia.label}</span>
                </div>
              </div>
            </div>
          {/if}

          <ul class="min-h-0 space-y-1.5 overflow-hidden" bind:clientHeight={resultsListH}>
            {#each resultShown as entry, index (entry.playerId)}
              <li class="flex h-10 items-center gap-3 rounded-xl border px-3 {entry.isWinner ? 'border-amber-400/40 bg-amber-950/20' : 'border-app bg-app-overlay'}">
                <span class="w-7 flex-none font-mono text-sm text-app-faint">#{index + 1}</span>
                {#if entry.logoDesign}
                  <PlayerIcon player={buildLogoPlayer(entry.logoDesign, `${entry.playerName} logo`)} size={24} />
                {/if}
                <span class="max-w-[35%] flex-none truncate font-bold text-app-primary">{entry.playerName}</span>
                <span class="min-w-0 flex-1 truncate text-sm text-app-muted">{entry.assignedHeadline}</span>
                <span class="flex-none text-sm font-bold text-app-primary">{entry.voteCount} 🗳️</span>
                <span class="w-14 flex-none text-right text-sm font-semibold text-emerald-300">+{results?.scores[entry.playerId] ?? 0}</span>
              </li>
            {/each}
            {#if resultHidden > 0}
              <li class="flex h-10 items-center px-3 text-sm text-app-muted">+{resultHidden} more — full scores on everyone's phone</li>
            {/if}
          </ul>
        </div>
      </div>
    {/if}
  </div>
</div>
