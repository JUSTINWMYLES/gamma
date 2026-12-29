import { describe, expect, it } from "vitest";
import {
  FLOW_MAX_ML_S,
  FLOW_MIN_ML_S,
  METER_LINE_FRAC,
  MIN_FILL_RATIO,
  READY_RATIO,
  REPORT_CAP_RATIO,
  capReport,
  describeHeatResult,
  dogMessPct,
  dogPoints,
  dogZone,
  flowRate,
  hdsRole,
  heatLengthSecs,
  liveFromResult,
  localEndsAt,
  meterFrac,
  meterLineFrac,
  mergeLive,
  onDog,
  orderSatisfied,
  wantedAndWrong,
  waveTitle,
} from "./hotDogShop";
import type { HdsHeatResultPayload, HdsWaveStartPayload } from "./hotDogShop";

describe("hot dog shop helpers", () => {
  it("maps the lobby time to a 30–45 s heat", () => {
    expect(heatLengthSecs(10)).toBe(30);
    expect(heatLengthSecs(40)).toBe(40);
    expect(heatLengthSecs(300)).toBe(45);
    expect(heatLengthSecs("x")).toBe(40);
  });

  it("scores a dog on the line best and never below 10", () => {
    expect(dogPoints(dogMessPct(48, 0, 48))).toBe(150);
    expect(dogPoints(dogMessPct(48 * 1.1, 0, 48))).toBe(138);
    expect(dogPoints(500)).toBe(10);
  });

  it("serves a hair above the server's line and caps drowned dogs under its limit", () => {
    expect(READY_RATIO).toBeGreaterThan(MIN_FILL_RATIO);
    // Rounding up keeps a dog at the line at the line.
    const atLine = capReport({ ketchup: 23.521, mustard: 23.521, spill: 0 }, 48);
    expect(atLine.ketchup + atLine.mustard).toBeGreaterThanOrEqual(47.04);
    // A drowned dog is scaled back under 4× the line, in proportion.
    const drowned = capReport({ ketchup: 300, mustard: 100, spill: 999 }, 48);
    expect(drowned.ketchup + drowned.mustard).toBeLessThanOrEqual(48 * REPORT_CAP_RATIO);
    expect(drowned.ketchup / drowned.mustard).toBeCloseTo(3, 1);
    expect(drowned.spill).toBeLessThanOrEqual(48 * REPORT_CAP_RATIO);
  });

  it("squirts harder the faster you drag, within the server's flow budget", () => {
    expect(flowRate(0, 400, 1000)).toBeCloseTo(FLOW_MIN_ML_S);
    expect(flowRate(10_000, 400, 1000)).toBeCloseTo(FLOW_MAX_ML_S);
    expect(flowRate(10_000, 400, 0)).toBe(0); // the squeeze ramps up
    expect(flowRate(200, 400, 1000)).toBeLessThan(flowRate(400, 400, 1000));
    expect(FLOW_MAX_ML_S).toBeLessThan(75);
  });

  it("hits the dog's capsule (and follows it as it slides)", () => {
    const zone = dogZone(390, 420);
    expect(onDog(zone.cx, zone.cy, zone)).toBe(true);
    expect(onDog(zone.cx + zone.w * 0.45, zone.cy, zone)).toBe(true);
    expect(onDog(zone.cx, zone.cy + zone.h, zone)).toBe(false);
    expect(onDog(zone.cx + zone.w, zone.cy, zone)).toBe(false);
    expect(onDog(zone.cx + 200, zone.cy, zone, 1, 200)).toBe(true);
  });

  it("puts the fill line two thirds along the meter", () => {
    expect(METER_LINE_FRAC).toBeCloseTo(2 / 3);
    expect(meterFrac(1)).toBeCloseTo(2 / 3);
    expect(meterFrac(9)).toBe(1);
  });

  it("never rewinds a live count on a late packet", () => {
    let t = mergeLive({}, { heats: [{ matchId: "m", players: [{ playerId: "a", served: 3, score: 400, fill: 0.5, neat: 90 }] }] });
    t = mergeLive(t, { heats: [{ matchId: "m", players: [{ playerId: "a", served: 2, score: 300, fill: 0.1, neat: 95 }] }] });
    expect(t.m.a.served).toBe(3);
    const result: HdsHeatResultPayload = {
      matchId: "m",
      heatId: "h",
      wave: 1,
      practice: false,
      isFinal: false,
      advancerCount: 1,
      advancingIds: ["a"],
      standings: [
        { playerId: "a", name: "Alex", dogs: 4, score: 520, neat: 91, perfects: 2, advanced: true, forfeited: false },
        { playerId: "b", name: "Blair", dogs: 3, score: 380, neat: 80, perfects: 0, advanced: false, forfeited: false },
      ],
      durationMs: 40_000,
      walkover: false,
    };
    t = liveFromResult(t, result);
    expect(t.m.a).toMatchObject({ served: 4, score: 520, fill: 0 });
    expect(describeHeatResult(result)).toBe("Alex beats Blair 520–380");
  });

  it("knows who is playing, waiting or watching", () => {
    const wave: HdsWaveStartPayload = {
      wave: 2,
      totalWaves: 3,
      practice: false,
      heatSecs: 40,
      heats: [{ matchId: "m", heatId: "h", side: "left", playerIds: ["a", "b"], playerNames: ["A", "B"], advancerCount: 1, isFinal: false }],
      byeIds: ["c"],
    };
    expect(hdsRole(wave, "a", false)).toBe("entrant");
    expect(hdsRole(wave, "c", false)).toBe("bye");
    expect(hdsRole(wave, "d", true)).toBe("out");
    expect(hdsRole(wave, "e", false)).toBe("watching");
    expect(waveTitle(3, 3, false)).toBe("Final");
    expect(waveTitle(0, 3, true)).toBe("Practice");
  });

  it("counts down from the server's remaining time, not its clock", () => {
    expect(localEndsAt(5000, 1, 1000)).toBe(6000);
    expect(localEndsAt(undefined, 9000, 1000)).toBe(9000);
  });

  it("shifts the fill line per customer target and checks condiment orders", () => {
    expect(meterLineFrac(24)).toBeLessThan(meterLineFrac(48));
    expect(meterLineFrac(48)).toBeLessThan(meterLineFrac(68));
    expect(wantedAndWrong(30, 10, "ketchup")).toEqual({ wanted: 30, wrong: 10 });
    expect(wantedAndWrong(30, 10, "mustard")).toEqual({ wanted: 10, wrong: 30 });
    expect(wantedAndWrong(30, 10, "both")).toEqual({ wanted: 40, wrong: 0 });
    expect(orderSatisfied(48, 0, { target: 48, order: "ketchup" })).toBe(true);
    expect(orderSatisfied(0, 48, { target: 48, order: "ketchup" })).toBe(false);
    expect(orderSatisfied(48, 0, { target: 48, order: "both" })).toBe(false);
    expect(orderSatisfied(24, 24, { target: 48, order: "both" })).toBe(true);
  });
});
