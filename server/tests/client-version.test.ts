/**
 * server/tests/client-version.test.ts
 *
 * LAUNCH-04: MIN_CLIENT_VERSION parsing and the "update required" (4013) rule.
 */
import { describe, expect, it, vi } from "vitest";
import { ServerError } from "@colyseus/core";
import {
  assertClientVersionAllowed,
  clientConfigFromEnv,
  clientVersionFromOptions,
  compareSemver,
  isClientVersionAllowed,
  isViewScreenRequest,
  parseSemver,
} from "../src/clientVersion";
import { ERROR_CODE_UPDATE_REQUIRED, UPDATE_REQUIRED_MESSAGE } from "../src/matchmakeRefusals";

const cmp = (a: string, b: string) => Math.sign(compareSemver(parseSemver(a)!, parseSemver(b)!));

describe("semver", () => {
  it("parses release, short, prefixed and pre-release versions", () => {
    expect(parseSemver("1.2.3")?.core).toEqual([1, 2, 3]);
    expect(parseSemver("v2.0")?.core).toEqual([2, 0, 0]);
    expect(parseSemver("3")?.core).toEqual([3, 0, 0]);
    expect(parseSemver("1.2.3-rc.1+build.5")?.pre).toEqual(["rc", "1"]);
    for (const bad of ["", "x", "1.2.3.4", "1..2", "1.2.3-", 1, null, undefined]) {
      expect(parseSemver(bad), String(bad)).toBeNull();
    }
  });

  it("orders versions by precedence", () => {
    expect(cmp("1.2.3", "1.2.3")).toBe(0);
    expect(cmp("1.2.10", "1.2.9")).toBe(1);
    expect(cmp("1.10.0", "1.9.9")).toBe(1);
    expect(cmp("0.9.9", "1.0.0")).toBe(-1);
    expect(cmp("1.2", "1.2.0")).toBe(0);
    expect(cmp("1.2.0-rc.1", "1.2.0")).toBe(-1);
    expect(cmp("1.2.0", "1.2.0-rc.1")).toBe(1);
    expect(cmp("1.2.0-rc.2", "1.2.0-rc.10")).toBe(-1);
    expect(cmp("1.2.0-alpha", "1.2.0-beta")).toBe(-1);
    expect(cmp("1.2.0-1", "1.2.0-alpha")).toBe(-1);
    expect(cmp("1.2.0-alpha", "1.2.0-alpha.1")).toBe(-1);
    expect(cmp("1.2.0+a", "1.2.0+b")).toBe(0);
  });
});

describe("clientConfigFromEnv", () => {
  it("has no minimum, no store links, and webViewerOnly=false by default", () => {
    expect(clientConfigFromEnv({})).toEqual({
      minClientVersion: null,
      appStoreUrl: null,
      playStoreUrl: null,
      webViewerOnly: false,
    });
  });

  it("reads the minimum, store links, and WEB_VIEWER_ONLY flag", () => {
    const cfg = clientConfigFromEnv({
      MIN_CLIENT_VERSION: " v1.4.0 ",
      APP_STORE_URL: "https://apps.apple.com/app/id123456789",
      PLAY_STORE_URL: "https://play.google.com/store/apps/details?id=com.gamma.party",
      WEB_VIEWER_ONLY: "true",
    });
    expect(cfg.minClientVersion).toBe("1.4.0");
    expect(cfg.appStoreUrl).toBe("https://apps.apple.com/app/id123456789");
    expect(cfg.playStoreUrl).toBe("https://play.google.com/store/apps/details?id=com.gamma.party");
    expect(cfg.webViewerOnly).toBe(true);
    expect(clientConfigFromEnv({ WEB_VIEWER_ONLY: "1" }).webViewerOnly).toBe(true);
    expect(clientConfigFromEnv({ WEB_VIEWER_ONLY: "false" }).webViewerOnly).toBe(false);
  });

  it("ignores (with a warning) a minimum or a link it cannot use, rather than crash", () => {
    const warn = vi.fn();
    const cfg = clientConfigFromEnv(
      { MIN_CLIENT_VERSION: "latest", APP_STORE_URL: "javascript:alert(1)", PLAY_STORE_URL: "http://example.com" },
      warn,
    );
    expect(cfg).toEqual({
      minClientVersion: null,
      appStoreUrl: null,
      playStoreUrl: null,
      webViewerOnly: false,
    });
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("accepts the stores' own URL schemes", () => {
    const cfg = clientConfigFromEnv({ APP_STORE_URL: "itms-apps://apps.apple.com/app/id1", PLAY_STORE_URL: "market://details?id=x" });
    expect(cfg.appStoreUrl).toMatch(/^itms-apps:/);
    expect(cfg.playStoreUrl).toMatch(/^market:/);
  });
});

describe("isClientVersionAllowed", () => {
  it("lets everyone in with no minimum", () => {
    expect(isClientVersionAllowed("0.0.1", null)).toBe(true);
  });

  it("refuses builds below the minimum and admits builds at or above it", () => {
    expect(isClientVersionAllowed("1.3.9", "1.4.0")).toBe(false);
    expect(isClientVersionAllowed("1.4.0-rc.1", "1.4.0")).toBe(false);
    expect(isClientVersionAllowed("1.4.0", "1.4.0")).toBe(true);
    expect(isClientVersionAllowed("2.0.0", "1.4.0")).toBe(true);
  });

  it("admits a client that sends no version or an unreadable one", () => {
    expect(isClientVersionAllowed(undefined, "1.4.0")).toBe(true);
    expect(isClientVersionAllowed(null, "1.4.0")).toBe(true);
    expect(isClientVersionAllowed("", "1.4.0")).toBe(true);
    expect(isClientVersionAllowed("dev-build", "1.4.0")).toBe(true);
  });
});

describe("assertClientVersionAllowed", () => {
  const cfg = { minClientVersion: "1.4.0" };

  it("throws 4013 with a readable message for an old player build", () => {
    let error: unknown;
    try {
      assertClientVersionAllowed({ role: "player", clientVersion: "1.0.0" }, cfg);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ServerError);
    expect((error as ServerError).code).toBe(ERROR_CODE_UPDATE_REQUIRED);
    expect((error as ServerError).message).toBe(UPDATE_REQUIRED_MESSAGE);
    expect(UPDATE_REQUIRED_MESSAGE).toMatch(/update/i);
  });

  it("checks reconnect options (no role) the same way", () => {
    expect(() => assertClientVersionAllowed({ reconnectionToken: "t", clientVersion: "1.0.0" }, cfg)).toThrow(ServerError);
    expect(() => assertClientVersionAllowed({ reconnectionToken: "t" }, cfg)).not.toThrow();
  });

  it("never checks a view screen", () => {
    expect(() => assertClientVersionAllowed({ role: "view_screen", clientVersion: "0.0.1" }, cfg)).not.toThrow();
    expect(() => assertClientVersionAllowed({ role: "viewer", clientVersion: "0.0.1" }, cfg)).not.toThrow();
  });

  it("admits a no-version client and anything when no minimum is set", () => {
    expect(() => assertClientVersionAllowed({ role: "player" }, cfg)).not.toThrow();
    expect(() => assertClientVersionAllowed(undefined, cfg)).not.toThrow();
    expect(() => assertClientVersionAllowed({ clientVersion: "0.0.1" }, { minClientVersion: null })).not.toThrow();
  });

  it("reads only sane option values", () => {
    expect(clientVersionFromOptions({ clientVersion: 5 })).toBeNull();
    expect(clientVersionFromOptions({ clientVersion: "9".repeat(65) })).toBeNull();
    expect(clientVersionFromOptions({ clientVersion: "1.2.3" })).toBe("1.2.3");
    expect(isViewScreenRequest({ role: "player" })).toBe(false);
    expect(isViewScreenRequest(null)).toBe(false);
  });
});
