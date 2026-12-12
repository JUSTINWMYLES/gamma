<script context="module" lang="ts">
  /** The component remounts every round: these live for the page session. */
  let sessionMotionGranted = false;
  /** The player picked "Use tap instead" (kept until they pick motion again). */
  let sessionTapChoice = false;
</script>

<script lang="ts">
  /**
   * Bird Flight — phone. Before the flight: your team, your side of the bird
   * and the team name (one word each, live). In the flight the phone is a
   * wing: wave it (motion) or tap the big button, and it sends a flap
   * summary ten times a second. The screen stays plain (the TV is the show);
   * haptics mark take-off, bonks, the nest and the end.
   *
   * The word being typed is also kept on this phone (lib/drafts.ts) until the
   * server echoes it back, so one typed into a dead socket before a reconnect
   * is sent again once the team list arrives (unless the player locked in).
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import BirdFlightBehind from "../shared/BirdFlightBehind.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import { requestRoundState } from "../roundStateSync";
  import { impactHaptic, successHaptic, tapHaptic, vibrate } from "../../lib/haptics";
  import { isMotionPermissionGrantedThisSession, markMotionPermissionGranted } from "../../lib/permissions";
  import { watchMediaResume, type MediaResumeWatcher } from "../../lib/mediaResume";
  import { isString, openDrafts, roundKey } from "../../lib/drafts";
  import {
    FLAP_SEND_MS,
    FlapDetector,
    ROLE_LABEL,
    TapFlapMeter,
    flapPower,
    formatClock,
    normalizeWord,
    ordinal,
    slotFor,
    teamColor,
    type BirdBonkMsg,
    type BirdNameWords,
    type BirdNestMsg,
    type BirdPhaseMsg,
    type BirdResultsMsg,
    type BirdRole,
    type BirdTeam,
    type BirdTeamsMsg,
    type BirdYouMsg,
  } from "../shared/birdFlight";

  export let room: Room;
  export let me: PlayerState | undefined;
  export let state: RoomState | undefined = undefined;

  /** No devicemotion sample for this long after the probe starts → tap. */
  const MOTION_PROBE_MS = 1500;
  /** Readings that must keep coming before a phone that gave up on motion flaps with it again. */
  const MOTION_REVIVE_MS = 350;
  const WORD_SEND_DEBOUNCE_MS = 300;

  let unsubs: Array<() => void> = [];
  let myId = room.sessionId;

  const draftRound = roundKey(state);
  const drafts = openDrafts(() => ({ roomCode: state?.roomCode, player: me?.name, game: "bird_flight", round: draftRound }));

  // ── Server state ──────────────────────────────────────────────────────────
  let teams: BirdTeam[] = [];
  let you: BirdYouMsg | null = null;
  let phase: BirdPhaseMsg | null = null;
  let phaseEndsAt = 0;
  let results: BirdResultsMsg | null = null;
  let gotTeams = false;
  let now = Date.now();
  let nestOrder = 0;
  let bonks = 0;
  let bonkKey = 0;

  $: myTeam = teams.find((t) => t.members.some((m) => m.id === myId)) ?? null;
  $: myRole = (myTeam?.members.find((m) => m.id === myId)?.role ?? you?.role ?? "left") as BirdRole;
  $: mySlot = slotFor(myRole);
  $: color = teamColor(myTeam?.color ?? 0);
  $: hasTail = !!myTeam?.members.some((m) => m.role === "tail");
  $: partners = (myTeam?.members ?? []).filter((m) => m.id !== myId);
  $: spectating = gotTeams && !myTeam;
  $: sub = phase?.phase ?? "naming";
  $: remainingMs = Math.max(0, phaseEndsAt - now);
  $: locked = !!myTeam?.locks.includes(myId);
  $: suggestions = you?.suggestions ?? [];
  $: myResult = results && myTeam ? results.ranking.find((r) => r.teamId === myTeam?.id) ?? null : null;
  $: myTotal = results && myTeam ? results.totals.find((t) => t.teamId === myTeam?.id)?.total ?? 0 : 0;
  $: sideWord = myRole === "left" ? "Left" : myRole === "right" ? "Right" : "Tail";

  function playerName(id: string): string {
    return state?.players.get(id)?.name ?? "Your partner";
  }

  function playerOf(id: string): PlayerState | undefined {
    return state?.players.get(id);
  }

  function wordIn(words: BirdNameWords | undefined, slot: keyof BirdNameWords): string {
    return words?.[slot] ?? "";
  }

  // ── Naming ────────────────────────────────────────────────────────────────
  let draft = "";
  let inputFocused = false;
  let wordTimer: ReturnType<typeof setTimeout> | null = null;
  let seenServerWord = "";

  $: serverWord = wordIn(myTeam?.words, mySlot);
  // Follow the server's word when it changes (auto-fill, a suggestion
  // echoed back), but never under the player's fingers.
  $: if (serverWord !== seenServerWord) {
    seenServerWord = serverWord;
    if (!inputFocused) draft = serverWord;
  }
  $: draftWord = draft.trim() === "" ? null : normalizeWord(draft);
  $: draftInvalid = draft.trim() !== "" && draftWord === null;

  function sendWord(word: string): void {
    if (wordTimer) clearTimeout(wordTimer);
    wordTimer = null;
    if (word === serverWord) return;
    room.send("game_input", { action: "name_word", word });
  }

  function onDraftInput(e: Event): void {
    if (wordTimer) clearTimeout(wordTimer);
    // Read the field itself: the derived `draftWord` updates after this handler.
    const value = (e.currentTarget as HTMLInputElement | null)?.value ?? draft;
    const word = value.trim() === "" ? null : normalizeWord(value);
    if (!word) return;
    drafts.save("word", word);
    wordTimer = setTimeout(() => sendWord(word), WORD_SEND_DEBOUNCE_MS);
  }

  function pickSuggestion(word: string): void {
    draft = word;
    tapHaptic();
    drafts.save("word", word);
    sendWord(word);
  }

  // The server has the word (it echoed it back), or naming is over: drop the copy.
  $: if (serverWord && serverWord === drafts.load("word", isString)) drafts.clear("word");
  $: if (phase && sub !== "naming") drafts.clear();

  /**
   * Once per mount, when the team list is in: a word typed before a reconnect
   * that the server never got goes back in the field and to the server.
   */
  let wordRestoreChecked = false;
  $: if (!wordRestoreChecked && phase && gotTeams && myTeam) {
    wordRestoreChecked = true;
    restoreWord();
  }

  function restoreWord(): void {
    const saved = drafts.load("word", isString);
    const word = saved === null ? null : normalizeWord(saved);
    if (!word || word === serverWord || locked || sub !== "naming") {
      drafts.clear("word");
      return;
    }
    draft = word;
    sendWord(word);
  }

  function pickNoMiddle(): void {
    draft = "";
    drafts.clear("word");
    tapHaptic();
    sendWord("");
  }

  function toggleLock(): void {
    if (sub !== "naming") return;
    if (!locked) {
      if (draftWord && draftWord !== serverWord) sendWord(draftWord);
      impactHaptic("light");
    }
    room.send("game_input", { action: "name_lock", locked: !locked });
  }

  function onWordSubmit(): void {
    if (draftWord) sendWord(draftWord);
    (document.activeElement as HTMLElement | null)?.blur?.();
  }

  // ── Flapping ──────────────────────────────────────────────────────────────
  const detector = new FlapDetector();
  const tapMeter = new TapFlapMeter();
  let localMotionGranted = sessionMotionGranted;
  let motionListening = false;
  let lastMotionAt = 0;
  let probeStartedAt = 0;
  let motionDead = false;
  /** performance.now() of the first reading since motion was given up on (0 = none). */
  let reviveFrom = 0;
  let motionNote = "";
  let tapChoice = sessionTapChoice;
  let livePower = 0;
  let tapPulse = 0;
  let sendTimer: ReturnType<typeof setInterval> | null = null;

  $: motionAllowed = me?.motionPermission === "granted" || localMotionGranted;
  // A visible assignment (not a function call), so Svelte orders it before
  // tapMode / showEnableMotion below. The lobby answer can land after mount.
  $: motionListening = motionAllowed && isMotionPermissionGrantedThisSession();
  $: canRequestMotion =
    typeof window !== "undefined" &&
    typeof (window as unknown as { DeviceMotionEvent?: { requestPermission?: unknown } }).DeviceMotionEvent
      ?.requestPermission === "function";
  $: flying = sub === "preflight" || sub === "flight";
  $: tapMode = tapChoice || !motionListening || motionDead;
  $: showEnableMotion = !motionListening || (motionDead && canRequestMotion);

  function refreshMotionListening(): void {
    motionListening = motionAllowed && isMotionPermissionGrantedThisSession();
  }

  function startProbe(): void {
    refreshMotionListening();
    probeStartedAt = performance.now();
    motionDead = false;
    detector.reset();
  }

  function onMotion(e: DeviceMotionEvent): void {
    if (!motionListening) return;
    const t = performance.now();
    if (!detector.feed(e.acceleration, e.accelerationIncludingGravity, t)) return;
    // A sensor that wakes up after the probe gave up: back to flapping once
    // readings keep coming (a gap restarts the count). A chosen tap mode stays.
    if (motionDead && !tapChoice) {
      if (reviveFrom === 0 || t - lastMotionAt > 200) reviveFrom = t;
      if (t - reviveFrom >= MOTION_REVIVE_MS) {
        motionDead = false;
        reviveFrom = 0;
        probeStartedAt = t;
      }
    }
    lastMotionAt = t;
  }

  async function enableMotion(): Promise<void> {
    const motion =
      typeof DeviceMotionEvent !== "undefined"
        ? (DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> })
        : null;
    try {
      if (typeof motion?.requestPermission === "function") {
        const result = await motion.requestPermission();
        if (result !== "granted") {
          motionNote = "Motion is blocked on this phone. Tap to flap instead.";
          return;
        }
        markMotionPermissionGranted();
      }
      localMotionGranted = true;
      sessionMotionGranted = true;
      motionNote = "";
      tapChoice = false;
      sessionTapChoice = false;
      motionListening = true;
      probeStartedAt = performance.now();
      motionDead = false;
      detector.reset();
    } catch {
      motionNote = "Couldn't turn on motion here. Tap to flap instead.";
    }
  }

  /**
   * Back from the background (lib/mediaResume.ts): listen afresh and give the
   * sensor a new probe, so the time away doesn't read as a dead sensor.
   */
  let media: MediaResumeWatcher | null = null;
  function onPageResume(): void {
    window.removeEventListener("devicemotion", onMotion);
    window.addEventListener("devicemotion", onMotion);
    if (motionListening && !tapChoice && probeStartedAt > 0) {
      motionDead = false;
      reviveFrom = 0;
      probeStartedAt = performance.now();
      detector.reset();
    }
  }

  function useTap(): void {
    tapChoice = true;
    sessionTapChoice = true;
    tapHaptic();
  }

  function useMotion(): void {
    tapChoice = false;
    sessionTapChoice = false;
    if (!motionListening) {
      void enableMotion();
      return;
    }
    probeStartedAt = performance.now();
    motionDead = false;
    detector.reset();
  }

  function flapTap(): void {
    if (!flying) return;
    tapMeter.tap(performance.now());
    tapPulse++;
    tapHaptic();
  }

  function onTapKey(e: KeyboardEvent): void {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      flapTap();
    }
  }

  function sendFlap(): void {
    now = Date.now();
    if (!flying || !myTeam) {
      livePower = 0;
      return;
    }
    const t = performance.now();
    if (motionListening && !motionDead && !tapChoice && probeStartedAt > 0 && t - Math.max(probeStartedAt, lastMotionAt) > MOTION_PROBE_MS) {
      motionDead = true;
      reviveFrom = 0;
    }
    const s = tapMode ? tapMeter.summary(t) : detector.summary(t);
    livePower = flapPower(s.a, s.r);
    room.send("game_input", { action: "flap", a: s.a, r: s.r, m: tapMode ? "tap" : "motion" });
  }

  // ── Messages ──────────────────────────────────────────────────────────────
  let prevSub = "";

  function onPhase(msg: BirdPhaseMsg): void {
    const before = phase?.phase ?? prevSub;
    phase = msg;
    phaseEndsAt = Date.now() + msg.remainingMs;
    now = Date.now();
    if (msg.phase === before) return;
    prevSub = msg.phase;
    if (msg.phase === "preflight") {
      startProbe();
      tapMeter.reset();
      nestOrder = 0;
      bonks = 0;
      results = null;
    } else if (msg.phase === "flight") {
      if (probeStartedAt === 0) startProbe();
      impactHaptic("heavy");
    } else if (msg.phase === "results") {
      if (before === "flight") void vibrate([40, 60, 40, 60, 40]);
    } else if (msg.phase === "named") {
      successHaptic();
    }
  }

  onMount(() => {
    myId = room.sessionId;
    refreshMotionListening();
    media = watchMediaResume({ onResume: (r) => { if (r.resumed) onPageResume(); } });
    unsubs.push(
      room.onMessage("bird_teams", (msg: BirdTeamsMsg) => {
        teams = msg.teams ?? [];
        gotTeams = true;
      }),
    );
    unsubs.push(
      room.onMessage("bird_you", (msg: BirdYouMsg) => {
        you = msg;
      }),
    );
    unsubs.push(room.onMessage("bird_phase", onPhase));
    unsubs.push(
      room.onMessage("bird_results", (msg: BirdResultsMsg) => {
        results = msg;
      }),
    );
    unsubs.push(
      room.onMessage("bird_bonk", (msg: BirdBonkMsg) => {
        if (!myTeam || msg.teamId !== myTeam.id) return;
        bonks = msg.collisions;
        bonkKey++;
        void vibrate([90, 50, 140]);
      }),
    );
    unsubs.push(
      room.onMessage("bird_nest", (msg: BirdNestMsg) => {
        if (!myTeam || msg.teamId !== myTeam.id || nestOrder > 0) return;
        nestOrder = msg.order;
        successHaptic();
      }),
    );
    // Remounted mid-round (refresh, or after the countdown): catch up.
    requestRoundState(room);
    window.addEventListener("devicemotion", onMotion);
    sendTimer = setInterval(sendFlap, FLAP_SEND_MS);
  });

  onDestroy(() => {
    drafts.close();
    if (sendTimer) clearInterval(sendTimer);
    if (wordTimer) clearTimeout(wordTimer);
    media?.stop();
    media = null;
    window.removeEventListener("devicemotion", onMotion);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  const SLOTS: { slot: keyof BirdNameWords; role: BirdRole }[] = [
    { slot: "first", role: "left" },
    { slot: "middle", role: "tail" },
    { slot: "last", role: "right" },
  ];
</script>

<div
  class="bf-phone"
  class:flight={sub === "flight" && !spectating}
  style="--team: {color.hex}; --team-deep: {color.deep}; --team-light: {color.light}; --game-accent: {color.hex}; --game-accent-strong: {color.deep};"
  data-testid="bird-phone"
  data-phase={sub}
  data-role={myTeam ? myRole : "none"}
  data-team={myTeam?.id ?? -1}
  data-input={tapMode ? "tap" : "motion"}
>
  {#if !gotTeams || !phase}
    <div class="bf-wait" data-testid="bird-waiting">
      <Icon name="mark-bird-flight" size={64} />
      <p>Finding your flock…</p>
    </div>

  {:else if spectating}
    <div class="bf-wait panel" data-testid="bird-spectating">
      <Icon name="mark-bird-flight" size={64} />
      <p class="bf-big">Watch the TV</p>
      <p class="bf-muted">You joined after the flocks were picked. You're in the next game.</p>
    </div>

  {:else if sub === "naming"}
    <header class="bf-head">
      <span class="bf-brand"><Icon name="mark-bird-flight" size={26} /><span class="bf-title">Bird Flight</span></span>
      <span class="bf-timer" class:low={remainingMs <= 10_000} data-testid="bird-timer" role="timer">
        <Icon name="timer" size="1em" /> {formatClock(remainingMs)}
      </span>
    </header>

    <section class="bf-card panel" data-testid="bird-role-card" data-role={myRole}>
      <div class="bf-card-bird">
        <BirdFlightBehind {color} idle highlight={myRole} {hasTail} label="Your bird, with your side glowing" />
      </div>
      <div class="bf-card-text">
        <span class="bf-team-chip" data-testid="bird-team-color">Team {myTeam?.colorName}</span>
        <p class="bf-role" data-testid="bird-role">You're the <b>{ROLE_LABEL[myRole].toLowerCase()}</b></p>
        <ul class="bf-partners">
          {#each partners as p (p.id)}
            <li data-testid="bird-partner">
              <PlayerIcon player={playerOf(p.id)} size={26} />
              <span class="bf-partner-name">{playerName(p.id)}</span>
              <span class="bf-partner-role">{ROLE_LABEL[p.role]}</span>
            </li>
          {/each}
        </ul>
      </div>
    </section>

    <section class="bf-name" aria-label="Your team name">
      <p class="eyebrow">Name your bird together</p>
      <div class="bf-preview" data-testid="bird-name-preview">
        {#each SLOTS as s (s.slot)}
          {#if s.slot !== "middle" || hasTail}
            {@const word = wordIn(myTeam?.words, s.slot)}
            {@const owner = myTeam?.members.find((m) => m.role === s.role)}
            {@const isMine = s.slot === mySlot}
            <span class="bf-word" class:mine={isMine} class:empty={!word} data-testid="bird-name-slot" data-slot={s.slot}>
              <span class="bf-word-text">{word || (s.slot === "middle" ? "(optional)" : "…")}</span>
              <span class="bf-word-who">
                {#if owner && myTeam?.locks.includes(owner.id)}<Icon name="check" size="0.9em" />{/if}
                {isMine ? "You" : owner ? playerName(owner.id) : ROLE_LABEL[s.role]}
              </span>
            </span>
          {/if}
        {/each}
      </div>

      <form class="bf-input-row" on:submit|preventDefault={onWordSubmit}>
        <label class="field-label" for="bird-word">
          {mySlot === "first" ? "Your word goes first" : mySlot === "last" ? "Your word goes last" : "Your word goes in the middle"}
        </label>
        <input
          id="bird-word"
          class="field"
          class:bad={draftInvalid}
          type="text"
          inputmode="text"
          autocomplete="off"
          autocapitalize="words"
          spellcheck="false"
          maxlength="12"
          placeholder={suggestions[0] ?? "One word"}
          disabled={locked}
          bind:value={draft}
          on:input={onDraftInput}
          on:focus={() => (inputFocused = true)}
          on:blur={() => (inputFocused = false)}
          data-testid="bird-name-input"
        />
        {#if draftInvalid}
          <p class="bf-hint bad" data-testid="bird-name-error">One word, 2–12 letters.</p>
        {/if}
      </form>

      <div class="bf-chips" aria-label="Suggestions">
        {#if myRole === "tail"}
          <button
            type="button"
            class="chip bf-chip"
            class:picked={serverWord === ""}
            disabled={locked}
            on:click={pickNoMiddle}
            data-testid="bird-no-middle"
          >No middle word</button>
        {/if}
        {#each suggestions as word (word)}
          <button
            type="button"
            class="chip bf-chip"
            class:picked={serverWord === word}
            disabled={locked}
            on:click={() => pickSuggestion(word)}
            data-testid="bird-suggestion"
            data-word={word}
          >{word}</button>
        {/each}
      </div>

      <button
        type="button"
        class="btn btn-lg btn-block {locked ? 'btn-secondary' : 'btn-primary'}"
        on:click={toggleLock}
        data-testid="bird-name-lock"
        data-locked={locked ? "true" : "false"}
      >
        {#if locked}
          <Icon name="check" mono /> Locked in. Tap to change
        {:else}
          <Icon name="lock" mono /> Lock it in
        {/if}
      </button>
      {#if !motionListening && !tapChoice}
        <button type="button" class="btn btn-ghost btn-sm" on:click={enableMotion} data-testid="bird-enable-motion">
          <Icon name="motion" /> Turn on motion for the flight
        </button>
        {#if motionNote}<p class="bf-hint" data-testid="bird-motion-note">{motionNote}</p>{/if}
      {/if}
    </section>

  {:else if sub === "named"}
    <div class="bf-named" data-testid="bird-named">
      <div class="bf-named-bird"><BirdFlightBehind {color} idle highlight={myRole} {hasTail} /></div>
      <p class="eyebrow">You are</p>
      <h1 class="display-title bf-team-name" data-testid="bird-team-name">{myTeam?.name}</h1>
      <p class="bf-muted">Keep together: you fly as one bird all game.</p>
    </div>

  {:else if sub === "preflight"}
    <div class="bf-pre" data-testid="bird-preflight">
      <p class="bf-pre-team">{myTeam?.name}</p>
      <p class="bf-side" data-testid="bird-side" data-role={myRole}>{sideWord}{myRole === "tail" ? "" : " wing"}</p>
      <div class="bf-pre-bird"><BirdFlightBehind {color} idle highlight={myRole} {hasTail} /></div>
      {#if tapMode}
        <p class="bf-instruct">Tap the big button fast to flap.</p>
      {:else if myRole === "tail"}
        <p class="bf-instruct">Arm out, phone in hand. Flap it to help whichever wing is weaker!</p>
      {:else}
        <p class="bf-instruct">Phone in your <b>{myRole}</b> hand, arm out. Flap it like a wing!</p>
      {/if}

      {#if !tapMode}
        <div class="bf-meter" data-testid="bird-meter" aria-label="Flap power" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(livePower * 100)}>
          <span class="bf-meter-fill" style="transform: scaleX({livePower})"></span>
        </div>
        <p class="bf-muted" data-testid="bird-motion-status">{livePower > 0.05 ? "That's flapping!" : "Give it a flap to test"}</p>
        <button type="button" class="btn btn-ghost btn-sm" on:click={useTap} data-testid="bird-use-tap">
          <Icon name="tap" /> Use tap instead
        </button>
      {:else}
        <button
          type="button"
          class="bf-tap"
          style="touch-action:manipulation"
          on:pointerdown|preventDefault={flapTap}
          on:keydown={onTapKey}
          data-testid="bird-tap"
        >
          {#key tapPulse}<span class="bf-tap-ring" aria-hidden="true"></span>{/key}
          <span class="bf-tap-label">Flap!</span>
        </button>
        {#if motionNote}<p class="bf-hint" data-testid="bird-motion-note">{motionNote}</p>{/if}
        {#if showEnableMotion}
          <button type="button" class="btn btn-secondary btn-sm" on:click={enableMotion} data-testid="bird-enable-motion">
            <Icon name="motion" /> Turn on motion
          </button>
        {:else if tapChoice || motionDead}
          <button type="button" class="btn btn-ghost btn-sm" on:click={useMotion} data-testid="bird-switch-motion">
            <Icon name="motion" /> Flap with motion
          </button>
        {/if}
      {/if}
    </div>

  {:else if sub === "flight"}
    <div class="bf-flight" data-testid="bird-flight" data-bonks={bonks} data-nest={nestOrder}>
      {#key bonkKey}<span class="bf-bonk-flash" class:on={bonkKey > 0} aria-hidden="true"></span>{/key}
      <p class="bf-flight-side" data-testid="bird-side" data-role={myRole}>{sideWord}</p>
      {#if nestOrder > 0}
        <p class="bf-flight-note" data-testid="bird-nested">In the nest! {ordinal(nestOrder)}</p>
      {:else if tapMode}
        <button
          type="button"
          class="bf-tap big"
          style="touch-action:manipulation"
          on:pointerdown|preventDefault={flapTap}
          on:keydown={onTapKey}
          data-testid="bird-tap"
        >
          {#key tapPulse}<span class="bf-tap-ring" aria-hidden="true"></span>{/key}
          <span class="bf-tap-label">Flap!</span>
        </button>
        {#if showEnableMotion}
          <button type="button" class="bf-quiet" on:click={enableMotion} data-testid="bird-enable-motion">Turn on motion</button>
        {/if}
      {:else}
        <p class="bf-flight-note">Flap! Watch the TV.</p>
        <button type="button" class="bf-quiet" on:click={useTap} data-testid="bird-use-tap">Use tap instead</button>
      {/if}
    </div>

  {:else if sub === "results"}
    <div class="bf-results" data-testid="bird-results" data-place={myResult?.place ?? 0}>
      <p class="eyebrow">{results?.practice ? "Practice flight" : results?.final ? "Final flight" : `Round ${results?.round ?? phase?.round ?? 1}`}</p>
      <h1 class="display-title bf-place">{myResult ? ordinal(myResult.place) : "…"}</h1>
      <p class="bf-team-line">{myTeam?.name}</p>
      {#if myResult}
        <dl class="bf-stats panel">
          <div><dt>Distance</dt><dd data-testid="bird-result-distance">{myResult.distance} m</dd></div>
          <div><dt>Bonks</dt><dd data-testid="bird-result-bonks">{myResult.collisions}</dd></div>
          <div><dt>Points</dt><dd data-testid="bird-result-points">{results?.practice ? "—" : `+${myResult.points}`}</dd></div>
        </dl>
        {#if myResult.nested}<p class="bf-muted"><Icon name="flag" size="1em" /> Made it to the nest!</p>{/if}
        {#if !results?.practice}<p class="bf-muted" data-testid="bird-result-total">Team total: {myTotal}</p>{/if}
      {/if}
    </div>
  {/if}
</div>

<style>
  .bf-phone {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 1rem 1rem;
    overflow-x: hidden;
    overflow-y: auto;
    color: var(--text-primary);
    background:
      radial-gradient(ellipse 90% 40% at 50% 0%, color-mix(in srgb, var(--team) 22%, transparent), transparent 70%),
      var(--bg-base);
  }
  .bf-phone.flight {
    background: var(--team);
    color: #10131f;
    overflow: hidden;
  }

  .bf-wait {
    margin: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.6rem;
    text-align: center;
    padding: 1.5rem;
    max-width: 22rem;
  }
  .bf-big { font-family: var(--font-display); font-size: 2.2rem; line-height: 1; letter-spacing: 0.03em; }
  .bf-muted { color: var(--text-muted); font-size: 0.95rem; text-align: center; margin: 0; }

  .bf-head {
    width: 100%;
    max-width: 24rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 2.5rem;
  }
  .bf-brand { display: inline-flex; align-items: center; gap: 0.45rem; }
  .bf-title { font-family: var(--font-display); font-size: 1.6rem; letter-spacing: 0.04em; line-height: 1; }
  .bf-timer {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.3rem 0.75rem;
    border-radius: 9999px;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .bf-timer.low { border-color: var(--pop-orange); }

  .bf-card {
    width: 100%;
    max-width: 24rem;
    display: grid;
    grid-template-columns: 7.5rem 1fr;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem;
    border-color: color-mix(in srgb, var(--team) 55%, var(--border-default));
  }
  .bf-card-bird { width: 7.5rem; height: 5.25rem; border-radius: var(--radius-md); overflow: hidden; }
  .bf-card-text { min-width: 0; display: flex; flex-direction: column; gap: 0.35rem; }
  .bf-team-chip {
    align-self: flex-start;
    padding: 0.15rem 0.6rem;
    border-radius: 9999px;
    font-size: 0.78rem;
    font-weight: 800;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: #10131f;
    background: var(--team);
  }
  .bf-role { margin: 0; font-size: 1.05rem; line-height: 1.2; }
  .bf-role b { font-weight: 800; }
  .bf-partners { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0.25rem; }
  .bf-partners li { display: flex; align-items: center; gap: 0.4rem; min-width: 0; font-size: 0.88rem; }
  .bf-partner-name { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bf-partner-role { color: var(--text-muted); white-space: nowrap; }

  .bf-name { width: 100%; max-width: 24rem; display: flex; flex-direction: column; gap: 0.6rem; }
  .bf-preview {
    display: flex;
    justify-content: center;
    gap: 0.4rem;
    flex-wrap: wrap;
  }
  .bf-word {
    display: flex;
    flex-direction: column;
    align-items: center;
    min-width: 5.5rem;
    padding: 0.4rem 0.6rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface-alt);
    border: 1.5px solid var(--border-default);
  }
  .bf-word.mine { border-color: var(--team); box-shadow: 0 0 0 3px color-mix(in srgb, var(--team) 30%, transparent); }
  .bf-word-text { font-family: var(--font-display); font-size: 1.7rem; line-height: 1.05; letter-spacing: 0.03em; }
  .bf-word.empty .bf-word-text { color: var(--text-faint); }
  .bf-word-who {
    display: inline-flex;
    align-items: center;
    gap: 0.2rem;
    max-width: 7rem;
    font-size: 0.72rem;
    font-weight: 700;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bf-input-row { display: flex; flex-direction: column; gap: 0.25rem; margin: 0; }
  .field.bad { border-color: var(--pop-orange); }
  .bf-hint { margin: 0; font-size: 0.85rem; color: var(--text-muted); text-align: center; }
  .bf-hint.bad { color: var(--text-secondary); text-align: left; }
  .bf-chips { display: flex; flex-wrap: wrap; gap: 0.45rem; justify-content: center; }
  .bf-chip {
    min-height: 2.75rem;
    padding: 0.45rem 0.95rem;
    font-size: 0.95rem;
    font-weight: 700;
    cursor: pointer;
    transition: transform 120ms ease, border-color 120ms ease;
  }
  .bf-chip:active { transform: scale(0.95); }
  .bf-chip.picked { border-color: var(--team); background: color-mix(in srgb, var(--team) 24%, var(--bg-surface-alt)); color: var(--text-primary); }
  .bf-chip:disabled { opacity: 0.5; cursor: default; }

  .bf-named {
    margin: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    text-align: center;
    max-width: 24rem;
  }
  .bf-named-bird { width: 14rem; height: 9.8rem; border-radius: var(--radius-lg); overflow: hidden; animation: bf-pop 420ms cubic-bezier(0.2, 1.4, 0.4, 1) both; }
  .bf-team-name { word-break: break-word; }

  .bf-pre {
    flex: 1;
    width: 100%;
    max-width: 24rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.6rem;
    text-align: center;
  }
  .bf-pre-team { margin: 0; font-weight: 800; color: var(--text-muted); }
  .bf-side {
    margin: 0;
    font-family: var(--font-display);
    font-size: clamp(3.5rem, 19vw, 5.5rem);
    line-height: 0.9;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--text-primary);
    text-shadow: 0 4px 0 color-mix(in srgb, var(--team) 70%, transparent);
  }
  .bf-pre-bird { width: 11rem; height: 7.7rem; border-radius: var(--radius-lg); overflow: hidden; }
  .bf-instruct { margin: 0; font-size: 1.05rem; font-weight: 600; }
  .bf-meter {
    position: relative;
    width: 100%;
    height: 0.9rem;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    overflow: hidden;
  }
  .bf-meter-fill {
    position: absolute;
    inset: 0;
    background: var(--team);
    transform-origin: left center;
    transition: transform 100ms linear;
  }

  .bf-tap {
    position: relative;
    display: grid;
    place-items: center;
    width: min(16rem, 70vw);
    aspect-ratio: 1;
    border-radius: 50%;
    border: 4px solid var(--team-deep);
    background: radial-gradient(circle at 40% 35%, var(--team-light), var(--team) 62%);
    color: #10131f;
    box-shadow: 0 8px 0 var(--team-deep);
    user-select: none;
    -webkit-user-select: none;
    -webkit-tap-highlight-color: transparent;
    cursor: pointer;
  }
  .bf-tap.big { width: min(19rem, 78vw); }
  .bf-tap:active { transform: translateY(5px); box-shadow: 0 3px 0 var(--team-deep); }
  .bf-tap:focus-visible { outline: none; box-shadow: 0 8px 0 var(--team-deep), var(--ring-focus); }
  .bf-tap-label { font-family: var(--font-display); font-size: 3rem; letter-spacing: 0.05em; }
  .bf-tap-ring {
    position: absolute;
    inset: -4px;
    border-radius: 50%;
    border: 4px solid var(--team-deep);
    opacity: 0;
    animation: bf-ring 380ms ease-out;
  }

  .bf-flight {
    position: relative;
    flex: 1;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1.25rem;
    text-align: center;
  }
  .bf-flight-side {
    margin: 0;
    font-family: var(--font-display);
    font-size: clamp(5rem, 30vw, 8rem);
    line-height: 0.85;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--team-deep);
  }
  .bf-flight-note { margin: 0; font-size: 1.2rem; font-weight: 800; color: var(--team-deep); }
  .bf-quiet {
    min-height: 2.75rem;
    padding: 0.4rem 1rem;
    border-radius: 9999px;
    border: 1.5px solid color-mix(in srgb, var(--team-deep) 50%, transparent);
    background: transparent;
    color: var(--team-deep);
    font-weight: 700;
  }
  .bf-bonk-flash {
    position: absolute;
    inset: -2rem;
    background: #ffffff;
    opacity: 0;
    pointer-events: none;
  }
  .bf-bonk-flash.on { animation: bf-flash 360ms ease-out; }

  .bf-results {
    margin: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    width: 100%;
    max-width: 24rem;
    text-align: center;
  }
  .bf-place { font-size: clamp(3.5rem, 18vw, 5rem); }
  .bf-team-line { margin: 0; font-weight: 800; font-size: 1.15rem; }
  .bf-stats {
    width: 100%;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 0.5rem;
    margin: 0.25rem 0;
    padding: 0.75rem;
  }
  .bf-stats div { display: flex; flex-direction: column; gap: 0.1rem; }
  .bf-stats dt { font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-muted); }
  .bf-stats dd { margin: 0; font-family: var(--font-display); font-size: 1.8rem; line-height: 1; }

  @keyframes bf-pop {
    from { transform: scale(0.6); opacity: 0; }
    to { transform: scale(1); opacity: 1; }
  }
  @keyframes bf-ring {
    from { transform: scale(1); opacity: 0.8; }
    to { transform: scale(1.18); opacity: 0; }
  }
  @keyframes bf-flash {
    from { opacity: 0.85; }
    to { opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .bf-named-bird,
    .bf-tap-ring { animation: none; }
    .bf-bonk-flash.on { animation-duration: 1ms; }
    .bf-meter-fill { transition: none; }
  }
</style>
