<script lang="ts">
  /**
   * Phone game component for "Hot Potato" (registry-07).
   *
   * One physical phone IS the potato for the round. It shows who to pass to;
   * the receiver taps Accept on it. Everyone else's phone shows the chase
   * (who has it, who it's heading to) until the BOOM. Then the bystanders
   * vote from their own phones: the holder and the receiver are on trial and
   * don't vote, and the potato phone only votes once its owner has it back.
   *
   * Server messages listened:
   *   potato_round_start, potato_target, potato_show_target, potato_heat,
   *   potato_accepted, potato_pass_disputed, potato_play_sound,
   *   potato_exploded, potato_vote_start, potato_reclaimed,
   *   potato_vote_confirmed, potato_vote_update, potato_result, round_skipped
   *
   * Client actions sent:
   *   { action: "potato_accept", passNumber }
   *   { action: "potato_not_me" }
   *   { action: "potato_reclaim" }
   *   { action: "potato_vote", targetId }
   */
  import { onMount, onDestroy } from "svelte";
  import { requestRoundState } from "../roundStateSync";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import {
    vibrate,
    impactHaptic,
    successHaptic,
    warningHaptic,
    errorHaptic,
    selectionHaptic,
  } from "../../lib/haptics";
  import { isNativeApp } from "../../lib/native";
  import Icon from "../../components/Icon.svelte";
  import PotatoBoom from "../shared/PotatoBoom.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import {
    installAudioUnlock,
    unlockPotatoAudio,
    playBoom,
    playPass,
    playTick,
  } from "../shared/hotPotatoFx";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];
  let removeAudioUnlock: () => void = () => {};

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "i_am_potato"    // My phone is the potato — showing pass target
    | "spectating"     // My phone is NOT the potato — watching
    | "exploded"       // The BOOM (held ~3 s by the server)
    | "voting"         // Bystanders vote: blame the holder or the target?
    | "results";       // Round results

  type Verdict = "vote" | "tie" | "no_votes" | "no_jury";

  let subPhase: SubPhase = "waiting";

  // ── Potato device state ────────────────────────────────────────

  let iAmPotatoDevice = false;
  let potatoDeviceName = "";

  // ── Pass target shown on the potato phone ─────────────────────

  let targetId = "";
  let targetName = "";
  let passNumber = 0;
  let lastAcceptorName = "";
  let lastHandoffMs = 0;
  /** Bumped on each accepted pass on this potato phone (check-mark flash). */
  let acceptFlash = 0;

  // Who has it and where it's heading (shared with every phone and the TV).
  let holderId = "";
  let holderName = "";
  let headingId = "";
  let headingName = "";

  // ── Heat (coarse fuse level from the server, 0–3) ──────────────

  let heat = 0;
  const TICK_MS = [0, 640, 400, 220];
  let tickTimer: ReturnType<typeof setTimeout> | null = null;

  // G07-1: when the potato says I took it but I didn't (the holder tapped my
  // name themselves), my own phone can undo the pass for a few seconds.
  let canDispute = false;
  let disputeTimer: ReturnType<typeof setTimeout> | null = null;
  let disputeNotice = "";
  let disputeKey = 0;
  let disputeNoticeTimer: ReturnType<typeof setTimeout> | null = null;

  function setDisputable(ms: number) {
    if (disputeTimer) { clearTimeout(disputeTimer); disputeTimer = null; }
    canDispute = ms > 0;
    if (canDispute) disputeTimer = setTimeout(() => (canDispute = false), ms);
  }

  // G07-1: the server ignores an accept within MIN_PASS_INTERVAL_MS of the
  // target being shown, and one naming a pass that already happened. Mirror
  // that here so a double-tap can't fire a second accept, and re-enable the
  // button if the server didn't move the potato on.
  const MIN_PASS_INTERVAL_MS = 1200;
  const ACCEPT_RETRY_MS = 2000;
  let acceptLocked = false;
  let acceptLockTimer: ReturnType<typeof setTimeout> | null = null;

  function lockAccept(ms: number) {
    acceptLocked = true;
    if (acceptLockTimer) clearTimeout(acceptLockTimer);
    acceptLockTimer = setTimeout(() => {
      acceptLocked = false;
      acceptLockTimer = null;
    }, ms);
  }

  // ── Explosion state ────────────────────────────────────────────

  let explodedHolderId = "";
  let explodedHolderName = "";
  let explodedTargetId = "";
  let explodedTargetName = "";
  let explodedPassCount = 0;
  /** False when nobody neutral is left to vote: the holder takes the hit straight away. */
  let explodedJuryExpected = true;
  /** The potato phone's full-screen BOOM takeover (~1.6 s). */
  let boomTakeover = false;
  let takeoverTimer: ReturnType<typeof setTimeout> | null = null;
  let hapticTimers: ReturnType<typeof setTimeout>[] = [];

  // ── Voting state ───────────────────────────────────────────────

  let voteHolderId = "";
  let voteHolderName = "";
  let voteTargetId = "";
  let voteTargetName = "";
  let votePotatoDeviceId = "";
  let votePotatoDeviceName = "";
  let voterIds: string[] = [];
  let votingTimeLeft = 0;
  let votingEndTime = 0;
  let votingTimer: ReturnType<typeof setInterval> | null = null;
  let myVote: string | null = null;
  let voteConfirmed = false;
  let votesIn = 0;
  let totalVoters = 0;

  // The potato phone's owner takes it back (hold to confirm) before it votes.
  const RECLAIM_HOLD_MS = 900;
  let reclaimed = false;
  let reclaimSent = false;
  let holding = false;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Results state ──────────────────────────────────────────────

  let resultLoserName = "";
  let resultLoserId = "";
  let resultLoserPenalty = 0;
  let resultScores: Record<string, number> = {};
  let resultPassCount = 0;
  let resultHolderVotes = 0;
  let resultTargetVotes = 0;
  let resultVerdict: Verdict = "vote";
  let resultFastestId: string | null = null;
  let resultFastestName: string | null = null;
  let resultFastestAvgMs = 0;
  let resultFastestBonus = 0;
  let resultPractice = false;

  // ── Round skipped ──────────────────────────────────────────────

  let roundSkipped = false;
  let skipReason = "";

  // ── Helpers ────────────────────────────────────────────────────

  function stopTicking() {
    if (tickTimer) { clearTimeout(tickTimer); tickTimer = null; }
  }

  /** The potato phone ticks like a bomb once it heats up, faster each level. */
  function scheduleTick() {
    stopTicking();
    if (!iAmPotatoDevice || subPhase !== "i_am_potato" || heat < 1) return;
    tickTimer = setTimeout(() => {
      playTick(heat);
      if (heat >= 3) impactHaptic("light");
      scheduleTick();
    }, TICK_MS[heat] ?? 220);
  }

  function cancelHold() {
    holding = false;
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
  }

  function clearAllTimers() {
    if (votingTimer) { clearInterval(votingTimer); votingTimer = null; }
    if (acceptLockTimer) { clearTimeout(acceptLockTimer); acceptLockTimer = null; }
    if (disputeTimer) { clearTimeout(disputeTimer); disputeTimer = null; }
    if (disputeNoticeTimer) { clearTimeout(disputeNoticeTimer); disputeNoticeTimer = null; }
    stopTicking();
    cancelHold();
  }

  function clearBoomTimers() {
    if (takeoverTimer) { clearTimeout(takeoverTimer); takeoverTimer = null; }
    for (const t of hapticTimers) clearTimeout(t);
    hapticTimers = [];
  }

  /** `players` is passed (not read from `state`) so the template re-renders when it changes. */
  function playerById(
    players: Map<string, PlayerState> | undefined,
    id: string,
    fallbackName: string,
  ): Pick<PlayerState, "name" | "iconDesign" | "iconEmoji" | "iconText" | "iconBgColor"> {
    return players?.get(id) ?? { name: fallbackName, iconDesign: "", iconEmoji: "", iconText: "", iconBgColor: "" };
  }

  function seconds(ms: number): string {
    return (ms / 1000).toFixed(1);
  }

  function verdictLine(verdict: Verdict, holderVotes: number, targetVotes: number): string {
    switch (verdict) {
      case "tie":
        return `Tied ${holderVotes}–${targetVotes}: a tie goes against the holder`;
      case "no_votes":
        return "Nobody voted, so the holder takes the hit";
      case "no_jury":
        return "Nobody else to judge, so the holder takes the hit";
      default:
        return `${holderVotes} blamed the holder · ${targetVotes} blamed the receiver`;
    }
  }

  // ── Actions ────────────────────────────────────────────────────

  function acceptPotato() {
    unlockPotatoAudio();
    if (subPhase !== "i_am_potato" || acceptLocked) return;
    lockAccept(ACCEPT_RETRY_MS);
    room.send("game_input", { action: "potato_accept", passNumber });
  }

  function disputePass() {
    unlockPotatoAudio();
    if (!canDispute) return;
    setDisputable(0);
    room.send("game_input", { action: "potato_not_me" });
  }

  function castVote(tid: string) {
    unlockPotatoAudio();
    if (myVote || voteConfirmed) return;
    myVote = tid;
    selectionHaptic();
    room.send("game_input", { action: "potato_vote", targetId: tid });
  }

  function completeReclaim() {
    cancelHold();
    if (reclaimSent) return;
    reclaimSent = true;
    successHaptic();
    room.send("game_input", { action: "potato_reclaim" });
  }

  function startHold(event: PointerEvent) {
    unlockPotatoAudio();
    if (reclaimSent) return;
    holding = true;
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = setTimeout(completeReclaim, RECLAIM_HOLD_MS);
    const el = event.currentTarget as HTMLElement | null;
    try { el?.setPointerCapture?.(event.pointerId); } catch { /* not capturable */ }
  }

  /** Keyboard activation (Enter/Space) confirms at once. */
  function onReclaimClick(event: MouseEvent) {
    if (event.detail === 0) completeReclaim();
  }

  // ── Message handlers ───────────────────────────────────────────

  function onPotatoRoundStart(data: {
    potatoDeviceId: string;
    potatoDeviceName: string;
  }) {
    // Reset round state
    roundSkipped = false;
    lastAcceptorName = "";
    lastHandoffMs = 0;
    passNumber = 0;
    myVote = null;
    voteConfirmed = false;
    heat = 0;
    acceptFlash = 0;
    setDisputable(0);
    disputeNotice = "";
    clearBoomTimers();
    boomTakeover = false;

    const wasDevice = iAmPotatoDevice && subPhase === "i_am_potato";
    iAmPotatoDevice = data.potatoDeviceId === me?.id;
    potatoDeviceName = data.potatoDeviceName;

    if (iAmPotatoDevice) {
      subPhase = "i_am_potato";
      // Alert: you are the potato! (skip on a resync of the same round)
      if (!wasDevice) {
        void vibrate([200, 100, 200, 100, 200]);
        if (isNativeApp) impactHaptic("medium");
      }
    } else {
      subPhase = "spectating";
    }
  }

  function onPotatoTarget(data: {
    holderId: string;
    holderName: string;
    targetId: string;
    targetName: string;
    passNumber: number;
  }) {
    holderId = data.holderId;
    holderName = data.holderName;
    headingId = data.targetId;
    headingName = data.targetName;
  }

  function onPotatoShowTarget(data: {
    targetId: string;
    targetName: string;
    passNumber: number;
  }) {
    // Only the potato device receives this
    targetId = data.targetId;
    targetName = data.targetName;
    passNumber = data.passNumber;
    iAmPotatoDevice = true;
    subPhase = "i_am_potato";
    lockAccept(MIN_PASS_INTERVAL_MS + 100);
    scheduleTick();
  }

  function onPotatoHeat(data: { level: number }) {
    const level = Math.max(0, Math.min(3, Math.floor(data.level)));
    if (level <= heat) { heat = level; return; }
    heat = level;
    if (iAmPotatoDevice && subPhase === "i_am_potato") {
      // Each level hits harder on the potato itself.
      if (isNativeApp) impactHaptic(level >= 3 ? "heavy" : level === 2 ? "medium" : "light");
      else void vibrate(level >= 3 ? [80, 50, 80, 50, 80] : level === 2 ? [60, 60, 60] : 40);
      scheduleTick();
    }
  }

  function onPotatoAccepted(data: {
    acceptorId?: string;
    acceptorName: string;
    giverId?: string;
    passNumber: number;
    disputeMs?: number;
    handoffMs?: number;
  }) {
    lastAcceptorName = data.acceptorName;
    lastHandoffMs = data.handoffMs ?? 0;
    passNumber = data.passNumber;
    setDisputable(!iAmPotatoDevice && data.acceptorId === me?.id ? (data.disputeMs ?? 0) : 0);
    if (iAmPotatoDevice && subPhase === "i_am_potato") {
      acceptFlash += 1;
      successHaptic();
      playPass();
    }
  }

  function onPassDisputed(data: { disputerName: string; holderName: string; passNumber: number }) {
    setDisputable(0);
    passNumber = data.passNumber;
    lastAcceptorName = data.passNumber > 0 ? data.holderName : "";
    disputeNotice = `${data.disputerName} didn't get it — the potato is still with ${data.holderName}.`;
    disputeKey += 1;
    if (disputeNoticeTimer) clearTimeout(disputeNoticeTimer);
    disputeNoticeTimer = setTimeout(() => (disputeNotice = ""), 5000);
  }

  function onPotatoPlaySound() {
    // The potato phone is the bomb: a real bang and the heaviest haptics.
    playBoom(1);
    void vibrate([400, 80, 250, 80, 600]);
    if (isNativeApp) {
      for (const at of [0, 180, 380]) hapticTimers.push(setTimeout(() => impactHaptic("heavy"), at));
    }
  }

  function onPotatoExploded(data: {
    holderId: string;
    holderName: string;
    targetId: string;
    targetName: string;
    passCount: number;
    juryExpected?: boolean;
  }) {
    const live = subPhase === "i_am_potato" || subPhase === "spectating";
    const wasPotato = subPhase === "i_am_potato";
    subPhase = "exploded";
    clearAllTimers();
    heat = 0;
    explodedHolderId = data.holderId;
    explodedHolderName = data.holderName;
    explodedTargetId = data.targetId;
    explodedTargetName = data.targetName;
    explodedPassCount = data.passCount;
    explodedJuryExpected = data.juryExpected !== false;

    if (wasPotato) {
      // Full-screen takeover on the potato phone itself.
      boomTakeover = true;
      if (takeoverTimer) clearTimeout(takeoverTimer);
      takeoverTimer = setTimeout(() => (boomTakeover = false), 1600);
    } else if (live) {
      warningHaptic();
    }
  }

  function onPotatoVoteStart(data: {
    holderId: string;
    holderName: string;
    targetId: string;
    targetName: string;
    potatoDeviceId?: string;
    potatoDeviceName?: string;
    voterIds?: string[];
    durationMs: number;
    serverTimestamp: number;
  }) {
    subPhase = "voting";
    clearBoomTimers();
    boomTakeover = false;
    voteHolderId = data.holderId;
    voteHolderName = data.holderName;
    voteTargetId = data.targetId;
    voteTargetName = data.targetName;
    votePotatoDeviceId = data.potatoDeviceId ?? "";
    if (data.potatoDeviceId) iAmPotatoDevice = data.potatoDeviceId === me?.id;
    votePotatoDeviceName = data.potatoDeviceName ?? potatoDeviceName;
    voterIds = Array.isArray(data.voterIds) ? data.voterIds : [];
    myVote = null;
    voteConfirmed = false;
    reclaimed = false;
    reclaimSent = false;
    votesIn = 0;

    votingEndTime = data.serverTimestamp + data.durationMs;
    votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);

    clearAllTimers();
    votingTimer = setInterval(() => {
      votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onPotatoReclaimed() {
    reclaimed = true;
    reclaimSent = true;
  }

  function onPotatoVoteConfirmed() {
    voteConfirmed = true;
  }

  function onPotatoVoteUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onPotatoResult(data: {
    loserId: string;
    loserName: string;
    loserPenalty: number;
    scores: Record<string, number>;
    passCount: number;
    holderVotes: number;
    targetVotes: number;
    verdict?: Verdict;
    fastestId?: string | null;
    fastestName?: string | null;
    fastestAvgMs?: number;
    fastestBonus?: number;
    practice?: boolean;
  }) {
    const fresh = subPhase !== "results";
    subPhase = "results";
    clearAllTimers();
    clearBoomTimers();
    boomTakeover = false;
    resultLoserId = data.loserId;
    resultLoserName = data.loserName;
    resultLoserPenalty = data.loserPenalty;
    resultScores = data.scores;
    resultPassCount = data.passCount;
    resultHolderVotes = data.holderVotes;
    resultTargetVotes = data.targetVotes;
    resultVerdict = data.verdict ?? "vote";
    resultFastestId = data.fastestId ?? null;
    resultFastestName = data.fastestName ?? null;
    resultFastestAvgMs = data.fastestAvgMs ?? 0;
    resultFastestBonus = data.fastestBonus ?? 0;
    resultPractice = !!data.practice;
    if (fresh) {
      if (data.loserId === me?.id) errorHaptic();
      else successHaptic();
    }
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
    clearAllTimers();
  }

  // ── Lifecycle ──────────────────────────────────────────────────

  onMount(() => {
    removeAudioUnlock = installAudioUnlock();
    unsubs = [
      room.onMessage("potato_round_start", onPotatoRoundStart),
      room.onMessage("potato_target", onPotatoTarget),
      room.onMessage("potato_show_target", onPotatoShowTarget),
      room.onMessage("potato_heat", onPotatoHeat),
      room.onMessage("potato_accepted", onPotatoAccepted),
      room.onMessage("potato_pass_disputed", onPassDisputed),
      room.onMessage("potato_exploded", onPotatoExploded),
      room.onMessage("potato_play_sound", onPotatoPlaySound),
      room.onMessage("potato_vote_start", onPotatoVoteStart),
      room.onMessage("potato_reclaimed", onPotatoReclaimed),
      room.onMessage("potato_vote_confirmed", onPotatoVoteConfirmed),
      room.onMessage("potato_vote_update", onPotatoVoteUpdate),
      room.onMessage("potato_result", onPotatoResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];

    // M21 (theme #1): if this phone remounted mid-round (page refresh), the
    // one-shot broadcasts already fired. Ask the server to re-send the current
    // sub-phase so we don't sit on "waiting" for the rest of the round.
    requestRoundState(room);
  });

  onDestroy(() => {
    clearAllTimers();
    clearBoomTimers();
    removeAudioUnlock();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ────────────────────────────────────────────────────

  $: myId = me?.id ?? "";
  $: myScore = resultScores[myId] ?? 0;
  $: iWasLoser = resultLoserId === myId;
  $: iWasFastest = !!resultFastestId && resultFastestId === myId;
  $: amAccused = myId !== "" && (myId === voteHolderId || myId === voteTargetId);
  $: amJuror = voterIds.includes(myId);
  $: needsReclaim = subPhase === "voting" && iAmPotatoDevice && amJuror && !reclaimed;
  $: ownerMustReclaim = !!votePotatoDeviceId && voterIds.includes(votePotatoDeviceId);
  $: heatLabel = ["", "Warming up", "Getting hot!", "About to blow!"][heat] ?? "";
  $: heatVars = [
    `--halo-dur:${[1.6, 1.2, 0.8, 0.45][heat] ?? 1.6}s`,
    `--wobble-dur:${[2.4, 0.9, 0.5, 0.24][heat] ?? 2.4}s`,
    `--wobble-amp:${[2, 4, 5, 7][heat] ?? 2}deg`,
    `--heat-op:${[0, 0.45, 0.75, 1][heat] ?? 0}`,
  ].join(";");
</script>

<div
  class="hp-phone relative flex-1 flex flex-col items-center justify-center gap-6 p-6"
  style="--game-accent: #f97316; --game-accent-strong: #ea580c; {heatVars}"
  data-heat={heat}
  data-testid="hot-potato"
>

  {#if roundSkipped}
    <div class="text-center space-y-3">
      <h2 class="text-xl font-black text-amber-400">Round Skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-3">
      <div class="bob mx-auto w-fit"><Icon name="mark-hot-potato" size={72} /></div>
      <p class="text-app-muted">Get ready...</p>
      <p class="text-xs text-app-faint">A phone is about to become the hot potato!</p>
    </div>

  {:else if subPhase === "i_am_potato"}
    <!-- MY PHONE IS THE POTATO -->
    <div class="w-full max-w-sm space-y-5 text-center" data-testid="potato-device">
      <div class="potato-stage mx-auto">
        <div class="halo" aria-hidden="true"></div>
        <div class="potato-disc">
          <span class="wobble"><Icon name="mark-hot-potato" size={76} onLight /></span>
        </div>
        {#key acceptFlash}
          {#if acceptFlash > 0}
            <span class="accept-flash" aria-hidden="true"><Icon name="check" size={84} /></span>
          {/if}
        {/key}
      </div>

      {#if heat > 0}
        <p class="chip heat-chip mx-auto w-fit" data-testid="potato-heat">
          <Icon name="flame" class="chip-icon" />{heatLabel}
        </p>
      {/if}

      {#key `${passNumber}:${targetId}`}
        <div class="space-y-2 animate-pop-in">
          {#if passNumber === 0}
            <p class="text-lg font-black t-hot">YOUR PHONE IS THE POTATO!</p>
            <p class="text-base text-app-secondary">Hand this phone to</p>
          {:else}
            <p class="text-lg font-black t-hot inline-flex items-center gap-2">
              <Icon name="pass" />PASS THIS PHONE TO:
            </p>
          {/if}
          <div class="flex items-center justify-center gap-3">
            <PlayerIcon player={playerById(state?.players, targetId, targetName)} size={56} />
            <p class="target-name">{targetName}</p>
          </div>
        </div>
      {/key}

      <button
        class="btn btn-warning btn-lg btn-block py-5 text-xl font-black"
        on:click={acceptPotato}
        disabled={acceptLocked}
        data-testid="potato-accept"
      >
        I'M {targetName.toUpperCase()} — I HAVE IT!
      </button>

      <p class="text-xs text-app-faint">
        {passNumber} pass{passNumber !== 1 ? "es" : ""} so far
        {#if lastHandoffMs > 0}· last hand-off {seconds(lastHandoffMs)} s{/if}
      </p>
    </div>

  {:else if subPhase === "spectating"}
    <!-- My phone is NOT the potato — watch the chase -->
    <div class="w-full max-w-sm space-y-5 text-center" data-testid="potato-spectating">
      <div class="spectator-disc mx-auto">
        <span class="wobble opacity-60"><Icon name="mark-hot-potato" size={52} /></span>
      </div>

      <div class="space-y-2">
        <p class="text-sm text-app-faint">
          <span class="font-bold t-hot">{potatoDeviceName}</span>'s phone is the potato
        </p>
        {#if holderId && headingId}
          {#key `${holderId}>${headingId}`}
            <div class="chase-row animate-pop-in" data-testid="potato-chase">
              <span class="chase-seat">
                <PlayerIcon player={playerById(state?.players, holderId, holderName)} size={40} />
                <span class="truncate">{holderName}</span>
              </span>
              <Icon name="pass" size={28} />
              <span class="chase-seat">
                <PlayerIcon player={playerById(state?.players, headingId, headingName)} size={40} />
                <span class="truncate font-bold t-hot">{headingName}</span>
              </span>
            </div>
          {/key}
        {/if}
        {#if heat > 0}
          <p class="chip heat-chip mx-auto w-fit"><Icon name="flame" class="chip-icon" />{heatLabel}</p>
        {/if}
        <p class="text-xs text-app-faint">
          {passNumber} pass{passNumber !== 1 ? "es" : ""} so far
          {#if lastAcceptorName}· last taken by <span class="text-app-primary font-semibold">{lastAcceptorName}</span>{/if}
        </p>
      </div>

      {#if canDispute}
        <div class="space-y-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 animate-pop-in" role="alert">
          <p class="text-sm text-app-primary">The potato says <strong>you</strong> just took it.</p>
          <button type="button" class="btn btn-secondary btn-block" on:click={disputePass} data-testid="potato-not-me">
            Not me — I don't have it
          </button>
        </div>
      {/if}
      {#key disputeKey}
        {#if disputeNotice}
          <p class="text-sm font-semibold text-amber-400 animate-shake" role="status">{disputeNotice}</p>
        {/if}
      {/key}

      <p class="text-xs text-app-muted">
        When it blows, you may get to judge who's to blame.
      </p>
    </div>

  {:else if subPhase === "exploded"}
    <!-- BOOM! -->
    <div class="w-full max-w-sm space-y-5 text-center boom-card" data-testid="potato-exploded">
      <div class="boom-pop mx-auto w-fit"><PotatoBoom size={128} /></div>
      <h2 class="boom-word">BOOM!</h2>
      <p class="text-lg text-app-secondary">
        The potato blew after <span class="font-bold t-hot">{explodedPassCount}</span> pass{explodedPassCount !== 1 ? "es" : ""}!
      </p>
      <div class="panel-solid p-4 flex items-center justify-around gap-3">
        <div class="flex flex-col items-center gap-1 min-w-0">
          <span class="charred"><PlayerIcon player={playerById(state?.players, explodedHolderId, explodedHolderName)} size={56} /></span>
          <span class="font-bold text-app-primary truncate max-w-[8rem]">{explodedHolderName}</span>
          <span class="text-xs t-bad font-semibold">was holding it</span>
        </div>
        <Icon name="pass" size={28} />
        <div class="flex flex-col items-center gap-1 min-w-0">
          <PlayerIcon player={playerById(state?.players, explodedTargetId, explodedTargetName)} size={56} />
          <span class="font-bold text-app-primary truncate max-w-[8rem]">{explodedTargetName}</span>
          <span class="text-xs text-app-muted font-semibold">was next</span>
        </div>
      </div>
      <p class="text-sm text-app-faint">{explodedJuryExpected ? "The vote opens in a moment…" : "Nobody else to judge, so the holder takes the hit"}</p>
    </div>

  {:else if subPhase === "voting"}
    <div class="w-full max-w-sm space-y-4" data-testid="potato-voting">
      <div class="text-center">
        <h2 class="text-xl font-black t-hot inline-flex items-center gap-2">
          <Icon name="vote" />Who Should Lose Points?
        </h2>
        <p class="mt-1 inline-flex items-center gap-1.5 text-sm text-app-muted">
          <Icon name="timer" />{Math.ceil(votingTimeLeft)}s
          {#if totalVoters > 0}<span class="text-app-faint">· {votesIn}/{totalVoters} voted</span>{/if}
        </p>
      </div>

      {#if needsReclaim}
        <!-- The potato phone is in someone else's hand: its owner takes it back first. -->
        <div class="panel-solid p-5 space-y-4 text-center" data-testid="potato-reclaim-gate">
          <PlayerIcon player={me} size={72} />
          <p class="text-lg font-black text-app-primary">Give this phone back to {me?.name ?? "its owner"}</p>
          <p class="text-sm text-app-muted">It's {me?.name ?? "their"} phone, so it's {me?.name ?? "their"} vote. The two on trial don't vote.</p>
          <button
            type="button"
            class="btn btn-primary btn-lg btn-block hold-btn"
            class:is-holding={holding}
            disabled={reclaimSent}
            on:pointerdown={startHold}
            on:pointerup={cancelHold}
            on:pointercancel={cancelHold}
            on:pointerleave={cancelHold}
            on:click={onReclaimClick}
            on:contextmenu|preventDefault
            data-testid="potato-reclaim"
          >
            <span class="hold-fill" aria-hidden="true"></span>
            <span class="relative">{reclaimSent ? "Unlocking…" : `I'm ${me?.name ?? "the owner"} — hold to vote`}</span>
          </button>
        </div>

      {:else if amAccused}
        <div class="panel-solid p-5 space-y-3 text-center" data-testid="potato-on-trial">
          <span class="inline-flex" class:charred={myId === voteHolderId}><PlayerIcon player={me} size={72} /></span>
          <p class="text-lg font-black text-app-primary">{me?.name ?? "You"}, you're on trial</p>
          <p class="text-sm text-app-muted">
            {myId === voteHolderId ? "You were holding the potato." : "The potato was heading to you."}
            The others decide, so you don't vote.
          </p>
          {#if iAmPotatoDevice && myId === voteTargetId}
            <p class="text-sm font-semibold t-hot">Whoever has this phone: hand it back to {me?.name ?? "its owner"}.</p>
          {/if}
          <p class="text-xs text-app-faint">A tie goes against the holder.</p>
        </div>

      {:else if !amJuror}
        <div class="panel-solid p-5 text-center space-y-2">
          <p class="font-bold text-app-primary">The others are voting</p>
          <p class="text-sm text-app-muted">You'll see the verdict in a moment.</p>
        </div>

      {:else if voteConfirmed}
        <div class="panel-solid p-4 text-center animate-pop-in" data-testid="potato-vote-confirmed">
          <p class="inline-flex items-center gap-2 font-bold text-app-primary"><Icon name="check" />Vote submitted!</p>
          <p class="text-sm text-app-muted mt-1">Waiting for others...</p>
        </div>

      {:else}
        <div class="space-y-3">
          <button
            type="button"
            class="vote-tile"
            class:is-picked={myVote === voteHolderId}
            class:is-dim={!!myVote && myVote !== voteHolderId}
            on:click={() => castVote(voteHolderId)}
            disabled={!!myVote}
            data-testid="potato-vote-holder"
          >
            <PlayerIcon player={playerById(state?.players, voteHolderId, voteHolderName)} size={56} />
            <span class="min-w-0 flex-1 text-left">
              <span class="block truncate text-lg font-black text-app-primary">{voteHolderName}</span>
              <span class="block text-xs font-semibold text-app-muted">Was holding the potato</span>
            </span>
            <span class="role-badge role-holder"><Icon name="mark-hot-potato" size={22} /></span>
          </button>

          <div class="text-center text-xs text-app-dim uppercase tracking-widest">or</div>

          <button
            type="button"
            class="vote-tile"
            class:is-picked={myVote === voteTargetId}
            class:is-dim={!!myVote && myVote !== voteTargetId}
            on:click={() => castVote(voteTargetId)}
            disabled={!!myVote}
            data-testid="potato-vote-target"
          >
            <PlayerIcon player={playerById(state?.players, voteTargetId, voteTargetName)} size={56} />
            <span class="min-w-0 flex-1 text-left">
              <span class="block truncate text-lg font-black text-app-primary">{voteTargetName}</span>
              <span class="block text-xs font-semibold text-app-muted">Was supposed to take it</span>
            </span>
            <span class="role-badge role-target"><Icon name="pass" size={22} /></span>
          </button>
        </div>

        <p class="text-xs text-app-muted text-center">
          Most votes loses points. A tie goes against the holder.
          {#if ownerMustReclaim && !iAmPotatoDevice}<br />{votePotatoDeviceName} votes once their phone is back in their hand.{/if}
        </p>
      {/if}
    </div>

  {:else if subPhase === "results"}
    <div class="w-full max-w-sm space-y-4 text-center" data-testid="potato-result">
      <p class="eyebrow">Round results</p>
      {#if resultPractice}
        <p class="chip mx-auto w-fit" data-testid="potato-practice">Practice round — no points</p>
      {/if}

      <div class="verdict-card slam-in">
        <p class="text-xs t-bad uppercase tracking-widest font-bold">Burned</p>
        <span class="charred mt-2"><PlayerIcon player={playerById(state?.players, resultLoserId, resultLoserName)} size={64} /></span>
        <p class="text-2xl font-black text-app-primary mt-1">{resultLoserName}</p>
        <p class="t-bad font-black text-lg">−{resultLoserPenalty}</p>
        <p class="text-xs text-app-muted mt-1">{verdictLine(resultVerdict, resultHolderVotes, resultTargetVotes)}</p>
      </div>

      <div class="panel-solid p-4 space-y-1">
        {#if iWasLoser}
          <p class="t-bad font-bold">You got burned!</p>
        {:else}
          <p class="t-good font-bold">You survived!</p>
        {/if}
        <p class="text-3xl font-black {myScore >= 0 ? 't-good' : 't-bad'}">
          {myScore >= 0 ? "+" : "−"}{Math.abs(myScore)}
        </p>
        {#if iWasFastest}
          <p class="text-xs font-semibold text-app-muted">includes +{resultFastestBonus} for fastest hands</p>
        {/if}
        {#if resultPractice}
          <p class="text-xs text-app-faint">Practice — not added to your score</p>
        {/if}
      </div>

      {#if resultFastestName}
        <p class="chip wrap-chip mx-auto w-fit max-w-full" data-testid="potato-fastest">
          <Icon name="bolt" class="chip-icon" />Fastest hands: <strong>{resultFastestName}</strong>
          · {seconds(resultFastestAvgMs)} s avg (+{resultFastestBonus})
        </p>
      {/if}
      <p class="text-xs text-app-faint">
        {resultPassCount} pass{resultPassCount !== 1 ? "es" : ""} this round
      </p>
    </div>
  {/if}
</div>

{#if boomTakeover}
  <div class="boom-takeover" data-testid="potato-boom-takeover" aria-hidden="true">
    <div class="boom-pop"><PotatoBoom size={220} /></div>
    <p class="takeover-word">BOOM!</p>
  </div>
{/if}

<style>
  .hp-phone {
    --hp-hot: #ff8a3d;
    --hp-hot-text: #ffab70;
    --hp-good: #4ade80;
    --hp-bad: #f87171;
    isolation: isolate;
  }
  :global(.light) .hp-phone {
    --hp-hot-text: #c2410c;
    --hp-good: #15803d;
    --hp-bad: #b91c1c;
  }
  .t-hot { color: var(--hp-hot-text); }
  .t-good { color: var(--hp-good); }
  .t-bad { color: var(--hp-bad); }

  /* The screen warms with the fuse (coarse server heat level). */
  .hp-phone::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: -1;
    pointer-events: none;
    background: radial-gradient(120% 80% at 50% 30%, color-mix(in srgb, var(--pop-orange) 14%, transparent), color-mix(in srgb, #ef4444 22%, transparent));
    opacity: var(--heat-op, 0);
    transition: opacity 700ms ease;
  }

  .bob { animation: bob 2.2s ease-in-out infinite; }
  @keyframes bob {
    0%, 100% { transform: translateY(0) rotate(-3deg); }
    50% { transform: translateY(-8px) rotate(3deg); }
  }

  /* ── The potato itself ─────────────────────────────────────────── */
  .potato-stage {
    position: relative;
    width: 8.5rem;
    height: 8.5rem;
  }
  .potato-disc {
    position: relative;
    display: grid;
    place-items: center;
    width: 100%;
    height: 100%;
    border-radius: 9999px;
    background: radial-gradient(circle at 35% 30%, #ffb36b, #ff6a2b 55%, #d61f1f);
    border: 4px solid #ffc27a;
    box-shadow: 0 10px 30px -8px rgba(220, 38, 38, 0.6);
  }
  .halo {
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    background: radial-gradient(circle, rgba(255, 106, 43, 0.55), rgba(220, 38, 38, 0.15) 70%, transparent 72%);
    animation: halo var(--halo-dur, 1.6s) cubic-bezier(0, 0, 0.2, 1) infinite;
  }
  @keyframes halo {
    0% { transform: scale(1); opacity: 0.85; }
    100% { transform: scale(1.75); opacity: 0; }
  }
  .wobble {
    display: inline-block;
    animation: wobble var(--wobble-dur, 2.4s) ease-in-out infinite;
  }
  @keyframes wobble {
    0%, 100% { transform: rotate(calc(var(--wobble-amp, 2deg) * -1)); }
    50% { transform: rotate(var(--wobble-amp, 2deg)) scale(1.04); }
  }
  .accept-flash {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    pointer-events: none;
    animation: accept-flash 520ms ease-out both;
  }
  @keyframes accept-flash {
    0% { opacity: 0; transform: scale(0.5); }
    25% { opacity: 1; transform: scale(1.1); }
    70% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(1); }
  }
  .target-name {
    font-family: var(--font-display);
    font-size: 2.6rem;
    line-height: 1;
    letter-spacing: 0.02em;
    color: var(--hp-hot-text);
    overflow-wrap: anywhere;
  }
  .heat-chip {
    color: var(--hp-hot-text);
    border-color: color-mix(in srgb, var(--hp-hot) 45%, transparent);
    background-color: color-mix(in srgb, var(--hp-hot) 14%, transparent);
  }
  [data-heat="3"] .heat-chip { animation: shake-x 420ms ease-in-out infinite; }

  .spectator-disc {
    display: grid;
    place-items: center;
    width: 6rem;
    height: 6rem;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 2px solid var(--border-default);
    box-shadow: 0 0 calc(var(--heat-op, 0) * 28px) calc(var(--heat-op, 0) * 6px) color-mix(in srgb, var(--hp-hot) 55%, transparent);
    transition: box-shadow 700ms ease;
  }
  .chase-row {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 0.6rem 0.9rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
  }
  .chase-seat {
    display: inline-flex;
    min-width: 0;
    max-width: 9rem;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
    color: var(--text-primary);
  }

  /* ── BOOM ──────────────────────────────────────────────────────── */
  .boom-pop { animation: boom-pop 520ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both; }
  @keyframes boom-pop {
    0% { transform: scale(0.2) rotate(-20deg); opacity: 0; }
    55% { transform: scale(1.18) rotate(6deg); opacity: 1; }
    100% { transform: scale(1) rotate(0deg); opacity: 1; }
  }
  .boom-card { animation: shake-x 380ms ease-in-out 120ms both; }
  .boom-word {
    font-family: var(--font-display);
    font-size: 3.5rem;
    line-height: 0.9;
    letter-spacing: 0.04em;
    color: var(--hp-bad);
  }
  /* A scorched sticker for whoever got burned. */
  .charred {
    display: inline-flex;
    border-radius: 9999px;
    filter: grayscale(0.75) sepia(0.45) brightness(0.72) contrast(1.1);
    box-shadow: 0 0 0 3px color-mix(in srgb, #3b1d12 60%, transparent);
  }
  .boom-takeover {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1rem;
    pointer-events: none;
    background: radial-gradient(circle at 50% 45%, #ffcf5a 0%, #ff6a2b 32%, #c81e1e 70%, #5a0b0b 100%);
    animation: takeover 1600ms ease-out both;
  }
  .takeover-word {
    font-family: var(--font-display);
    font-size: 5.5rem;
    line-height: 0.9;
    letter-spacing: 0.05em;
    color: #ffffff;
    text-shadow: 0 4px 0 #7f1010, 0 10px 30px rgba(0, 0, 0, 0.45);
  }
  @keyframes takeover {
    0% { opacity: 0; }
    6% { opacity: 1; }
    12% { transform: translate(-10px, 4px); }
    18% { transform: translate(9px, -5px); }
    24% { transform: translate(-6px, 3px); }
    30% { transform: translate(4px, -2px); }
    36% { transform: translate(0, 0); }
    80% { opacity: 1; }
    100% { opacity: 0; }
  }

  /* ── Vote ──────────────────────────────────────────────────────── */
  .vote-tile {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    width: 100%;
    min-height: 5.5rem;
    padding: 0.9rem 1rem;
    border-radius: var(--radius-lg);
    background: var(--bg-surface);
    border: 2px solid var(--border-default);
    box-shadow: 0 5px 0 0 var(--edge-secondary);
    transition: transform 90ms ease, box-shadow 90ms ease, border-color 160ms ease, opacity 160ms ease;
  }
  .vote-tile:active:not(:disabled) { transform: translateY(4px); box-shadow: 0 1px 0 0 var(--edge-secondary); }
  .vote-tile:focus-visible { outline: none; box-shadow: 0 5px 0 0 var(--edge-secondary), var(--ring-focus); }
  .vote-tile.is-picked {
    border-color: var(--hp-hot);
    background: color-mix(in srgb, var(--hp-hot) 14%, var(--bg-surface));
    transform: translateY(4px);
    box-shadow: 0 1px 0 0 var(--edge-secondary);
  }
  .vote-tile.is-dim { opacity: 0.45; }
  .role-badge {
    display: grid;
    place-items: center;
    flex: none;
    width: 2.5rem;
    height: 2.5rem;
    border-radius: 0.8rem;
    background: var(--bg-surface-alt);
  }
  .hold-btn {
    position: relative;
    overflow: hidden;
    touch-action: none;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }
  .hold-fill {
    position: absolute;
    inset: 0;
    background: rgba(255, 255, 255, 0.28);
    transform: scaleX(0);
    transform-origin: left center;
    transition: transform 150ms ease-out;
  }
  .hold-btn.is-holding .hold-fill { transform: scaleX(1); transition: transform 900ms linear; }

  /* ── Results ───────────────────────────────────────────────────── */
  .wrap-chip { white-space: normal; flex-wrap: wrap; justify-content: center; text-align: center; }
  .verdict-card {
    padding: 1rem;
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, #ef4444 12%, var(--bg-surface));
    border: 2px solid color-mix(in srgb, #ef4444 55%, transparent);
  }
  .slam-in { animation: slam-in 360ms cubic-bezier(0.3, 1.4, 0.5, 1) both; }
  @keyframes slam-in {
    0% { opacity: 0; transform: scale(1.3); }
    100% { opacity: 1; transform: scale(1); }
  }

  @media (prefers-reduced-motion: reduce) {
    /* No flash or shake: the takeover simply shows, then goes. */
    .halo, .wobble, .bob, .boom-card, .boom-takeover, [data-heat="3"] .heat-chip { animation: none; }
  }
</style>
