/** @vitest-environment jsdom */
/**
 * Issue #47: opt-in TV-only web mode (WEB_VIEWER_ONLY=true) hides player
 * controls on web screens and surfaces safe App Store / Google Play links.
 */
import { afterEach, describe, expect, it } from "vitest";
import RoleSelectScreen from "./RoleSelectScreen.svelte";
import JoinCodeScreen from "./viewer/JoinCodeScreen.svelte";

describe("TV-only web mode screens (issue #47)", () => {
  let target: HTMLElement | null = null;
  let component: { $destroy: () => void } | null = null;

  afterEach(() => {
    component?.$destroy();
    target?.remove();
    component = null;
    target = null;
  });

  function mount<T extends { $destroy: () => void }>(
    Ctor: new (opts: { target: HTMLElement; props?: Record<string, unknown> }) => T,
    props?: Record<string, unknown>,
  ): HTMLElement {
    target = document.createElement("div");
    document.body.appendChild(target);
    component = new Ctor({ target, props });
    return target;
  }

  const q = (t: HTMLElement, id: string) => t.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  it("RoleSelectScreen shows both Player and Big Screen by default", () => {
    const t = mount(RoleSelectScreen);
    expect(q(t, "role-player-btn")).not.toBeNull();
    expect(q(t, "role-viewer-btn")).not.toBeNull();
    expect(q(t, "web-viewer-only-app-card")).toBeNull();
  });

  it("RoleSelectScreen locks out Player and renders validated store links when webViewerOnly=true", () => {
    const t = mount(RoleSelectScreen, {
      webViewerOnly: true,
      appStoreUrl: "https://apps.apple.com/app/id123456",
      playStoreUrl: "javascript:alert(1)",
    });
    expect(q(t, "role-player-btn")).toBeNull();
    expect(q(t, "role-viewer-btn")).not.toBeNull();
    expect(q(t, "web-viewer-only-app-card")).not.toBeNull();
    expect(q(t, "app-store-link")?.getAttribute("href")).toBe("https://apps.apple.com/app/id123456");
    // Unsafe store URLs are rejected by isSafeStoreUrl.
    expect(q(t, "play-store-link")).toBeNull();
  });

  it("JoinCodeScreen shows Back button and web player instructions by default", () => {
    const t = mount(JoinCodeScreen);
    expect(q(t, "store-download-links")).toBeNull();
    expect(t.textContent).toContain("choose Player");
    expect(Array.from(t.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Back")).toBe(true);
  });

  it("JoinCodeScreen shows store links, optional join hint, and hides Back when webViewerOnly=true", () => {
    const t = mount(JoinCodeScreen, {
      webViewerOnly: true,
      appStoreUrl: "https://apps.apple.com/app/id123456",
      playStoreUrl: "https://play.google.com/store/apps/details?id=com.gamma.party",
      joinHintCode: "ABCD",
    });
    expect(q(t, "web-viewer-only-join-hint")?.textContent).toContain("ABCD");
    expect(q(t, "app-store-link")?.getAttribute("href")).toBe("https://apps.apple.com/app/id123456");
    expect(q(t, "play-store-link")?.getAttribute("href")).toBe(
      "https://play.google.com/store/apps/details?id=com.gamma.party",
    );
    expect(Array.from(t.querySelectorAll("button")).some((b) => b.textContent?.trim() === "Back")).toBe(false);
  });
});
