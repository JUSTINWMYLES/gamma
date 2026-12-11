<p align="center">
  <a href="design/gamma-wordmark.svg">
    <img src="design/gamma-wordmark.svg" alt="GAMMA — Party Game Platform" width="420" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/JUSTINWMYLES/gamma/actions/workflows/ci.yml"><img src="https://github.com/JUSTINWMYLES/gamma/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/JUSTINWMYLES/gamma/actions/workflows/release.yml"><img src="https://github.com/JUSTINWMYLES/gamma/actions/workflows/release.yml/badge.svg" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node" />
</p>

---

A networked multiplayer party game framework where phones are controllers and a TV, laptop, or projector is the shared display. Built with Colyseus (server), Svelte + Tailwind (client), and TypeScript throughout.

---

> [!NOTE] 
> This is a hobby project maintained in my spare time. The game framework and individual games are currently bundled together — splitting them out is on the roadmap but not a priority. The kubernetes operator has been tested and works real well.

---

## Quickstart: Run Locally

```bash
# 1. Install all dependencies (server + client)
make install

# 2. Copy environment file (sets ALLOWED_ORIGINS=http://localhost:5173 —
#    the server rejects browser joins from origins not listed there)
cp .env.example .env

# 3. Start everything (server + client in parallel)
make dev
```

`make dev` starts only the Node server and unified Svelte client. News Broadcast TTS stays disabled unless `TTS_API_URL` points at a running TTS stack. For the full local News Broadcast flow with Redis, SeaweedFS, `tts-api`, and `tts-worker`, use Docker Compose below.

Open in your browser:
- **Phone controller**: http://localhost:5173 on a phone or second tab — choose **Player**, then **Create a room** (the first phone hosts) or **Join a room** with the room code
- **View screen / TV display**: http://localhost:5173 — choose **Display** and enter the room code shown on the host's phone
- **Server health**: http://localhost:2567/health

Phones on your Wi-Fi load `http://<this machine's LAN IP>:5173` (the client then connects to `ws://<that IP>:2567` automatically); add that origin to `ALLOWED_ORIGINS` in `.env` first.

---

## Quickstart: Docker Compose

```bash
make compose-up
# or: docker compose up --build -d
```

Compose brings up the full local News Broadcast + shared object-store stack:

- `server` — Colyseus game server
- `client` — unified SPA served by nginx
- `redis` — TTS queue + job metadata
- `object-store` — SeaweedFS S3-compatible artifact storage
- `tts-api` — Go job / voice / artifact API
- `tts-worker` — Python ONNX worker for real speech generation

Useful local ports and endpoints (the client and game server listen on all interfaces so LAN phones can play; everything below them is published on `127.0.0.1` only — the dev Redis has no password and the S3 credentials are public):

- **Client**: http://localhost:5173
- **Server health**: http://localhost:2567/health
- **TTS API**: http://localhost:8090
- **TTS API health**: http://localhost:8090/healthz
- **TTS API readiness**: http://localhost:8090/readyz
- **TTS voices**: http://localhost:8090/tts/voices
- **Object store S3 API**: http://localhost:8333
- **Redis**: `localhost:6379`

Default local object-storage credentials are `gamma` / `gammalocal`, and the default TTS artifact bucket is `gamma-tts-artifacts`.

> [!TIP]
> The game server starts as soon as the TTS API is up — it does not wait for the worker's first-run model download, so every game except News Broadcast audio is playable immediately.
>
> The worker stores model assets in the named `tts-model-cache` Docker volume. With the default local config, worker warmup is disabled so Compose starts quickly; the first real synthesis may take longer while model assets are fetched. Set `TTS_WARMUP_ENABLED=true` if you want eager startup warmup instead.

---

## Project Structure

```
gamma/
├── server/                        # Colyseus game server (Node.js + TypeScript)
│   ├── src/
│   │   ├── index.ts               # HTTP + WebSocket server entry point
│   │   ├── telemetry.ts           # OpenTelemetry tracer + meter
│   │   ├── rooms/
│   │   │   └── GammaRoom.ts       # Main Colyseus room — all sessions
│   │   ├── schema/                # Colyseus Schema (replicated state)
│   │   │   ├── RoomState.ts
│   │   │   ├── PlayerState.ts
│   │   │   ├── GameConfig.ts
│   │   │   ├── BracketState.ts
│   │   │   └── GuardState.ts
│   │   ├── games/
│   │   │   ├── BaseGame.ts        # Abstract plugin base class
│   │   │   ├── gameLoader.ts      # Dynamic plugin importer + validator
│   │   │   └── registry-*/        # 15 implemented game plugins
│   │   └── utils/
│   │       ├── los.ts             # Line-of-sight (DDA ray cast)
│   │       ├── tilemap.ts         # Map data, patrol path, spawn positions
│   │       ├── rng.ts             # Seeded RNG + room code generator
│   │       └── bracket.ts         # Single-elimination bracket builder
│   ├── tests/                     # Vitest unit tests
│   ├── package.json
│   ├── tsconfig.json
│   └── Dockerfile
│
├── client/
│   └── app/                       # Unified Svelte SPA (view screen + phone controller)
│       ├── src/
│       ├── index.html
│       ├── vite.config.ts
│       ├── package.json
│       └── Dockerfile
│
├── tts/                           # News Broadcast text-to-speech services and assets
│   ├── api-go/                    # Go API for async jobs, artifacts, voices, metrics
│   ├── worker/                    # Python ONNX worker using MOSS-TTS-Nano
│   └── voices/                    # Voice manifest, preview clips, packaged prompts
│
├── operator/                      # Kubernetes operator (Go, controller-runtime)
│
├── e2e/                           # Playwright end-to-end tests
│   ├── game-flow.spec.ts
│   ├── globalSetup.ts
│   └── globalTeardown.ts
│
├── k8s/                           # Kubernetes manifests
│   ├── crds/                      # CRD definitions
│   └── examples/                  # Example CRs
│
├── helm/
│   └── gamma-operator/            # Helm chart for the operator
│
├── design/                        # HTML prototypes and design assets
│   └── prototypes/
│
├── docs/                          # Project docs and game registry
│   ├── architecture.md
│   ├── scaffolding.md
│   ├── onboarding.md
│   ├── security.md
│   ├── registry.md                # Game registry index (43 games)
│   ├── adr/                       # Architecture decision records
│   └── registry/                  # Per-game design documents
│
├── docker-compose.yml
├── playwright.config.ts
├── Makefile
├── package.json                   # Root workspace
├── tsconfig.json
└── .env.example
```

---

## Available Make Commands

| Command | Description |
|---|---|
| `make install` | Install all dependencies + Playwright browsers |
| `make dev` | Start server + client in watch mode |
| `make dev-server` | Server only |
| `make dev-client` | Client only |
| `make compose-up` | Docker Compose (server + client + Redis + SeaweedFS + TTS) |
| `make compose-down` | Stop Docker Compose |
| `make compose-logs` | Stream Docker Compose logs |
| `make build` | Build TypeScript + Svelte bundles |
| `make test` | Unit tests + E2E tests |
| `make test-unit` | Server Vitest tests only |
| `make test-e2e` | Playwright E2E tests |
| `make test-playthrough` | Play every game to the end in headless browsers (~90 min; [e2e/playthrough](e2e/playthrough/README.md)) |
| `make test-coverage` | Server unit tests with coverage report |
| `make tts-api-test` | Build and test the Go TTS API |
| `make tts-worker-check` | Syntax-check the Python TTS worker |
| `make tts-worker-test` | Run the TTS worker unit tests |
| `make tts-health` | Query local TTS API health + voice list |
| `make docker-build` | Build all Docker images |
| `make docker-push` | Tag and push Docker images |
| `make helm-lint` | Lint the Helm chart |
| `make helm-template` | Dry-run render the Helm chart |
| `make helm-install-operator` | Deploy operator Helm chart |
| `make helm-uninstall-operator` | Uninstall operator Helm chart |
| `make operator-manifests` / `make generate` | Regenerate CRD manifests + deepcopy (operator) |
| `make operator-build` | Build operator binary |
| `make operator-test` | Run operator unit tests |
| `make smoke` | Run acceptance-criteria smoke tests |
| `make lint` | Lint server and client source files |
| `make clean` | Remove all build artifacts |
| `make help` | Show all available make targets |

---

## Environment Variables

See `.env.example` for full documentation.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `2567` | Colyseus server port |
| `LOG_LEVEL` | `info` | Server log verbosity |
| `ALLOWED_ORIGINS` | `http://localhost:5173` (in `.env.example`) | Comma-separated browser origins allowed to connect; fail-closed when empty |
| `VITE_SERVER_URL` | _(empty)_ | Build-time server URL override. Localhost URLs are ignored; empty = auto-derive (`ws://<page host>:2567` on port 5173, `/ws` on the page origin otherwise) |
| `GAMMA_SERVER_URL` | _(empty)_ | Runtime server URL written into the client container's `/config.js` (same rules) |
| `TTS_API_URL` | _(empty)_ | Internal News Broadcast TTS API base URL; set it when running the TTS stack outside Compose |
| `RECONNECT_GRACE_SECONDS` | `30` | How long to hold disconnected player slots |
| `REDIS_URL` | `redis://localhost:6379/0` | Redis connection string for queued TTS jobs |
| `TTS_REDIS_KEY_PREFIX` | `gamma:tts` | Redis key prefix for TTS metadata |
| `MINIO_ENDPOINT` | `localhost:8333` | SeaweedFS / S3-compatible endpoint for generated News Broadcast audio |
| `MINIO_USE_SSL` | `false` | Use HTTPS for MinIO / S3 connections |
| `MINIO_ACCESS_KEY` | `gamma` | Object storage access key |
| `MINIO_SECRET_KEY` | `gammalocal` | Object storage secret key |
| `MINIO_BUCKET_NAME` | `gamma-tts-artifacts` | Bucket used for generated News Broadcast audio |
| `AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT` | _(empty)_ | Enable SeaweedFS / S3 storage for Audio Overlay recordings; leave unset locally to keep base64 playback |
| `AUDIO_OVERLAY_OBJECT_STORE_USE_SSL` | `false` | Use HTTPS for Audio Overlay object-store connections |
| `AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY` | `gamma` | Audio Overlay object-store access key |
| `AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY` | `gammalocal` | Audio Overlay object-store secret key |
| `AUDIO_OVERLAY_OBJECT_STORE_BUCKET` | `gamma-audio-overlay-clips` | Bucket used for recorded Audio Overlay clips |
| `AUDIO_OVERLAY_OBJECT_STORE_PREFIX` | `audio-overlay-clips` | Object prefix used for recorded Audio Overlay clips |
| `TTS_REQUIRE_WORKER_READY` | `true` | Make the TTS API wait for a healthy worker heartbeat before reporting ready |
| `TTS_WARMUP_ENABLED` | `false` | Warm the TTS worker eagerly at startup instead of first synthesis |
| `TTS_CPU_THREADS` | `2` | CPU thread count used by the local TTS worker |
| `KLIPY_API_KEY` | _(empty)_ | API key for Klipy GIF search (used by Audio Overlay game) |
| `OTEL_ENABLED` | `true` | Set to `false` to disable OpenTelemetry tracing/metrics |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | OTLP collector endpoint |
| `OTEL_SERVICE_NAME` | `gamma-server` | Service name reported to the collector |

### Docker images

`make docker-build` and `make docker-push` now include these application images:

- `$(REGISTRY)/gamma-server:$(TAG)`
- `$(REGISTRY)/gamma-client:$(TAG)`
- `$(REGISTRY)/gamma-tts-api:$(TAG)`
- `$(REGISTRY)/gamma-tts-worker:$(TAG)`

The Kubernetes operator image remains on the separate `make operator-docker-build` / `make operator-docker-push` targets.

---

## Prerequisites

| Tool | Minimum version |
|------|----------------|
| Node.js | 22.x (Node 20 is end-of-life) |
| npm | 10.x |
| Docker + Docker Compose | 24.x / 2.x (for container workflows) |
| Go | 1.25+ (for operator development only) |
| Helm | 3.x (for Kubernetes deployment only) |
| Playwright | latest (installed automatically by `make install`) |

### Required secrets

| Secret | Purpose | Where to get |
|--------|---------|-------------|
| `KLIPY_API_KEY` | GIF search in Audio Overlay game | https://klipy.com |

---

## Running Tests

```bash
# Unit tests only (fast, no server needed)
make test-unit

# Unit tests with coverage
make test-coverage

# E2E tests (starts server + client automatically)
make test-e2e

# Every game played to the end (slow, ~90 min; one game: npm run test:playthrough -- -g "tap-speed$")
make test-playthrough

# Room hand-off between two server processes over Redis (needs Docker)
make test-multipod

# All tests
make test
```

---

## Adding a New Game

See `docs/onboarding.md` for the full guide and `docs/developers/contributing-games.md` for detailed instructions.

Quick summary:
1. Create `server/src/games/<registry-id>/index.ts`
2. Export a `default class` that extends `BaseGame`
3. Set static metadata fields (`requiresTV`, `defaultRoundCount`, etc.)
4. Implement `runRound()`, `scoreRound()`, `handleInput()`
5. Add a game entry in the client's game registry

No registration step — the loader finds games automatically by directory name.

---

## Security Notes

- All authoritative game logic runs on the server; clients cannot modify state
- Browser origins are fail-closed: only origins listed in `ALLOWED_ORIGINS` may connect
- Anti-cheat: player positions validated server-side on every move input
- Seeded RNG for all random game outcomes (bracket draws, patrol generation)
- Reconnect tokens prevent session hijacking

See `docs/security.md` for the full threat model and mitigation details.

---

## License

Apache License 2.0 — see [LICENSE](LICENSE).

## Third-Party Audio Attribution

This repository includes third-party audio. CC BY 4.0 tracks (attribution required):

- "Cloud Dancer" — Kevin MacLeod (incompetech.com)
- "Farting Around" — Kevin MacLeod (incompetech.com)
- "Zazie" — Kevin MacLeod (incompetech.com)
- "Pixelland" — Kevin MacLeod (incompetech.com)
- "Vivacity" — Kevin MacLeod (incompetech.com)
- "Le Grand Chase" — Kevin MacLeod (incompetech.com)
- "Thinking Music" — Kevin MacLeod (incompetech.com)
- "The Entertainer" — Kevin MacLeod (incompetech.com)
- "Ouroboros" — Kevin MacLeod (incompetech.com)
- "Two Finger Johnny" — Kevin MacLeod (incompetech.com)
- "Pinball Spring 160" — Kevin MacLeod (incompetech.com)
- Cash Register — kiddpark (freesound.org/s/201159/)
- Whip Crack 01.wav — CGEffex (freesound.org/s/93100/)
- hey.wav — UncleSigmund (freesound.org/s/30989/)

CC0 tracks (no attribution required):

- Disco Clap — NenadSimic (freesound.org/s/169085/)
- Car Crash — squareal (freesound.org/s/237375/)
- Men Shouting Hey — Jace (freesound.org/s/57204/)

License CC BY 4.0: https://creativecommons.org/licenses/by/4.0/

Full attribution details, usage locations, and license URLs are in [ATTRIBUTIONS.md](ATTRIBUTIONS.md).
