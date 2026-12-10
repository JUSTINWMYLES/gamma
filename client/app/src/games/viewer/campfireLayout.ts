/**
 * Camp Fire TV: pick the grid (columns) and fire size that fit every player's
 * fire, with its label, inside the area the TV actually has. A TV can't
 * scroll, and Camp Fire allows up to 16 players.
 */
/** Label block under each fire at 720p: name row, stage row, stage bar. */
export const CAMPFIRE_LABEL_H = 68;
/** The label block is sized in vh (it reads at couch distance on any TV):
 * 0.8 top gap + 3.4 name + 0.7 + 2.6 stage + 0.7 + 1.2 bar. */
export const CAMPFIRE_LABEL_VH = 9.4;
export const CAMPFIRE_GAP_X = 16;
export const CAMPFIRE_GAP_Y = 12;
const MAX_SIZE = 280;
const MIN_SIZE = 48;
const ASPECT = 1.15; // canvas height / width

/** Label block height in px for a TV whose viewport is `viewportH` px tall. */
export function campfireLabelHeight(viewportH: number): number {
  if (!(viewportH > 0)) return CAMPFIRE_LABEL_H;
  return Math.max(56, Math.ceil((viewportH * CAMPFIRE_LABEL_VH) / 100));
}

export function fitCampfires(
  n: number,
  width: number,
  height: number,
  labelH: number = CAMPFIRE_LABEL_H,
): { cols: number; size: number } {
  if (n <= 0 || width <= 0 || height <= 0) return { cols: Math.max(1, Math.min(n, 4)), size: 160 };
  let best = { cols: n, size: 0 };
  for (let rows = 1; rows <= Math.min(n, 4); rows++) {
    const cols = Math.ceil(n / rows);
    const byWidth = (width - (cols - 1) * CAMPFIRE_GAP_X) / cols;
    const byHeight = ((height - (rows - 1) * CAMPFIRE_GAP_Y) / rows - labelH) / ASPECT;
    const size = Math.floor(Math.min(byWidth, byHeight, MAX_SIZE));
    if (size > best.size) best = { cols, size };
  }
  return { cols: best.cols, size: Math.max(MIN_SIZE, best.size) };
}

/** Fire canvas height for a tile `size` px wide. */
export function campfireFireHeight(size: number): number {
  return Math.round(size * ASPECT);
}

/** Height the grid needs for `n` fires at this layout (for tests and checks). */
export function campfireGridHeight(
  n: number,
  layout: { cols: number; size: number },
  labelH: number = CAMPFIRE_LABEL_H,
): number {
  const rows = Math.ceil(n / layout.cols);
  return rows * (campfireFireHeight(layout.size) + labelH) + (rows - 1) * CAMPFIRE_GAP_Y;
}
