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

  // LOW fix (orphan hardening): SIGTERM is graceful — a wedged server or vite
  // child can ignore it and keep its ports bound, orphaning the process group
  // for the next run. Escalate to SIGKILL after a grace window for any group
  // that is still alive. `process.kill(-pid, 0)` probes existence without
  // signaling; it throws once the whole group is gone.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  for (const p of procs) {
    if (!p.pid) continue;
    try {
      process.kill(-p.pid, 0); // Throws if the group no longer exists.
      process.kill(-p.pid, "SIGKILL");
      console.log(`[globalTeardown] SIGKILL escalation for process group ${p.pid}`);
    } catch {
      // Group already reaped by the SIGTERM above.
    }
  }
}
