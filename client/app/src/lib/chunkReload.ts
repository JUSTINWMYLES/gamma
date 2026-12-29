/**
 * client/app/src/lib/chunkReload.ts
 *
 * Recovery for failed lazy game-chunk dynamic imports.
 *
 * Two real-world failures hit lazy-loaded game chunks:
 *   1. Stale deploy: a phone or TV kept a tab open from an earlier release;
 *      its in-memory bundle asks nginx for `/assets/<Game>-<OLD>.js`, which
 *      now returns 404. Retrying the same `import()` in place can never
 *      succeed — only reloading to fetch the current `/index.html` can.
 *   2. Failed module-map cache (Safari/WebKit): a transient 5G drop during
 *      prefetch caches the rejected `import()` specifier in the page's module
 *      map (and Vite's preload helper leaves failed CSS links marked seen),
 *      so subsequent calls to the same loader reject immediately without
 *      re-fetching. Reloading clears the dead module map while App.svelte's
 *      sessionStorage state automatically reconnects the player to their room
 *      and live round via `reconnectionToken`.
 *
 * To avoid reloading into a browser offline error page or an infinite reload
 * loop, every reload first probes `/index.html` with `cache: "no-store"` and
 * enforces a cooldown stored in `sessionStorage` (guarded for CLI-28).
 */
import { isNativeApp } from "./native";

const STORAGE_KEY = "gamma-chunk-reload-at";
const AUTO_RELOAD_COOLDOWN_MS = 30_000;
const MANUAL_RELOAD_COOLDOWN_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;

const ENTRY_ASSET_RE = /assets\/index-[^"'\s>]+\.js/;

export type IndexProbeResult = "stale" | "fresh" | "offline";
export type ChunkReloadMode = "stale-only" | "auto" | "manual";

export interface ChunkReloadDeps {
  isNative?: boolean;
  isOnline?: () => boolean;
  fetchFn?: typeof fetch;
  readCurrentEntryAsset?: () => string | null;
  readLastReloadAt?: () => number | null;
  writeLastReloadAt?: (ts: number) => void;
  reload?: () => void;
  now?: () => number;
}

let inFlightReload = false;

export function extractEntryAsset(text: string): string | null {
  const match = text.match(ENTRY_ASSET_RE);
  return match ? match[0] : null;
}

function defaultReadCurrentEntryAsset(): string | null {
  if (typeof document === "undefined") return null;
  const scripts = document.querySelectorAll('script[type="module"][src]');
  for (const el of scripts) {
    const src = el.getAttribute("src") ?? "";
    const asset = extractEntryAsset(src);
    if (asset) return asset;
  }
  return null;
}

function defaultReadLastReloadAt(): number | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function defaultWriteLastReloadAt(ts: number): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, String(ts));
  } catch {
    // Storage blocked (Safari private mode, CLI-28).
  }
}

function defaultIsOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function defaultReload(): void {
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

/**
 * Probe `/index.html` without using the HTTP cache to check both connectivity
 * and whether a newer client build has been deployed.
 */
export async function probeIndexHtml(deps: ChunkReloadDeps = {}): Promise<IndexProbeResult> {
  const isOnline = deps.isOnline ?? defaultIsOnline;
  if (!isOnline()) return "offline";

  const fetchFn = deps.fetchFn ?? (typeof fetch === "function" ? fetch : null);
  if (!fetchFn) return "offline";

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS) : null;
  try {
    const res = await fetchFn("/index.html", {
      cache: "no-store",
      headers: { Accept: "text/html" },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return "offline";
    const html = await res.text();
    const currentEntry = (deps.readCurrentEntryAsset ?? defaultReadCurrentEntryAsset)();
    const serverEntry = extractEntryAsset(html);
    if (currentEntry && serverEntry && serverEntry !== currentEntry) {
      return "stale";
    }
    return "fresh";
  } catch {
    return "offline";
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * Decide whether to reload the page after a lazy game chunk fails to load.
 *
 * - `"stale-only"` (used by background prefetch): reloads only when a newer
 *   `/index.html` build is confirmed on the server and outside the 30 s
 *   cooldown.
 * - `"auto"` (used when GameScreen fails to mount): reloads once per 30 s
 *   whenever the server is reachable (covers both stale deploys and WebKit's
 *   cached failed-module map after an earlier blip).
 * - `"manual"` (used when the user taps "Try again" and in-place retry fails):
 *   reloads whenever the server is reachable (3 s double-tap debounce).
 *
 * Returns `true` if a reload was triggered.
 */
export async function tryReloadForChunkError(
  options: { mode: ChunkReloadMode },
  deps: ChunkReloadDeps = {},
): Promise<boolean> {
  const native = deps.isNative ?? isNativeApp;
  if (native || inFlightReload) return false;

  const now = (deps.now ?? Date.now)();
  const readLast = deps.readLastReloadAt ?? defaultReadLastReloadAt;
  const lastReloadAt = readLast();
  const cooldownMs = options.mode === "manual" ? MANUAL_RELOAD_COOLDOWN_MS : AUTO_RELOAD_COOLDOWN_MS;
  if (lastReloadAt !== null && now - lastReloadAt < cooldownMs) {
    return false;
  }

  const probe = await probeIndexHtml(deps);
  if (probe === "offline") return false;
  if (options.mode === "stale-only" && probe !== "stale") return false;

  inFlightReload = true;
  (deps.writeLastReloadAt ?? defaultWriteLastReloadAt)(now);
  try {
    (deps.reload ?? defaultReload)();
  } catch {
    inFlightReload = false;
    return false;
  }
  return true;
}

/** Test-only reset for module-level single-flight guard. */
export function _resetChunkReloadStateForTests(): void {
  inFlightReload = false;
}
