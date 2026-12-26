/**
 * client/app/src/lib/turnstile.ts
 *
 * Runtime loader and config reader for optional Cloudflare Turnstile
 * verification on room creation (issue #27).
 *
 * When `window.__GAMMA_CONFIG__.turnstileSiteKey` is empty/unset—or when
 * running inside a Capacitor native WebView—nothing is loaded and room
 * creation proceeds without a widget.
 */
import { Capacitor } from "@capacitor/core";

export const TURNSTILE_SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

export interface TurnstileRenderOptions {
  sitekey: string;
  theme?: "light" | "dark" | "auto";
  callback?: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: (errorCode?: string) => void;
}

export interface TurnstileApi {
  render: (container: HTMLElement | string, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

/**
 * Returns the configured Turnstile site key for web browsers, or `""` when
 * Turnstile is disabled or running in a Capacitor native WebView.
 */
export function getTurnstileSiteKey(): string {
  if (typeof window === "undefined") return "";
  if (Capacitor.isNativePlatform()) return "";
  const raw = window.__GAMMA_CONFIG__?.turnstileSiteKey;
  return typeof raw === "string" ? raw.trim() : "";
}

let loadPromise: Promise<TurnstileApi> | null = null;

/**
 * Lazily loads Cloudflare's Turnstile script (explicit-render mode) once and
 * resolves to `window.turnstile`. Clears the cached promise on failure so a
 * subsequent mount can retry.
 */
export function loadTurnstileApi(): Promise<TurnstileApi> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.reject(new Error("Turnstile requires a browser environment."));
  }
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const fail = (message: string) => {
      loadPromise = null;
      reject(new Error(message));
    };

    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_URL}"]`,
    );
    const onLoad = () => {
      if (window.turnstile) resolve(window.turnstile);
      else fail("Turnstile loaded without exposing window.turnstile.");
    };
    const onError = () => {
      script.remove();
      fail("Could not load Cloudflare Turnstile.");
    };

    const script = existing ?? document.createElement("script");
    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });
    if (!existing) {
      script.src = TURNSTILE_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
  });

  return loadPromise;
}

/** Reset cached loader state (unit tests only). */
export function _resetTurnstileLoaderForTests(): void {
  loadPromise = null;
}
