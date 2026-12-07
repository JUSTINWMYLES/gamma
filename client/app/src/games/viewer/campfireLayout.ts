/**
 * Camp Fire TV: pick the grid (columns) and fire size that fit every player's
 * fire, with its label, inside the area the TV actually has. A TV can't
 * scroll, and Camp Fire allows up to 16 players.
 */
export const CAMPFIRE_LABEL_H = 92; // name, stage, dots, progress bar, effort
export const CAMPFIRE_GAP_X = 16;
export const CAMPFIRE_GAP_Y = 12;
const MAX_SIZE = 280;
const MIN_SIZE = 48;
const ASPECT = 1.15; // canvas height / width

export function fitCampfires(n: number, width: number, height: number): { cols: number; size: number } {
  if (n <= 0 || width <= 0 || height <= 0) return { cols: Math.max(1, Math.min(n, 4)), size: 160 };
  let best = { cols: n, size: 0 };
  for (let rows = 1; rows <= Math.min(n, 4); rows++) {
    const cols = Math.ceil(n / rows);
    const byWidth = (width - (cols - 1) * CAMPFIRE_GAP_X) / cols;
    const byHeight = ((height - (rows - 1) * CAMPFIRE_GAP_Y) / rows - CAMPFIRE_LABEL_H) / ASPECT;
    const size = Math.floor(Math.min(byWidth, byHeight, MAX_SIZE));
    if (size > best.size) best = { cols, size };
  }
  return { cols: best.cols, size: Math.max(MIN_SIZE, best.size) };
}

/** Height the grid needs for `n` fires at this layout (for tests and checks). */
export function campfireGridHeight(n: number, layout: { cols: number; size: number }): number {
  const rows = Math.ceil(n / layout.cols);
  return rows * (Math.round(layout.size * ASPECT) + CAMPFIRE_LABEL_H) + (rows - 1) * CAMPFIRE_GAP_Y;
}
