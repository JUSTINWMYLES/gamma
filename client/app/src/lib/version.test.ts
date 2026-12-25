/**
 * client/app/src/lib/version.test.ts
 *
 * Unit coverage for the app↔server version handshake guardrail
 * (mobile-app-design §14.7). Pure semver comparison — no DOM needed.
 */

import { describe, expect, it } from "vitest";
import {
  CLIENT_VERSION,
  isClientUpdateRequired,
  isServerVersionAtLeast,
  isServerVersionCompatible,
  MIN_SERVER_VERSION,
} from "../../../shared/version";
import appPackage from "../../package.json";

describe("isServerVersionAtLeast (§14.7)", () => {
  it("treats equal versions as compatible", () => {
    expect(isServerVersionAtLeast("1.2.3", "1.2.3")).toBe(true);
  });

  it("compares per numeric segment", () => {
    expect(isServerVersionAtLeast("1.2.4", "1.2.3")).toBe(true);
    expect(isServerVersionAtLeast("1.3.0", "1.2.9")).toBe(true);
    expect(isServerVersionAtLeast("1.2.2", "1.2.3")).toBe(false);
    expect(isServerVersionAtLeast("0.9.9", "1.0.0")).toBe(false);
  });

  it("fills missing segments as zero (1.2 >= 1.2.0)", () => {
    expect(isServerVersionAtLeast("1.2", "1.2.0")).toBe(true);
    expect(isServerVersionAtLeast("1.2", "1.2.1")).toBe(false);
  });

  it("treats an empty or unparseable server version as compatible", () => {
    expect(isServerVersionAtLeast("", "1.0.0")).toBe(true);
    expect(isServerVersionAtLeast("   ", "1.0.0")).toBe(true);
    expect(isServerVersionAtLeast("not-a-version", "1.0.0")).toBe(true);
  });
});

describe("isServerVersionCompatible (§14.7)", () => {
  it("accepts a server at or above MIN_SERVER_VERSION", () => {
    expect(isServerVersionCompatible(MIN_SERVER_VERSION)).toBe(true);
    expect(isServerVersionCompatible("99.0.0")).toBe(true);
  });

  it("rejects a server older than MIN_SERVER_VERSION", () => {
    expect(isServerVersionCompatible("0.0.9")).toBe(false);
  });

  it("does not block servers that predate the version field", () => {
    expect(isServerVersionCompatible(undefined)).toBe(true);
    expect(isServerVersionCompatible("")).toBe(true);
  });
});

describe("isClientUpdateRequired (LAUNCH-04)", () => {
  it("is true only when this build is below the server's minimum", () => {
    expect(isClientUpdateRequired("1.2.0", "1.1.9")).toBe(true);
    expect(isClientUpdateRequired("v1.2.0", "1.2.0")).toBe(false);
    expect(isClientUpdateRequired("1.2.0", "1.3.0")).toBe(false);
  });

  it("never asks for an update without both versions", () => {
    expect(isClientUpdateRequired(null, "1.0.0")).toBe(false);
    expect(isClientUpdateRequired(undefined, "1.0.0")).toBe(false);
    expect(isClientUpdateRequired("1.2.0", "")).toBe(false);
    expect(isClientUpdateRequired("latest", "1.0.0")).toBe(false);
    expect(isClientUpdateRequired("1.2.0", "dev")).toBe(false);
  });

  it("knows this build's version from client/app/package.json", () => {
    expect(CLIENT_VERSION).toBe(appPackage.version);
    expect(CLIENT_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});
