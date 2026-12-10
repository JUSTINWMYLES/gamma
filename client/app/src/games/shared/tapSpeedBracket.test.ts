import { describe, expect, it } from "vitest";
import { layoutBracketTree, type TreeHeatInput, type TreeLayout } from "./tapSpeedBracket";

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
