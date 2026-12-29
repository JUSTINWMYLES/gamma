<script lang="ts">
  /**
   * TV game component for "Odd One Out" (registry-20).
   *
   * Shared screen: who has peeked at their card, a big observation-window
   * timer with the suspect line-up, an anonymous live vote count, and the
   * reveal — accusation counts, the unmask of the odd one(s), who-accused-whom
   * arcs, per-player round points and accuracy.
   *
   * Replay: in the pause after each window the line-up replays that window —
   * a playhead sweeps a timeline and each player lights up, with their time,
   * at the moment they tapped "I did it". The last-chance vote loops every
   * finished window the same way. No video: the self-report timeline only.
   *
   * Server messages listened:
   *   round_setup, phase_info, voting_open, window_start, window_pause,
   *   voting_final, window_replay, vote_count_update, round_result,
   *   round_skipped
   *
   * Display-only (GX-02): never sends. A TV that joins/refreshes mid-round is
   * re-synced by the server pushing the current sub-phase snapshot.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    installOddOneOutAudioUnlock,
    oddOneOutSoundEnabled,
    playUnmaskReveal,
    playVotingFinal,
    playWindowPause,
    playWindowStart,
    setOddOneOutSoundEnabled,
  } from "../shared/oddOneOutFx";
  import {
    accusationArc,
    accusationCounts,
    phaseRemainingMs,
    replayLoop,
    replayPlayhead,
    signedPoints,
    tapTimeLabel,
    upsertReplay,
  } from "../shared/oddOneOut";
  import type { OooReplay, OooRoundResults, VoteTarget } from "../shared/oddOneOut";

  /** Pause replay: a 10 s window in 2 s (the pause is 3 s, so it holds ~1 s). */
  const PAUSE_REPLAY_SPEED = 5;
  /** Last-chance loop: each finished window in 5 s, then a short hold. */
  const LOOP_REPLAY_SPEED = 2;
  const LOOP_HOLD_MS = 1200;

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Local state ────────────────────────────────────────────────────

  type SubPhase = "waiting" | "prompts" | "observing" | "paused" | "voting_final" | "results";
  let subPhase: SubPhase = "waiting";

  let roundPlayers: VoteTarget[] = [];
  let totalWindows = 3;
  let votingOpensAfterWindow = 1;

  let currentWindow = 0;
  let votingOpen = false;
  let votesIn = 0;
  let totalVoters = 0;

  // Skew-tolerant phase timer (anchored to each message's arrival)
  let now = Date.now();
  let phaseEndAt = 0;
  let phaseTotalMs = 1;
  let ticker: ReturnType<typeof setInterval> | null = null;

  // Results + staged reveal (0: line-up, 1: unmask, 2: arcs + points)
  let results: OooRoundResults | null = null;
  let revealStage = 0;
  let revealTimers: ReturnType<typeof setTimeout>[] = [];

  // Window replays (who tapped "I did it" when)
  let replays: OooReplay[] = [];
  let replayStartedAt = 0;

  let roundSkipped = false;
  let skipReason = "";

  // Layout measurements (a TV can't scroll — everything scales to fit)
  let innerHeight = 720;
  let innerWidth = 1280;
  let stageW = 0;

  // ── Timer ─────────────────────────────────────────────────────────

  function startPhaseTimer(serverTimestamp: number, durationMs: number, totalMs: number | undefined) {
    const t = Date.now();
    now = t;
    phaseEndAt = t + phaseRemainingMs(t, serverTimestamp, durationMs);
    phaseTotalMs = Math.max(1, totalMs ?? durationMs);
  }

  // ── Message handlers ──────────────────────────────────────────────

  function onRoundSetup(data: { players: VoteTarget[]; totalWindows: number; votingOpensAfterWindow: number }) {
    roundPlayers = data.players;
    totalWindows = data.totalWindows;
    votingOpensAfterWindow = data.votingOpensAfterWindow;
    // A new round (or a resync, which re-sends every finished window next).
    replays = [];
  }

  function onWindowReplay(data: OooReplay | undefined) {
    if (!data || typeof data.window !== "number" || !Array.isArray(data.marks) || !Array.isArray(data.noReport)) return;
    replays = upsertReplay(replays, data);
  }

  function onPhaseInfo(data: { subPhase: string }) {
    // M: the ready tiles only appear once the server has reset everyone's
    // ready flag for this round (no stale "Ready" flash).
    if (data.subPhase === "prompt_acknowledge") subPhase = "prompts";
  }

  function onVotingOpen(data: { playerIds: VoteTarget[]; voterCount: number }) {
    votingOpen = true;
    roundPlayers = data.playerIds;
    votesIn = 0;
    totalVoters = data.voterCount;
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setOddOneOutSoundEnabled(soundOn);
  }

  function onWindowStart(data: { windowNumber: number; durationMs: number; totalMs?: number; serverTimestamp: number; votingOpen?: boolean }) {
    const fresh = subPhase !== "observing" || data.windowNumber !== currentWindow;
    subPhase = "observing";
    currentWindow = data.windowNumber;
    if (typeof data.votingOpen === "boolean") votingOpen = votingOpen || data.votingOpen;
    startPhaseTimer(data.serverTimestamp, data.durationMs, data.totalMs);
    if (fresh) playWindowStart();
  }

  function onWindowPause(data: { nextWindowIn: number; totalMs?: number; serverTimestamp: number; windowNumber?: number }) {
    const fresh = subPhase !== "paused";
    if (fresh) replayStartedAt = Date.now();
    subPhase = "paused";
    if (typeof data.windowNumber === "number" && data.windowNumber > 0) currentWindow = data.windowNumber;
    startPhaseTimer(data.serverTimestamp, data.nextWindowIn, data.totalMs);
    if (fresh) playWindowPause();
  }

  function onVotingFinal(data: { durationMs: number; totalMs?: number; serverTimestamp: number; playerIds: VoteTarget[] }) {
    const fresh = subPhase !== "voting_final";
    if (fresh) replayStartedAt = Date.now();
    subPhase = "voting_final";
    votingOpen = true;
    roundPlayers = data.playerIds;
    startPhaseTimer(data.serverTimestamp, data.durationMs, data.totalMs);
    if (fresh) playVotingFinal();
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function clearRevealTimers() {
    for (const t of revealTimers) clearTimeout(t);
    revealTimers = [];
  }

  function onRoundResult(data: OooRoundResults) {
    const firstShow = subPhase !== "results";
    subPhase = "results";
    results = data;
    votingOpen = false;
    if (!firstShow) return;
    clearRevealTimers();
    revealStage = 0;
    revealTimers = [
      setTimeout(() => {
        revealStage = 1;
        playUnmaskReveal();
      }, 1400),
      setTimeout(() => (revealStage = 2), 2600),
    ];
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  onMount(() => {
    soundOn = oddOneOutSoundEnabled();
    removeAudioUnlock = installOddOneOutAudioUnlock();
    ticker = setInterval(() => {
      now = Date.now();
    }, 100);
    unsubs = [
      room.onMessage("round_setup", onRoundSetup),
      room.onMessage("phase_info", onPhaseInfo),
      room.onMessage("voting_open", onVotingOpen),
      room.onMessage("window_start", onWindowStart),
      room.onMessage("window_pause", onWindowPause),
      room.onMessage("voting_final", onVotingFinal),
      room.onMessage("window_replay", onWindowReplay),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    ticker = null;
    clearRevealTimers();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ───────────────────────────────────────────────────────

  $: roundLabel = getRoundProgressLabel(state);
  $: lineup = roundPlayers.length
    ? roundPlayers
    : [...state.players.values()].map((p) => ({ id: p.id, name: p.name }));
  $: windowNumbers = Array.from({ length: Math.max(0, totalWindows) }, (_, i) => i + 1);
  $: timeLeftMs = Math.max(0, phaseEndAt - now);
  $: timeLeftSecs = Math.ceil(timeLeftMs / 1000);
  $: drainFrac = Math.min(1, timeLeftMs / phaseTotalMs);
  $: timerTestId = subPhase === "observing" ? "tv-window-timer" : subPhase === "paused" ? "tv-pause-timer" : "tv-voting-timer";
  $: timerLabel =
    subPhase === "observing"
      ? `Window ${currentWindow} of ${totalWindows}`
      : subPhase === "paused"
        ? "Next window in"
        : "Last chance to vote!";
  // Replay: which window plays, and where its playhead is (window time).
  interface ReplayView {
    replay: OooReplay;
    t: number;
    /** Changes each time a replay (re)starts, to restart its intro. */
    key: string;
  }
  function replayView(phase: SubPhase, list: OooReplay[], windowNumber: number, elapsed: number): ReplayView | null {
    if (phase === "paused") {
      const replay = list.find((r) => r.window === windowNumber);
      if (!replay) return null;
      return { replay, t: replayPlayhead(elapsed, PAUSE_REPLAY_SPEED, replay.durationMs), key: `p${replay.window}` };
    }
    if (phase === "voting_final" && list.length) {
      const loop = replayLoop(elapsed, list.map((r) => r.window), list[0].durationMs, LOOP_REPLAY_SPEED, LOOP_HOLD_MS);
      const replay = loop ? list.find((r) => r.window === loop.window) : undefined;
      if (!loop || !replay) return null;
      return { replay, t: loop.t, key: `f${loop.pass}` };
    }
    return null;
  }
  $: rv = replayView(subPhase, replays, currentWindow, now - replayStartedAt);
  $: rvReplay = rv?.replay ?? null;
  $: replayAt = new Map((rvReplay?.marks ?? []).map((m): [string, number] => [m.id, m.atMs]));
  $: replayNoTap = new Set(rvReplay?.noReport ?? []);
  $: replayT = rv?.t ?? 0;
  $: replayEnded = !!rvReplay && replayT >= rvReplay.durationMs;

  $: callout =
    subPhase === "observing"
      ? currentWindow <= votingOpensAfterWindow && !votingOpen
        ? "Do your secret action once — and watch everyone!"
        : "Do it again… who's doing something different?"
      : subPhase === "paused"
        ? rvReplay
          ? `Replay: who tapped "I did it" when?`
          : "Get ready for the next window"
        : "Lock in your vote on your phone";
  $: hurry = subPhase !== "paused" && timeLeftSecs <= 3;
  $: votesFrac = totalVoters > 0 ? Math.min(1, votesIn / totalVoters) : 0;
  // Line-up columns: at most 9vw each, shrinking so 12 players fit in 92vw.
  $: lineupItemW = Math.min(innerWidth * 0.09, (innerWidth * 0.92 - (lineup.length - 1) * innerWidth * 0.01) / Math.max(1, lineup.length));
  $: lineupIcon = Math.round(Math.max(28, Math.min(innerHeight * 0.095, lineupItemW * 0.78)));

  // Ready tiles (prompt phase)
  $: readyPlayers = lineup.map((t) => ({ ...t, ready: state.players.get(t.id)?.isReady ?? false }));
  $: readyCount = readyPlayers.filter((p) => p.ready).length;

  // Reveal
  $: revealPlayers = results ? results.players : [];
  let accusations: Record<string, number> = {};
  $: accusations = results ? accusationCounts(results) : {};
  $: oddSet = new Set(results?.oddPlayerIds ?? []);
  $: oddNameList = revealPlayers.filter((p) => oddSet.has(p.id)).map((p) => p.name);
  $: oddTitle =
    oddNameList.length <= 1
      ? `${oddNameList[0] ?? "Nobody"} was the odd one out!`
      : `${oddNameList.slice(0, -1).join(", ")} & ${oddNameList[oddNameList.length - 1]} were odd!`;
  $: colCount = Math.max(1, revealPlayers.length);
  $: colW = stageW > 0 ? stageW / colCount : 100;
  $: revealIcon = Math.round(Math.max(34, Math.min(innerHeight * 0.11, colW * 0.6)));
  $: arcH = Math.round(innerHeight * 0.19);

  interface Arc {
    key: string;
    d: string;
    kind: "good" | "bad" | "decoy";
  }
  function buildArcs(r: OooRoundResults | null, width: number, height: number): Arc[] {
    if (!r || width <= 0) return [];
    const index = new Map(r.players.map((p, i): [string, number] => [p.id, i]));
    const n = Math.max(1, r.players.length);
    const odd = new Set(r.oddPlayerIds);
    const arcs: Arc[] = [];
    for (const [voter, suspect] of Object.entries(r.votes)) {
      const a = index.get(voter);
      const b = index.get(suspect);
      if (a === undefined || b === undefined || a === b) continue;
      const x1 = ((a + 0.5) * width) / n;
      const x2 = ((b + 0.5) * width) / n;
      arcs.push({
        key: `${voter}>${suspect}`,
        d: accusationArc(x1, x2, height - 4, height - 12),
        kind: odd.has(voter) ? "decoy" : odd.has(suspect) ? "good" : "bad",
      });
    }
    return arcs;
  }
  $: arcs = buildArcs(results, stageW, arcH);

  function accuracyLine(id: string, r: OooRoundResults): string {
    const o = r.outcomes[id];
    if (o?.role === "odd") {
      if (r.normalVoterCount === 0) return "Unaccused";
      const fooled = Math.max(0, r.normalVoterCount - o.spottedBy);
      return `Fooled ${fooled}/${r.normalVoterCount}`;
    }
    const acc = r.accuracy[id];
    if (acc && acc.rounds > 0) return `Spotted ${acc.correct}/${acc.rounds}`;
    if (o?.passed) return "Passed";
    return o?.votedFor ? (o.correct ? "Spotted it" : "Missed") : "No vote";
  }
</script>

<svelte:window bind:innerHeight bind:innerWidth />

<div class="ooo-tv flex-1 min-h-0 flex flex-col items-center justify-center gap-[2.2vh] px-[4vw] py-[3vh]" data-testid="odd-one-out-tv">

  <p class="eyebrow ooo-tv-eyebrow">Odd One Out · {roundLabel}</p>

  {#if roundSkipped}
    <div class="text-center space-y-[2vh] animate-rise-in" data-testid="ooo-tv-skipped">
      <IconTile name="flag" size="12vh" />
      <h1 class="ooo-tv-title">Round skipped</h1>
      <p class="ooo-tv-sub">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-[3vh]" role="status">
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
      <h1 class="ooo-tv-title">Dealing secret cards…</h1>
    </div>

  {:else if subPhase === "prompts"}
    <div class="flex w-full flex-col items-center gap-[3vh] text-center" data-testid="ooo-tv-prompts">
      <span class="ooo-tv-bob"><IconTile name="mark-odd-one-out" size="13vh" /></span>
      <div>
        <h1 class="ooo-tv-title">Check your phones!</h1>
        <p class="ooo-tv-sub mt-[1vh]">Hold your card to peek — and keep it hidden. {readyCount}/{readyPlayers.length} ready</p>
      </div>
      <div class="ooo-tv-ready">
        {#each readyPlayers as p, i (p.id)}
          <div class="ooo-tv-ready-tile animate-pop-in" class:ready={p.ready} style="animation-delay: {i * 60}ms">
            <PlayerIcon player={state.players.get(p.id)} size={Math.round(innerHeight * 0.065)} />
            <span class="min-w-0 flex-1 truncate text-left">{p.name}</span>
            {#if p.ready}
              <Icon name="check" size="3.4vh" label="Ready" />
            {:else}
              <span class="dots-loader ooo-tv-mini-dots" aria-label="Peeking"><span></span><span></span><span></span></span>
            {/if}
          </div>
        {/each}
      </div>
    </div>

  {:else if subPhase === "observing" || subPhase === "paused" || subPhase === "voting_final"}
    <div class="flex w-full flex-col items-center gap-[2.2vh]" data-testid="ooo-tv-play" data-subphase={subPhase}>
      <div class="ooo-tv-clock" class:final={subPhase === "voting_final"}>
        <p class="ooo-tv-clock-label">
          {#if subPhase === "voting_final"}<Icon name="vote" />{:else}<Icon name="timer" />{/if}
          {timerLabel}
        </p>
        <p class="ooo-tv-big" class:hurry class:paused={subPhase === "paused"} data-testid={timerTestId}>{timeLeftSecs}</p>
        <div class="ooo-tv-drainrow">
          <span class="ooo-tv-pips" aria-hidden="true">
            {#each windowNumbers as w}
              <span
                class="ooo-tv-pip"
                class:done={w < currentWindow || (w === currentWindow && subPhase !== "observing")}
                class:now={w === currentWindow && subPhase === "observing"}
              ></span>
            {/each}
          </span>
          <span class="ooo-tv-drain" aria-hidden="true">
            <span class:hurry class:paused={subPhase === "paused"} style="transform: scaleX({drainFrac})"></span>
          </span>
        </div>
      </div>

      <p class="ooo-tv-callout">{callout}</p>

      <!-- P3: send the room's eyes to the people. In pauses and the last
           chance the line-up doubles as the replay: faces light up at the
           moment each player tapped "I did it". -->
      <div class="ooo-tv-lineup" class:replaying={!!rvReplay} style="--n: {Math.max(1, lineup.length)}" data-testid="ooo-tv-lineup">
        {#each lineup as p, i (p.id)}
          {@const at = replayAt.get(p.id)}
          {@const lit = !!rvReplay && at !== undefined && at <= replayT}
          {@const noTap = !!rvReplay && replayEnded && replayNoTap.has(p.id)}
          <div
            class="ooo-tv-suspect"
            class:lit
            class:no-tap={noTap}
            style="--i: {i}"
            data-testid="ooo-tv-suspect"
            data-player-id={p.id}
            data-lit={lit}
          >
            <span class="ooo-tv-face"><PlayerIcon player={state.players.get(p.id)} size={lineupIcon} /></span>
            <span class="truncate">{p.name}</span>
            <span class="ooo-tv-tap" aria-hidden={!lit && !noTap}>
              {#if lit && at !== undefined && rvReplay}{tapTimeLabel(at, rvReplay.durationMs)}{:else if noTap}no tap{:else}&nbsp;{/if}
            </span>
          </div>
        {/each}
      </div>

      <!-- Replay timeline: a playhead sweeps the window, ticks mark the taps -->
      <div class="ooo-tv-replay" class:show={!!rvReplay} aria-hidden={!rvReplay} data-testid="ooo-tv-replay" data-window={rvReplay?.window ?? 0}>
        <p class="ooo-tv-replay-label">
          <Icon name="film" size="3vh" />
          <span>Replay · window {rvReplay?.window ?? currentWindow}</span>
          <span class="font-mono text-app-muted">{(Math.min(replayT, rvReplay?.durationMs ?? 0) / 1000).toFixed(1)} s</span>
        </p>
        {#key rv?.key ?? ""}
          <div class="ooo-tv-track">
            <span class="ooo-tv-track-fill" style="transform: scaleX({rvReplay ? replayT / rvReplay.durationMs : 0})"></span>
            {#each rvReplay?.marks ?? [] as m (m.id)}
              <span
                class="ooo-tv-tick"
                class:lit={m.atMs <= replayT}
                style="left: {rvReplay ? Math.min(100, (m.atMs / rvReplay.durationMs) * 100) : 0}%"
              ></span>
            {/each}
          </div>
        {/key}
      </div>

      <div class="ooo-tv-votes" data-testid="ooo-tv-vote-count">
        {#if votingOpen && totalVoters > 0}
          <Icon name="vote" size="3.6vh" />
          <span>Votes in</span>
          <span class="ooo-tv-votebar" aria-hidden="true"><span style="transform: scaleX({votesFrac})"></span></span>
          <span class="font-mono font-black text-app-primary">{votesIn} / {totalVoters}</span>
        {:else}
          <Icon name="eye" size="3.6vh" />
          <span>Voting opens after window {votingOpensAfterWindow}</span>
        {/if}
      </div>
    </div>

  {:else if subPhase === "results" && results}
    <div class="flex w-full min-h-0 flex-col items-center gap-[1.6vh]" data-testid="ooo-tv-reveal" data-stage={revealStage}>
      {#if state.isPracticeRound}
        <span class="chip">Practice round — no points</span>
      {/if}
      {#key revealStage >= 1}
        <h1 class="ooo-tv-title animate-pop-in" data-testid="ooo-tv-reveal-title">
          {revealStage >= 1 ? oddTitle : "Who was odd?"}
        </h1>
      {/key}

      <div class="ooo-tv-stage" bind:clientWidth={stageW}>
        <svg
          class="ooo-tv-arcs"
          class:show={revealStage >= 2}
          width={Math.max(1, stageW)}
          height={arcH}
          viewBox="0 0 {Math.max(1, stageW)} {arcH}"
          aria-hidden="true"
          data-testid="ooo-tv-arcs"
        >
          <defs>
            {#each ["good", "bad", "decoy"] as k}
              <marker id="ooo-arrow-{k}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                <path d="M0 0 L10 5 L0 10 z" class="ooo-arrowhead {k}" />
              </marker>
            {/each}
          </defs>
          {#each arcs as a, i (a.key)}
            <path d={a.d} class="ooo-arc {a.kind}" marker-end="url(#ooo-arrow-{a.kind})" style="transition-delay: {i * 90}ms" />
          {/each}
        </svg>

        <div class="ooo-tv-cols" style="grid-template-columns: repeat({colCount}, minmax(0, 1fr))">
          {#each revealPlayers as p, i (p.id)}
            {@const isOdd = oddSet.has(p.id)}
            {@const count = accusations[p.id] ?? 0}
            {@const points = results.scores[p.id] ?? 0}
            {@const outcome = results.outcomes[p.id]}
            <div
              class="ooo-tv-col"
              class:odd={isOdd && revealStage >= 1}
              class:innocent={!isOdd && revealStage >= 1}
              style="--i: {i}"
              data-testid="ooo-tv-player"
              data-player-id={p.id}
              data-odd={isOdd && revealStage >= 1}
            >
              <div class="ooo-tv-avatar">
                <PlayerIcon player={state.players.get(p.id)} size={revealIcon} />
                {#if count > 0}
                  <span class="ooo-tv-badge" aria-label="{count} accusations">{count}</span>
                {/if}
                {#if isOdd && revealStage >= 1}
                  <span class="ooo-tv-stamp" data-testid="ooo-tv-odd-stamp">Odd!</span>
                {/if}
              </div>
              <p class="ooo-tv-name truncate">{p.name}</p>
              <div class="ooo-tv-score" class:show={revealStage >= 2}>
                <p class="ooo-tv-points" class:zero={points === 0} class:neg={points < 0}>
                  {#if outcome?.speedRank === 1}<Icon name="star" label="First to spot" />{/if}{signedPoints(points)}
                </p>
                <p class="ooo-tv-acc">
                  {#if outcome?.passed}
                    <Icon name="pass" size="2vh" label="Passed" />
                  {:else if outcome && outcome.role === "normal" && outcome.votedFor}
                    <Icon name={outcome.correct ? "check" : "close"} size="2vh" label={outcome.correct ? "Correct" : "Wrong"} />
                  {/if}
                  {accuracyLine(p.id, results)}
                </p>
              </div>
            </div>
          {/each}
        </div>
      </div>

      <div class="ooo-tv-actions" class:show={revealStage >= 2}>
        <div class="ooo-tv-action">
          <p class="eyebrow">Everyone else did</p>
          <p class="ooo-tv-action-text">{results.promptPair.normal}</p>
        </div>
        <div class="ooo-tv-action odd">
          <p class="eyebrow">The odd one did</p>
          <p class="ooo-tv-action-text">{results.promptPair.odd}</p>
        </div>
      </div>
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="ooo-tv-sound" on:click={toggleSound} />
</div>

<style>
  .ooo-tv {
    position: relative;
    --game-accent: #ff6bb0;
    --game-accent-strong: #be2f84;
    --ooo-good: #4ade80;
    --ooo-bad: #fb7185;
    --ooo-hurry: #ff8a3d;
  }
  :global(.light) .ooo-tv {
    --game-accent: #b81d72;
    --ooo-good: #15803d;
    --ooo-bad: #be123c;
    --ooo-hurry: #c2410c;
  }

  .ooo-tv-eyebrow { font-size: clamp(0.75rem, 1.9vh, 1.1rem); }
  .ooo-tv-title {
    font-family: var(--font-display);
    font-size: clamp(2rem, 7.5vh, 5rem);
    line-height: 1;
    letter-spacing: 0.03em;
    text-align: center;
    color: var(--text-primary);
  }
  .ooo-tv-sub {
    font-size: clamp(1rem, 3vh, 1.75rem);
    font-weight: 600;
    color: var(--text-secondary);
  }
  .ooo-tv-bob { display: inline-flex; animation: ooo-bob 3s ease-in-out infinite; }

  /* ── Prompt / ready tiles ─────────────────────────────────────── */
  .ooo-tv-ready {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 1.4vh 1.2vw;
    max-width: 92vw;
  }
  .ooo-tv-ready-tile {
    display: flex;
    align-items: center;
    gap: 1vw;
    width: clamp(10rem, 14.5vw, 17rem);
    padding: 1vh 1vw;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 2px solid var(--border-default);
    font-size: clamp(0.9rem, 2.6vh, 1.5rem);
    font-weight: 800;
    color: var(--text-primary);
    transition: border-color 200ms ease;
  }
  .ooo-tv-ready-tile.ready { border-color: var(--ooo-good); }
  .ooo-tv-mini-dots { height: 1.4vh; gap: 0.3vh; transform: scale(0.6); transform-origin: right center; }

  /* ── Window clock ─────────────────────────────────────────────── */
  .ooo-tv-clock {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: min(70vw, 60rem);
  }
  .ooo-tv-clock-label {
    display: inline-flex;
    align-items: center;
    gap: 0.6vw;
    font-size: clamp(1.1rem, 4vh, 2.5rem);
    font-weight: 800;
    color: var(--text-secondary);
  }
  .ooo-tv-clock.final .ooo-tv-clock-label { color: var(--game-accent); }
  .ooo-tv-big {
    font-family: var(--font-display);
    font-size: clamp(5rem, 24vh, 16rem);
    line-height: 0.9;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
    transition: color 200ms ease, transform 200ms ease;
  }
  .ooo-tv-big.paused { color: var(--text-muted); transform: scale(0.8); }
  .ooo-tv-big.hurry { color: var(--ooo-hurry); }
  .ooo-tv-drainrow {
    display: flex;
    align-items: center;
    gap: 1.2vw;
    width: 100%;
    margin-top: 1vh;
  }
  .ooo-tv-pips { display: inline-flex; gap: 0.6vw; flex: none; }
  .ooo-tv-pip {
    width: 2.2vh;
    height: 2.2vh;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
    transform: scale(0.6);
    transition: transform 260ms cubic-bezier(0.2, 0.9, 0.3, 1.3), background-color 200ms ease;
  }
  .ooo-tv-pip.done { background: var(--text-faint); transform: scale(0.8); }
  .ooo-tv-pip.now { background: var(--game-accent); transform: scale(1); }
  .ooo-tv-drain {
    position: relative;
    flex: 1;
    height: 1.8vh;
    overflow: hidden;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
  }
  .ooo-tv-drain > span {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 100ms linear, background-color 200ms ease;
  }
  .ooo-tv-drain > span.hurry { background: var(--ooo-hurry); }
  .ooo-tv-drain > span.paused { background: var(--text-faint); }
  .ooo-tv-callout {
    font-size: clamp(1.1rem, 3.6vh, 2.2rem);
    font-weight: 800;
    color: var(--text-primary);
    text-align: center;
  }

  .ooo-tv-lineup {
    display: grid;
    grid-template-columns: repeat(var(--n), minmax(0, 9vw));
    justify-content: center;
    column-gap: 1vw;
    width: 100%;
    max-width: 92vw;
  }
  .ooo-tv-suspect {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6vh;
    min-width: 0;
    max-width: 100%;
    font-size: clamp(0.8rem, 2.2vh, 1.3rem);
    font-weight: 700;
    color: var(--text-secondary);
    animation: ooo-bob 3s ease-in-out infinite;
    animation-delay: calc(var(--i) * -0.37s);
  }
  @keyframes ooo-bob {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-0.7vh); }
  }
  /* Replay: a face lights up (accent ring + pop) when its tap is reached. */
  .ooo-tv-face {
    position: relative;
    display: grid;
    place-items: center;
    border-radius: 9999px;
    transition: transform 300ms cubic-bezier(0.2, 0.9, 0.3, 1.5), opacity 240ms ease;
  }
  .ooo-tv-face::after {
    content: "";
    position: absolute;
    inset: -0.5vh;
    border-radius: inherit;
    box-shadow: 0 0 0 0.5vh var(--game-accent), 0 0 3vh 0.4vh color-mix(in srgb, var(--game-accent) 50%, transparent);
    opacity: 0;
    transform: scale(0.7);
    transition: opacity 240ms ease, transform 300ms cubic-bezier(0.2, 0.9, 0.3, 1.5);
  }
  .ooo-tv-lineup.replaying .ooo-tv-face { opacity: 0.55; }
  .ooo-tv-suspect.lit .ooo-tv-face { opacity: 1; transform: scale(1.1); }
  .ooo-tv-suspect.lit .ooo-tv-face::after { opacity: 1; transform: scale(1); }
  .ooo-tv-suspect.no-tap .ooo-tv-face { opacity: 0.35; }
  .ooo-tv-tap {
    min-height: 1.3em;
    font-family: var(--font-display);
    font-size: clamp(0.85rem, 2.6vh, 1.6rem);
    letter-spacing: 0.04em;
    line-height: 1.3;
    color: var(--game-accent);
    opacity: 0;
    transform: translateY(0.6vh);
    transition: opacity 200ms ease, transform 260ms cubic-bezier(0.2, 0.9, 0.3, 1.4);
  }
  .ooo-tv-suspect.lit .ooo-tv-tap,
  .ooo-tv-suspect.no-tap .ooo-tv-tap { opacity: 1; transform: none; }
  .ooo-tv-suspect.no-tap .ooo-tv-tap { color: var(--text-faint); }

  .ooo-tv-replay {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0.8vh;
    width: min(70vw, 60rem);
    opacity: 0;
    visibility: hidden;
    transform: translateY(1vh);
    transition: opacity 240ms ease, transform 260ms ease, visibility 0s linear 260ms;
  }
  .ooo-tv-replay.show {
    opacity: 1;
    visibility: visible;
    transform: none;
    transition: opacity 240ms ease, transform 260ms ease, visibility 0s;
  }
  .ooo-tv-replay-label {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.8vw;
    font-size: clamp(0.9rem, 2.6vh, 1.5rem);
    font-weight: 800;
    color: var(--text-secondary);
  }
  .ooo-tv-track {
    position: relative;
    height: 1.6vh;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
  }
  .ooo-tv-track-fill {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: color-mix(in srgb, var(--game-accent) 45%, transparent);
    transform-origin: left center;
    transition: transform 100ms linear;
  }
  .ooo-tv-tick {
    position: absolute;
    top: -0.8vh;
    bottom: -0.8vh;
    width: 0.5vh;
    margin-left: -0.25vh;
    border-radius: 9999px;
    background: var(--text-faint);
    transform: scaleY(0.55);
    transition: transform 240ms cubic-bezier(0.2, 0.9, 0.3, 1.5), background-color 160ms ease;
  }
  .ooo-tv-tick.lit { background: var(--game-accent); transform: scaleY(1); }

  .ooo-tv-votes {
    display: inline-flex;
    align-items: center;
    gap: 1vw;
    padding: 1vh 1.6vw;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-size: clamp(0.95rem, 2.8vh, 1.6rem);
    font-weight: 700;
    color: var(--text-secondary);
  }
  .ooo-tv-votebar {
    position: relative;
    width: 18vw;
    height: 1.4vh;
    overflow: hidden;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
  }
  .ooo-tv-votebar > span {
    position: absolute;
    inset: 0;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 360ms cubic-bezier(0.2, 0.9, 0.3, 1.2);
  }

  /* ── Reveal ───────────────────────────────────────────────────── */
  .ooo-tv-stage {
    display: flex;
    flex-direction: column;
    width: 100%;
    max-width: 92vw;
  }
  .ooo-tv-arcs { display: block; overflow: visible; }
  .ooo-arc {
    fill: none;
    stroke-width: 3;
    stroke-linecap: round;
    opacity: 0;
    transform: translateY(1.2vh);
    transition: opacity 380ms ease, transform 380ms ease;
  }
  .ooo-tv-arcs.show .ooo-arc { opacity: 0.9; transform: none; }
  .ooo-arc.good { stroke: var(--ooo-good); stroke-width: 3.5; }
  .ooo-arc.bad { stroke: var(--ooo-bad); }
  .ooo-arc.decoy { stroke: var(--text-faint); stroke-dasharray: 6 6; stroke-width: 2.5; }
  .ooo-arrowhead.good { fill: var(--ooo-good); }
  .ooo-arrowhead.bad { fill: var(--ooo-bad); }
  .ooo-arrowhead.decoy { fill: var(--text-faint); }

  .ooo-tv-cols { display: grid; align-items: start; }
  .ooo-tv-col {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6vh;
    min-width: 0;
    padding: 0 0.3vw;
    /* backwards, not both: a held end state would override the unmask. */
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) backwards;
    animation-delay: calc(var(--i) * 90ms);
  }
  /* Unmask: innocents' faces fade back (their points stay readable). */
  .ooo-tv-name { transition: opacity 420ms ease; }
  .ooo-tv-col.innocent .ooo-tv-avatar { opacity: 0.4; transform: translateY(0.8vh) scale(0.92); }
  .ooo-tv-col.innocent .ooo-tv-name { opacity: 0.55; }
  .ooo-tv-avatar {
    position: relative;
    display: grid;
    place-items: center;
    padding: 0.6vh;
    border-radius: 9999px;
    transition: transform 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3), opacity 420ms ease;
  }
  .ooo-tv-avatar::after {
    content: "";
    position: absolute;
    inset: 0;
    border-radius: inherit;
    box-shadow: 0 0 0 0.6vh var(--game-accent), 0 0 4vh 0.5vh color-mix(in srgb, var(--game-accent) 55%, transparent);
    opacity: 0;
    transform: scale(0.7);
    transition: opacity 360ms ease, transform 420ms cubic-bezier(0.2, 0.9, 0.3, 1.3);
  }
  .ooo-tv-col.odd .ooo-tv-avatar { transform: scale(1.15); }
  .ooo-tv-col.odd .ooo-tv-avatar::after { opacity: 1; transform: scale(1); }
  .ooo-tv-badge {
    position: absolute;
    top: -0.4vh;
    right: -0.4vh;
    display: grid;
    place-items: center;
    min-width: 3.4vh;
    height: 3.4vh;
    padding: 0 0.6vh;
    border-radius: 9999px;
    background: var(--bg-inverse);
    color: var(--bg-base);
    font-size: 2vh;
    font-weight: 900;
    animation: pop-in 420ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
    animation-delay: calc(400ms + var(--i) * 90ms);
  }
  .ooo-tv-stamp {
    position: absolute;
    /* Top-left corner, opposite the accusation badge, so the name stays readable. */
    left: -2.2vh;
    top: -1.2vh;
    padding: 0.2vh 1vh;
    border-radius: 0.6vh;
    background: var(--game-accent-strong);
    color: #ffffff;
    font-family: var(--font-display);
    font-size: clamp(1rem, 3.4vh, 2rem);
    letter-spacing: 0.06em;
    line-height: 1.1;
    white-space: nowrap;
    transform: rotate(-12deg);
    animation: ooo-stamp 320ms cubic-bezier(0.2, 1.4, 0.4, 1) both;
  }
  @keyframes ooo-stamp {
    0% { opacity: 0; transform: rotate(-12deg) scale(2.2); }
    100% { opacity: 1; transform: rotate(-12deg) scale(1); }
  }
  .ooo-tv-name {
    max-width: 100%;
    margin-top: 0.4vh;
    font-size: clamp(0.8rem, 2.4vh, 1.4rem);
    font-weight: 800;
    color: var(--text-primary);
  }
  .ooo-tv-score {
    display: flex;
    flex-direction: column;
    align-items: center;
    opacity: 0;
    transform: translateY(0.8vh);
    transition: opacity 360ms ease, transform 360ms ease;
    transition-delay: calc(var(--i) * 60ms);
  }
  .ooo-tv-score.show { opacity: 1; transform: none; }
  .ooo-tv-points {
    display: inline-flex;
    align-items: center;
    gap: 0.3vw;
    font-family: var(--font-display);
    font-size: clamp(1.1rem, 4.2vh, 2.6rem);
    line-height: 1;
    color: var(--game-accent);
  }
  .ooo-tv-points.zero { color: var(--text-faint); }
  .ooo-tv-points.neg { color: var(--ooo-bad); }
  .ooo-tv-acc {
    display: inline-flex;
    align-items: center;
    gap: 0.3vw;
    font-size: clamp(0.7rem, 1.9vh, 1.1rem);
    font-weight: 700;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .ooo-tv-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1.6vw;
    width: min(80vw, 64rem);
    opacity: 0;
    transform: translateY(1.5vh);
    transition: opacity 420ms ease 200ms, transform 420ms ease 200ms;
  }
  .ooo-tv-actions.show { opacity: 1; transform: none; }
  .ooo-tv-action {
    padding: 1.4vh 1.4vw;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    text-align: center;
  }
  .ooo-tv-action.odd { border: 2px solid var(--game-accent); }
  .ooo-tv-action-text {
    margin-top: 0.4vh;
    font-size: clamp(1rem, 3.4vh, 2rem);
    font-weight: 800;
    color: var(--text-primary);
  }

  @media (prefers-reduced-motion: reduce) {
    .ooo-tv-suspect,
    .ooo-tv-bob { animation: none; }
    .ooo-tv-col.innocent .ooo-tv-avatar,
    .ooo-tv-col.odd .ooo-tv-avatar,
    .ooo-tv-suspect.lit .ooo-tv-face { transform: none; }
  }
</style>
