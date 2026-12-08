<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import CampfireCanvas from "../shared/CampfireCanvas.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import { fitCampfires, CAMPFIRE_GAP_X, CAMPFIRE_GAP_Y } from "./campfireLayout";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  type FireStage = "strike" | "blow" | "shake" | "extinguish";
  type GamePhase = "waiting" | "active" | "round_end";

  let phase: GamePhase = "waiting";
  let totalStages = 4;

  // Timer
  let timeLeft = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let endAt = 0;

  // Per-player states from server updates.
  interface PlayerDisplay {
    playerId: string;
    playerName: string;
    stageIndex: number;
    stage: FireStage | null;
    current: number;
    target: number;
    totalContribution: number;
    finished: boolean;
  }
  let players: PlayerDisplay[] = [];
  const playersById = new Map<string, PlayerDisplay>();

  // Round-end results.
  interface RoundResult {
    playerId: string;
    playerName: string;
    finished: boolean;
    stagesCompleted: number;
    totalContribution: number;
  }
  let roundResults: RoundResult[] = [];
  let allFinished = false;

  // Per-player campfire intensity calculation
  const STAGE_INTENSITY: Record<FireStage, [number, number]> = {
    strike:     [0.0,  0.25],
    blow:       [0.25, 0.60],
    shake:      [0.60, 1.0],
    extinguish: [1.0,  0.0],
  };

  /** Compute fire intensity for a single player. */
  function playerIntensity(p: PlayerDisplay): number {
    if (p.finished) return 0;
    if (!p.stage) return 0;
    const [from, to] = STAGE_INTENSITY[p.stage] ?? [0, 0];
    const pct = p.target > 0 ? Math.min(1, p.current / p.target) : 0;
    return from + (to - from) * pct;
  }

  // A TV can't scroll, so the fires are sized to the space the grid actually
  // has (up to 16 players). Fixed sizes per player count overflowed: with 4
  // players the second row ran off the bottom of a 720p screen.
  let gridW = 0;
  let gridH = 0;
  $: layout = fitCampfires(players.length, gridW, gridH);
  $: campfireSize = layout.size;

  const STAGE_LABELS: Record<FireStage, string> = {
    strike: "Strike",
    blow: "Blow",
    shake: "Shake",
    extinguish: "Extinguish",
  };

  const STAGE_EMOJIS: Record<FireStage, string> = {
    strike: "🔥",
    blow: "💨",
    shake: "📳",
    extinguish: "🧯",
  };

  function startTimer(totalDurationMs: number, serverTimestamp: number) {
    endAt = serverTimestamp + totalDurationMs;
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      timeLeft = Math.max(0, (endAt - Date.now()) / 1000);
    }, 100);
  }

  function clearTimerInterval() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function resetPlayers(nextPlayers: {
    playerId: string;
    playerName: string;
    stageIndex: number;
    stage: string | null;
    current: number;
    target: number;
    totalContribution?: number;
    finished: boolean;
  }[]) {
    playersById.clear();
    players = nextPlayers.map((p) => {
      const player: PlayerDisplay = {
        playerId: p.playerId,
        playerName: p.playerName,
        stageIndex: p.stageIndex,
        stage: p.stage as FireStage | null,
        current: p.current,
        target: p.target,
        totalContribution: p.totalContribution ?? 0,
        finished: p.finished,
      };
      playersById.set(player.playerId, player);
      return player;
    });
  }

  function applyPlayerUpdate(nextPlayers: {
    playerId: string;
    playerName: string;
    stageIndex: number;
    stage: string | null;
    current: number;
    target: number;
    totalContribution: number;
    finished: boolean;
  }[]) {
    const seenIds = new Set<string>();
    const canReusePlayerOrder =
      players.length === nextPlayers.length &&
      players.every((player, index) => player.playerId === nextPlayers[index]?.playerId);

    if (canReusePlayerOrder) {
      for (let i = 0; i < nextPlayers.length; i++) {
        const next = nextPlayers[i];
        seenIds.add(next.playerId);
        const player = players[i];
        playersById.set(next.playerId, player);
        player.playerName = next.playerName;
        player.stageIndex = next.stageIndex;
        player.stage = next.stage as FireStage | null;
        player.current = next.current;
        player.target = next.target;
        player.totalContribution = next.totalContribution;
        player.finished = next.finished;
      }

      for (const id of [...playersById.keys()]) {
        if (!seenIds.has(id)) {
          playersById.delete(id);
        }
      }

      players = players;
      return;
    }

    const nextList: PlayerDisplay[] = new Array(nextPlayers.length);

    for (let i = 0; i < nextPlayers.length; i++) {
      const next = nextPlayers[i];
      seenIds.add(next.playerId);
      let player = playersById.get(next.playerId);

      if (!player) {
        player = {
          playerId: next.playerId,
          playerName: next.playerName,
          stageIndex: next.stageIndex,
          stage: next.stage as FireStage | null,
          current: next.current,
          target: next.target,
          totalContribution: next.totalContribution,
          finished: next.finished,
        };
        playersById.set(next.playerId, player);
      } else {
        player.playerName = next.playerName;
        player.stageIndex = next.stageIndex;
        player.stage = next.stage as FireStage | null;
        player.current = next.current;
        player.target = next.target;
        player.totalContribution = next.totalContribution;
        player.finished = next.finished;
      }

      nextList[i] = player;
    }

    for (const id of [...playersById.keys()]) {
      if (!seenIds.has(id)) {
        playersById.delete(id);
      }
    }

    players = nextList;
  }

  const stageNames: FireStage[] = ["strike", "blow", "shake", "extinguish"];

  onMount(() => {
    // GX-02: display-only — a TV that remounted mid-round is re-synced by the
    // server pushing `fire_round_start` (never call room.send from a TV).

    unsubs.push(room.onMessage("fire_round_start", (d: {
      totalStages: number;
      totalDurationMs: number;
      serverTimestamp: number;
      players: { playerId: string; playerName: string; stageIndex: number; stage: string; current: number; target: number; finished: boolean }[];
    }) => {
      phase = "active";
      totalStages = d.totalStages;
      roundResults = [];
      allFinished = false;

      resetPlayers(d.players);

      startTimer(d.totalDurationMs, d.serverTimestamp);
    }));

    unsubs.push(room.onMessage("fire_update", (d: {
      timeLeftMs: number;
      players: { playerId: string; playerName: string; stageIndex: number; stage: string | null; current: number; target: number; totalContribution: number; finished: boolean }[];
    }) => {
      timeLeft = Math.max(0, d.timeLeftMs / 1000);
      applyPlayerUpdate(d.players);
    }));

    unsubs.push(room.onMessage("fire_round_end", (d: {
      allFinished: boolean;
      playerResults: { playerId: string; playerName: string; finished: boolean; stagesCompleted: number; totalContribution: number }[];
    }) => {
      phase = "round_end";
      allFinished = d.allFinished;
      roundResults = d.playerResults.sort((a, b) => {
        if (a.finished !== b.finished) return a.finished ? -1 : 1;
        return b.stagesCompleted - a.stagesCompleted || b.totalContribution - a.totalContribution;
      });
      clearTimerInterval();
    }));
  });

  onDestroy(() => {
    clearTimerInterval();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="flex-1 min-h-0 flex flex-col items-center justify-center px-6 py-4 gap-3" style="--game-accent: #fb923c; --game-accent-strong: #f97316;">
  <h1 class="text-3xl font-black text-orange-400">Camp Fire</h1>

  {#if phase === "active"}
    <!-- Timer -->
    <p class="text-6xl leading-none font-mono font-black {timeLeft < 10 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
      {Math.ceil(timeLeft)}
    </p>

    <!-- Individual campfires for each player -->
    <div class="flex-1 min-h-0 w-full" bind:clientWidth={gridW} bind:clientHeight={gridH}>
      <div
        class="grid h-full content-center justify-center"
        style="grid-template-columns: repeat({layout.cols}, {campfireSize}px); column-gap: {CAMPFIRE_GAP_X}px; row-gap: {CAMPFIRE_GAP_Y}px;"
      >
        {#each players as p (p.playerId)}
        <div class="flex min-w-0 flex-col items-center gap-1.5 {p.finished ? 'opacity-60' : ''}">
          <!-- Player campfire -->
          <CampfireCanvas bleed intensity={playerIntensity(p)} width={campfireSize} height={Math.round(campfireSize * 1.15)} />

          <!-- Player name + status -->
          <div class="text-center">
            <p class="font-bold text-app-primary text-sm truncate" style="max-width: {campfireSize + CAMPFIRE_GAP_X}px">{p.playerName}</p>
            {#if p.finished}
              <p class="text-green-400 text-xs font-bold uppercase">Done!</p>
            {:else if p.stage}
              <p class="text-orange-300 text-xs">
                {STAGE_EMOJIS[p.stage]} {STAGE_LABELS[p.stage]}
              </p>
            {/if}
          </div>

          <!-- Stage dots -->
          <div class="flex items-center gap-1">
            {#each Array.from(stageNames.keys()) as i}
              <div class="w-2.5 h-2.5 rounded-full transition-all
                {i < p.stageIndex ? 'bg-green-400' :
                 i === p.stageIndex && !p.finished ? 'bg-orange-400 animate-pulse' :
                 p.finished ? 'bg-green-400' : 'bg-app-surface-dim'}"></div>
              {#if i < stageNames.length - 1}
                <div class="w-2 h-px {i < p.stageIndex ? 'bg-green-400' : 'bg-app-surface-dim'}"></div>
              {/if}
            {/each}
          </div>

          <!-- Progress bar -->
          {#if !p.finished && p.target > 0}
            {@const pct = Math.min(100, (p.current / p.target) * 100)}
            <div class="w-full max-w-[180px] h-2 bg-app-surface-dim rounded-full overflow-hidden">
              <div
                class="h-full transition-all duration-150 rounded-full bg-gradient-to-r from-orange-500 to-yellow-400"
                style="width:{pct}%"
              ></div>
            </div>
          {:else if p.finished}
            <div class="w-full max-w-[180px] h-2 bg-green-500/30 rounded-full overflow-hidden">
              <div class="h-full bg-green-400 rounded-full" style="width:100%"></div>
            </div>
          {/if}

          <p class="text-[10px] text-app-faint">Effort: {p.totalContribution}</p>
        </div>
      {/each}
      </div>
    </div>

  {:else if phase === "round_end"}
    <!-- Round results -->
    <div class="flex items-center gap-10 w-full max-w-5xl">
      <div class="flex-shrink-0">
        <CampfireCanvas intensity={allFinished ? 0 : 0.3} width={roundResults.length > 8 ? 200 : 260} height={roundResults.length > 8 ? 230 : 300} />
      </div>

      <div class="flex-1 space-y-4">
        <h2 class="text-3xl font-black {allFinished ? 'text-green-400' : 'text-red-400'} text-center">
          {allFinished ? 'Everyone finished!' : "Time's up!"}
        </h2>

        <div class="bg-app-surface-alt border border-app rounded-xl p-5">
          <p class="text-xs uppercase tracking-widest text-app-muted mb-3">Results</p>
          <div class="grid gap-x-8 {roundResults.length > 8 ? 'grid-cols-2 gap-y-2' : 'gap-y-3'}">
          {#each roundResults as r, rank (r.playerId)}
            {@const player = state.players.get(r.playerId)}
            <div class="flex items-center gap-3">
              <span class="w-6 text-right font-mono text-app-faint text-sm">{rank + 1}.</span>
              {#if player}<PlayerIcon player={player} size={22} />{/if}
              <span class="flex-1 font-semibold {r.finished ? 'text-green-300' : 'text-app-secondary'} truncate">{r.playerName}</span>
              <span class="text-xs text-app-muted">{r.stagesCompleted}/{totalStages} stages</span>
              {#if r.finished}
                <span class="text-green-400 text-xs font-bold">DONE</span>
              {/if}
            </div>
          {/each}
          </div>
        </div>
      </div>
    </div>

  {:else}
    <p class="text-2xl text-app-muted">Get ready...</p>
    <CampfireCanvas intensity={0} width={280} height={320} />
  {/if}
</div>
