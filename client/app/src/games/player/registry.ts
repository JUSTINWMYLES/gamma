/**
 * client/app/src/games/player/registry.ts
 *
 * Component registry for player (phone) game screens.
 * Replaces the if/else chain in GameScreen.svelte (M2).
 *
 * Add a new entry here when creating a new game component — no changes
 * needed in GameScreen.svelte.
 *
 * 2.12: each component is loaded on demand via `import()`, so a phone only
 * downloads the game component it actually plays — and the ~1.2 MB three.js
 * chunk only loads when Shave-the-Yak is selected (the other three.js users
 * on the viewer side are lazy-loaded individually).
 */
import type { SvelteComponent } from "svelte";
import type { Room } from "colyseus.js";
import type { RoomState, PlayerState } from "../../../../shared/types";

interface GameComponentProps {
  room: Room;
  state: RoomState;
  me: PlayerState | undefined;
}

export type GameComponent = typeof SvelteComponent<GameComponentProps>;

type GameLoader = () => Promise<GameComponent>;

const REGISTRY: Record<string, GameLoader> = {
  "registry-19-shave-the-yak":         () => import("./ShaveYak.svelte").then((m) => m.default),
  "registry-20-odd-one-out":           () => import("./OddOneOut.svelte").then((m) => m.default),
  "registry-26-audio-overlay":         () => import("./AudioOverlay.svelte").then((m) => m.default),
  "registry-25-lowball-marketplace":   () => import("./LowballMarketplace.svelte").then((m) => m.default),
  "registry-17-fire-match-blow-shake": () => import("./FireMatchBlowShake.svelte").then((m) => m.default),
  "registry-07-hot-potato":            () => import("./HotPotato.svelte").then((m) => m.default),
  "registry-03-tap-speed":             () => import("./TapSpeed.svelte").then((m) => m.default),
  "registry-06-sound-replication":     () => import("./SoundReplication.svelte").then((m) => m.default),
  "registry-04-escape-maze":           () => import("./EscapeMaze.svelte").then((m) => m.default),
  "registry-40-paint-match":           () => import("./PaintMatch.svelte").then((m) => m.default),
  "registry-10-grid-tap-colors":       () => import("./GridTapColors.svelte").then((m) => m.default),
  "registry-27-word-build":            () => import("./WordBuild.svelte").then((m) => m.default),
  "registry-11-tier-ranking":          () => import("./TierRanking.svelte").then((m) => m.default),
  "registry-43-medical-story":         () => import("./MedicalStory.svelte").then((m) => m.default),
  "registry-28-wanted-ad":             () => import("./WantedAd.svelte").then((m) => m.default),
  "registry-44-western-standoff":      () => import("./WesternStandoff.svelte").then((m) => m.default),
  "registry-45-news-broadcast":        () => import("./NewsBroadcast.svelte").then((m) => m.default),
};

export function getPlayerGameLoader(gameId: string): GameLoader | null {
  return REGISTRY[gameId] ?? null;
}

export function hasPlayerGameComponent(gameId: string): boolean {
  return gameId in REGISTRY;
}
