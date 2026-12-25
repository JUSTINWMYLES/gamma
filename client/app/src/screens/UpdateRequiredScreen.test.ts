/** @vitest-environment jsdom */
/**
 * LAUNCH-04: "Please update Gamma" sends an app build to its own store and a
 * web player to a reload, and can always be dismissed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import UpdateRequiredScreen from "./UpdateRequiredScreen.svelte";
import type { ClientUpdatePrompt } from "../lib/clientUpdate";

describe("UpdateRequiredScreen", () => {
  let target: HTMLElement | null = null;
  let component: UpdateRequiredScreen | null = null;

  function mount(prompt: Partial<ClientUpdatePrompt>, reload = vi.fn()) {
    target = document.createElement("div");
    document.body.appendChild(target);
    component = new UpdateRequiredScreen({
      target,
      props: {
        prompt: { platform: "ios", storeUrl: null, minVersion: null, currentVersion: "1.0.0", ...prompt },
        reload,
      },
    });
    return { t: target, reload };
  }

  afterEach(() => {
    component?.$destroy();
    target?.remove();
    component = null;
    target = null;
  });

  const q = (t: HTMLElement, id: string) => t.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

  it("sends an iPhone to the App Store link from the server", () => {
    const { t } = mount({ platform: "ios", storeUrl: "https://apps.apple.com/app/id123", minVersion: "1.2.0" });
    expect(t.querySelector("h2")?.textContent).toBe("Please update Gamma");
    const link = q(t, "update-store-btn") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://apps.apple.com/app/id123");
    expect(link.textContent).toContain("App Store");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(q(t, "update-reload-btn")).toBeNull();
    expect(q(t, "update-required-panel")?.textContent).toContain("You have v1.0.0; this server needs v1.2.0 or newer.");
  });

  it("sends an Android phone to Google Play", () => {
    const { t } = mount({ platform: "android", storeUrl: "https://play.google.com/store/apps/details?id=com.gamma.party" });
    const link = q(t, "update-store-btn") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toContain("play.google.com");
    expect(link.textContent).toContain("Google Play");
    expect(q(t, "update-required-panel")?.textContent).toContain("Google Play");
  });

  it("explains where to update when the server named no store link", () => {
    const { t } = mount({ platform: "android", storeUrl: null });
    expect(q(t, "update-store-btn")).toBeNull();
    expect(q(t, "update-store-hint")?.textContent).toContain("Google Play");
  });

  it("asks a web player to reload instead of visiting a store", () => {
    const { t, reload } = mount({ platform: "web", storeUrl: null });
    expect(q(t, "update-store-btn")).toBeNull();
    expect(q(t, "update-store-hint")).toBeNull();
    expect(q(t, "update-required-panel")?.textContent).toMatch(/reload/i);
    q(t, "update-reload-btn")!.click();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("can be dismissed", () => {
    const { t } = mount({ platform: "ios" });
    const dismissed = vi.fn();
    component!.$on("dismiss", dismissed);
    q(t, "update-dismiss-btn")!.click();
    expect(dismissed).toHaveBeenCalledTimes(1);
  });
});
