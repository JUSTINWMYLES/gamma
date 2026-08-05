/**
 * e2e/globalTeardown.ts
 * Kills all child process GROUPS started in globalSetup. Processes are
 * spawned `detached: true` (their own process group), so killing the group by
 * negative pid reaps the npm wrapper AND its server/vite grandchildren —
 * otherwise the grandchildren survive with ports still bound and the next run
 * tests a stale server (M33/Q17).
 */
import type { ChildProcess } from "child_process";

export default async function globalTeardown() {
  const procs = (globalThis as Record<string, unknown>).__e2eProcesses as ChildProcess[] | undefined;
  if (!procs) return;
  for (const p of procs) {
    try {
      if (p.pid) process.kill(-p.pid, "SIGTERM");
    } catch {
      // Already dead / group gone.
    }
  }
  // Give the processes a moment to release sockets before Playwright exits.
  await new Promise((resolve) => setTimeout(resolve, 300));
}
