/**
 * client/app/src/lib/colyseusClient.test.ts
 *
 * Unit coverage for the server-URL normalization used by the Server settings
 * screen (mobile-app-design §6.2). The full resolver is async and touches
 * native Preferences / localStorage, so we test the pure normalization here.
 */

import { describe, expect, it } from "vitest";
import { normalizeServerUrl } from "../../../shared/colyseusClient";

describe("normalizeServerUrl (§6.2)", () => {
  it("leaves an explicit ws:// URL unchanged (strips trailing slash)", () => {
    expect(normalizeServerUrl("ws://192.168.1.5:2567")).toBe("ws://192.168.1.5:2567");
    expect(normalizeServerUrl("ws://192.168.1.5:2567/")).toBe("ws://192.168.1.5:2567");
  });

  it("leaves an explicit wss:// URL unchanged", () => {
    expect(normalizeServerUrl("wss://gammagames.xyz/ws")).toBe("wss://gammagames.xyz/ws");
  });

  it("maps https:// to wss://", () => {
    expect(normalizeServerUrl("https://games.example.com")).toBe("wss://games.example.com");
  });

  it("maps http:// to ws://", () => {
    expect(normalizeServerUrl("http://192.168.1.5:2567")).toBe("ws://192.168.1.5:2567");
  });

  it("turns a bare LAN host:port into ws://host:port", () => {
    expect(normalizeServerUrl("192.168.1.5:2567")).toBe("ws://192.168.1.5:2567");
    expect(normalizeServerUrl("localhost:2567")).toBe("ws://localhost:2567");
  });

  it("turns a bare LAN host without a port into ws://host:2567", () => {
    expect(normalizeServerUrl("192.168.1.5")).toBe("ws://192.168.1.5:2567");
  });

  it("turns a public hostname without a port into wss://host/ws", () => {
    expect(normalizeServerUrl("games.example.com")).toBe("wss://games.example.com/ws");
  });

  it("returns empty string for blank input", () => {
    expect(normalizeServerUrl("   ")).toBe("");
  });
});
