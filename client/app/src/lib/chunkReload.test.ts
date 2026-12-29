import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetChunkReloadStateForTests,
  extractEntryAsset,
  probeIndexHtml,
  tryReloadForChunkError,
  type ChunkReloadDeps,
} from "./chunkReload";

const OLD_HTML = '<html><head><script type="module" src="/assets/index-OLD123.js"></script></head></html>';
const NEW_HTML = '<html><head><script type="module" src="/assets/index-NEW456.js"></script></head></html>';

function makeResponse(ok: boolean, body: string): Response {
  return { ok, text: async () => body } as unknown as Response;
}

describe("chunkReload", () => {
  beforeEach(() => {
    _resetChunkReloadStateForTests();
  });

  it("extracts the Vite entry asset filename from script src or HTML", () => {
    expect(extractEntryAsset(OLD_HTML)).toBe("assets/index-OLD123.js");
    expect(extractEntryAsset("/assets/index-AbC_123.js")).toBe("assets/index-AbC_123.js");
    expect(extractEntryAsset('<script type="module" src="/src/main.ts"></script>')).toBeNull();
  });

  it("reports stale when /index.html references a newer entry script", async () => {
    const res = await probeIndexHtml({
      isOnline: () => true,
      fetchFn: vi.fn().mockResolvedValue(makeResponse(true, NEW_HTML)) as unknown as typeof fetch,
      readCurrentEntryAsset: () => "assets/index-OLD123.js",
    });
    expect(res).toBe("stale");
  });

  it("reports fresh when /index.html matches the running entry script", async () => {
    const res = await probeIndexHtml({
      isOnline: () => true,
      fetchFn: vi.fn().mockResolvedValue(makeResponse(true, OLD_HTML)) as unknown as typeof fetch,
      readCurrentEntryAsset: () => "assets/index-OLD123.js",
    });
    expect(res).toBe("fresh");
  });

  it("reports offline when navigator is offline or fetch fails", async () => {
    expect(await probeIndexHtml({ isOnline: () => false })).toBe("offline");
    expect(
      await probeIndexHtml({
        isOnline: () => true,
        fetchFn: vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) as unknown as typeof fetch,
      }),
    ).toBe("offline");
    expect(
      await probeIndexHtml({
        isOnline: () => true,
        fetchFn: vi.fn().mockResolvedValue(makeResponse(false, "")) as unknown as typeof fetch,
      }),
    ).toBe("offline");
  });

  it("stale-only mode reloads on stale deploy but skips reload when build is unchanged", async () => {
    const reload = vi.fn();
    let savedAt: number | null = null;
    const baseDeps: ChunkReloadDeps = {
      isNative: false,
      isOnline: () => true,
      readCurrentEntryAsset: () => "assets/index-OLD123.js",
      readLastReloadAt: () => savedAt,
      writeLastReloadAt: (ts) => { savedAt = ts; },
      reload,
      now: () => 100_000,
    };

    const freshAttempt = await tryReloadForChunkError(
      { mode: "stale-only" },
      { ...baseDeps, fetchFn: vi.fn().mockResolvedValue(makeResponse(true, OLD_HTML)) as unknown as typeof fetch },
    );
    expect(freshAttempt).toBe(false);
    expect(reload).not.toHaveBeenCalled();

    const staleAttempt = await tryReloadForChunkError(
      { mode: "stale-only" },
      { ...baseDeps, fetchFn: vi.fn().mockResolvedValue(makeResponse(true, NEW_HTML)) as unknown as typeof fetch },
    );
    expect(staleAttempt).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(savedAt).toBe(100_000);
  });

  it("auto mode reloads once when server is reachable (WebKit cached failure or stale deploy) and respects 30s cooldown", async () => {
    const reload = vi.fn();
    let savedAt: number | null = null;
    let now = 50_000;
    const deps: ChunkReloadDeps = {
      isNative: false,
      isOnline: () => true,
      fetchFn: vi.fn().mockResolvedValue(makeResponse(true, OLD_HTML)) as unknown as typeof fetch,
      readCurrentEntryAsset: () => "assets/index-OLD123.js",
      readLastReloadAt: () => savedAt,
      writeLastReloadAt: (ts) => { savedAt = ts; },
      reload,
      now: () => now,
    };

    expect(await tryReloadForChunkError({ mode: "auto" }, deps)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Simulate a reloaded page within 30s — must NOT loop.
    _resetChunkReloadStateForTests();
    now = 60_000;
    expect(await tryReloadForChunkError({ mode: "auto" }, deps)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // After 30s cooldown, auto reload is allowed again.
    now = 85_000;
    expect(await tryReloadForChunkError({ mode: "auto" }, deps)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("manual retry reloads even within the 30s auto cooldown once past the 3s debounce", async () => {
    const reload = vi.fn();
    let savedAt: number | null = 50_000;
    const deps: ChunkReloadDeps = {
      isNative: false,
      isOnline: () => true,
      fetchFn: vi.fn().mockResolvedValue(makeResponse(true, NEW_HTML)) as unknown as typeof fetch,
      readCurrentEntryAsset: () => "assets/index-OLD123.js",
      readLastReloadAt: () => savedAt,
      writeLastReloadAt: (ts) => { savedAt = ts; },
      reload,
      now: () => 55_000,
    };

    expect(await tryReloadForChunkError({ mode: "manual" }, deps)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(savedAt).toBe(55_000);
  });

  it("never reloads in native app or while offline", async () => {
    const reload = vi.fn();
    expect(
      await tryReloadForChunkError(
        { mode: "manual" },
        { isNative: true, isOnline: () => true, reload },
      ),
    ).toBe(false);
    expect(
      await tryReloadForChunkError(
        { mode: "manual" },
        { isNative: false, isOnline: () => false, reload },
      ),
    ).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
