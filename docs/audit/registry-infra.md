# Audit Registry — Infra, Operator, TTS, CI, Mobile, Docs (2026-12-06)

Part of the [2026-12-06 audit registry](./README.md). Severity: 🔴 critical · 🟠 high · 🟡 medium · 🔵 low.
Status: ☐ open · ✅ fixed · ⏭ deferred (reason given).

Note: Go, Docker and Helm are not installed on the audit machine — operator/chart/image findings are reasoned from source plus Kubernetes/Helm semantics.

## Operator & Helm

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| INF-01 | 🔴 | Helm-installed operator can't reconcile: it creates a RoleBinding to the `-resources` ClusterRole (create/update/delete) that it doesn't itself hold and has no `bind` verb → RBAC escalation check rejects it → every reconcile Forbidden at step 0. Hidden by fake-client/envtest admin creds. | `helm/.../clusterrole.yaml:36-87`; `rbac.go:57-81` | ✅ |
| INF-02 | 🟠 | Hot loop: `deploy.Annotations = annotations` replaces the whole map (strips `deployment.kubernetes.io/revision`) and pod-template annotations (strips `kubectl rollout restart` marker) → Deployment controller ↔ operator fight forever; restarts trigger double rollouts. | `server.go:42-76` | ✅ |
| INF-03 | 🟠 | SeaweedFS Deployment with RWO PVC uses default RollingUpdate → Multi-Attach stall or two `weed` processes on one volume. | `object_store.go:92-99` | ✅ |
| INF-04 | 🟠 | CRD lives in `templates/` without `helm.sh/resource-policy: keep` → `helm uninstall` deletes the CRD and cascades every GammaInstance + PVC data; finalizers then hang. | `helm/.../templates/crds/` | ✅ |
| INF-05 | 🟠 | (unconfirmed) SeaweedFS S3 creds passed as `WEED_S3_ACCESS_KEY/SECRET_KEY`, which SeaweedFS doesn't read → S3 API likely open; no NetworkPolicy. | `object_store_auth.go:86-110` | ✅ confirmed: SeaweedFS 4.21 `weed/s3api/auth_credentials.go` reads only `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` (no identities → auth off) |
| INF-06 | 🟡 | With HPA on, `Replicas=nil` on Update defaults to 1 → every reconcile scales the server to 1 (rooms lost). | `server.go:51-55` | ✅ |
| INF-07 | 🟡 | `production.yaml` example: 3 replicas + proxy annotation + HPA min 2 but no proxy deployed; raw `ALLOWED_ORIGINS` env instead of `spec.server.allowedOrigins`. | `k8s/examples/production.yaml` | ✅ |
| INF-08 | 🟡 | Default images `ghcr.io/gamma/...` ≠ release registry `ghcr.io/<owner>`; OCI chart always deploys operator `:latest`. | `values.yaml:12-13`; `gammainstance_types.go:182,205` | ✅ |
| INF-09 | 🟡 | Operator reads Secrets through the cache → cluster-wide Secret informer (memory + blast radius). | `cmd/main.go:54-62`; `redis_auth.go:58-71` | ✅ |
| INF-10 | 🟡 | D20 graceful-drain claim wrong: terminating pod leaves endpoints immediately; every rollout ends all live games. | `server.go:57-131`; `operator/AGENTS.md` | ✅ drain now waits (≤300s) while game sockets are open; docs corrected — rooms still cannot migrate between pods |
| INF-11 | 🟡 | Status conditions never cleared after recovery; `TTSDependenciesReady` never persisted. | `gammainstance_controller.go:112-126,304-353` | ✅ |
| INF-12 | 🟡 | `constrained.yaml` Redis limit 128Mi < default maxmemory 200mb → OOM. | `k8s/examples/constrained.yaml:39-47` | ✅ |
| INF-13 | 🟡 | Redis password rotation: Secrets not watched, no checksum annotation → NOAUTH on next restart. | `redis_auth.go:26-31` | ✅ |
| INF-14 | 🟡 | TTS worker: no `terminationGracePeriodSeconds` (30 s vs 120 s drain), 300 s lease; no startupProbe / model volume → crash-loop on slow HF download. | `tts.go:143-253` | ✅ |
| INF-15 | 🔵 | Cleanup deletes Ingress/HPA/Service by name without `IsControlledBy`. | `autoscaling.go:103`; `networking.go:262`; `tts.go:307` | ✅ |
| INF-16 | 🔵 | Helm pod lacks `seccompProfile: RuntimeDefault`; no `events` create RBAC. | `values.yaml:67-76` | ✅ |
| INF-17 | 🔵 | Redis `allkeys-lru` can evict presence/queue/lease keys (use `volatile-lru`/`noeviction`). | `redis.go:28-34` | ✅ |
| INF-18 | 🔵 | (unconfirmed) Foreground-cascade deletion can remove the operator RoleBinding before the finalizer deletes PVCs. | `gammainstance_controller.go:74-84,360-379` | ✅ confirmed: foreground GC deletes owned dependents while other finalizers are still pending |

## TTS service

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| INF-20 | 🟡 | Content-hash dedup shares a job across rooms but room teardown deletes it → room B loses audio mid-game when room A ends. | `tts/api-go/internal/app/server.go:300-318,503-547,772-800` | ✅ |
| INF-21 | 🟡 | Worker orphan cleanup deletes the shared per-job artifact key after losing a lease → "ready" job 404s. | `worker.py:309-325`; `server.go:845` | ✅ |
| INF-22 | 🔵 | Worker health check ignores staleness (`TTS_WORKER_HEALTH_MAX_AGE_SECONDS` unused). | `health_server.py:29-53` | ✅ |
| INF-23 | 🔵 | HF model revision unpinned (determinism + supply chain). | `runtime.py:112-117` | ✅ |
| INF-24 | 🔵 | `/readyz?deep=1` unauthenticated write+delete per call; no `MaxBytesReader`; no http.Server timeouts. | `api-go server.go:119` | ✅ |

## CI / release / images / compose

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| INF-30 | 🟠 | CI red on HEAD: 3 lint errors + `tsc -p server/tsconfig.test.json` 5 errors (`gamma-room-origin.test.ts` `onAuth`) → e2e skipped, releases blocked. | `ci.yml:37-49,270` | ⏭ errors are in server/client source files owned by the parallel client/server work stream (handed off); CI-side fixes landed under INF-34 |
| INF-31 | 🟠 | e2e + quickstart broken by fail-closed origins: no `ALLOWED_ORIGINS` in globalSetup / CI; root `.env` never loaded (dotenv cwd = `server/`). (Same root cause as SRV-07.) | `e2e/globalSetup.ts`; `server/src/index.ts:16` | ✅ |
| INF-32 | 🟠 | Mobile release uses Node 20 but `@capacitor/cli` 8.5 requires ≥22 → `cap sync` aborts every run. | `mobile-release.yml:42-66` | ✅ |
| INF-33 | 🟡 | EOL runtimes: Node 20 (server/client images, CI, engines), nginx 1.25. | Dockerfiles; workflows | ✅ |
| INF-34 | 🟡 | Missing CI gates: no svelte-check/tsc for client, no CRD/deepcopy drift check, worker unittests never run, no gofmt; server suite runs twice. | `ci.yml` | ✅ |
| INF-35 | 🟡 | Release sequencing: GitHub release/Helm push don't wait for images; `cancel-in-progress` on main cancels the CI a release waits on; tag check on a tagless shallow clone. | `release.yml:35,221-255`; `ci.yml:10-12` | ✅ |
| INF-36 | 🟡 | Compose gates the game server on TTS readiness (worker model download) → no gameplay until HF download completes. | `docker-compose.yml:172-174` | ✅ |
| INF-37 | 🟡 | `make ios-build` wrong project path; mobile versions always 1.0.0. | `Makefile:142-146`; `mobile-release.yml:75` | ✅ |
| INF-38 | 🟡 | Signing outputs not gitignored (`mobile/ios/build/*.ipa`, `*.jks`, `*.keystore`). | `mobile/*/.gitignore` | ✅ |
| INF-39 | 🔵 | `.dockerignore` `dist/`/`coverage/` only match root (90 MB `client/app/dist` in context); `.env` not excluded. | `.dockerignore:11-12` | ✅ |
| INF-40 | 🔵 | `mobile-release.yml` interpolates `inputs.version` into `run:` (injection); `gh release create` tags default branch. | `mobile-release.yml:84,99` | ✅ |
| INF-41 | 🔵 | Actions pinned to mutable tags with `packages: write`. | all workflows | ✅ |
| INF-42 | 🔵 | Compose publishes passwordless Redis / dev S3 on 0.0.0.0; `GAMMA_SERVER_URL=ws://localhost` silently discarded. | `docker-compose.yml:37-58,184-194` | ✅ |
| INF-43 | 🔵 | e2e harness: stale `dist` reuse, orphaned processes on setup failure, no `workers: 1`, `trace: on-first-retry` with 0 retries never traces; 3/18 games covered. | `e2e/globalSetup.ts`; `playwright.config.ts` | ✅ harness fixed (game coverage 3/18 is test-authoring work, not a harness defect — left for follow-up) |
| INF-44 | 🔵 | (unconfirmed) Native app can't reach `ws://` LAN servers (no cleartext / ATS config). | `mobile/capacitor.config.ts:44-48` | ✅ confirmed: Apple ATS docs (iOS 17+ blocks IP-address loads) + Capacitor 8.5 (Android cleartext off since API 28, WebView mixed content off); iOS fixed for all builds, Android opt-in dev flag |

## Docs drift

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| DOC-01 | 🟡 | README claims "30 room creates/minute (GammaOperatorPolicy)" — no such CRD or limit; README says "Host a Room" for the TV. | `README.md:41,297` | ✅ |
| DOC-02 | 🔵 | onboarding: `/colyseus` monitor doesn't exist; `VITE_SERVER_URL` advice wrong (localhost filtered; `ALLOWED_ORIGINS` matters); `k8s/` has no RBAC. | `docs/onboarding.md` | ✅ |
| DOC-03 | 🔵 | Root AGENTS.md: `make e2e` doesn't exist (`test-e2e`), `make build` isn't Docker, Helm chart isn't under `k8s/`. | `AGENTS.md` | ✅ |
| DOC-04 | 🔵 | `operator/AGENTS.md` field names/defaults wrong; claims no envtest; claims RBAC markers match Helm. | `operator/AGENTS.md` | ✅ |
| DOC-05 | 🔵 | `docs/developers/audio.md` wrong asset path; omits the `REFERENCED_AUDIO` allowlist step. | `docs/developers/audio.md:96-116` | ✅ |
| DOC-06 | 🔵 | `.env.example`: worker token claim wrong; `DOCKER_REGISTRY`, `OPERATOR_NAMESPACE`, `CLIENT_PORT` never read; `AUDIO_OVERLAY_SWEEP_*` missing. | `.env.example` | ✅ |
| DOC-07 | 🔵 | `rooms/AGENTS.md` / `games/AGENTS.md` stale (line counts, `viewScreenSessionId`, missing registry-44/45, `isPlayerActive` signature); `client/shared/AGENTS.md` URL precedence wrong. | AGENTS.md files | ☐ |
