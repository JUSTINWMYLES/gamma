#!/usr/bin/env node
/**
 * Regenerate every native icon + splash image from mobile/resources/icon-layers.mjs.
 *
 *   node mobile/scripts/generate-assets.mjs
 *
 * Renders SVG with Playwright's Chromium (a root devDependency), so the art is
 * reproducible and reviewable as code instead of hand-exported PNGs. Outputs:
 *
 *   iOS      AppIcon 1024×1024 (opaque RGB — App Store rejects alpha),
 *            LaunchScreen splash 2732×2732 ×3 (icon centred on brand dark).
 *   Android  legacy + round launcher icons (API 24–25), adaptive icon
 *            foreground / background / monochrome (themed icons, Android 13+),
 *            Android 12+ splash icon, and the pre-12 splash bitmaps.
 *
 * Re-run after editing icon-layers.mjs, then commit the PNGs.
 */
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backgroundSvg, glyphSvg, svg } from "../resources/icon-layers.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const MOBILE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RES = resolve(MOBILE, "android/app/src/main/res");
const IOS_ASSETS = resolve(MOBILE, "ios/App/App/Assets.xcassets");

/** Brand dark (matches --bg-base in client/app/src/global.css). */
const BRAND_DARK = "#0c0b14";

const fullIcon = svg(backgroundSvg() + glyphSvg());

/** Android mipmap densities: launcher size (48dp) and adaptive layer size (108dp). */
const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

/**
 * Adaptive-icon layers are 108dp; only the centre 66dp circle is guaranteed
 * visible, so the mark is scaled down to sit inside it.
 */
const ADAPTIVE_SCALE = 0.7;

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });

/**
 * Render `html` (sized to fill a w×h viewport) to `out`. Transparent renders
 * keep alpha (RGBA); opaque ones come out as plain RGB.
 */
async function render(out, w, h, html, { transparent = false } = {}) {
  mkdirSync(dirname(out), { recursive: true });
  await page.setViewportSize({ width: w, height: h });
  await page.setContent(
    `<!doctype html><html><head><style>
      html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden;background:${transparent ? "transparent" : BRAND_DARK}}
      .fill{width:100%;height:100%;display:grid;place-items:center}
      .fill>svg{display:block}
    </style></head><body>${html}</body></html>`,
  );
  await page.screenshot({ path: out, omitBackground: transparent });
  console.log("wrote", out.replace(MOBILE + "/", "mobile/"), `${w}×${h}`);
}

/** An <svg> sized to `px`, optionally clipped to a rounded square / circle. */
function sized(markup, px, { radius = 0 } = {}) {
  const s = markup.replace('width="1024" height="1024"', `width="${px}" height="${px}"`);
  return radius
    ? `<div style="width:${px}px;height:${px}px;border-radius:${radius}px;overflow:hidden">${s}</div>`
    : s;
}

// ── iOS ─────────────────────────────────────────────────────────────────────
await render(resolve(IOS_ASSETS, "AppIcon.appiconset/AppIcon-512@2x.png"), 1024, 1024, `<div class="fill">${sized(fullIcon, 1024)}</div>`);

// LaunchScreen.storyboard aspect-fills the square, so keep the mark central
// and modest (≈112pt on an iPhone).
const splashSquare = `<div class="fill">${sized(fullIcon, 380, { radius: 86 })}</div>`;
for (const name of ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"]) {
  await render(resolve(IOS_ASSETS, "Splash.imageset", name), 2732, 2732, splashSquare);
}

// ── Android launcher icons ──────────────────────────────────────────────────
for (const [density, scale] of Object.entries(DENSITIES)) {
  const dir = resolve(RES, `mipmap-${density}`);
  const launcher = Math.round(48 * scale);
  const layer = Math.round(108 * scale);

  // Legacy (API 24–25): full-colour mark with its own shape and a 1dp inset.
  const inner = Math.round(launcher * (44 / 48));
  await render(resolve(dir, "ic_launcher.png"), launcher, launcher,
    `<div class="fill">${sized(fullIcon, inner, { radius: Math.round(inner * 0.22) })}</div>`, { transparent: true });
  await render(resolve(dir, "ic_launcher_round.png"), launcher, launcher,
    `<div class="fill">${sized(fullIcon, inner, { radius: inner / 2 })}</div>`, { transparent: true });

  // Adaptive layers (API 26+).
  await render(resolve(dir, "ic_launcher_background.png"), layer, layer, `<div class="fill">${sized(svg(backgroundSvg()), layer)}</div>`);
  await render(resolve(dir, "ic_launcher_foreground.png"), layer, layer,
    `<div class="fill">${sized(svg(glyphSvg({ scale: ADAPTIVE_SCALE })), layer)}</div>`, { transparent: true });
  await render(resolve(dir, "ic_launcher_monochrome.png"), layer, layer,
    `<div class="fill">${sized(svg(glyphSvg({ scale: ADAPTIVE_SCALE, mono: true })), layer)}</div>`, { transparent: true });
}

// ── Android splash ──────────────────────────────────────────────────────────
// Android 12+ (and the core-splashscreen compat path): a 240dp icon view whose
// centre 160dp circle is visible. Draw the rounded-square mark inside it.
await render(resolve(RES, "drawable-nodpi/splash_icon.png"), 960, 960,
  `<div class="fill">${sized(fullIcon, 470, { radius: 108 })}</div>`, { transparent: true });

// Pre-12 window background bitmaps (same sizes Capacitor scaffolds).
const SPLASH_SIZES = {
  "drawable/splash.png": [480, 320],
  "drawable-land-mdpi/splash.png": [480, 320],
  "drawable-land-hdpi/splash.png": [800, 480],
  "drawable-land-xhdpi/splash.png": [1280, 720],
  "drawable-land-xxhdpi/splash.png": [1600, 960],
  "drawable-land-xxxhdpi/splash.png": [1920, 1280],
  "drawable-port-mdpi/splash.png": [320, 480],
  "drawable-port-hdpi/splash.png": [480, 800],
  "drawable-port-xhdpi/splash.png": [720, 1280],
  "drawable-port-xxhdpi/splash.png": [960, 1600],
  "drawable-port-xxxhdpi/splash.png": [1280, 1920],
};
for (const [rel, [w, h]] of Object.entries(SPLASH_SIZES)) {
  const px = Math.round(Math.min(w, h) * 0.3);
  await render(resolve(RES, rel), w, h, `<div class="fill">${sized(fullIcon, px, { radius: Math.round(px * 0.225) })}</div>`);
}

await browser.close();
