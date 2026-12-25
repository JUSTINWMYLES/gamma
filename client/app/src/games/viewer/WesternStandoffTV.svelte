<script lang="ts">
  import { onDestroy, onMount, createEventDispatcher } from "svelte";
  import { tweened } from "svelte/motion";
  import { cubicOut } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import { installStandoffAudioUnlock, playFalseStartBuzz } from "../shared/westernStandoffFx";

  export let room: Room;
  export let state: RoomState;

  // The game's music plays between duels and goes silent from calibration
  // to the shot, so the whip-crack lands in a quiet room. (GameScreen
  // forwards this to App's music manager.)
  const dispatch = createEventDispatcher<{
    musictrackchange: { trackId: "le_grand_chase" | null };
  }>();

  type SubPhase = "waiting" | "preview" | "calibrating" | "countdown" | "foul" | "draw" | "result" | "between_rounds" | "skipped" | "champion";
  type Unsubscribe = () => void;

  interface StripPlayer { id: string; name: string; player: PlayerState | undefined }
  interface StripHeat {
    id: string;
    players: StripPlayer[];
    winnerId: string;
    bye: boolean;
    live: boolean;
    done: boolean;
  }
  interface StripColumn {
    label: string;
    heats: StripHeat[];
    /** Heats of this round not shown (the TV can't scroll). */
    hidden: number;
    future: boolean;
    current: boolean;
  }

  /** The TV can't scroll: heats shown per bracket column, then "+N". */
  const HEATS_SHOWN = 3;
  const STANDINGS_SHOWN = 8;
  const LEADERBOARD_SHOWN = 6;
  const LIVE_DUEL_MS = 12_000;
  /** Backers' stickers shown per duelist card, then "+N" (the TV can't scroll). */
  const CROWD_SHOWN = 6;
  /** Pause after a false start; a resync with much less than this doesn't buzz again. */
  const FALSE_START_PAUSE_MS = 3_000;
  const REASON_LABEL: Record<string, string> = {
    shot: "Clean shot",
    timeout: "Out of time — tiebreak",
    disconnect: "Rival left",
    foul: "Two false starts",
  };

  let subPhase: SubPhase = "waiting";
  let player1Id = "";
  let player2Id = "";
  let player1Name = "";
  let player2Name = "";
  let bracketRound = 0;
  let totalPlayers = 0;
  let totalRounds = 0;
  let readyCount = 0;
  let totalCount = 2;
  let readyIds: string[] = [];
  let countdownValue = 0;
  let steady = false;
  let timeRemaining = 0;
  let championId = "";
  let championName = "";
  let runnerUpId = "";
  let runnerUpName = "";
  let championBonus = 0;
  let resultWinnerId = "";
  let resultLoserId = "";
  let resultWinnerName = "";
  let resultLoserName = "";
  let resultReason = "";
  let reactionMs = 0;
  let lastWinnerName = "";
  let isPractice = false;
  let skipReason = "";
  let interRoundMessage = "";
  /** Bumped on each fresh draw: restarts the white flash and the DRAW! slam. */
  let drawKey = 0;
  let reducedMotion = false;
  let whipAudio: HTMLAudioElement | null = null;
  let removeAudioUnlock: (() => void) | null = null;
  // "Who wins?" — the crowd's live split, then who called it.
  let pickSide1: string[] = [];
  let pickSide2: string[] = [];
  let picksLocked = false;
  let pickBonus = 0;
  let picksSettled = false;
  let pickCorrectIds: string[] = [];
  // False starts.
  let strikes: Record<string, number> = {};
  let strikesToLose = 2;
  let steadyRestart = 0;
  let falseStartOffenders: string[] = [];
  let falseStartDouble = false;
  /** Bumped on each fresh false start: restarts the stamp and the card shake. */
  let falseStartKey = 0;
  let resultFoulIds: string[] = [];

  let countdownInterval: ReturnType<typeof setInterval> | null = null;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let drawEndsAt = 0;
  let unsubs: Unsubscribe[] = [];

  const reactionShown = tweened(0, { duration: 700, easing: cubicOut });

  function clearCountdown() {
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  }

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function clearAllTimers() {
    clearCountdown();
    clearTimer();
  }

  function handleBracketInit(data: { totalPlayers: number; totalRounds: number }) {
    clearAllTimers();
    subPhase = "waiting";
    totalPlayers = data.totalPlayers;
    totalRounds = data.totalRounds;
    bracketRound = 0;
    isPractice = false;
    skipReason = "";
    interRoundMessage = "";
  }

  function handlePreview(data: {
    player1Id: string;
    player1Name: string;
    player2Id: string;
    player2Name: string;
    bracketRound: number;
    isPractice: boolean;
  }) {
    clearAllTimers();
    subPhase = "preview";
    player1Id = data.player1Id;
    player2Id = data.player2Id;
    player1Name = data.player1Name;
    player2Name = data.player2Name;
    bracketRound = data.bracketRound;
    isPractice = data.isPractice;
    skipReason = "";
    interRoundMessage = "";
    resultWinnerId = "";
    resultLoserId = "";
    resultWinnerName = "";
    resultLoserName = "";
    resultReason = "";
    reactionMs = 0;
    readyIds = [];
    readyCount = 0;
    steady = false;
    pickSide1 = [];
    pickSide2 = [];
    picksLocked = false;
    pickBonus = 0;
    picksSettled = false;
    pickCorrectIds = [];
    strikes = {};
    steadyRestart = 0;
    falseStartOffenders = [];
    falseStartDouble = false;
    resultFoulIds = [];
  }

  function handlePicks(data: { side1?: string[]; side2?: string[]; locked?: boolean; bonus?: number }) {
    pickSide1 = Array.isArray(data.side1) ? data.side1.filter((id) => typeof id === "string") : [];
    pickSide2 = Array.isArray(data.side2) ? data.side2.filter((id) => typeof id === "string") : [];
    picksLocked = data.locked === true;
    pickBonus = data.bonus ?? 0;
  }

  function handleFalseStart(data: {
    offenderIds?: string[];
    double?: boolean;
    strikes?: Record<string, number>;
    strikesToLose?: number;
    restartInMs?: number;
  }) {
    clearAllTimers();
    subPhase = "foul";
    steady = false;
    falseStartOffenders = Array.isArray(data.offenderIds) ? data.offenderIds : [];
    falseStartDouble = data.double === true;
    strikes = { ...(data.strikes ?? {}) };
    if (data.strikesToLose) strikesToLose = data.strikesToLose;
    falseStartKey += 1;
    // A TV joining mid-pause shows it quietly.
    if ((data.restartInMs ?? 0) >= FALSE_START_PAUSE_MS - 500) playFalseStartBuzz();
  }

  function handleCalibrating() {
    clearAllTimers();
    subPhase = "calibrating";
    readyCount = 0;
    totalCount = 2;
    readyIds = [];
  }

  function handleReady(data: { readyCount: number; totalCount: number; readyPlayerId?: string; readyPlayerIds?: string[] }) {
    readyCount = data.readyCount;
    totalCount = data.totalCount;
    if (Array.isArray(data.readyPlayerIds)) {
      readyIds = data.readyPlayerIds.filter((id): id is string => typeof id === "string");
    } else if (data.readyPlayerId && !readyIds.includes(data.readyPlayerId)) {
      readyIds = [...readyIds, data.readyPlayerId];
    }
  }

  function handleCountdown(data: { seconds: number }) {
    clearAllTimers();
    subPhase = "countdown";
    steady = false;
    countdownValue = data.seconds;
    countdownInterval = setInterval(() => {
      countdownValue = Math.max(0, countdownValue - 1);
      if (countdownValue <= 0) {
        // Never show "DRAW" off the local clock — only the server calls it.
        steady = true;
        clearCountdown();
      }
    }, 1000);
  }

  function handleSteady(data: { restart?: number; strikes?: Record<string, number>; strikesToLose?: number } = {}) {
    clearCountdown();
    subPhase = "countdown";
    countdownValue = 0;
    steady = true;
    steadyRestart = data.restart ?? 0;
    if (data.strikes) strikes = { ...data.strikes };
    if (data.strikesToLose) strikesToLose = data.strikesToLose;
  }

  function handleDraw(data: { timeoutMs: number; strikes?: Record<string, number> }) {
    clearAllTimers();
    if (data.strikes) strikes = { ...data.strikes };
    subPhase = "draw";
    steady = false;
    drawEndsAt = Date.now() + data.timeoutMs;
    timeRemaining = data.timeoutMs / 1000;
    timerInterval = setInterval(() => {
      const remaining = Math.max(0, drawEndsAt - Date.now());
      timeRemaining = remaining / 1000;
      if (remaining <= 0) clearTimer();
    }, 100);
    // A TV joining mid-draw doesn't flash or crack — that moment has passed.
    if (data.timeoutMs >= LIVE_DUEL_MS - 1_000) {
      drawKey += 1;
      if (whipAudio) {
        whipAudio.currentTime = 0;
        whipAudio.play().catch(() => {});
      }
    }
  }

  function handleResult(data: {
    winnerId: string;
    loserId: string;
    winnerName: string;
    loserName: string;
    reason: string;
    reactionMs: number;
    isPractice?: boolean;
    foulIds?: string[];
    picks?: { settled?: boolean; correctIds?: string[]; bonus?: number };
  }) {
    clearAllTimers();
    subPhase = "result";
    resultFoulIds = Array.isArray(data.foulIds) ? data.foulIds : [];
    const verdict = data.picks;
    picksSettled = verdict?.settled === true;
    pickCorrectIds = verdict && Array.isArray(verdict.correctIds) ? verdict.correctIds : [];
    if (verdict && typeof verdict.bonus === "number") pickBonus = verdict.bonus;
    resultWinnerId = data.winnerId;
    resultLoserId = data.loserId;
    resultWinnerName = data.winnerName;
    resultLoserName = data.loserName;
    resultReason = data.reason;
    reactionMs = data.reactionMs;
    lastWinnerName = data.winnerName;
    if (typeof data.isPractice === "boolean") isPractice = data.isPractice;
    // The reaction time counts up from zero (instantly under reduced motion).
    void reactionShown.set(0, { duration: 0 });
    void reactionShown.set(data.reason === "shot" ? data.reactionMs : 0, { duration: reducedMotion ? 0 : 700 });
  }

  function handleRoundAdvance(data: { newRound: number; remainingPlayers: number }) {
    clearAllTimers();
    subPhase = "between_rounds";
    bracketRound = data.newRound;
    isPractice = false;
    skipReason = "";
    interRoundMessage = `${data.remainingPlayers} duelists still standing.`;
  }

  function handleRoundSkipped(data: { reason: string }) {
    clearAllTimers();
    subPhase = "skipped";
    skipReason = data.reason;
    interRoundMessage = "";
    isPractice = false;
  }

  function handleChampion(data: {
    championId: string;
    championName: string;
    runnerUpId?: string;
    runnerUpName: string;
    championBonus?: number;
  }) {
    clearAllTimers();
    subPhase = "champion";
    championId = data.championId;
    championName = data.championName;
    runnerUpId = data.runnerUpId ?? "";
    runnerUpName = data.runnerUpName;
    championBonus = data.championBonus ?? 0;
  }

  onMount(() => {
    try {
      reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      reducedMotion = false;
    }
    whipAudio = new Audio("/whip_crack.wav");
    whipAudio.preload = "auto";
    removeAudioUnlock = installStandoffAudioUnlock();

    unsubs = [
      room.onMessage("standoff_bracket_init", handleBracketInit),
      room.onMessage("standoff_match_preview", handlePreview),
      room.onMessage("standoff_calibrate_start", handleCalibrating),
      room.onMessage("standoff_ready", handleReady),
      room.onMessage("standoff_paces_countdown", handleCountdown),
      room.onMessage("standoff_steady", handleSteady),
      room.onMessage("standoff_picks", handlePicks),
      room.onMessage("standoff_false_start", handleFalseStart),
      room.onMessage("standoff_draw", handleDraw),
      room.onMessage("standoff_match_result", handleResult),
      room.onMessage("standoff_bracket_round_advance", handleRoundAdvance),
      room.onMessage("standoff_tournament_complete", handleChampion),
      room.onMessage("round_skipped", handleRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearAllTimers();
    for (const unsub of unsubs) unsub();
    unsubs = [];
    if (whipAudio) {
      whipAudio.pause();
      whipAudio = null;
    }
    removeAudioUnlock?.();
    removeAudioUnlock = null;
  });

  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: player1 = state.players.get(player1Id);
  $: player2 = state.players.get(player2Id);
  $: championPlayer = championId ? state.players.get(championId) : undefined;
  /** Counts down as duelists fall, not just at the next round. */
  $: stillStanding = [...state.players.values()].filter((p) => !p.isEliminated).length;
  $: isDuelStage = subPhase === "preview" || subPhase === "calibrating" || subPhase === "countdown" || subPhase === "foul" || subPhase === "draw" || subPhase === "result";
  /** Phones that can call this duel (everyone but the two duelists). */
  $: spectatorCount = [...state.players.values()].filter((p) => p.id !== player1Id && p.id !== player2Id).length;
  $: showCrowd = spectatorCount > 0 && isDuelStage;
  $: falseStartNames = falseStartOffenders.map((id) => state.players.get(id)?.name ?? "A duelist").join(" & ");
  $: offenderStrikes = falseStartOffenders.length === 1 ? strikes[falseStartOffenders[0] ?? ""] ?? 0 : 0;
  $: reasonLabel = resultReason === "foul" && resultFoulIds.length >= 2
    ? "False starts — tiebreak"
    : REASON_LABEL[resultReason] ?? resultReason;
  $: calledIt = pickCorrectIds
    .map((id) => state.players.get(id))
    .filter((player): player is PlayerState => !!player);
  $: showResult = subPhase === "result";
  $: p1Won = showResult && resultWinnerId === player1Id;
  $: p2Won = showResult && resultWinnerId === player2Id;
  $: p1Lost = showResult && resultLoserId === player1Id;
  $: p2Lost = showResult && resultLoserId === player2Id;
  $: roundTitle = isPractice
    ? "Practice duel"
    : bracketRound > 0
      ? totalRounds > 0 && bracketRound >= totalRounds
        ? "The final"
        : `Round ${bracketRound}${totalRounds > 0 ? ` of ${totalRounds}` : ""}`
      : "Bracket showdown";

  function columnLabel(index: number, total: number): string {
    if (index === total - 1) return "Final";
    if (index === total - 2 && total >= 3) return "Semis";
    return `Round ${index + 1}`;
  }

  /** Plain snapshot of `state.bracket` for the strip (schema arrays → arrays). */
  function buildStrip(roomState: RoomState, expectedRounds: number): StripColumn[] {
    const bracket = roomState.bracket;
    const rounds = bracket?.rounds ? [...bracket.rounds] : [];
    if (rounds.length === 0) return [];
    const total = Math.max(expectedRounds, rounds.length);
    const columns: StripColumn[] = [];
    for (let index = 0; index < total; index++) {
      const round = rounds[index];
      if (!round) {
        columns.push({ label: columnLabel(index, total), heats: [], hidden: 0, future: true, current: false });
        continue;
      }
      const heats: StripHeat[] = [...round.heats].map((heat) => {
        const ids = [...heat.playerIds].filter((id): id is string => !!id);
        const winnerId = [...heat.advancingIds].find((id) => !!id) ?? "";
        return {
          id: heat.id,
          players: ids.map((id) => {
            const player = roomState.players.get(id);
            return { id, name: player?.name ?? "Gone", player };
          }),
          winnerId,
          bye: ids.length === 1,
          live: heat.status === "in_progress",
          done: heat.status === "complete",
        };
      });
      // Keep the live (or next) heat in view; the rest collapse into "+N".
      let focus = heats.findIndex((heat) => heat.live);
      if (focus < 0) focus = heats.findIndex((heat) => !heat.done);
      if (focus < 0) focus = 0;
      const start = Math.max(0, Math.min(focus - 1, heats.length - HEATS_SHOWN));
      const shown = heats.slice(start, start + HEATS_SHOWN);
      columns.push({
        label: columnLabel(index, total),
        heats: shown,
        hidden: heats.length - shown.length,
        future: false,
        current: index === bracket.currentRound,
      });
    }
    return columns;
  }

  $: strip = buildStrip(state, totalRounds);

  let activeMusicTrack: "le_grand_chase" | null = null;

  $: {
    const nextMusicTrack = !skipReason && (
      subPhase === "waiting" ||
      subPhase === "preview" ||
      subPhase === "result" ||
      subPhase === "between_rounds" ||
      subPhase === "champion"
    )
      ? "le_grand_chase"
      : null;
    if (nextMusicTrack !== activeMusicTrack) {
      activeMusicTrack = nextMusicTrack;
      dispatch("musictrackchange", { trackId: nextMusicTrack });
    }
  }
</script>

<div class="ws-tv theme-dark western-standoff-theme" data-testid="western-standoff-tv" data-subphase={subPhase} style="--game-accent: #f59e0b; --game-accent-strong: #d97706;">
  {#if subPhase === "draw" && drawKey > 0 && !reducedMotion}
    {#key drawKey}
      <div class="ws-white-flash" aria-hidden="true" data-testid="standoff-tv-flash"></div>
    {/key}
  {/if}

  <header class="ws-tv-header">
    <div class="min-w-0">
      <p class="ws-tv-eyebrow">Western Standoff</p>
      <h1 class="ws-tv-title">{roundTitle}</h1>
    </div>
    <div class="ws-tv-stats">
      {#if totalPlayers > 0}
        <div class="ws-tv-stat"><span>Duelists</span><strong>{totalPlayers}</strong></div>
      {/if}
      {#if !isPractice && totalPlayers > 0}
        <div class="ws-tv-stat"><span>Still standing</span><strong>{stillStanding}</strong></div>
      {/if}
    </div>
  </header>

  <section class="ws-tv-stage">
    {#if subPhase === "waiting"}
      <div class="ws-tv-card ws-tv-center animate-rise-in">
        <IconTile name="mark-western-standoff" size="clamp(3.5rem, 11vh, 6rem)" />
        <h2 class="ws-tv-display">Awaiting duelists</h2>
        <p class="ws-tv-text">The bracket is set. The first duel is called in a moment.</p>
      </div>

    {:else if isDuelStage}
      <div class="ws-tv-duel">
        {#each [{ side: 1, id: player1Id, name: player1Name, player: player1, won: p1Won, lost: p1Lost, backers: pickSide1 }, { side: 2, id: player2Id, name: player2Name, player: player2, won: p2Won, lost: p2Lost, backers: pickSide2 }] as d (d.side)}
          {@const fouls = strikes[d.id] ?? 0}
          {@const fouledNow = subPhase === "foul" && falseStartOffenders.includes(d.id)}
          <div
            class="ws-tv-duelist"
            class:ws-tv-p2={d.side === 2}
            class:ws-tv-winner={d.won}
            class:ws-tv-loser={d.lost}
            class:ws-tv-fouled={fouledNow}
            data-testid="standoff-tv-duelist-{d.side}"
            data-outcome={d.won ? "win" : d.lost ? "lose" : ""}
          >
            {#if fouls > 0 && subPhase !== "result"}
              <span class="ws-tv-strike" data-testid="standoff-tv-strikes-{d.side}"><Icon name="flag" size="1em" /> False start ×{fouls}</span>
            {/if}
            {#if fouledNow}
              {#key falseStartKey}<span class="ws-tv-shake-ring" aria-hidden="true"></span>{/key}
            {/if}
            <div class="ws-tv-hat-wrap">
              <svg viewBox="-12 -8 24 12" class="ws-tv-hat" class:ws-tv-hat-fly={d.lost} aria-hidden="true">
                <ellipse cx="0" cy="1.5" rx="11" ry="2.4" class="brim" />
                <path d="M-5.5 1.5 Q-5.5 -7 0 -7 Q5.5 -7 5.5 1.5 Z" class="crown" />
                <rect x="-5.5" y="-1.2" width="11" height="1.8" class="band" />
              </svg>
            </div>
            <div class="ws-tv-icon">
              {#if d.player}<PlayerIcon player={d.player} size={96} />{/if}
              {#if (subPhase === "calibrating" || subPhase === "countdown") && readyIds.includes(d.id)}
                <span class="ws-tv-ready animate-pop-in" data-testid="standoff-tv-ready-{d.side}">
                  <IconTile name="check" size="clamp(2rem, 6vh, 3rem)" label="Locked in" />
                </span>
              {/if}
            </div>
            <p class="ws-tv-name">{d.name}</p>
            {#if showCrowd}
              <div
                class="ws-tv-crowd"
                class:is-called={showResult && picksSettled && d.won}
                class:is-missed={showResult && picksSettled && d.lost}
                data-testid="standoff-tv-crowd-{d.side}"
                data-count={d.backers.length}
              >
                <span class="ws-tv-crowd-count"><Icon name="vote" size="1em" /> {d.backers.length}</span>
                {#each d.backers.slice(0, CROWD_SHOWN) as backerId (backerId)}
                  {@const backer = state.players.get(backerId)}
                  {#if backer}<span class="ws-tv-sticker"><PlayerIcon player={backer} size={26} /></span>{/if}
                {/each}
                {#if d.backers.length > CROWD_SHOWN}<span class="ws-tv-crowd-more">+{d.backers.length - CROWD_SHOWN}</span>{/if}
              </div>
            {/if}
            {#if d.won}
              <svg viewBox="-10 -10 20 20" class="ws-tv-muzzle" aria-hidden="true">
                <path d="M0 -9 L2.6 -2.6 L9 0 L2.6 2.6 L0 9 L-1.6 2.6 L-6 0 L-1.6 -2.6 Z" />
              </svg>
            {/if}
          </div>
        {/each}

        <div class="ws-tv-mid" aria-live="polite">
          {#if subPhase === "preview"}
            <p class="ws-tv-eyebrow">{isPractice ? "Practice duel" : "Up next"}</p>
            <p class="ws-tv-vs">VS</p>
            <p class="ws-tv-text">Stand back-to-back, phones up.</p>
            {#if spectatorCount > 0}
              <span class="ws-tv-chip ws-tv-chip-gold ws-tv-chip-wrap" data-testid="standoff-tv-pick-call">
                <Icon name="vote" size="1.1em" /> Who wins? Pick on your phone{pickBonus > 0 ? ` · +${pickBonus}` : ""}
              </span>
            {/if}
          {:else if subPhase === "calibrating"}
            <Icon name="compass" size="clamp(2.5rem, 8vh, 4rem)" />
            <p class="ws-tv-eyebrow">Lock your direction</p>
            <p class="ws-tv-big">{readyCount}/{totalCount}</p>
            <p class="ws-tv-text">Back-to-back, facing away.</p>
            {#if spectatorCount > 0}<span class="ws-tv-chip"><Icon name="vote" size="1em" /> Picks lock at Steady…</span>{/if}
          {:else if subPhase === "countdown"}
            <p class="ws-tv-eyebrow">{steady ? (steadyRestart > 0 ? "Again… hold it" : "Hold it…") : "Take three paces"}</p>
            {#if steady}
              <p class="ws-tv-steady" data-testid="standoff-tv-steady">Steady…</p>
            {:else}
              {#key countdownValue}
                <p class="ws-tv-pace">{countdownValue}</p>
              {/key}
            {/if}
            {#if spectatorCount > 0}
              <span class="ws-tv-chip" data-testid="standoff-tv-picks-state" data-locked={picksLocked ? "true" : "false"}>
                <Icon name={picksLocked ? "lock" : "vote"} size="1em" /> {picksLocked ? "Picks locked" : "Picks lock at Steady…"}
              </span>
            {/if}
          {:else if subPhase === "foul"}
            {#key falseStartKey}
              <p class="ws-tv-foul" data-testid="standoff-tv-false-start" data-double={falseStartDouble ? "true" : "false"}>False start!</p>
            {/key}
            <p class="ws-tv-text">
              {#if falseStartDouble}
                Both turned before the draw. No strike.
              {:else}
                {falseStartNames} turned before the draw · strike {offenderStrikes} of {strikesToLose}
              {/if}
            </p>
            <p class="ws-tv-eyebrow">Face away · Steady… restarts</p>
          {:else if subPhase === "draw"}
            {#key drawKey}
              <p class="ws-tv-draw" data-testid="standoff-tv-draw">DRAW!</p>
            {/key}
            <p class="ws-tv-timer" class:ws-tv-timer-low={timeRemaining < 3}><Icon name="timer" size="1em" /> {Math.ceil(timeRemaining)}</p>
            <p class="ws-tv-text">Turn, aim, fire!</p>
          {:else if subPhase === "result"}
            <p class="ws-tv-eyebrow">{isPractice ? "Practice winner" : "Winner"}</p>
            <p class="ws-tv-winner-name animate-pop-in" data-testid="standoff-tv-winner">{resultWinnerName}</p>
            {#if resultReason === "shot" && reactionMs > 0}
              <p class="ws-tv-reaction"><Icon name="bolt" size="0.9em" /> {($reactionShown / 1000).toFixed(2)}s</p>
            {/if}
            <span class="ws-tv-chip">{reasonLabel}</span>
            {#if !isPractice}<p class="ws-tv-text">{resultLoserName} is out.</p>{/if}
            {#if picksSettled && spectatorCount > 0}
              <div class="ws-tv-called animate-pop-in" data-testid="standoff-tv-called-it" data-count={calledIt.length}>
                {#if calledIt.length > 0}
                  <span class="ws-tv-called-label"><Icon name="star" size="1em" /> Called it{pickBonus > 0 ? ` · +${pickBonus} each` : ""}</span>
                  {#each calledIt.slice(0, CROWD_SHOWN) as caller (caller.id)}
                    <span class="ws-tv-sticker"><PlayerIcon player={caller} size={26} /></span>
                  {/each}
                  {#if calledIt.length > CROWD_SHOWN}<span class="ws-tv-crowd-more">+{calledIt.length - CROWD_SHOWN}</span>{/if}
                {:else}
                  <span class="ws-tv-called-label"><Icon name="vote" size="1em" /> Nobody called it</span>
                {/if}
              </div>
            {/if}
          {/if}
        </div>
      </div>

    {:else if subPhase === "between_rounds"}
      <div class="ws-tv-card ws-tv-center animate-rise-in">
        <p class="ws-tv-eyebrow">Intermission</p>
        <h2 class="ws-tv-display">Round {bracketRound}{totalRounds > 0 && bracketRound >= totalRounds ? " · The final" : ""}</h2>
        <p class="ws-tv-text">{interRoundMessage}</p>
        {#if lastWinnerName}
          <span class="ws-tv-chip"><Icon name="bolt" size="1em" /> Last duel: {lastWinnerName}</span>
        {/if}
      </div>

    {:else if subPhase === "skipped"}
      <div class="ws-tv-card ws-tv-center">
        <p class="ws-tv-eyebrow">Town notice</p>
        <h2 class="ws-tv-display">Round skipped</h2>
        <p class="ws-tv-text">{skipReason}</p>
      </div>

    {:else if subPhase === "champion"}
      {#if !reducedMotion}<Confetti />{/if}
      <div class="ws-tv-champion" data-testid="standoff-tv-champion">
        <div class="ws-tv-champion-hero animate-pop-in">
          <IconTile name="crown" size="clamp(3rem, 9vh, 5rem)" />
          {#if championPlayer}<PlayerIcon player={championPlayer} size={104} />{/if}
          <div class="min-w-0 text-left">
            <p class="ws-tv-eyebrow">Champion · fastest draw in the territory</p>
            <h2 class="ws-tv-champion-name">{championName}</h2>
            <div class="ws-tv-champion-chips">
              {#if championBonus > 0}<span class="ws-tv-chip ws-tv-chip-gold">+{championBonus} champion bonus</span>{/if}
              {#if runnerUpName}<span class="ws-tv-chip"><Icon name="medal-2" size="1.1em" /> Runner-up: {runnerUpName}</span>{/if}
            </div>
          </div>
        </div>
        <div class="ws-tv-standings" class:two-col={sortedPlayers.length > 4}>
          {#each sortedPlayers.slice(0, STANDINGS_SHOWN) as player, index (player.id)}
            <div class="ws-tv-standing" class:is-champ={player.id === championId} class:is-runner={player.id === runnerUpId}>
              <span class="rank">{index + 1}</span>
              <PlayerIcon player={player} size={28} />
              <span class="name">{player.name}</span>
              <span class="score">{player.score}</span>
            </div>
          {/each}
        </div>
        {#if sortedPlayers.length > STANDINGS_SHOWN}
          <p class="ws-tv-more">+{sortedPlayers.length - STANDINGS_SHOWN} more — full standings on everyone's phone</p>
        {/if}
      </div>
    {/if}
  </section>

  {#if subPhase !== "champion"}
    <footer class="ws-tv-footer">
      <div class="ws-tv-panel">
        <p class="ws-tv-panel-title">Leaderboard</p>
        <div class="ws-tv-board">
          {#each sortedPlayers.slice(0, LEADERBOARD_SHOWN) as player, index (player.id)}
            <div class="ws-tv-board-row" class:is-out={player.isEliminated}>
              <span class="rank">{index + 1}</span>
              <PlayerIcon player={player} size={22} />
              <span class="name">{player.name}</span>
              <span class="score">{player.score}</span>
            </div>
          {/each}
        </div>
        {#if sortedPlayers.length > LEADERBOARD_SHOWN}
          <p class="ws-tv-more">+{sortedPlayers.length - LEADERBOARD_SHOWN} more</p>
        {/if}
      </div>

      <div class="ws-tv-panel ws-tv-bracket" data-testid="standoff-tv-bracket">
        <p class="ws-tv-panel-title">Bracket</p>
        {#if strip.length === 0}
          <p class="ws-tv-text">The draw is being made…</p>
        {:else}
          <div class="ws-tv-columns" style="grid-template-columns: repeat({strip.length}, minmax(0, 1fr));">
            {#each strip as column, columnIndex (columnIndex)}
              <div class="ws-tv-column" class:is-current={column.current} class:is-future={column.future}>
                <p class="ws-tv-column-label">{column.label}</p>
                {#if column.future}
                  <div class="ws-tv-heat is-future"><span class="name">To be decided</span></div>
                {/if}
                {#each column.heats as heat (heat.id)}
                  <div class="ws-tv-heat" class:is-live={heat.live} class:is-done={heat.done} data-testid="standoff-tv-heat">
                    {#each heat.players as entry (entry.id)}
                      <div class="ws-tv-heat-row" class:is-winner={heat.done && !heat.bye && entry.id === heat.winnerId} class:is-loser={heat.done && !heat.bye && !!heat.winnerId && entry.id !== heat.winnerId}>
                        {#if entry.player}<PlayerIcon player={entry.player} size={18} />{/if}
                        <span class="name">{entry.name}</span>
                        {#if heat.bye}
                          <span class="ws-tv-bye"><Icon name="pass" size="1em" /> Bye</span>
                        {:else if heat.done && entry.id === heat.winnerId}
                          <Icon name="check" size="1em" />
                        {/if}
                      </div>
                    {/each}
                  </div>
                {/each}
                {#if column.hidden > 0}<p class="ws-tv-more">+{column.hidden} more duel{column.hidden === 1 ? "" : "s"}</p>{/if}
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </footer>
  {/if}
</div>

<style>
  .ws-tv {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    flex-direction: column;
    gap: 1.6vh;
    overflow: hidden;
    padding: 2.6vh 3vw;
    color: #fff;
    background:
      radial-gradient(circle at 50% 0%, rgba(251, 191, 36, 0.2), transparent 40%),
      linear-gradient(180deg, #1c0f07 0%, #120904 55%, #09090b 100%);
  }

  .ws-tv-header { display: flex; flex: none; align-items: flex-end; justify-content: space-between; gap: 2vw; }
  .ws-tv-eyebrow {
    font-size: clamp(0.75rem, 1.9vh, 1rem);
    font-weight: 800;
    letter-spacing: 0.3em;
    text-transform: uppercase;
    color: #fcd34d;
  }
  .ws-tv-title {
    font-family: var(--font-display);
    font-weight: 400;
    font-size: clamp(2rem, 7vh, 3.6rem);
    line-height: 0.95;
    letter-spacing: 0.03em;
    color: #fff;
  }
  .ws-tv-stats { display: flex; gap: 1vw; }
  .ws-tv-stat {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    padding: 0.8vh 1.2vw;
    border-radius: 1rem;
    border: 1px solid rgba(251, 191, 36, 0.28);
    background: rgba(0, 0, 0, 0.4);
    line-height: 1;
  }
  .ws-tv-stat span { font-size: clamp(0.65rem, 1.6vh, 0.85rem); letter-spacing: 0.18em; text-transform: uppercase; color: #fde68a; }
  .ws-tv-stat strong { font-family: var(--font-display); font-weight: 400; font-size: clamp(1.6rem, 5vh, 2.6rem); }

  .ws-tv-stage { position: relative; display: flex; flex: 1 1 auto; min-height: 0; }
  .ws-tv-card {
    margin: auto;
    gap: 1.6vh;
    padding: 4vh 4vw;
    border-radius: 2rem;
    border: 1px solid rgba(251, 191, 36, 0.3);
    background: rgba(0, 0, 0, 0.42);
  }
  .ws-tv-center { display: flex; flex-direction: column; align-items: center; text-align: center; }
  .ws-tv-display {
    font-family: var(--font-display);
    font-weight: 400;
    font-size: clamp(2.5rem, 9vh, 4.6rem);
    line-height: 0.95;
    color: #fde68a;
  }
  .ws-tv-text { font-size: clamp(1rem, 2.6vh, 1.35rem); line-height: 1.3; color: #fef3c7; }
  .ws-tv-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    padding: 0.5vh 1vw;
    border-radius: 999px;
    border: 1px solid rgba(253, 230, 138, 0.4);
    background: rgba(0, 0, 0, 0.4);
    font-size: clamp(0.85rem, 2.2vh, 1.15rem);
    font-weight: 800;
    color: #fef3c7;
    white-space: nowrap;
  }
  .ws-tv-chip-gold { border-color: rgba(255, 216, 77, 0.7); background: rgba(255, 216, 77, 0.16); color: #ffe9a3; }
  .ws-tv-chip-wrap { max-width: 100%; white-space: normal; text-align: center; justify-content: center; }

  /* ── Duel ── */
  .ws-tv-duel {
    display: grid;
    flex: 1 1 auto;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr) minmax(0, 1fr);
    grid-template-areas: "p1 mid p2";
    align-items: center;
    gap: 2.5vw;
    min-height: 0;
  }
  .ws-tv-duelist {
    grid-area: p1;
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1vh;
    padding: 3vh 1.5vw 3.4vh;
    border-radius: 2rem;
    border: 2px solid rgba(103, 232, 249, 0.35);
    background: rgba(0, 0, 0, 0.42);
    transition: opacity 400ms ease, transform 400ms ease, box-shadow 400ms ease, border-color 400ms ease;
  }
  .ws-tv-p2 { grid-area: p2; border-color: rgba(253, 186, 116, 0.4); }
  .ws-tv-winner {
    border-color: var(--game-accent);
    box-shadow: 0 0 60px -10px rgba(245, 158, 11, 0.75);
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .ws-tv-loser { opacity: 0.45; transform: rotate(-3deg) translateY(1vh); }
  .ws-tv-p2.ws-tv-loser { transform: rotate(3deg) translateY(1vh); }
  .ws-tv-hat-wrap { height: clamp(2.2rem, 6.5vh, 3.4rem); display: flex; align-items: flex-end; }
  .ws-tv-hat { width: clamp(5rem, 14vh, 7.5rem); height: auto; overflow: visible; }
  .ws-tv-hat .brim { fill: #8b5a2b; }
  .ws-tv-hat .crown { fill: #8b5a2b; }
  .ws-tv-hat .band { fill: #3b2410; }
  .ws-tv-p2 .ws-tv-hat .brim, .ws-tv-p2 .ws-tv-hat .crown { fill: #6b4423; }
  /* The loser's hat is shot off (the lobby card's ws-hat, bigger). */
  .ws-tv-hat-fly { animation: ws-tv-hat-fly 900ms cubic-bezier(0.2, 0.7, 0.4, 1) 120ms forwards; }
  .ws-tv-p2 .ws-tv-hat-fly { animation-name: ws-tv-hat-fly-right; }
  @keyframes ws-tv-hat-fly {
    0% { transform: translate(0, 0) rotate(0deg); opacity: 1; }
    60% { transform: translate(-40px, -90px) rotate(-200deg); opacity: 1; }
    100% { transform: translate(-60px, -60px) rotate(-320deg); opacity: 0; }
  }
  @keyframes ws-tv-hat-fly-right {
    0% { transform: translate(0, 0) rotate(0deg); opacity: 1; }
    60% { transform: translate(40px, -90px) rotate(200deg); opacity: 1; }
    100% { transform: translate(60px, -60px) rotate(320deg); opacity: 0; }
  }
  .ws-tv-icon { position: relative; }
  .ws-tv-ready { position: absolute; right: -1.2rem; bottom: -0.6rem; }
  .ws-tv-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-display);
    font-size: clamp(1.8rem, 6vh, 3.2rem);
    line-height: 1;
    color: #a5f3fc;
  }
  .ws-tv-p2 .ws-tv-name { color: #fed7aa; }
  .ws-tv-winner .ws-tv-name { color: #ffd84d; }
  /* Muzzle flash bursting off the winner's card, toward the rival. */
  .ws-tv-muzzle {
    position: absolute;
    top: 42%;
    right: -3.2vw;
    width: clamp(4rem, 13vh, 7rem);
    height: auto;
    fill: #fff4a8;
    stroke: #ffb02e;
    stroke-width: 0.8;
    z-index: 2;
    opacity: 0;
    animation: ws-tv-muzzle 520ms ease-out forwards;
  }
  .ws-tv-p2 .ws-tv-muzzle { right: auto; left: -3.2vw; }
  @keyframes ws-tv-muzzle {
    0% { opacity: 1; transform: scale(0.3); }
    40% { opacity: 1; transform: scale(1.25); }
    100% { opacity: 0; transform: scale(1); }
  }

  /* False start: the offender's card flashes red and shakes once. */
  .ws-tv-fouled { border-color: #f87171; box-shadow: 0 0 50px -12px rgba(248, 113, 113, 0.8); }
  .ws-tv-shake-ring {
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    border: 3px solid #f87171;
    pointer-events: none;
    animation: ws-tv-foul-ring 700ms ease-out both;
  }
  @keyframes ws-tv-foul-ring {
    0% { opacity: 1; transform: translateX(0); }
    15% { transform: translateX(-10px); }
    30% { transform: translateX(9px); }
    45% { transform: translateX(-6px); }
    60% { transform: translateX(4px); }
    100% { opacity: 0.35; transform: translateX(0); }
  }
  .ws-tv-strike {
    position: absolute;
    top: 1.2vh;
    left: 1vw;
    display: inline-flex;
    align-items: center;
    gap: 0.3em;
    padding: 0.3vh 0.7vw;
    border-radius: 999px;
    background: rgba(127, 29, 29, 0.85);
    border: 1px solid rgba(252, 165, 165, 0.7);
    font-size: clamp(0.7rem, 1.8vh, 0.95rem);
    font-weight: 800;
    color: #fff;
    white-space: nowrap;
  }
  /* The crowd backing each duelist (spectators' "Who wins?" picks). */
  .ws-tv-crowd {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.35vw;
    min-height: clamp(1.8rem, 4.6vh, 2.4rem);
    max-width: 100%;
    padding: 0.4vh 0.8vw;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    transition: opacity 400ms ease, box-shadow 400ms ease, background-color 400ms ease;
  }
  .ws-tv-crowd.is-called { background: rgba(255, 216, 77, 0.2); box-shadow: 0 0 0 2px rgba(255, 216, 77, 0.65); }
  .ws-tv-crowd.is-missed { opacity: 0.45; }
  .ws-tv-crowd-count {
    display: inline-flex;
    align-items: center;
    gap: 0.25em;
    margin-right: 0.2vw;
    font-family: var(--font-display);
    font-size: clamp(1.1rem, 3.2vh, 1.6rem);
    line-height: 1;
    color: #fef3c7;
    font-variant-numeric: tabular-nums;
  }
  .ws-tv-sticker { display: inline-flex; animation: pop-in 320ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both; }
  .ws-tv-crowd-more { font-size: clamp(0.75rem, 1.9vh, 1rem); font-weight: 800; color: #fde68a; }
  .ws-tv-called {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 0.35vw;
    padding: 0.5vh 1vw;
    border-radius: 999px;
    border: 1px solid rgba(255, 216, 77, 0.6);
    background: rgba(255, 216, 77, 0.12);
  }
  .ws-tv-called-label {
    display: inline-flex;
    align-items: center;
    gap: 0.3em;
    margin-right: 0.3vw;
    font-size: clamp(0.85rem, 2.2vh, 1.15rem);
    font-weight: 800;
    color: #ffe9a3;
    white-space: nowrap;
  }
  /* FALSE START! slams in red, like DRAW! does in yellow. */
  .ws-tv-foul {
    font-family: var(--font-display);
    font-size: clamp(4rem, 15vh, 8rem);
    line-height: 0.85;
    letter-spacing: 0.03em;
    color: #fff4e0;
    -webkit-text-stroke: 4px #b91c1c;
    paint-order: stroke fill;
    text-shadow: 0 0 40px rgba(220, 38, 38, 0.7);
    animation: ws-tv-foul-slam 460ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  }
  @keyframes ws-tv-foul-slam {
    0% { opacity: 0; transform: scale(1.6) rotate(4deg); }
    60% { opacity: 1; transform: scale(0.96) rotate(-1deg); }
    100% { opacity: 1; transform: scale(1) rotate(0deg); }
  }

  .ws-tv-mid { grid-area: mid; display: flex; flex-direction: column; align-items: center; gap: 1.2vh; text-align: center; min-width: 0; }
  .ws-tv-vs { font-family: var(--font-display); font-size: clamp(4rem, 16vh, 8rem); line-height: 0.9; color: #ffd84d; }
  .ws-tv-big { font-family: var(--font-display); font-size: clamp(3.5rem, 13vh, 6.5rem); line-height: 0.9; }
  .ws-tv-pace {
    font-family: var(--font-display);
    font-size: clamp(6rem, 24vh, 12rem);
    line-height: 0.85;
    animation: ws-tv-pace 650ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes ws-tv-pace {
    from { opacity: 0; transform: scale(1.6); }
    to { opacity: 1; transform: scale(1); }
  }
  .ws-tv-steady {
    font-family: var(--font-display);
    font-size: clamp(4rem, 15vh, 8rem);
    line-height: 0.9;
    color: #fde68a;
    animation: ws-tv-breathe 1.6s ease-in-out infinite;
  }
  @keyframes ws-tv-breathe {
    0%, 100% { transform: scale(1); opacity: 0.85; }
    50% { transform: scale(1.04); opacity: 1; }
  }
  /* DRAW! slams in like the lobby card's ws-draw. */
  .ws-tv-draw {
    font-family: var(--font-display);
    font-size: clamp(5.5rem, 22vh, 11rem);
    line-height: 0.85;
    letter-spacing: 0.04em;
    color: #ffd84d;
    -webkit-text-stroke: 5px #b91c1c;
    paint-order: stroke fill;
    animation: ws-tv-slam 420ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
  }
  @keyframes ws-tv-slam {
    0% { opacity: 0; transform: scale(1.6) rotate(-4deg); }
    60% { opacity: 1; transform: scale(0.96) rotate(1deg); }
    100% { opacity: 1; transform: scale(1) rotate(0deg); }
  }
  .ws-tv-timer { display: inline-flex; align-items: center; gap: 0.3em; font-family: var(--font-display); font-size: clamp(2rem, 7vh, 3.4rem); line-height: 1; }
  .ws-tv-timer-low { color: #fca5a5; }
  .ws-tv-winner-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-display);
    font-size: clamp(3rem, 12vh, 6rem);
    line-height: 0.9;
    color: #ffd84d;
  }
  .ws-tv-reaction { display: inline-flex; align-items: center; gap: 0.3em; font-family: var(--font-display); font-size: clamp(2.2rem, 8vh, 4rem); line-height: 1; font-variant-numeric: tabular-nums; }

  .ws-white-flash {
    position: absolute;
    inset: 0;
    z-index: 30;
    pointer-events: none;
    background: #fff;
    opacity: 0;
    animation: ws-white-flash 200ms ease-out forwards;
  }
  @keyframes ws-white-flash {
    0% { opacity: 0; }
    25% { opacity: 0.9; }
    100% { opacity: 0; }
  }

  /* ── Champion ── */
  .ws-tv-champion { display: flex; flex: 1 1 auto; flex-direction: column; align-items: center; justify-content: center; gap: 2vh; min-height: 0; }
  .ws-tv-champion-hero {
    display: flex;
    align-items: center;
    gap: 2vw;
    padding: 2.5vh 3vw;
    border-radius: 2rem;
    border: 2px solid rgba(255, 216, 77, 0.6);
    background: rgba(0, 0, 0, 0.45);
    box-shadow: 0 0 80px -20px rgba(255, 216, 77, 0.6);
  }
  .ws-tv-champion-name { font-family: var(--font-display); font-weight: 400; font-size: clamp(3rem, 12vh, 6rem); line-height: 0.9; color: #ffd84d; }
  .ws-tv-champion-chips { display: flex; flex-wrap: wrap; gap: 0.8vw; margin-top: 1vh; }
  .ws-tv-standings { display: grid; gap: 0.8vh 1.5vw; width: min(100%, 40rem); }
  .ws-tv-standings.two-col { grid-template-columns: 1fr 1fr; width: min(100%, 60rem); }
  .ws-tv-standing {
    display: flex;
    align-items: center;
    gap: 0.8vw;
    padding: 0.8vh 1vw;
    border-radius: 1rem;
    background: rgba(255, 255, 255, 0.06);
    font-size: clamp(0.95rem, 2.5vh, 1.25rem);
  }
  .ws-tv-standing .rank { width: 1.6em; text-align: center; font-weight: 800; color: #fde68a; }
  .ws-tv-standing .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ws-tv-standing .score { font-weight: 800; font-variant-numeric: tabular-nums; color: #fef3c7; }
  .ws-tv-standing.is-champ { background: rgba(255, 216, 77, 0.16); }
  .ws-tv-standing.is-champ .name { font-weight: 800; color: #ffd84d; }
  .ws-tv-standing.is-runner .name { font-weight: 700; }

  /* ── Footer: leaderboard + bracket ── */
  .ws-tv-footer { display: grid; flex: none; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); gap: 1.5vw; height: 30vh; }
  .ws-tv-panel {
    display: flex;
    flex-direction: column;
    gap: 0.8vh;
    min-height: 0;
    overflow: hidden;
    padding: 1.4vh 1.2vw;
    border-radius: 1.4rem;
    border: 1px solid rgba(251, 191, 36, 0.22);
    background: rgba(0, 0, 0, 0.36);
  }
  .ws-tv-panel-title { font-size: clamp(0.7rem, 1.7vh, 0.9rem); font-weight: 800; letter-spacing: 0.22em; text-transform: uppercase; color: #fcd34d; }
  .ws-tv-board { display: grid; grid-template-columns: 1fr; gap: 0.6vh; }
  .ws-tv-board-row {
    display: flex;
    align-items: center;
    gap: 0.6vw;
    padding: 0.35vh 0.6vw;
    border-radius: 0.8rem;
    background: rgba(255, 255, 255, 0.05);
    font-size: clamp(0.78rem, 1.9vh, 1rem);
  }
  .ws-tv-board-row .rank { width: 1.4em; text-align: center; color: #fde68a; font-weight: 800; }
  .ws-tv-board-row .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ws-tv-board-row .score { font-weight: 800; font-variant-numeric: tabular-nums; }
  .ws-tv-board-row.is-out .name { opacity: 0.55; }
  .ws-tv-more { font-size: clamp(0.7rem, 1.6vh, 0.85rem); color: rgba(254, 243, 199, 0.75); }

  .ws-tv-columns { display: grid; gap: 1vw; flex: 1 1 auto; min-height: 0; }
  .ws-tv-column { display: flex; flex-direction: column; gap: 0.6vh; min-width: 0; }
  .ws-tv-column.is-future { opacity: 0.5; }
  .ws-tv-column-label { font-size: clamp(0.68rem, 1.6vh, 0.85rem); font-weight: 800; letter-spacing: 0.16em; text-transform: uppercase; color: rgba(254, 243, 199, 0.75); }
  .ws-tv-column.is-current .ws-tv-column-label { color: var(--game-accent); }
  .ws-tv-heat {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.2vh;
    padding: 0.5vh 0.6vw;
    border-radius: 0.75rem;
    border: 1px solid rgba(253, 230, 138, 0.18);
    background: rgba(255, 255, 255, 0.05);
  }
  .ws-tv-heat.is-future { border-style: dashed; }
  /* The live duel's border pulses (opacity only). */
  .ws-tv-heat.is-live::after {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    border: 2px solid var(--game-accent);
    animation: ws-tv-pulse 1.4s ease-in-out infinite;
    pointer-events: none;
  }
  @keyframes ws-tv-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.3; }
  }
  .ws-tv-heat-row { display: flex; align-items: center; gap: 0.4vw; min-width: 0; font-size: clamp(0.72rem, 1.8vh, 0.95rem); line-height: 1.2; }
  .ws-tv-heat-row .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ws-tv-heat-row.is-winner { color: var(--game-accent); font-weight: 800; }
  .ws-tv-heat-row.is-loser { opacity: 0.4; }
  .ws-tv-heat-row.is-loser .name { text-decoration: line-through; }
  .ws-tv-bye { display: inline-flex; align-items: center; gap: 0.25em; font-size: 0.85em; font-weight: 800; color: #fde68a; }

  @media (prefers-reduced-motion: reduce) {
    .ws-white-flash, .ws-tv-muzzle { display: none; }
    .ws-tv-hat-fly { animation: none; opacity: 0; }
    .ws-tv-steady, .ws-tv-heat.is-live::after, .ws-tv-foul, .ws-tv-sticker, .ws-tv-shake-ring { animation: none; }
    .ws-tv-crowd { transition: none; }
  }
</style>
