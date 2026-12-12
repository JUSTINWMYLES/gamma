<script lang="ts">
  /**
   * TV game component for "Hot Potato" (registry-07).
   *
   * The shared screen:
   *   - the chase: who has the potato → who it's heading to (stickers), with
   *     a hand-off animation per pass and the potato heating up (coarse heat
   *     levels from the server; the fuse itself stays hidden)
   *   - the BOOM: flash, burst, shake, the holder's scorched sticker, sound
   *   - the vote: the two on trial, the jury (who has voted, not for whom)
   *   - the verdict and standings that already include the round
   *
   * Server messages listened:
   *   potato_round_start, potato_target, potato_heat, potato_accepted,
   *   potato_pass_disputed, potato_exploded, potato_vote_start,
   *   potato_vote_update, potato_result, round_skipped
   *
   * Display-only: never sends. After a mid-round (re)join the server pushes
   * the current sub-phase snapshot to this screen (GX-02).
   */
  import { onMount, onDestroy } from "svelte";
  import { flip } from "svelte/animate";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import PotatoBoom from "../shared/PotatoBoom.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import { displayRank } from "../../lib/ranking";
  import { installAudioUnlock, playBoom, playHeat } from "../shared/hotPotatoFx";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];
  let removeAudioUnlock: () => void = () => {};

  type IconPlayer = Pick<PlayerState, "name" | "iconDesign" | "iconEmoji" | "iconText" | "iconBgColor">;
  type Verdict = "vote" | "tie" | "no_votes" | "no_jury";

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "active"        // Potato is being passed around
    | "exploded"      // The BOOM (held ~3 s by the server)
    | "voting"        // Vote phase
    | "results";      // Round results

  let subPhase: SubPhase = "waiting";

  // ── Active phase state ──────────────────────────────────────────

  let potatoDeviceName = "";
  let passCount = 0;
  let lastHandoffMs = 0;
  let holderId = "";
  let holderName = "";
  let targetId = "";
  let targetName = "";
  /** Re-keys the holder seat: a pass slides the receiver into it. */
  let laneKey = 0;
  let laneAnim: "none" | "pass" | "back" = "none";
  /** Re-keys the target seat so each new name pops in. */
  let targetKey = 0;
  let heat = 0;

  // G07-1: the credited player said "Not me" — the pass was undone.
  let disputeNotice = "";
  let disputeKey = 0;
  let disputeNoticeTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Explosion state ─────────────────────────────────────────────

  let explodedHolderId = "";
  let explodedHolderName = "";
  let explodedTargetId = "";
  let explodedTargetName = "";
  let explodedPassCount = 0;
  /** False when nobody neutral is left to vote: the holder takes the hit straight away. */
  let explodedJuryExpected = true;
  /** Bumped per live explosion so the flash/burst replay. */
  let boomKey = 0;

  // ── Voting state ────────────────────────────────────────────────

  let voteHolderId = "";
  let voteHolderName = "";
  let voteTargetId = "";
  let voteTargetName = "";
  let votePotatoDeviceId = "";
  let votePotatoDeviceName = "";
  let voterIds: string[] = [];
  let votedIds: string[] = [];
  let votingTimeLeft = 0;
  let votingEndTime = 0;
  let votingTimer: ReturnType<typeof setInterval> | null = null;
  let votesIn = 0;
  let totalVoters = 0;

  // ── Results state ───────────────────────────────────────────────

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

  // ── Round skipped ───────────────────────────────────────────────

  let roundSkipped = false;
  let skipReason = "";

  // ── Helpers ─────────────────────────────────────────────────────

  function clearAllTimers() {
    if (votingTimer) { clearInterval(votingTimer); votingTimer = null; }
  }

  /** `players` is passed (not read from `state`) so the template re-renders when it changes. */
  function playerById(players: Map<string, PlayerState> | undefined, id: string, fallbackName: string): IconPlayer {
    return players?.get(id) ?? { name: fallbackName, iconDesign: "", iconEmoji: "", iconText: "", iconBgColor: "" };
  }

  function formatDelta(points: number): string {
    return `${points >= 0 ? "+" : "−"}${Math.abs(points)}`;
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

  // ── Message handlers ────────────────────────────────────────────

  function onPotatoRoundStart(data: {
    potatoDeviceId: string;
    potatoDeviceName: string;
  }) {
    subPhase = "active";
    roundSkipped = false;
    potatoDeviceName = data.potatoDeviceName;
    // A new round: the first potato_target sets the seats without a pass animation.
    holderId = "";
    targetId = "";
    passCount = 0;
    lastHandoffMs = 0;
    heat = 0;
    laneAnim = "none";
    disputeNotice = "";
  }

  function onPotatoTarget(data: {
    holderId: string;
    holderName: string;
    targetId: string;
    targetName: string;
    passNumber: number;
  }) {
    if (data.holderId !== holderId) {
      // The receiver took it (slides over from the target seat), or a
      // "Not me" put it back with the previous holder.
      laneAnim = !holderId || subPhase !== "active" ? "none" : data.holderId === targetId ? "pass" : "back";
      laneKey += 1;
    }
    if (data.targetId !== targetId) targetKey += 1;
    holderId = data.holderId;
    holderName = data.holderName;
    targetId = data.targetId;
    targetName = data.targetName;
    passCount = data.passNumber;
  }

  function onPotatoHeat(data: { level: number }) {
    const level = Math.max(0, Math.min(3, Math.floor(data.level)));
    if (level > heat && subPhase === "active") playHeat(level);
    heat = level;
  }

  function onPotatoAccepted(data: {
    acceptorName: string;
    passNumber: number;
    handoffMs?: number;
  }) {
    passCount = data.passNumber;
    lastHandoffMs = data.handoffMs ?? 0;
    disputeNotice = "";
  }

  function onPassDisputed(data: { disputerName: string; holderName: string; passNumber: number }) {
    passCount = data.passNumber;
    lastHandoffMs = 0;
    disputeNotice = `${data.disputerName} says it wasn't them — back to ${data.holderName}!`;
    disputeKey += 1;
    if (disputeNoticeTimer) clearTimeout(disputeNoticeTimer);
    disputeNoticeTimer = setTimeout(() => (disputeNotice = ""), 5000);
  }

  function onPotatoExploded(data: {
    holderId: string;
    holderName: string;
    targetId: string;
    targetName: string;
    passCount: number;
    juryExpected?: boolean;
  }) {
    const live = subPhase === "active";
    subPhase = "exploded";
    clearAllTimers();
    heat = 0;
    explodedHolderId = data.holderId;
    explodedHolderName = data.holderName;
    explodedTargetId = data.targetId;
    explodedTargetName = data.targetName;
    explodedPassCount = data.passCount;
    explodedJuryExpected = data.juryExpected !== false;
    boomKey += 1;
    // The TV is the room's speaker: the bang plays here (not on a resync).
    if (live) playBoom(1);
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
    voteHolderId = data.holderId;
    voteHolderName = data.holderName;
    voteTargetId = data.targetId;
    voteTargetName = data.targetName;
    votePotatoDeviceId = data.potatoDeviceId ?? "";
    votePotatoDeviceName = data.potatoDeviceName ?? potatoDeviceName;
    voterIds = Array.isArray(data.voterIds) ? data.voterIds : [];
    votedIds = [];
    votesIn = 0;
    totalVoters = voterIds.length;

    votingEndTime = data.serverTimestamp + data.durationMs;
    votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);

    clearAllTimers();
    votingTimer = setInterval(() => {
      votingTimeLeft = Math.max(0, (votingEndTime - Date.now()) / 1000);
    }, 100);
  }

  function onPotatoVoteUpdate(data: { votesIn: number; totalVoters: number; votedIds?: string[] }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
    if (Array.isArray(data.votedIds)) votedIds = data.votedIds;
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
    subPhase = "results";
    clearAllTimers();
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
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  onMount(() => {
    removeAudioUnlock = installAudioUnlock();
    unsubs = [
      room.onMessage("potato_round_start", onPotatoRoundStart),
      room.onMessage("potato_target", onPotatoTarget),
      room.onMessage("potato_heat", onPotatoHeat),
      room.onMessage("potato_accepted", onPotatoAccepted),
      room.onMessage("potato_pass_disputed", onPassDisputed),
      room.onMessage("potato_exploded", onPotatoExploded),
      room.onMessage("potato_vote_start", onPotatoVoteStart),
      room.onMessage("potato_vote_update", onPotatoVoteUpdate),
      room.onMessage("potato_result", onPotatoResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearAllTimers();
    removeAudioUnlock();
    if (disputeNoticeTimer) clearTimeout(disputeNoticeTimer);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived values ──────────────────────────────────────────────

  let viewportH = 720;
  /** PlayerIcon takes px; size the stickers in vh so they fit any TV. */
  $: vh = viewportH / 100;

  // Scores are banked as the result is shown (scored rounds), so totals and
  // order already include this round.
  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: jury = voterIds.slice(0, 10);
  $: juryMore = Math.max(0, voterIds.length - jury.length);
  $: ownerStillAway =
    !!votePotatoDeviceId && voterIds.includes(votePotatoDeviceId) && !votedIds.includes(votePotatoDeviceId);
  $: heatLabel = ["", "Warming up", "Getting hot!", "About to blow!"][heat] ?? "";
  $: heatVars = [
    `--halo-dur:${[2.4, 1.6, 1.0, 0.55][heat] ?? 2.4}s`,
    `--wobble-dur:${[2.6, 1.0, 0.55, 0.26][heat] ?? 2.6}s`,
    `--wobble-amp:${[2, 4, 6, 8][heat] ?? 2}deg`,
    `--glow-scale:${[0.9, 1.05, 1.22, 1.42][heat] ?? 0.9}`,
    `--fuse-dur:${[3.2, 2.0, 1.2, 0.6][heat] ?? 3.2}s`,
    `--vignette-op:${[0, 0.35, 0.6, 0.9][heat] ?? 0}`,
  ].join(";");
</script>

<svelte:window bind:innerHeight={viewportH} />

<div
  class="hp-tv flex-1 min-h-0 flex flex-col items-center justify-center gap-[2.5vh] px-[4vw] py-[3vh]"
  data-testid="hot-potato-tv"
  data-heat={heat}
  style="--game-accent: #f97316; --game-accent-strong: #ea580c; {heatVars}"
>
  <div class="heat-vignette" aria-hidden="true"></div>

  <!-- Round header -->
  <p class="eyebrow tv-eyebrow">
    Hot Potato — {getRoundProgressLabel(state)}
  </p>

  {#if roundSkipped}
    <div class="text-center space-y-[2vh]">
      <h1 class="tv-title text-amber-400">Round Skipped</h1>
      <p class="tv-body text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center flex flex-col items-center gap-[2vh]">
      <div class="bob"><Icon name="mark-hot-potato" size="20vh" /></div>
      <h1 class="tv-display t-hot">Hot Potato</h1>
      <p class="tv-body text-app-secondary">Pass the phone before it blows!</p>
    </div>

  {:else if subPhase === "active"}
    <!-- The chase: holder → potato → target -->
    <div class="lane" data-testid="potato-tv-lane">
      <div class="seat">
        {#key laneKey}
          <div class="seat-inner" class:enter-pass={laneAnim === "pass"} class:enter-back={laneAnim === "back"} data-testid="potato-tv-holder">
            <PlayerIcon player={playerById(state?.players, holderId, holderName)} size={Math.round(vh * 17)} />
            <p class="seat-name">{holderName}</p>
            <p class="seat-caption">has the potato</p>
          </div>
        {/key}
      </div>

      <div class="potato-stage" aria-hidden="true">
        <div class="glow"></div>
        <div class="fuse-ring"></div>
        {#key laneKey}
          <div class="hop">
            <div class="potato-disc">
              <span class="wobble"><Icon name="mark-hot-potato" size="15vh" onLight /></span>
            </div>
          </div>
        {/key}
      </div>

      <div class="flow" aria-hidden="true"><Icon name="pass" size="7vh" /></div>

      <div class="seat">
        {#key targetKey}
          <div class="seat-inner animate-pop-in" data-testid="potato-tv-target">
            <PlayerIcon player={playerById(state?.players, targetId, targetName)} size={Math.round(vh * 17)} />
            <p class="target-name">{targetName}!</p>
            <p class="seat-caption">take it, quick</p>
          </div>
        {/key}
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-center gap-[2vw]">
      <span class="chip tv-chip"><Icon name="phone" class="chip-icon" />{potatoDeviceName}'s phone is the potato</span>
      <span class="pass-count">
        {#key passCount}<span class="count-pop">{passCount}</span>{/key}
        <span class="pass-label">pass{passCount !== 1 ? "es" : ""}</span>
      </span>
      {#key passCount}
        {#if lastHandoffMs > 0}
          <span class="chip tv-chip animate-pop-in"><Icon name="bolt" class="chip-icon" />{seconds(lastHandoffMs)} s hand-off</span>
        {/if}
      {/key}
      {#if heat > 0}
        <span class="chip tv-chip heat-chip" data-testid="potato-tv-heat"><Icon name="flame" class="chip-icon" />{heatLabel}</span>
      {/if}
    </div>

    {#key disputeKey}
      {#if disputeNotice}
        <p class="tv-notice text-amber-400 animate-shake" role="status">{disputeNotice}</p>
      {/if}
    {/key}

  {:else if subPhase === "exploded"}
    <!-- BOOM: flash, burst, shake, scorched holder -->
    {#key boomKey}
      <div class="boom-flash" aria-hidden="true"></div>
      <div class="boom-stage" data-testid="potato-tv-boom">
        <div class="boom-mark">
          <span class="ring ring-a" aria-hidden="true"></span>
          <span class="ring ring-b" aria-hidden="true"></span>
          <span class="boom-pop"><PotatoBoom size="24vh" /></span>
        </div>
        <h1 class="boom-word">BOOM!</h1>
        <p class="tv-body text-app-secondary">
          After <span class="font-bold t-hot">{explodedPassCount}</span> pass{explodedPassCount !== 1 ? "es" : ""}
        </p>
        <div class="accused-row">
          <div class="accused slide-up">
            <span class="smoke" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="charred"><PlayerIcon player={playerById(state?.players, explodedHolderId, explodedHolderName)} size={Math.round(vh * 13)} /></span>
            <p class="seat-name">{explodedHolderName}</p>
            <p class="seat-caption t-bad">was holding it!</p>
          </div>
          <Icon name="pass" size="6vh" />
          <div class="accused slide-up later">
            <PlayerIcon player={playerById(state?.players, explodedTargetId, explodedTargetName)} size={Math.round(vh * 13)} />
            <p class="seat-name">{explodedTargetName}</p>
            <p class="seat-caption">was next</p>
          </div>
        </div>
        <p class="tv-small text-app-faint">{explodedJuryExpected ? "The vote opens in a moment…" : "Nobody else to judge, so the holder takes the hit"}</p>
      </div>
    {/key}

  {:else if subPhase === "voting"}
    <div class="flex flex-col items-center gap-[2.2vh] w-full" data-testid="potato-tv-voting">
      <h1 class="tv-title t-hot inline-flex items-center gap-[1vw]"><Icon name="vote" />Who should lose points?</h1>

      <div class="versus">
        <div class="suspect">
          <span class="suspect-badge"><Icon name="mark-hot-potato" size="4.5vh" /></span>
          <PlayerIcon player={playerById(state?.players, voteHolderId, voteHolderName)} size={Math.round(vh * 16)} />
          <p class="seat-name">{voteHolderName}</p>
          <p class="role-chip">Holder</p>
        </div>
        <p class="vs">VS</p>
        <div class="suspect">
          <span class="suspect-badge"><Icon name="pass" size="4.5vh" /></span>
          <PlayerIcon player={playerById(state?.players, voteTargetId, voteTargetName)} size={Math.round(vh * 16)} />
          <p class="seat-name">{voteTargetName}</p>
          <p class="role-chip">Receiver</p>
        </div>
      </div>

      <div class="flex items-center gap-[3vw]">
        <p class="timer" class:is-low={votingTimeLeft < 5}>
          <Icon name="timer" size="5vh" />{Math.ceil(votingTimeLeft)}
        </p>
        {#if totalVoters > 0}
          <div class="progress-wrap">
            <div class="progress-label"><span>Votes in</span><span>{votesIn} / {totalVoters}</span></div>
            <div class="progress-track">
              <div class="progress-fill" style="transform: scaleX({Math.min(1, votesIn / totalVoters)})"></div>
            </div>
          </div>
        {/if}
      </div>

      {#if jury.length > 0}
        <div class="jury" data-testid="potato-tv-jury">
          <p class="tv-small text-app-muted">The jury (the two on trial don't vote)</p>
          <div class="jury-row">
            {#each jury as id (id)}
              <span class="juror" class:has-voted={votedIds.includes(id)}>
                <PlayerIcon player={playerById(state?.players, id, "")} size={Math.round(vh * 6.5)} />
                {#if votedIds.includes(id)}<span class="juror-check"><Icon name="check" size="2.8vh" /></span>{/if}
              </span>
            {/each}
            {#if juryMore > 0}<span class="tv-small text-app-muted">+{juryMore}</span>{/if}
          </div>
        </div>
      {/if}
      {#if ownerStillAway}
        <p class="tv-small t-hot font-semibold">{votePotatoDeviceName}: get your phone back to vote</p>
      {/if}
    </div>

  {:else if subPhase === "results"}
    <!-- A TV can't scroll: the verdict sits beside the standings, which go
         to two columns past six players (up to 12). -->
    <div class="flex w-full max-w-[86rem] flex-col gap-[2.2vh]" data-testid="potato-tv-result">
      <div class="flex items-center justify-center gap-[1.5vw]">
        <h1 class="tv-title t-hot">Round results</h1>
        {#if resultPractice}<span class="chip tv-chip">Practice round — no points</span>{/if}
      </div>

      <div class="grid grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] items-start gap-[2.5vw]">
        <div class="flex flex-col gap-[2vh]">
          <div class="verdict-card slam-in">
            <p class="verdict-eyebrow t-bad">Burned</p>
            <span class="charred"><PlayerIcon player={playerById(state?.players, resultLoserId, resultLoserName)} size={Math.round(vh * 12)} /></span>
            <p class="verdict-name">{resultLoserName}</p>
            <p class="verdict-points t-bad">−{resultLoserPenalty}</p>
            <p class="tv-small text-app-muted">{verdictLine(resultVerdict, resultHolderVotes, resultTargetVotes)}</p>
          </div>

          <div class="flex items-stretch gap-[1.2vw]">
            <div class="stat-card">
              <p class="stat-num t-hot">{resultPassCount}</p>
              <p class="stat-label">Passes</p>
            </div>
            {#if resultFastestName && resultFastestId}
              <div class="stat-card fastest animate-pop-in" data-testid="potato-tv-fastest">
                <PlayerIcon player={playerById(state?.players, resultFastestId, resultFastestName)} size={Math.round(vh * 6)} />
                <div class="min-w-0 text-left">
                  <p class="stat-name truncate">{resultFastestName}</p>
                  <p class="stat-label inline-flex items-center gap-1"><Icon name="bolt" />Fastest hands · {seconds(resultFastestAvgMs)} s · +{resultFastestBonus}</p>
                </div>
              </div>
            {/if}
          </div>
        </div>

        <!-- Standings (already include this round) -->
        <div class="standings">
          <p class="eyebrow text-center mb-[1.2vh]">Standings</p>
          <div class="grid gap-y-[0.8vh] {sortedPlayers.length > 6 ? 'grid-cols-2 gap-x-[1.5vw]' : ''}">
            {#each sortedPlayers as p, i (p.id)}
              <div class="row" class:is-burned={p.id === resultLoserId} animate:flip={{ duration: 600 }}>
                <span class="rank">{displayRank(sortedPlayers, i)}</span>
                <PlayerIcon player={p} size={Math.round(vh * 4.4)} />
                <span class="row-name">
                  <span class="truncate">{p.name}</span>
                  {#if p.id === resultLoserId}<Icon name="boom" size="2.6vh" label="Burned" />{/if}
                  {#if p.id === resultFastestId}<Icon name="bolt" size="2.6vh" label="Fastest hands" />{/if}
                </span>
                <span class="delta" class:neg={(resultScores[p.id] ?? 0) < 0} class:practice={resultPractice}>{formatDelta(resultScores[p.id] ?? 0)}</span>
                {#key p.score}<span class="total">{p.score}</span>{/key}
              </div>
            {/each}
          </div>
        </div>
      </div>
    </div>
    {#if resultFastestName}<Confetti count={40} duration={2.6} />{/if}
  {/if}
</div>

<style>
  .hp-tv {
    --hp-hot: #ff8a3d;
    --hp-hot-text: #ffab70;
    --hp-bad: #f87171;
    --hp-good: #4ade80;
    position: relative;
    overflow: hidden;
    isolation: isolate;
  }
  :global(.light) .hp-tv {
    --hp-hot-text: #c2410c;
    --hp-bad: #b91c1c;
    --hp-good: #15803d;
  }
  .t-hot { color: var(--hp-hot-text); }
  .t-bad { color: var(--hp-bad); }

  .tv-eyebrow { font-size: clamp(0.8rem, 1.9vh, 1.1rem); }
  .tv-title { font-size: clamp(1.6rem, 5vh, 3rem); font-weight: 900; line-height: 1.1; }
  .tv-display {
    font-family: var(--font-display);
    font-size: clamp(3rem, 11vh, 7rem);
    line-height: 0.9;
    letter-spacing: 0.04em;
  }
  .tv-body { font-size: clamp(1rem, 2.8vh, 1.75rem); }
  .tv-small { font-size: clamp(0.8rem, 2vh, 1.2rem); }
  .tv-notice { font-size: clamp(1.1rem, 3.2vh, 2rem); font-weight: 700; text-align: center; }
  .tv-chip { font-size: clamp(0.85rem, 2.1vh, 1.3rem); padding: 0.6vh 1.1vw; }

  /* Edges of the screen glow hotter with each heat level. */
  .heat-vignette {
    position: absolute;
    inset: 0;
    z-index: -1;
    pointer-events: none;
    background: radial-gradient(ellipse at center, transparent 42%, rgba(255, 90, 40, 0.45) 100%);
    opacity: var(--vignette-op, 0);
    transition: opacity 800ms ease;
  }

  .bob { animation: bob 2.4s ease-in-out infinite; }
  @keyframes bob {
    0%, 100% { transform: translateY(0) rotate(-3deg); }
    50% { transform: translateY(-1.5vh) rotate(3deg); }
  }

  /* ── The chase lane ────────────────────────────────────────────── */
  .lane {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto minmax(0, 1fr);
    align-items: center;
    gap: 2vw;
    width: min(94vw, 84rem);
  }
  .seat { display: flex; justify-content: center; min-width: 0; }
  .seat-inner { display: flex; flex-direction: column; align-items: center; gap: 0.8vh; min-width: 0; max-width: 100%; }
  .seat-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: clamp(1.1rem, 3.6vh, 2.2rem);
    font-weight: 800;
    color: var(--text-primary);
  }
  .seat-caption { font-size: clamp(0.8rem, 2.1vh, 1.25rem); font-weight: 600; color: var(--text-muted); }
  .target-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-display);
    font-size: clamp(2rem, 7.5vh, 4.75rem);
    line-height: 0.95;
    letter-spacing: 0.03em;
    color: var(--hp-hot-text);
  }
  /* A pass: the receiver slides over from the target seat into the holder seat. */
  .enter-pass { animation: seat-from-right 560ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
  @keyframes seat-from-right {
    0% { transform: translateX(calc(min(94vw, 84rem) * 0.62)) scale(0.8); opacity: 0.4; }
    70% { transform: translateX(-1.5vw) scale(1.04); opacity: 1; }
    100% { transform: translateX(0) scale(1); opacity: 1; }
  }
  /* "Not me": the potato bounces back to the previous holder. */
  .enter-back { animation: seat-back 520ms ease-out both; }
  @keyframes seat-back {
    0% { transform: translateX(-12vw); opacity: 0; }
    60% { transform: translateX(1.5vw); opacity: 1; }
    75% { transform: translateX(-1vw); }
    100% { transform: translateX(0); }
  }

  .potato-stage {
    position: relative;
    display: grid;
    place-items: center;
    width: 26vh;
    height: 26vh;
  }
  .glow {
    position: absolute;
    inset: -18%;
    border-radius: 9999px;
    background: radial-gradient(circle, rgba(255, 138, 61, 0.6), rgba(239, 68, 68, 0.18) 55%, transparent 70%);
    transform: scale(var(--glow-scale, 0.9));
    animation: glow var(--halo-dur, 2.4s) ease-in-out infinite;
    transition: transform 700ms ease;
  }
  @keyframes glow {
    0%, 100% { opacity: 0.55; }
    50% { opacity: 1; }
  }
  /* The burning fuse: a spark racing round the disc, faster as it heats. */
  .fuse-ring {
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    background: conic-gradient(from 0deg, transparent 0 68%, rgba(255, 216, 77, 0.15) 76%, var(--pop-yellow) 92%, #ffffff 96%, transparent 97%);
    -webkit-mask: radial-gradient(circle, transparent 60%, #000 61%, #000 70%, transparent 71%);
    mask: radial-gradient(circle, transparent 60%, #000 61%, #000 70%, transparent 71%);
    animation: spin var(--fuse-dur, 3.2s) linear infinite;
  }
  .hop { animation: hop 460ms cubic-bezier(0.3, 0.9, 0.4, 1.2) both; }
  @keyframes hop {
    0% { transform: translateY(0) scale(1, 1); }
    30% { transform: translateY(-4vh) scale(0.92, 1.08); }
    65% { transform: translateY(0) scale(1.1, 0.9); }
    100% { transform: translateY(0) scale(1, 1); }
  }
  .potato-disc {
    display: grid;
    place-items: center;
    width: 21vh;
    height: 21vh;
    border-radius: 9999px;
    background: radial-gradient(circle at 35% 30%, #ffb36b, #ff6a2b 55%, #d61f1f);
    border: 0.6vh solid #ffc27a;
    box-shadow: 0 2vh 5vh -1.5vh rgba(220, 38, 38, 0.65);
  }
  .wobble { display: inline-block; animation: wobble var(--wobble-dur, 2.6s) ease-in-out infinite; }
  @keyframes wobble {
    0%, 100% { transform: rotate(calc(var(--wobble-amp, 2deg) * -1)); }
    50% { transform: rotate(var(--wobble-amp, 2deg)) scale(1.04); }
  }
  .flow { color: var(--hp-hot-text); animation: flow 1.1s ease-in-out infinite; }
  @keyframes flow {
    0%, 100% { transform: translateX(-0.8vw); opacity: 0.6; }
    50% { transform: translateX(0.8vw); opacity: 1; }
  }
  .pass-count { display: inline-flex; align-items: baseline; gap: 0.6vw; }
  .count-pop {
    display: inline-block;
    font-family: var(--font-display);
    font-size: clamp(2.2rem, 8vh, 5rem);
    line-height: 1;
    color: var(--text-primary);
    animation: count-pop 420ms cubic-bezier(0.3, 1.5, 0.5, 1) both;
  }
  @keyframes count-pop {
    0% { transform: scale(1); }
    40% { transform: scale(1.3); }
    100% { transform: scale(1); }
  }
  .pass-label { font-size: clamp(0.8rem, 2vh, 1.2rem); font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; color: var(--text-faint); }
  .heat-chip {
    color: var(--hp-hot-text);
    border-color: color-mix(in srgb, var(--hp-hot) 45%, transparent);
    background-color: color-mix(in srgb, var(--hp-hot) 14%, transparent);
  }
  [data-heat="3"] .heat-chip { animation: shake-x 420ms ease-in-out infinite; }

  /* ── BOOM ──────────────────────────────────────────────────────── */
  .boom-flash {
    position: fixed;
    inset: 0;
    z-index: 50;
    pointer-events: none;
    background: radial-gradient(circle at 50% 40%, #ffffff, #ffd84d 35%, #ff8a3d 70%);
    opacity: 0;
    animation: flash 320ms ease-out both;
  }
  @keyframes flash {
    0% { opacity: 0; }
    25% { opacity: 0.92; }
    100% { opacity: 0; }
  }
  .boom-stage {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.6vh;
    animation: big-shake 360ms ease-in-out 80ms both;
  }
  @keyframes big-shake {
    0%, 100% { transform: translate(0, 0); }
    20% { transform: translate(-1.6vw, 0.6vh); }
    40% { transform: translate(1.4vw, -0.8vh); }
    60% { transform: translate(-1vw, 0.5vh); }
    80% { transform: translate(0.6vw, -0.3vh); }
  }
  .boom-mark { position: relative; display: grid; place-items: center; }
  .boom-pop { display: inline-block; animation: boom-pop 440ms cubic-bezier(0.2, 0.9, 0.3, 1.25) both; }
  @keyframes boom-pop {
    0% { transform: scale(0.2) rotate(-18deg); opacity: 0; }
    55% { transform: scale(1.15) rotate(5deg); opacity: 1; }
    100% { transform: scale(1) rotate(0deg); opacity: 1; }
  }
  .ring {
    position: absolute;
    width: 18vh;
    height: 18vh;
    border-radius: 9999px;
    border: 1.4vh solid var(--pop-orange);
    opacity: 0;
    animation: ring 640ms ease-out both;
  }
  .ring-b { border-color: var(--pop-yellow); border-width: 0.8vh; animation-delay: 110ms; }
  @keyframes ring {
    0% { transform: scale(0.1); opacity: 1; }
    100% { transform: scale(3); opacity: 0; }
  }
  .boom-word {
    font-family: var(--font-display);
    font-size: clamp(3rem, 10vh, 6.5rem);
    line-height: 0.9;
    letter-spacing: 0.05em;
    color: var(--hp-bad);
  }
  .accused-row { display: flex; align-items: center; justify-content: center; gap: 4vw; }
  .accused { position: relative; display: flex; flex-direction: column; align-items: center; gap: 0.6vh; min-width: 0; max-width: 30vw; }
  .slide-up { animation: slide-up 480ms cubic-bezier(0.2, 0.8, 0.2, 1) 520ms both; }
  .slide-up.later { animation-delay: 700ms; }
  @keyframes slide-up {
    0% { transform: translateY(5vh); opacity: 0; }
    100% { transform: translateY(0); opacity: 1; }
  }
  /* Smoke curling off the scorched holder. */
  .smoke { position: absolute; top: -1vh; left: 50%; width: 0; height: 0; }
  .smoke i {
    position: absolute;
    top: -2.4vh;
    width: 4.8vh;
    height: 4.8vh;
    margin-left: -2.4vh;
    border-radius: 9999px;
    background: radial-gradient(circle, rgba(120, 110, 104, 0.75) 0%, rgba(120, 110, 104, 0.35) 55%, transparent 72%);
    filter: blur(0.35vh);
    opacity: 0;
    animation: smoke 2.6s ease-out 0.8s infinite;
  }
  .smoke i:nth-child(2) { left: -2.5vh; animation-delay: 1.3s; }
  .smoke i:nth-child(3) { left: 2.5vh; animation-delay: 1.75s; }
  @keyframes smoke {
    0% { transform: translate(0, 1vh) scale(0.4); opacity: 0; }
    20% { opacity: 0.9; }
    100% { transform: translate(1.2vh, -9vh) scale(2.1); opacity: 0; }
  }
  /* A scorched sticker for whoever got burned. */
  .charred {
    display: inline-flex;
    border-radius: 9999px;
    filter: grayscale(0.75) sepia(0.45) brightness(0.72) contrast(1.1);
    box-shadow: 0 0 0 0.5vh color-mix(in srgb, #3b1d12 60%, transparent);
  }

  /* ── Vote ──────────────────────────────────────────────────────── */
  .versus { display: flex; align-items: center; justify-content: center; gap: 5vw; }
  .suspect { position: relative; display: flex; flex-direction: column; align-items: center; gap: 0.8vh; max-width: 30vw; }
  .suspect-badge {
    position: absolute;
    top: -1vh;
    right: -1vh;
    z-index: 1;
    display: grid;
    place-items: center;
    width: 7vh;
    height: 7vh;
    border-radius: 9999px;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    box-shadow: var(--shadow-panel);
  }
  .role-chip {
    padding: 0.4vh 1vw;
    border-radius: 9999px;
    font-size: clamp(0.75rem, 1.9vh, 1.1rem);
    font-weight: 800;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--hp-hot-text);
    background: color-mix(in srgb, var(--hp-hot) 14%, transparent);
  }
  .vs { font-family: var(--font-display); font-size: clamp(1.8rem, 6vh, 3.5rem); color: var(--text-dim); }
  .timer {
    display: inline-flex;
    align-items: center;
    gap: 0.8vw;
    font-family: var(--font-display);
    font-size: clamp(2.2rem, 7vh, 4.5rem);
    line-height: 1;
    color: var(--text-primary);
  }
  .timer.is-low { color: var(--hp-bad); animation: pulse-scale 1s ease-in-out infinite; }
  @keyframes pulse-scale {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.08); }
  }
  .progress-wrap { width: min(30vw, 22rem); }
  .progress-label { display: flex; justify-content: space-between; font-size: clamp(0.8rem, 2vh, 1.2rem); color: var(--text-muted); margin-bottom: 0.6vh; }
  .progress-track { height: 1.6vh; border-radius: 9999px; overflow: hidden; background: var(--bg-surface-dim); }
  .progress-fill {
    height: 100%;
    border-radius: 9999px;
    background: linear-gradient(90deg, var(--pop-orange), #ef4444);
    transform-origin: left center;
    transition: transform 360ms ease-out;
  }
  .jury { display: flex; flex-direction: column; align-items: center; gap: 0.8vh; }
  .jury-row { display: flex; align-items: center; gap: 1vw; }
  .juror { position: relative; display: inline-flex; opacity: 0.45; transition: opacity 240ms ease, transform 240ms ease; }
  .juror.has-voted { opacity: 1; transform: translateY(-0.5vh); }
  .juror-check { position: absolute; right: -0.6vh; bottom: -0.6vh; display: inline-flex; animation: pop-in 360ms both; }

  /* ── Results ───────────────────────────────────────────────────── */
  .verdict-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.8vh;
    padding: 2.4vh 1.5vw;
    border-radius: var(--radius-lg);
    text-align: center;
    background: color-mix(in srgb, #ef4444 12%, var(--bg-surface));
    border: 2px solid color-mix(in srgb, #ef4444 55%, transparent);
    box-shadow: var(--shadow-panel);
  }
  .slam-in { animation: slam-in 380ms cubic-bezier(0.3, 1.4, 0.5, 1) both; }
  @keyframes slam-in {
    0% { opacity: 0; transform: scale(1.3); }
    100% { opacity: 1; transform: scale(1); }
  }
  .verdict-eyebrow { font-size: clamp(0.75rem, 1.9vh, 1.1rem); font-weight: 800; letter-spacing: 0.18em; text-transform: uppercase; }
  .verdict-name { font-size: clamp(1.5rem, 5vh, 3rem); font-weight: 900; line-height: 1.05; color: var(--text-primary); }
  .verdict-points { font-family: var(--font-display); font-size: clamp(1.6rem, 5vh, 3rem); line-height: 1; }
  .stat-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.4vh;
    padding: 1.6vh 1.2vw;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
  }
  .stat-card.fastest { flex: 1; flex-direction: row; gap: 1vw; min-width: 0; justify-content: flex-start; }
  .stat-num { font-family: var(--font-display); font-size: clamp(1.8rem, 5.5vh, 3.25rem); line-height: 1; }
  .stat-name { font-size: clamp(1rem, 2.8vh, 1.7rem); font-weight: 800; color: var(--text-primary); }
  .stat-label { font-size: clamp(0.7rem, 1.8vh, 1.05rem); font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-faint); }
  .standings {
    padding: 1.8vh 1.2vw;
    border-radius: var(--radius-md);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .row {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 0.7vw;
    padding: 0.5vh 0.6vw;
    border-radius: var(--radius-sm);
    font-size: clamp(0.9rem, 2.4vh, 1.4rem);
  }
  .row.is-burned { background: color-mix(in srgb, #ef4444 12%, transparent); }
  .rank { width: 1.8em; text-align: center; font-weight: 800; color: var(--text-faint); }
  .row-name { display: inline-flex; flex: 1; min-width: 0; align-items: center; gap: 0.4vw; font-weight: 700; color: var(--text-primary); }
  .row.is-burned .row-name { color: var(--hp-bad); }
  .delta {
    font-size: 0.85em;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    color: var(--hp-good);
    animation: delta-float 900ms cubic-bezier(0.2, 0.8, 0.2, 1) 250ms both;
  }
  .delta.neg { color: var(--hp-bad); }
  .delta.practice { opacity: 0.6; text-decoration: line-through; }
  @keyframes delta-float {
    0% { opacity: 0; transform: translateY(1.2vh) scale(0.8); }
    60% { opacity: 1; transform: translateY(-0.6vh) scale(1.1); }
    100% { opacity: 1; transform: translateY(0) scale(1); }
  }
  .total {
    min-width: 2.6em;
    text-align: right;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
    animation: count-pop 420ms cubic-bezier(0.3, 1.5, 0.5, 1) both;
  }

  @media (prefers-reduced-motion: reduce) {
    /* Keep the icon and words; drop flash, shake, wobble and loops. */
    .boom-flash, .ring, .smoke { display: none; }
    .boom-stage, .wobble, .bob, .glow, .fuse-ring, .flow, .timer.is-low, [data-heat="3"] .heat-chip { animation: none; }
  }
</style>
