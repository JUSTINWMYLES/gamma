import { describe, expect, it } from "vitest";
import { buildJoinUrl, displayUrl, publicUrlFromServerUrl } from "./joinUrl";

const loc = (origin: string, pathname = "/", protocol = origin.split(":")[0] + ":") => ({ origin, pathname, protocol });

describe("buildJoinUrl (UI-03)", () => {
  it("builds a ?join= deep link on the page's own origin", () => {
    expect(buildJoinUrl("abcd", loc("https://gammagames.xyz"))).toBe("https://gammagames.xyz/?join=ABCD");
    expect(buildJoinUrl("WXYZ", loc("http://192.168.1.5:5173", "/play/"))).toBe("http://192.168.1.5:5173/play/?join=WXYZ");
  });

  it("returns null inside the native app shell (phones can't open capacitor://)", () => {
    expect(buildJoinUrl("ABCD", loc("capacitor://localhost", "/", "capacitor:"))).toBeNull();
  });

  it("uses the connected game server's host inside the native app (Android serves the bundle from https://localhost)", () => {
    const android = loc("https://localhost");
    expect(buildJoinUrl("abcd", android, { native: true, serverUrl: "wss://gammagames.xyz" })).toBe("https://gammagames.xyz/?join=ABCD");
    expect(buildJoinUrl("abcd", android, { native: true, serverUrl: "wss://games.example.com/ws" })).toBe("https://games.example.com/?join=ABCD");
    expect(buildJoinUrl("abcd", loc("capacitor://localhost", "/", "capacitor:"), { native: true, serverUrl: "wss://gammagames.xyz" })).toBe("https://gammagames.xyz/?join=ABCD");
  });

  it("has no invite link in the app until a server is known, or when it is the device itself", () => {
    expect(buildJoinUrl("ABCD", loc("https://localhost"), { native: true, serverUrl: null })).toBeNull();
    expect(buildJoinUrl("ABCD", loc("https://localhost"), { native: true, serverUrl: "ws://localhost:2567" })).toBeNull();
  });

  it("maps a LAN dev server to the Vite dev client on the same machine", () => {
    expect(publicUrlFromServerUrl("ws://192.168.1.5:2567")).toBe("http://192.168.1.5:5173/");
    expect(publicUrlFromServerUrl("ws://box.local")).toBe("http://box.local/");
    expect(publicUrlFromServerUrl("not a url")).toBeNull();
  });

  it("shortens URLs for display", () => {
    expect(displayUrl("https://gammagames.xyz/?join=ABCD")).toBe("gammagames.xyz?join=ABCD");
    expect(displayUrl("https://gammagames.xyz/")).toBe("gammagames.xyz");
  });
});
