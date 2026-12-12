/**
 * client/app/src/lib/clientUpdate.ts
 *
 * What the "Please update Gamma" screen offers (LAUNCH-04). The server's
 * MIN_CLIENT_VERSION and store links come from GET /api/client-config; the
 * platform comes from lib/native.ts. iOS goes to APP_STORE_URL, Android to
 * PLAY_STORE_URL; the web build is always current, so a web player is told
 * to reload instead.
 */
import type { ClientConfigInfo } from "../../../shared/colyseusClient";

export type AppPlatform = "ios" | "android" | "web";

export interface ClientUpdatePrompt {
  platform: AppPlatform;
  /** Store page to open, or null (web, or the server named none). */
  storeUrl: string | null;
  /** The server's minimum, when known. */
  minVersion: string | null;
  /** This build's version ("" when unknown). */
  currentVersion: string;
}

/** Only links a store button may open: https, or the stores' own schemes. */
export function isSafeStoreUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    return ["https:", "itms-apps:", "market:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** The store link for this platform, if the server named a usable one. */
export function storeUrlFor(platform: AppPlatform, config: ClientConfigInfo | null): string | null {
  const url = platform === "ios" ? config?.appStoreUrl : platform === "android" ? config?.playStoreUrl : null;
  return isSafeStoreUrl(url) ? url : null;
}

export function buildUpdatePrompt(
  platform: AppPlatform,
  config: ClientConfigInfo | null,
  currentVersion: string,
): ClientUpdatePrompt {
  return {
    platform,
    storeUrl: storeUrlFor(platform, config),
    minVersion: config?.minClientVersion ?? null,
    currentVersion,
  };
}

/** The store's name as players know it. */
export function storeName(platform: AppPlatform): string {
  return platform === "ios" ? "the App Store" : platform === "android" ? "Google Play" : "";
}
