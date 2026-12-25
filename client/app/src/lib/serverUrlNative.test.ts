/**
 * client/app/src/lib/serverUrlNative.test.ts
 *
 * Inside the native app the WebView's own origin (capacitor://localhost,
 * https://localhost) is not a game server: with no stored override and no
 * baked-in VITE_SERVER_URL the resolver must fall back to the hosted server.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: { ...actual.Capacitor, isNativePlatform: () => true, getPlatform: () => "android" },
  };
});

vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    get: vi.fn(async () => ({ value: null })),
    set: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  },
}));

describe("server URL resolution in the native app", () => {
  it("uses the hosted server instead of the WebView origin", async () => {
    const { getServerUrl, HOSTED_SERVER_URL } = await import("../../../shared/colyseusClient");
    await expect(getServerUrl()).resolves.toBe(HOSTED_SERVER_URL);
    expect(HOSTED_SERVER_URL).toBe("wss://gammagames.xyz");
  });
});
