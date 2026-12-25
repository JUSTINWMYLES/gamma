<script lang="ts">
  /**
   * Bird Flight — TV (display only, never sends).
   *
   *   naming     a board of team cards: each team's name fills in live as
   *              the partners type, with a tick per locked-in player
   *   named      "Meet the flocks": every team name pops up with its bird
   *   preflight  the race view with a 3·2·1
   *   flight     one column per team: the top-down lane (course ahead,
   *              obstacles, feathers, BONK!) over the behind-the-bird view
   *              (each wing beating at its partner's real amplitude and
   *              rate, power bars under it), plus a shared progress strip
   *   results    the round podium (or the final standings) and team totals
   *
   * Ticks arrive ~12 Hz; the lanes interpolate between the last two. Sounds
   * come from birdFlightFx with this TV's own switch in the corner.
   */
  import { onDestroy, onMount, tick } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import BirdFlightBehind from "../shared/BirdFlightBehind.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import {
    ROLE_LABEL,
    ROLE_SHORT,
    TEAM_COLORS,
    V_MAX,
    WingBeat,
    bankDeg,
    clamp01,
    decodeCourse,
    decodeTick,
    formatClock,
    lerpSnap,
    maxColumnWidth,
    ordinal,
    standings,
    teamColor,
    type BirdBonkMsg,
    type BirdCourse,
    type BirdCourseMsg,
    type BirdNameWords,
    type BirdNestMsg,
    type BirdPhaseMsg,
    type BirdResultRow,
    type BirdResultsMsg,
    type BirdSnap,
    type BirdTeam,
    type BirdTeamsMsg,
    type BirdTickMsg,
  } from "../shared/birdFlight";
  import { drawLane, pruneFeathers, spawnFeathers, type Feather } from "../shared/birdFlightDraw";
  import {
    birdSoundEnabled,
    installBirdAudioUnlock,
    playBonk,
    playCountTick,
    playFanfare,
    playNest,
    playTakeoff,
    playWhoosh,
    playWordPop,
    setBirdSoundEnabled,
    setWind,
    startWind,
    stopWind,
  } from "../shared/birdFlightFx";

  export let room: Room;
  export let state: RoomState;

  interface LaneRuntime {
    wingL: WingBeat;
    wingR: WingBeat;
    wingT: WingBeat;
    feathers: Feather[];
    bonkAt: number;
    shakeUntil: number;
    cssW: number;
    cssH: number;
  }

  interface TeamStat {
    d: number;
    collisions: number;
    nested: boolean;
    leftEmpty: boolean;
    rightEmpty: boolean;
  }

  let unsubs: Array<() => void> = [];
  let removeUnlock: (() => void) | null = null;

  // ── Server state ──────────────────────────────────────────────────────────
  let teams: BirdTeam[] = [];
  let phase: BirdPhaseMsg | null = null;
  let phaseEndsAt = 0;
  let course: BirdCourse | null = null;
  let results: BirdResultsMsg | null = null;
  let nests: Record<number, number> = {};
  let stats: Record<number, TeamStat> = {};
  let now = Date.now();

  $: sub = phase?.phase ?? "naming";
  $: remainingMs = Math.max(0, phaseEndsAt - now);
  $: racing = sub === "preflight" || sub === "flight";
  $: n = teams.length;
  $: nest = course?.nest || phase?.nest || 0;
  $: roundLabel = !phase
    ? ""
    : phase.practice
      ? "Practice flight"
      : `Round ${phase.round} of ${phase.roundCount}`;
  $: preflightCount = sub === "preflight" ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;

  // ── Layout (sized from the race area) ─────────────────────────────────────
  let raceW = 0;
  let raceH = 0;
  const GAP = 8;
  $: colW = n > 0 ? Math.max(60, Math.min((raceW - GAP * (n - 1)) / n, maxColumnWidth(raceH * 0.68))) : 0;
  $: behindH = Math.max(40, Math.min(colW * 0.7, raceH * 0.28));
  $: behindW = Math.min(colW, behindH / 0.7);
  $: stickerSize = Math.round(Math.max(18, Math.min(30, colW / 6)));
  $: narrow = colW < 170;

  // ── Sound switch (local only) ─────────────────────────────────────────────
  let soundOn = true;
  function toggleSound(): void {
    soundOn = !soundOn;
    setBirdSoundEnabled(soundOn);
    if (soundOn && sub === "flight") startWind();
  }

  // ── Reduced motion ────────────────────────────────────────────────────────
  let reduced = false;

  // ── Ticks and lanes ───────────────────────────────────────────────────────
  let prevSnaps = new Map<number, BirdSnap>();
  let currSnaps = new Map<number, BirdSnap>();
  let currAt = 0;
  let tickGap = 80;
  const lanes = new Map<number, LaneRuntime>();
  let canvases: Record<number, HTMLCanvasElement | null> = {};
  let behinds: Record<number, BirdFlightBehind | null> = {};
  let raf = 0;
  let lastFrame = 0;
  let lastWindAt = 0;

  function lane(id: number): LaneRuntime {
    let l = lanes.get(id);
    if (!l) {
      l = { wingL: new WingBeat(), wingR: new WingBeat(), wingT: new WingBeat(), feathers: [], bonkAt: 0, shakeUntil: 0, cssW: 0, cssH: 0 };
      lanes.set(id, l);
    }
    return l;
  }

  function snapAt(id: number, t: number): BirdSnap | null {
    const b = currSnaps.get(id);
    if (!b) return null;
    return lerpSnap(prevSnaps.get(id), b, (t - currAt) / tickGap);
  }

  function hasTail(team: BirdTeam): boolean {
    return team.members.some((m) => m.role === "tail");
  }

  function frame(t: number): void {
    raf = 0;
    if (!racing) return;
    const dt = lastFrame > 0 ? Math.min(0.1, (t - lastFrame) / 1000) : 1 / 60;
    lastFrame = t;
    const dpr = Math.min(2, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
    let speedSum = 0;
    teams.forEach((team, i) => {
      const l = lane(team.id);
      const snap = snapAt(team.id, t);
      const flapping = sub === "flight" || sub === "preflight";
      const L = l.wingL.step(dt, flapping ? snap?.la ?? 0 : 0, flapping ? snap?.lr ?? 0 : 0);
      const R = l.wingR.step(dt, flapping ? snap?.ra ?? 0 : 0, flapping ? snap?.rr ?? 0 : 0);
      const T = l.wingT.step(dt, snap?.ta ?? 0, snap?.tr ?? 0);
      const pan = n > 1 ? (i / (n - 1)) * 1.6 - 0.8 : 0;
      if (l.wingL.downstroke && (snap?.lp ?? 0) > 0.15) playWhoosh(snap?.lp ?? 0, pan - 0.15);
      if (l.wingR.downstroke && (snap?.rp ?? 0) > 0.15) playWhoosh(snap?.rp ?? 0, pan + 0.15);
      speedSum += snap?.v ?? 0;

      // Top-down lane
      const canvas = canvases[team.id];
      const ctx = canvas?.getContext("2d");
      if (canvas && ctx) {
        const parent = canvas.parentElement;
        const w = parent?.clientWidth ?? 0;
        const h = parent?.clientHeight ?? 0;
        if (w > 0 && h > 0) {
          if (w !== l.cssW || h !== l.cssH) {
            l.cssW = w;
            l.cssH = h;
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
          }
          l.feathers = pruneFeathers(l.feathers, t);
          const shaking = !reduced && t < l.shakeUntil;
          const shakeK = shaking ? (l.shakeUntil - t) / 300 : 0;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawLane(ctx, w, h, {
            course,
            bird: snap,
            color: teamColor(team.color),
            wingL: L,
            wingR: R,
            feathers: l.feathers,
            bonkAt: l.bonkAt,
            now: t,
            shakeX: shaking ? Math.sin(t / 18) * 4 * shakeK : 0,
            shakeY: shaking ? Math.cos(t / 23) * 3 * shakeK : 0,
            nestOrder: nests[team.id] ?? 0,
            reduced,
          });
        }
      }

      // Behind-the-bird view
      const behind = behinds[team.id];
      if (behind) {
        const v = snap?.v ?? 0;
        behind.pose({
          left: L,
          right: R,
          bank: reduced ? 0 : bankDeg(snap?.lp ?? 0, snap?.rp ?? 0, snap?.vx ?? 0),
          lp: snap?.lp ?? 0,
          rp: snap?.rp ?? 0,
          tp: snap?.tp ?? 0,
          alt: snap?.nested ? 0 : clamp01((v - 2) / (V_MAX - 2)),
          speed: clamp01(v / V_MAX),
          tail: (T - 10) * 0.3,
          stunned: !!snap?.stunned,
          leftEmpty: !!snap?.leftEmpty,
          rightEmpty: !!snap?.rightEmpty,
          dt,
        });
      }
    });
    if (sub === "flight" && t - lastWindAt > 250) {
      lastWindAt = t;
      setWind(n > 0 ? speedSum / n / V_MAX : 0);
    }
    raf = requestAnimationFrame(frame);
  }

  function startLoop(): void {
    if (raf || typeof requestAnimationFrame === "undefined") return;
    lastFrame = 0;
    raf = requestAnimationFrame(frame);
  }

  function stopLoop(): void {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  $: if (racing) void tick().then(startLoop);
  $: if (!racing) stopLoop();

  // ── Messages ──────────────────────────────────────────────────────────────
  let prevSub = "";
  let lastCount = 0;

  function onTeams(msg: BirdTeamsMsg): void {
    const before = new Map(teams.map((t) => [t.id, t.words]));
    teams = msg.teams ?? [];
    if (sub === "naming") {
      const changed = teams.some((t) => {
        const w = before.get(t.id);
        return !!w && (w.first !== t.words.first || w.middle !== t.words.middle || w.last !== t.words.last);
      });
      if (changed) playWordPop();
    }
  }

  function onPhase(msg: BirdPhaseMsg): void {
    const before = phase?.phase ?? prevSub;
    phase = msg;
    phaseEndsAt = Date.now() + msg.remainingMs;
    now = Date.now();
    if (msg.phase === before) return;
    prevSub = msg.phase;
    if (msg.phase === "preflight") {
      results = null;
      nests = {};
      stats = {};
      lastCount = 0;
      lanes.clear();
      prevSnaps = new Map();
      currSnaps = new Map();
    } else if (msg.phase === "flight") {
      playTakeoff();
      startWind();
    } else if (msg.phase === "results") {
      stopWind();
    } else if (msg.phase === "named") {
      playFanfare();
    }
  }

  function onCourse(msg: BirdCourseMsg): void {
    course = decodeCourse(msg);
  }

  function onTick(msg: BirdTickMsg): void {
    const snaps = decodeTick(msg);
    const t = performance.now();
    if (currAt > 0) tickGap = Math.max(30, Math.min(200, tickGap * 0.7 + (t - currAt) * 0.3));
    currAt = t;
    prevSnaps = currSnaps;
    currSnaps = snaps;
    const next: Record<number, TeamStat> = {};
    for (const [id, s] of snaps) {
      next[id] = { d: s.d, collisions: s.collisions, nested: s.nested, leftEmpty: s.leftEmpty, rightEmpty: s.rightEmpty };
    }
    stats = next;
  }

  function onBonk(msg: BirdBonkMsg): void {
    const t = performance.now();
    const l = lane(msg.teamId);
    const at = snapAt(msg.teamId, t);
    spawnFeathers(l.feathers, at?.x ?? msg.x, at?.d ?? msg.d, t, msg.teamId * 131 + msg.collisions * 17);
    l.bonkAt = t;
    l.shakeUntil = t + 300;
    playBonk();
  }

  function onNest(msg: BirdNestMsg): void {
    if (nests[msg.teamId]) return;
    nests = { ...nests, [msg.teamId]: msg.order };
    playNest(msg.order);
  }

  function onResults(msg: BirdResultsMsg): void {
    const first = !results || results.round !== msg.round || results.final !== msg.final;
    results = msg;
    if (first) playFanfare();
  }

  // Preflight 3·2·1 ticks.
  $: if (preflightCount > 0 && preflightCount !== lastCount) {
    lastCount = preflightCount;
    playCountTick(false);
  }

  // ── Derived views ─────────────────────────────────────────────────────────
  function teamById(id: number): BirdTeam | undefined {
    return teams.find((t) => t.id === id);
  }

  function nameOf(id: number): string {
    return teamById(id)?.name ?? `Team ${teamColor(id).name}`;
  }

  function colorOf(id: number) {
    return teamColor(teamById(id)?.color ?? id);
  }

  function wordIn(words: BirdNameWords | undefined, slot: keyof BirdNameWords): string {
    return words?.[slot] ?? "";
  }

  function memberName(id: string): string {
    return state.players.get(id)?.name ?? "?";
  }

  function distanceOf(id: number): number {
    return Math.round(stats[id]?.d ?? 0);
  }

  function progressOf(id: number): number {
    return nest > 0 ? clamp01((stats[id]?.d ?? 0) / nest) : 0;
  }

  $: final = !!results?.final;
  $: totalsRanked = standings(results?.totals ?? []);
  $: podiumRows = final
    ? totalsRanked.slice(0, 3).map((t) => ({ teamId: t.teamId, place: t.place, line: `${t.total} pts`, sub: "" }))
    : (results?.ranking ?? []).slice(0, 3).map((r: BirdResultRow) => ({
        teamId: r.teamId,
        place: r.place,
        line: `${r.distance} m`,
        sub: `${r.collisions} bonk${r.collisions === 1 ? "" : "s"}${results?.practice ? "" : ` · +${r.points}`}`,
      }));
  // Podium order on screen: 2nd, 1st, 3rd.
  $: podiumView = podiumRows.length >= 2 ? [podiumRows[1], podiumRows[0], ...podiumRows.slice(2)] : podiumRows;
  $: restRows = final ? [] : (results?.ranking ?? []).slice(3);
  $: confettiColors = TEAM_COLORS.map((c) => c.hex);

  const SLOTS: { slot: keyof BirdNameWords; role: "left" | "tail" | "right" }[] = [
    { slot: "first", role: "left" },
    { slot: "middle", role: "tail" },
    { slot: "last", role: "right" },
  ];

  let clock: ReturnType<typeof setInterval> | null = null;

  onMount(() => {
    reduced = typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    soundOn = birdSoundEnabled();
    removeUnlock = installBirdAudioUnlock();
    unsubs = [
      room.onMessage("bird_teams", onTeams),
      room.onMessage("bird_phase", onPhase),
      room.onMessage("bird_course", onCourse),
      room.onMessage("bird_tick", onTick),
      room.onMessage("bird_bonk", onBonk),
      room.onMessage("bird_nest", onNest),
      room.onMessage("bird_results", onResults),
      // Phone-only message: registered so Colyseus doesn't warn about it.
      room.onMessage("bird_you", () => {}),
    ];
    clock = setInterval(() => (now = Date.now()), 200);
  });

  onDestroy(() => {
    stopLoop();
    stopWind();
    if (clock) clearInterval(clock);
    removeUnlock?.();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div
  class="bft flex-1 min-h-0 flex flex-col"
  data-testid="bird-tv"
  data-phase={sub}
  data-teams={n}
  style="--game-accent: #5ad1ff; --game-accent-strong: #0b8fc4;"
>
  {#if !phase || n === 0}
    <div class="bft-center" data-testid="bird-tv-waiting">
      <Icon name="mark-bird-flight" size="12vh" />
      <p class="bft-big">Finding the flocks…</p>
    </div>

  {:else if sub === "naming" || sub === "named"}
    <header class="bft-head">
      <span class="bft-eyebrow"><Icon name="mark-bird-flight" size="1.3em" /> Bird Flight</span>
      <h1 class="bft-title">{sub === "naming" ? "Name your birds" : "Meet the flocks"}</h1>
      {#if sub === "naming"}
        <span class="bft-sub">Left wing picks the first word, right wing the last.</span>
        <span class="bft-timer" class:low={remainingMs <= 10_000} data-testid="bird-tv-timer">
          <Icon name="timer" size="1em" /> {formatClock(remainingMs)}
        </span>
      {/if}
    </header>
    <div
      class="bft-board"
      class:named={sub === "named"}
      style="--cols: {n <= 2 ? n : n <= 6 ? Math.ceil(n / 2) : 4}"
      data-testid={sub === "naming" ? "bird-tv-naming" : "bird-tv-named"}
    >
      {#each teams as team, i (team.id)}
        {@const c = teamColor(team.color)}
        {@const tail = hasTail(team)}
        <article
          class="bft-card"
          style="--team: {c.hex}; --team-deep: {c.deep}; --team-light: {c.light}; animation-delay: {sub === 'named' ? i * 140 : 0}ms"
          data-testid="bird-tv-team-card"
          data-team={team.id}
        >
          <div class="bft-card-bird"><BirdFlightBehind color={c} idle hasTail={tail} label="Team {c.name}'s bird" /></div>
          <div class="bft-card-body">
            <span class="bft-card-color">Team {c.name}</span>
            {#if sub === "named"}
              <h2 class="bft-card-name" data-testid="bird-tv-team-name">{team.name}</h2>
            {:else}
              <div class="bft-words">
                {#each SLOTS as s (s.slot)}
                  {#if s.slot !== "middle" || tail}
                    {@const word = wordIn(team.words, s.slot)}
                    {#key word}
                      <span class="bft-word" class:empty={!word} data-testid="bird-tv-word" data-slot={s.slot}>{word || "…"}</span>
                    {/key}
                  {/if}
                {/each}
              </div>
            {/if}
            <ul class="bft-members">
              {#each team.members as m (m.id)}
                <li data-testid="bird-tv-member" data-role={m.role}>
                  <PlayerIcon player={state.players.get(m.id)} size={26} />
                  <span class="bft-member-name">{memberName(m.id)}</span>
                  <span class="bft-member-role">{ROLE_LABEL[m.role]}</span>
                  {#if sub === "naming" && team.locks.includes(m.id)}
                    <span class="bft-lock" data-testid="bird-tv-locked"><Icon name="check" size="0.95em" /></span>
                  {/if}
                </li>
              {/each}
            </ul>
          </div>
        </article>
      {/each}
    </div>

  {:else if racing}
    <header class="bft-top">
      <span class="bft-eyebrow"><Icon name="mark-bird-flight" size="1.3em" /> {roundLabel}</span>
      <div class="bft-track" data-testid="bird-tv-progress" aria-label="Race progress">
        <span class="bft-track-line"></span>
        <span class="bft-track-nest"><Icon name="flag" size="1.1em" /></span>
        {#each teams as team, i (team.id)}
          {@const c = teamColor(team.color)}
          <span
            class="bft-track-dot"
            style="left: {progressOf(team.id) * 100}%; --team: {c.hex}; --team-deep: {c.deep}; top: {i % 2 === 0 ? 22 : 62}%"
            data-testid="bird-tv-progress-dot"
            data-team={team.id}
          ></span>
        {/each}
      </div>
      <span class="bft-nest-len">{nest} m</span>
      <span class="bft-timer" class:low={sub === "flight" && remainingMs <= 10_000} data-testid="bird-tv-timer">
        <Icon name="timer" size="1em" /> {sub === "flight" ? formatClock(remainingMs) : formatClock((phase?.flightSecs ?? 45) * 1000)}
      </span>
    </header>

    <div class="bft-race" bind:clientWidth={raceW} bind:clientHeight={raceH} data-testid="bird-tv-race">
      <div class="bft-cols" style="grid-template-columns: repeat({n}, {colW}px); gap: {GAP}px">
        {#each teams as team (team.id)}
          {@const c = teamColor(team.color)}
          {@const st = stats[team.id]}
          {@const order = nests[team.id] ?? 0}
          <section
            class="bft-col"
            class:narrow
            style="--team: {c.hex}; --team-deep: {c.deep}; --team-light: {c.light}"
            data-testid="bird-tv-column"
            data-team={team.id}
            data-distance={distanceOf(team.id)}
            data-bonks={st?.collisions ?? 0}
            data-nested={order > 0 ? "true" : "false"}
          >
            <header class="bft-col-head">
              <span class="bft-col-name" title={team.name}>{team.name}</span>
              <span class="bft-col-stats">
                <b>{distanceOf(team.id)} m</b>
                {#if (st?.collisions ?? 0) > 0}<span class="bft-bonks"><Icon name="boom" size="1em" />{st?.collisions}</span>{/if}
              </span>
            </header>
            <div class="bft-lane" data-testid="bird-tv-lane" data-team={team.id}>
              <canvas bind:this={canvases[team.id]} aria-label="{team.name}'s course from above"></canvas>
              {#if order > 0}
                <span class="bft-nest-badge" data-testid="bird-tv-nest-badge">{ordinal(order)} to the nest!</span>
              {/if}
              {#if st?.leftEmpty || st?.rightEmpty}
                <span class="bft-empty">{st?.leftEmpty ? "Left" : "Right"} wing is away</span>
              {/if}
            </div>
            <div class="bft-behind" style="width: {behindW}px; height: {behindH}px" data-testid="bird-tv-behind" data-team={team.id}>
              <BirdFlightBehind bind:this={behinds[team.id]} color={c} showBars hasTail={hasTail(team)} label="{team.name} from behind" />
            </div>
            <ul class="bft-stickers">
              {#each team.members as m (m.id)}
                <li data-testid="bird-tv-member" data-role={m.role}>
                  <span class="bft-side">{ROLE_SHORT[m.role]}</span>
                  <PlayerIcon player={state.players.get(m.id)} size={stickerSize} />
                  {#if !narrow}<span class="bft-sticker-name">{memberName(m.id)}</span>{/if}
                </li>
              {/each}
            </ul>
          </section>
        {/each}
      </div>
      {#if sub === "preflight"}
        {#key preflightCount}
          <div class="bft-count" data-testid="bird-tv-countdown" aria-live="polite">
            <span>{preflightCount}</span>
            <small>Flap to take off!</small>
          </div>
        {/key}
      {/if}
    </div>

  {:else if sub === "results"}
    <header class="bft-head">
      <span class="bft-eyebrow"><Icon name="mark-bird-flight" size="1.3em" /> Bird Flight</span>
      <h1 class="bft-title">{final ? "Final standings" : results?.practice ? "Practice results" : `Round ${results?.round ?? phase?.round ?? 1} results`}</h1>
      {#if results && !final}<span class="bft-sub">The nest was {results.nest} m away.</span>{/if}
    </header>
    {#if final}<Confetti count={90} colors={confettiColors} />{/if}
    <div class="bft-results" data-testid={final ? "bird-tv-final" : "bird-tv-results"}>
      <div class="bft-podium" data-testid="bird-tv-podium">
        {#each podiumView as row (row.teamId)}
          {@const c = colorOf(row.teamId)}
          <div class="bft-step p{Math.min(3, row.place)}" style="--team: {c.hex}; --team-deep: {c.deep}; --team-light: {c.light}" data-testid="bird-tv-podium-step" data-team={row.teamId} data-place={row.place}>
            <div class="bft-step-bird"><BirdFlightBehind color={c} idle /></div>
            <span class="bft-step-name">{nameOf(row.teamId)}</span>
            <span class="bft-step-line">{row.line}</span>
            {#if row.sub}<span class="bft-step-sub">{row.sub}</span>{/if}
            <span class="bft-step-block"><span class="bft-step-place">{ordinal(row.place)}</span></span>
          </div>
        {/each}
      </div>
      <aside class="bft-side-list panel">
        {#if restRows.length > 0}
          <ol class="bft-rest" data-testid="bird-tv-rest">
            {#each restRows as r (r.teamId)}
              {@const c = colorOf(r.teamId)}
              <li style="--team: {c.hex}">
                <span class="bft-rest-place">{ordinal(r.place)}</span>
                <span class="bft-dot"></span>
                <span class="bft-rest-name">{nameOf(r.teamId)}</span>
                <span class="bft-rest-num">{r.distance} m · {r.collisions} bonk{r.collisions === 1 ? "" : "s"}</span>
              </li>
            {/each}
          </ol>
        {/if}
        {#if !results?.practice}
          <p class="eyebrow">Team totals</p>
          <ol class="bft-totals" data-testid="bird-tv-totals">
            {#each totalsRanked as t (t.teamId)}
              {@const c = colorOf(t.teamId)}
              <li style="--team: {c.hex}" data-team={t.teamId}>
                <span class="bft-rest-place">{ordinal(t.place)}</span>
                <span class="bft-dot"></span>
                <span class="bft-rest-name">{nameOf(t.teamId)}</span>
                <span class="bft-rest-num">{t.total}</span>
              </li>
            {/each}
          </ol>
        {:else}
          <p class="bft-practice-note">Practice flight: no points this time.</p>
        {/if}
      </aside>
    </div>
  {/if}

  <!-- This TV's sound switch: local only (never sent), tucked in the corner. -->
  <button
    type="button"
    class="tv-sound"
    aria-pressed={soundOn}
    aria-label={soundOn ? "Sound on (click to mute)" : "Sound off (click to unmute)"}
    title={soundOn ? "Sound on" : "Sound off"}
    on:click={toggleSound}
    data-testid="bird-tv-sound"
    data-sound={soundOn ? "on" : "off"}
  >
    <Icon name={soundOn ? "speaker" : "speaker-off"} size="60%" />
  </button>
</div>

<style>
  .bft {
    position: relative;
    overflow: hidden;
    padding: clamp(6px, 1.2vh, 14px) clamp(8px, 1vw, 16px);
    gap: clamp(4px, 1vh, 10px);
    color: var(--text-primary);
    background:
      radial-gradient(ellipse 80% 45% at 50% 0%, rgba(90, 209, 255, 0.18), transparent 70%),
      var(--bg-base);
  }
  .bft-center {
    margin: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1.5vh;
  }
  .bft-big { font-family: var(--font-display); font-size: 5vh; letter-spacing: 0.03em; margin: 0; }

  .bft-head {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 0.4vh 1.2vw;
    flex: none;
  }
  .bft-eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    font-weight: 800;
    font-size: clamp(0.8rem, 2.1vh, 1.15rem);
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-muted);
    white-space: nowrap;
  }
  .bft-title {
    margin: 0;
    font-family: var(--font-display);
    font-weight: 400;
    font-size: clamp(1.6rem, 6vh, 3.4rem);
    line-height: 1;
    letter-spacing: 0.03em;
  }
  .bft-sub { color: var(--text-muted); font-size: clamp(0.85rem, 2.2vh, 1.2rem); }
  .bft-timer {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 0.35em;
    padding: 0.25em 0.75em;
    border-radius: 9999px;
    font-weight: 800;
    font-size: clamp(0.95rem, 2.8vh, 1.5rem);
    font-variant-numeric: tabular-nums;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    white-space: nowrap;
  }
  .bft-timer.low { border-color: var(--pop-orange); color: var(--pop-orange); }

  /* ── Naming board ── */
  .bft-board {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
    grid-auto-rows: minmax(0, 1fr);
    gap: clamp(6px, 1.4vh, 14px);
    align-content: center;
  }
  .bft-card {
    position: relative;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 0.8vh;
    padding: 1.2vh;
    border-radius: var(--radius-lg);
    background: var(--bg-surface);
    border: 2px solid color-mix(in srgb, var(--team) 70%, var(--border-default));
    box-shadow: 0 0.8vh 0 color-mix(in srgb, var(--team-deep) 55%, transparent);
    overflow: hidden;
  }
  .bft-board.named .bft-card { animation: bft-pop 520ms cubic-bezier(0.2, 1.4, 0.4, 1) both; }
  .bft-card-bird {
    flex: 0 1 auto;
    min-height: 0;
    height: clamp(50px, 13vh, 150px);
    aspect-ratio: 10 / 7;
    align-self: center;
    border-radius: var(--radius-md);
    overflow: hidden;
  }
  .bft-card-body { display: flex; flex-direction: column; gap: 0.6vh; min-height: 0; }
  .bft-card-color {
    align-self: flex-start;
    padding: 0.1em 0.6em;
    border-radius: 9999px;
    font-size: clamp(0.65rem, 1.7vh, 0.95rem);
    font-weight: 800;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #10131f;
    background: var(--team);
  }
  .bft-card-name {
    margin: 0;
    font-family: var(--font-display);
    font-weight: 400;
    font-size: clamp(1.3rem, 5vh, 3rem);
    line-height: 0.95;
    letter-spacing: 0.03em;
    overflow-wrap: anywhere;
  }
  .bft-words { display: flex; flex-wrap: wrap; gap: 0.3em; align-items: baseline; }
  .bft-word {
    font-family: var(--font-display);
    font-size: clamp(1.2rem, 4.4vh, 2.6rem);
    line-height: 1;
    letter-spacing: 0.03em;
    animation: bft-word 300ms ease-out both;
  }
  .bft-word.empty { color: var(--text-faint); animation: none; }
  .bft-members { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.4vh; }
  .bft-members li {
    display: flex;
    align-items: center;
    gap: 0.4em;
    min-width: 0;
    font-size: clamp(0.7rem, 1.9vh, 1.05rem);
  }
  .bft-member-name { font-weight: 700; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bft-member-role { color: var(--text-muted); white-space: nowrap; }
  .bft-lock {
    display: inline-grid;
    place-items: center;
    margin-left: auto;
    width: 1.5em;
    height: 1.5em;
    border-radius: 50%;
    background: var(--team);
    color: #10131f;
    animation: bft-pop 260ms ease-out both;
  }

  /* ── Race ── */
  .bft-top {
    flex: none;
    display: flex;
    align-items: center;
    gap: 1vw;
    min-height: clamp(28px, 6vh, 52px);
  }
  .bft-track {
    position: relative;
    flex: 1;
    height: clamp(22px, 4.6vh, 40px);
    margin: 0 1.2vw;
  }
  .bft-track-line {
    position: absolute;
    left: 0;
    right: 0;
    top: 50%;
    height: 4px;
    margin-top: -2px;
    border-radius: 2px;
    background: repeating-linear-gradient(90deg, var(--border-strong) 0 10px, transparent 10px 16px);
  }
  .bft-track-nest {
    position: absolute;
    right: -0.6em;
    top: 50%;
    transform: translateY(-50%);
  }
  .bft-track-dot {
    position: absolute;
    width: clamp(10px, 2vh, 18px);
    height: clamp(10px, 2vh, 18px);
    margin: calc(clamp(10px, 2vh, 18px) / -2) 0 0 calc(clamp(10px, 2vh, 18px) / -2);
    border-radius: 50%;
    background: var(--team);
    border: 2px solid var(--team-deep);
    transition: left 120ms linear;
  }
  .bft-nest-len { font-weight: 800; color: var(--text-muted); white-space: nowrap; font-size: clamp(0.8rem, 2.2vh, 1.15rem); }
  .bft-top .bft-timer { margin-left: 0; }

  .bft-race { position: relative; flex: 1; min-height: 0; display: flex; justify-content: center; }
  .bft-cols { display: grid; height: 100%; min-height: 0; justify-content: center; }
  .bft-col {
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
  }
  .bft-col-head {
    width: 100%;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 4px;
    padding: 3px 7px;
    border-radius: var(--radius-sm);
    background: var(--team);
    color: #10131f;
  }
  .bft-col.narrow .bft-col-head { flex-direction: column; align-items: stretch; gap: 0; }
  .bft-col-name {
    min-width: 0;
    font-family: var(--font-display);
    font-size: clamp(0.95rem, 2.8vh, 1.6rem);
    line-height: 1.05;
    letter-spacing: 0.02em;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bft-col-stats {
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: clamp(0.72rem, 1.9vh, 1rem);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .bft-bonks { display: inline-flex; align-items: center; gap: 2px; font-weight: 800; }
  .bft-lane {
    position: relative;
    flex: 1;
    min-height: 0;
    width: 100%;
    border-radius: var(--radius-md);
    overflow: hidden;
    border: 2px solid var(--team-deep);
    background: #86bd5c;
  }
  .bft-lane canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
  .bft-nest-badge {
    position: absolute;
    left: 50%;
    top: 12%;
    transform: translateX(-50%) rotate(-4deg);
    padding: 0.2em 0.6em;
    border-radius: 9999px;
    font-family: var(--font-display);
    font-size: clamp(0.9rem, 3vh, 1.8rem);
    letter-spacing: 0.03em;
    white-space: nowrap;
    color: #3b2416;
    background: #ffd84d;
    border: 2px solid #3b2416;
    animation: bft-badge 500ms cubic-bezier(0.2, 1.4, 0.4, 1) both;
  }
  .bft-empty {
    position: absolute;
    left: 4px;
    right: 4px;
    bottom: 4px;
    padding: 2px 4px;
    border-radius: var(--radius-sm);
    font-size: clamp(0.62rem, 1.6vh, 0.85rem);
    font-weight: 700;
    text-align: center;
    color: #ffffff;
    background: rgba(16, 19, 31, 0.7);
  }
  .bft-behind { flex: none; border-radius: var(--radius-md); overflow: hidden; border: 2px solid var(--team-deep); }
  .bft-stickers {
    list-style: none;
    margin: 0;
    padding: 0;
    width: 100%;
    display: flex;
    justify-content: center;
    gap: 4px;
  }
  .bft-stickers li { display: inline-flex; align-items: center; gap: 3px; min-width: 0; }
  .bft-side {
    font-family: var(--font-display);
    font-size: clamp(0.8rem, 2.2vh, 1.2rem);
    color: var(--text-muted);
  }
  .bft-sticker-name {
    min-width: 0;
    max-width: 8em;
    font-size: clamp(0.7rem, 1.8vh, 0.95rem);
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bft-count {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }
  .bft-count span {
    font-family: var(--font-display);
    font-size: clamp(5rem, 30vh, 16rem);
    line-height: 0.9;
    color: #ffffff;
    -webkit-text-stroke: 0.04em #10131f;
    paint-order: stroke;
    animation: bft-count 900ms ease-out both;
  }
  .bft-count small {
    margin-top: 1vh;
    padding: 0.2em 0.8em;
    border-radius: 9999px;
    font-weight: 800;
    font-size: clamp(1rem, 3.6vh, 2rem);
    color: #10131f;
    background: #ffd84d;
  }

  /* ── Results ── */
  .bft-results {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr);
    gap: 2vw;
    align-items: stretch;
  }
  .bft-podium {
    min-height: 0;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    gap: 1.2vw;
  }
  .bft-step {
    flex: 1;
    max-width: 30vh;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4vh;
    text-align: center;
    animation: bft-rise 600ms cubic-bezier(0.2, 1.2, 0.4, 1) both;
  }
  .bft-step.p1 { animation-delay: 500ms; }
  .bft-step.p2 { animation-delay: 250ms; }
  .bft-step-bird { width: 100%; aspect-ratio: 10 / 7; max-height: 18vh; border-radius: var(--radius-md); overflow: hidden; border: 2px solid var(--team-deep); }
  .bft-step-name {
    max-width: 100%;
    font-family: var(--font-display);
    font-size: clamp(1rem, 3.6vh, 2.1rem);
    line-height: 1;
    letter-spacing: 0.02em;
    overflow-wrap: anywhere;
  }
  .bft-step-line { font-weight: 800; font-size: clamp(0.9rem, 2.6vh, 1.4rem); font-variant-numeric: tabular-nums; }
  .bft-step-sub { color: var(--text-muted); font-size: clamp(0.75rem, 2vh, 1.05rem); }
  .bft-step-block {
    width: 100%;
    display: grid;
    place-items: start center;
    padding-top: 1vh;
    border-radius: var(--radius-md) var(--radius-md) 0 0;
    background: var(--team);
    border: 2px solid var(--team-deep);
    border-bottom: none;
    color: #10131f;
  }
  .bft-step.p1 .bft-step-block { height: 18vh; }
  .bft-step.p2 .bft-step-block { height: 12vh; }
  .bft-step.p3 .bft-step-block { height: 8vh; }
  .bft-step-place { font-family: var(--font-display); font-size: clamp(1.4rem, 5vh, 3rem); line-height: 1; }
  .bft-side-list {
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 1vh;
    padding: 1.6vh 1.4vw;
    align-self: center;
  }
  .bft-rest,
  .bft-totals { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.6vh; }
  .bft-rest li,
  .bft-totals li {
    display: flex;
    align-items: center;
    gap: 0.6em;
    min-width: 0;
    font-size: clamp(0.8rem, 2.3vh, 1.25rem);
  }
  .bft-rest-place { width: 2.6em; font-weight: 800; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  .bft-dot { width: 0.8em; height: 0.8em; flex: none; border-radius: 50%; background: var(--team); }
  .bft-rest-name { flex: 1; min-width: 0; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bft-rest-num { font-weight: 800; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .bft-practice-note { margin: 0; color: var(--text-muted); font-size: clamp(0.85rem, 2.4vh, 1.25rem); }

  /* This TV's sound switch: bottom-right, quiet until hovered. */
  .tv-sound {
    position: absolute;
    right: max(0.6vw, 6px);
    bottom: max(0.8vh, 6px);
    z-index: 45;
    display: grid;
    place-items: center;
    width: clamp(2.25rem, 4.6vh, 3rem);
    height: clamp(2.25rem, 4.6vh, 3rem);
    border-radius: 9999px;
    background: var(--bg-overlay);
    border: 1px solid var(--border-default);
    color: var(--text-muted);
    opacity: 0.55;
    transition: opacity 160ms ease, transform 120ms ease;
  }
  .tv-sound::after { content: ""; position: absolute; inset: -5px; }
  .tv-sound:focus-visible { opacity: 1; }
  @media (hover: hover) and (pointer: fine) {
    .tv-sound:hover { opacity: 1; }
  }
  .tv-sound:focus-visible { outline: none; box-shadow: var(--ring-focus); }
  .tv-sound:active { transform: scale(0.94); }
  .tv-sound[aria-pressed="false"] { opacity: 0.8; }

  @keyframes bft-pop {
    from { transform: scale(0.6); opacity: 0; }
    to { transform: scale(1); opacity: 1; }
  }
  @keyframes bft-word {
    from { transform: translateY(0.3em) scale(0.85); opacity: 0; }
    to { transform: none; opacity: 1; }
  }
  @keyframes bft-badge {
    from { transform: translateX(-50%) rotate(-4deg) scale(0.3); opacity: 0; }
    to { transform: translateX(-50%) rotate(-4deg) scale(1); opacity: 1; }
  }
  @keyframes bft-count {
    from { transform: scale(1.5); opacity: 0; }
    25% { transform: scale(1); opacity: 1; }
    to { transform: scale(0.9); opacity: 0.85; }
  }
  @keyframes bft-rise {
    from { transform: translateY(12vh); opacity: 0; }
    to { transform: none; opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .bft-board.named .bft-card,
    .bft-word,
    .bft-lock,
    .bft-nest-badge,
    .bft-count span,
    .bft-step { animation: none; }
    .bft-track-dot { transition: none; }
  }
</style>
