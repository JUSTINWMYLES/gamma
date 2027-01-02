/**
 * Tests for client/app/src/lib/native.ts — the pure parts of the native shell
 * integration (deep-link parsing and the back-button handler stack). Every
 * plugin call is a no-op on the web, which is what jsdom reports.
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import {
  dispatchBackButton,
  extractJoinCode,
  getAppCheckToken,
  isNativeApp,
  pushBackHandler,
  sanitizeRoomCode,
  shareInvite,
} from "./native";

describe("extractJoinCode", () => {
  it("reads the custom scheme in both shapes", () => {
    expect(extractJoinCode("gammaparty://join/abcd")).toBe("ABCD");
    expect(extractJoinCode("gammaparty://join?code=wxyz")).toBe("WXYZ");
  });

  it("reads the web join link the TV QR code encodes", () => {
    expect(extractJoinCode("https://gammagames.xyz/?join=ab12")).toBe("AB12");
  });

  it("ignores links without a usable room code", () => {
    expect(extractJoinCode("gammaparty://settings")).toBe("");
    expect(extractJoinCode("https://gammagames.xyz/roadmap.html")).toBe("");
    expect(extractJoinCode("https://gammagames.xyz/?join=ab")).toBe("");
    expect(extractJoinCode("not a url")).toBe("");
  });
});

describe("sanitizeRoomCode", () => {
  it("strips separators and upper-cases", () => {
    expect(sanitizeRoomCode(" ab-cd ")).toBe("ABCD");
    expect(sanitizeRoomCode("toolongcode1")).toBe("");
    expect(sanitizeRoomCode(null)).toBe("");
  });
});

describe("back button handler stack", () => {
  it("runs the newest handler first and stops at the first that handles it", () => {
    const calls: string[] = [];
    const offScreen = pushBackHandler(() => { calls.push("screen"); return true; });
    const offDialog = pushBackHandler(() => { calls.push("dialog"); return true; });
    expect(dispatchBackButton()).toBe(true);
    expect(calls).toEqual(["dialog"]);

    offDialog();
    expect(dispatchBackButton()).toBe(true);
    expect(calls).toEqual(["dialog", "screen"]);
    offScreen();
  });

  it("falls through handlers that decline, and reports unhandled presses", () => {
    const off = pushBackHandler(() => false);
    expect(dispatchBackButton()).toBe(false);
    off();
    expect(dispatchBackButton()).toBe(false);
  });
});

describe("shareInvite on the web", () => {
  it("is not the native app in jsdom", () => {
    expect(isNativeApp).toBe(false);
  });

  it("falls back to copying the link when Web Share is unavailable", async () => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => { copied = text; } },
    });
    const result = await shareInvite({ title: "Join", text: "Join my room", url: "https://gammagames.xyz/?join=ABCD" });
    expect(result).toBe("copied");
    expect(copied).toBe("https://gammagames.xyz/?join=ABCD");
  });
});

describe("getAppCheckToken on the web", () => {
  it("returns null without throwing when not running in native shell", async () => {
    expect(await getAppCheckToken()).toBeNull();
    expect(await getAppCheckToken({ forceRefresh: true })).toBeNull();
  });
});
