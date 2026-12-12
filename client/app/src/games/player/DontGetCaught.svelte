<script lang="ts">
  /**
   * Don't Get Caught — phone (registry-14).
   *
   * Built to be played while looking at the TV (V6):
   *   • who you are: "You are ● Teal" — your dot's colour on the TV (P4)
   *   • a 9×9-tile glance map around you: walls, torch beams, coins, you (V7)
   *   • a floating joystick anywhere in the lower part of the screen, or
   *     tilt with a calibrated neutral, Recenter and a live dot (P11/P13)
   *   • felt, not read: a tick when a guard spots you, a warning near full,
   *     a pulse train when you're chased, a hard buzz + red flash on a catch
   * Sends `game_input {action:"move", dx, dy}` (the latest stick vector,
   * −1…1) every 50 ms while held and one zero vector on release (P12).
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Modal from "../../components/Modal.svelte";
  import { countdownElapsedMs } from "../../lib/countdown";
  import { errorHaptic, impactHaptic, successHaptic, vibrate, warningHaptic } from "../../lib/haptics";
  import { markMotionPermissionGranted } from "../../lib/permissions";
  import { watchMediaResume, type MediaResumeWatcher } from "../../lib/mediaResume";
  import { requestRoundState } from "../roundStateSync";
  import {
    BEAM_RGB,
    CATCH_LIMIT,
    COIN_DARK,
    COIN_GOLD,
    GUARD_BODY,
    GUARD_RANGE,
    GUARD_RIM,
    beamPolygon,
    dgcPlayer,
    isWallAt,
    makeTrack,
    meterArcColor,
    meterColor,
    parseCoinsMsg,
    parseRoundOverMsg,
    parseTiles,
    playerColor,
    pushTrack,
    roundLineParts,
    sampleTrack,
    type DgcCoin,
    type DgcRoundOverMsg,
    type Track,
  } from "../shared/dontGetCaught";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  const reduceMotion =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;

  // ── Who / where am I ──────────────────────────────────────────────
  $: myId = me?.id ?? room.sessionId;
  $: dgc = dgcPlayer(state.dgcPlayers, myId);
  $: myColor = playerColor(dgc?.colorIndex);
  $: meter = Math.max(0, Math.min(100, dgc?.detectionMeter ?? 0));
  $: detected = !!dgc?.isDetected;
  $: caught = Math.min(CATCH_LIMIT, dgc?.timesCaught ?? 0);
  $: myCoins = dgc?.coins ?? 0;
  $: eliminated = !!me?.isEliminated;
  $: bracketOn = !!state.bracket && state.bracket.totalWaves > 0;
  $: benched = !!dgc && dgc.x < 0 && !eliminated;
  $: chased = [...(state.guards?.values() ?? [])].some((g) => g.guardMode === "chase" && g.targetPlayerId === myId);
  $: canMove = !eliminated && !benched && !roundOver;

  // ── Round clock (P15) ─────────────────────────────────────────────
  const mountedAt = Date.now();
  const mountedPerf = typeof performance !== "undefined" ? performance.now() : 0;
  let nowMs = Date.now();
  $: durationMs = Math.max(1, (state.roundDurationSecs || 60) * 1000);
  $: elapsedMs = countdownElapsedMs(nowMs, state.phaseStartedAt, mountedAt, durationMs);
  $: secsLeft = roundOver ? 0 : Math.ceil(Math.max(0, durationMs - elapsedMs) / 1000);

  // ── Messages ──────────────────────────────────────────────────────
  let coins: DgcCoin[] = [];
  let introAt = 0;
  let roundOver: DgcRoundOverMsg | null = null;
  $: myLine = roundOver?.lines.find((l) => l.playerId === myId) ?? null;

  function onCoins(raw: unknown) {
    const msg = parseCoinsMsg(raw);
    if (!msg) return;
    coins = msg.coins;
    if (msg.start) {
      introAt = performance.now();
      roundOver = null;
    }
  }
  function onRoundOver(raw: unknown) {
    const msg = parseRoundOverMsg(raw);
    if (!msg) return;
    roundOver = msg;
    releaseStick();
  }

  let caughtNotice = "";
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  function showNotice(text: string) {
    caughtNotice = text;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { caughtNotice = ""; noticeTimer = null; }, 2200);
  }
  // GX-11: the server tells only the caught phone.
  function onPlayerCaught(data: { playerId?: string; catchesRemaining?: number } | undefined) {
    if (!data || data.playerId !== myId) return;
    const left = typeof data.catchesRemaining === "number" ? data.catchesRemaining : 0;
    showNotice(`Caught! ${left} catch${left === 1 ? "" : "es"} left`);
  }

  // ── Feel it (V6d/e) ───────────────────────────────────────────────
  let prevDetected = false;
  let prevHigh = false;
  let prevChased = false;
  let prevCaught = -1;
  let prevCoins = -1;
  let flashKey = 0;
  let shakeKey = 0;
  let coinKey = 0;
  $: feel(detected, meter, chased, dgc?.timesCaught ?? 0, myCoins, eliminated);
  function feel(det: boolean, m: number, ch: boolean, tc: number, co: number, out: boolean) {
    if (!out) {
      if (det && !prevDetected) impactHaptic("light");
      if (m >= 70 && !prevHigh) warningHaptic();
      if (ch && !prevChased) void vibrate([90, 60, 90, 60, 90]);
    }
    if (prevCaught >= 0 && tc > prevCaught) {
      flashKey++;
      shakeKey++;
      errorHaptic();
      if (tc >= CATCH_LIMIT) showNotice("Caught! You're out this round");
      else if (!caughtNotice) showNotice(`Caught! ${CATCH_LIMIT - tc} catch${CATCH_LIMIT - tc === 1 ? "" : "es"} left`);
    }
    if (prevCoins >= 0 && co > prevCoins) {
      coinKey++;
      successHaptic();
    }
    prevDetected = det;
    prevHigh = m >= 70;
    prevChased = ch;
    prevCaught = tc;
    prevCoins = co;
  }

  // ── Controls ──────────────────────────────────────────────────────
  type ControlMode = "joystick" | "tilt";
  function loadControlMode(): ControlMode {
    let stored: string | null = null;
    try { stored = localStorage.getItem("gamma_control_mode"); } catch { /* storage blocked */ }
    return stored === "tilt" ? "tilt" : "joystick";
  }
  function saveControlMode(m: ControlMode): void {
    try { localStorage.setItem("gamma_control_mode", m); } catch { /* storage blocked */ }
  }
  let controlMode: ControlMode = loadControlMode();
  let controlsOpen = false;
  let tiltNote = "";
  $: tiltAllowed = me?.motionPermission === "granted";

  function chooseMode(m: ControlMode) {
    controlsOpen = false;
    if (m === "tilt" && !tiltAllowed) return;
    controlMode = m;
    saveControlMode(m);
    if (m === "tilt") startTilt();
    else stopTilt();
  }

  // Floating joystick (P11): lands where the thumb lands, follows that
  // finger only, and lets go on up/cancel/lost capture.
  const STICK_R = 64;
  const DEADZONE = 0.12;
  let zoneEl: HTMLDivElement;
  let pointerId: number | null = null;
  let originX = 0;
  let originY = 0;
  let baseLeft = 0;
  let baseTop = 0;
  let knobX = 0;
  let knobY = 0;
  let stickActive = false;
  let vecX = 0;
  let vecY = 0;
  let sentMoving = false;

  function onZoneDown(e: PointerEvent) {
    if (pointerId !== null || !canMove || controlMode !== "joystick") return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    tiltNote = "";
    pointerId = e.pointerId;
    try { zoneEl.setPointerCapture(e.pointerId); } catch { /* capture unsupported */ }
    const r = zoneEl.getBoundingClientRect();
    originX = e.clientX;
    originY = e.clientY;
    baseLeft = e.clientX - r.left;
    baseTop = e.clientY - r.top;
    stickActive = true;
    knobX = 0;
    knobY = 0;
    vecX = 0;
    vecY = 0;
    e.preventDefault();
  }
  function onZoneMove(e: PointerEvent) {
    if (e.pointerId !== pointerId) return;
    const dx = e.clientX - originX;
    const dy = e.clientY - originY;
    const dist = Math.hypot(dx, dy);
    const k = dist > STICK_R ? STICK_R / dist : 1;
    knobX = dx * k;
    knobY = dy * k;
    vecX = knobX / STICK_R;
    vecY = knobY / STICK_R;
  }
  function onZoneUp(e: PointerEvent) {
    if (e.pointerId !== pointerId) return;
    releaseStick();
  }
  function releaseStick() {
    if (pointerId !== null) {
      try { zoneEl?.releasePointerCapture(pointerId); } catch { /* already released */ }
    }
    pointerId = null;
    stickActive = false;
    knobX = 0;
    knobY = 0;
    vecX = 0;
    vecY = 0;
    sendStop();
  }

  function send(dx: number, dy: number) {
    if (state.phase !== "in_round") return;
    room.send("game_input", { action: "move", dx, dy });
  }
  function sendStop() {
    if (!sentMoving) return;
    sentMoving = false;
    send(0, 0);
  }

  // Tilt (P13): neutral = how you held the phone when it started (Recenter
  // resets it); a live dot shows the reading; no events → offer a button.
  let tiltOn = false;
  let tiltNeutral: { beta: number; gamma: number } | null = null;
  let tiltX = 0;
  let tiltY = 0;
  let tiltSeen = false;
  let tiltStalled = false;
  let tiltWatch: ReturnType<typeof setTimeout> | null = null;
  const TILT_DEAD = 4;
  const TILT_RANGE = 22;

  function shapeTilt(v: number): number {
    if (Math.abs(v) < TILT_DEAD) return 0;
    return Math.max(-1, Math.min(1, (v - Math.sign(v) * TILT_DEAD) / TILT_RANGE));
  }
  function onOrientation(e: DeviceOrientationEvent) {
    if (!tiltOn || e.beta === null || e.gamma === null) return;
    tiltSeen = true;
    tiltStalled = false;
    if (!tiltNeutral) tiltNeutral = { beta: e.beta, gamma: e.gamma };
    tiltX = shapeTilt(e.gamma - tiltNeutral.gamma);
    tiltY = shapeTilt(e.beta - tiltNeutral.beta);
  }
  function startTilt() {
    if (!tiltAllowed || !canMove) return;
    stopTilt();
    tiltOn = true;
    tiltNeutral = null;
    tiltSeen = false;
    tiltStalled = false;
    tiltNote = "";
    window.addEventListener("deviceorientation", onOrientation);
    tiltWatch = setTimeout(() => {
      if (!tiltSeen) tiltStalled = true;
    }, 1000);
  }
  function stopTilt() {
    tiltOn = false;
    window.removeEventListener("deviceorientation", onOrientation);
    if (tiltWatch) clearTimeout(tiltWatch);
    tiltWatch = null;
    tiltX = 0;
    tiltY = 0;
    sendStop();
  }
  function recenter() {
    tiltNeutral = null;
  }
  async function enableTilt() {
    const ctor = (typeof DeviceOrientationEvent !== "undefined" ? DeviceOrientationEvent : undefined) as
      | (typeof DeviceOrientationEvent & { requestPermission?: () => Promise<string> })
      | undefined;
    if (ctor && typeof ctor.requestPermission === "function") {
      try {
        const res = await ctor.requestPermission();
        if (res === "granted") {
          markMotionPermissionGranted();
          startTilt();
          return;
        }
      } catch {
        /* fall through to the joystick */
      }
    }
    tiltNote = "Tilt isn't available on this phone — using the joystick.";
    controlMode = "joystick";
    saveControlMode("joystick");
    stopTilt();
  }
  /**
   * Background / lock (lib/mediaResume.ts): stand still while away (the
   * last tilt or a stick the OS never released would keep you walking); on
   * the way back, listen afresh and take the way the phone is held as level.
   */
  let media: MediaResumeWatcher | null = null;
  function onPageHide() {
    if (stickActive) releaseStick();
    if (tiltOn) {
      tiltX = 0;
      tiltY = 0;
      sendStop();
    }
  }
  function onPageResume() {
    if (tiltOn) startTilt();
  }

  // P13: an out (or benched) player's phone stops listening.
  $: if (!canMove && tiltOn) stopTilt();

  // ── Glance map (V7) ───────────────────────────────────────────────
  const VIEW = 9;
  let miniCanvas: HTMLCanvasElement;
  let miniCtx: CanvasRenderingContext2D | null = null;
  let tilesRaw = "";
  let tiles: number[] = [];
  $: if ((state.mapTiles ?? "") !== tilesRaw) {
    tilesRaw = state.mapTiles ?? "";
    tiles = parseTiles(tilesRaw);
  }
  $: mapW = state.mapWidth || 36;
  $: mapH = state.mapHeight || 24;
  let myTrack: Track | null = null;
  const guardTracks = new Map<string, Track>();
  let raf = 0;
  let lastCenter = { x: 18, y: 12 };

  function drawMini(now: number) {
    raf = requestAnimationFrame(drawMini);
    if (!miniCanvas) return;
    if (miniCtx?.canvas !== miniCanvas) miniCtx = miniCanvas.getContext("2d");
    const c = miniCtx;
    if (!c) return;
    const css = miniCanvas.clientWidth;
    if (css <= 0) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const px = Math.round(css * dpr);
    if (miniCanvas.width !== px || miniCanvas.height !== px) {
      miniCanvas.width = px;
      miniCanvas.height = px;
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const T = css / VIEW;
    c.fillStyle = "#0d0f1d";
    c.fillRect(0, 0, css, css);

    const ready = introAt > 0 || now - mountedPerf > 1200;
    const me = dgc;
    const onMap = !!me && ready && me.x >= 0 && !isWallAt(tiles, mapW, mapH, me.x, me.y);
    if (onMap && me) {
      if (!myTrack) myTrack = makeTrack(me.x, me.y, 0, now);
      else pushTrack(myTrack, me.x, me.y, 0, now);
      const at = sampleTrack(myTrack, now);
      lastCenter = { x: at.x, y: at.y };
    }
    const cx = lastCenter.x;
    const cy = lastCenter.y;
    const ox = cx - VIEW / 2;
    const oy = cy - VIEW / 2;
    const X = (x: number) => (x - ox) * T;
    const Y = (y: number) => (y - oy) * T;

    // Floor and walls.
    for (let r = Math.floor(oy) - 1; r <= Math.ceil(oy + VIEW); r++) {
      for (let col = Math.floor(ox) - 1; col <= Math.ceil(ox + VIEW); col++) {
        const wall = isWallAt(tiles, mapW, mapH, col + 0.5, r + 0.5);
        c.fillStyle = wall ? "#3a3f5c" : (col + r) % 2 === 0 ? "#151729" : "#181a2e";
        c.fillRect(X(col), Y(r), T + 0.5, T + 0.5);
        if (wall) {
          c.fillStyle = "#5a6187";
          c.fillRect(X(col), Y(r), T + 0.5, Math.max(1, T * 0.1));
        }
      }
    }

    if (ready) {
      // Torch beams (and the guards holding them) near you.
      for (const g of state.guards?.values() ?? []) {
        if (Math.hypot(g.x - cx, g.y - cy) > VIEW / 2 + GUARD_RANGE + 1) {
          guardTracks.delete(g.id);
          continue;
        }
        let tr = guardTracks.get(g.id);
        if (!tr) {
          tr = makeTrack(g.x, g.y, g.facingAngle, now);
          guardTracks.set(g.id, tr);
        } else {
          pushTrack(tr, g.x, g.y, g.facingAngle, now, 2.5);
        }
        const at = sampleTrack(tr, now);
        const rgb = BEAM_RGB[g.guardMode] ?? BEAM_RGB.patrol;
        const poly = beamPolygon(tiles, mapW, mapH, at.x, at.y, at.a, undefined, undefined, 24);
        const grad = c.createRadialGradient(X(at.x), Y(at.y), T * 0.2, X(at.x), Y(at.y), GUARD_RANGE * T);
        grad.addColorStop(0, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0.42)`);
        grad.addColorStop(1, `rgba(${rgb[0]},${rgb[1]},${rgb[2]},0)`);
        c.beginPath();
        c.moveTo(X(at.x), Y(at.y));
        for (const p of poly) c.lineTo(X(p.x), Y(p.y));
        c.closePath();
        c.fillStyle = grad;
        c.fill();
        c.beginPath();
        c.arc(X(at.x), Y(at.y), T * 0.36, 0, Math.PI * 2);
        c.fillStyle = GUARD_BODY;
        c.fill();
        c.lineWidth = Math.max(1.5, T * 0.09);
        c.strokeStyle = GUARD_RIM[g.guardMode] ?? GUARD_RIM.patrol;
        c.stroke();
      }

      for (const coin of coins) {
        if (Math.abs(coin.x - cx) > VIEW / 2 + 1 || Math.abs(coin.y - cy) > VIEW / 2 + 1) continue;
        c.beginPath();
        c.arc(X(coin.x), Y(coin.y), T * 0.2, 0, Math.PI * 2);
        c.fillStyle = COIN_GOLD;
        c.fill();
        c.lineWidth = Math.max(1, T * 0.05);
        c.strokeStyle = COIN_DARK;
        c.stroke();
      }

      if (onMap) {
        const r = T * 0.36;
        if (meter > 0) {
          c.beginPath();
          c.arc(X(cx), Y(cy), r + T * 0.14, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * meter) / 100);
          c.lineWidth = Math.max(2, T * 0.1);
          c.lineCap = "round";
          c.strokeStyle = meterArcColor(meter, detected ? 1 : 0.5);
          c.stroke();
          c.lineCap = "butt";
        }
        c.beginPath();
        c.arc(X(cx), Y(cy), r, 0, Math.PI * 2);
        c.fillStyle = myColor.hex;
        c.fill();
        c.lineWidth = Math.max(1.5, T * 0.08);
        c.strokeStyle = myColor.hex === "#f1f5f9" ? "#0c0b14" : "#ffffff";
        c.stroke();
      }
    }

    // Edges fade: there's more map out there.
    const v = c.createRadialGradient(css / 2, css / 2, css * 0.32, css / 2, css / 2, css * 0.72);
    v.addColorStop(0, "rgba(13,15,29,0)");
    v.addColorStop(1, "rgba(13,15,29,0.85)");
    c.fillStyle = v;
    c.fillRect(0, 0, css, css);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────
  let sendLoop: ReturnType<typeof setInterval> | null = null;
  let clock: ReturnType<typeof setInterval> | null = null;
  $: inIntro = introAt > 0 && nowPerf - introAt < 2400;
  let nowPerf = 0;

  onMount(() => {
    media = watchMediaResume({ onHide: onPageHide, onResume: (r) => { if (r.resumed) onPageResume(); } });
    const offs = [
      room.onMessage("dgc_coins", onCoins),
      room.onMessage("dgc_round_over", onRoundOver),
      room.onMessage("player_caught", onPlayerCaught),
    ];
    // A phone that (re)mounted mid-round asks for the coin layout.
    requestRoundState(room);

    clock = setInterval(() => {
      nowMs = Date.now();
      nowPerf = performance.now();
    }, 250);

    sendLoop = setInterval(() => {
      if (!canMove) return;
      let x = 0;
      let y = 0;
      if (controlMode === "joystick" && stickActive) {
        x = vecX;
        y = vecY;
      } else if (controlMode === "tilt" && tiltOn) {
        x = tiltX;
        y = tiltY;
      }
      if (Math.hypot(x, y) >= DEADZONE) {
        sentMoving = true;
        send(x, y);
      } else {
        sendStop();
      }
    }, 50);

    if (controlMode === "tilt") {
      if (tiltAllowed) startTilt();
      else {
        controlMode = "joystick";
        saveControlMode("joystick");
      }
    }
    raf = requestAnimationFrame(drawMini);

    return () => {
      for (const off of offs) off();
    };
  });

  onDestroy(() => {
    media?.stop();
    media = null;
    cancelAnimationFrame(raf);
    if (sendLoop) clearInterval(sendLoop);
    if (clock) clearInterval(clock);
    if (noticeTimer) clearTimeout(noticeTimer);
    window.removeEventListener("deviceorientation", onOrientation);
    if (tiltWatch) clearTimeout(tiltWatch);
  });
</script>

<div
  class="dgc-phone flex-1 min-h-0 flex flex-col select-none"
  style="--game-accent:#a5b4fc; --game-accent-strong:#818cf8; --me:{myColor.hex};"
  data-testid="phone-game"
>
  {#if flashKey > 0}
    {#key flashKey}
      <div class="catch-flash" aria-hidden="true"></div>
      <p class="catch-word display-title" aria-hidden="true">{caught >= CATCH_LIMIT ? "Out!" : "Caught!"}</p>
    {/key}
  {/if}

  <!-- Who I am · clock · controls -->
  <header class="flex items-center gap-2 px-4 pt-3">
    <div class="chip identity" class:intro={inIntro && !reduceMotion} data-testid="dgc-identity">
      <PlayerIcon player={me} size={22} />
      <span>You are</span>
      <span class="swatch" aria-hidden="true"></span>
      <strong class="text-app-primary">{myColor.name}</strong>
    </div>
    <div class="ml-auto flex items-center gap-1.5 timer" class:final={secsLeft <= 10}>
      <Icon name="timer" size="1.25rem" />
      <span class="timer-num" data-testid="phone-timer">{secsLeft}</span>
    </div>
    <button
      type="button"
      class="icon-btn"
      aria-label="Controls: {controlMode === 'tilt' ? 'Tilt' : 'Joystick'}"
      on:click={() => (controlsOpen = true)}
      data-testid="dgc-controls-btn"
    >
      <Icon name={controlMode === "tilt" ? "motion" : "dpad"} size="1.35rem" />
    </button>
  </header>

  <!-- Meter · lives · coins -->
  <div class="flex items-center gap-3 px-4 pt-2">
    <Icon name="eye" size="1.4rem" label="Detection" />
    <div
      class="meter"
      role="meter"
      aria-label="Detection"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(meter)}
      data-testid="detection-meter"
    >
      <div class="meter-fill" style="transform:scaleX({meter / 100}); background:{meterColor(meter)}" data-testid="detection-meter-fill"></div>
    </div>
    {#key shakeKey}
      <span class="pips" aria-label="{caught} of {CATCH_LIMIT} catches" data-testid="dgc-lives">
        {#each [0, 1, 2] as k}
          <span class="pip" class:used={k < caught} class:animate-shake={shakeKey > 0 && k === caught - 1}>
            <Icon name="strike" size="1.3rem" />
          </span>
        {/each}
      </span>
    {/key}
    <span class="coins" data-testid="dgc-coins">
      <Icon name="coin" size="1.3rem" label="Coins" />{myCoins}
      {#if coinKey > 0}
        {#key coinKey}<span class="coin-pop" aria-hidden="true">+10</span>{/key}
      {/if}
    </span>
  </div>

  <!-- What's happening -->
  <div class="px-4 pt-2" role="status" aria-live="polite">
    {#if eliminated}
      <div class="banner bad"><Icon name="strike" size="1.2rem" />{bracketOn ? "Knocked out of the bracket" : "Out this round — back in next round"}</div>
    {:else if benched}
      <div class="banner calm"><Icon name="timer" size="1.2rem" />Waiting for your heat</div>
    {:else if roundOver}
      <div class="banner calm"><Icon name="flag" size="1.2rem" />Round over!</div>
    {:else if caughtNotice}
      <div class="banner bad" data-testid="caught-notice"><Icon name="strike" size="1.2rem" />{caughtNotice}</div>
    {:else if chased}
      <div class="banner bad pulse" data-testid="dgc-chased"><Icon name="torch" size="1.2rem" />Chased! Run and break line of sight</div>
    {:else if detected}
      <div class="banner warn" data-testid="dgc-spotted"><Icon name="eye" size="1.2rem" />Spotted — get out of the light!</div>
    {:else}
      <div class="banner quiet">Stay out of the torch light · grab coins</div>
    {/if}
  </div>

  <!-- Glance map -->
  {#if !benched && !eliminated}
    <div class="flex justify-center px-4 pt-2">
      <canvas
        bind:this={miniCanvas}
        class="minimap"
        aria-label="Map around you: walls, torch beams, coins and your dot"
        data-testid="dgc-minimap"
      ></canvas>
    </div>
  {/if}

  <!-- Controls -->
  <div class="relative flex-1 min-h-0 mt-2">
    {#if eliminated || benched}
      <div class="out-panel">
        <Icon name={eliminated ? "strike" : "timer"} size="2.6rem" />
        <p class="text-lg font-bold text-app-primary">
          {eliminated ? (bracketOn ? "Knocked out" : "Caught three times") : "Sitting this wave out"}
        </p>
        <p class="text-sm text-app-muted max-w-xs">
          {eliminated
            ? (bracketOn ? "Cheer the others on — watch the TV." : "You're back in next round. Watch the TV!")
            : "Your heat starts after this wave — watch the TV."}
        </p>
      </div>
    {:else if controlMode === "joystick"}
      <div
        bind:this={zoneEl}
        class="stick-zone"
        role="group"
        aria-label="Joystick: touch anywhere here and drag to move"
        data-testid="dgc-stick-zone"
        on:pointerdown={onZoneDown}
        on:pointermove={onZoneMove}
        on:pointerup={onZoneUp}
        on:pointercancel={onZoneUp}
        on:lostpointercapture={onZoneUp}
      >
        <div
          class="stick-base"
          class:active={stickActive}
          style={stickActive ? `left:${baseLeft}px;top:${baseTop}px` : ""}
        >
          <div class="stick-knob" style="transform:translate({knobX}px,{knobY}px)" data-testid="joystick-knob"></div>
        </div>
        {#if !stickActive}
          <p class="stick-hint"><Icon name="dpad" size="1.1rem" /> Touch anywhere here and drag</p>
        {/if}
      </div>
    {:else}
      <div class="tilt-panel">
        <div class="tilt-ring" class:live={tiltOn && tiltSeen}>
          <span class="tilt-cross" aria-hidden="true"></span>
          <span
            class="tilt-dot"
            style="transform:translate({tiltX * 30}px,{tiltY * 30}px)"
            data-testid="dgc-tilt-dot"
          ></span>
        </div>
        {#if tiltStalled}
          <p class="text-sm text-app-muted text-center">No tilt readings yet.</p>
          <button type="button" class="btn btn-primary" on:click={enableTilt} data-testid="dgc-enable-tilt">
            <Icon name="motion" size="1.2rem" mono /> Tap to enable tilt
          </button>
        {:else}
          <p class="text-sm text-app-muted text-center">
            {tiltSeen ? "Tilt to move · hold it how you like, then Recenter" : "Starting the tilt sensor…"}
          </p>
          <button type="button" class="btn btn-ghost btn-sm" on:click={recenter} data-testid="dgc-recenter">
            <Icon name="refresh" size="1.1rem" /> Recenter
          </button>
        {/if}
      </div>
    {/if}
    {#if tiltNote}
      <p class="absolute bottom-2 inset-x-4 text-center text-xs text-app-muted">{tiltNote}</p>
    {/if}
  </div>

  <!-- Round over: your breakdown (V8) -->
  {#if roundOver}
    <div class="summary-wrap">
      <div class="panel summary animate-pop-in" data-testid="dgc-round-summary">
        <p class="eyebrow">{roundOver.practice ? "Practice round — no points" : "Round over"}</p>
        {#if myLine}
          <p class="display-title summary-total">
            {myLine.total >= 0 ? "+" : "−"}{Math.abs(myLine.total)}
          </p>
          <ul class="summary-lines">
            {#each roundLineParts(myLine) as part}
              <li class={part.tone}>{part.text}</li>
            {/each}
          </ul>
          {#if myLine.out}
            <p class="text-sm font-semibold text-app-muted">Caught out — you're back in next round.</p>
          {/if}
        {:else}
          <p class="text-sm text-app-muted">Watch the TV for the results.</p>
        {/if}
      </div>
    </div>
  {/if}
</div>

{#if controlsOpen}
  <Modal title="Controls" description="How you steer your dot." testId="dgc-controls-sheet" on:close={() => (controlsOpen = false)}>
    <div class="grid gap-2">
      <button
        type="button"
        class="btn btn-block {controlMode === 'joystick' ? 'btn-primary' : 'btn-secondary'}"
        aria-pressed={controlMode === "joystick"}
        on:click={() => chooseMode("joystick")}
        data-testid="dgc-mode-joystick"
      >
        <Icon name="dpad" size="1.2rem" mono={controlMode === "joystick"} /> Joystick — touch anywhere and drag
      </button>
      <button
        type="button"
        class="btn btn-block {controlMode === 'tilt' ? 'btn-primary' : 'btn-secondary'}"
        aria-pressed={controlMode === "tilt"}
        disabled={!tiltAllowed}
        on:click={() => chooseMode("tilt")}
        data-testid="dgc-mode-tilt"
      >
        <Icon name="motion" size="1.2rem" mono={controlMode === "tilt"} /> Tilt your phone
      </button>
      {#if !tiltAllowed}
        <p class="text-xs text-app-muted">Tilt needs motion turned on in the lobby.</p>
      {/if}
    </div>
  </Modal>
{/if}

<style>
  .dgc-phone {
    position: relative;
    overflow: hidden;
  }
  .identity .swatch {
    width: 0.85rem;
    height: 0.85rem;
    border-radius: 999px;
    background: var(--me);
    box-shadow: 0 0 0 2px var(--bg-surface), 0 0 0 3px var(--border-strong);
  }
  .identity.intro {
    animation: dgc-who 700ms ease-in-out 3;
  }
  @keyframes dgc-who {
    0%, 100% { transform: scale(1); box-shadow: 0 0 0 0 transparent; }
    50% { transform: scale(1.06); box-shadow: 0 0 0 4px color-mix(in srgb, var(--me) 55%, transparent); }
  }
  .timer-num {
    font-family: var(--font-display);
    font-size: 2rem;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }
  .timer.final .timer-num {
    color: var(--danger);
  }

  .meter {
    flex: 1;
    height: 0.75rem;
    border-radius: 999px;
    background: var(--bg-surface-dim);
    box-shadow: inset 0 0 0 1px var(--border-strong);
    overflow: hidden;
  }
  .meter-fill {
    height: 100%;
    width: 100%;
    border-radius: 999px;
    transform-origin: left center;
    transition: transform 120ms linear;
  }
  .pips {
    display: inline-flex;
    gap: 0.2rem;
  }
  .pip {
    display: inline-flex;
    opacity: 0.25;
    filter: grayscale(1);
  }
  .pip.used {
    opacity: 1;
    filter: none;
  }
  .coins {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }
  .coin-pop {
    position: absolute;
    right: -0.2rem;
    top: -1.1rem;
    font-size: 0.8rem;
    font-weight: 800;
    color: var(--text-primary);
    background: color-mix(in srgb, var(--pop-yellow) 45%, var(--bg-surface));
    border-radius: 999px;
    padding: 0 0.35rem;
    animation: dgc-coin 900ms ease-out both;
    pointer-events: none;
  }
  @keyframes dgc-coin {
    0% { opacity: 0; transform: translateY(6px) scale(0.8); }
    20% { opacity: 1; transform: translateY(0) scale(1.05); }
    100% { opacity: 0; transform: translateY(-10px) scale(1); }
  }

  .banner {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
    min-height: 2.5rem;
    padding: 0.4rem 0.75rem;
    border-radius: var(--radius-sm);
    font-size: 0.9rem;
    font-weight: 700;
    text-align: center;
    color: var(--text-primary);
    border: 1px solid var(--border-default);
    background: var(--bg-surface-alt);
  }
  .banner.quiet {
    font-weight: 600;
    color: var(--text-muted);
  }
  .banner.warn {
    background: color-mix(in srgb, var(--pop-orange) 22%, var(--bg-surface));
    border-color: color-mix(in srgb, var(--pop-orange) 55%, transparent);
  }
  .banner.bad {
    background: color-mix(in srgb, var(--danger) 22%, var(--bg-surface));
    border-color: color-mix(in srgb, var(--danger) 55%, transparent);
  }
  .banner.pulse {
    animation: dgc-pulse 700ms ease-in-out infinite alternate;
  }
  @keyframes dgc-pulse {
    from { opacity: 1; }
    to { opacity: 0.7; }
  }

  .minimap {
    display: block;
    width: min(100%, 31vh);
    aspect-ratio: 1;
    border-radius: var(--radius-md);
    box-shadow: 0 0 0 1px var(--border-default), var(--shadow-panel);
    background: #0d0f1d;
  }

  .stick-zone {
    position: absolute;
    inset: 0;
    touch-action: none;
    overflow: hidden;
  }
  .stick-base {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 9rem;
    height: 9rem;
    margin: -4.5rem 0 0 -4.5rem;
    border-radius: 999px;
    border: 2px dashed color-mix(in srgb, var(--text-muted) 60%, transparent);
    background: color-mix(in srgb, var(--game-accent) 8%, transparent);
    opacity: 0.55;
    pointer-events: none;
  }
  .stick-base.active {
    border-style: solid;
    border-color: color-mix(in srgb, var(--game-accent) 60%, transparent);
    opacity: 1;
    animation: pop-in 220ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .stick-knob {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 4rem;
    height: 4rem;
    margin: -2rem 0 0 -2rem;
    border-radius: 999px;
    background: var(--game-accent);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--me) 70%, transparent), 0 6px 14px rgba(0, 0, 0, 0.35);
  }
  .stick-hint {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0.9rem;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--text-muted);
    pointer-events: none;
  }

  .tilt-panel,
  .out-panel {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 1rem;
    text-align: center;
  }
  .tilt-ring {
    position: relative;
    width: 7rem;
    height: 7rem;
    border-radius: 999px;
    border: 3px solid color-mix(in srgb, var(--text-muted) 50%, transparent);
    background: var(--bg-surface-alt);
  }
  .tilt-ring.live {
    border-color: var(--game-accent-strong);
  }
  .tilt-cross {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 0.9rem;
    height: 0.9rem;
    margin: -0.45rem 0 0 -0.45rem;
    border-radius: 999px;
    border: 2px solid color-mix(in srgb, var(--text-muted) 60%, transparent);
  }
  .tilt-dot {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 1.6rem;
    height: 1.6rem;
    margin: -0.8rem 0 0 -0.8rem;
    border-radius: 999px;
    background: var(--me);
    box-shadow: 0 0 0 2px var(--bg-surface);
    transition: transform 60ms linear;
  }

  .catch-flash {
    position: absolute;
    inset: 0;
    z-index: 30;
    background: var(--danger);
    pointer-events: none;
    animation: dgc-flash 320ms ease-out both;
  }
  .catch-word {
    position: absolute;
    left: 0;
    right: 0;
    top: 38%;
    z-index: 31;
    text-align: center;
    font-size: 4.5rem;
    color: #fff;
    text-shadow: 0 4px 0 rgba(12, 11, 20, 0.85), 0 0 24px rgba(239, 68, 68, 0.8);
    pointer-events: none;
    animation: dgc-caught 1000ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes dgc-caught {
    0% { opacity: 0; transform: scale(0.6); }
    18% { opacity: 1; transform: scale(1.08); }
    30% { transform: scale(1); }
    75% { opacity: 1; }
    100% { opacity: 0; transform: translateY(-12px); }
  }
  @keyframes dgc-fade {
    0%, 75% { opacity: 1; }
    100% { opacity: 0; }
  }
  @keyframes dgc-flash {
    0% { opacity: 0; }
    30% { opacity: 0.35; }
    100% { opacity: 0; }
  }

  .summary-wrap {
    position: absolute;
    inset: 0;
    z-index: 20;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.25rem;
    background: color-mix(in srgb, var(--bg-base) 55%, transparent);
  }
  .summary {
    width: 100%;
    max-width: 20rem;
    padding: 1.25rem;
    text-align: center;
  }
  .summary-total {
    margin-top: 0.25rem;
    font-size: 3.25rem;
  }
  .summary-lines {
    margin-top: 0.5rem;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    font-size: 0.95rem;
    font-weight: 700;
    color: var(--text-secondary);
  }
  .summary-lines .good {
    color: var(--text-primary);
  }
  .summary-lines .bad {
    color: var(--text-primary);
    text-decoration: underline;
    text-decoration-color: var(--danger);
    text-decoration-thickness: 2px;
  }
  @media (prefers-reduced-motion: reduce) {
    .identity.intro,
    .banner.pulse,
    .stick-base.active {
      animation: none;
    }
    .catch-word {
      animation: dgc-fade 1000ms linear both;
    }
    .meter-fill,
    .tilt-dot {
      transition: none;
    }
  }
</style>
