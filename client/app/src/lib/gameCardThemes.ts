/**
 * client/app/src/lib/gameCardThemes.ts
 *
 * Visual theme per game for the lobby card grid, the game detail view and the
 * TV lobby (CLI-29: previously duplicated as CARD_THEMES / DETAIL_THEMES, and
 * only 10 of the 18 games had one).
 *
 * 2026-12 refresh: every game has two art backdrops — a deep jewel-tone one
 * for dark mode (`bg`) and a brighter, saturated one for light mode
 * (`bgLight`). Both are a two-colour gradient + a soft glow + a fine dot
 * texture. The art in `GameCardArt.svelte` is checked against both.
 * Consumers set them as `--art-bg` / `--art-bg-light` and switch on `.light`.
 */
export interface GameCardTheme {
  /** Dark-mode art background (CSS background value). */
  bg: string;
  /** Light-mode art background (CSS background value). */
  bgLight: string;
  glow: string;
  /** Dark-mode card footer (light mode uses the surface colour). */
  footerBg: string;
  border: string;
  /** Accent used for the title, art strokes and the detail view. */
  accent: string;
  meta: string;
}

interface Palette {
  accent: string;
  /** Dark-mode gradient, from → to. */
  dark: [string, string];
  /** Light-mode gradient, from → to. */
  light: [string, string];
  /** Gradient angle in degrees (180 = top → bottom, for sky scenes). */
  angle?: number;
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Mix a colour towards black (f = how much of the colour to keep). */
function shade(hex: string, f: number): string {
  return `#${rgb(hex).map((c) => Math.round(c * f).toString(16).padStart(2, "0")).join("")}`;
}

function rgba(hex: string, a: number): string {
  return `rgba(${rgb(hex).join(",")},${a})`;
}

const DOTS_DARK = "radial-gradient(rgba(255,255,255,0.07) 1px, transparent 1.4px) 0 0 / 11px 11px";
const DOTS_LIGHT = "radial-gradient(rgba(255,255,255,0.24) 1px, transparent 1.4px) 0 0 / 11px 11px";

function theme({ accent, dark, light, angle = 135 }: Palette): GameCardTheme {
  return {
    bg: [
      DOTS_DARK,
      `radial-gradient(ellipse 85% 75% at 50% 105%, ${rgba(accent, 0.42)}, transparent 70%)`,
      `linear-gradient(${angle}deg, ${dark[0]}, ${dark[1]})`,
    ].join(", "),
    bgLight: [
      DOTS_LIGHT,
      "radial-gradient(ellipse 90% 80% at 25% 0%, rgba(255,255,255,0.38), transparent 62%)",
      `linear-gradient(${angle}deg, ${light[0]}, ${light[1]})`,
    ].join(", "),
    glow: rgba(accent, 0.4),
    footerBg: shade(dark[1], 0.42),
    border: rgba(accent, 0.28),
    accent,
    meta: rgba(accent, 0.78),
  };
}

const THEMES: Record<string, GameCardTheme> = {
  "registry-03-tap-speed":             theme({ accent: "#ff7a3d", dark: ["#7a1530", "#2b0b5a"], light: ["#ff9f43", "#ff5f6d"] }),
  "registry-04-escape-maze":           theme({ accent: "#70e870", dark: ["#0f4a2c", "#0a2e3f"], light: ["#34d399", "#22b8cf"] }),
  "registry-06-sound-replication":     theme({ accent: "#d080ff", dark: ["#3b1170", "#14104a"], light: ["#9b5cff", "#5b6cff"] }),
  "registry-07-hot-potato":            theme({ accent: "#ff9050", dark: ["#8a1d24", "#3d0c4e"], light: ["#ffb347", "#ff6a5c"] }),
  "registry-10-grid-tap-colors":       theme({ accent: "#5ad1ff", dark: ["#0c3560", "#221466"], light: ["#38bdf8", "#6366f1"] }),
  "registry-11-tier-ranking":          theme({ accent: "#ffd166", dark: ["#0e3a5a", "#2a1460"], light: ["#4fb3ff", "#8b6bff"] }),
  "registry-14-dont-get-caught":       theme({ accent: "#a5b4fc", dark: ["#24205a", "#0e0d24"], light: ["#8b8ff8", "#5b4fcf"] }),
  "registry-17-fire-match-blow-shake": theme({ accent: "#ffc94a", dark: ["#1b1d5c", "#4a1d0c"], light: ["#6e6af0", "#ff9a62"], angle: 180 }),
  "registry-19-shave-the-yak":         theme({ accent: "#40f0a0", dark: ["#123d5c", "#0f4a2e"], light: ["#7cc8ff", "#5edc8c"], angle: 180 }),
  "registry-20-odd-one-out":           theme({ accent: "#ff6bb0", dark: ["#4a1150", "#1d1060"], light: ["#e8579f", "#8b5cf6"] }),
  "registry-25-lowball-marketplace":   theme({ accent: "#7ee07e", dark: ["#0f4a2a", "#0c3348"], light: ["#4ade80", "#2bb5a0"] }),
  "registry-26-audio-overlay":         theme({ accent: "#80a8ff", dark: ["#15276b", "#3a1360"], light: ["#5b8cff", "#a66bff"] }),
  "registry-27-word-build":            theme({ accent: "#ffb347", dark: ["#23206b", "#4a1255"], light: ["#7c83ff", "#c26bff"] }),
  "registry-28-wanted-ad":             theme({ accent: "#f0c27a", dark: ["#4a1f4d", "#8a3a12"], light: ["#ff9e6b", "#e8a24a"], angle: 180 }),
  "registry-40-paint-match":           theme({ accent: "#ff7ad9", dark: ["#551456", "#12306a"], light: ["#ff7ac6", "#6f9dff"] }),
  "registry-43-medical-story":         theme({ accent: "#5eead4", dark: ["#0b4a4a", "#0f2556"], light: ["#2dd4bf", "#3b82f6"] }),
  "registry-44-western-standoff":      theme({ accent: "#f59e0b", dark: ["#3a1452", "#8a3412"], light: ["#a77bf3", "#ff8a65"], angle: 180 }),
  "registry-45-news-broadcast":        theme({ accent: "#f87171", dark: ["#4a1020", "#13205a"], light: ["#ff6b81", "#5b7cfa"] }),
  "registry-41-hot-dog-shop":          theme({ accent: "#ffd23f", dark: ["#0d4650", "#5a1222"], light: ["#2bbfc4", "#ff7a59"] }),
  "registry-35-bird-flight":           theme({ accent: "#ffc94a", dark: ["#0b3a6a", "#0f4a3a"], light: ["#5ab8ff", "#6fd68a"], angle: 180 }),
  "registry-46-street-match":          theme({ accent: "#2dd4bf", dark: ["#0b3b54", "#0f4c45"], light: ["#22d3ee", "#10b981"] }),
  "registry-47-dream-pitch":           theme({ accent: "#fb7185", dark: ["#4a1030", "#1e1b4b"], light: ["#fb7185", "#f59e0b"] }),
};

const FALLBACK = theme({ accent: "#a5a1c8", dark: ["#2a2550", "#141228"], light: ["#8b86d8", "#5f58b8"] });

export function getGameCardTheme(gameId: string): GameCardTheme {
  return THEMES[gameId] ?? FALLBACK;
}
