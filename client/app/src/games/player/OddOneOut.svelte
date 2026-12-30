<script lang="ts">
  /**
   * Phone game component for "Odd One Out" (registry-20).
   *
   * Sub-phases during `in_round`:
   *   prompt (secret card + "Got it!") → observing / paused (one stable play
   *   layout: timer, "I did it", vote list) → voting_final → results
   *
   * Every phone looks the same whatever its role (B): one card shell, hidden
   * until held ("hold to peek"); the same "I did it" button each window; the
   * same vote list (the odd ones vote too, as a decoy). Only the words on the
   * back of the card differ.
   *
   * Pass / Skip: the vote list ends with "Not sure? Pass" (costs the pass
   * penalty; not voting at all costs the same). Replay: once a window ends,
   * "Replay window n" opens a sheet that plays back when everyone tapped
   * "I did it" in it (the TV plays the same replay in the pause).
   *
   * Server messages listened:
   *   round_setup, assign_prompt, phase_info, voting_open, window_start,
   *   window_pause, voting_final, vote_confirmed, action_confirmed,
   *   window_replay, vote_count_update, round_result, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import Modal from "../../components/Modal.svelte";
  import type { IconName } from "../../lib/icons";
  import { vibrate, selectionHaptic, successHaptic, errorHaptic } from "../../lib/haptics";
  import {
    ordinal,
    phaseRemainingMs,
    phoneOutcome,
    replayPlayhead,
    signedPoints,
    tapTimeLabel,
    upsertReplay,
  } from "../shared/oddOneOut";
  import type {
    OooReplay,
    OooRole,
    OooRoundResults,
    OutcomeKind,
    PhoneOutcome,
    PlayerOutcome,
    VoteTarget,
  } from "../shared/oddOneOut";

  /** The phone replay plays a 10 s window in about 3.3 s. */
  const PHONE_REPLAY_SPEED = 3;

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister them. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Local state ────────────────────────────────────────────────────

  type SubPhase = "waiting" | "prompt" | "observing" | "paused" | "voting_final" | "results";
  let subPhase: SubPhase = "waiting";

  // Round setup
  let roundPlayers: VoteTarget[] = [];
  let totalWindows = 3;
  let votingOpensAfterWindow = 1;
  let passPenalty = 20;

  // Secret card
  let myRole: OooRole | "" = "";
  let myPrompt = "";
  /** G20-3: "Got it!" tapped (or restored by a resync) → show "waiting". */
  let acknowledged = false;
  let peeking = false;
  let hasPeeked = false;

  // Windows + timer (skew-tolerant: anchored to when each message arrives)
  let currentWindow = 0;
  let now = Date.now();
  let phaseEndAt = 0;
  let phaseTotalMs = 1;
  let ticker: ReturnType<typeof setInterval> | null = null;
  /** Bumped at each new window: replays the card's accent flash. */
  let windowCue = 0;
  /** Bumped when the last-chance vote starts: replays the header shake. */
  let finalCue = 0;

  // "I did it" (C)
  let doneWindows: number[] = [];
  let didSentFor = 0;
  let didRetryTimer: ReturnType<typeof setTimeout> | null = null;

  // Voting
  let votingOpen = false;
  let selectedSuspect: string | null = null;
  let voteSent = false;
  let myVote: string | null = null;
  // Pass / Skip
  let passSelected = false;
  let myPassed = false;
  let votesIn = 0;
  let totalVoters = 0;

  // Replays of finished windows (who tapped "I did it" when)
  let replays: OooReplay[] = [];
  let replayOpen = false;
  let replayWindow = 0;
  let replayStartedAt = 0;
  /** Newest window the player has opened — a newer one gets a "New" chip. */
  let replaySeen = 0;

  // Results
  let results: OooRoundResults | null = null;
  let outcome: PhoneOutcome | null = null;

  // Round skipped
  let roundSkipped = false;
  let skipReason = "";

  // ── Timer ─────────────────────────────────────────────────────────

  function startPhaseTimer(serverTimestamp: number, durationMs: number, totalMs: number | undefined) {
    const t = Date.now();
    now = t;
    phaseEndAt = t + phaseRemainingMs(t, serverTimestamp, durationMs);
    phaseTotalMs = Math.max(1, totalMs ?? durationMs);
  }

  // ── Message handlers ──────────────────────────────────────────────

  function onRoundSetup(data: {
    players: VoteTarget[];
    totalWindows: number;
    votingOpensAfterWindow: number;
    passPenalty?: number;
  }) {
    roundPlayers = data.players;
    totalWindows = data.totalWindows;
    votingOpensAfterWindow = data.votingOpensAfterWindow;
    if (typeof data.passPenalty === "number") passPenalty = data.passPenalty;
    // A new round (or a resync, which re-sends every finished window next).
    replays = [];
    replayOpen = false;
  }

  function onAssignPrompt(data: { role: string; prompt: string; windowCount: number; acknowledged?: boolean }) {
    const fresh = subPhase === "waiting" || subPhase === "results";
    myRole = data.role === "odd" ? "odd" : "normal";
    myPrompt = data.prompt;
    totalWindows = data.windowCount || totalWindows;
    acknowledged = !!data.acknowledged;
    if (acknowledged) hasPeeked = true;
    if (fresh) subPhase = "prompt";
  }

  function onPhaseInfo(data: { subPhase: string }) {
    if (data.subPhase === "prompt_acknowledge") subPhase = "prompt";
  }

  function onVotingOpen(data: { playerIds: VoteTarget[]; voterCount: number }) {
    votingOpen = true;
    roundPlayers = data.playerIds;
    myVote = null;
    myPassed = false;
    voteSent = false;
    selectedSuspect = null;
    passSelected = false;
    votesIn = 0;
    totalVoters = data.voterCount;
  }

  function onWindowStart(data: {
    windowNumber: number;
    durationMs: number;
    totalMs?: number;
    serverTimestamp: number;
    votingOpen?: boolean;
  }) {
    const isNewWindow = data.windowNumber !== currentWindow || subPhase !== "observing";
    subPhase = "observing";
    currentWindow = data.windowNumber;
    if (typeof data.votingOpen === "boolean") votingOpen = votingOpen || data.votingOpen;
    startPhaseTimer(data.serverTimestamp, data.durationMs, data.totalMs);
    if (isNewWindow) {
      // P7: a short buzz on EVERY phone (so it isn't a tell) — "act now".
      void vibrate(30);
      windowCue += 1;
      // Eyes up: a new window closes the replay sheet.
      replayOpen = false;
    }
  }

  function onWindowPause(data: { nextWindowIn: number; totalMs?: number; serverTimestamp: number; windowNumber?: number }) {
    subPhase = "paused";
    if (typeof data.windowNumber === "number" && data.windowNumber > 0) currentWindow = data.windowNumber;
    startPhaseTimer(data.serverTimestamp, data.nextWindowIn, data.totalMs);
  }

  function onVotingFinal(data: { durationMs: number; totalMs?: number; serverTimestamp: number; playerIds: VoteTarget[] }) {
    const isNew = subPhase !== "voting_final";
    subPhase = "voting_final";
    votingOpen = true;
    roundPlayers = data.playerIds;
    startPhaseTimer(data.serverTimestamp, data.durationMs, data.totalMs);
    if (isNew) finalCue += 1;
  }

  function onVoteConfirmed(data: { suspectId?: string | null; passed?: boolean } | undefined) {
    if (!data) return;
    if (data.passed === true) {
      const fresh = !myPassed;
      myPassed = true;
      voteSent = false;
      if (fresh) selectionHaptic();
      return;
    }
    if (typeof data.suspectId !== "string") return;
    const fresh = myVote === null;
    myVote = data.suspectId;
    voteSent = false;
    if (fresh) successHaptic();
  }

  function onWindowReplay(data: OooReplay | undefined) {
    if (!data || typeof data.window !== "number" || !Array.isArray(data.marks) || !Array.isArray(data.noReport)) return;
    replays = upsertReplay(replays, data);
  }

  function onActionConfirmed(data: { window: number; done: number[] }) {
    if (Array.isArray(data.done)) doneWindows = data.done;
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onRoundResult(data: OooRoundResults) {
    const firstShow = subPhase !== "results";
    subPhase = "results";
    results = data;
    votingOpen = false;
    peeking = false;
    replayOpen = false;
    outcome = phoneOutcome(data, me?.id ?? "");
    if (firstShow) {
      if (outcome.celebrate) successHaptic();
      else if (outcome.sting) errorHaptic();
    }
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Actions ───────────────────────────────────────────────────────

  function setPeek(on: boolean) {
    if (on === peeking) return;
    peeking = on;
    if (on) {
      hasPeeked = true;
      selectionHaptic();
    }
  }

  function startPeek(e: PointerEvent) {
    if (e.button > 0) return;
    const el = e.currentTarget as HTMLElement | null;
    try {
      el?.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events (tests, drivers) have no active pointer to capture.
    }
    setPeek(true);
  }

  function endPeek() {
    setPeek(false);
  }

  function peekKey(e: KeyboardEvent, down: boolean) {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    setPeek(down);
  }

  /** A long press must not open the browser's context menu / text callout. */
  function preventMenu(e: Event) {
    e.preventDefault();
  }

  function acknowledgePrompt() {
    if (acknowledged || !hasPeeked) return;
    acknowledged = true;
    room.send("game_input", { action: "acknowledge_prompt" });
  }

  function didIt() {
    if (!canConfirm) return;
    const w = currentWindow;
    didSentFor = w;
    room.send("game_input", { action: "did_action", window: w });
    // If the server didn't confirm (the window closed as it was tapped),
    // let the player try again rather than leaving the button stuck.
    if (didRetryTimer) clearTimeout(didRetryTimer);
    didRetryTimer = setTimeout(() => {
      didRetryTimer = null;
      if (didSentFor === w && !doneWindows.includes(w)) didSentFor = 0;
    }, 1500);
  }

  function selectSuspect(suspectId: string) {
    if (!votingOpen || ballotLocked || voteSent) return;
    selectedSuspect = selectedSuspect === suspectId ? null : suspectId;
    passSelected = false;
    selectionHaptic();
  }

  function selectPass() {
    if (!votingOpen || ballotLocked || voteSent) return;
    passSelected = !passSelected;
    selectedSuspect = null;
    selectionHaptic();
  }

  function castVote() {
    if (!votingOpen || ballotLocked || voteSent) return;
    if (passSelected) {
      voteSent = true;
      room.send("game_input", { action: "pass" });
      return;
    }
    if (!selectedSuspect) return;
    voteSent = true;
    room.send("game_input", { action: "vote", suspectId: selectedSuspect });
  }

  function openReplay(windowNumber?: number) {
    const target = windowNumber ?? replays[replays.length - 1]?.window ?? 0;
    if (!target) return;
    replayWindow = target;
    replayStartedAt = Date.now();
    now = replayStartedAt;
    replaySeen = Math.max(replaySeen, target);
    replayOpen = true;
  }

  function replayAgain() {
    replayStartedAt = Date.now();
    now = replayStartedAt;
  }

  function closeReplay() {
    replayOpen = false;
  }

  function playerName(id: string): string {
    return roundPlayers.find((p) => p.id === id)?.name ?? state.players.get(id)?.name ?? "?";
  }

  // ── Lifecycle ─────────────────────────────────────────────────────

  onMount(() => {
    // M21 (theme #1): a refresh mid-round missed `assign_prompt`/`window_start`;
    // ask the server to re-send our private role + the current window.
    requestRoundState(room);
    ticker = setInterval(() => {
      now = Date.now();
    }, 100);

    unsubs = [
      room.onMessage("round_setup", onRoundSetup),
      room.onMessage("assign_prompt", onAssignPrompt),
      room.onMessage("phase_info", onPhaseInfo),
      room.onMessage("voting_open", onVotingOpen),
      room.onMessage("window_start", onWindowStart),
      room.onMessage("window_pause", onWindowPause),
      room.onMessage("voting_final", onVotingFinal),
      room.onMessage("vote_confirmed", onVoteConfirmed),
      room.onMessage("action_confirmed", onActionConfirmed),
      room.onMessage("window_replay", onWindowReplay),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    ticker = null;
    if (didRetryTimer) clearTimeout(didRetryTimer);
    didRetryTimer = null;
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ───────────────────────────────────────────────────────

  $: tvConnected = !!state?.viewScreenConnected;
  $: roundLabel = getRoundProgressLabel(state);
  $: windowNumbers = Array.from({ length: Math.max(0, totalWindows) }, (_, i) => i + 1);
  $: timeLeftMs = Math.max(0, phaseEndAt - now);
  $: timeLeftSecs = Math.ceil(timeLeftMs / 1000);
  $: drainFrac = Math.min(1, timeLeftMs / phaseTotalMs);
  $: playing = subPhase === "observing" || subPhase === "paused" || subPhase === "voting_final";
  $: doneThis = currentWindow > 0 && doneWindows.includes(currentWindow);
  $: canConfirm = playing && currentWindow > 0 && !doneThis && didSentFor !== currentWindow;
  $: votablePlayers = roundPlayers.filter((p) => p.id !== me?.id);
  $: selectedName = votablePlayers.find((p) => p.id === selectedSuspect)?.name ?? "";
  $: myVoteName = roundPlayers.find((p) => p.id === myVote)?.name ?? "";
  $: ballotLocked = !!myVote || myPassed;
  $: lockLabel = passSelected
    ? `Pass (${signedPoints(-passPenalty)})`
    : selectedSuspect
      ? `Lock in: ${selectedName}`
      : votingOpen
        ? "Tap a player"
        : "Watch first";

  // Replay sheet
  $: latestReplay = replays.length ? replays[replays.length - 1] : null;
  $: replayIsNew = !!latestReplay && latestReplay.window > replaySeen;
  $: shownReplay = replays.find((r) => r.window === replayWindow) ?? latestReplay;
  $: replayT = shownReplay && replayOpen ? replayPlayhead(now - replayStartedAt, PHONE_REPLAY_SPEED, shownReplay.durationMs) : 0;
  $: replayDone = !!shownReplay && replayT >= shownReplay.durationMs;
  $: readyCount = [...state.players.values()].filter((p) => p.isConnected && p.isReady).length;
  $: connectedCount = [...state.players.values()].filter((p) => p.isConnected).length;
  $: roleWord = myRole === "odd" ? "Odd one out" : "Normal";
  $: roleHint = myRole === "odd" ? "Blend in — vote to stay hidden." : "Spot the odd action.";

  $: statusEyebrow =
    subPhase === "observing"
      ? `Window ${currentWindow} of ${totalWindows}`
      : subPhase === "paused"
        ? `Window ${currentWindow} done`
        : "Windows done";
  $: statusTitle =
    subPhase === "observing"
      ? votingOpen
        ? "Act & vote when ready"
        : "Act & watch the room!"
      : subPhase === "paused"
        ? "Next window…"
        : "Last chance to vote!";
  $: timerTestId = subPhase === "observing" ? "window-timer" : subPhase === "paused" ? "pause-timer" : "voting-timer";

  const OUTCOME_ICON: Record<OutcomeKind, IconName> = {
    caught: "target",
    fooled: "strike",
    passed: "pass",
    novote: "timer",
    survived: "crown",
    partial: "eye",
    busted: "boom",
    spectator: "flag",
  };

  $: mine = results && me ? (results.outcomes[me.id] as PlayerOutcome | undefined) : undefined;
  $: myTotal = results && me ? (results.scores[me.id] ?? mine?.total ?? 0) : 0;
  $: oddNames = results
    ? results.oddPlayerIds.map((id) => ({ id, name: results?.players.find((p) => p.id === id)?.name ?? "?" }))
    : [];

  interface BreakdownRow {
    label: string;
    points: number;
  }
  function breakdownRows(o: PlayerOutcome | undefined, r: OooRoundResults | null): BreakdownRow[] {
    if (!o || !r) return [];
    const windows = Math.max(1, r.windowsPlayed);
    const rows: BreakdownRow[] = [{ label: `Action · ${o.windowsDone}/${windows} windows`, points: o.actionPoints }];
    if (o.role === "odd") {
      const fooled = Math.max(0, r.normalVoterCount - o.spottedBy);
      rows.push({
        label: r.normalVoterCount > 0 ? `Fooled ${fooled}/${r.normalVoterCount} voters` : "No accusations",
        points: o.survivePoints,
      });
    } else if (o.correct) {
      rows.push({ label: "Correct vote", points: o.votePoints });
      if (o.speedRank > 0) rows.push({ label: `Speed bonus (${ordinal(o.speedRank)})`, points: o.speedPoints });
    } else if (o.votedFor) {
      rows.push({ label: "Wrong vote", points: 0 });
    }
    if (o.passed) {
      rows.push({ label: "Passed", points: o.passPoints });
    } else if (!o.votedFor && (o.passPoints !== 0 || o.role === "normal")) {
      rows.push({ label: o.passPoints !== 0 ? "No vote (pass)" : "No vote", points: o.passPoints });
    }
    return rows;
  }
  $: breakdown = breakdownRows(mine, results);
</script>

<div class="ooo-phone flex-1 flex flex-col items-center justify-center gap-5 p-5" data-testid="odd-one-out">

  {#if roundSkipped}
    <div class="w-full max-w-sm text-center space-y-3 animate-rise-in" data-testid="ooo-skipped">
      <IconTile name="flag" size="4rem" />
      <h2 class="display-title">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-4" role="status">
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
      <p class="text-app-muted font-semibold">Dealing secret cards…</p>
    </div>

  {:else if subPhase === "prompt"}
    <!-- B: the same card, button and copy for every role -->
    <div class="w-full max-w-sm space-y-4 text-center animate-rise-in">
      <div>
        <p class="eyebrow">{roundLabel}</p>
        <h2 class="display-title mt-1">Your secret card</h2>
        <p class="text-sm font-semibold text-app-muted mt-2">Keep your screen hidden.</p>
      </div>

      <button
        type="button"
        class="ooo-card"
        class:peeking
        aria-pressed={peeking}
        aria-label="Hold to peek at your secret card"
        data-testid="ooo-secret-card"
        data-no-haptic
        on:pointerdown={startPeek}
        on:pointerup={endPeek}
        on:pointercancel={endPeek}
        on:lostpointercapture={endPeek}
        on:blur={endPeek}
        on:keydown={(e) => peekKey(e, true)}
        on:keyup={(e) => peekKey(e, false)}
        on:contextmenu={preventMenu}
      >
        <span class="ooo-card-inner">
          <span class="ooo-face ooo-front" aria-hidden={peeking}>
            <IconTile name="mark-odd-one-out" size="5.5rem" />
            <span class="ooo-front-title">Hold to peek</span>
            <span class="ooo-front-sub"><Icon name="eye" /> Private</span>
          </span>
          <span class="ooo-face ooo-back" aria-hidden={!peeking}>
            <span class="eyebrow">You are</span>
            <span class="ooo-role">{roleWord}</span>
            <span class="ooo-action-label">Once per window:</span>
            <span class="ooo-action" data-testid="ooo-secret-action">{peeking ? myPrompt : ""}</span>
            <span class="ooo-hint">{roleHint}</span>
          </span>
        </span>
      </button>

      <p class="text-xs font-semibold text-app-faint">
        {totalWindows}×10s windows · vote after #{votingOpensAfterWindow}
      </p>

      {#if acknowledged}
        <div class="panel-solid p-4 animate-pop-in" data-testid="odd-one-out-ack-waiting">
          <p class="font-bold text-app-primary">Waiting for others…</p>
          <p class="text-sm text-app-muted mt-1">{readyCount}/{connectedCount} ready</p>
        </div>
      {:else}
        <button
          type="button"
          class="btn btn-lg btn-block ooo-cta"
          disabled={!hasPeeked}
          on:click={acknowledgePrompt}
          data-testid="ooo-got-it-btn"
        >{hasPeeked ? "Got it!" : "Peek first"}</button>
      {/if}
    </div>

  {:else if playing}
    <!-- G: one stable layout for windows, pauses and the last-chance vote -->
    <div class="w-full max-w-sm flex flex-col gap-3" data-testid="ooo-play">
      {#key finalCue}
        <div
          class="ooo-status panel-solid"
          class:final={subPhase === "voting_final"}
          class:animate-shake={subPhase === "voting_final" && finalCue > 0}
          data-testid="ooo-status"
          data-subphase={subPhase}
        >
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0">
              <p class="eyebrow">{statusEyebrow}</p>
              <p class="ooo-status-title">{statusTitle}</p>
            </div>
            <span class="ooo-timer" class:hurry={subPhase === "voting_final" && timeLeftSecs <= 5} data-testid={timerTestId}>{timeLeftSecs}</span>
          </div>
          <div class="mt-2 flex items-center gap-2">
            <span class="ooo-pips" aria-label="Window {currentWindow} of {totalWindows}">
              {#each windowNumbers as w}
                <span
                  class="ooo-pip"
                  class:done={w < currentWindow || (w === currentWindow && subPhase !== "observing")}
                  class:now={w === currentWindow && subPhase === "observing"}
                ></span>
              {/each}
            </span>
            <span class="ooo-drain" aria-hidden="true">
              <span class:pause={subPhase === "paused"} style="transform: scaleX({drainFrac})"></span>
            </span>
          </div>
        </div>
      {/key}

      <!-- The collapsed secret card: same shell, hold to see the action -->
      <button
        type="button"
        class="ooo-slim"
        class:peeking
        aria-pressed={peeking}
        aria-label="Hold to see your secret action"
        data-testid="ooo-secret-peek"
        data-no-haptic
        on:pointerdown={startPeek}
        on:pointerup={endPeek}
        on:pointercancel={endPeek}
        on:lostpointercapture={endPeek}
        on:blur={endPeek}
        on:keydown={(e) => peekKey(e, true)}
        on:keyup={(e) => peekKey(e, false)}
        on:contextmenu={preventMenu}
      >
        {#key windowCue}<span class="ooo-flash" aria-hidden="true"></span>{/key}
        <span class="ooo-slim-front" aria-hidden={peeking}><Icon name="eye" /> Hold to see your action</span>
        <span class="ooo-slim-back" aria-hidden={!peeking}>{peeking ? myPrompt : ""}</span>
      </button>

      <button
        type="button"
        class="btn btn-block ooo-cta"
        class:ooo-done={doneThis}
        class:animate-pop-in={doneThis}
        disabled={!canConfirm}
        on:click={didIt}
        data-testid="ooo-did-it-btn"
        data-done={doneThis}
      >
        {#if doneThis}
          <Icon name="check" mono /> Done for window {currentWindow}
        {:else}
          I did it · window {currentWindow}
        {/if}
      </button>

      {#if latestReplay}
        <button
          type="button"
          class="btn btn-secondary btn-block ooo-replay-btn"
          on:click={() => openReplay()}
          data-testid="ooo-replay-btn"
          data-window={latestReplay.window}
        >
          <Icon name="film" /> Replay window {latestReplay.window}
          {#if replayIsNew}<span class="chip chip-accent ooo-new" data-testid="ooo-replay-new">New</span>{/if}
        </button>
      {/if}

      <section class="ooo-vote panel-solid" class:locked={!votingOpen} aria-label="Vote">
        <div class="flex items-center justify-between gap-2">
          <p class="eyebrow">Who's the odd one?</p>
          {#if votingOpen}
            <span class="chip" data-testid="ooo-vote-count">{votesIn}/{totalVoters} votes in</span>
          {/if}
        </div>

        {#if !votingOpen}
          <p class="ooo-lookup" data-testid="ooo-vote-locked-hint">
            <span class="ooo-eye"><Icon name="eye" /></span> Eyes up — voting opens after window {votingOpensAfterWindow}
          </p>
        {/if}

        {#if myVote}
          <div class="ooo-voted animate-pop-in" data-testid="ooo-vote-locked">
            <IconTile name="vote" size="2.75rem" />
            <div class="min-w-0 flex-1 text-left">
              <p class="eyebrow">Vote locked</p>
              <p class="font-bold text-app-primary truncate">You accused {myVoteName}</p>
            </div>
            <Icon name="check" size={26} />
          </div>
        {:else if myPassed}
          <div class="ooo-voted passed animate-pop-in" data-testid="ooo-pass-locked">
            <IconTile name="pass" size="2.75rem" />
            <div class="min-w-0 flex-1 text-left">
              <p class="eyebrow">Ballot locked</p>
              <p class="font-bold text-app-primary">You passed <span class="text-app-muted">({signedPoints(-passPenalty)})</span></p>
            </div>
            <Icon name="check" size={26} />
          </div>
        {:else}
          <div class="ooo-suspects" class:two-col={votablePlayers.length > 6}>
            {#each votablePlayers as p (p.id)}
              <button
                type="button"
                class="ooo-suspect"
                class:selected={selectedSuspect === p.id}
                aria-pressed={selectedSuspect === p.id}
                disabled={!votingOpen || voteSent}
                on:click={() => selectSuspect(p.id)}
                data-testid="ooo-vote-option"
                data-player-id={p.id}
              >
                <PlayerIcon player={state.players.get(p.id)} size={28} />
                <span class="truncate">{p.name}</span>
              </button>
            {/each}
            <!-- Pass / Skip: abstain, at a cost (not voting costs the same) -->
            <button
              type="button"
              class="ooo-pass"
              class:selected={passSelected}
              aria-pressed={passSelected}
              disabled={!votingOpen || voteSent}
              on:click={selectPass}
              data-testid="ooo-pass-option"
            >
              <Icon name="pass" />
              <span class="min-w-0 flex-1 truncate">Not sure? Pass</span>
              <span class="ooo-pass-cost">{signedPoints(-passPenalty)}</span>
            </button>
          </div>
          <div class="ooo-lock-wrap">
            <button
              type="button"
              class="btn btn-block ooo-cta"
              disabled={!votingOpen || (!selectedSuspect && !passSelected) || voteSent}
              on:click={castVote}
              data-testid="ooo-lock-vote-btn"
              data-pass={passSelected}
            >
              <Icon name={passSelected ? "pass" : "vote"} mono />
              {lockLabel}
            </button>
          </div>
        {/if}
      </section>
    </div>

  {:else if subPhase === "results"}
    <div class="w-full max-w-sm space-y-3 text-center" data-testid="ooo-results">
      {#if state.isPracticeRound}
        <span class="chip" data-testid="ooo-practice">Practice round — no points</span>
      {/if}

      {#if results && outcome}
        <div
          class="ooo-outcome panel-solid {outcome.kind}"
          class:animate-pop-in={!outcome.sting}
          class:animate-shake={outcome.sting}
          data-testid="ooo-outcome"
          data-outcome={outcome.kind}
        >
          <IconTile name={OUTCOME_ICON[outcome.kind]} size="3.5rem" />
          <p class="ooo-outcome-title">{outcome.headline}</p>
          <p class="ooo-outcome-points wordmark" class:zero={myTotal <= 0} class:neg={myTotal < 0}>{signedPoints(myTotal)}</p>
          <p class="text-sm font-semibold text-app-secondary">{outcome.detail}</p>
        </div>

        {#if !tvConnected}
          <div class="panel-solid p-4 space-y-3 animate-rise-in" style="animation-delay: 120ms">
            <p class="eyebrow">{oddNames.length > 1 ? "The odd ones out" : "The odd one out"}</p>
            <div class="flex flex-wrap justify-center gap-2">
              {#each oddNames as o (o.id)}
                <span class="ooo-odd-chip">
                  <PlayerIcon player={state.players.get(o.id)} size={26} />
                  <span class="truncate">{o.name}</span>
                </span>
              {/each}
            </div>
            <div class="grid grid-cols-2 gap-2 text-left">
              <div class="ooo-reveal-card">
                <p class="eyebrow">Everyone else</p>
                <p class="font-bold text-app-primary">{results.promptPair.normal}</p>
              </div>
              <div class="ooo-reveal-card odd">
                <p class="eyebrow">Odd one</p>
                <p class="font-bold text-app-primary">{results.promptPair.odd}</p>
              </div>
            </div>
          </div>
        {/if}

        {#if breakdown.length}
          <ul class="panel-solid ooo-breakdown animate-rise-in" style="animation-delay: 220ms" data-testid="ooo-breakdown">
            {#each breakdown as row}
              <li>
                <span>{row.label}</span>
                <span class="font-mono font-bold" class:text-app-faint={row.points === 0} class:ooo-neg={row.points < 0}>{signedPoints(row.points)}</span>
              </li>
            {/each}
          </ul>
        {/if}

        {#if tvConnected}
          <p class="eyebrow inline-flex items-center justify-center gap-1.5"><Icon name="tv" /> Full reveal on the TV</p>
        {/if}
      {/if}
    </div>
    {#if outcome?.celebrate}
      <Confetti count={60} />
    {/if}
  {/if}

  {#if replayOpen && shownReplay && playing}
    <Modal title="Replay · window {shownReplay.window}" testId="ooo-replay-sheet" on:close={closeReplay}>
      <!-- Portaled to <body>: the game's colours are re-declared on .ooo-rp. -->
      <div class="ooo-rp" data-window={shownReplay.window} data-done={replayDone}>
        <p class="text-sm font-semibold text-app-muted">When everyone tapped “I did it”:</p>

        {#if replays.length > 1}
          <div class="ooo-rp-tabs" role="group" aria-label="Choose a window">
            {#each replays as r (r.window)}
              <button
                type="button"
                class="ooo-rp-tab"
                class:on={r.window === shownReplay.window}
                aria-pressed={r.window === shownReplay.window}
                on:click={() => openReplay(r.window)}
                data-testid="ooo-replay-tab"
                data-window={r.window}
              >Window {r.window}</button>
            {/each}
          </div>
        {/if}

        <div class="ooo-rp-track" aria-hidden="true">
          <span class="ooo-rp-fill" style="transform: scaleX({replayT / shownReplay.durationMs})"></span>
          {#each shownReplay.marks as m (m.id)}
            <span
              class="ooo-rp-tick"
              class:lit={m.atMs <= replayT}
              style="left: {Math.min(100, (m.atMs / shownReplay.durationMs) * 100)}%"
            ></span>
          {/each}
        </div>
        <div class="ooo-rp-scale" aria-hidden="true"><span>0 s</span><span>5 s</span><span>10 s</span></div>

        <ol class="ooo-rp-list" data-testid="ooo-replay-list">
          {#each shownReplay.marks as m (m.id)}
            <li
              class="ooo-rp-row"
              class:lit={m.atMs <= replayT || replayDone}
              data-testid="ooo-replay-mark"
              data-player-id={m.id}
            >
              <span class="ooo-rp-time">{tapTimeLabel(m.atMs, shownReplay.durationMs)}</span>
              <PlayerIcon player={state.players.get(m.id)} size={26} />
              <span class="min-w-0 flex-1 truncate">{playerName(m.id)}{m.id === me?.id ? " (you)" : ""}</span>
            </li>
          {/each}
          {#each shownReplay.noReport as id (id)}
            <li class="ooo-rp-row none" class:lit={replayDone} data-testid="ooo-replay-none" data-player-id={id}>
              <span class="ooo-rp-time">—</span>
              <PlayerIcon player={state.players.get(id)} size={26} />
              <span class="min-w-0 flex-1 truncate">{playerName(id)}{id === me?.id ? " (you)" : ""} · no tap</span>
            </li>
          {/each}
        </ol>

        <div class="ooo-rp-actions">
          <button type="button" class="btn btn-secondary" on:click={replayAgain} data-testid="ooo-replay-again">
            <Icon name="refresh" /> Play again
          </button>
          <button type="button" class="btn ooo-cta" on:click={closeReplay} data-testid="ooo-replay-close">
            {votingOpen ? "Back to voting" : "Done"}
          </button>
        </div>
      </div>
    </Modal>
  {/if}
</div>

<style>
  .ooo-phone {
    --game-accent: #ff6bb0;
    --game-accent-strong: #be2f84;
    --ooo-edge: #7d1554;
    --ooo-card-grad: linear-gradient(150deg, #a12a78 0%, #7a2fd0 100%);
    --ooo-good: #4ade80;
    --ooo-bad: #ffb4bd;
  }
  :global(.light) .ooo-phone {
    --game-accent: #b81d72;
    --ooo-good: #166534;
    --ooo-bad: #a1132a;
  }

  /* N: tactile accent buttons — white on #be2f84 is 5.3:1. */
  .ooo-cta {
    --btn-depth: 4px;
    --btn-edge: var(--ooo-edge);
    color: #ffffff;
    background-color: var(--game-accent-strong);
    background-image: linear-gradient(180deg, rgba(255, 255, 255, 0.16), rgba(255, 255, 255, 0) 55%);
    text-shadow: 0 1px 0 rgba(60, 0, 30, 0.35);
  }
  .ooo-cta.ooo-done:disabled {
    opacity: 0.85;
    filter: none;
  }

  /* ── Secret card (hold to peek) ───────────────────────────────── */
  .ooo-card {
    display: block;
    width: 100%;
    height: 19rem;
    perspective: 1200px;
    border-radius: var(--radius-lg);
    touch-action: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
    cursor: pointer;
  }
  .ooo-card:focus-visible { outline: none; box-shadow: var(--ring-focus); }
  .ooo-card-inner {
    position: relative;
    display: block;
    width: 100%;
    height: 100%;
    transform-style: preserve-3d;
    transition: transform 280ms cubic-bezier(0.3, 0.7, 0.3, 1.1);
  }
  .ooo-card.peeking .ooo-card-inner { transform: rotateY(180deg); }
  .ooo-face {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    padding: 1.25rem;
    border-radius: var(--radius-lg);
    backface-visibility: hidden;
    -webkit-backface-visibility: hidden;
  }
  .ooo-front {
    color: #ffffff;
    background-image: radial-gradient(120% 80% at 0% 0%, rgba(255, 255, 255, 0.18), rgba(255, 255, 255, 0) 55%), var(--ooo-card-grad);
    box-shadow: 0 6px 0 0 var(--ooo-edge), 0 24px 44px -24px rgba(190, 47, 132, 0.8);
  }
  .ooo-front-title {
    font-family: var(--font-display);
    font-size: 2.4rem;
    line-height: 1;
    letter-spacing: 0.04em;
  }
  .ooo-front-sub {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.9rem;
    font-weight: 700;
    color: rgba(255, 255, 255, 0.92);
  }
  .ooo-back {
    transform: rotateY(180deg);
    color: var(--text-primary);
    background-color: var(--bg-surface);
    border: 2px solid var(--game-accent);
    box-shadow: 0 6px 0 0 var(--ooo-edge);
  }
  .ooo-role {
    font-family: var(--font-display);
    font-size: 2.6rem;
    line-height: 0.95;
    letter-spacing: 0.04em;
    color: var(--game-accent);
  }
  .ooo-action-label {
    margin-top: 0.4rem;
    font-size: 0.8rem;
    font-weight: 700;
    color: var(--text-muted);
  }
  .ooo-action {
    min-height: 3.6rem;
    font-size: 1.45rem;
    font-weight: 800;
    line-height: 1.2;
    letter-spacing: -0.01em;
  }
  .ooo-hint {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-secondary);
  }

  /* ── Play layout ──────────────────────────────────────────────── */
  .ooo-status {
    padding: 0.85rem 1rem;
    border-color: color-mix(in srgb, var(--game-accent) 40%, var(--border-default));
  }
  .ooo-status.final { border-color: var(--game-accent); }
  .ooo-status-title {
    margin-top: 0.1rem;
    font-size: 1.05rem;
    font-weight: 800;
    line-height: 1.2;
    color: var(--text-primary);
  }
  .ooo-timer {
    flex: none;
    min-width: 3.25rem;
    text-align: right;
    font-family: var(--font-display);
    font-size: 3rem;
    line-height: 1;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }
  .ooo-timer.hurry { color: var(--game-accent); }
  .ooo-pips { display: inline-flex; gap: 0.3rem; flex: none; }
  .ooo-pip {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
    transform: scale(0.75);
    transition: transform 200ms ease, background-color 200ms ease;
  }
  .ooo-pip.done { background: var(--text-faint); transform: scale(0.85); }
  .ooo-pip.now { background: var(--game-accent); transform: scale(1); }
  .ooo-drain {
    position: relative;
    flex: 1;
    height: 0.45rem;
    overflow: hidden;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
  }
  .ooo-drain > span {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 100ms linear;
  }
  .ooo-drain > span.pause { background: var(--text-faint); }

  .ooo-slim {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 3.5rem;
    padding: 0.6rem 1rem;
    overflow: hidden;
    border-radius: var(--radius-md);
    color: #ffffff;
    background-image: var(--ooo-card-grad);
    box-shadow: 0 4px 0 0 var(--ooo-edge);
    font-weight: 800;
    touch-action: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-touch-callout: none;
    cursor: pointer;
    transition: transform 90ms ease, box-shadow 90ms ease;
  }
  .ooo-slim:focus-visible { outline: none; box-shadow: 0 4px 0 0 var(--ooo-edge), var(--ring-focus); }
  .ooo-slim.peeking { transform: translateY(3px); box-shadow: 0 1px 0 0 var(--ooo-edge); }
  .ooo-slim-front,
  .ooo-slim-back {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    transition: opacity 140ms ease, transform 180ms ease;
  }
  .ooo-slim-back {
    position: absolute;
    inset: 0;
    justify-content: center;
    padding: 0 1rem;
    font-size: 1.1rem;
    text-align: center;
    opacity: 0;
    transform: translateY(40%);
  }
  .ooo-slim.peeking .ooo-slim-front { opacity: 0; transform: translateY(-40%); }
  .ooo-slim.peeking .ooo-slim-back { opacity: 1; transform: translateY(0); }
  .ooo-flash {
    position: absolute;
    inset: 0;
    background: rgba(255, 255, 255, 0.55);
    opacity: 0;
    pointer-events: none;
    animation: ooo-flash 450ms ease-out;
  }
  @keyframes ooo-flash {
    0% { opacity: 0.7; }
    100% { opacity: 0; }
  }

  .ooo-vote {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding: 0.85rem;
  }
  .ooo-lookup {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-secondary);
  }
  .ooo-eye { display: inline-flex; font-size: 1.35rem; animation: ooo-blink 1.6s ease-in-out infinite; }
  @keyframes ooo-blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  .ooo-suspects { display: grid; gap: 0.45rem; transition: opacity 200ms ease; }
  .ooo-suspects.two-col { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ooo-vote.locked .ooo-suspects { opacity: 0.55; }
  .ooo-suspect {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 3rem;
    padding: 0.45rem 0.7rem;
    border-radius: var(--radius-sm);
    border: 2px solid var(--border-default);
    background: var(--bg-surface-alt);
    color: var(--text-secondary);
    font-weight: 700;
    text-align: left;
    transition: transform 120ms ease, border-color 160ms ease, background-color 160ms ease;
  }
  .ooo-suspect:active:not(:disabled) { transform: scale(0.97); }
  .ooo-suspect.selected {
    border-color: var(--game-accent);
    background: color-mix(in srgb, var(--game-accent) 16%, var(--bg-surface-alt));
    color: var(--text-primary);
    transform: scale(1.02);
  }
  .ooo-suspect:disabled { cursor: not-allowed; }
  .ooo-lock-wrap {
    position: sticky;
    bottom: 0.5rem;
    z-index: 1;
  }
  .ooo-pass {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-height: 2.75rem;
    padding: 0.4rem 0.7rem;
    border-radius: var(--radius-sm);
    border: 2px dashed var(--border-strong, var(--border-default));
    background: transparent;
    color: var(--text-secondary);
    font-weight: 700;
    text-align: left;
    transition: transform 120ms ease, border-color 160ms ease, background-color 160ms ease;
  }
  .ooo-pass:active:not(:disabled) { transform: scale(0.97); }
  .ooo-pass.selected {
    border-style: solid;
    border-color: var(--game-accent);
    background: color-mix(in srgb, var(--game-accent) 10%, var(--bg-surface-alt));
    color: var(--text-primary);
  }
  .ooo-pass:disabled { cursor: not-allowed; }
  .ooo-pass-cost {
    flex: none;
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 0.85rem;
    font-weight: 800;
    color: var(--ooo-bad);
  }
  .ooo-replay-btn {
    min-height: 2.75rem;
    padding: 0.45rem 1rem;
    font-size: 0.92rem;
  }
  .ooo-new {
    margin-left: 0.15rem;
    animation: ooo-blink 1.6s ease-in-out infinite;
  }
  .ooo-neg { color: var(--ooo-bad); }
  .ooo-voted {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-md);
    border: 1px solid color-mix(in srgb, var(--game-accent) 45%, var(--border-default));
    background: color-mix(in srgb, var(--game-accent) 10%, var(--bg-surface-alt));
  }

  .ooo-voted.passed {
    border-style: dashed;
    border-color: var(--border-default);
    background: var(--bg-surface-alt);
  }

  /* ── Replay sheet (portaled: re-declare the game colours) ─────── */
  .ooo-rp {
    --game-accent: #ff6bb0;
    --game-accent-strong: #be2f84;
    --ooo-edge: #7d1554;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  :global(.light) .ooo-rp { --game-accent: #b81d72; }
  .ooo-rp-tabs { display: flex; gap: 0.4rem; }
  .ooo-rp-tab {
    flex: 1;
    min-height: 2.75rem;
    border-radius: 9999px;
    border: 2px solid var(--border-default);
    background: var(--bg-surface-alt);
    color: var(--text-secondary);
    font-weight: 800;
    font-size: 0.9rem;
    transition: border-color 160ms ease, background-color 160ms ease;
  }
  .ooo-rp-tab.on {
    border-color: var(--game-accent);
    color: var(--text-primary);
    background: color-mix(in srgb, var(--game-accent) 14%, var(--bg-surface-alt));
  }
  .ooo-rp-track {
    position: relative;
    height: 0.9rem;
    margin-top: 0.25rem;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
  }
  .ooo-rp-fill {
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: color-mix(in srgb, var(--game-accent) 45%, transparent);
    transform-origin: left center;
    transition: transform 100ms linear;
  }
  .ooo-rp-tick {
    position: absolute;
    top: -0.3rem;
    bottom: -0.3rem;
    width: 0.3rem;
    margin-left: -0.15rem;
    border-radius: 9999px;
    background: var(--text-faint);
    transform: scaleY(0.6);
    transition: transform 220ms cubic-bezier(0.2, 0.9, 0.3, 1.4), background-color 160ms ease;
  }
  .ooo-rp-tick.lit { background: var(--game-accent); transform: scaleY(1); }
  .ooo-rp-scale {
    display: flex;
    justify-content: space-between;
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--text-faint);
  }
  .ooo-rp-list { display: flex; flex-direction: column; gap: 0.35rem; }
  .ooo-rp-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.35rem 0.6rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-weight: 700;
    color: var(--text-primary);
    opacity: 0.35;
    transform: translateX(-0.4rem);
    transition: opacity 200ms ease, transform 240ms cubic-bezier(0.2, 0.9, 0.3, 1.3), border-color 200ms ease;
  }
  .ooo-rp-row.lit { opacity: 1; transform: none; border-color: color-mix(in srgb, var(--game-accent) 55%, var(--border-default)); }
  .ooo-rp-row.none.lit { opacity: 0.7; border-style: dashed; border-color: var(--border-default); }
  .ooo-rp-time {
    flex: none;
    width: 3.2rem;
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 0.85rem;
    font-weight: 800;
    color: var(--text-secondary);
  }
  .ooo-rp-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem;
    margin-top: 0.25rem;
  }

  /* ── Results ──────────────────────────────────────────────────── */
  .ooo-outcome {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.35rem;
    padding: 1.25rem 1rem;
    border-width: 2px;
  }
  .ooo-outcome.caught,
  .ooo-outcome.survived { border-color: var(--ooo-good); }
  .ooo-outcome.fooled,
  .ooo-outcome.busted { border-color: var(--ooo-bad); }
  .ooo-outcome-title {
    font-family: var(--font-display);
    font-size: 2.3rem;
    line-height: 1;
    letter-spacing: 0.03em;
    color: var(--text-primary);
  }
  .ooo-outcome.caught .ooo-outcome-title,
  .ooo-outcome.survived .ooo-outcome-title { color: var(--ooo-good); }
  .ooo-outcome.fooled .ooo-outcome-title,
  .ooo-outcome.busted .ooo-outcome-title { color: var(--ooo-bad); }
  .ooo-outcome-points {
    font-size: 3.5rem;
    line-height: 1;
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
  .ooo-outcome-points.zero {
    background: none;
    color: var(--text-faint);
  }
  .ooo-outcome-points.neg { color: var(--ooo-bad); }
  .ooo-odd-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    max-width: 100%;
    padding: 0.3rem 0.75rem 0.3rem 0.35rem;
    border-radius: 9999px;
    border: 2px solid var(--game-accent);
    background: color-mix(in srgb, var(--game-accent) 12%, var(--bg-surface-alt));
    font-weight: 800;
    color: var(--text-primary);
  }
  .ooo-reveal-card {
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .ooo-reveal-card.odd { border: 2px solid var(--game-accent); }
  .ooo-breakdown {
    padding: 0.5rem 1rem;
    text-align: left;
  }
  .ooo-breakdown li {
    display: flex;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.4rem 0;
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .ooo-breakdown li + li { border-top: 1px solid var(--border-default); }

  @media (prefers-reduced-motion: reduce) {
    /* No 3D flip: swap faces with a fade. */
    .ooo-card-inner { transform-style: flat; transition: none; }
    .ooo-card.peeking .ooo-card-inner { transform: none; }
    .ooo-back { transform: none; opacity: 0; }
    .ooo-front { opacity: 1; }
    .ooo-card.peeking .ooo-back { opacity: 1; }
    .ooo-card.peeking .ooo-front { opacity: 0; }
    .ooo-slim-back,
    .ooo-slim.peeking .ooo-slim-front { transform: none; }
    .ooo-eye,
    .ooo-new { animation: none; }
    .ooo-rp-row { transform: none; }
  }
</style>
