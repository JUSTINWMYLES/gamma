import { describe, expect, it } from "vitest";
import { createEmptyIconDesign, parseIconDesign, serializeIconDesign } from "../../client/shared/playerIconDesign";
import { GammaRoom } from "../src/rooms/GammaRoom";
import { initGammaRoomFields } from "./helpers/gammaRoomHarness";
import { MAX_ICON_DESIGN_STORED_LENGTH, MAX_ICON_TOTAL_POINTS } from "../src/utils/playerIconDesign";

function createRoomHarness(phase: string = "lobby") {
  const handlers = new Map<string, (client: { sessionId: string }, data: any) => void>();
  const player = {
    id: "p1",
    name: "Player 1",
    iconEmoji: "",
    iconText: "",
    iconBgColor: "",
    iconDesign: "",
    isConnected: true,
  };

  const room = Object.create(GammaRoom.prototype) as any;
  room.state = {
    phase,
    players: new Map([[player.id, player]]),
  };
  room.onMessage = (type: string, handler: (client: { sessionId: string }, data: any) => void) => {
    handlers.set(type, handler);
  };
  // Instance fields normally initialised by the GammaRoom constructor, which
  // Object.create() skips. customize_player now throttles via customizeLastAt.
  room.customizeLastAt = new Map();
  initGammaRoomFields(room);

  room._registerMessages();

  return {
    player,
    handlers,
    client: { sessionId: player.id },
  };
}

function createLargeDesignJson(pointCount: number): string {
  return JSON.stringify({
    version: 1,
    bgColor: "#123456",
    strokes: [
      {
        color: "#ffffff",
        size: 8,
        points: Array.from({ length: pointCount }, (_, index) => ({
          x: index % 100,
          y: (index * 7) % 100,
        })),
      },
    ],
    stickers: [],
    text: null,
  });
}

describe("GammaRoom player icon customization", () => {
  it("accepts compact v2 icon JSON and stores it compact (SRV-02)", () => {
    const { player, handlers, client } = createRoomHarness();
    const customizePlayer = handlers.get("customize_player");
    const compactDesign = createEmptyIconDesign("#abcdef");

    compactDesign.strokes = [
      {
        color: "#112233",
        size: 8,
        points: [
          { x: 10, y: 20 },
          { x: 30, y: 40 },
        ],
      },
    ];
    compactDesign.stickers = [{ emoji: "🔥", x: 12, y: 34, size: 30 }];
    compactDesign.text = { value: "NEWS", color: "#445566", size: 24, x: 60, y: 70 };

    expect(customizePlayer).toBeTypeOf("function");

    customizePlayer?.(client, {
      iconBgColor: "#abcdef",
      iconDesign: serializeIconDesign(compactDesign),
    });

    expect(player.iconBgColor).toBe("#abcdef");
    // Stored in the compact v2 wire format — no verbose expansion.
    const raw = JSON.parse(player.iconDesign);
    expect(raw.v).toBe(2);
    expect(raw).not.toHaveProperty("strokes");
    // …and it round-trips through the client parser to the same design.
    expect(parseIconDesign(player.iconDesign)).toMatchObject({
      bgColor: "#abcdef",
      strokes: [{ color: "#112233", size: 8, points: [{ x: 10, y: 20 }, { x: 30, y: 40 }] }],
      stickers: [{ emoji: "🔥", x: 12, y: 34, size: 30 }],
      text: { value: "NEWS", color: "#445566", size: 24, x: 60, y: 70 },
    });
  });

  it("caps total points and stored size for large designs (SRV-02)", () => {
    const { player, handlers, client } = createRoomHarness();
    const customizePlayer = handlers.get("customize_player");
    const design = createEmptyIconDesign("#123456");
    for (let s = 0; s < 3; s++) {
      design.strokes.push({
        color: "#ffffff",
        size: 6,
        points: Array.from({ length: 2_048 }, (_, i) => ({ x: (i * 13 + s) % 100, y: (i * 7) % 100 })),
      });
    }
    const compact = JSON.stringify({
      v: 2,
      b: design.bgColor,
      s: design.strokes.map((st) => [
        st.color,
        st.size,
        st.points.map((p) => (Math.round(p.x * 4) * 401 + Math.round(p.y * 4)).toString(36)).join("."),
      ]),
    });

    customizePlayer?.(client, { iconDesign: compact });

    expect(player.iconDesign.length).toBeGreaterThan(0);
    expect(player.iconDesign.length).toBeLessThanOrEqual(MAX_ICON_DESIGN_STORED_LENGTH);
    const parsed = parseIconDesign(player.iconDesign);
    const totalPoints = parsed?.strokes.reduce((n, st) => n + st.points.length, 0) ?? 0;
    expect(totalPoints).toBe(MAX_ICON_TOTAL_POINTS);
  });

  it("rejects oversized icon payloads before parsing them (SRV-02)", () => {
    const { player, handlers, client } = createRoomHarness();
    const customizePlayer = handlers.get("customize_player");
    player.iconDesign = "";
    customizePlayer?.(client, { iconDesign: createLargeDesignJson(5_000) });
    expect(player.iconDesign).toBe("");
  });

  it("replaces non-hex colors inside the design with defaults (SRV-20)", () => {
    const { player, handlers, client } = createRoomHarness();
    const customizePlayer = handlers.get("customize_player");
    customizePlayer?.(client, {
      iconDesign: JSON.stringify({
        version: 1,
        bgColor: "#000;mask:url(//evil.example/x)",
        strokes: [{ color: "red;scale:60", size: 6, points: [{ x: 1, y: 2 }] }],
        stickers: [],
        text: { value: "HI", color: "expression(alert(1))", size: 20, x: 50, y: 50 },
      }),
    });
    const parsed = parseIconDesign(player.iconDesign);
    expect(parsed?.bgColor).toMatch(/^#[0-9a-f]{6}$/i);
    expect(parsed?.strokes[0]?.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(parsed?.text?.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(player.iconDesign).not.toMatch(/mask|scale|expression/);
  });

  it("leaves the previous saved icon intact when new icon JSON is invalid", () => {
    const { player, handlers, client } = createRoomHarness();
    const customizePlayer = handlers.get("customize_player");
    const previousDesign = JSON.stringify({
      version: 1,
      bgColor: "#222222",
      strokes: [],
      stickers: [],
      text: null,
    });

    player.iconDesign = previousDesign;

    customizePlayer?.(client, {
      iconDesign: '{"version":1,"bgColor":"#bad"',
    });

    expect(player.iconDesign).toBe(previousDesign);
    expect(() => JSON.parse(player.iconDesign)).not.toThrow();
  });

  it("allows player icon updates after the lobby for in-game reconnect UX", () => {
    const { player, handlers, client } = createRoomHarness("in_round");
    const customizePlayer = handlers.get("customize_player");

    customizePlayer?.(client, {
      iconEmoji: "🎯",
      iconText: "GO",
      iconBgColor: "#123abc",
    });

    expect(player.iconEmoji).toBe("🎯");
    expect(player.iconText).toBe("GO");
    expect(player.iconBgColor).toBe("#123abc");
  });
});
