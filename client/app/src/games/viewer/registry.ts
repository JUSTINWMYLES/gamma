/**
 * client/app/src/games/viewer/registry.ts
 *
 * Lazy component registry for viewer (TV) game screens (CLI-09). Each TV
 * component is its own chunk, loaded when its game starts, so the TV's main
 * bundle no longer carries all 18 game screens.
 *
 * Add a new entry here when creating a new game TV component — no changes
 * needed in screens/viewer/GameScreen.svelte. Every TV component receives
 * `room` and `state`; some dispatch `musictrackchange`. TV components are
 * display-only and must never call `room.send`.
 */
import type { ComponentType } from "svelte";
import { tryReloadForChunkError } from "../../lib/chunkReload";

export type ViewerGameComponent = ComponentType;
type ViewerGameLoader = () => Promise<ViewerGameComponent>;

const REGISTRY: Record<string, ViewerGameLoader> = {
  "registry-20-odd-one-out":           () => import("./OddOneOutTV.svelte").then((m) => m.default),
  "registry-19-shave-the-yak":         () => import("./ShaveYakTV.svelte").then((m) => m.default),
  "registry-26-audio-overlay":         () => import("./AudioOverlayTV.svelte").then((m) => m.default),
  "registry-25-lowball-marketplace":   () => import("./LowballMarketplaceTV.svelte").then((m) => m.default),
  "registry-17-fire-match-blow-shake": () => import("./FireMatchBlowShakeTV.svelte").then((m) => m.default),
  "registry-07-hot-potato":            () => import("./HotPotatoTV.svelte").then((m) => m.default),
  "registry-03-tap-speed":             () => import("./TapSpeedTV.svelte").then((m) => m.default),
  "registry-41-hot-dog-shop":          () => import("./HotDogShopTV.svelte").then((m) => m.default),
  "registry-06-sound-replication":     () => import("./SoundReplicationTV.svelte").then((m) => m.default),
  "registry-04-escape-maze":           () => import("./EscapeMazeTV.svelte").then((m) => m.default),
  "registry-40-paint-match":           () => import("./PaintMatchTV.svelte").then((m) => m.default),
  "registry-10-grid-tap-colors":       () => import("./GridTapColorsTV.svelte").then((m) => m.default),
  "registry-27-word-build":            () => import("./WordBuildTV.svelte").then((m) => m.default),
  "registry-11-tier-ranking":          () => import("./TierRankingTV.svelte").then((m) => m.default),
  "registry-14-dont-get-caught":       () => import("./DontGetCaughtTV.svelte").then((m) => m.default),
  "registry-43-medical-story":         () => import("./MedicalStoryTV.svelte").then((m) => m.default),
  "registry-28-wanted-ad":             () => import("./WantedAdTV.svelte").then((m) => m.default),
  "registry-44-western-standoff":      () => import("./WesternStandoffTV.svelte").then((m) => m.default),
  "registry-45-news-broadcast":        () => import("./NewsBroadcastTV.svelte").then((m) => m.default),
  "registry-35-bird-flight":           () => import("./BirdFlightTV.svelte").then((m) => m.default),
  "registry-46-street-match":          () => import("./StreetMatchTV.svelte").then((m) => m.default),
  "registry-47-dream-pitch":           () => import("./DreamPitchTV.svelte").then((m) => m.default),
};

export function getViewerGameLoader(gameId: string): ViewerGameLoader | null {
  return REGISTRY[gameId] ?? null;
}

export function hasViewerGameComponent(gameId: string): boolean {
  return gameId in REGISTRY;
}

/** Warm the chunk for the selected game while the lobby/instructions show. */
export function prefetchViewerGame(gameId: string): void {
  void REGISTRY[gameId]?.().catch(() => {
    void tryReloadForChunkError({ mode: "stale-only" });
  });
}
