<script lang="ts">
  /**
   * Phone game component for "Word Build" (registry-27).
   *
   * The phone lies on the table as one big letter tile. It shows its letters
   * and how many pieces the team has, never where its piece goes: working
   * out the order is the puzzle. Any teammate can lock the team in; the
   * other team then judges the word. Teams stay together all game, so the
   * phone says once when this player's team was drawn, joined or changed,
   * and the result shows the running team totals. The reveal lists every
   * other real word the team's pieces could spell (each one counts).
   *
   * Server messages listened:
   *   wb_round_setup, wb_round_go, wb_teams_update, wb_team_done,
   *   wb_round_reveal, wb_judging, wb_verdict, wb_round_result, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import WordBuildWord from "../shared/WordBuildWord.svelte";
  import { errorHaptic, impactHaptic, successHaptic } from "../../lib/haptics";
  import {
    installWordBuildAudioUnlock,
    playLockStamp,
    playTileClack,
    playVerdict,
    setWordBuildSoundEnabled,
    unlockWordBuildAudio,
    wordBuildSoundEnabled,
  } from "../shared/wordBuildFx";
  import {
    alsoCountsLine,
    claimLine,
    formatSecs,
    fragmentFontSize,
    judgeWordsLine,
    mergeClaim,
    phoneOutcome,
    piecesLabel,
    remainingMsAtArrival,
    teamLabel,
    teamNoteText,
    totalsLine,
    verdictSummary,
  } from "../shared/wordBuild";
  import type { WbTeamNote } from "../shared/wordBuild";
  import type {
    WbClaim,
    WbGoMsg,
    WbJudgingMsg,
    WbResultMsg,
    WbRevealMsg,
    WbSetupMsg,
    WbTeam,
    WbTeamDoneMsg,
    WbTeamsUpdateMsg,
  } from "../shared/wordBuild";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: tvConnected = !!state.viewScreenConnected;

  /** C9: per-handler unsubscribe fns so onDestroy deregisters every handler. */
  let unsubs: Array<() => void> = [];

  // ── Sub-phase ───────────────────────────────────────────────────
  type SubPhase = "waiting" | "playing" | "spectating" | "reveal" | "result";
  let subPhase: SubPhase = "waiting";

  // ── Round ───────────────────────────────────────────────────────
  /** The round's server start time; identifies the round across resyncs. */
  let roundKey = 0;
  let practice = false;
  let teams: WbTeam[] = [];
  let myTeamId = "";
  let myFragment = "";
  let teamSize = 1;
  let hasDoneButton = false;
  /** Bumped when this phone's letters change, to replay the pop-in. */
  let fragmentKey = 0;

  // ── Clocks (local deadlines, set once per message: skew-safe) ───
  let buildDeadline = 0;
  let buildLeftMs = 0;
  let judgeDeadline = 0;
  let judgeLeftMs = 0;
  let ticker: ReturnType<typeof setInterval> | null = null;

  // ── Lock-in ─────────────────────────────────────────────────────
  let doneSent = false;
  let doneByTeam: Record<string, WbTeamDoneMsg> = {};
  /** Bumped when the other team locks in, to shake the timer once. */
  let shakeKey = 0;

  // ── Drops ───────────────────────────────────────────────────────
  let notice = "";
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Fixed teams ─────────────────────────────────────────────────
  /** How this phone's team came about this round (shown once, briefly). */
  let teamNote: WbTeamNote = "kept";
  let teamNoteMsg = "";
  let teamNoteTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Reveal / judging ────────────────────────────────────────────
  let correctWord = "";
  /** The real words each team's pieces can spell (every one counts). */
  let validWordsByTeam: Record<string, string[]> = {};
  let validWords: string[] = [];
  let claims: WbClaim[] = [];
  /** Verdicts this phone sent, by claimed team (shown until the echo). */
  let sentVerdicts: Record<string, boolean> = {};

  // ── Result ──────────────────────────────────────────────────────
  let result: WbResultMsg | null = null;

  // ── Skipped ─────────────────────────────────────────────────────
  let roundSkipped = false;
  let skipReason = "";

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setWordBuildSoundEnabled(soundOn);
  }

  // ── Actions ─────────────────────────────────────────────────────
  function handleDone() {
    if (!myTeamId || doneSent || doneByTeam[myTeamId]) return;
    doneSent = true;
    unlockWordBuildAudio();
    impactHaptic("heavy");
    room.send("game_input", { action: "wb_done" });
  }

  function judge(teamId: string, correct: boolean) {
    if (sentVerdicts[teamId] !== undefined) return;
    unlockWordBuildAudio();
    playVerdict(correct);
    sentVerdicts = { ...sentVerdicts, [teamId]: correct };
    room.send("game_input", { action: "wb_confirm", correct, teamId });
  }

  // ── Clock ───────────────────────────────────────────────────────
  function tick() {
    const now = Date.now();
    buildLeftMs = buildDeadline > 0 ? Math.max(0, buildDeadline - now) : 0;
    judgeLeftMs = judgeDeadline > 0 ? Math.max(0, judgeDeadline - now) : 0;
  }

  function setBuildClock(msg: { serverTimestamp: number; roundDurationMs: number; remainingMs?: number }) {
    const now = Date.now();
    // Set the time left at once, so a fresh round never flashes a red "0".
    buildLeftMs = remainingMsAtArrival(now, msg);
    buildDeadline = now + buildLeftMs;
  }

  function showNotice(text: string) {
    notice = text;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = ""), 6000);
  }

  function resetRound(key: number) {
    roundKey = key;
    roundSkipped = false;
    doneSent = false;
    doneByTeam = {};
    shakeKey = 0;
    correctWord = "";
    validWordsByTeam = {};
    validWords = [];
    claims = [];
    sentVerdicts = {};
    result = null;
    judgeDeadline = 0;
    judgeLeftMs = 0;
    notice = "";
  }

  // ── Message handlers ────────────────────────────────────────────
  function showTeamNote(note: WbTeamNote | undefined, teamId: string) {
    teamNote = note ?? "kept";
    teamNoteMsg = teamNoteText(note, teamId);
    if (teamNoteTimer) clearTimeout(teamNoteTimer);
    teamNoteTimer = teamNoteMsg ? setTimeout(() => (teamNoteMsg = ""), 8000) : null;
  }

  function onRoundSetup(data: WbSetupMsg) {
    if (data.serverTimestamp !== roundKey) {
      resetRound(data.serverTimestamp);
      subPhase = "playing";
      showTeamNote(data.teamNote, data.myTeamId);
      playTileClack();
    } else if (subPhase === "waiting" || subPhase === "spectating") {
      subPhase = "playing";
    }
    practice = !!data.practice;
    teams = data.teams;
    myTeamId = data.myTeamId;
    if (data.myFragment !== myFragment) fragmentKey += 1;
    myFragment = data.myFragment;
    teamSize = Math.max(1, data.teamSize);
    hasDoneButton = data.hasDoneButton;
    setBuildClock(data);
  }

  /** Phones only act on this when they have no letters this round. */
  function onRoundGo(data: WbGoMsg) {
    if (data.serverTimestamp === roundKey) return;
    resetRound(data.serverTimestamp);
    practice = !!data.practice;
    teams = data.teams;
    myTeamId = "";
    myFragment = "";
    hasDoneButton = false;
    subPhase = "spectating";
    setBuildClock(data);
  }

  function onTeamsUpdate(data: WbTeamsUpdateMsg) {
    teams = data.teams;
    if (myTeamId && data.teamId === myTeamId && data.droppedName) {
      showNotice(
        data.lettersMoved
          ? `${data.droppedName} left — their letters moved to the phones beside them`
          : `${data.droppedName} left the game`,
      );
    }
  }

  function onTeamDone(data: WbTeamDoneMsg) {
    const fresh = !doneByTeam[data.teamId];
    doneByTeam = { ...doneByTeam, [data.teamId]: data };
    if (!fresh || subPhase !== "playing") return;
    if (data.teamId === myTeamId) {
      successHaptic();
      playLockStamp(true);
    } else if (myTeamId && !doneByTeam[myTeamId]) {
      shakeKey += 1;
      impactHaptic("medium");
      playLockStamp(false);
    }
  }

  function onRoundReveal(data: WbRevealMsg) {
    correctWord = data.correctWord;
    validWords = data.validWords ?? [];
    validWordsByTeam = data.validWordsByTeam ?? {};
    buildDeadline = 0;
    buildLeftMs = 0;
    if (subPhase !== "result") subPhase = "reveal";
  }

  function onJudging(data: WbJudgingMsg) {
    claims = data.claims;
    judgeDeadline = Date.now() + Math.max(0, data.remainingMs);
    tick();
  }

  function onVerdict(data: WbClaim) {
    claims = mergeClaim(claims, data);
  }

  function onRoundResult(data: WbResultMsg) {
    const first = result === null;
    result = data;
    correctWord = data.correctWord;
    validWords = data.validWords ?? validWords;
    validWordsByTeam = data.validWordsByTeam ?? validWordsByTeam;
    practice = !!data.practice || practice;
    judgeDeadline = 0;
    subPhase = "result";
    if (first && myTeamId) {
      const outcome = phoneOutcome(data, myTeamId);
      if (outcome.points > 0) successHaptic();
      else errorHaptic();
    }
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ───────────────────────────────────────────────────
  onMount(() => {
    soundOn = wordBuildSoundEnabled();
    removeAudioUnlock = installWordBuildAudioUnlock();
    unsubs = [
      room.onMessage("wb_round_setup", onRoundSetup),
      room.onMessage("wb_round_go", onRoundGo),
      room.onMessage("wb_teams_update", onTeamsUpdate),
      room.onMessage("wb_team_done", onTeamDone),
      room.onMessage("wb_round_reveal", onRoundReveal),
      room.onMessage("wb_judging", onJudging),
      room.onMessage("wb_verdict", onVerdict),
      room.onMessage("wb_round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
    ticker = setInterval(tick, 100);
    // S52 (theme #1): a refresh mid-round missed the one-shot wb_round_setup;
    // ask the server to replay our assignment so we're not stranded.
    requestRoundState(room);
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    if (noticeTimer) clearTimeout(noticeTimer);
    if (teamNoteTimer) clearTimeout(teamNoteTimer);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Lookups ─────────────────────────────────────────────────────
  /** A teammate's PlayerState by id, falling back to their name (after a reconnect the id changes). */
  function lookupPlayer(s: RoomState, id: string, name: string): PlayerState | undefined {
    const byId = s.players.get(id);
    if (byId) return byId;
    for (const p of s.players.values()) if (p.name === name) return p;
    return undefined;
  }

  // ── Derived ─────────────────────────────────────────────────────
  $: myTeam = teams.find((t) => t.teamId === myTeamId);
  $: otherTeamId = myTeamId === "team-a" ? "team-b" : "team-a";
  $: myName = me?.name ?? "";
  $: myId = me?.id ?? "";
  $: mates = myTeam
    ? myTeam.playerIds.map((id, i) => ({ id, name: myTeam?.playerNames[i] ?? "?", holder: myTeam?.doneHolderId === id }))
    : [];
  $: holderName = mates.find((m) => m.holder)?.name ?? "";
  $: myDone = myTeamId ? doneByTeam[myTeamId] : undefined;
  $: otherDone = myTeamId ? doneByTeam[otherTeamId] : undefined;
  $: timerSecs = Math.ceil(buildLeftMs / 1000);
  $: urgent = buildLeftMs > 0 && buildLeftMs <= 10_000;
  $: myClaim = claims.find((c) => c.teamId === myTeamId);
  $: myClaimLine = myClaim ? claimLine(myClaim) : null;
  $: judgeClaims = myTeamId ? claims.filter((c) => c.judgeTeamId === myTeamId) : [];
  $: judgeSecs = Math.ceil(judgeLeftMs / 1000);
  $: outcome = result ? phoneOutcome(result, myTeamId) : null;
  $: alsoCounts = alsoCountsLine(correctWord, validWordsByTeam, validWords);
  $: resultTotals = result && !practice ? totalsLine(result.teamTotals) : "";
  $: myTeamClass = myTeamId === "team-b" ? "team-b" : "team-a";
</script>

<div
  class="wb flex-1 flex flex-col items-center"
  class:team-a={myTeamClass === "team-a"}
  class:team-b={myTeamClass === "team-b"}
  data-testid="word-build"
  data-sub-phase={subPhase}
>
  {#if roundSkipped}
    <div class="wb-center animate-rise-in" data-testid="wb-skipped">
      <IconTile name="flag" />
      <h2 class="display-title">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="wb-center animate-rise-in">
      <IconTile name="mark-word-build" size="4.5rem" />
      <h2 class="display-title">Word <span class="pop">Build</span></h2>
      <p class="text-app-secondary">Dealing the letters…</p>
      <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
    </div>

  {:else if subPhase === "spectating"}
    <div class="wb-center animate-rise-in" data-testid="wb-spectating">
      <IconTile name="eye" />
      <h2 class="display-title">Sit this one out</h2>
      <p class="text-app-secondary">You'll be on a team next round. Watch the teams build!</p>
      <span class="chip"><Icon name="timer" class="chip-icon" /> {timerSecs} s left</span>
    </div>

  {:else if subPhase === "playing"}
    <!-- Top strip: team, scale, clock -->
    <div class="wb-strip">
      <span class="wb-team-chip" data-testid="wb-team-label"><span class="wb-dot"></span>{teamLabel(myTeamId)}</span>
      <span class="wb-pieces" data-testid="wb-pieces">{piecesLabel(teamSize)}</span>
      <div class="flex items-center gap-1.5">
        <button
          type="button"
          class="btn btn-ghost btn-sm px-1.5"
          aria-pressed={soundOn}
          aria-label={soundOn ? "Sound on (tap to mute)" : "Sound off (tap to unmute)"}
          on:click={toggleSound}
          data-testid="wb-sound"
        >
          <Icon name={soundOn ? "speaker" : "speaker-off"} size="1.05em" />
        </button>
        {#key shakeKey}
          <span class="wb-timer" class:urgent class:animate-shake={shakeKey > 0} data-testid="wb-timer" aria-label="{timerSecs} seconds left">{timerSecs}</span>
        {/key}
      </div>
    </div>

    {#if otherDone && !myDone}
      <div class="wb-banner" role="status" data-testid="wb-other-done">
        <Icon name="bolt" size="1.3em" />
        <span>{teamLabel(otherTeamId)} locked in — hurry!</span>
      </div>
    {/if}
    {#if notice}
      <p class="wb-notice" role="status" data-testid="wb-drop-notice"><Icon name="swap" size="1.2em" /> {notice}</p>
    {:else if teamNoteMsg}
      <p class="wb-notice" role="status" data-testid="wb-team-note" data-note={teamNote}>
        <Icon name={teamNote === "drawn" ? "team" : "swap"} size="1.2em" /> {teamNoteMsg}
      </p>
    {/if}

    <!-- The letters: the whole phone, readable from standing height -->
    <div class="wb-tile" data-testid="wb-fragment-tile">
      {#if practice}<span class="wb-practice-tag">Practice</span>{/if}
      {#key fragmentKey}
        <span class="wb-letters animate-pop-in" style="font-size: {fragmentFontSize(myFragment.length)}" data-testid="wb-fragment">{myFragment}</span>
      {/key}
      {#if myDone}
        <span class="wb-stamp" data-testid="wb-locked-stamp"><Icon name="lock" size="1em" /> Locked</span>
      {/if}
    </div>

    <!-- Teammates and who holds Done -->
    <ul class="wb-mates" data-testid="wb-teammates" aria-label="Your team">
      {#each mates as mate (mate.id)}
        {@const p = lookupPlayer(state, mate.id, mate.name)}
        {@const isMe = mate.id === myId || mate.name === myName}
        <li class="wb-mate" class:me={isMe}>
          {#if p}<PlayerIcon player={p} size={20} />{/if}
          <span class="truncate">{isMe ? "You" : mate.name}</span>
          {#if mate.holder}<span class="wb-holder-badge" title="Has the Done button"><Icon name="check" size="0.95em" /></span>{/if}
        </li>
      {/each}
    </ul>

    <!-- Bottom strip: lock in -->
    <div class="wb-bottom">
      {#if myDone}
        <p class="wb-locked-line" data-testid="wb-locked-line">
          <Icon name="check" size="1.2em" />
          Locked at {formatSecs(myDone.elapsedMs)}{myDone.byName ? ` by ${myDone.byName === myName ? "you" : myDone.byName}` : ""} · {otherDone ? "judging next" : `waiting for ${teamLabel(otherTeamId)}`}
        </p>
      {:else if hasDoneButton}
        <button type="button" class="btn btn-success btn-lg btn-block wb-done" on:click={handleDone} disabled={doneSent} data-testid="wb-done-btn">
          <Icon name="check" mono size="1.35em" /> Done — we got it!
        </button>
      {:else}
        <div class="wb-assist">
          <p class="text-sm text-app-muted"><b class="text-app-primary">{holderName || "A teammate"}</b> has the Done button</p>
          <button type="button" class="btn btn-secondary wb-assist-btn" on:click={handleDone} disabled={doneSent} data-testid="wb-done-assist-btn">
            We got it
          </button>
        </div>
      {/if}
    </div>

  {:else if subPhase === "reveal"}
    <div class="wb-stack" data-testid="wb-reveal">
      <p class="eyebrow">The word was</p>
      <WordBuildWord word={correctWord} testid="wb-reveal-word" />
      {#if alsoCounts}
        <p class="wb-also" data-testid="wb-also-counts">{alsoCounts}</p>
      {/if}

      {#each judgeClaims as c (c.teamId)}
        {@const line = claimLine(c)}
        <section class="panel wb-judge animate-rise-in" data-testid="wb-judge-card" data-claim-team={c.teamId}>
          <p class="eyebrow">{c.selfJudge ? "Check your own word" : "You're the judge"}</p>
          <h3 class="wb-judge-q">Did {c.selfJudge ? "your team" : teamLabel(c.teamId)} spell it?</h3>
          {#if judgeWordsLine(c.validWords)}
            <p class="wb-judge-words" data-testid="wb-judge-words">{judgeWordsLine(c.validWords)} Another real word from these letters? Your call.</p>
          {/if}
          <p class="text-sm text-app-muted">
            {#if c.selfJudge}
              Nobody's left on {teamLabel(otherTeamId)} to check — be honest, the TV shows your answer.
            {:else}
              Walk over and read their phones left to right.{c.judgeHolderName ? ` ${c.judgeHolderName === myName ? "You lead" : `${c.judgeHolderName} leads`} — anyone on your team can answer.` : ""}
            {/if}
          </p>
          {#if c.verdict !== null}
            <p class="wb-verdict" class:good={line.tone === "correct"} class:bad={line.tone === "wrong"} data-testid="wb-judge-verdict">
              <Icon name={c.verdict ? "check" : "close"} size="1.2em" /> {line.text}
            </p>
          {:else if sentVerdicts[c.teamId] !== undefined}
            <p class="wb-verdict" data-testid="wb-judge-sent">Sending your verdict…</p>
          {:else}
            <div class="wb-judge-btns">
              <button type="button" class="btn btn-success btn-lg" on:click={() => judge(c.teamId, true)} data-testid="wb-judge-correct">
                <Icon name="check" mono size="1.25em" /> Correct
              </button>
              <button type="button" class="btn btn-danger btn-lg" on:click={() => judge(c.teamId, false)} data-testid="wb-judge-wrong">
                <Icon name="close" mono size="1.25em" /> Wrong
              </button>
            </div>
          {/if}
        </section>
      {/each}

      {#if myClaim && myClaimLine && !myClaim.selfJudge}
        <section class="panel wb-await" data-testid="wb-my-claim">
          <p class="eyebrow">Your word · locked at {formatSecs(myClaim.elapsedMs)}</p>
          {#if myClaim.verdict === null}
            <p class="wb-await-line"><span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span> {teamLabel(myClaim.judgeTeamId)} is checking your phones…</p>
          {:else}
            <p class="wb-verdict-stamp" class:good={myClaimLine.tone === "correct"} class:bad={myClaimLine.tone === "wrong"} data-testid="wb-my-verdict">{myClaimLine.text}</p>
          {/if}
        </section>
      {:else if myTeamId && !myClaim}
        <p class="text-sm text-app-muted" data-testid="wb-not-locked">Your team didn't lock in this time.</p>
      {/if}

      {#if claims.length > 0 && judgeDeadline > 0}
        <span class="chip" data-testid="wb-judge-timer"><Icon name="timer" class="chip-icon" /> {judgeSecs} s to judge</span>
      {:else if claims.length === 0}
        <p class="text-sm text-app-muted">Tallying…</p>
      {/if}
    </div>

  {:else if subPhase === "result" && result && outcome}
    <div class="wb-stack" data-testid="wb-result">
      <p class="eyebrow">{practice ? "Practice round" : "Round result"}</p>
      <h2
        class="display-title wb-outcome"
        class:animate-pop-in={outcome.tone !== "lose"}
        class:animate-shake={outcome.tone === "lose"}
        data-testid="wb-outcome"
        data-tone={outcome.tone}
      >{outcome.headline}</h2>
      {#if outcome.detail}<p class="text-sm text-app-muted -mt-1">{outcome.detail}</p>{/if}

      {#if outcome.tone !== "spectator"}
        <div class="wb-points animate-pop-in" class:scored={outcome.points > 0 && !practice} data-testid="wb-my-points">
          {practice ? "Practice — no points" : `+${outcome.points}`}
        </div>
      {/if}

      {#if tvConnected}
        <p class="text-sm font-semibold text-app-muted">Word &amp; team breakdown on the TV</p>
      {:else}
        <WordBuildWord word={correctWord} animate={false} />
        {#if alsoCounts}
          <p class="wb-also" data-testid="wb-result-also-counts">{alsoCounts}</p>
        {/if}

        <ul class="wb-rows">
          {#each result.teamResults as tr (tr.teamId)}
            {@const vs = verdictSummary(tr)}
            <li class="wb-row" class:team-a={tr.teamId === "team-a"} class:team-b={tr.teamId === "team-b"} class:mine={tr.teamId === myTeamId} data-testid="wb-result-row">
              <span class="wb-row-team"><span class="wb-dot"></span>{teamLabel(tr.teamId)}</span>
              <span class="wb-row-verdict"><Icon name={vs.icon} size="1.15em" /> {vs.text}</span>
              <span class="wb-row-pts">{practice ? "—" : `+${tr.points}`}</span>
            </li>
          {/each}
        </ul>
        {#if resultTotals}
          <p class="wb-totals" data-testid="wb-team-totals"><Icon name="trophy" size="1.15em" /> Game so far: {resultTotals}</p>
        {/if}
      {/if}
    </div>
  {/if}
</div>

<style>
  .wb {
    /* Team colours: bright fills (with dark text), readable text tones, and
       the dark letter-tile gradients that keep white letters at AA in both
       themes. */
    --team-a: var(--pop-teal);
    --team-b: var(--pop-orange);
    --team-a-text: #3cf2dc;
    --team-b-text: #ff9a52;
    --team-a-tile: linear-gradient(155deg, #0e7490 0%, #155e75 55%, #164e63 100%);
    --team-b-tile: linear-gradient(155deg, #c2410c 0%, #9a3412 55%, #7c2d12 100%);
    --game-accent: #ffb347;
    --game-accent-strong: #f59e0b;
    --team: var(--team-a);
    --team-text: var(--team-a-text);
    --team-tile: var(--team-a-tile);
    width: 100%;
    gap: 0.6rem;
    padding: 0.25rem 1rem calc(env(safe-area-inset-bottom) + 0.9rem);
    min-height: 0;
  }
  :global(.light) .wb {
    --team-a-text: #0f766e;
    --team-b-text: #c2410c;
    --game-accent: #b45309;
    --game-accent-strong: #92400e;
  }
  .team-a { --team: var(--team-a); --team-text: var(--team-a-text); --team-tile: var(--team-a-tile); }
  .team-b { --team: var(--team-b); --team-text: var(--team-b-text); --team-tile: var(--team-b-tile); }

  .wb-center {
    margin: auto 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    max-width: 22rem;
    text-align: center;
  }
  .wb-stack {
    width: 100%;
    max-width: 24rem;
    margin: auto 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.85rem;
    text-align: center;
  }

  .wb-dot {
    display: inline-block;
    width: 0.7em;
    height: 0.7em;
    border-radius: 9999px;
    background: var(--team);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--team) 30%, transparent);
  }

  /* ── Top strip ─────────────────────────────────────────────── */
  .wb-strip {
    width: 100%;
    max-width: 26rem;
    display: grid;
    grid-template-columns: auto 1fr auto;
    align-items: center;
    gap: 0.6rem;
  }
  .wb-team-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    font-size: 0.85rem;
    color: var(--team-text);
  }
  .wb-pieces {
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-muted);
    text-align: center;
  }
  .wb-timer {
    min-width: 3.2rem;
    text-align: right;
    font-family: var(--font-display);
    font-size: 2.6rem;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }
  .wb-timer.urgent { color: var(--danger); }

  .wb-banner {
    width: 100%;
    max-width: 26rem;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 0.55rem 0.9rem;
    border-radius: var(--radius-sm);
    background: var(--pop-yellow);
    color: #2a1f00;
    font-weight: 800;
    animation: wb-slide-down 320ms cubic-bezier(0.2, 0.9, 0.3, 1.1) both;
  }
  @keyframes wb-slide-down {
    from { opacity: 0; transform: translateY(-100%); }
    to { opacity: 1; transform: translateY(0); }
  }
  .wb-notice {
    width: 100%;
    max-width: 26rem;
    display: flex;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.85rem;
    color: var(--text-secondary);
    animation: wb-slide-down 320ms ease-out both;
  }

  /* ── The letter tile ───────────────────────────────────────── */
  .wb-tile {
    position: relative;
    width: 100%;
    max-width: 26rem;
    flex: 1 1 auto;
    min-height: 40vh;
    max-height: 62vh;
    display: grid;
    place-items: center;
    overflow: hidden;
    border-radius: var(--radius-xl);
    background: radial-gradient(120% 80% at 20% 0%, rgba(255, 255, 255, 0.18), rgba(255, 255, 255, 0) 55%), var(--team-tile);
    box-shadow: inset 0 0 0 3px color-mix(in srgb, var(--team) 55%, transparent), 0 18px 40px -18px rgba(0, 0, 0, 0.55);
    -webkit-user-select: none;
    user-select: none;
  }
  .wb-letters {
    font-family: var(--font-display);
    line-height: 0.9;
    letter-spacing: 0.04em;
    color: #ffffff;
    text-shadow: 0 6px 0 rgba(0, 0, 0, 0.22);
    padding-top: 0.06em;
  }
  .wb-practice-tag {
    position: absolute;
    top: 0.8rem;
    left: 0.9rem;
    padding: 0.2rem 0.6rem;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.3);
    color: #ffffff;
    font-size: 0.7rem;
    font-weight: 800;
    letter-spacing: 0.14em;
    text-transform: uppercase;
  }
  /* LOCKED: a stamp that lands across the tile. */
  .wb-stamp {
    position: absolute;
    bottom: 12%;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 1.1rem 0.25rem;
    border-radius: 0.8rem;
    background: var(--pop-lime);
    color: #14210a;
    border: 3px solid #14210a;
    font-family: var(--font-display);
    font-size: 2.4rem;
    letter-spacing: 0.08em;
    line-height: 1;
    transform: rotate(-8deg);
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.35);
    animation: wb-stamp 380ms cubic-bezier(0.3, 1.4, 0.5, 1) both;
  }
  @keyframes wb-stamp {
    from { opacity: 0; transform: rotate(-8deg) scale(1.4); }
    to { opacity: 1; transform: rotate(-8deg) scale(1); }
  }

  /* ── Teammates ─────────────────────────────────────────────── */
  .wb-mates {
    width: 100%;
    max-width: 26rem;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.3rem;
  }
  .wb-mate {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    max-width: 9rem;
    padding: 0.15rem 0.5rem 0.15rem 0.2rem;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .wb-mate.me { border-color: color-mix(in srgb, var(--team) 60%, transparent); color: var(--text-primary); }
  .wb-holder-badge { display: inline-flex; }

  /* ── Bottom strip ──────────────────────────────────────────── */
  .wb-bottom {
    width: 100%;
    max-width: 26rem;
  }
  .wb-done { gap: 0.5rem; }
  .wb-assist {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    text-align: left;
  }
  .wb-assist-btn { flex: none; }
  .wb-locked-line {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    min-height: 3rem;
    font-weight: 700;
    color: var(--text-secondary);
  }

  /* ── Judging ───────────────────────────────────────────────── */
  .wb-judge,
  .wb-await {
    width: 100%;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .wb-judge-q {
    font-family: var(--font-display);
    font-size: 2rem;
    line-height: 1;
    color: var(--text-primary);
  }
  .wb-judge-btns {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.75rem;
    margin-top: 0.25rem;
  }
  .wb-judge-btns .btn { gap: 0.4rem; }
  .wb-verdict {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    font-weight: 800;
    color: var(--text-secondary);
  }
  .wb-verdict.good { color: #4ade80; }
  .wb-verdict.bad { color: #f87171; }
  :global(.light) .wb-verdict.good { color: #15803d; }
  :global(.light) .wb-verdict.bad { color: #b91c1c; }
  .wb-await-line {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    color: var(--text-secondary);
  }
  .wb-verdict-stamp {
    align-self: center;
    padding: 0.3rem 1rem 0.2rem;
    border-radius: 0.7rem;
    border: 3px solid currentColor;
    font-family: var(--font-display);
    font-size: 1.9rem;
    letter-spacing: 0.06em;
    line-height: 1;
    transform: rotate(-4deg);
    animation: wb-stamp-soft 360ms cubic-bezier(0.3, 1.4, 0.5, 1) both;
  }
  .wb-verdict-stamp.good { color: #4ade80; }
  .wb-verdict-stamp.bad { color: #f87171; }
  :global(.light) .wb-verdict-stamp.good { color: #15803d; }
  :global(.light) .wb-verdict-stamp.bad { color: #b91c1c; }
  @keyframes wb-stamp-soft {
    from { opacity: 0; transform: rotate(-4deg) scale(1.35); }
    to { opacity: 1; transform: rotate(-4deg) scale(1); }
  }

  .wb-also {
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-secondary);
    margin-top: -0.25rem;
  }
  .wb-judge-words {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .wb-totals {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-secondary);
  }

  /* ── Result ────────────────────────────────────────────────── */
  .wb-outcome { font-size: clamp(2.2rem, 11vw, 3rem); }
  .wb-outcome[data-tone="win"] { color: var(--team-text); }
  .wb-points {
    padding: 0.35rem 1.2rem 0.2rem;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    color: var(--text-secondary);
    font-family: var(--font-display);
    font-size: 2.2rem;
    line-height: 1.05;
    animation-delay: 140ms;
  }
  .wb-points.scored {
    background: var(--pop-lime);
    border-color: #4d7c0f;
    color: #14210a;
  }
  .wb-rows {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }
  .wb-row {
    display: grid;
    grid-template-columns: auto 1fr auto;
    align-items: center;
    gap: 0.6rem;
    padding: 0.6rem 0.8rem;
    border-radius: var(--radius-sm);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    text-align: left;
  }
  .wb-row.mine { border-color: color-mix(in srgb, var(--team) 65%, transparent); }
  .wb-row-team {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-weight: 800;
    color: var(--team-text);
  }
  .wb-row-verdict {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.85rem;
    color: var(--text-secondary);
  }
  .wb-row-pts {
    font-family: var(--font-display);
    font-size: 1.5rem;
    color: var(--text-primary);
  }

  @media (prefers-reduced-motion: reduce) {
    .wb-points { animation-delay: 0ms; }
  }
</style>
