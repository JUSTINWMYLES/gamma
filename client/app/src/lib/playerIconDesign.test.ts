import { describe, expect, it } from "vitest";
import {
  MAX_ICON_DESIGN_SERIALIZED_LENGTH,
  createEmptyIconDesign,
  designFromPlayer,
  getIconStrokeRenderWidth,
  isSafeIconColor,
  parseIconDesign,
  readableTextOn,
  serializeIconDesign,
} from "../../../shared/playerIconDesign";

describe("getIconStrokeRenderWidth", () => {
  it("matches the editor stroke scale used by saved icon drawings", () => {
    expect(getIconStrokeRenderWidth(4)).toBe(1);
    expect(getIconStrokeRenderWidth(8)).toBe(2);
    expect(getIconStrokeRenderWidth(12)).toBe(3);
    expect(getIconStrokeRenderWidth(18)).toBe(4.5);
  });

  it("clamps extreme brush sizes to the supported render range", () => {
    expect(getIconStrokeRenderWidth(0)).toBe(0.5);
    expect(getIconStrokeRenderWidth(100)).toBe(6);
  });
});

describe("player icon serialization", () => {
  it("emits compact v2 JSON and parses it back", () => {
    const design = createEmptyIconDesign("#abcdef");
    design.strokes = [
      {
        color: "#112233",
        size: 8,
        points: [
          { x: 10, y: 20 },
          { x: 30, y: 40 },
        ],
      },
    ];
    design.stickers = [
      {
        emoji: "🔥",
        x: 12,
        y: 34,
        size: 30,
      },
    ];
    design.text = {
      value: "NEWS",
      color: "#445566",
      size: 24,
      x: 60,
      y: 70,
    };

    const serialized = serializeIconDesign(design);
    const compact = JSON.parse(serialized);
    const parsed = parseIconDesign(serialized);

    expect(compact).toMatchObject({
      v: 2,
      b: "#abcdef",
    });
    expect(compact.s).toHaveLength(1);
    expect(compact.k).toEqual([["🔥", 12, 34, 30]]);
    expect(compact.t).toEqual(["NEWS", "#445566", 24, 60, 70]);

    expect(parsed).toMatchObject({
      version: 1,
      bgColor: "#abcdef",
      strokes: [
        {
          color: "#112233",
          size: 8,
          points: [
            { x: 10, y: 20 },
            { x: 30, y: 40 },
          ],
        },
      ],
      stickers: [
        {
          emoji: "🔥",
          x: 12,
          y: 34,
          size: 30,
        },
      ],
      text: {
        value: "NEWS",
        color: "#445566",
        size: 24,
        x: 60,
        y: 70,
      },
    });
  });

  it("keeps dense drawings under the serialized length limit", () => {
    const denseDesign = createEmptyIconDesign("#123456");
    denseDesign.strokes = [
      {
        color: "#ffffff",
        size: 8,
        points: Array.from({ length: 1_800 }, (_, index) => ({
          x: (index * 7) % 100,
          y: (index * 11) % 100,
        })),
      },
    ];

    const serialized = serializeIconDesign(denseDesign);
    const parsed = parseIconDesign(serialized);

    expect(serialized.length).toBeLessThanOrEqual(MAX_ICON_DESIGN_SERIALIZED_LENGTH);
    expect(parsed?.bgColor).toBe("#123456");
    expect(parsed?.strokes).toHaveLength(1);
    expect((parsed?.strokes[0]?.points.length ?? 0) > 1).toBe(true);
  });

  it("preserves single-point dot strokes through round-trip serialization", () => {
    const dotDesign = createEmptyIconDesign();
    dotDesign.strokes = [
      {
        color: "#ffffff",
        size: 10,
        points: [{ x: 50, y: 50 }],
      },
    ];

    const parsed = parseIconDesign(serializeIconDesign(dotDesign));

    expect(parsed?.strokes).toHaveLength(1);
    expect(parsed?.strokes[0]?.points).toEqual([{ x: 50, y: 50 }]);
  });

  it("remains backward-compatible with the legacy JSON icon format", () => {
    const legacyDesign = JSON.stringify({
      version: 1,
      bgColor: "#abcdef",
      strokes: [
        {
          color: "#000000",
          size: 6,
          points: [
            { x: 10, y: 20 },
            { x: 30, y: 40 },
          ],
        },
      ],
      stickers: [],
      text: null,
    });

    const parsed = parseIconDesign(legacyDesign);

    expect(parsed?.bgColor).toBe("#abcdef");
    expect(parsed?.strokes).toHaveLength(1);
    expect(parsed?.strokes[0]?.points).toEqual([
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ]);
  });
});

describe("icon colour validation (CLI-06)", () => {
  it("accepts only strict hex colours", () => {
    for (const ok of ["#fff", "#A1b2C3", "#11223344"]) expect(isSafeIconColor(ok)).toBe(true);
    for (const bad of ["red", "#12", "#000;scale:60", "#ggg", "url(x)", 5, null, undefined]) {
      expect(isSafeIconColor(bad)).toBe(false);
    }
  });

  it("replaces injected colours in saved designs with defaults", () => {
    const design = parseIconDesign(JSON.stringify({
      v: 2,
      b: "#000;mask:url(//evil.example/x)",
      s: [["red;scale:60", 6, "a.b"]],
      t: ["HI", "expression(alert(1))", 20, 50, 50],
    }));
    expect(design?.bgColor).toMatch(/^#[0-9a-f]{6}$/i);
    for (const stroke of design?.strokes ?? []) expect(isSafeIconColor(stroke.color)).toBe(true);
    expect(isSafeIconColor(design?.text?.color)).toBe(true);
  });

  it("ignores an unsafe iconBgColor on the player", () => {
    const design = designFromPlayer({ iconDesign: "", iconEmoji: "", iconText: "", iconBgColor: "#000;scale:60" });
    expect(isSafeIconColor(design.bgColor)).toBe(true);
  });

  it("treats non-finite numbers as the minimum instead of NaN", () => {
    const design = parseIconDesign(JSON.stringify({
      version: 1, bgColor: "#123456", strokes: [{ color: "#ffffff", size: "big", points: [{ x: "1e999", y: null }] }], stickers: [], text: null,
    }));
    expect(design?.strokes[0]?.size).toBe(2);
    expect(Number.isFinite(design?.strokes[0]?.points[0]?.x)).toBe(true);
  });
});

describe("readableTextOn (fallback initial contrast)", () => {
  it("keeps white text on the default indigo and other dark circles", () => {
    expect(readableTextOn("#6366f1")).toBe("#ffffff");
    expect(readableTextOn("#000")).toBe("#ffffff");
    expect(readableTextOn("#7c3aed")).toBe("#ffffff");
  });
  it("switches to dark text on light circles", () => {
    expect(readableTextOn("#ffffff")).toBe("#16141f");
    expect(readableTextOn("#fde68a")).toBe("#16141f");
    expect(readableTextOn("#7dd3fc")).toBe("#16141f");
  });
  it("falls back to white for anything that isn't strict hex", () => {
    expect(readableTextOn("red")).toBe("#ffffff");
    expect(readableTextOn("url(x)")).toBe("#ffffff");
  });
});
