<script lang="ts">
  /**
   * Phone in-game screen — routes to the correct game component
   * based on state.selectedGame via the player game registry (M2).
   *
   * Games without a dedicated component fall through to the default
   * Don't Get Caught joystick/tilt UI.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState, DontGetCaughtPlayerState } from "../../../../shared/types";
  import { isMotionPermissionGrantedThisSession } from "../../lib/permissions";
  import { getPlayerGameLoader, hasPlayerGameComponent, type GameComponent } from "../../games/player/registry";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;
  export let myId: string;

  type PermissionAwarePlayer = PlayerState & {
    motionPermission?: string;
  };

  $: permissionPlayer = me as PermissionAwarePlayer | undefined;
  $: tiltAllowed = permissionPlayer?.motionPermission === "granted";

  // ── Game routing via registry (2.12: lazy-loaded) ─────────────────
  $: hasComponent = hasPlayerGameComponent(state.selectedGame);

  let ActiveComponent: GameComponent | null = null;
  // C33: App.svelte reassigns `state` on every server patch (~20 Hz), and
  // Svelte's dependency analysis registers the whole `state` object here, so
  // this reactive statement fires every patch even when selectedGame is
  // unchanged. Skip when the game id is the same — otherwise each patch
  // re-invokes the (cached) dynamic import and reassigns ActiveComponent,
  // churning <svelte:component> for no reason.
  let lastLoadedGameId: string | undefined;
  $: void loadGameComponent(state.selectedGame);

  /** Dynamically load the active game's component; guard against the game
   * changing while an older import is still in flight. */
  async function loadGameComponent(gameId: string) {
    if (gameId === lastLoadedGameId) return;
    lastLoadedGameId = gameId;
    const loader = getPlayerGameLoader(gameId);
    if (!loader) {
      ActiveComponent = null;
      return;
    }
    try {
      const component = await loader();
      if (gameId === state.selectedGame) {
        ActiveComponent = component;
      }
    } catch {
      if (gameId === state.selectedGame) {
        ActiveComponent = null;
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Everything below is the original registry-14 joystick/tilt UI.
  // Only mounted when hasComponent is false.
  // ═══════════════════════════════════════════════════════════════════

  // Control mode — persisted in localStorage per device
  type ControlMode = "joystick" | "tilt";
  // C26: guard storage access (throws where storage is blocked) and validate
  // the stored value against the two valid modes instead of casting any
  // garbage string to ControlMode.
  function loadControlMode(): ControlMode {
    let stored: string | null = null;
    try { stored = localStorage.getItem("gamma_control_mode"); } catch { /* storage blocked */ }
    return stored === "tilt" || stored === "joystick" ? (stored as ControlMode) : "joystick";
  }
  function saveControlMode(m: ControlMode): void {
    try { localStorage.setItem("gamma_control_mode", m); } catch { /* storage blocked */ }
  }
  let controlMode: ControlMode = loadControlMode();

  function setControlMode(m: ControlMode) {
    if (m === "tilt" && !tiltAllowed) {
      controlMode = "joystick";
      tiltError = "Enable motion in the lobby before using tilt controls.";
      stopTilt();
      saveControlMode("joystick");
      return;
    }

    controlMode = m;
    saveControlMode(m);
    if (m === "tilt") {
      tiltError = "";
      startTilt();
    } else {
      tiltError = "";
      stopTilt();
    }
  }

  // ── Joystick state ────────────────────────────────────────────────
  let joystickEl: HTMLDivElement;
  let knobEl: HTMLDivElement;

  let joystickActive = false;
  let origin = { x: 0, y: 0 };
  let dx = 0;
  let dy = 0;

  const RADIUS = 60;

  function startJoystick(e: TouchEvent | MouseEvent) {
    const touch = "touches" in e ? e.touches[0] : e;
    const rect = joystickEl.getBoundingClientRect();
    origin = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
    joystickActive = true;
    moveJoystickRaw(touch as Touch);
  }

  function moveJoystickRaw(touch: Touch | MouseEvent) {
    if (!joystickActive) return;
    const t = touch as Touch;
    const rawDx = t.clientX - origin.x;
    const rawDy = t.clientY - origin.y;
    const dist = Math.sqrt(rawDx * rawDx + rawDy * rawDy);
    const clamped = Math.min(dist, RADIUS);
    dx = dist > 0 ? (rawDx / dist) * clamped : 0;
    dy = dist > 0 ? (rawDy / dist) * clamped : 0;
    if (knobEl) knobEl.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  function releaseJoystick() {
    joystickActive = false;
    dx = 0;
    dy = 0;
    if (knobEl) knobEl.style.transform = "translate(0,0)";
  }

  // ── Global pointer/touch event listeners ─────────────────────────
  function onGlobalTouchMove(e: TouchEvent) {
    if (!joystickActive) return;
    moveJoystickRaw(e.touches[0]);
  }
  function onGlobalMouseMove(e: MouseEvent) {
    if (!joystickActive) return;
    moveJoystickRaw(e);
  }
  function onGlobalRelease() {
    if (joystickActive) releaseJoystick();
  }

  // ── Tilt control ──────────────────────────────────────────────────
  let tiltEnabled = false;
  let tiltDx = 0;
  let tiltDy = 0;
  let tiltError = "";

  function startTilt() {
    if (!tiltAllowed) {
      tiltError = "Enable motion in the lobby before using tilt controls.";
      controlMode = "joystick";
      localStorage.setItem("gamma_control_mode", "joystick");
      return;
    }
    if (!isMotionPermissionGrantedThisSession()) {
      tiltError = "Motion permission expired. Return to the lobby and re-enable permissions.";
      controlMode = "joystick";
      localStorage.setItem("gamma_control_mode", "joystick");
      return;
    }
    tiltEnabled = true;
    window.addEventListener("deviceorientation", onDeviceOrientation);
  }

  function stopTilt() {
    tiltEnabled = false;
    window.removeEventListener("deviceorientation", onDeviceOrientation);
    tiltDx = 0;
    tiltDy = 0;
  }

  function onDeviceOrientation(e: DeviceOrientationEvent) {
    if (!tiltEnabled) return;
    const gamma = e.gamma ?? 0;
    const beta  = e.beta  ?? 0;

    const DEAD = 5;
    const RANGE = 30;
    const gn = Math.max(-1, Math.min(1, (gamma - Math.sign(gamma) * DEAD) / RANGE));
    const bn = Math.max(-1, Math.min(1, ((beta - 45) - Math.sign(beta - 45) * DEAD) / RANGE));

    tiltDx = Math.abs(gamma) > DEAD ? gn : 0;
    tiltDy = Math.abs(beta - 45) > DEAD ? bn : 0;
  }

  // C35: stop tilt input once eliminated. The 50ms send loop self-suppresses
  // for the joystick (its UI unmounts on elimination, so joystickActive stays
  // false), but tilt's deviceorientation listener kept broadcasting
  // game_input for an eliminated player for the rest of the round — wasted
  // 20 Hz traffic per eliminated phone. Fall back to joystick so the
  // control-mode toggle stays coherent.
  $: if (me?.isEliminated && tiltEnabled) {
    stopTilt();
    controlMode = "joystick";
  }

  // ── Send loop ─────────────────────────────────────────────────────
  let sendInterval: ReturnType<typeof setInterval> | null = null;

  onMount(() => {
    if (hasComponent) return;

    document.addEventListener("touchmove", onGlobalTouchMove, { passive: true });
    document.addEventListener("mousemove", onGlobalMouseMove);
    document.addEventListener("touchend", onGlobalRelease);
    document.addEventListener("mouseup", onGlobalRelease);

    sendInterval = setInterval(() => {
      if (controlMode === "joystick") {
        if (joystickActive && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
          room.send("game_input", { action: "move", dx: dx / RADIUS, dy: dy / RADIUS });
        }
      } else if (controlMode === "tilt") {
        if (Math.abs(tiltDx) > 0.05 || Math.abs(tiltDy) > 0.05) {
          room.send("game_input", { action: "move", dx: tiltDx, dy: tiltDy });
        }
      }
    }, 50);

    if (controlMode === "tilt") {
      if (!tiltAllowed) {
        controlMode = "joystick";
        localStorage.setItem("gamma_control_mode", "joystick");
        tiltError = "Enable motion in the lobby before using tilt controls.";
      } else {
        startTilt();
      }
    }

    return () => {
      document.removeEventListener("touchmove", onGlobalTouchMove);
      document.removeEventListener("mousemove", onGlobalMouseMove);
      document.removeEventListener("touchend", onGlobalRelease);
      document.removeEventListener("mouseup", onGlobalRelease);
      if (sendInterval) clearInterval(sendInterval);
      stopTilt();
    };
  });

  onDestroy(() => {
    if (sendInterval) clearInterval(sendInterval);
    stopTilt();
    document.removeEventListener("touchmove", onGlobalTouchMove);
    document.removeEventListener("mousemove", onGlobalMouseMove);
    document.removeEventListener("touchend", onGlobalRelease);
    document.removeEventListener("mouseup", onGlobalRelease);
  });

  // Time remaining — only needed for the default (Don't Get Caught) fallback UI.
  $: isDefaultGame = !hasComponent;
  $: timeLeft = isDefaultGame
    ? Math.max(0, state.roundDurationSecs - (Date.now() - state.phaseStartedAt) / 1000)
    : 0;

  // registry-14 per-player game state (detection meter, catches) — split off
  // the global PlayerState into RoomState.dgcPlayers (Q9).
  $: dgcMe = state.dgcPlayers?.get(myId) as DontGetCaughtPlayerState | undefined;
</script>

{#if ActiveComponent && !isDefaultGame}
  <svelte:component this={ActiveComponent} {room} {state} {me} />
{:else}
  <!-- ── Registry-14: Don't Get Caught (default) ─────────────────── -->
  <div class="flex-1 flex flex-col select-none" data-testid="phone-game">
    <!-- Top HUD -->
    <div class="px-4 py-3 bg-app-surface flex items-center gap-3">
      <!-- Detection meter -->
      <div class="flex-1">
        <p class="text-xs text-app-muted mb-1">Detection</p>
        <div class="h-3 bg-app-surface-dim rounded-full overflow-hidden" data-testid="detection-meter">
          <div
            class="h-full rounded-full transition-all"
            style="width:{dgcMe?.detectionMeter ?? 0}%;
              background:{
                (dgcMe?.detectionMeter ?? 0) > 70 ? '#ef4444' :
                (dgcMe?.detectionMeter ?? 0) > 40 ? '#f59e0b' : '#6366f1'
              }"
            data-testid="detection-meter-fill"
          ></div>
        </div>
      </div>

      <!-- Timer -->
      <div class="text-right">
        <p class="text-2xl font-mono font-black {timeLeft < 10 ? 'text-red-400' : 'text-app-primary'}"
          data-testid="phone-timer">{Math.ceil(timeLeft)}</p>
      </div>
    </div>

    <!-- Status banner -->
    {#if me?.isEliminated}
      <div class="bg-red-900 text-center py-2 text-sm font-bold text-red-200">
        You've been caught too many times. Watch the TV!
      </div>
    {:else if dgcMe?.isDetected}
      <div class="bg-yellow-900 text-center py-2 text-sm font-bold text-yellow-200 animate-pulse">
        A guard can see you — RUN!
      </div>
    {/if}

    <!-- Game controls -->
    <div class="flex-1 flex flex-col items-center justify-center gap-6 p-6">
      {#if !me?.isEliminated}
        <!-- Catch counter (lives) -->
        <div class="flex gap-2">
          {#each Array.from({ length: 3 }, (_, i) => i) as i}
            <div
              class="w-8 h-8 rounded-full border-2 {i < (dgcMe?.timesCaught ?? 0) ? 'bg-red-500 border-red-500' : 'border-app'}"
            ></div>
          {/each}
        </div>

        <!-- Control mode toggle -->
        <div class="flex gap-2 rounded-xl overflow-hidden border border-app">
          <button
            class="px-4 py-2 text-sm font-bold transition-colors
              {controlMode === 'joystick' ? 'bg-indigo-600 text-app-primary' : 'bg-app-surface-alt text-app-muted'}"
            on:click={() => setControlMode("joystick")}
          >Joystick</button>
          <button
            class="px-4 py-2 text-sm font-bold transition-colors
              {controlMode === 'tilt' ? 'bg-indigo-600 text-app-primary' : 'bg-app-surface-alt text-app-muted'}"
            on:click={() => setControlMode("tilt")}
            disabled={!tiltAllowed}
          >Tilt</button>
        </div>

        {#if controlMode === "joystick"}
          <!-- Virtual joystick -->
          <div class="relative" style="width:150px;height:150px">
            <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
            <div
              bind:this={joystickEl}
              role="group"
              class="absolute inset-0 rounded-full bg-app-surface-alt border-2 border-app"
              on:touchstart|preventDefault={(e) => startJoystick(e)}
              on:mousedown={(e) => startJoystick(e)}
            >
              <!-- Knob -->
              <div
                bind:this={knobEl}
                class="absolute top-1/2 left-1/2 w-16 h-16 -mt-8 -ml-8 rounded-full bg-indigo-500 border-2 border-indigo-300 shadow-lg transition-none pointer-events-none"
                data-testid="joystick-knob"
              ></div>
            </div>
          </div>
        {:else}
          <!-- Tilt indicator -->
          <div class="flex flex-col items-center gap-3">
            <div
              class="w-20 h-20 rounded-full border-4 flex items-center justify-center
                {tiltEnabled ? 'border-indigo-500 bg-indigo-900/30' : 'border-app bg-app-surface'}"
            >
              <span class="text-3xl">{tiltEnabled ? "" : ""}</span>
            </div>
            <p class="text-xs text-app-faint text-center">
              {tiltAllowed
                ? (tiltEnabled ? 'Tilt your phone to move' : 'Starting tilt sensor...')
                : 'Motion was not enabled in the lobby'}
            </p>
            {#if tiltError}
              <p class="text-xs text-red-400 text-center max-w-xs">{tiltError}</p>
            {/if}
          </div>
        {/if}
      {:else}
        <p class="text-app-muted text-center text-lg">You're out — watch the TV!</p>
      {/if}
    </div>
  </div>
{/if}
