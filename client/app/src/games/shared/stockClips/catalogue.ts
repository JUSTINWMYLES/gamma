/**
 * stockClips/catalogue.ts — the built-in "stock clips": short, silent,
 * looping cartoon scenes drawn in SVG (no image files), used where a game
 * would otherwise show a GIF. Render one with
 *
 *   <StockClip id="stock:villain-cackle" playing restartKey={n} />
 *
 * Every scene loops on a fixed beat (`loopMs`): changing `restartKey`
 * restarts it from its first frame, which is how Audio Overlay lines a dub up
 * with the action. Pure data, no Svelte — the server's parity test imports it
 * (`server/tests/audio-overlay.test.ts`, against
 * `server/src/games/registry-26-audio-overlay/stockClips.ts`).
 */

export type StockClipCategory =
  | "evil_laughs"
  | "animals"
  | "vehicles"
  | "yells"
  | "dance"
  | "sports";

/** Which scene file draws the clip (see `scenes/`). */
export type StockClipScene = "evil" | "animal" | "vehicle" | "yell" | "dance" | "sport";

export interface StockClipEntry {
  label: string;
  category: StockClipCategory;
  scene: StockClipScene;
  /** Name of the variant inside the scene file. */
  variant: string;
  /** One loop of the animation (ms); every part of the scene shares it. */
  loopMs: number;
  /** Backdrop colour shown around the scene when it is letterboxed. */
  backdrop: string;
}

export const STOCK_CLIP_PREFIX = "stock:";

export const STOCK_CLIP_CATALOGUE: Readonly<Record<string, StockClipEntry>> = {
  "stock:villain-cackle": { label: "Villain cackles in the storm", category: "evil_laughs", scene: "evil", variant: "villain", loopMs: 4000, backdrop: "#1b1036" },
  "stock:mad-scientist": { label: "Mad scientist: it's alive!", category: "evil_laughs", scene: "evil", variant: "scientist", loopMs: 4000, backdrop: "#0f2a2e" },
  "stock:evil-cat": { label: "Cat knocks the glass off the table", category: "evil_laughs", scene: "evil", variant: "cat", loopMs: 4500, backdrop: "#f6d9a8" },

  "stock:screaming-goat": { label: "Goat screams from a rock", category: "animals", scene: "animal", variant: "goat", loopMs: 3000, backdrop: "#8fd3ff" },
  "stock:cucumber-cat": { label: "Cat meets a cucumber", category: "animals", scene: "animal", variant: "cucumber", loopMs: 4000, backdrop: "#ffe3c2" },
  "stock:sneezing-panda": { label: "Baby panda sneezes", category: "animals", scene: "animal", variant: "panda", loopMs: 4500, backdrop: "#bfe8b5" },

  "stock:race-car": { label: "Race car zooms past", category: "vehicles", scene: "vehicle", variant: "race", loopMs: 3000, backdrop: "#7cc8ff" },
  "stock:clown-car": { label: "Way too many clowns in one car", category: "vehicles", scene: "vehicle", variant: "clown", loopMs: 5000, backdrop: "#ffd6e8" },
  "stock:rocket-launch": { label: "Rocket lift-off", category: "vehicles", scene: "vehicle", variant: "rocket", loopMs: 4500, backdrop: "#14183d" },

  "stock:jump-scare": { label: "Ghost jumps out of a book", category: "yells", scene: "yell", variant: "ghost", loopMs: 4000, backdrop: "#2a1d3f" },
  "stock:toe-stub": { label: "Stubbed toe on the coffee table", category: "yells", scene: "yell", variant: "toe", loopMs: 4000, backdrop: "#f3e2c7" },
  "stock:spider-drop": { label: "Spider drops in", category: "yells", scene: "yell", variant: "spider", loopMs: 4000, backdrop: "#d7f0e6" },

  "stock:disco-robot": { label: "Robot hits the disco", category: "dance", scene: "dance", variant: "robot", loopMs: 2000, backdrop: "#1a0f33" },
  "stock:penguin-conga": { label: "Penguin conga line", category: "dance", scene: "dance", variant: "penguins", loopMs: 4000, backdrop: "#cdeeff" },
  "stock:dance-frog": { label: "Frog drops the beat", category: "dance", scene: "dance", variant: "frog", loopMs: 2000, backdrop: "#0e4d4a" },

  "stock:slam-dunk": { label: "Slam dunk shakes the hoop", category: "sports", scene: "sport", variant: "dunk", loopMs: 3500, backdrop: "#f2b770" },
  "stock:penalty-miss": { label: "Penalty sails over the bar", category: "sports", scene: "sport", variant: "penalty", loopMs: 4000, backdrop: "#87d36b" },
  "stock:bowling-strike": { label: "Bowling strike!", category: "sports", scene: "sport", variant: "bowling", loopMs: 4000, backdrop: "#3b2a5e" },
};

/** True for the id of a clip in the catalogue. */
export function isStockClipId(value: unknown): value is string {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(STOCK_CLIP_CATALOGUE, value);
}

/** Looks like a stock clip id (even one this build doesn't know). */
export function looksLikeStockClip(value: unknown): boolean {
  return typeof value === "string" && value.startsWith(STOCK_CLIP_PREFIX);
}

export function stockClipEntry(id: string): StockClipEntry | undefined {
  return isStockClipId(id) ? STOCK_CLIP_CATALOGUE[id] : undefined;
}
