import { describe, expect, it } from "vitest";
import {
  REPLAY_TIMING,
  layoutBracketTree,
  pathOffsets,
  planTreeReplay,
  polylineD,
  rowIconCenter,
  travelPoints,
  type TreeHeatInput,
  type TreeLayout,
} from "./tapSpeedBracket";

function heat(
  side: TreeHeatInput["side"],
  level: number,
  slot: number,
  size: number,
  next: string,
  nextSlot = 0,
  advancerCount = 1,
): TreeHeatInput {
  return {
    id: `${side}-w${level}-s${slot}`,
    side,
    level,
    slot,
    playerIds: Array.from({ length: size }, () => ""),
    advancingIds: [],
    status: "pending",
    nextHeatId: next,
    nextHeatSlot: nextSlot,
    advancerCount,
  };
}

function bracket(heats: TreeHeatInput[], totalWaves: number) {
  const rounds = Array.from({ length: totalWaves }, (_, w) => ({ heats: heats.filter((h) => h.level === w) }));
  return { rounds, totalWaves };
}

/** 16 players: four 1v1 per side → two → side final → centred final. */
function sixteen() {
  const heats: TreeHeatInput[] = [];
  for (const side of ["left", "right"] as const) {
    for (let s = 0; s < 4; s++) heats.push(heat(side, 0, s, 2, `${side}-w1-s${s >> 1}`, s % 2));
    for (let s = 0; s < 2; s++) heats.push(heat(side, 1, s, 2, `${side}-w2-s0`, s));
    heats.push(heat(side, 2, 0, 2, "center-w3-s0", side === "left" ? 0 : 1));
  }
  heats.push(heat("center", 3, 0, 2, ""));
  return bracket(heats, 4);
}

/** 5 players: left 3p→2 then a side final; right 1v1 waits for the final. */
function five() {
  return bracket([
    heat("left", 0, 0, 3, "left-w1-s0", 0, 2),
    heat("left", 1, 0, 2, "center-w2-s0", 0),
    heat("right", 0, 0, 2, "center-w2-s0", 1),
    heat("center", 2, 0, 2, ""),
  ], 3);
}

function overlapsInColumns(layout: TreeLayout): boolean {
  for (const a of layout.nodes) {
    for (const b of layout.nodes) {
      if (a === b || a.col !== b.col) continue;
      if (a.top < b.top + b.height && b.top < a.top + a.height) return true;
    }
  }
  return false;
}

describe("layoutBracketTree", () => {
  it("draws 16 players as a mirrored left/right tree around a centred final", () => {
    const layout = layoutBracketTree(sixteen());
    expect(layout.columns.map((c) => `${c.side}:${c.label}`)).toEqual([
      "left:Round 1", "left:Round 2", "left:Round 3", "center:Final",
      "right:Round 3", "right:Round 2", "right:Round 1",
    ]);
    expect(layout.nodes).toHaveLength(15);
    expect(layout.edges).toHaveLength(14);
    expect(overlapsInColumns(layout)).toBe(false);
    // Everything stays inside the box.
    for (const nd of layout.nodes) {
      expect(nd.top).toBeGreaterThanOrEqual(-1e-9);
      expect(nd.top + nd.height).toBeLessThanOrEqual(1.0001);
      expect(nd.x + nd.w).toBeLessThanOrEqual(1.0001);
    }
    // The final sits in the middle, level with both side finals.
    const final = layout.nodes.find((nd) => nd.heat.side === "center")!;
    expect(final.top + final.height / 2).toBeCloseTo(0.5, 5);
    expect(final.col).toBe(3);
    // A right-side connector runs leftwards into the next heat.
    const rightEdge = layout.edges.find((e) => e.id.startsWith("right-w0-s0"))!;
    const [mx] = rightEdge.d.slice(1).split(/[ H]/).map(Number);
    const target = layout.nodes.find((nd) => nd.heat.id === "right-w1-s0")!;
    expect(mx).toBeGreaterThan((target.x + target.w) * 1000);
  });

  it("keeps a waiting finalist's side connected straight to the final (5 players)", () => {
    const layout = layoutBracketTree(five());
    expect(layout.columns).toHaveLength(5);
    expect(overlapsInColumns(layout)).toBe(false);
    const right = layout.nodes.find((nd) => nd.heat.id === "right-w0-s0")!;
    expect(right.col).toBe(4);
    expect(layout.edges.map((e) => e.id).sort()).toEqual([
      "left-w0-s0->left-w1-s0",
      "left-w1-s0->center-w2-s0",
      "right-w0-s0->center-w2-s0",
    ]);
    // A 3-player heat is one card with three rows (taller than a duel).
    const trio = layout.nodes.find((nd) => nd.heat.id === "left-w0-s0")!;
    const duel = layout.nodes.find((nd) => nd.heat.id === "left-w1-s0")!;
    expect(trio.height).toBeGreaterThan(duel.height);
  });

  it("draws the 3-player qualifier before the final when there are no sides", () => {
    const layout = layoutBracketTree(bracket([
      heat("center", 0, 0, 3, "center-w1-s0", 0, 2),
      heat("center", 1, 0, 2, ""),
    ], 2));
    expect(layout.columns.map((c) => c.label)).toEqual(["Round 1", "Final"]);
    expect(layout.nodes.map((nd) => nd.col)).toEqual([0, 1]);
    expect(layout.edges).toHaveLength(1);
  });

  it("marks connectors done once the feeding heat is decided", () => {
    const b = five();
    const first = b.rounds[0].heats.find((h) => h.id === "right-w0-s0")!;
    first.status = "complete";
    const layout = layoutBracketTree(b);
    expect(layout.edges.find((e) => e.id.startsWith("right"))!.done).toBe(true);
    expect(layout.edges.find((e) => e.id.startsWith("left-w0"))!.done).toBe(false);
  });

  it("handles an empty or missing bracket", () => {
    expect(layoutBracketTree(undefined).nodes).toEqual([]);
    expect(layoutBracketTree({ rounds: [], totalWaves: 0 }).columns).toEqual([]);
    expect(layoutBracketTree(bracket([heat("center", 0, 0, 2, "")], 1)).columns).toHaveLength(1);
  });
});

// ── V7: replaying a resolved wave ─────────────────────────────────────────────

/** Fill every opening heat with players, resolve `level` (first entrant wins), promote the winners. */
function resolveLevel(b: ReturnType<typeof bracket>, level: number): ReturnType<typeof bracket> {
  const all = b.rounds.flatMap((r) => r.heats);
  let n = 0;
  for (const h of all) {
    if (h.level === 0) h.playerIds = Array.from(h.playerIds, () => `p${n++}`);
  }
  for (let l = 0; l <= level; l++) {
    for (const h of all.filter((x) => x.level === l)) {
      const ids = Array.from(h.playerIds);
      const adv = ids.slice(0, h.advancerCount);
      h.advancingIds = adv;
      h.status = "complete";
      const next = all.find((x) => x.id === h.nextHeatId);
      if (next) {
        const slots = Array.from(next.playerIds);
        adv.forEach((id, i) => { slots[h.nextHeatSlot + i] = id; });
        next.playerIds = slots;
      }
    }
  }
  return b;
}

describe("planTreeReplay (V7)", () => {
  it("16 players: eight winners travel, staggered, then round 2 lights up", () => {
    const layout = layoutBracketTree(resolveLevel(sixteen(), 0));
    const plan = planTreeReplay(layout, 0, 1);
    expect(plan.travels).toHaveLength(8);
    expect(plan.edgeIds).toHaveLength(8);
    // Staggered: every heat plays out at its own moment, left and right interleaved.
    const starts = plan.travels.map((t) => t.startMs);
    expect(new Set(starts).size).toBe(8);
    expect(Object.keys(plan.resolveAt)).toHaveLength(8);
    // Each winner lands in the slot the server put them in.
    for (const t of plan.travels) {
      const to = layout.nodes.find((nd) => nd.heat.id === t.toHeatId)!;
      expect(to.heat.playerIds[t.toRow]).toBe(t.playerId);
      expect(to.heat.level).toBe(1);
      expect(t.landMs).toBeGreaterThan(t.startMs);
      expect(plan.landAt[`${t.toHeatId}:${t.toRow}`]).toBe(t.landMs);
    }
    // Round 2's four heats light up after the last landing, and it all fits
    // in the 4 s between-wave hold (plus the 500 ms light-up).
    const lit = Object.values(plan.litAt);
    expect(lit).toHaveLength(4);
    const lastLand = Math.max(...plan.travels.map((t) => t.landMs));
    expect(Math.min(...lit)).toBeGreaterThan(lastLand);
    expect(Math.max(...lit) + 500).toBeLessThan(4000);
    expect(plan.firstLitMs).toBe(Math.min(...lit));
  });

  it("5 players: the bye slides straight through the empty column to the final", () => {
    const layout = layoutBracketTree(resolveLevel(five(), 0));
    const plan = planTreeReplay(layout, 0, 1);
    const bye = plan.travels.find((t) => t.fromHeatId === "right-w0-s0")!;
    const trio = plan.travels.filter((t) => t.fromHeatId === "left-w0-s0");
    expect(bye.toHeatId).toBe("center-w2-s0");
    expect(bye.toRow).toBe(1);
    // A 3p→2 heat sends two chips along one connector (one draws the trail).
    expect(trio).toHaveLength(2);
    expect(trio.map((t) => t.toRow)).toEqual([0, 1]);
    expect(trio.filter((t) => t.drawsTrail)).toHaveLength(1);
    expect(trio[1].startMs).toBeGreaterThan(trio[0].startMs);
    // The bye crosses two columns, so it travels longer.
    expect(bye.durationMs).toBeGreaterThan(trio[0].durationMs);
    // Only round 2's heat lights; the final (still waiting) does not.
    expect(Object.keys(plan.litAt)).toEqual(["left-w1-s0"]);
  });

  it("first showing: nothing travels, the opening wave lights up", () => {
    const layout = layoutBracketTree(sixteen());
    const plan = planTreeReplay(layout, -1, 0);
    expect(plan.travels).toEqual([]);
    expect(Object.keys(plan.litAt)).toHaveLength(8);
    expect(plan.firstLitMs).toBeGreaterThan(0);
  });

  it("reduced motion: no travel, each slot crossfades in after its heat plays out", () => {
    const layout = layoutBracketTree(resolveLevel(sixteen(), 0));
    const plan = planTreeReplay(layout, 0, 1, true);
    for (const t of plan.travels) {
      expect(t.durationMs).toBe(0);
      expect(t.landMs).toBe(t.startMs + REPLAY_TIMING.fadeLagMs);
    }
  });

  it("routes a chip from the winner's sticker along the connector to its slot", () => {
    const layout = layoutBracketTree(resolveLevel(sixteen(), 0));
    const plan = planTreeReplay(layout, 0, 1);
    const t = plan.travels.find((x) => x.fromHeatId === "right-w0-s1")!;
    const from = layout.nodes.find((nd) => nd.heat.id === t.fromHeatId)!;
    const to = layout.nodes.find((nd) => nd.heat.id === t.toHeatId)!;
    const edge = layout.edges.find((e) => e.id === t.edgeId)!;
    const g = { boxW: 1200, boxH: 560, rowPx: 47, insetX: 8, iconPx: 29 };
    const pts = travelPoints(from, to, edge, t.fromRow, t.toRow, g);
    expect(pts).toHaveLength(6);
    expect(pts[0]).toEqual(rowIconCenter(from, t.fromRow, g));
    expect(pts[5]).toEqual(rowIconCenter(to, t.toRow, g));
    // Right side runs leftwards: from the feeder's left edge to the next card's right edge.
    expect(pts[1].x).toBeCloseTo(from.x * 1200, 5);
    expect(pts[4].x).toBeCloseTo((to.x + to.w) * 1200, 5);
    // Second feeder → slot 1, the lower row of the next card.
    expect(t.toRow).toBe(1);
    const offs = pathOffsets(pts, 0.1, REPLAY_TIMING.arriveAt);
    expect(offs[0]).toBeCloseTo(0.1, 9);
    expect(offs[5]).toBeCloseTo(REPLAY_TIMING.arriveAt, 9);
    for (let i = 1; i < offs.length; i++) expect(offs[i]).toBeGreaterThanOrEqual(offs[i - 1]);
    expect(polylineD(pts.slice(1, 5))).toMatch(/^M[\d.]+ [\d.]+(L[\d.]+ [\d.]+){3}$/);
  });
});
