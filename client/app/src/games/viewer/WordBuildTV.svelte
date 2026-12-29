<script lang="ts">
  /**
   * TV/Viewer game component for "Word Build" (registry-27). Display-only.
   *
   * Build: a draining timer bar and one lane per team with a blank tile per
   * phone (count only — never the letters); a team's tiles flip face-up when
   * it locks in. Reveal: the word flips in letter by letter, then each claim
   * and its verdict ("Team B says CORRECT"). Result: the winner headline,
   * +100 / +50 chips per team, and confetti for the winner. Teams stay
   * together all game, so the lanes and result cards carry each team's
   * running total; the reveal and result list any other real word a team's
   * pieces could spell (each one counts).
   *
   * Server messages listened:
   *   wb_round_go, wb_teams_update, wb_team_done, wb_round_reveal,
   *   wb_judging, wb_verdict, wb_round_result, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import WordBuildWord from "../shared/WordBuildWord.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    installWordBuildAudioUnlock,
    playLockStamp,
    playTileClack,
    playVerdict,
    playWordFanfare,
    playWordReveal,
    setWordBuildSoundEnabled,
    wordBuildSoundEnabled,
  } from "../shared/wordBuildFx";
  import {
    alsoCountsLine,
    claimLine,
    formatSecs,
    judgedByLine,
    mergeClaim,
    remainingMsAtArrival,
    resultHeadline,
    teamLabel,
    verdictSummary,
  } from "../shared/wordBuild";
  import type {
    WbClaim,
    WbGoMsg,
    WbJudgingMsg,
    WbResultMsg,
    WbRevealMsg,
    WbTeam,
    WbTeamDoneMsg,
    WbTeamsUpdateMsg,
  } from "../shared/wordBuild";

  export let room: Room;
  export let state: RoomState;

  let unsubs: Array<() => void> = [];

  type SubPhase = "waiting" | "playing" | "reveal" | "result";
  let subPhase: SubPhase = "waiting";

  /** Rosters that don't fit a lane show "+N more". */
  const ROSTER_CAP = 8;

  // ── Round ───────────────────────────────────────────────────────
  let roundKey = 0;
  let practice = false;
  let teams: WbTeam[] = [];
  let doneByTeam: Record<string, WbTeamDoneMsg> = {};
  /** Team points banked before this round, and how many rounds were scored. */
  let teamTotals: Record<string, number> = {};
  let scoredRounds = 0;
  let dropNotice = "";
  let dropTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Clocks (local deadlines: skew-safe) ─────────────────────────
  let buildTotalMs = 60_000;
  let buildDeadline = 0;
  let buildLeftMs = 0;
  let judgeTotalMs = 15_000;
  let judgeDeadline = 0;
  let judgeLeftMs = 0;
  let ticker: ReturnType<typeof setInterval> | null = null;

  // ── Reveal / judging / result ───────────────────────────────────
  let correctWord = "";
  let validWords: string[] = [];
  let validWordsByTeam: Record<string, string[]> = {};
  /** The word has flipped in once this round; later screens show it still. */
  let wordShown = false;
  /** When the reveal screen appeared (a reveal followed at once by the result never got seen). */
  let revealAt = 0;
  let claims: WbClaim[] = [];
  let result: WbResultMsg | null = null;

  let roundSkipped = false;
  let skipReason = "";

  function tick() {
    const now = Date.now();
    buildLeftMs = buildDeadline > 0 ? Math.max(0, buildDeadline - now) : 0;
    judgeLeftMs = judgeDeadline > 0 ? Math.max(0, judgeDeadline - now) : 0;
  }

  function lookupPlayer(s: RoomState, id: string, name: string): PlayerState | undefined {
    const byId = s.players.get(id);
    if (byId) return byId;
    for (const p of s.players.values()) if (p.name === name) return p;
    return undefined;
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setWordBuildSoundEnabled(soundOn);
  }

  // ── Message handlers ────────────────────────────────────────────
  function onRoundGo(data: WbGoMsg) {
    const freshRound = data.serverTimestamp !== roundKey;
    if (freshRound) {
      roundKey = data.serverTimestamp;
      doneByTeam = {};
      claims = [];
      result = null;
      correctWord = "";
      validWords = [];
      validWordsByTeam = {};
      wordShown = false;
      judgeDeadline = 0;
      dropNotice = "";
    }
    roundSkipped = false;
    practice = !!data.practice;
    teams = data.teams;
    teamTotals = data.teamTotals ?? {};
    scoredRounds = data.scoredRounds ?? 0;
    if (subPhase === "waiting" || subPhase === "result" || subPhase === "reveal") subPhase = "playing";
    const now = Date.now();
    buildTotalMs = data.roundDurationMs;
    // Set the time left at once (no flash of an empty bar or a red "0").
    buildLeftMs = remainingMsAtArrival(now, data);
    buildDeadline = now + buildLeftMs;
    if (freshRound) playTileClack();
  }

  function onTeamsUpdate(data: WbTeamsUpdateMsg) {
    teams = data.teams;
    if (data.droppedName) {
      dropNotice = `${data.droppedName} left ${teamLabel(data.teamId)}${data.lettersMoved ? " — letters shared out" : ""}`;
      if (dropTimer) clearTimeout(dropTimer);
      dropTimer = setTimeout(() => (dropNotice = ""), 6000);
    }
  }

  function onTeamDone(data: WbTeamDoneMsg) {
    const fresh = !doneByTeam[data.teamId];
    doneByTeam = { ...doneByTeam, [data.teamId]: data };
    if (fresh) playLockStamp(true);
  }

  function onRoundReveal(data: WbRevealMsg) {
    const fresh = subPhase !== "reveal" && subPhase !== "result";
    correctWord = data.correctWord;
    validWords = data.validWords ?? [];
    validWordsByTeam = data.validWordsByTeam ?? {};
    buildDeadline = 0;
    buildLeftMs = 0;
    if (subPhase !== "result") {
      subPhase = "reveal";
      revealAt = Date.now();
      if (fresh) playWordReveal();
    }
  }

  function onJudging(data: WbJudgingMsg) {
    claims = data.claims;
    judgeTotalMs = Math.max(1, data.totalMs);
    judgeDeadline = Date.now() + Math.max(0, data.remainingMs);
    tick();
  }

  function onVerdict(data: WbClaim) {
    const prev = claims.find((c) => c.teamId === data.teamId);
    claims = mergeClaim(claims, data);
    if (typeof data.verdict === "boolean" && data.verdict !== prev?.verdict) {
      playVerdict(data.verdict);
    }
  }

  function onRoundResult(data: WbResultMsg) {
    const fresh = !result;
    // Flip the word in on the result screen unless the reveal already showed
    // it (when nobody locks in, the result follows the reveal at once).
    wordShown = (subPhase === "reveal" && Date.now() - revealAt > 1500) || (subPhase === "result" && wordShown);
    result = data;
    correctWord = data.correctWord;
    validWords = data.validWords ?? validWords;
    validWordsByTeam = data.validWordsByTeam ?? validWordsByTeam;
    practice = !!data.practice || practice;
    judgeDeadline = 0;
    subPhase = "result";
    if (fresh && data.winnerTeamId) playWordFanfare();
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ───────────────────────────────────────────────────
  onMount(() => {
    soundOn = wordBuildSoundEnabled();
    removeAudioUnlock = installWordBuildAudioUnlock();
    // GX-02: displays are read-only. A TV that (re)joins mid-round gets the
    // round replayed by the server's state push, so it only listens.
    unsubs = [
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
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    if (dropTimer) clearTimeout(dropTimer);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ─────────────────────────────────────────────────────
  $: timerSecs = Math.ceil(buildLeftMs / 1000);
  $: buildFrac = buildTotalMs > 0 ? Math.min(1, buildLeftMs / buildTotalMs) : 0;
  $: urgent = buildLeftMs > 0 && buildLeftMs <= 10_000;
  $: judgeSecs = Math.ceil(judgeLeftMs / 1000);
  $: judgeFrac = judgeTotalMs > 0 ? Math.min(1, judgeLeftMs / judgeTotalMs) : 0;
  $: roundLabel = practice ? "Practice round" : `Round ${state.currentRound}`;
  $: headline = result ? resultHeadline(result) : "";
  $: alsoCounts = alsoCountsLine(correctWord, validWordsByTeam, validWords);
  $: showLaneTotals = !practice && scoredRounds > 0;
</script>

<div class="wbtv flex-1 flex flex-col items-center" data-testid="word-build-tv" data-sub-phase={subPhase}>
  {#if roundSkipped}
    <div class="wbtv-center animate-rise-in">
      <IconTile name="flag" size="12vh" />
      <h2 class="display-title wbtv-title">Round skipped</h2>
      <p class="wbtv-sub">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="wbtv-center animate-rise-in">
      <IconTile name="mark-word-build" size="16vh" />
      <h2 class="display-title wbtv-title">Word <span class="pop">Build</span></h2>
      <p class="wbtv-sub">Each phone gets a piece of a secret word. Line them up to spell it!</p>
    </div>

  {:else if subPhase === "playing"}
    <header class="wbtv-head">
      <p class="eyebrow wbtv-eyebrow">{roundLabel}</p>
      <h2 class="display-title wbtv-title">Arrange your phones!</h2>
    </header>

    <div class="wbtv-timebar" class:urgent data-testid="wb-tv-timer" role="timer" aria-label="{timerSecs} seconds left">
      <span class="wbtv-timebar-fill" style="transform: scaleX({buildFrac})"></span>
      <span class="wbtv-timebar-num">{timerSecs}</span>
    </div>

    <div class="wbtv-lanes">
      {#each teams as team (team.teamId)}
        {@const done = doneByTeam[team.teamId]}
        <section
          class="wbtv-lane"
          class:team-a={team.teamId === "team-a"}
          class:team-b={team.teamId === "team-b"}
          class:done={!!done}
          data-testid="wb-tv-lane-{team.teamId}"
        >
          <div class="wbtv-lane-head">
            <span class="wbtv-lane-name"><span class="wbtv-dot"></span>{teamLabel(team.teamId)}</span>
            {#if showLaneTotals}
              <span class="wbtv-lane-total" data-testid="wb-tv-lane-total-{team.teamId}">{teamTotals[team.teamId] ?? 0} pts</span>
            {/if}
            {#if done}
              <span class="wbtv-lane-status locked animate-pop-in" data-testid="wb-tv-locked-{team.teamId}">
                <Icon name="lock" size="1.1em" /> Locked at {formatSecs(done.elapsedMs)}{done.byName ? ` · ${done.byName}` : ""}
              </span>
            {:else}
              <span class="wbtv-lane-status">Building…</span>
            {/if}
          </div>
          <div class="wbtv-slots" aria-label="{team.playerIds.length} phones">
            {#each team.playerIds as id, i (id)}
              <span class="wbtv-slot">
                {#if done}<span class="wbtv-slot-face" style="animation-delay: {i * 60}ms"></span>{/if}
              </span>
            {/each}
          </div>
          <ul class="wbtv-roster">
            {#each team.playerIds.slice(0, ROSTER_CAP) as id, i (id)}
              {@const name = team.playerNames[i] ?? "?"}
              {@const p = lookupPlayer(state, id, name)}
              <li class="wbtv-chip">
                {#if p}<PlayerIcon player={p} size={22} />{/if}
                <span class="truncate">{name}</span>
              </li>
            {/each}
            {#if team.playerIds.length > ROSTER_CAP}
              <li class="wbtv-chip wbtv-more">+{team.playerIds.length - ROSTER_CAP} more</li>
            {/if}
          </ul>
        </section>
      {/each}
    </div>

    {#if dropNotice}
      <p class="wbtv-notice" role="status"><Icon name="swap" size="1.2em" /> {dropNotice}</p>
    {/if}

  {:else if subPhase === "reveal"}
    <header class="wbtv-head">
      <p class="eyebrow wbtv-eyebrow">The word was</p>
    </header>
    <WordBuildWord word={correctWord} size="tv" testid="wb-tv-reveal-word" />
    {#if alsoCounts}
      <p class="wbtv-also" data-testid="wb-tv-also-counts">{alsoCounts}</p>
    {/if}

    {#if claims.length > 0}
      <div class="wbtv-claims">
        {#each claims as c, i (c.teamId)}
          {@const line = claimLine(c)}
          <article
            class="panel wbtv-claim animate-rise-in"
            class:team-a={c.teamId === "team-a"}
            class:team-b={c.teamId === "team-b"}
            style="animation-delay: {900 + i * 140}ms"
            data-testid="wb-tv-claim-{c.teamId}"
          >
            <p class="wbtv-claim-team"><span class="wbtv-dot"></span>{teamLabel(c.teamId)}</p>
            <p class="wbtv-claim-meta">Locked in at {formatSecs(c.elapsedMs)}{c.doneByName ? ` by ${c.doneByName}` : ""}</p>
            {#if c.verdict === null}
              <p class="wbtv-claim-pending">
                <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span>
                {line.text}
              </p>
            {:else}
              <p class="wbtv-verdict" class:good={line.tone === "correct"} class:bad={line.tone === "wrong"} data-testid="wb-tv-verdict-{c.teamId}">
                {line.text}
              </p>
            {/if}
          </article>
        {/each}
      </div>
      {#if judgeDeadline > 0}
        <span class="chip wbtv-pill" data-testid="wb-tv-judge-timer">
          <Icon name="timer" class="chip-icon" />
          Judging · {judgeSecs} s
          <span class="wbtv-pill-bar"><span style="transform: scaleX({judgeFrac})"></span></span>
        </span>
      {/if}
    {:else}
      <p class="wbtv-sub">Nobody locked in…</p>
    {/if}

  {:else if subPhase === "result" && result}
    <header class="wbtv-head">
      <p class="eyebrow wbtv-eyebrow">{practice ? "Practice round — no points" : `${roundLabel} result`}</p>
      <h2 class="display-title wbtv-title wbtv-headline animate-pop-in" data-testid="wb-tv-headline">{headline}</h2>
    </header>
    <WordBuildWord word={correctWord} size="tv-small" animate={!wordShown} testid="wb-tv-result-word" />
    {#if alsoCounts}
      <p class="wbtv-also small" data-testid="wb-tv-result-also-counts">{alsoCounts}</p>
    {/if}

    <div class="wbtv-results">
      {#each result.teamResults as tr, i (tr.teamId)}
        {@const vs = verdictSummary(tr)}
        {@const winner = result.winnerTeamId === tr.teamId}
        {@const by = judgedByLine(tr)}
        <article
          class="panel wbtv-rcard"
          class:team-a={tr.teamId === "team-a"}
          class:team-b={tr.teamId === "team-b"}
          class:winner
          class:loser={!winner && tr.points === 0}
          style="animation-delay: {(wordShown ? 150 : 900) + i * 140}ms"
          data-testid="wb-tv-result-{tr.teamId}"
        >
          {#if winner}<span class="wbtv-crown"><Icon name="crown" size="100%" /></span>{/if}
          <header class="wbtv-rcard-head">
            <span class="wbtv-lane-name"><span class="wbtv-dot"></span>{teamLabel(tr.teamId)}</span>
            {#if !practice && typeof tr.total === "number"}
              <span class="wbtv-total" data-testid="wb-tv-total-{tr.teamId}">{tr.total} total</span>
            {/if}
            <span
              class="wbtv-points"
              class:scored={tr.points > 0 && !practice}
              style="animation-delay: {(wordShown ? 450 : 1200) + i * 140}ms"
              data-testid="wb-tv-points-{tr.teamId}"
            >{practice ? "Practice" : `+${tr.points}`}</span>
          </header>
          <p class="wbtv-rverdict"><Icon name={vs.icon} size="1.15em" /> {vs.text}</p>
          {#if by}<p class="wbtv-rby">{by}</p>{/if}
          <ul class="wbtv-roster small">
            {#each tr.playerIds.slice(0, ROSTER_CAP) as id, j (id)}
              {@const name = tr.playerNames[j] ?? "?"}
              {@const p = lookupPlayer(state, id, name)}
              <li class="wbtv-chip">
                {#if p}<PlayerIcon player={p} size={18} />{/if}
                <span class="truncate">{name}</span>
              </li>
            {/each}
            {#if tr.playerIds.length > ROSTER_CAP}
              <li class="wbtv-chip wbtv-more">+{tr.playerIds.length - ROSTER_CAP} more</li>
            {/if}
          </ul>
        </article>
      {/each}
    </div>
    {#if result.winnerTeamId && !practice}<Confetti count={80} />{/if}
  {/if}
  <TvSoundToggle {soundOn} testid="wb-tv-sound" on:click={toggleSound} />
</div>

<style>
  .wbtv {
    position: relative;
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
    height: 100%;
    min-height: 0;
    overflow: hidden;
    justify-content: center;
    gap: 2.4vh;
    padding: 4vh 4vw;
  }
  :global(.light) .wbtv {
    --team-a-text: #0f766e;
    --team-b-text: #c2410c;
    --game-accent: #b45309;
    --game-accent-strong: #92400e;
  }
  .team-a { --team: var(--team-a); --team-text: var(--team-a-text); --team-tile: var(--team-a-tile); }
  .team-b { --team: var(--team-b); --team-text: var(--team-b-text); --team-tile: var(--team-b-tile); }

  .wbtv-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2vh;
    text-align: center;
    max-width: 70vw;
  }
  .wbtv-head {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.8vh;
    text-align: center;
  }
  .wbtv-eyebrow { font-size: clamp(0.8rem, 1.9vh, 1.2rem); }
  .wbtv-title { font-size: clamp(2rem, 8vh, 5rem); }
  .wbtv-headline { font-size: clamp(2.2rem, 9vh, 5.5rem); }
  .wbtv-sub {
    font-size: clamp(1rem, 2.6vh, 1.6rem);
    color: var(--text-secondary);
  }
  .wbtv-dot {
    display: inline-block;
    width: 0.7em;
    height: 0.7em;
    border-radius: 9999px;
    background: var(--team);
    box-shadow: 0 0 0 0.15em color-mix(in srgb, var(--team) 30%, transparent);
  }

  /* ── Timer bar ─────────────────────────────────────────────── */
  .wbtv-timebar {
    position: relative;
    width: min(88vw, 150vh);
    height: 8vh;
    border-radius: 9999px;
    overflow: hidden;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .wbtv-timebar-fill {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: linear-gradient(90deg, var(--game-accent-strong), var(--game-accent));
    transition: transform 100ms linear;
  }
  .wbtv-timebar.urgent .wbtv-timebar-fill {
    background: linear-gradient(90deg, #b91c1c, var(--danger));
    animation: wbtv-pulse 900ms ease-in-out infinite;
  }
  @keyframes wbtv-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.55; }
  }
  .wbtv-timebar-num {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    font-family: var(--font-display);
    font-size: 6.4vh;
    line-height: 1;
    padding-top: 0.6vh;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
    text-shadow: 0 1px 0 var(--bg-base), 0 0 12px var(--bg-base);
  }

  /* ── Lanes ─────────────────────────────────────────────────── */
  .wbtv-lanes {
    width: min(90vw, 160vh);
    display: flex;
    flex-direction: column;
    gap: 2.4vh;
  }
  .wbtv-lane {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: "head slots" "roster slots";
    align-items: center;
    column-gap: 3vw;
    row-gap: 1.2vh;
    padding: 2vh 2.4vw;
    border-radius: var(--radius-lg);
    background: color-mix(in srgb, var(--team) 9%, var(--bg-surface));
    border: 2px solid color-mix(in srgb, var(--team) 40%, transparent);
    transition: border-color 300ms ease, background-color 300ms ease;
  }
  .wbtv-lane.done {
    border-color: var(--team);
    background: color-mix(in srgb, var(--team) 16%, var(--bg-surface));
  }
  .wbtv-lane-head {
    grid-area: head;
    display: flex;
    align-items: baseline;
    gap: 1.4vw;
    flex-wrap: wrap;
  }
  .wbtv-lane-name {
    display: inline-flex;
    align-items: center;
    gap: 0.5em;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    font-size: clamp(1rem, 3vh, 1.9rem);
    color: var(--team-text);
  }
  .wbtv-lane-total {
    padding: 0.2vh 0.8vw;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--team) 18%, var(--bg-surface));
    border: 1px solid color-mix(in srgb, var(--team) 45%, transparent);
    font-family: var(--font-display);
    font-size: clamp(1rem, 3vh, 1.8rem);
    line-height: 1.1;
    padding-top: 0.5vh;
    color: var(--text-primary);
  }
  .wbtv-also {
    font-size: clamp(1rem, 2.8vh, 1.7rem);
    font-weight: 700;
    color: var(--text-secondary);
    text-align: center;
    animation: rise-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) 700ms both;
  }
  .wbtv-also.small { font-size: clamp(0.9rem, 2.3vh, 1.4rem); animation-delay: 200ms; }
  .wbtv-total {
    margin-left: auto;
    font-size: clamp(0.85rem, 2.2vh, 1.3rem);
    font-weight: 700;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .wbtv-lane-status {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    font-size: clamp(0.9rem, 2.4vh, 1.5rem);
    color: var(--text-muted);
  }
  .wbtv-lane-status.locked {
    color: var(--text-primary);
    font-weight: 800;
  }
  /* One phone-shaped slot per player: blank while building, flipped
     face-up (team colour, still no letters) once the team locks in. */
  .wbtv-slots {
    grid-area: slots;
    display: flex;
    gap: 0.8vw;
    perspective: 800px;
  }
  .wbtv-slot {
    position: relative;
    width: min(7.4vh, 4.4vw);
    height: min(13vh, 7.8vw);
    border-radius: 1.1vh;
    border: 2px dashed color-mix(in srgb, var(--team) 60%, transparent);
    background: color-mix(in srgb, var(--team) 6%, transparent);
  }
  .wbtv-slot-face {
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    background: radial-gradient(120% 70% at 20% 0%, rgba(255, 255, 255, 0.22), rgba(255, 255, 255, 0) 60%), var(--team-tile);
    box-shadow: 0 0.8vh 1.6vh -0.6vh rgba(0, 0, 0, 0.5);
    transform-origin: 50% 100%;
    animation: wbtv-flip 420ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both;
  }
  @keyframes wbtv-flip {
    from { opacity: 0; transform: rotateX(90deg); }
    to { opacity: 1; transform: rotateX(0deg); }
  }
  .wbtv-roster {
    grid-area: roster;
    display: flex;
    flex-wrap: wrap;
    gap: 0.6vh 0.5vw;
    max-height: 9vh;
    overflow: hidden;
  }
  .wbtv-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    max-width: 12vw;
    padding: 0.3vh 0.7vw 0.3vh 0.3vw;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-size: clamp(0.75rem, 1.9vh, 1.1rem);
    font-weight: 600;
    color: var(--text-secondary);
  }
  .wbtv-more { padding-left: 0.7vw; color: var(--text-muted); }
  .wbtv-roster.small .wbtv-chip { font-size: clamp(0.7rem, 1.6vh, 1rem); }
  .wbtv-notice {
    display: inline-flex;
    align-items: center;
    gap: 0.5em;
    font-size: clamp(0.9rem, 2.2vh, 1.3rem);
    color: var(--text-secondary);
  }

  /* ── Judging ───────────────────────────────────────────────── */
  .wbtv-claims {
    display: flex;
    justify-content: center;
    gap: 2.4vw;
    width: min(90vw, 150vh);
  }
  .wbtv-claim {
    flex: 1 1 0;
    max-width: 40vw;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1vh;
    padding: 2.4vh 2vw;
    text-align: center;
    border: 2px solid color-mix(in srgb, var(--team) 45%, transparent);
  }
  .wbtv-claim-team {
    display: inline-flex;
    align-items: center;
    gap: 0.5em;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    font-size: clamp(1rem, 3vh, 1.8rem);
    color: var(--team-text);
  }
  .wbtv-claim-meta {
    font-size: clamp(0.85rem, 2.2vh, 1.3rem);
    color: var(--text-muted);
  }
  .wbtv-claim-pending {
    display: inline-flex;
    align-items: center;
    gap: 0.8vw;
    font-size: clamp(1rem, 2.8vh, 1.7rem);
    font-weight: 700;
    color: var(--text-secondary);
  }
  .wbtv-verdict {
    padding: 0.6vh 1.6vw 0.3vh;
    border-radius: 1.2vh;
    border: 0.45vh solid currentColor;
    font-family: var(--font-display);
    font-size: clamp(1.6rem, 6vh, 3.6rem);
    letter-spacing: 0.05em;
    line-height: 1;
    transform: rotate(-4deg);
    animation: wbtv-stamp 380ms cubic-bezier(0.3, 1.4, 0.5, 1) both;
    color: var(--text-secondary);
  }
  .wbtv-verdict.good { color: #4ade80; }
  .wbtv-verdict.bad { color: #f87171; }
  :global(.light) .wbtv-verdict.good { color: #15803d; }
  :global(.light) .wbtv-verdict.bad { color: #b91c1c; }
  @keyframes wbtv-stamp {
    from { opacity: 0; transform: rotate(-4deg) scale(1.4); }
    to { opacity: 1; transform: rotate(-4deg) scale(1); }
  }
  .wbtv-pill {
    font-size: clamp(0.9rem, 2.2vh, 1.3rem);
    padding: 0.8vh 1.2vw;
    gap: 0.6vw;
  }
  .wbtv-pill-bar {
    display: inline-block;
    width: 8vw;
    height: 0.8vh;
    border-radius: 9999px;
    overflow: hidden;
    background: var(--border-default);
  }
  .wbtv-pill-bar > span {
    display: block;
    width: 100%;
    height: 100%;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 100ms linear;
  }

  /* ── Results ───────────────────────────────────────────────── */
  .wbtv-results {
    display: flex;
    justify-content: center;
    align-items: stretch;
    gap: 2.4vw;
    width: min(90vw, 150vh);
  }
  .wbtv-rcard {
    position: relative;
    flex: 1 1 0;
    max-width: 42vw;
    display: flex;
    flex-direction: column;
    gap: 1.1vh;
    padding: 2.4vh 2vw;
    border: 2px solid color-mix(in srgb, var(--team) 45%, transparent);
    animation: rise-in 420ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
    transition: opacity 400ms ease;
  }
  .wbtv-rcard.winner {
    border-color: var(--team);
    box-shadow: 0 0 0 0.5vh color-mix(in srgb, var(--team) 25%, transparent), var(--shadow-panel);
  }
  .wbtv-rcard.loser { opacity: 0.7; }
  .wbtv-crown {
    position: absolute;
    top: -4.4vh;
    left: 50%;
    width: 7vh;
    height: 7vh;
    transform: translateX(-50%) rotate(-8deg);
    animation: wbtv-crown 520ms cubic-bezier(0.3, 1.5, 0.5, 1) 1.1s both;
  }
  @keyframes wbtv-crown {
    from { opacity: 0; transform: translateX(-50%) translateY(-3vh) rotate(-30deg) scale(0.6); }
    to { opacity: 1; transform: translateX(-50%) rotate(-8deg) scale(1); }
  }
  .wbtv-rcard-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1vw;
  }
  .wbtv-points {
    padding: 0.4vh 1.2vw 0.1vh;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    color: var(--text-secondary);
    font-family: var(--font-display);
    font-size: clamp(1.4rem, 5vh, 3rem);
    line-height: 1.05;
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .wbtv-points.scored {
    background: var(--pop-lime);
    border-color: #4d7c0f;
    color: #14210a;
  }
  .wbtv-rverdict {
    display: inline-flex;
    align-items: center;
    gap: 0.5em;
    font-size: clamp(1rem, 3vh, 1.8rem);
    font-weight: 800;
    color: var(--text-primary);
  }
  .wbtv-rby {
    font-size: clamp(0.8rem, 2vh, 1.2rem);
    color: var(--text-muted);
  }

  @media (prefers-reduced-motion: reduce) {
    .wbtv-slot-face,
    .wbtv-claim,
    .wbtv-rcard,
    .wbtv-points,
    .wbtv-also,
    .wbtv-crown { animation-delay: 0ms !important; }
  }
</style>
