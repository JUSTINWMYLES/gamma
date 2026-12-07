/**
 * client/app/src/lib/gameCardThemes.ts
 *
 * Visual theme per game for the lobby card grid and the game detail view
 * (CLI-29: previously duplicated as CARD_THEMES / DETAIL_THEMES, and only 10
 * of the 18 games had one).
 */
export interface GameCardTheme {
  /** Art background (CSS background value). */
  bg: string;
  glow: string;
  footerBg: string;
  border: string;
  /** Accent used for the title, art strokes and the detail view. */
  accent: string;
  meta: string;
}

function theme(accent: string, bg: string, footerBg: string, rgb: string): GameCardTheme {
  return {
    bg,
    glow: `rgba(${rgb},0.38)`,
    footerBg,
    border: `rgba(${rgb},0.24)`,
    accent,
    meta: `rgba(${rgb},0.72)`,
  };
}

const THEMES: Record<string, GameCardTheme> = {
  "registry-03-tap-speed":             theme("#ff6a2b", "radial-gradient(ellipse at 50% 100%, #3d0e00, #0d0200)", "#120400", "255,110,50"),
  "registry-04-escape-maze":           theme("#70e870", "radial-gradient(ellipse at 50% 60%, #0a200a, #040a03)", "#060f05", "100,220,100"),
  "registry-06-sound-replication":     theme("#d080ff", "radial-gradient(ellipse at 50% 50%, #1a0030, #06000e)", "#0b0016", "190,110,255"),
  "registry-07-hot-potato":            theme("#ff9050", "radial-gradient(ellipse at 50% 80%, #3d0a00, #0d0302)", "#1a0500", "255,140,80"),
  "registry-10-grid-tap-colors":       theme("#5ad1ff", "conic-gradient(from 210deg at 50% 60%, #001a2a, #1a0030, #2a1400, #001a2a)", "#03101a", "90,200,255"),
  "registry-11-tier-ranking":          theme("#ffd166", "linear-gradient(180deg, #2a1d00 0%, #160b1f 100%)", "#130d02", "255,200,100"),
  "registry-14-dont-get-caught":       theme("#d4d4d8", "radial-gradient(ellipse at 50% 30%, #18181b, #050505)", "#0a0a0b", "200,200,210"),
  "registry-17-fire-match-blow-shake": theme("#f0c040", "linear-gradient(180deg, #1e1500, #0e0a00)", "#1a1200", "220,180,80"),
  "registry-19-shave-the-yak":         theme("#40f0a0", "radial-gradient(ellipse at 50% 80%, #001e10, #000a06)", "#000f08", "60,220,140"),
  "registry-20-odd-one-out":           theme("#f060a0", "radial-gradient(ellipse at 50% 50%, #200010, #08000a)", "#0e0008", "240,90,150"),
  "registry-25-lowball-marketplace":   theme("#7ee07e", "linear-gradient(180deg, #0c1f0c, #050d05)", "#071207", "120,220,120"),
  "registry-26-audio-overlay":         theme("#80a8ff", "radial-gradient(ellipse at 50% 40%, #0a1230, #020408)", "#03060f", "110,150,255"),
  "registry-27-word-build":            theme("#ffb347", "linear-gradient(160deg, #2a1600, #120a00)", "#140b00", "255,170,70"),
  "registry-28-wanted-ad":             theme("#e8c07a", "linear-gradient(180deg, #2b1d0e, #140c05)", "#160e06", "230,190,120"),
  "registry-40-paint-match":           theme("#ff7ad9", "conic-gradient(from 90deg at 50% 50%, #2a0018, #001a2a, #1a2a00, #2a0018)", "#13000c", "255,120,210"),
  "registry-43-medical-story":         theme("#5eead4", "radial-gradient(ellipse at 50% 40%, #002a26, #00100e)", "#001412", "94,234,212"),
  "registry-44-western-standoff":      theme("#f59e0b", "linear-gradient(180deg, #3b1d06 0%, #1a0d03 100%)", "#1a0d03", "245,160,40"),
  "registry-45-news-broadcast":        theme("#f87171", "linear-gradient(180deg, #2a0606 0%, #0a0a1a 100%)", "#12060a", "250,120,120"),
};

const FALLBACK = theme("#a5a1c8", "radial-gradient(ellipse at 50% 40%, #1e1c2b, #0c0b14)", "#110f1a", "170,160,220");

export function getGameCardTheme(gameId: string): GameCardTheme {
  return THEMES[gameId] ?? FALLBACK;
}
