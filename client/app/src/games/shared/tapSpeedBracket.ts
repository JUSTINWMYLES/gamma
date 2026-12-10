/**
 * tapSpeedBracket.ts — lays out Tap Speed's fixed-tree bracket for the TV as a
 * left/right tree with a centred grand final (docs/tournament-bracket-design.md
 * "TV Rendering Rules").
 *
 * Pure geometry, no DOM: every position is a fraction of the tree box, so the
 * component can place heat cards absolutely and draw connectors in an SVG
 * with a 0..1000 viewBox. Opening heats are stacked down their column; every
 * later heat sits level with the heats that feed it, which is what makes the
 * connector lines read as a bracket.
 */

export interface TreeHeatInput {
  id: string;
  side: "left" | "right" | "center";
  level: number;
  slot: number;
  playerIds: ArrayLike<string>;
  advancingIds: ArrayLike<string>;
  status: string;
  nextHeatId: string;
  nextHeatSlot: number;
  advancerCount: number;
}

export interface TreeBracketInput {
  rounds: ArrayLike<{ heats: ArrayLike<TreeHeatInput | undefined> } | undefined>;
  totalWaves: number;
}

export interface TreeHeat {
  id: string;
  side: "left" | "right" | "center";
  level: number;
  slot: number;
  playerIds: string[];
  advancingIds: string[];
  status: string;
  nextHeatId: string;
  nextHeatSlot: number;
  advancerCount: number;
}

export interface TreeColumn {
  index: number;
  side: "left" | "right" | "center";
  level: number;
  label: string;
  /** Left edge and width, as fractions of the tree box. */
  x: number;
  w: number;
}

export interface TreeNode {
  heat: TreeHeat;
  col: number;
  /** Fractions of the tree box. */
  x: number;
  w: number;
  top: number;
  height: number;
}

export interface TreeEdge {
  id: string;
  /** SVG path in a 0..1000 × 0..1000 box (use preserveAspectRatio="none"). */
  d: string;
  /** The feeding heat is decided: its winner(s) already moved along this line. */
  done: boolean;
  /** The feeding heat is being played right now. */
  live: boolean;
}

export interface TreeLayout {
  columns: TreeColumn[];
  nodes: TreeNode[];
  edges: TreeEdge[];
  /** Height of the box in "row units" (one entrant row = 1 unit). */
  units: number;
}

/** Card padding above and below its rows, in row units. */
export const CARD_PAD_UNITS = 0.3;
/** Gap between stacked cards, in row units. */
const STACK_GAP_UNITS = 0.5;
/** Horizontal gap between columns (room for connectors), relative to a column width. */
const COLUMN_GAP_RATIO = 0.22;

function toHeat(h: TreeHeatInput): TreeHeat {
  return {
    id: h.id,
    side: h.side,
    level: h.level,
    slot: h.slot,
    playerIds: Array.from(h.playerIds ?? []),
    advancingIds: Array.from(h.advancingIds ?? []).filter(Boolean),
    status: h.status,
    nextHeatId: h.nextHeatId,
    nextHeatSlot: h.nextHeatSlot,
    advancerCount: h.advancerCount,
  };
}

function cardUnits(h: TreeHeat): number {
  return Math.max(1, h.playerIds.length) + CARD_PAD_UNITS * 2;
}

/** "Round 1" … "Final" for a wave level. */
export function levelLabel(level: number, totalWaves: number): string {
  return level >= totalWaves - 1 ? "Final" : `Round ${level + 1}`;
}

export function layoutBracketTree(bracket: TreeBracketInput | null | undefined): TreeLayout {
  const empty: TreeLayout = { columns: [], nodes: [], edges: [], units: 1 };
  if (!bracket || !bracket.rounds || bracket.totalWaves <= 0) return empty;

  const heats: TreeHeat[] = [];
  for (const round of Array.from(bracket.rounds)) {
    for (const h of Array.from(round?.heats ?? [])) if (h) heats.push(toHeat(h));
  }
  if (heats.length === 0) return empty;

  const totalWaves = bracket.totalWaves;
  const gfLevel = totalWaves - 1;
  const hasSides = heats.some((h) => h.side !== "center");

  // ── Columns: left levels → centre → right levels (mirrored) ───────────────
  const colKeys: { side: TreeHeat["side"]; level: number }[] = [];
  if (hasSides) {
    for (let l = 0; l < gfLevel; l++) colKeys.push({ side: "left", level: l });
    colKeys.push({ side: "center", level: gfLevel });
    for (let l = gfLevel - 1; l >= 0; l--) colKeys.push({ side: "right", level: l });
  } else {
    const levels = [...new Set(heats.map((h) => h.level))].sort((a, b) => a - b);
    for (const l of levels) colKeys.push({ side: "center", level: l });
  }
  const colOf = (h: TreeHeat): number => {
    if (!hasSides) return colKeys.findIndex((k) => k.level === h.level);
    if (h.side === "left") return h.level;
    if (h.side === "right") return 2 * gfLevel - h.level;
    return gfLevel;
  };
  const n = colKeys.length;
  const colW = 1 / (n + (n - 1) * COLUMN_GAP_RATIO);
  const columns: TreeColumn[] = colKeys.map((k, i) => ({
    index: i,
    side: k.side,
    level: k.level,
    label: levelLabel(k.level, totalWaves),
    x: i * colW * (1 + COLUMN_GAP_RATIO),
    w: colW,
  }));

  // ── Vertical placement (in row units) ─────────────────────────────────────
  const byId = new Map(heats.map((h) => [h.id, h]));
  const feeders = new Map<string, TreeHeat[]>();
  for (const h of heats) {
    if (!h.nextHeatId || !byId.has(h.nextHeatId)) continue;
    const list = feeders.get(h.nextHeatId) ?? [];
    list.push(h);
    feeders.set(h.nextHeatId, list);
  }

  // Opening heats (nothing feeds them) stack down their column.
  const stacks = new Map<number, TreeHeat[]>();
  for (const h of heats) {
    if (feeders.has(h.id)) continue;
    const c = colOf(h);
    const list = stacks.get(c) ?? [];
    list.push(h);
    stacks.set(c, list);
  }
  let units = Math.max(...heats.map(cardUnits));
  for (const list of stacks.values()) {
    const total = list.reduce((s, h) => s + cardUnits(h), 0) + STACK_GAP_UNITS * (list.length - 1);
    units = Math.max(units, total);
  }

  const center = new Map<string, number>();
  for (const list of stacks.values()) {
    list.sort((a, b) => a.slot - b.slot);
    const total = list.reduce((s, h) => s + cardUnits(h), 0) + STACK_GAP_UNITS * (list.length - 1);
    let y = (units - total) / 2;
    for (const h of list) {
      center.set(h.id, y + cardUnits(h) / 2);
      y += cardUnits(h) + STACK_GAP_UNITS;
    }
  }
  // Later heats sit level with their feeders (memoised; the tree is acyclic).
  const cyOf = (h: TreeHeat, depth = 0): number => {
    const known = center.get(h.id);
    if (known !== undefined) return known;
    const fs = feeders.get(h.id) ?? [];
    const cy = fs.length > 0 && depth < 16
      ? fs.reduce((s, f) => s + cyOf(f, depth + 1), 0) / fs.length
      : units / 2;
    center.set(h.id, cy);
    return cy;
  };
  for (const h of heats) cyOf(h);

  // Keep cards in one column from touching (defensive; the tree shape
  // already spaces them).
  const byCol = new Map<number, TreeHeat[]>();
  for (const h of heats) {
    const c = colOf(h);
    const list = byCol.get(c) ?? [];
    list.push(h);
    byCol.set(c, list);
  }
  for (const list of byCol.values()) {
    list.sort((a, b) => (center.get(a.id) ?? 0) - (center.get(b.id) ?? 0));
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      const minCy = (center.get(prev.id) ?? 0) + cardUnits(prev) / 2 + STACK_GAP_UNITS + cardUnits(cur) / 2;
      if ((center.get(cur.id) ?? 0) < minCy) center.set(cur.id, minCy);
    }
    const last = list[list.length - 1];
    const overflow = (center.get(last.id) ?? 0) + cardUnits(last) / 2 - units;
    if (overflow > 0) for (const h of list) center.set(h.id, (center.get(h.id) ?? 0) - overflow);
  }

  const nodes: TreeNode[] = heats.map((h) => {
    const col = colOf(h);
    const c = columns[col] ?? columns[0];
    const height = cardUnits(h);
    return {
      heat: h,
      col,
      x: c.x,
      w: c.w,
      top: ((center.get(h.id) ?? units / 2) - height / 2) / units,
      height: height / units,
    };
  });

  // ── Connectors: feeder card edge → the slot row it fills ─────────────────
  const nodeById = new Map(nodes.map((nd) => [nd.heat.id, nd]));
  const edges: TreeEdge[] = [];
  const k = (v: number) => Math.round(v * 10000) / 10;
  for (const from of nodes) {
    const to = from.heat.nextHeatId ? nodeById.get(from.heat.nextHeatId) : undefined;
    if (!to) continue;
    const y1 = from.top + from.height / 2;
    const slotMid = CARD_PAD_UNITS + from.heat.nextHeatSlot + from.heat.advancerCount / 2;
    const y2 = to.top + slotMid / units;
    const rightwards = from.col < to.col;
    const x1 = rightwards ? from.x + from.w : from.x;
    const x2 = rightwards ? to.x : to.x + to.w;
    const xm = (x1 + x2) / 2;
    edges.push({
      id: `${from.heat.id}->${to.heat.id}`,
      d: `M${k(x1)} ${k(y1)}H${k(xm)}V${k(y2)}H${k(x2)}`,
      done: from.heat.status === "complete",
      live: from.heat.status === "in_progress",
    });
  }

  return { columns, nodes, edges, units };
}
