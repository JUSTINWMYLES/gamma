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

`make dev` starts only the Node server and unified Svelte client. News Broadcast reads captions only until you give the server a speech engine: set `TTS_ENGINE=azure` with `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION`, or `TTS_ENGINE=google` with `GOOGLE_TTS_API_KEY`, in `.env` (ADR-010; both have free tiers).

Open in your browser:
- **Phone controller**: http://localhost:5173 on a phone or second tab — choose **I'm playing**, then **Create a room** (the first phone hosts) or **Join a room** with the room code
- **View screen / TV display**: http://localhost:5173 — choose **Big screen** and enter the room code shown on the host's phone
- **Server health**: http://localhost:2567/health

Phones on your Wi-Fi load `http://<this machine's LAN IP>:5173` (the client then connects to `ws://<that IP>:2567` automatically); add that origin to `ALLOWED_ORIGINS` in `.env` first if running in production mode.

---

## Quickstart: Docker Compose

```bash
make compose-up
# or: docker compose up --build -d
```

Compose brings up the local stack:

- `server` — Colyseus game server (News Broadcast speech too, when `TTS_ENGINE` and its key are set in `.env`)
- `client` — unified SPA served by nginx
- `object-store` — SeaweedFS S3-compatible storage for Audio Overlay recordings and, optionally, speech clips

Useful local ports and endpoints (the client and game server listen on all interfaces so LAN phones can play; the object store is published on `127.0.0.1` only — its S3 credentials are public):

- **Client**: http://localhost:5173
- **Server health**: http://localhost:2567/health
- **Object store S3 API**: http://localhost:8333

Default local object-storage credentials are `gamma` / `gammalocal`.

---

## Project Structure

```
gamma/
├── server/                        # Colyseus game server (Node.js + TypeScript)
│   ├── src/
│   │   ├── index.ts               # HTTP + WebSocket server entry point
│   │   ├── config.ts              # Origin allowlist & server runtime config
│   │   ├── drain.ts               # Graceful drain & multi-pod room hand-off
│   │   ├── redisPresence.ts       # Redis presence extensions
│   │   ├── matchmakeGuards.ts     # Launch guards (version, room limits, Turnstile)
│   │   ├── telemetry.ts           # OpenTelemetry tracer + meter
│   │   ├── tts/                   # In-server News Broadcast speech (Azure / Google, ADR-010)
│   │   ├── rooms/
│   │   │   └── GammaRoom.ts       # Main Colyseus room — all sessions
│   │   ├── schema/                # Colyseus Schema (replicated state)
│   │   │   ├── RoomState.ts
│   │   │   ├── PlayerState.ts
│   │   │   ├── DontGetCaughtPlayerState.ts
│   │   │   ├── GameConfig.ts
│   │   │   ├── BracketState.ts
│   │   │   └── GuardState.ts
│   │   ├── games/
│   │   │   ├── BaseGame.ts        # Abstract plugin base class
│   │   │   ├── gameLoader.ts      # Dynamic plugin importer + validator
│   │   │   └── registry-*/        # 22 implemented game plugins
│   │   └── utils/                 # Seeded RNG, bracket, LOS, tilemap, ranking, object store
│   ├── tests/                     # Vitest server unit tests
│   ├── package.json
│   ├── tsconfig.json
│   └── Dockerfile
│
├── client/
│   ├── app/                       # Unified Svelte SPA (view screen + phone controller)
│   │   ├── src/                   # screens/, games/, components/, lib/, stores/
│   │   ├── public/                # Static icons, privacy.html
│   │   ├── docker/                # Nginx config + runtime /config.js entrypoint
│   │   ├── vite.config.ts
│   │   ├── package.json
│   │   └── Dockerfile
│   └── shared/                    # Shared TS: colyseusClient, types, version, icons, slides
│
├── mobile/                        # Capacitor iOS/Android shell around client/app/dist
├── audio/                         # Static music tracks (15 MP3s) & SFX
├── models/                        # 3D GLB assets (Medical Story, Western Standoff)
├── operator/                      # Kubernetes operator (Go, controller-runtime)
│
├── e2e/                           # Playwright end-to-end tests
│   ├── playthrough/               # Full-game playthrough suite (all 22 games)
│   ├── game-flow.spec.ts
│   ├── bracket-flow.spec.ts
│   ├── voting-flow.spec.ts
│   ├── reconnect.spec.ts
│   ├── resilience.spec.ts
│   ├── theme.spec.ts
│   ├── globalSetup.ts
│   └── globalTeardown.ts
│
├── k8s/                           # Kubernetes manifests
│   ├── crds/                      # CRD definitions (generated)
│   └── examples/                  # Example GammaInstance CRs
│
├── helm/
│   └── gamma-operator/            # Helm chart for the operator
│
├── scripts/                       # Local kind stack tests (scripts/kind/), uptime-check.mjs
├── design/                        # HTML prototypes and design assets
│
├── docs/                          # Project docs, ADRs, guides, and game registry
│   ├── architecture.md
│   ├── onboarding.md
│   ├── security.md
│   ├── launch-runbook.md
│   ├── resilience-audit.md
│   ├── mobile/                    # Native iOS/Android app build & release guide
│   ├── developers/                # Contributing games, audio, releasing
│   ├── adr/                       # Architecture decision records
│   ├── registry.md                # Game registry index (22 implemented + backlog)
│   └── registry/                  # Per-game design documents
│
├── docker-compose.yml
├── playwright.config.ts
├── Makefile
├── package.json                   # Root workspace (server, client/app, mobile)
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
| `make compose-up` | Docker Compose (server + client + SeaweedFS) |
| `make compose-down` | Stop Docker Compose |
| `make compose-logs` | Stream Docker Compose logs |
| `make build` | Build TypeScript + Svelte bundles |
| `make test` | Server unit tests + E2E tests |
| `make test-unit` | Server Vitest tests (`npm test` runs server + client Vitest) |
| `make test-e2e` | Playwright E2E tests |
| `make test-e2e-headed` | Playwright E2E tests with visible browser |
| `make test-playthrough` | Play every game to the end in headless browsers (~90 min; [e2e/playthrough](e2e/playthrough/README.md)) |
| `make test-multipod` | Room hand-off between two server processes over Redis (Docker) |
| `make test-kind` | Full stack in kind: operator, Envoy Gateway, 2 server pods, Redis, client |
| `make kind-up` / `make kind-down` | Spin up / tear down the local kind test cluster |
| `make test-coverage` | Server unit tests with coverage report |
| `make docker-build` | Build server + client Docker images |
| `make docker-push` | Tag and push server + client Docker images |
| `make operator-docker-build` / `make operator-docker-push` | Build / push Kubernetes operator Docker image |
| `make helm-lint` | Lint the Helm chart |
| `make helm-template` | Dry-run render the Helm chart |
| `make helm-install-operator` | Deploy operator Helm chart |
| `make helm-uninstall-operator` | Uninstall operator Helm chart |
| `make operator-manifests` / `make generate` | Regenerate CRD manifests + deepcopy (operator) |
| `make operator-build` | Build operator binary |
| `make operator-test` | Run operator unit tests |
| `make mobile-assets` | Generate iOS/Android icons and splash screens |
| `make mobile-sync` | Build mobile client (`VITE_MOBILE_BUILD=1`) + `cap sync` |
| `make android-debug` | Build Android debug APK |
| `make ios-build` | Build signed iOS `.ipa` on macOS (see [docs/mobile/README.md](docs/mobile/README.md)) |
| `make smoke` | Run acceptance-criteria smoke tests |
| `make lint` | Lint server and client source files |
| `make clean` / `make clean-deps` | Remove build artifacts / also remove `node_modules` |
| `make help` | Show all available make targets |

---

## Environment Variables

See `.env.example` for full documentation.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `2567` | Colyseus server port |
| `LOG_LEVEL` | `info` | Server log verbosity |
| `ALLOWED_ORIGINS` | `http://localhost:5173` (in `.env.example`) | Comma-separated browser origins allowed to connect; production rejects cross-origin browsers when empty (same-origin still allowed; non-production also permits loopback / same-hostname origins) |
| `VITE_SERVER_URL` | _(empty)_ | Build-time server URL override. Localhost URLs are ignored; empty = auto-derive (`ws://<page host>:2567` on port 5173, `/ws` on the page origin otherwise) |
| `GAMMA_SERVER_URL` | _(empty)_ | Runtime server URL written into the client container's `/config.js` (same rules) |
| `GAMMA_TURNSTILE_SITE_KEY` | _(empty)_ | Optional Cloudflare Turnstile site key rendered into `/config.js` for the web Host screen (skipped in native WebViews) |
| `TURNSTILE_SECRET_KEY` / `TURNSTILE_EXPECTED_HOSTNAME` / `TURNSTILE_VERIFY_TIMEOUT_MS` | _(empty)_ / `5000` | Optional server-side Cloudflare Turnstile verification config |
| `GAMMA_ANDROID_PACKAGE` / `GAMMA_ANDROID_CERT_FINGERPRINTS` / `GAMMA_IOS_APP_IDS` | `com.gamma.party` / _(empty)_ | Client container env generating `/.well-known/assetlinks.json` and `apple-app-site-association` for mobile deep links |
| `TTS_ENGINE` | _(empty)_ | News Broadcast speech engine: `azure` or `google`; empty = captions only (ADR-010) |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | _(empty)_ | Azure AI Speech key and region (e.g. `eastus`); `AZURE_SPEECH_ENDPOINT` overrides the regional endpoint |
| `GOOGLE_TTS_API_KEY` | _(empty)_ | Google Cloud Text-to-Speech API key (restrict it to that API) |
| `TTS_MAX_CONCURRENT` | `4` | Speech requests in flight at once, per server |
| `TTS_REQUESTS_PER_MINUTE` | _(no limit)_ | Per-server request rate cap; set `18` for Azure's free F0 tier (20/min) |
| `TTS_DAILY_CHAR_LIMIT` | _(no limit)_ | Per-server characters per UTC day; captions only past it (a cost backstop) |
| `TTS_MEMORY_CACHE_MB` | `32` | Memory for speech clips, per server |
| `TTS_OBJECT_STORE_ENDPOINT` (+ `_USE_SSL`, `_ACCESS_KEY`, `_SECRET_KEY`, `_BUCKET`, `_PREFIX`, `_REGION`) | _(empty)_ | Optional S3-compatible bucket (R2: region `auto`). With one, clips are made as soon as scripts are filed and wait there until they air; without one they are made just in time in memory |
| `RECONNECT_GRACE_SECONDS` | `30` | How long to hold disconnected player slots |
| `ACTIVE_WAIT_TOLERANCE_SECONDS` | `15` | How long a disconnected player still blocks "wait for everyone" gates |
| `STATE_BACKEND` / `REDIS_URL` | _(empty)_ | Set `STATE_BACKEND=redis` + `REDIS_URL` for the multi-pod room directory (ADR-009); not needed for one server |
| `CLIENT_IP_HEADER` | _(empty)_ | Where the real client address comes from behind proxies: `cf-connecting-ip` (Cloudflare) or `x-forwarded-for` (right-most hop that is not a trusted proxy). Empty = the socket address. Honoured only from a trusted peer |
| `TRUSTED_PROXY_CIDRS` | private ranges + loopback | Comma list of IPv4/IPv6 CIDRs whose proxy header is believed (and, for `x-forwarded-for`, which hops are skipped). Only read when `CLIENT_IP_HEADER` is set |
| `ROOM_CREATE_PER_ADDRESS_LIMIT` | `0` (off) | Rooms one client address may create per window; refused with 4014. Joins, reconnects and pod hand-offs never count. Shared across pods through Redis; IPv6 counts per /64. Set `CLIENT_IP_HEADER` with it behind a proxy |
| `ROOM_CREATE_WINDOW_SECONDS` | `600` | The window for `ROOM_CREATE_PER_ADDRESS_LIMIT` |
| `MAX_ROOMS_PER_PROCESS` | `0` (no cap) | New rooms skip a server process hosting this many; with every process full they are refused with 4015. Joins, reconnects and hand-offs are never refused |
| `MIN_CLIENT_VERSION` | _(empty)_ | Oldest app build allowed to create, join or reconnect (semver); older builds are refused with 4013 and shown "Please update Gamma". Clients that send no version and TV/display screens are always let in |
| `APP_STORE_URL` / `PLAY_STORE_URL` | _(empty)_ | Store pages the update screen opens on iOS / Android (https). Served with the minimum at `GET /api/client-config` |
| `AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT` (+ `_USE_SSL`, `_ACCESS_KEY`, `_SECRET_KEY`, `_BUCKET`, `_PREFIX`, `_REGION`) | _(empty)_ | Enable SeaweedFS / S3 storage for Audio Overlay recordings; leave unset locally to keep base64 playback |
| `AUDIO_OVERLAY_SWEEP_ENABLED` (+ `_INTERVAL`, `_MAX_PER_RUN`, `_CLIP_TTL`) | `false` | Optional scheduled sweeper for crash-orphaned Audio Overlay clips |
| `KLIPY_API_KEY` | _(empty)_ | Optional API key for Klipy GIF search (Audio Overlay, News Broadcast, Dream Pitch; falls back to built-in stock clips) |
| `MAPILLARY_TOKEN` | _(empty)_ | Optional API token for Mapillary street-level imagery (Street Match, Dream Pitch; falls back to built-in stock locations) |
| `OTEL_ENABLED` | `true` | Set to `false` to disable OpenTelemetry tracing/metrics |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | OTLP collector endpoint |
| `OTEL_SERVICE_NAME` | `gamma-server` | Service name reported to the collector |

### Docker images

`make docker-build` and `make docker-push` build these application images:

- `$(REGISTRY)/gamma-server:$(TAG)`
- `$(REGISTRY)/gamma-client:$(TAG)`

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

### Optional third-party API keys

| Secret | Purpose | Where to get |
|--------|---------|-------------|
| `KLIPY_API_KEY` | GIF search in Audio Overlay, News Broadcast, and Dream Pitch (falls back to built-in stock clips when unset) | https://klipy.com |
| `MAPILLARY_TOKEN` | Street-level imagery in Street Match and Dream Pitch (falls back to built-in stock locations when unset) | https://www.mapillary.com |
| `AZURE_SPEECH_KEY` or `GOOGLE_TTS_API_KEY` | Voice synthesis in News Broadcast (captions-only fallback when unset) | Azure AI Speech / Google Cloud TTS |

---

## Running Tests

```bash
# Server unit tests (fast, no server needed)
make test-unit

# Client unit tests + Svelte typecheck
npm run test --workspace=client/app
npm run check --workspace=client/app

# All Vitest unit tests (server + client)
npm test

# Server unit tests with coverage
make test-coverage

# E2E tests (starts server + client automatically)
make test-e2e

# Every game played to the end (slow, ~90 min; one game: npm run test:playthrough -- -g "tap-speed$")
make test-playthrough

# Room hand-off between two server processes over Redis (needs Docker)
make test-multipod

# Operator unit tests
make operator-test

# Server unit + E2E tests
make test
```

---

## Adding a New Game

See `docs/developers/contributing-games.md` for the full step-by-step guide and `docs/onboarding.md` for local setup.

Quick summary:
1. Create `server/src/games/<registry-id>/index.ts` exporting a `default class` extending `BaseGame` (with static metadata, `runRound()`, `scoreRound()`, `handleInput()`, `teardown()`). No server registration needed — `gameLoader.ts` discovers plugins automatically.
2. Add the game's `GameMeta` entry to `GAME_REGISTRY` in `client/shared/types.ts`.
3. Create phone (`games/player/<Game>.svelte` + `<Game>.instructions.json`) and TV (`games/viewer/<Game>TV.svelte`) components and register lazy loaders in `games/player/registry.ts` and `games/viewer/registry.ts`.
4. Add its mark (`mark-<slug>` in `lib/icons.ts`), card theme (`lib/gameCardThemes.ts`), animated card art (`components/GameCardArt.svelte`), and Web Audio SFX (`games/shared/<slug>Fx.ts`).
5. Add unit tests, register in `server/tests/game-loader.test.ts`, and add a playthrough driver in `e2e/playthrough/drivers/`.

---

## Security Notes

- All authoritative game logic runs on the server; clients cannot modify state
- Browser origins are restricted to `ALLOWED_ORIGINS` (in production, cross-origin requests are rejected when unset)
- Anti-cheat: player positions and inputs validated server-side
- Seeded RNG for all random game outcomes (bracket draws, patrol generation) and CSPRNG for room codes
- Reconnect tokens and per-device reclaim keys prevent session hijacking
- Room creation can be limited per client address and per server process; a proxy's client-address header is only believed from `TRUSTED_PROXY_CIDRS`

See `docs/security.md` for the full threat model and mitigation details.

---

## License

Apache License 2.0 — see [LICENSE](LICENSE).

## Third-Party Attributions

This repository includes third-party audio and 3D models. CC BY 4.0 tracks (attribution required):

- "Cloud Dancer" — Kevin MacLeod (incompetech.com)
- "Discovery Hit" — Kevin MacLeod (incompetech.com)
- "Farting Around" — Kevin MacLeod (incompetech.com)
- "Newer Wave" — Kevin MacLeod (incompetech.com)
- "Zazie" — Kevin MacLeod (incompetech.com)
- "Pixelland" — Kevin MacLeod (incompetech.com)
- "Vivacity" — Kevin MacLeod (incompetech.com)
- "Le Grand Chase" — Kevin MacLeod (incompetech.com)
- "Thinking Music" — Kevin MacLeod (incompetech.com)
- "The Entertainer" — Kevin MacLeod (incompetech.com)
- "Ouroboros" — Kevin MacLeod (incompetech.com)
- "Two Finger Johnny" — Kevin MacLeod (incompetech.com)
- "Pinball Spring 160" — Kevin MacLeod (incompetech.com)
- "Hyperfun" — Kevin MacLeod (incompetech.com)
- "Celebration" — Kevin MacLeod (incompetech.com)
- Cash Register — kiddpark (freesound.org/s/201159/)
- Whip Crack 01.wav — CGEffex (freesound.org/s/93100/)
- hey.wav — UncleSigmund (freesound.org/s/30989/)

CC0 audio (no attribution required):

- Disco Clap — NenadSimic (freesound.org/s/169085/)
- Car Crash — squareal (freesound.org/s/237375/)
- Men Shouting Hey — Jace (freesound.org/s/57204/)
- Whoosh — qubodup (freesound.org/s/60013/)

3D Models:

- "Human Dude Guy" — hat_my_guy (poly.pizza/m/83DpVkzvWk)
- "Revolver" — Quaternius (poly.pizza/m/E7IaG9TptR)

License CC BY 4.0: https://creativecommons.org/licenses/by/4.0/

Full attribution details, usage locations, and license URLs are in [ATTRIBUTIONS.md](ATTRIBUTIONS.md).
