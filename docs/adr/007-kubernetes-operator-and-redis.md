# ADR-007: Kubernetes Operator Design and Redis Backend

**Date:** 2025-07 (amended 2026-12 by ADR-009 and ADR-010)
**Status:** Active (amended by [ADR-009](009-multi-pod-handoff.md) and [ADR-010](010-in-server-tts.md))

> **Amendments since 2025-07:**
> - **Multi-pod hand-off ([ADR-009](009-multi-pod-handoff.md)):** Lifts the single-server-replica cap via a StatefulSet + per-pod Services/routes (`/ws/p/<n>`) and SIGTERM room hand-off (`5s` preStop, `GAMMA_DRAIN_MAX_SECONDS=540`, `575s` terminationGracePeriodSeconds).
> - **Networking modes:** `spec.networking.mode` supports `tunnel` (Cloudflare Tunnel, recommended) and `gateway` (Gateway API HTTPRoutes), with `sessionAffinity: None`; `ingress` is deprecated.
> - **TTS queue removed ([ADR-010](010-in-server-tts.md)):** News Broadcast speech runs inside the game server; Redis holds only the Colyseus room directory/presence, draining flags, hand-off snapshots, and per-address rate-limit counters.
> - **Cleanup & full CRD spec:** Deletion uses finalizer `gamma.io/gammainstance-finalizer` (for Redis PVCs and the non-owner-referenced operator `RoleBinding`). See `operator/AGENTS.md` for the complete current `GammaInstanceSpec` (`tts`, `audioOverlay`, `objectStore`, `turnstile`, `appLinks`, `roomCreateLimit`, `clientUpdate`, etc.).

## Context

Gamma needs a way to deploy to Kubernetes so it can run reliably in cloud or
self-hosted environments. The core challenge is that Gamma is composed of three
tightly coupled components — a Colyseus game server, a static-asset client, and
a shared state store — that all need to be configured together consistently. A
plain Helm chart for the full application would require operators to understand
and coordinate many interdependent values; a Kubernetes operator can encode that
coordination automatically.

Additionally, Colyseus maintains in-memory game state (rooms, player sessions,
scores). That in-room state always stays in the room process's memory — even
with Redis configured — so the server runs as a single replica. What a shared
backend provides is the *room directory and presence* (which rooms exist,
seat reservations) plus the TTS job queue, not in-game state replication.

Options considered for deployment packaging:
1. **Plain Helm chart** — all three components parameterised in one chart
2. **Kustomize overlays** — base manifests plus environment patches
3. **Kubernetes Operator (controller-runtime)** — a CRD-driven control loop that
   owns the lifecycle of all three components

Options considered for the shared backend (room directory, presence, TTS queue):
1. **In-memory only** — single replica, state lives in the Node.js process
2. **Redis** — fast, purpose-built key-value store widely supported by game
   networking frameworks
3. **PostgreSQL** — full relational database, higher operational overhead

## Decision

### Deployment: Kubernetes Operator

Build a Kubernetes operator using
[controller-runtime](https://github.com/kubernetes-sigs/controller-runtime)
(kubebuilder scaffolding) with a single `GammaInstance` CRD that drives the
lifecycle of the server, client, and Redis components.

A small Helm chart (`helm/gamma-operator/`) installs only the operator itself
(Deployment + RBAC + CRD). The operator then creates and manages all game
resources in response to `GammaInstance` CR changes.

### State Backend: Redis

Use Redis as the shared state backend for Colyseus when running in Kubernetes.
The operator deploys a Redis StatefulSet alongside the server pods and injects
`STATE_BACKEND=redis` and `REDIS_URL` into the server containers automatically.
Redis remains optional; users can set `redis.enabled: false` to fall back to
single-replica in-memory mode.

## Rationale

### Why an operator over a plain Helm chart?

- **Encodes operational knowledge.** The controller reconciles desired → actual
  state continuously. If a Deployment is accidentally deleted it is re-created;
  if a Service is misconfigured it is corrected on the next reconcile.
- **Reduces configuration surface.** Users declare *what* they want (`image`,
  `replicas`, `host`) rather than *how* to wire it up. The operator derives
  `REDIS_URL`, runtime client server URL, ingress annotations, sticky-session config,
  etc. from the single CR.
- **Lifecycle coupling.** All child resources (Deployments, StatefulSet, Service,
  Ingress, HPA) are owned by the `GammaInstance` via owner references, so
  deleting the CR cleans up everything automatically.
- **Status feedback.** The operator aggregates component health into
  `GammaInstance.status.phase` (`Running`, `Deploying`, `Degraded`, `Failed`),
  giving operators a single place to observe deployment health.

### Why controller-runtime (not a raw operator SDK or plain controller)?

- controller-runtime provides a high-level `createOrUpdate` primitive, scheme
  registration, leader election, and metrics integration with minimal boilerplate.
- It is the standard library used by kubebuilder-generated operators and is
  well-maintained by sig-controller-runtime.
- Pure Go: no code generation step required beyond `controller-gen` for deep-copy
  and CRD manifests, which are checked in alongside the Go source.

### Why Redis?

- **Colyseus compatibility.** Colyseus has first-class support for Redis as a
  presence/driver backend via `RedisPresence`/`RedisDriver`. The server already
  checks the `STATE_BACKEND` and `REDIS_URL` environment variables to switch
  between in-memory and Redis modes. Note this shares only the **room
  directory and presence** across pods — in-room game state (scores, phase,
  round data) lives in the Colyseus room process memory and is never written
  to Redis, which is why server replicas were capped at 1. (ADR-009 lifts the
  cap: per-pod routing sends each client to the pod hosting its room, and a
  draining pod hands its rooms over between games.)
- **Low latency.** Redis serves sub-millisecond reads/writes over a local
  cluster network, meeting the real-time requirements of room discovery,
  presence, and the TTS job queue.
- **Operational simplicity.** A single-node Redis StatefulSet with a small
  PersistentVolumeClaim is sufficient for Gamma's workload. No sharding, no
  complex replication topology needed.
- **Persistence optional.** The operator configures Redis with `appendonly yes`
  so the room directory, presence, and TTS queue metadata survive Redis pod
  restarts during rolling updates. This is not game-state durability: if the
  *game server* pod restarts, in-progress rooms are lost regardless. The
  storage size is configurable in the CR (`redis.storage.size`).
- **Widely available.** The `redis:7-alpine` image is available on Docker Hub and
  most private registries. No additional vendor dependencies.
- **PostgreSQL rejected** because it introduces schema migrations, connection
  pooling, and significantly higher memory/CPU overhead for what is ultimately a
  transient, session-scoped cache. Game rooms expire within minutes; a relational
  store adds accidental complexity with no benefit.
- **In-memory-only rejected** for multi-replica scenarios because session affinity
  (sticky sessions) cannot guarantee 100% routing correctness across pods, and a
  pod restart would drop all active game rooms.

## Design Details

### CRD structure

```
GammaInstanceSpec
├── server               ServerSpec         (image, replicas, port, resources, env, secretEnvVars)
├── client               ClientSpec         (image, replicas, resources)
├── redis                RedisSpec          (enabled, image, resources, storage)
├── networking           NetworkingSpec     (ingress: className, host, tls, annotations)
├── autoscaling         *AutoscalingSpec    (enabled, minReplicas, maxReplicas, targetCPU)
└── observability        ObservabilitySpec  (enabled, otlpEndpoint, serviceName)
```

### Secret-sourced environment variables

The `server.secretEnvVars` field allows loading sensitive values (e.g., third-party
API keys for GIF services) from Kubernetes Secrets without embedding them in the
CR spec. Each entry specifies the environment variable name, the Secret name, and
the key within that Secret. The operator translates these into
`env[].valueFrom.secretKeyRef` entries on the server container.

### OTEL observability

The server emits OpenTelemetry traces and metrics over OTLP/HTTP. The
`observability` field in the CRD lets operators configure this without modifying
the server image:

- `enabled: true` with an `otlpEndpoint` pushes traces and metrics to a
  cluster-level OTEL Collector (e.g., OpenTelemetry Collector, Grafana Alloy).
- `enabled: false` disables telemetry entirely (useful for resource-constrained
  environments or when an OTEL pipeline is not available).
- When the field is omitted the server falls back to its built-in defaults
  (`OTEL_ENABLED=true`, pushing to `http://localhost:4318` — appropriate for
  development with a local collector sidecar).

## Consequences

- The operator must be installed (via the Helm chart) before any `GammaInstance`
  CR is created. This is a one-time cluster-level operation.
- Redis is deployed as a single-node StatefulSet. High-availability Redis (Redis
  Sentinel or Cluster) is out of scope for v1alpha1 but the `redis.image` field
  allows operators to substitute a HA Redis-compatible image.
- The CRD is in `v1alpha1`; breaking field changes require a version bump and
  migration plan before promoting to `v1beta1` or `v1`.
- The sticky-session timeout on the server Service (1 hour) means that a pod
  replacement during rolling updates may briefly break in-progress WebSocket
  connections for players whose pod is removed. The 15-second PreStop hook and
  60-second termination grace period mitigate this for most game rounds.
