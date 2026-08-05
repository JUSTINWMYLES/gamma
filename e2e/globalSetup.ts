/**
 * e2e/globalSetup.ts
 *
 * Starts the Colyseus server and the unified client Vite dev server before
 * Playwright test suites run.  Returns a teardown function that kills all
 * processes.
 *
 * Processes are started with stdio: "pipe" so CI logs aren't flooded.
 * Each process is waited on using a "ready" signal in stdout.
 */

import { ChildProcess, spawn } from "child_process";
import { setTimeout as sleep } from "timers/promises";

import fs from "fs";

const processes: ChildProcess[] = [];

function waitForOutput(proc: ChildProcess, token: string, timeoutMs = 30_000): Promise<void> {
  const logStream = fs.createWriteStream("e2e-server.log", { flags: "a" });
  proc.stdout?.pipe(logStream);
  proc.stderr?.pipe(logStream);

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for "${token}"`)), timeoutMs);
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes(token)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes(token)) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

export default async function globalSetup() {
  // 1. Start Colyseus server
  // M33/Q17: `detached: true` puts the npm wrapper in its own process group so
  // teardown can SIGTERM the WHOLE group — otherwise only the wrapper dies and
  // the server/vite grandchildren keep the ports bound, so the next run tests
  // a stale server.
  const server = spawn("npm", ["run", "dev:server"], {
    stdio: "pipe",
    shell: true,
    detached: true,
    env: { ...process.env, PORT: "2567" },
  });
  processes.push(server);
  await waitForOutput(server, "listening on");

  // 2. Serve the PROD client build (M32/Q16). The e2e suite previously hit
  // the Vite dev server, so the CI "Build client" step was pure waste and the
  // tests exercised a different artifact than what ships. Build once (if the
  // dist is missing) then serve it with `vite preview` at port 5173.
  const clientDist = "client/app/dist/index.html";
  if (!fs.existsSync(clientDist)) {
    const buildProc = spawn("npm", ["run", "build", "--workspace=client/app"], {
      stdio: "pipe",
      shell: true,
      env: process.env,
    });
    await new Promise<void>((resolve, reject) => {
      buildProc.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`client build failed with exit code ${code}`));
      });
      buildProc.on("error", reject);
    });
  }

  const client = spawn("npx", ["vite", "preview", "--port", "5173", "--strictPort"], {
    stdio: "pipe",
    shell: true,
    detached: true,
    cwd: "client/app",
    env: process.env,
  });
  processes.push(client);
  await waitForOutput(client, "Local");

  // Brief pause for sockets to stabilise
  await sleep(500);

  // Stash for teardown
  (globalThis as Record<string, unknown>).__e2eProcesses = processes;
}
