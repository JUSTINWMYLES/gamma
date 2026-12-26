// @vitest-environment jsdom
/**
 * client/app/src/lib/turnstile.test.ts
 *
 * Unit tests for Cloudflare Turnstile client helper and 4016 refusal handling.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Capacitor } from "@capacitor/core";
import {
  _resetTurnstileLoaderForTests,
  getTurnstileSiteKey,
  loadTurnstileApi,
  TURNSTILE_SCRIPT_URL,
  type TurnstileApi,
} from "./turnstile";
import {
  describeError,
  ERROR_CODE_TURNSTILE_FAILED,
  isFatalJoinError,
  TURNSTILE_FAILED_MESSAGE,
} from "./roomConnector";

describe("turnstile helper", () => {
  beforeEach(() => {
    _resetTurnstileLoaderForTests();
    delete window.__GAMMA_CONFIG__;
    delete window.turnstile;
    document.head.innerHTML = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetTurnstileLoaderForTests();
    delete window.__GAMMA_CONFIG__;
    delete window.turnstile;
    document.head.innerHTML = "";
  });

  it("returns empty string when turnstileSiteKey is unset, blank, or running on native Capacitor", () => {
    expect(getTurnstileSiteKey()).toBe("");

    window.__GAMMA_CONFIG__ = { turnstileSiteKey: "   " };
    expect(getTurnstileSiteKey()).toBe("");

    window.__GAMMA_CONFIG__ = { turnstileSiteKey: "0x4AAAAAAA_test_key" };
    expect(getTurnstileSiteKey()).toBe("0x4AAAAAAA_test_key");

    vi.spyOn(Capacitor, "isNativePlatform").mockReturnValue(true);
    expect(getTurnstileSiteKey()).toBe("");
  });

  it("injects the Turnstile script once and resolves with window.turnstile", async () => {
    const mockApi: TurnstileApi = {
      render: vi.fn(() => "widget-1"),
      reset: vi.fn(),
      remove: vi.fn(),
    };

    const p1 = loadTurnstileApi();
    const p2 = loadTurnstileApi();
    expect(p1).toBe(p2);

    const scripts = document.querySelectorAll<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_URL}"]`);
    expect(scripts.length).toBe(1);

    window.turnstile = mockApi;
    scripts[0].dispatchEvent(new Event("load"));

    await expect(p1).resolves.toBe(mockApi);
    await expect(loadTurnstileApi()).resolves.toBe(mockApi);
  });

  it("removes failed script tags and allows a subsequent retry", async () => {
    const p1 = loadTurnstileApi();
    const firstScript = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_URL}"]`);
    expect(firstScript).not.toBeNull();
    firstScript!.dispatchEvent(new Event("error"));

    await expect(p1).rejects.toThrow(/Could not load Cloudflare Turnstile/);
    expect(document.querySelector(`script[src="${TURNSTILE_SCRIPT_URL}"]`)).toBeNull();

    const mockApi: TurnstileApi = { render: vi.fn(() => "w2"), reset: vi.fn(), remove: vi.fn() };
    const p2 = loadTurnstileApi();
    const secondScript = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SCRIPT_URL}"]`);
    expect(secondScript).not.toBeNull();
    window.turnstile = mockApi;
    secondScript!.dispatchEvent(new Event("load"));
    await expect(p2).resolves.toBe(mockApi);
  });
});

describe("Turnstile refusal code 4016 in roomConnector", () => {
  it("treats 4016 as a fatal join error and preserves server or fallback messages", () => {
    const errWithMsg = Object.assign(new Error("Verification is temporarily unavailable — please try again shortly."), {
      code: ERROR_CODE_TURNSTILE_FAILED,
    });
    expect(isFatalJoinError(errWithMsg)).toBe(true);
    expect(describeError(errWithMsg)).toBe("Verification is temporarily unavailable — please try again shortly.");

    const errNoMsg = { code: ERROR_CODE_TURNSTILE_FAILED };
    expect(isFatalJoinError(errNoMsg)).toBe(true);
    expect(describeError(errNoMsg)).toBe(TURNSTILE_FAILED_MESSAGE);
  });
});
