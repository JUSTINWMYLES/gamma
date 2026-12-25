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

/**
 * Ports for the stack under test. The defaults (2567 / 5173) match `make dev`;
 * set E2E_SERVER_PORT / E2E_CLIENT_PORT to run the suite next to a running dev
 * stack. With other ports the client is built into its own folder
 * (`client/app/dist-e2e`) that knows the pair (VITE_DEV_CLIENT_PORT /
 * VITE_DEV_SERVER_PORT), so the real `dist` (what the mobile shell ships)
 * never points at a test server.
 */
export const E2E_SERVER_PORT = process.env.E2E_SERVER_PORT || "2567";
export const E2E_CLIENT_PORT = process.env.E2E_CLIENT_PORT || "5173";
const customPorts = E2E_SERVER_PORT !== "2567" || E2E_CLIENT_PORT !== "5173";
const clientOutDir = customPorts ? "dist-e2e" : "dist";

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

/** Kill every process group started so far (see globalTeardown.ts). */
function killStarted(): void {
  for (const p of processes) {
    try {
      if (p.pid) process.kill(-p.pid, "SIGTERM");
    } catch {
      // Already dead / group gone.
    }
  }
}

export default async function globalSetup() {
  // INF-43: if any step below fails (port in use, build error, timeout),
  // Playwright skips globalTeardown — so reap whatever already started here
  // instead of leaving an orphaned server/vite holding 2567/5173 for the
  // next run to silently test against.
  try {
    await startStack();
  } catch (err) {
    killStarted();
    throw err;
  }
}

async function startStack() {
  // 1. Start Colyseus server
  // M33/Q17: `detached: true` puts the npm wrapper in its own process group so
  // teardown can SIGTERM the WHOLE group — otherwise only the wrapper dies and
  // the server/vite grandchildren keep the ports bound, so the next run tests
  // a stale server.
  //
  // INF-31: the server fails closed on browser origins — with ALLOWED_ORIGINS
  // unset it rejects every join that carries an Origin header, i.e. every
  // join from the browser under test. Allow the preview origin by default.
  const server = spawn("npm", ["run", "dev:server"], {
    stdio: "pipe",
    shell: true,
    detached: true,
    env: {
      ...process.env,
      PORT: E2E_SERVER_PORT,
      ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || `http://localhost:${E2E_CLIENT_PORT}`,
    },
  });
  processes.push(server);
  // ts-node-dev transpiles every game plugin on boot: ~45 s on a 4-core
  // machine, so 30 s was flaky on small CI runners. Override with
  // E2E_SERVER_START_TIMEOUT_MS.
  await waitForOutput(server, "listening on", Number(process.env.E2E_SERVER_START_TIMEOUT_MS) || 120_000);

  // 2. Serve the PROD client build (M32/Q16). The e2e suite previously hit
  // the Vite dev server, so the CI "Build client" step was pure waste and the
  // tests exercised a different artifact than what ships. Serve it with
  // `vite preview` at port 5173.
  //
  // INF-43: always rebuild — reusing any existing dist meant local runs
  // silently tested a stale bundle from before the change under test. CI,
  // which builds in the step right before, opts out with
  // E2E_REUSE_CLIENT_BUILD=1.
  const clientDist = `client/app/${clientOutDir}/index.html`;
  const reuseBuild = process.env.E2E_REUSE_CLIENT_BUILD === "1" && fs.existsSync(clientDist);
  if (!reuseBuild) {
    const buildArgs = ["run", "build", "--workspace=client/app"];
    if (customPorts) buildArgs.push("--", "--outDir", clientOutDir);
    const buildProc = spawn("npm", buildArgs, {
      stdio: "pipe",
      shell: true,
      // The client finds a dev server from the page's port (colyseusClient
      // `resolveServerUrl`); a localhost VITE_SERVER_URL is ignored by design.
      env: customPorts
        ? { ...process.env, VITE_DEV_CLIENT_PORT: E2E_CLIENT_PORT, VITE_DEV_SERVER_PORT: E2E_SERVER_PORT }
        : process.env,
    });
    // Drain the pipes into the log: an unread pipe fills (~64 KB of vite
    // chunk listing) and blocks the build forever.
    const buildLog = fs.createWriteStream("e2e-client-build.log");
    buildProc.stdout?.pipe(buildLog);
    buildProc.stderr?.pipe(buildLog);
    await new Promise<void>((resolve, reject) => {
      buildProc.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`client build failed with exit code ${code}`));
      });
      buildProc.on("error", reject);
    });
  }

  const client = spawn("npx", ["vite", "preview", "--port", E2E_CLIENT_PORT, "--strictPort", "--outDir", clientOutDir], {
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
