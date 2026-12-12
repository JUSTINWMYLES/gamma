/**
 * LAUNCH-04: which store the update screen points at, and which links it may open.
 */
import { describe, expect, it } from "vitest";
import { buildUpdatePrompt, isSafeStoreUrl, storeName, storeUrlFor } from "./clientUpdate";

const config = {
  minClientVersion: "1.2.0",
  appStoreUrl: "https://apps.apple.com/app/id123",
  playStoreUrl: "https://play.google.com/store/apps/details?id=com.gamma.party",
};

describe("storeUrlFor", () => {
  it("picks the store for the platform; the web gets none", () => {
    expect(storeUrlFor("ios", config)).toBe(config.appStoreUrl);
    expect(storeUrlFor("android", config)).toBe(config.playStoreUrl);
    expect(storeUrlFor("web", config)).toBeNull();
    expect(storeUrlFor("ios", null)).toBeNull();
  });

  it("refuses links a button should never open", () => {
    expect(storeUrlFor("ios", { ...config, appStoreUrl: "javascript:alert(1)" })).toBeNull();
    expect(storeUrlFor("android", { ...config, playStoreUrl: "http://play.google.com/x" })).toBeNull();
    expect(isSafeStoreUrl("itms-apps://apps.apple.com/app/id1")).toBe(true);
    expect(isSafeStoreUrl("market://details?id=x")).toBe(true);
    expect(isSafeStoreUrl("not a url")).toBe(false);
    expect(isSafeStoreUrl(null)).toBe(false);
  });
});

describe("buildUpdatePrompt", () => {
  it("carries the platform, store link and both versions", () => {
    expect(buildUpdatePrompt("android", config, "1.0.0")).toEqual({
      platform: "android",
      storeUrl: config.playStoreUrl,
      minVersion: "1.2.0",
      currentVersion: "1.0.0",
    });
  });

  it("works before the server's config has been read", () => {
    expect(buildUpdatePrompt("ios", null, "1.0.0")).toEqual({
      platform: "ios",
      storeUrl: null,
      minVersion: null,
      currentVersion: "1.0.0",
    });
  });

  it("names the stores", () => {
    expect(storeName("ios")).toBe("the App Store");
    expect(storeName("android")).toBe("Google Play");
    expect(storeName("web")).toBe("");
  });
});
