# Onboarding Guide

This document walks a new developer through setting up the project locally, running tests, and adding a new game plugin.

---

## Prerequisites

| Tool | Minimum version |
|------|----------------|
| Node.js | 22.x (LTS — Node 20 is end-of-life; `@capacitor/cli` 8 requires ≥ 22) |
| npm | 10.x |
| Docker + Docker Compose | 24.x / 2.x |
| Git | any recent |

### Required secrets / API keys

| Secret | Used by | How to get |
|--------|---------|-----------|
| `KLIPY_API_KEY` | Audio Overlay GIF search (optional: without it the game uses built-in stock clips) | https://klipy.com |
| `TTS_ENGINE` + `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION`, or `GOOGLE_TTS_API_KEY` | News Broadcast speech (optional: with `TTS_ENGINE` empty the game shows captions only). `TTS_ENGINE` is `azure` or `google`. | Azure: a Speech resource on the F0 (free) tier, 0.5M characters a month. Google: enable the Cloud Text-to-Speech API on a project with billing enabled, then create an API key restricted to it. About 1M characters a month are free for WaveNet/Neural2/Chirp 3 HD voices and 4M for Standard. |

News Broadcast speech runs inside the game server, which calls Azure or Google directly. There is no separate TTS service to run. `TTS_DAILY_CHAR_LIMIT` caps the characters one server process sends per day, which is useful when you test with your own key. On the Azure F0 tier, also set `TTS_REQUESTS_PER_MINUTE=18`: F0 allows 20 requests a minute.

---

## First-time setup

```bash
# 1. Clone the repo
git clone <repo-url> gamma && cd gamma

# 2. Install all workspace dependencies in one shot
npm install

# 3. Copy environment template
cp .env.example .env
# Edit .env if you need non-default ports or keys
```

`.env.example` documents every variable. Two things matter for local development:

- **`ALLOWED_ORIGINS`** — the server fails closed on browser origins: with it
  unset, every browser join is rejected. The template sets
  `http://localhost:5173`; to play from phones on your LAN, append the origin
  they load (e.g. `http://192.168.1.20:5173`).
- **`VITE_SERVER_URL` / `GAMMA_SERVER_URL`** — leave them empty. The client
  discards `localhost`/`127.0.0.1` server URLs (unreachable from a phone) and,
  on port 5173, auto-derives `ws://<page host>:2567`, which works both on this
  machine and from LAN phones. Set one only to point at a different,
  browser-reachable server.

---

## Running locally

### All services (recommended)

```bash
make dev
# or
npm run dev
```

This uses `concurrently` to start two processes in parallel:

| Process | Port | Description |
|---------|------|-------------|
| Server  | 2567 | Colyseus WebSocket + Express HTTP |
| Client  | 5173 | Unified Vite dev server (Svelte SPA) |

The unified client (`client/app/`) serves both the view-screen (TV/display) and phone-controller roles in a single SPA. Open `http://localhost:5173` on any device — the app adapts its UI based on the role selected at join time.

### Individual services

```bash
npm run dev:server
npm run dev:client
```

---

## Running tests

### Unit tests (Vitest)

```bash
make test-unit
# or
npm run test --workspace=server
```

Tests live in `server/tests/`. They cover:

- `los.test.ts` — DDA ray cast and cone FOV checks
- `tilemap.test.ts` — walkability, hiding spots, patrol integrity
- `rng-bracket.test.ts` — seeded RNG, Fisher-Yates shuffle, room code, bracket build/advance

To run in watch mode:

```bash
npm run test --workspace=server -- --watch
```

### Unit tests with coverage

```bash
npm run test:coverage --workspace=server
```

### End-to-end tests (Playwright)

```bash
make test-e2e
# or
npm run test:e2e
```

`e2e/globalSetup.ts` spawns the server and client before the suite runs. Both processes must be able to bind their ports (2567, 5173). To run the suite while `make dev` holds those ports, pick two free ones:

```bash
E2E_SERVER_PORT=2667 E2E_CLIENT_PORT=5273 npx playwright test
```

The client is then built into `client/app/dist-e2e` (ignored by git), so `client/app/dist` is never pointed at a test server.

### Room hand-off across two servers (Redis)

```bash
make test-multipod                          # Docker
make test-multipod CONTAINER_ENGINE=nerdctl # or nerdctl / podman
```

Two built server processes share a throwaway Redis on 127.0.0.1:6390; a lobby and a running game move from one to the other on SIGTERM.

### The whole stack in kind

```bash
make test-kind     # build, deploy, test, delete the cluster
make kind-up       # build and deploy, leave it running at http://localhost:8480
make kind-down     # delete it
```

`scripts/kind/kind-test.sh` builds the server, client and operator images from your checkout and runs them the way production does, in a one-node [kind](https://kind.sigs.k8s.io/) cluster:
- Envoy Gateway as the public edge, on `127.0.0.1:8480`;
- the operator from `helm/gamma-operator`;
- a GammaInstance with two server pods, Redis and the web app (`scripts/kind/gammainstance.yaml`).

It then tests through the gateway:
- each pod's `/ws/p/<n>` route;
- `scripts/uptime-check.mjs`;
- a lobby moving to the other pod when its pod is deleted (`scripts/kind/handoff-check.mjs`);
- the Playwright suite in a browser against the cluster (`playwright.kind.config.ts`).

It needs Docker, nerdctl (rootless works) or Podman, plus about 3 GB of free memory and 10 GB of disk. kind, kubectl and Helm are used from your PATH when there, otherwise downloaded once at pinned versions, with pinned checksums, into `~/.cache/gamma-kind`. On failure the cluster state and pod logs are written to `test-results/kind/`.

Settings: `KIND_KEEP=1` (keep the cluster after `test-kind`), `KIND_SKIP_BUILD=1` (reuse the `gamma-*:kind` images), `KIND_SKIP_BROWSER=1`, `GAMMA_KIND_PORT`, `CONTAINER_ENGINE`. To rerun only the checks against a running cluster, use `scripts/kind/kind-test.sh test`.

---

## Build for production

```bash
make build
# or
npm run build
```

Outputs:
- `server/dist/` — compiled TypeScript
- `client/app/dist/` — bundled unified client SPA

---

## Docker

```bash
# Build and start all containers
docker compose up --build

# Tear down
docker compose down
```

The compose file runs the server, the client and a SeaweedFS object store (`object-store`, S3 API on `127.0.0.1:8333`), which keeps Audio Overlay and News Broadcast clips. There is no Redis or TTS container. News Broadcast speech stays off until you export `TTS_ENGINE` and the matching key (see the table above) before `docker compose up`. Kubernetes deployments use runtime client config instead of baking the public server URL into the image.

---

## Project structure quick-reference

```
gamma/
├── server/           Colyseus server + game plugins
│   ├── src/
│   │   ├── index.ts          Express + Colyseus bootstrap
│   │   ├── rooms/            GammaRoom (state machine, host logic)
│   │   ├── schema/           Colyseus Schema definitions
│   │   ├── games/            Plugin base class + game implementations
│   │   └── utils/            LOS, tilemap, RNG, bracket helpers
│   └── tests/        Vitest unit tests
├── client/
│   └── app/          Unified Svelte SPA (view screen + phone controller)
├── e2e/              Playwright end-to-end tests
├── k8s/              Kubernetes CRDs + example GammaInstance manifests
├── helm/             Helm chart for the Gamma operator (incl. its RBAC)
├── design/           HTML prototypes and design assets
└── docs/             Design and onboarding documentation
```

---

## Adding a new game

Games are plugins dropped into `server/src/games/`. Follow these steps:

### 1. Create the plugin directory

```
server/src/games/<registry-id>-<slug>/
└── index.ts
```

The directory name must match the registry ID format: `registry-<number>-<kebab-slug>`.

### 2. Implement the plugin class

```typescript
// server/src/games/registry-99-example/index.ts
import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";

export default class ExampleGame extends BaseGame {
  // ── Static metadata (required) ──────────────────────────────
  static override requiresTV        = true;   // does the game need a view screen?
  static override supportsBracket   = false;  // use bracket/1v1 matchmaking?
  static override defaultRoundCount = 3;
  static override minRounds         = 1;
  static override maxRounds         = 5;
  static override hasInstructionsPhase   = true;
  static override instructionsDelivery   = "broadcast" as const;

  // ── Lifecycle hooks ──────────────────────────────────────────
  protected override async onLoad(): Promise<void> {
    // Called once before round 1. Set up initial state.
  }

  protected override async runRound(round: number): Promise<void> {
    // Implement one round. Return (or resolve) when the round is over.
    // Use this.room.state to read/write shared state.
  }

  protected override scoreRound(round: number): void {
    // Award points after each round.
  }

  // ── Input handling ───────────────────────────────────────────
  override handleInput(client: Client, data: unknown): void {
    // Handle messages sent from phone clients via room.send("input", data).
  }
}
```

`BaseGame` provides:

| Method | Description |
|--------|-------------|
| `onLoad()` | Called before round 1 |
| `runRound(n)` | Called for each round (1-indexed) |
| `scoreRound(n)` | Called after each round to update scores |
| `handleInput(client, data)` | Called for every `"input"` message from a client |
| `broadcast(type, payload)` | Send a message to all clients in the room |
| `teardown()` | Called when the room closes; clean up timers here |

### 3. Register the game

Add an entry to `docs/registry.md` (or the equivalent runtime registry if one exists) with the game's slug and display name.

### 4. Write tests

Add a `server/tests/<slug>.test.ts` covering any non-trivial utilities your game introduces (collision, scoring logic, etc.).

### 5. Verify

```bash
npm run dev          # check it loads without errors
npm run test         # run the unit suite
```

---

## Debugging tips

### Server logs
The server logs all Colyseus room lifecycle events. Set `DEBUG=colyseus:*` for verbose output:

```bash
DEBUG=colyseus:* npm run dev:server
```

### Schema inspection
There is no Colyseus monitor dashboard mounted (`@colyseus/monitor` is not
installed, so `/colyseus` returns 404). Inspect live state with the verbose
`DEBUG=colyseus:*` logs above, the server's `/health` endpoint, or the
Colyseus Schema state in the browser devtools of a connected client.

### Vite HMR
The client package supports Vite hot module replacement. Component edits in `client/app/src/` update in the browser without a full reload.

### Playwright headed mode
Run E2E tests with a visible browser for debugging:

```bash
npx playwright test --headed --debug
```

---

## Common issues

| Symptom | Likely cause | Fix |
|---------|-------------|-----|
| `Cannot find module 'colyseus.js'` | Dependencies not installed | `npm install` |
| Tailwind classes not applied | PostCSS config missing | `client/app/` includes its own `postcss.config.cjs` and `tailwind.config.cjs` |
| Client connects to the wrong local server | Wrong local override | Clear `VITE_SERVER_URL`/`GAMMA_SERVER_URL` (localhost values are ignored anyway) so the client auto-derives `ws://<page host>:2567`, or set a browser-reachable URL |
| Join fails / socket closes right away | Page origin not in `ALLOWED_ORIGINS` | Add the exact origin the browser shows (scheme + host + port) to `ALLOWED_ORIGINS` and restart the server |
| Room join fails with 404 | Server not running | Start the server first (`npm run dev:server`) |
| E2E tests time out | Ports already in use | Kill any existing dev servers before running Playwright |
