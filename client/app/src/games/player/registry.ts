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
import type { ComponentType } from "svelte";
import { tryReloadForChunkError } from "../../lib/chunkReload";

/**
 * Every player game component is mounted with `room`, `state`, `me` (and
 * some also take `myId`). Components declare only the props they use, so the
 * loader type stays the generic component constructor (CLI-12: the previous
 * exact-props type failed svelte-check for half the games).
 */
export type GameComponent = ComponentType;

type GameLoader = () => Promise<GameComponent>;

const REGISTRY: Record<string, GameLoader> = {
  "registry-19-shave-the-yak":         () => import("./ShaveYak.svelte").then((m) => m.default),
  "registry-20-odd-one-out":           () => import("./OddOneOut.svelte").then((m) => m.default),
  "registry-26-audio-overlay":         () => import("./AudioOverlay.svelte").then((m) => m.default),
  "registry-25-lowball-marketplace":   () => import("./LowballMarketplace.svelte").then((m) => m.default),
  "registry-17-fire-match-blow-shake": () => import("./FireMatchBlowShake.svelte").then((m) => m.default),
  "registry-07-hot-potato":            () => import("./HotPotato.svelte").then((m) => m.default),
  "registry-03-tap-speed":             () => import("./TapSpeed.svelte").then((m) => m.default),
  "registry-41-hot-dog-shop":          () => import("./HotDogShop.svelte").then((m) => m.default),
  "registry-06-sound-replication":     () => import("./SoundReplication.svelte").then((m) => m.default),
  "registry-04-escape-maze":           () => import("./EscapeMaze.svelte").then((m) => m.default),
  "registry-40-paint-match":           () => import("./PaintMatch.svelte").then((m) => m.default),
  "registry-10-grid-tap-colors":       () => import("./GridTapColors.svelte").then((m) => m.default),
  "registry-27-word-build":            () => import("./WordBuild.svelte").then((m) => m.default),
  "registry-11-tier-ranking":          () => import("./TierRanking.svelte").then((m) => m.default),
  "registry-14-dont-get-caught":       () => import("./DontGetCaught.svelte").then((m) => m.default),
  "registry-43-medical-story":         () => import("./MedicalStory.svelte").then((m) => m.default),
  "registry-28-wanted-ad":             () => import("./WantedAd.svelte").then((m) => m.default),
  "registry-44-western-standoff":      () => import("./WesternStandoff.svelte").then((m) => m.default),
  "registry-45-news-broadcast":        () => import("./NewsBroadcast.svelte").then((m) => m.default),
  "registry-35-bird-flight":           () => import("./BirdFlight.svelte").then((m) => m.default),
  "registry-46-street-match":          () => import("./StreetMatch.svelte").then((m) => m.default),
  "registry-47-dream-pitch":           () => import("./DreamPitch.svelte").then((m) => m.default),
};

export function getPlayerGameLoader(gameId: string): GameLoader | null {
  return REGISTRY[gameId] ?? null;
}

export function hasPlayerGameComponent(gameId: string): boolean {
  return gameId in REGISTRY;
}

/**
 * CLI-08: warm the selected game's chunk during the lobby/instructions so the
 * phone doesn't sit on a loading screen when the round starts.
 */
export function prefetchPlayerGame(gameId: string): void {
  void REGISTRY[gameId]?.().catch(() => {
    void tryReloadForChunkError({ mode: "stale-only" });
  });
}
