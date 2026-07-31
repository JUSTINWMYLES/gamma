/**
 * Theme store — manages light/dark mode preference.
 *
 * - Persists to localStorage as "gamma-theme" ("dark" | "light")
 * - Falls back to system preference (prefers-color-scheme)
 * - Toggles "light" class on <html> element
 */
import { writable } from "svelte/store";

export type Theme = "dark" | "light";

// C26: localStorage access can throw where storage is blocked (disabled
// cookies, some embedded WebViews, sandboxed iframes). These helpers keep the
// theme module — which runs at import time — from throwing and bricking the
// SPA boot. Mirrors the try/catch pattern already used in roomConnector.
function safeGetTheme(): string | null {
  try {
    return localStorage.getItem("gamma-theme");
  } catch {
    return null;
  }
}

function safeSetTheme(value: Theme): void {
  try {
    localStorage.setItem("gamma-theme", value);
  } catch {
    /* storage blocked — keep the in-memory preference only */
  }
}

function getInitialTheme(): Theme {
  if (typeof window === "undefined") return "dark";

  const stored = safeGetTheme();
  if (stored === "dark" || stored === "light") return stored;

  // Fall back to system preference
  if (window.matchMedia?.("(prefers-color-scheme: light)").matches) {
    return "light";
  }
  return "dark";
}

function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  const html = document.documentElement;
  if (theme === "light") {
    html.classList.add("light");
  } else {
    html.classList.remove("light");
  }
}

const initial = getInitialTheme();
applyTheme(initial);

export const theme = writable<Theme>(initial);

/** Subscribe to keep DOM and localStorage in sync. */
theme.subscribe((value) => {
  applyTheme(value);
  safeSetTheme(value);
});

/** Convenience toggle function. */
export function toggleTheme(): void {
  theme.update((t) => (t === "dark" ? "light" : "dark"));
}

/** Convenience: true when in dark mode. */
export const isDark = {
  subscribe(fn: (value: boolean) => void) {
    return theme.subscribe((t) => fn(t === "dark"));
  },
};
