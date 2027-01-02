# GAMMA — ROOT

## PROJECT OVERVIEW
Party game platform: Colyseus WebSocket server (TypeScript) + Svelte SPA client (phone + TV in one app) + Go Kubernetes operator.

## TECH STACK
| Layer | Technology |
|-------|-----------|
| Game server | Colyseus 0.15 + Express, TypeScript, Node 22 LTS |
| Client | Svelte 4 + Vite, TypeScript (unified phone + TV SPA) |
| State sync | Colyseus Schema (in-memory only — no persistent DB) |
| Infra | Docker Compose (dev), Kubernetes via Go operator (prod) |
| Observability | OpenTelemetry (server) |
| Tests | Vitest (server + client unit), Playwright (e2e) |

## REPO STRUCTURE
```
gamma/
├── server/src/
│   ├── rooms/          GammaRoom.ts — single Colyseus room type (+ roomHandoff.ts, playerNameUtils.ts)
│   ├── games/          BaseGame + 22 registry-NN-slug plugin dirs (auto-discovered)
│   ├── schema/         Colyseus Schema definitions (RoomState, PlayerState, …)
│   ├── utils/          rng.ts, bracket.ts, los.ts, tilemap.ts, ranking.ts, objectStore.ts, …
│   ├── tts/            News Broadcast speech: Azure/Google engines, job queue, clips (ADR-010)
│   ├── matchmakeGuards.ts  launch guards on /matchmake/* (+ clientAddress.ts, clientVersion.ts, roomCreationLimit.ts, matchmakeRefusals.ts, turnstile.ts)
│   ├── drain.ts        SIGTERM drain, room placement across pods, per-pod public address (ADR-009)
│   ├── redisPresence.ts Redis presence extensions for multi-pod hand-off & rate counters
│   ├── config.ts       origin allowlist & runtime server config
│   └── telemetry.ts    OTEL meter/tracer exports
├── client/
│   ├── app/src/        Svelte SPA — screens/, games/, components/, lib/, stores/
│   └── shared/         colyseusClient.ts, types.ts, version.ts, playerIconDesign.ts, instructionSlides.ts
├── audio/              Static music tracks (15 MP3s) & SFX served at / via Vite extraStaticDir
├── models/             3D GLB assets (Medical Story, Western Standoff)
├── mobile/             Capacitor iOS/Android shell around client/app/dist
├── operator/           Go k8s operator — GammaInstance CRD
├── k8s/                CRDs + example GammaInstance manifests
├── helm/gamma-operator/ Helm chart for the operator (CRD, RBAC, Deployment, metrics Service)
├── e2e/                Playwright e2e tests + full-game playthrough suite (e2e/playthrough/)
├── scripts/            Local kind cluster harness (scripts/kind/), uptime-check.mjs
├── docs/               Architecture, ADRs, developer guides, game registry, launch runbook
└── Makefile            make dev / make test / make test-unit / make test-e2e / make generate
```

## CRITICAL CONVENTIONS

### Server
- One room type: `"gamma_room"` (GammaRoom.ts). Never add a second Colyseus room type.
- Game plugins live in `server/src/games/registry-NN-slug/index.ts` and are **auto-discovered** — no central registration required.
- Always use `server/src/utils/rng.ts` seeded RNG — never `Math.random()`.
- Do not store raw WebSocket client objects across async awaits — use `sessionId` and `room.clients` lookup.
- A client's address comes from `clientAddress.ts` `resolveClientAddress` (proxy header only from `TRUSTED_PROXY_CIDRS`) — never read `X-Forwarded-For` / `CF-Connecting-IP` directly. Matchmaking refusals use the `4013–4016` codes in `matchmakeRefusals.ts` (see `server/src/rooms/AGENTS.md`).

### Client
- Single Vite build for phone AND TV — do not split into two apps.
- `verbatimModuleSyntax` MUST NOT be set in `client/app/tsconfig.json` (Svelte Vite plugin incompatibility).
- Viewer (TV) components are display-only — never call `room.send()` from viewer code.
- Runtime server URL (and Turnstile site key) are injected via `window.__GAMMA_CONFIG__` from `/config.js` in container deployments.
- When `state.viewScreenConnected` is true, passive phone views (instructions, scoreboard, game over, and TV-driven reveals) collapse to streamlined "Eyes on the TV" views rather than duplicating TV content.
- Synthesized game sound effects use `client/app/src/games/shared/webAudioFx.ts` (deterministic LCG noise, no `Math.random()`) + `TvSoundToggle.svelte`.

### General
- No persistent database — all game state is in-memory Colyseus Schema.
- Feature branches: `feature/<slug>`, fixes: `fix/<slug>`.
- Commit messages (and squash-merge PR titles) use Conventional Commits: release-please derives versions and `CHANGELOG.md` from them (`docs/developers/releasing.md`). Never tag or bump versions by hand.

## MAKE COMMANDS
```bash
make dev              # start server + client in watch mode
make test             # server unit tests + Playwright e2e
make test-unit        # vitest server unit tests (client unit tests: npm run test --workspace=client/app, or npm test for both)
make test-e2e         # Playwright end-to-end (starts server + client itself)
make test-playthrough # every game played to game_over (e2e/playthrough, ~90 min)
make test-multipod    # room hand-off between two server processes over Redis (Docker; CONTAINER_ENGINE=nerdctl)
make test-kind        # whole stack in kind: operator, Envoy Gateway, 2 server pods, Redis, web app; tested through the gateway (scripts/kind/)
make operator-test    # Go operator unit tests
make lint             # ESLint across server and client
make smoke            # acceptance-criteria smoke tests
make generate         # regenerate Go deepcopy + CRD manifests (operator)
make build            # build server TypeScript + Svelte bundles (npm run build)
make docker-build     # production Docker images (server, client)
make compose-up       # full local stack via Docker Compose
make mobile-sync      # build mobile web bundle (VITE_MOBILE_BUILD=1) + cap sync
```

## KEY DOCS
- `docs/onboarding.md` — quickstart for new devs
- `docs/architecture.md` — system architecture and room/game lifecycle
- `docs/developers/contributing-games.md` — full game plugin guide
- `docs/developers/audio.md` — static audio pipeline, music manager, Web Audio SFX
- `docs/developers/releasing.md` — release-please releases, Conventional Commits
- `docs/resilience-audit.md` — disconnect, reconnect, parking, and rainy-day guarantees (RES-01…RES-10)
- `docs/security.md` — threat model, launch guards, privacy
- `docs/launch-runbook.md` — production deployment & launch checklist
- `docs/adr/` — architecture decision records

## SUBDIRECTORY AGENTS.MD
| Path | Covers |
|------|--------|
| `server/src/games/AGENTS.md` | Game plugin system, BaseGame API, all 22 registered games |
| `server/src/rooms/AGENTS.md` | GammaRoom internals, message handlers, reconnect flow, launch guards |
| `client/app/src/AGENTS.md` | SPA routing, player vs viewer split, state management, audio/SFX, theming |
| `client/shared/AGENTS.md` | Connection layer, shared types, instruction slides, icon design |
| `operator/AGENTS.md` | Go operator, GammaInstance CRD, reconcile order |
