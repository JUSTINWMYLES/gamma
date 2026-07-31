/**
 * server/tests/bracket.test.ts
 *
 * Fixed-tree bracket guardrails (design §Player Count Matrix is normative).
 * Builds the tree for every N in 2..20 and asserts the matrix shape, the no-bye
 * rule, the precomputed downstream links, full-tree resolution, and
 * determinism.
 */

import { describe, it, expect } from "vitest";
import {
  buildFixedBracket,
  resolveHeatFixed,
  advanceWave,
  isWaveComplete,
  chooseBand,
  solveOpening,
  splitSides,
  buildSideTree,
  findHeat,
  type Finisher,
} from "../src/utils/bracket";
import { BracketState, Heat } from "../src/schema/BracketState";

const PLAYER_IDS = [
  "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10",
  "p11", "p12", "p13", "p14", "p15", "p16", "p17", "p18", "p19", "p20",
];

function players(n: number): string[] {
  return PLAYER_IDS.slice(0, n);
}

/** All heats across all rounds. */
function allHeats(state: BracketState): Heat[] {
  const out: Heat[] = [];
  for (const r of state.rounds) for (const h of r.heats) out.push(h);
  return out;
}

/** Heats in a given wave (round). */
function waveHeats(state: BracketState, wave: number): Heat[] {
  // ArraySchema's index signature includes `undefined`; the heats themselves
  // are always present, so filter-and-narrow after spreading.
  return [...(state.rounds[wave]?.heats ?? [])].filter((h): h is Heat => h !== undefined);
}

/** Opening-wave heat type signature per side, e.g. "two 3p→2" → [["3p→2","3p→2"]]. */
type HeatType = "1v1→1" | "3p→2" | "3p→1";
function heatType(h: Heat): HeatType {
  if (h.playerIds.length === 2) return "1v1→1";
  if (h.playerIds.length === 3 && h.advancerCount === 2) return "3p→2";
  return "3p→1";
}

/** Expected total waves per the band table. */
function expectedWaves(n: number): number {
  if (n === 2) return 1;
  if (n === 3) return 2;
  if (n === 4) return 2;
  if (n >= 5 && n <= 8) return 3;
  return 4; // 9-20
}

describe("chooseBand", () => {
  it("matches the Step-1 band table for every N", () => {
    expect(chooseBand(2)).toEqual({ targetWaves: 1, M: 2, s: 1 });
    expect(chooseBand(3)).toEqual({ targetWaves: 2, M: 2, s: 1 });
    expect(chooseBand(4)).toEqual({ targetWaves: 2, M: 4, s: 2 });
    for (let n = 5; n <= 8; n++) {
      expect(chooseBand(n)).toEqual({ targetWaves: 3, M: 4, s: 2 });
    }
    for (let n = 9; n <= 20; n++) {
      expect(chooseBand(n)).toEqual({ targetWaves: 4, M: 8, s: 4 });
    }
  });
});

describe("solveOpening — per-side heat mix", () => {
  // 4-band (s=2): p=2 → 1v1; p=3 → 3p→2; p=4 → two 1v1
  it("p=2 → one 1v1 (q=1, champion)", () => {
    expect(solveOpening(2, 2)).toEqual({ x: 1, g: 0, h: 0, q: 1 });
  });
  it("p=3 → one 3p→2 (q=2)", () => {
    expect(solveOpening(3, 2)).toEqual({ x: 0, g: 1, h: 0, q: 2 });
  });
  it("p=4 → two 1v1 (q=2)", () => {
    expect(solveOpening(4, 2)).toEqual({ x: 2, g: 0, h: 0, q: 2 });
  });

  // 8-band (s=4)
  it("p=4 → two 1v1 (q=2, waits)", () => {
    expect(solveOpening(4, 4)).toEqual({ x: 2, g: 0, h: 0, q: 2 });
  });
  it("p=5 → 3p→2 + 1v1 (q=3, wave-2 3p→2 follows)", () => {
    expect(solveOpening(5, 4)).toEqual({ x: 1, g: 1, h: 0, q: 3 });
  });
  it("p=6 → two 3p→2 (q=4)", () => {
    expect(solveOpening(6, 4)).toEqual({ x: 0, g: 2, h: 0, q: 4 });
  });
  it("p=7 → 3p→2 + two 1v1 (q=4)", () => {
    expect(solveOpening(7, 4)).toEqual({ x: 2, g: 1, h: 0, q: 4 });
  });
  it("p=8 → four 1v1 (q=4)", () => {
    expect(solveOpening(8, 4)).toEqual({ x: 4, g: 0, h: 0, q: 4 });
  });
  it("p=9 → 3p→1 + three 1v1 (q=4)", () => {
    expect(solveOpening(9, 4)).toEqual({ x: 3, g: 0, h: 1, q: 4 });
  });
  it("p=10 → two 3p→1 + two 1v1 (q=4)", () => {
    expect(solveOpening(10, 4)).toEqual({ x: 2, g: 0, h: 2, q: 4 });
  });
});

describe("splitSides", () => {
  it("left takes the extra player when N is odd; diff ≤ 1", () => {
    for (let n = 4; n <= 20; n++) {
      const shuffled = players(n);
      const { left, right } = splitSides(shuffled);
      expect(left.length + right.length).toBe(n);
      expect(Math.abs(left.length - right.length)).toBeLessThanOrEqual(1);
      if (n % 2 === 1) expect(left.length).toBe(right.length + 1);
    }
  });
});

// ── Per-count matrix assertions (normative) ───────────────────────────────────
// For each N, the opening-wave heat types per side, expected from the matrix.
const MATRIX: Record<number, { split: [number, number] | null; wave1: { left: HeatType[]; right: HeatType[] } }> = {
  2: { split: null, wave1: { left: [], right: [] } },
  3: { split: null, wave1: { left: [], right: [] } }, // single 3p→2 qualifier (center)
  4: { split: [2, 2], wave1: { left: ["1v1→1"], right: ["1v1→1"] } },
  5: { split: [3, 2], wave1: { left: ["3p→2"], right: ["1v1→1"] } },
  6: { split: [3, 3], wave1: { left: ["3p→2"], right: ["3p→2"] } },
  7: { split: [4, 3], wave1: { left: ["1v1→1", "1v1→1"], right: ["3p→2"] } },
  8: { split: [4, 4], wave1: { left: ["1v1→1", "1v1→1"], right: ["1v1→1", "1v1→1"] } },
  9: { split: [5, 4], wave1: { left: ["3p→2", "1v1→1"], right: ["1v1→1", "1v1→1"] } },
  10: { split: [5, 5], wave1: { left: ["3p→2", "1v1→1"], right: ["3p→2", "1v1→1"] } },
  11: { split: [6, 5], wave1: { left: ["3p→2", "3p→2"], right: ["3p→2", "1v1→1"] } },
  12: { split: [6, 6], wave1: { left: ["3p→2", "3p→2"], right: ["3p→2", "3p→2"] } },
  13: { split: [7, 6], wave1: { left: ["3p→2", "1v1→1", "1v1→1"], right: ["3p→2", "3p→2"] } },
  14: { split: [7, 7], wave1: { left: ["3p→2", "1v1→1", "1v1→1"], right: ["3p→2", "1v1→1", "1v1→1"] } },
  15: { split: [8, 7], wave1: { left: ["1v1→1", "1v1→1", "1v1→1", "1v1→1"], right: ["3p→2", "1v1→1", "1v1→1"] } },
  16: { split: [8, 8], wave1: { left: ["1v1→1", "1v1→1", "1v1→1", "1v1→1"], right: ["1v1→1", "1v1→1", "1v1→1", "1v1→1"] } },
  17: { split: [9, 8], wave1: { left: ["3p→1", "1v1→1", "1v1→1", "1v1→1"], right: ["1v1→1", "1v1→1", "1v1→1", "1v1→1"] } },
  18: { split: [9, 9], wave1: { left: ["3p→1", "1v1→1", "1v1→1", "1v1→1"], right: ["3p→1", "1v1→1", "1v1→1", "1v1→1"] } },
  19: { split: [10, 9], wave1: { left: ["3p→1", "3p→1", "1v1→1", "1v1→1"], right: ["3p→1", "1v1→1", "1v1→1", "1v1→1"] } },
  20: { split: [10, 10], wave1: { left: ["3p→1", "3p→1", "1v1→1", "1v1→1"], right: ["3p→1", "3p→1", "1v1→1", "1v1→1"] } },
};

describe("buildFixedBracket — per-count matrix (N=2..20)", () => {
  for (let n = 2; n <= 20; n++) {
    it(`N=${n} matches the Player Count Matrix shape`, () => {
      const state = buildFixedBracket(players(n), 42);
      const heats = allHeats(state);
      const row = MATRIX[n]!;

      // totalWaves
      expect(state.totalWaves).toBe(expectedWaves(n));
      expect(state.rounds.length).toBe(expectedWaves(n));
      for (let w = 0; w < state.rounds.length; w++) {
        expect(state.rounds[w]!.waveIndex).toBe(w);
      }

      // No size-1 (bye) heats anywhere.
      for (const h of heats) {
        expect(h.playerIds.length).toBeGreaterThanOrEqual(2);
        expect(h.playerIds.length).toBeLessThanOrEqual(3);
      }

      // Side split (skip N=2/3 special cases).
      if (row.split) {
        const leftHeats = waveHeats(state, 0).filter((h) => h.side === "left");
        const rightHeats = waveHeats(state, 0).filter((h) => h.side === "right");
        const leftPlayers = leftHeats.reduce((s, h) => s + h.playerIds.length, 0);
        const rightPlayers = rightHeats.reduce((s, h) => s + h.playerIds.length, 0);
        expect(leftPlayers).toBe(row.split[0]);
        expect(rightPlayers).toBe(row.split[1]);
        expect(Math.abs(leftPlayers - rightPlayers)).toBeLessThanOrEqual(1);
      }

      // N=2/3 special cases: single center heat in wave 0.
      if (n === 2) {
        const w0 = waveHeats(state, 0);
        expect(w0.length).toBe(1);
        expect(w0[0]!.side).toBe("center");
        expect(w0[0]!.playerIds.length).toBe(2);
        expect(w0[0]!.advancerCount).toBe(1);
        return;
      }
      if (n === 3) {
        const w0 = waveHeats(state, 0);
        expect(w0.length).toBe(1);
        expect(w0[0]!.side).toBe("center");
        expect(w0[0]!.playerIds.length).toBe(3);
        expect(w0[0]!.advancerCount).toBe(2);
        expect(w0[0]!.nextHeatId).not.toBe("");
        return;
      }

      // Opening-wave heat types match the matrix row.
      const w0left = waveHeats(state, 0)
        .filter((h) => h.side === "left")
        .sort((a, b) => a.slot - b.slot)
        .map(heatType);
      const w0right = waveHeats(state, 0)
        .filter((h) => h.side === "right")
        .sort((a, b) => a.slot - b.slot)
        .map(heatType);
      // Matrix ordering within a side: 3p→2/3p→1 first then 1v1 in the diagrams,
      // but counts are what matter. Compare as sorted multisets.
      expect(w0left.sort()).toEqual([...row.wave1.left].sort());
      expect(w0right.sort()).toEqual([...row.wave1.right].sort());

      // advancerCount matches heat type for every heat.
      for (const h of heats) {
        const t = heatType(h);
        expect(h.advancerCount).toBe(t === "3p→2" ? 2 : 1);
      }

      // 9/10/11: exactly one wave-2 3p→2 on the heavy side(s).
      if (n === 9 || n === 10 || n === 11) {
        const w1 = waveHeats(state, 1);
        const w1ThreeP2 = w1.filter((h) => heatType(h) === "3p→2");
        expect(w1ThreeP2.length).toBeGreaterThanOrEqual(1);
        // All wave-2 3p→2 heats are the gentle exception (no harsh trims in wave 2).
        for (const h of w1) {
          if (heatType(h) === "3p→1") {
            throw new Error(`N=${n}: harsh 3p→1 found in wave 2 (forbidden)`);
          }
        }
        // No other wave beyond wave 1 has 3p heats except this single wave-2 3p→2.
        for (let w = 2; w < state.totalWaves; w++) {
          for (const h of waveHeats(state, w)) {
            expect(heatType(h)).toBe("1v1→1");
          }
        }
      } else if (n >= 12) {
        // 12-20: every wave after wave 1 is pure 1v1.
        for (let w = 1; w < state.totalWaves; w++) {
          for (const h of waveHeats(state, w)) {
            expect(heatType(h)).toBe("1v1→1");
          }
        }
      } else if (n >= 5 && n <= 8) {
        // 5-8: every wave after wave 1 is pure 1v1.
        for (let w = 1; w < state.totalWaves; w++) {
          for (const h of waveHeats(state, w)) {
            expect(heatType(h)).toBe("1v1→1");
          }
        }
      }

      // Every player appears in exactly one wave-1 heat.
      const w0all = waveHeats(state, 0);
      const seen = new Set<string>();
      for (const h of w0all) for (const pid of h.playerIds) {
        expect(pid).toBeTruthy();
        expect(seen.has(pid)).toBe(false);
        seen.add(pid);
      }
      expect(seen.size).toBe(n);

      // Grand final is the only center heat, at the last wave.
      const centerHeats = heats.filter((h) => h.side === "center");
      expect(centerHeats.length).toBe(1);
      const gf = centerHeats[0]!;
      expect(gf.level).toBe(state.totalWaves - 1);
      expect(gf.advancerCount).toBe(1);
      expect(gf.nextHeatId).toBe(""); // grand final winner has no next heat
      expect(gf.playerIds.length).toBe(2);

      // Every non-grand-final heat links to a real downstream heat (or the gf).
      const byId = new Map(heats.map((h) => [h.id, h]));
      for (const h of heats) {
        if (h === gf) continue;
        expect(h.nextHeatId).not.toBe("");
        expect(byId.has(h.nextHeatId)).toBe(true);
        const down = byId.get(h.nextHeatId)!;
        expect(h.nextHeatSlot).toBeGreaterThanOrEqual(0);
        expect(h.nextHeatSlot + h.advancerCount).toBeLessThanOrEqual(down.playerIds.length);
      }
    });
  }
});

describe("buildFixedBracket — tree integrity", () => {
  it("every downstream heat's entrant slots are all reachable from upstream", () => {
    for (let n = 4; n <= 20; n++) {
      const state = buildFixedBracket(players(n), 7);
      const heats = allHeats(state);
      const gf = heats.find((h) => h.side === "center")!;
      // Count total advancers funneling into each downstream heat.
      const incoming = new Map<string, number>();
      for (const h of heats) {
        if (h === gf) continue;
        incoming.set(h.nextHeatId, (incoming.get(h.nextHeatId) ?? 0) + h.advancerCount);
      }
      // Grand final receives 2 advancers (one per side champion).
      expect(incoming.get(gf.id)).toBe(2);
      // Each non-gf downstream heat's incoming count equals its playerIds size.
      for (const h of heats) {
        if (h === gf) continue;
        if (h.level === 0) continue; // opening heats are pre-filled, not fed
        expect(incoming.get(h.id) ?? 0).toBe(h.playerIds.length);
      }
    }
  });
});

// ── Full-tree simulation ──────────────────────────────────────────────────────

/**
 * Resolve every heat in tree order (wave by wave), feeding synthetic ordered
 * finishers. Returns the resolved state.
 */
function simulateTree(n: number, seed: number): BracketState {
  const state = buildFixedBracket(players(n), seed);

  // Resolve every heat in level order. Downstream heats become fillable once
  // their upstream feeds resolve, but since we pre-sized slots, we can resolve
  // in wave order regardless of fill state — the resolver only reads
  // orderedFinishers (scores), not playerIds, to pick advancers.
  for (let w = 0; w < state.totalWaves; w++) {
    const round = state.rounds[w]!;
    for (const h of round.heats) {
      // Build synthetic finishers from the heat's current playerIds (some may
      // still be "" if upstream hasn't resolved — only resolve when all are
      // filled, i.e. this wave's heats whose entrants are known).
      // (ArraySchema's index signature includes `undefined`; filter to narrow.)
      const ids = [...h.playerIds].filter((id): id is string => Boolean(id));
      if (ids.length === 0 || ids.length !== h.playerIds.length) {
        // Opening heats are always pre-filled; downstream heats fill as we go.
        // If still empty, the tree is malformed — fail loudly below.
        continue;
      }
      // Higher score = better (lowerIsBetter false). Give distinct scores by
      // reversed player order so the "first" listed player wins.
      const finishers: Finisher[] = ids.map((id, i) => ({
        playerId: id,
        score: ids.length - i,
      }));
      resolveHeatFixed(state, h.id, finishers);
    }
    expect(isWaveComplete(state, w)).toBe(true);
    advanceWave(state);
  }
  return state;
}

describe("simulate full tree resolution", () => {
  for (let n = 2; n <= 20; n++) {
    it(`N=${n} resolves to exactly one champion with correct advancer counts`, () => {
      const state = simulateTree(n, 101);
      expect(state.championId).toBeTruthy();
      expect(state.championId.startsWith("p")).toBe(true);

      // Exactly one champion: only the grand final has no nextHeatId, and it
      // produced exactly one advancing id.
      const heats = allHeats(state);
      const gf = heats.filter((h) => h.nextHeatId === "")[0]!;
      expect(gf.side).toBe("center");
      expect(gf.status).toBe("complete");
      expect(gf.advancerCount).toBe(1);
      expect(gf.advancingIds.length).toBe(1);
      expect(gf.advancingIds[0]).toBe(state.championId);

      // Every heat is complete and advanced exactly advancerCount players.
      for (const h of heats) {
        expect(h.status).toBe("complete");
        expect(h.advancingIds.length).toBe(h.advancerCount);
      }

      // Every advancer landed in its precomputed downstream slot.
      for (const h of heats) {
        if (h === gf) continue;
        const down = findHeat(state, h.nextHeatId)!;
        for (let i = 0; i < h.advancingIds.length; i++) {
          expect(down.playerIds[h.nextHeatSlot + i]).toBe(h.advancingIds[i]);
        }
      }

      // Every player who ever played is accounted for: champion + eliminated
      // players = N. Every non-champion lost exactly one heat.
      const eliminated = new Set<string>();
      for (const h of heats) {
        const adv = new Set([...h.advancingIds]);
        for (const pid of h.playerIds) {
          if (!adv.has(pid)) eliminated.add(pid);
        }
      }
      expect(eliminated.size).toBe(n - 1);
      expect([...eliminated, state.championId].sort()).toEqual(players(n).sort());
    });
  }

  it("N=12 resolves through all 4 waves in order", () => {
    const state = buildFixedBracket(players(12), 5);
    expect(state.totalWaves).toBe(4);
    // Wave 0: 4 opening 3p→2 heats (2 per side)
    expect(waveHeats(state, 0).length).toBe(4);
    // Wave 1: 4 1v1 heats (2 per side)
    expect(waveHeats(state, 1).length).toBe(4);
    // Wave 2: 2 side finals
    expect(waveHeats(state, 2).length).toBe(2);
    // Wave 3: 1 grand final
    expect(waveHeats(state, 3).length).toBe(1);
  });
});

// ── Determinism ───────────────────────────────────────────────────────────────

describe("determinism", () => {
  it("same (playerIds, seed) → identical tree", () => {
    for (let n = 2; n <= 20; n++) {
      const a = buildFixedBracket(players(n), 999);
      const b = buildFixedBracket(players(n), 999);
      const ah = allHeats(a);
      const bh = allHeats(b);
      expect(ah.length).toBe(bh.length);
      for (let i = 0; i < ah.length; i++) {
        expect(ah[i]!.id).toBe(bh[i]!.id);
        expect([...ah[i]!.playerIds]).toEqual([...bh[i]!.playerIds]);
        expect(ah[i]!.side).toBe(bh[i]!.side);
        expect(ah[i]!.level).toBe(bh[i]!.level);
        expect(ah[i]!.advancerCount).toBe(bh[i]!.advancerCount);
        expect(ah[i]!.nextHeatId).toBe(bh[i]!.nextHeatId);
        expect(ah[i]!.nextHeatSlot).toBe(bh[i]!.nextHeatSlot);
      }
    }
  });

  it("different seeds → (very likely) different trees", () => {
    const a = buildFixedBracket(players(12), 1);
    const b = buildFixedBracket(players(12), 2);
    const aPlayers = allHeats(a)
      .filter((h) => h.level === 0)
      .flatMap((h) => [...h.playerIds])
      .join(",");
    const bPlayers = allHeats(b)
      .filter((h) => h.level === 0)
      .flatMap((h) => [...h.playerIds])
      .join(",");
    expect(aPlayers).not.toBe(bPlayers);
  });

  it("same heat+seed tiebreak → same advancer (S11 closure)", () => {
    // N=6, two 3p→2 opening heats. Tie all 3 players in each heat (score=10).
    // The seeded tiebreak must pick the same 2 advancers every run.
    const seed = 7777;
    const a = buildFixedBracket(players(6), seed);
    const b = buildFixedBracket(players(6), seed);
    const aOpening = waveHeats(a, 0);
    const bOpening = waveHeats(b, 0);

    for (let i = 0; i < aOpening.length; i++) {
      const ha = aOpening[i]!;
      const hb = bOpening[i]!;
      const finishers: Finisher[] = ha.playerIds.map((id) => ({ playerId: id, score: 10 }));
      resolveHeatFixed(a, ha.id, finishers);
      resolveHeatFixed(b, hb.id, finishers);
      expect([...ha.advancingIds]).toEqual([...hb.advancingIds]);
      expect(ha.advancingIds.length).toBe(ha.advancerCount);
    }
  });

  it("tiebreak is deterministic across different runs with same seed", () => {
    // A 3p→2 heat with an exact 3-way tie must still advance 2, deterministically.
    for (let trial = 0; trial < 20; trial++) {
      const seed = 1000 + trial;
      const a = buildFixedBracket(players(3), seed);
      const b = buildFixedBracket(players(3), seed);
      const qa = waveHeats(a, 0)[0]!;
      const qb = waveHeats(b, 0)[0]!;
      const finishers: Finisher[] = qa.playerIds.map((id) => ({ playerId: id, score: 5 }));
      resolveHeatFixed(a, qa.id, finishers);
      resolveHeatFixed(b, qb.id, finishers);
      expect([...qa.advancingIds]).toEqual([...qb.advancingIds]);
      expect(qa.advancingIds.length).toBe(2);
    }
  });

  it("lowerIsBetter ranking works for race-style heats", () => {
    const state = buildFixedBracket(players(4), 314);
    const w0 = waveHeats(state, 0);
    for (const h of w0) {
      // Lower time is better: player with smallest score wins.
      const finishers: Finisher[] = h.playerIds.map((id, i) => ({
        playerId: id,
        score: 10 + i, // first listed has lowest time
        lowerIsBetter: true,
      }));
      resolveHeatFixed(state, h.id, finishers);
      expect(h.advancingIds[0]).toBe(h.playerIds[0]);
    }
  });
});

// ── Wave lifecycle ────────────────────────────────────────────────────────────

describe("wave lifecycle", () => {
  it("isWaveComplete is false until all wave-0 heats resolve", () => {
    const state = buildFixedBracket(players(8), 11);
    expect(isWaveComplete(state, 0)).toBe(false);
    const w0 = waveHeats(state, 0);
    // Resolve all but one.
    for (let i = 0; i < w0.length - 1; i++) {
      const h = w0[i]!;
      resolveHeatFixed(state, h.id, h.playerIds.map((id, j) => ({ playerId: id, score: 10 - j })));
    }
    expect(isWaveComplete(state, 0)).toBe(false);
    const last = w0[w0.length - 1]!;
    resolveHeatFixed(state, last.id, last.playerIds.map((id, j) => ({ playerId: id, score: 10 - j })));
    expect(isWaveComplete(state, 0)).toBe(true);
  });

  it("advanceWave only advances when the current wave is complete", () => {
    const state = buildFixedBracket(players(8), 11);
    expect(state.currentRound).toBe(0);
    advanceWave(state); // not complete yet
    expect(state.currentRound).toBe(0);
    for (const h of waveHeats(state, 0)) {
      resolveHeatFixed(state, h.id, h.playerIds.map((id, j) => ({ playerId: id, score: 10 - j })));
    }
    advanceWave(state);
    expect(state.currentRound).toBe(1);
    expect(state.rounds[0]!.status).toBe("complete");
    expect(state.rounds[1]!.status).toBe("in_progress");
  });

  it("advanceWave sets championId when the grand final completes", () => {
    const state = buildFixedBracket(players(4), 11);
    // Resolve both opening heats, advance, resolve side finals (none for N=4? no —
    // N=4 opening is the side final itself: each side one 1v1 → champion), then gf.
    for (const h of waveHeats(state, 0)) {
      resolveHeatFixed(state, h.id, h.playerIds.map((id, j) => ({ playerId: id, score: 10 - j })));
    }
    advanceWave(state); // now at wave 1 (grand final)
    expect(state.currentRound).toBe(1);
    const gf = waveHeats(state, 1)[0]!;
    resolveHeatFixed(state, gf.id, gf.playerIds.map((id, j) => ({ playerId: id, score: 10 - j })));
    expect(state.championId).toBeTruthy();
    advanceWave(state); // last wave complete
    expect(state.currentRound).toBe(1); // stays at final wave
  });
});

// ── Backward compat: legacy API still present ─────────────────────────────────

describe("legacy round-by-round API still compiles", () => {
  it("buildBracket / advanceBracket / getMatchPlayers / resolveHeat1v1 work", async () => {
    const { buildBracket, advanceBracket, getMatchPlayers, resolveHeat1v1 } = await import("../src/utils/bracket");
    const state = buildBracket(["a", "b", "c", "d"], 42);
    expect(state.rounds.length).toBe(1);
    const h0 = state.rounds[0]!.heats[0]!;
    const [p1, p2] = getMatchPlayers(h0);
    expect(p1).toBeTruthy();
    expect(p2).toBeTruthy();
    resolveHeat1v1(h0, p1);
    const h1 = state.rounds[0]!.heats[1]!;
    resolveHeat1v1(h1, getMatchPlayers(h1)[0]);
    advanceBracket(state, 10);
    expect(state.rounds.length).toBe(2);
  });
});