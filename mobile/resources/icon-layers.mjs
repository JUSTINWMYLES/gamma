/**
 * Source of truth for the native app icon + splash art (see generate-assets.mjs).
 *
 * The mark is the Gamma Γ from the web icon (client/app/public/icon.svg), with
 * the wordmark's teal + magenta "glitch" overprint behind it, on the brand
 * gradient. Everything is drawn on a 1024×1024 canvas.
 */

/** The Γ glyph path, drawn in a 1024 box, optically centred. */
export const GLYPH_PATH =
  "M372 262h330a52 52 0 0 1 52 52v38a52 52 0 0 1-52 52H530v356a52 52 0 0 1-52 52h-54a52 52 0 0 1-52-52V314a52 52 0 0 1 52-52z";

/** Full-bleed brand background (iOS masks the corners; Android uses it as the adaptive background). */
export function backgroundSvg() {
  return `
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#6d4dff"/>
      <stop offset="0.5" stop-color="#a24dff"/>
      <stop offset="1" stop-color="#ec4fb6"/>
    </linearGradient>
    <radialGradient id="hi" cx="0.22" cy="0.14" r="0.75">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.38"/>
      <stop offset="0.55" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="lo" cx="0.9" cy="0.95" r="0.7">
      <stop offset="0" stop-color="#2a0d5c" stop-opacity="0.45"/>
      <stop offset="0.7" stop-color="#2a0d5c" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#bg)"/>
  <rect width="1024" height="1024" fill="url(#lo)"/>
  <rect width="1024" height="1024" fill="url(#hi)"/>`;
}

/**
 * The glyph layers. `scale` shrinks the mark about the centre (Android
 * adaptive foregrounds must keep it inside the 66/108 safe circle).
 */
export function glyphSvg({ scale = 1, mono = false } = {}) {
  const t = `translate(512 512) scale(${scale}) translate(-512 -512)`;
  if (mono) {
    // Themed icons (Android 13+) are tinted by the launcher: one flat colour.
    return `<g transform="${t}"><path d="${GLYPH_PATH}" fill="#ffffff"/><circle cx="742" cy="708" r="46" fill="#ffffff"/></g>`;
  }
  return `
  <defs>
    <filter id="soft" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#1b0640" flood-opacity="0.45"/>
    </filter>
  </defs>
  <g transform="${t}">
    <path d="${GLYPH_PATH}" fill="#3cf2dc" transform="translate(-30 22)" opacity="0.95"/>
    <path d="${GLYPH_PATH}" fill="#ff5cc8" transform="translate(30 -16)" opacity="0.95"/>
    <path d="${GLYPH_PATH}" fill="#ffffff" filter="url(#soft)"/>
    <circle cx="742" cy="708" r="40" fill="#ffe14d"/>
    <circle cx="742" cy="708" r="40" fill="none" stroke="#ffffff" stroke-opacity="0.65" stroke-width="10"/>
  </g>`;
}

export function svg(inner, { size = 1024, bg = "none" } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">${
    bg !== "none" ? `<rect width="1024" height="1024" fill="${bg}"/>` : ""
  }${inner}</svg>`;
}
