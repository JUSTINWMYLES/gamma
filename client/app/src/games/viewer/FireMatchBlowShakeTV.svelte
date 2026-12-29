<script lang="ts">
  /**
   * Camp Fire — TV. Display only (never room.send): every racer's fire in a
   * grid that fits up to 16 on a 720p screen, live per-input effects (sparks,
   * gusts, shakes, steam), a stage-done flash and a finish-place medal on each
   * tile, then the race result in finish order with times.
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import CampfireCanvas from "../shared/CampfireCanvas.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    fireSoundEnabled,
    installFireAudioUnlock,
    playFireFanfare,
    playFireFinish,
    playStageComplete,
    setFireSoundEnabled,
  } from "../shared/fireMatchFx";
  import type { IconName } from "../../lib/icons";
  import {
    campfireFireHeight,
    campfireLabelHeight,
    fitCampfires,
    CAMPFIRE_GAP_X,
    CAMPFIRE_GAP_Y,
  } from "./campfireLayout";
  import {
    FIRE_STAGES,
    STAGE_META,
    clamp01,
    formatSecs,
    initialRemainingMs,
    ordinal,
    reanchorEnd,
    stageVisual,
    type FireEndReason,
    type FirePlayerSnapshot,
    type FireResultEntry,
    type FireRoundEndMsg,
    type FireRoundStartMsg,
    type FireUpdateMsg,
  } from "../shared/campfire";

  export let room: Room;
  export let state: RoomState;

  type GamePhase = "waiting" | "active" | "round_end";

  /** One-shot effect keys per tile (see CampfireCanvas). */
  interface TileFx {
    sparkKey: number;
    gustKey: number;
    shakeKey: number;
    dropKey: number;
    puffKey: number;
    flashKey: number;
    flashWord: string;
  }

  let unsubs: Array<() => void> = [];
  let phase: GamePhase = "waiting";
  let players: FirePlayerSnapshot[] = [];
  let fx: Record<string, TileFx> = {};
  let results: FireResultEntry[] = [];
  let endReason: FireEndReason = "time_up";

  let endAt = 0;
  let timeLeftMs = 0;
  let lastCall = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;

  function toggleSound(): void {
    soundOn = !soundOn;
    setFireSoundEnabled(soundOn);
  }

  let innerHeight = 720;
  let gridW = 0;
  let gridH = 0;
  $: labelH = campfireLabelHeight(innerHeight);
  $: layout = fitCampfires(players.length, gridW, gridH, labelH);
  $: size = layout.size;
  $: fireH = campfireFireHeight(size);
  $: iconPx = Math.max(16, Math.round(innerHeight * 0.03));
  $: badgePx = Math.max(26, Math.round(size * 0.3));
  $: secs = Math.ceil(timeLeftMs / 1000);
  $: finishedCount = players.filter((p) => p.finished).length;

  $: winner = results.find((r) => r.finished && (r.rank ?? 0) === 1) ?? null;
  $: winnerPlayer = winner ? state.players.get(winner.playerId) : undefined;
  $: resultsHeading =
    endReason === "all_finished" ? "Every fire is out!" : endReason === "last_call" ? "Last call's over!" : "Time's up!";

  function medalIcon(place: number): IconName {
    return place === 1 ? "medal-1" : place === 2 ? "medal-2" : "medal-3";
  }

  function newFx(): TileFx {
    return { sparkKey: 0, gustKey: 0, shakeKey: 0, dropKey: 0, puffKey: 0, flashKey: 0, flashWord: "" };
  }

  function progressOf(p: FirePlayerSnapshot): number {
    return p.target > 0 ? clamp01(p.current / p.target) : 0;
  }

  /** Fill (0–1) of stage segment `i` on a tile's four-part bar. */
  function segFill(p: FirePlayerSnapshot, i: number): number {
    if (p.finished || i < p.stageIndex) return 1;
    return i === p.stageIndex ? progressOf(p) : 0;
  }

  /** Effects for what changed since the last update on each tile. */
  function diffEffects(prev: FirePlayerSnapshot[], next: FirePlayerSnapshot[]): void {
    const before = new Map(prev.map((p) => [p.playerId, p]));
    for (const p of next) {
      let f = fx[p.playerId];
      if (!f) {
        f = newFx();
        fx[p.playerId] = f;
      }
      const was = before.get(p.playerId);
      if (!was) continue;
      if (p.finished && !was.finished) {
        f.puffKey++;
        f.flashKey++;
        f.flashWord = STAGE_META.extinguish.done;
        playFireFinish(p.place === 1);
      } else if (p.stageIndex > was.stageIndex) {
        const doneStage = FIRE_STAGES[Math.min(was.stageIndex, FIRE_STAGES.length - 1)];
        f.flashKey++;
        f.flashWord = STAGE_META[doneStage].done;
        playStageComplete(doneStage, true);
      } else if (p.current > was.current && !p.finished) {
        // Someone's working their fire right now: show it on their tile.
        if (p.stage === "strike") f.sparkKey++;
        else if (p.stage === "blow") f.gustKey++;
        else if (p.stage === "shake") f.shakeKey++;
        else f.dropKey++;
      }
    }
    fx = fx;
  }

  function tick(): void {
    timeLeftMs = endAt > 0 ? Math.max(0, endAt - Date.now()) : 0;
  }

  onMount(() => {
    soundOn = fireSoundEnabled();
    removeAudioUnlock = installFireAudioUnlock();
    // GX-02: display-only — a TV that remounted mid-round is re-synced by the
    // server pushing `fire_round_start` (never call room.send from a TV).
    unsubs.push(room.onMessage("fire_round_start", (d: FireRoundStartMsg) => {
      const now = Date.now();
      endAt = now + initialRemainingMs(d, now);
      lastCall = !!d.lastCall;
      phase = "active";
      results = [];
      players = d.players.map((p) => ({ ...p }));
      const next: Record<string, TileFx> = {};
      for (const p of players) next[p.playerId] = newFx();
      fx = next;
      tick();
    }));

    unsubs.push(room.onMessage("fire_update", (d: FireUpdateMsg) => {
      endAt = reanchorEnd(endAt, Date.now(), d.timeLeftMs);
      lastCall = !!d.lastCall;
      if (phase !== "active") return;
      const next = d.players.map((p) => ({ ...p }));
      diffEffects(players, next);
      players = next;
    }));

    unsubs.push(room.onMessage("fire_round_end", (d: FireRoundEndMsg) => {
      const fresh = phase !== "round_end";
      phase = "round_end";
      endAt = 0;
      endReason = d.reason ?? (d.allFinished ? "all_finished" : "time_up");
      // The server sends the race order (finish time, then stages); sort by
      // its rank defensively.
      results = d.playerResults
        .map((r, i) => ({ r, i }))
        .sort((a, b) => (a.r.rank ?? a.i + 1) - (b.r.rank ?? b.i + 1) || a.i - b.i)
        .map(({ r }) => r);
      if (fresh && results.some((r) => r.finished && (r.rank ?? 0) === 1)) {
        playFireFanfare();
      }
      tick();
    }));

    timer = setInterval(tick, 250);
  });

  onDestroy(() => {
    if (timer) clearInterval(timer);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<svelte:window bind:innerHeight />

<div
  class="cf-tv theme-dark"
  style="--game-accent: #ffc94a; --game-accent-strong: #f59e0b;"
  data-testid="fire-tv"
  data-phase={phase}
>
  <header class="cf-tv-head">
    <div class="cf-tv-brand">
      <Icon name="mark-fire-match-blow-shake" size="1em" />
      <h1 class="cf-tv-title">Camp Fire</h1>
    </div>
    {#if phase === "active"}
      <div class="cf-tv-status">
        <span class="cf-tv-count" data-testid="fire-tv-finished-count"><Icon name="flag" size="1em" /> {finishedCount}/{players.length} done</span>
        {#if lastCall}<span class="cf-tv-lastcall" data-testid="fire-tv-last-call">Last call!</span>{/if}
        <span class="cf-tv-timer" class:low={secs <= 10} class:last={lastCall} data-testid="fire-tv-timer">
          <Icon name="timer" size="0.85em" /><span class="cf-tv-timer-num">{secs}</span>
        </span>
      </div>
    {/if}
  </header>

  {#if phase === "active"}
    <div class="cf-tv-grid-area" bind:clientWidth={gridW} bind:clientHeight={gridH}>
      <div
        class="cf-tv-grid"
        style="grid-template-columns: repeat({layout.cols}, {size}px); column-gap: {CAMPFIRE_GAP_X}px; row-gap: {CAMPFIRE_GAP_Y}px;"
      >
        {#each players as p (p.playerId)}
          {@const f = fx[p.playerId]}
          {@const v = stageVisual(p.stage, progressOf(p), p.finished)}
          {@const player = state.players.get(p.playerId)}
          {@const place = p.place ?? 0}
          <div
            class="cf-tile"
            class:done={p.finished}
            class:first={p.finished && place === 1}
            style="--tile:{size}px"
            data-testid="fire-tv-tile-{p.playerId}"
            data-stage={p.stage}
            data-finished={p.finished}
          >
            <div class="cf-tile-fire" style="width:{size}px; height:{fireH}px">
              <CampfireCanvas
                bleed
                maxDpr={1}
                intensity={v.intensity}
                kindling={v.kindling}
                steam={v.steam}
                width={size}
                height={fireH}
                sparkKey={f?.sparkKey ?? 0}
                gustKey={f?.gustKey ?? 0}
                shakeKey={f?.shakeKey ?? 0}
                dropKey={f?.dropKey ?? 0}
                puffKey={f?.puffKey ?? 0}
              />
              {#if p.finished && place > 0}
                <span class="cf-place animate-pop-in" data-testid="fire-tv-place" data-place={place}>
                  {#if place <= 3}
                    <IconTile name={medalIcon(place)} size="{badgePx}px" label="{ordinal(place)} place" />
                  {:else}
                    <span class="cf-place-chip" style="font-size:{Math.round(badgePx * 0.42)}px">{ordinal(place)}</span>
                  {/if}
                </span>
              {/if}
              {#if f && f.flashKey > 0}
                {#key f.flashKey}
                  <span class="cf-tile-flash" aria-hidden="true">{f.flashWord}</span>
                {/key}
              {/if}
            </div>

            <div class="cf-tile-label" style="height:{labelH}px">
              <div class="cf-tile-name">
                {#if player}<PlayerIcon {player} size={iconPx} />{/if}
                <span class="cf-tile-name-text">{p.playerName}</span>
              </div>
              <div class="cf-tile-stage">
                {#if p.finished}
                  <Icon name="check" size="1.1em" /><span class="cf-tile-time">{formatSecs(p.timeMs ?? 0)}</span>
                {:else}
                  <Icon name={STAGE_META[p.stage].icon} size="1.1em" /><span>{STAGE_META[p.stage].short}</span>
                  {#if p.tapping}
                    <span class="cf-mode" data-testid="fire-tv-tapping"><Icon name="tap" size="1em" label="Tapping" />{#if size >= 170}tapping{/if}</span>
                  {:else if p.sensorOff}
                    <span class="cf-mode" data-testid="fire-tv-sensor-off">{p.stage === "blow" ? "no mic" : size >= 170 ? "no motion" : "off"}</span>
                  {/if}
                {/if}
              </div>
              <div class="cf-seg" aria-hidden="true">
                {#each FIRE_STAGES as st, i (st)}
                  <span class="cf-seg-cell">
                    <span class="cf-seg-fill" class:water={st === "extinguish"} style="transform: scaleX({segFill(p, i)})"></span>
                  </span>
                {/each}
              </div>
            </div>
          </div>
        {/each}
      </div>
    </div>

  {:else if phase === "round_end"}
    <div class="cf-tv-results" data-testid="fire-tv-results" data-reason={endReason}>
      <h2 class="cf-tv-results-head">{resultsHeading}</h2>
      <div class="cf-tv-results-body">
        <div class="cf-tv-winner">
          {#if winner}
            <div class="cf-tv-winner-card animate-pop-in" data-testid="fire-tv-winner">
              <IconTile name="medal-1" size="clamp(3rem, 12vh, 7rem)" label="1st place" />
              {#if winnerPlayer}<PlayerIcon player={winnerPlayer} size={Math.round(innerHeight * 0.1)} />{/if}
              <p class="cf-tv-winner-name">{winner.playerName}</p>
              <p class="cf-tv-winner-time">{formatSecs(winner.timeMs ?? 0)}</p>
            </div>
          {:else}
            <CampfireCanvas maxDpr={1} intensity={0.3} kindling={1} width={Math.round(innerHeight * 0.3)} height={Math.round(innerHeight * 0.32)} />
            <p class="cf-tv-nowinner">Nobody put their fire out in time</p>
          {/if}
        </div>

        <ol class="cf-tv-list" class:two={results.length > 8} aria-label="Race results">
          {#each results as r, i (r.playerId)}
            {@const rp = state.players.get(r.playerId)}
            {@const rank = r.rank ?? i + 1}
            <li class="cf-tv-row" class:fin={r.finished} data-testid="fire-tv-result-row">
              <span class="cf-tv-rank">
                {#if r.finished && rank <= 3}<Icon name={medalIcon(rank)} size="1.35em" />{:else}{rank}{/if}
              </span>
              {#if rp}<PlayerIcon player={rp} size={iconPx} />{/if}
              <span class="cf-tv-row-name">{r.playerName}</span>
              <span class="cf-tv-row-val">
                {#if r.finished}{formatSecs(r.timeMs ?? 0)}{:else}{r.stagesCompleted}/{FIRE_STAGES.length} stages{/if}
              </span>
            </li>
          {/each}
        </ol>
      </div>
    </div>
    {#if winner}<Confetti count={50} />{/if}

  {:else}
    <div class="cf-tv-waiting" data-testid="fire-tv-waiting">
      <p class="cf-tv-ready">Get ready to light your fire…</p>
      <CampfireCanvas maxDpr={1} intensity={0} width={Math.round(innerHeight * 0.36)} height={Math.round(innerHeight * 0.4)} />
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="fire-tv-sound" on:click={toggleSound} />
</div>

<style>
  .cf-tv {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 1.2vh;
    padding: 1.6vh 2.4vh 2vh;
    overflow: hidden;
    color: var(--text-primary);
    background:
      radial-gradient(circle at 12% 8%, rgba(255, 243, 196, 0.8) 0 1px, transparent 1.8px),
      radial-gradient(circle at 31% 15%, rgba(255, 243, 196, 0.55) 0 1px, transparent 1.6px),
      radial-gradient(circle at 63% 6%, rgba(255, 243, 196, 0.7) 0 1px, transparent 1.8px),
      radial-gradient(circle at 84% 13%, rgba(255, 243, 196, 0.6) 0 1px, transparent 1.6px),
      radial-gradient(circle at 93% 4%, rgba(255, 243, 196, 0.5) 0 0.8px, transparent 1.4px),
      radial-gradient(ellipse 80% 50% at 50% 70%, rgba(255, 140, 50, 0.12), transparent 70%),
      linear-gradient(180deg, #14163f 0%, #241638 55%, #2c1408 100%);
  }

  .cf-tv-head { display: flex; align-items: center; justify-content: space-between; gap: 2vh; flex: none; }
  .cf-tv-brand { display: flex; align-items: center; gap: 1.2vh; font-size: clamp(1.8rem, 6vh, 4rem); }
  .cf-tv-title { font-family: var(--font-display); font-weight: 400; letter-spacing: 0.04em; line-height: 1; color: #ffd98a; }
  .cf-tv-status { display: flex; align-items: center; gap: 1.6vh; }
  .cf-tv-count {
    display: inline-flex;
    align-items: center;
    gap: 0.6vh;
    font-size: clamp(0.95rem, 2.6vh, 1.8rem);
    font-weight: 700;
    color: var(--text-secondary);
  }
  .cf-tv-lastcall {
    padding: 0.5vh 1.6vh;
    border-radius: 9999px;
    font-family: var(--font-display);
    font-size: clamp(1.2rem, 3.6vh, 2.4rem);
    letter-spacing: 0.05em;
    color: #1c1305;
    background: var(--pop-orange);
    animation: cf-tv-pulse 0.9s ease-in-out infinite alternate;
  }
  .cf-tv-timer {
    display: inline-flex;
    align-items: center;
    gap: 0.8vh;
    padding: 0.4vh 2vh;
    border-radius: 9999px;
    font-size: clamp(1.8rem, 6.5vh, 4.5rem);
    font-weight: 900;
    line-height: 1.1;
    font-variant-numeric: tabular-nums;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.16);
  }
  .cf-tv-timer-num { min-width: 2ch; text-align: right; }
  .cf-tv-timer.low .cf-tv-timer-num { color: #ffb4a8; }
  .cf-tv-timer.last { border-color: var(--pop-orange); background: rgba(255, 138, 61, 0.2); }

  .cf-tv-grid-area { flex: 1 1 auto; min-height: 0; width: 100%; }
  .cf-tv-grid { display: grid; height: 100%; align-content: center; justify-content: center; }

  .cf-tile { position: relative; display: flex; flex-direction: column; align-items: center; min-width: 0; }
  .cf-tile-fire { position: relative; flex: none; border-radius: calc(var(--tile) * 0.12); }
  .cf-tile.done .cf-tile-fire { box-shadow: 0 0 0 2px var(--pop-lime); }
  .cf-tile.first .cf-tile-fire { box-shadow: 0 0 0 3px var(--pop-yellow), 0 0 calc(var(--tile) * 0.2) rgba(255, 216, 77, 0.35); }

  .cf-place { position: absolute; top: 4%; right: 4%; line-height: 0; z-index: 2; }
  .cf-place-chip {
    display: inline-grid;
    place-items: center;
    padding: 0.35em 0.6em;
    border-radius: 9999px;
    font-weight: 900;
    line-height: 1;
    color: #ffd98a;
    background: rgba(18, 14, 40, 0.85);
    border: 2px solid rgba(255, 201, 74, 0.55);
  }

  .cf-tile-flash {
    position: absolute;
    left: 50%;
    top: 30%;
    z-index: 3;
    font-family: var(--font-display);
    font-size: max(14px, calc(var(--tile) * 0.16));
    letter-spacing: 0.04em;
    line-height: 1;
    white-space: nowrap;
    color: var(--pop-lime);
    text-shadow: 0 2px 0 rgba(0, 0, 0, 0.55), 0 0 12px rgba(182, 242, 74, 0.5);
    pointer-events: none;
    animation: cf-tv-flash 1.1s cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }

  .cf-tile-label {
    display: grid;
    grid-template-rows: 3.4vh 2.6vh 1.2vh;
    row-gap: 0.7vh;
    align-content: start;
    width: 100%;
    padding-top: 0.8vh;
    overflow: hidden;
  }
  .cf-tile-name { display: flex; align-items: center; justify-content: center; gap: 0.6vh; min-width: 0; }
  .cf-tile-name-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 800;
    font-size: clamp(11px, 2.2vh, 30px);
    color: var(--text-primary);
  }
  .cf-tile-stage {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5vh;
    min-width: 0;
    white-space: nowrap;
    font-size: clamp(10px, 1.85vh, 24px);
    font-weight: 700;
    color: #ffd0a8;
  }
  .cf-tile-time { color: var(--pop-lime); font-variant-numeric: tabular-nums; }
  .cf-mode {
    display: inline-flex;
    align-items: center;
    gap: 0.3vh;
    padding: 0 0.6vh;
    border-radius: 9999px;
    font-size: 0.85em;
    color: var(--text-secondary);
    background: rgba(255, 255, 255, 0.1);
  }
  .cf-seg { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.5vh; width: 100%; max-width: 100%; }
  .cf-seg-cell { position: relative; overflow: hidden; border-radius: 9999px; background: rgba(255, 255, 255, 0.12); }
  .cf-seg-fill {
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, #ff5a1f, #ffc94a);
    transform-origin: left;
    transition: transform 240ms ease-out;
  }
  .cf-seg-fill.water { background: linear-gradient(90deg, #1d6fe0, #3cf2dc); }
  .cf-tile.done .cf-seg-fill { background: var(--pop-lime); }

  .cf-tv-results { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: 2vh; }
  .cf-tv-results-head {
    text-align: center;
    font-family: var(--font-display);
    font-weight: 400;
    font-size: clamp(2rem, 7vh, 4.5rem);
    letter-spacing: 0.04em;
    line-height: 1;
    color: var(--pop-lime);
  }
  .cf-tv-results-body { flex: 1 1 auto; min-height: 0; display: flex; align-items: center; justify-content: center; gap: 5vh; }
  .cf-tv-winner { display: flex; flex-direction: column; align-items: center; gap: 1.2vh; flex: none; }
  .cf-tv-winner-card { display: flex; flex-direction: column; align-items: center; gap: 1.2vh; }
  .cf-tv-winner-name { font-size: clamp(1.4rem, 4.6vh, 3.2rem); font-weight: 900; color: var(--text-primary); }
  .cf-tv-winner-time { font-family: var(--font-display); font-size: clamp(1.6rem, 5.5vh, 3.8rem); letter-spacing: 0.04em; line-height: 1; color: #ffd98a; }
  .cf-tv-nowinner { font-size: clamp(1rem, 2.8vh, 1.8rem); color: var(--text-muted); }

  .cf-tv-list {
    display: grid;
    gap: 0.9vh;
    margin: 0;
    padding: 2vh 2.6vh;
    list-style: none;
    border-radius: 2.4vh;
    background: rgba(18, 14, 40, 0.6);
    border: 1px solid rgba(255, 255, 255, 0.12);
    min-width: min(46vw, 34rem);
  }
  .cf-tv-list.two { grid-template-columns: 1fr 1fr; column-gap: 4vh; min-width: min(62vw, 56rem); }
  .cf-tv-row {
    display: flex;
    align-items: center;
    gap: 1.2vh;
    min-width: 0;
    font-size: clamp(0.9rem, 2.6vh, 1.8rem);
    color: var(--text-secondary);
  }
  .cf-tv-row.fin { color: var(--text-primary); }
  .cf-tv-rank {
    display: inline-flex;
    justify-content: center;
    width: 2.2em;
    flex: none;
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: var(--text-faint);
  }
  .cf-tv-row-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 800; }
  .cf-tv-row-val { flex: none; font-variant-numeric: tabular-nums; font-weight: 700; color: var(--text-muted); }
  .cf-tv-row.fin .cf-tv-row-val { color: #ffd98a; }

  .cf-tv-waiting { flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2vh; }
  .cf-tv-ready { font-size: clamp(1.2rem, 4vh, 2.6rem); font-weight: 800; color: var(--text-secondary); }

  @keyframes cf-tv-pulse { from { transform: scale(1); } to { transform: scale(1.06); } }
  @keyframes cf-tv-flash {
    0% { opacity: 0; transform: translateX(-50%) scale(0.6); }
    20% { opacity: 1; transform: translateX(-50%) scale(1.1); }
    35% { transform: translateX(-50%) scale(1); }
    80% { opacity: 1; transform: translateX(-50%) translateY(0); }
    100% { opacity: 0; transform: translateX(-50%) translateY(-30%); }
  }

  @media (prefers-reduced-motion: reduce) {
    .cf-tv-lastcall { animation: none; }
    /* The global rule would snap the flash to its faded end state. */
    .cf-tile-flash { display: none; }
  }
</style>
