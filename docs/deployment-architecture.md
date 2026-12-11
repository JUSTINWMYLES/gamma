# Gamma — Deployment Architecture

This document covers how Gamma is deployed on Kubernetes, how traffic is routed,
and how the server and client containers relate to each other.

---

## Container Images

| Image | Source | Purpose |
|---|---|---|
| `ghcr.io/<owner>/gamma-server` | `server/Dockerfile` | Colyseus game server (WebSocket + HTTP API) |
| `ghcr.io/<owner>/gamma-client` | `client/app/Dockerfile` | Unified SPA served by nginx (handles both TV/viewer and phone/player roles) |
| `ghcr.io/<owner>/gamma-operator` | `operator/Dockerfile` | Kubernetes operator (controller-manager) |

### Why a single client image?

`client/app` is the unified SPA for both client types:
- **TV / Viewer** — when opened on a browser/TV and "Display" is selected, the app
  connects to the Colyseus server as `role: "view_screen"` and renders shared game
  state on the big screen.
- **Phone / Player** — when opened on a mobile browser and "Player" is selected,
  the app connects as `role: "player"` and shows the phone input UI.

There is no need to run separate containers for the TV and phone interfaces.
`client/phone` and `client/tv` in the repository are legacy packages that are not
built or deployed; all production traffic goes through `client/app`.

### Runtime server URL injection

The client image is a static SPA and must not have a deployment-specific server URL baked into the image.

At deployment time, the public Colyseus URL is provided via runtime config:
- the client container renders `/config.js` from `GAMMA_SERVER_URL`
- the SPA reads `window.__GAMMA_CONFIG__.serverUrl` at runtime
- when no explicit URL is injected, the SPA derives the server URL from `window.location`

---

## Kubernetes Deployment (Operator-Managed)

The Gamma Kubernetes operator watches `GammaInstance` custom resources and manages
all game infrastructure. Applying a single CR deploys the full application stack.

### Separate Pods — Server and Client are NOT Sidecars

Server and Client run as **separate Kubernetes Deployments** (not as sidecars in
the same Pod). This separation is intentional:

- **Independent scaling** — the server handles stateful WebSocket rooms; the client
  is a stateless static file server. They have different scaling characteristics.
- **Independent rollouts** — client-only UI changes can be rolled out without
  touching the server, and vice versa.
- **Failure isolation** — a crash in the client nginx process does not affect
  active game sessions on the server.

```
Namespace: <gammainstance-name>
│
├── Deployment: <name>-server    (Colyseus, 1 replica)
│   │  or, with 2+ replicas: StatefulSet <name>-server (pods -0, -1, …)
│   └── Pod: gamma-server
│       └── Container: server   (node server/dist/index.js, port 2567)
│
├── Deployment: <name>-client    (nginx SPA, 1+ replicas)
│   └── Pod: gamma-client
│       └── Container: client   (nginx, port 80)
│
├── StatefulSet: <name>-redis    (if redis backend is enabled)
│   └── Pod: gamma-redis
│       └── Container: redis    (port 6379)
│
├── Deployment: <name>-object-store   (SeaweedFS, only when clip storage is on
│   │                                  and spec.objectStore.external is unset)
│   └── PVC: <name>-object-store-data
│
├── Service: <name>-server       (ClusterIP, port 2567, sticky sessions)
├── Service: <name>-server-<n>   (one per server pod, with 2+ replicas)
├── Service: <name>-client       (ClusterIP, port 80)
├── Service: <name>-redis        (ClusterIP + headless, port 6379)
├── Service: <name>-object-store (ClusterIP, S3 API port 8333, with the store)
│
└── Ingress: <name>              (optional, nginx ingress controller)
```

---

## Traffic Ingress

### Overview

```
Internet
    │
    ▼
┌──────────────────────────────────────────────────────┐
│  Kubernetes Ingress  (nginx ingress controller)      │
│                                                      │
│  Host: gamma.example.com                             │
│                                                      │
│   /ws/*  ──────────────────────► <name>-server:2567  │  WebSocket
│   /*      ─────────────────────► <name>-client:80    │  HTTP (SPA)
└──────────────────────────────────────────────────────┘
```

### Path routing

| Path | Upstream Service | Port | Protocol |
|---|---|---|---|
| `/ws/p/<n>` (prefix, 2+ server replicas) | `<name>-server-<n>` | 2567 | WebSocket to one pod |
| `/api/audio-overlay` (prefix) | `<name>-server` | 2567 | HTTP: Audio Overlay clips |
| `/api/tts` (prefix) | `<name>-server` | 2567 | HTTP: News Broadcast speech clips (`/api/tts/audio/<id>`) |
| `/ws` (prefix) | `<name>-server` | 2567 | WebSocket, matchmaking HTTP |
| `/` (prefix, catch-all) | `<name>-client` | 80 | HTTP |

### nginx — two distinct roles

1. **nginx inside the `gamma-client` container** — serves the compiled SPA static
   files. On any path that doesn't match a static asset it returns `index.html` so
   client-side routing works correctly (SPA fallback).

2. **nginx Ingress Controller** (cluster-level) — the Kubernetes Ingress resource
   is annotated for the nginx ingress controller. It handles:
   - WebSocket upgrade (`proxy-read-timeout`, `proxy-send-timeout` set to 3600 s).
   - Sticky sessions for the game server via cookie affinity (`gamma-sticky`
     cookie, 1-hour max-age) so active WebSocket connections are not moved between
     server replicas mid-game.
   - IP-hash upstream selection (`upstream-hash-by: $remote_addr`) as a secondary
     stickiness mechanism.

Relevant ingress annotations set by the operator:

```yaml
nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
nginx.ingress.kubernetes.io/upstream-hash-by: "$remote_addr"
nginx.ingress.kubernetes.io/affinity: "cookie"
nginx.ingress.kubernetes.io/affinity-mode: "persistent"
nginx.ingress.kubernetes.io/session-cookie-name: "gamma-sticky"
nginx.ingress.kubernetes.io/session-cookie-max-age: "3600"
nginx.ingress.kubernetes.io/proxy-http-version: "1.1"
```

User-supplied annotations in the `GammaInstance` spec override these defaults.

### Two server pods: per-pod routing and room hand-off

With `spec.server.replicas: 2` (Redis enabled and an Ingress host or
`client.serverUrl`), the server runs as a StatefulSet. Each pod advertises
`<host>/ws/p/<ordinal>` as its Colyseus `publicAddress`. Matchmaking still goes
through `/ws`, but the WebSocket for a room always opens on the pod that hosts
it. No proxy is involved.

When a pod is stopped for a rollout or a node drain, it moves each room to the
other pod at the room's next lobby or results screen: same code, same players,
host and scores, with a 1–2 s "Switching servers…" on the phones and TV. A
game in progress finishes first. See
[ADR-009](adr/009-multi-pod-handoff.md).

The operator sets these server variables; set them yourself outside it:

| Variable | Meaning |
|---|---|
| `GAMMA_DRAIN_MAX_SECONDS` | On SIGTERM, how long to keep moving rooms to other pods before exiting (operator: 540). Unset/0: exit at once. |
| `GAMMA_PUBLIC_ADDRESS` | The address this pod advertises to clients, without scheme, e.g. `gamma.example.com/ws/p/{ordinal}`. |
| `POD_NAME` | Fills `{ordinal}` from its trailing `-<n>` (StatefulSet pod name). |
| `STATE_BACKEND=redis`, `REDIS_URL` | Required for more than one server process. |

### News Broadcast speech and clip storage

News Broadcast speech runs inside the game server. There is no TTS
Deployment, queue or worker. The server sends each line to a cloud speech
API and serves the clip to browsers at `/api/tts/audio/<id>` (also
`/ws/api/tts/audio/<id>` and, per pod, `/ws/p/<n>/...`). Browsers never talk
to the speech API or a bucket. Where clips wait depends on
`tts.objectStore.enabled`:

- **Off (default): just in time, in memory.** Only the segment on air and the
  next one are synthesized, and each clip is freed once it has aired. A room
  that ends early pays only for what aired, but each clip has only the length
  of the segment before it to be made.
- **On: made ahead, in the bucket.** Every clip is made as soon as its script
  is filed and kept in the bucket only. The server pulls it into memory when
  the segment before it goes on air, then deletes it from memory and the
  bucket once it has aired. It also deletes the clips of a room that ends.
  Each clip gets minutes to ride out a slow or failing engine, and memory
  still holds about two clips per room. The cost: a room that ends early has
  paid for segments that never aired.

| `spec.tts` | Effect |
|---|---|
| `engine: none` (default) | No speech, captions only. No TTS env is injected. |
| `engine: azure` + `azure.region` + `secretRef` | Azure AI Speech. The F0 (free) tier includes 0.5M characters a month. |
| `engine: google` + `secretRef` | Google Cloud Text-to-Speech. Needs a project with billing enabled. About 1M characters a month are free for WaveNet, Neural2 and Chirp 3 HD voices, and 4M for Standard voices. |
| `dailyCharLimit` | Caps the characters each server process sends per day. With N server pods the total can reach N times the limit. |
| `requestsPerMinute` | Caps the requests each server process sends to the engine per minute, also per process. Azure F0 allows 20 a minute, so set 18 there. |
| `objectStore.enabled` | Makes clips ahead and keeps them in the shared object store until they air, instead of just in time in memory (see above). More robust against a slow or failing engine, but rooms that end early pay for unaired segments. Recommended with an external R2 store. |

The API key reaches the server only through a `secretKeyRef` to `spec.tts.secretRef`,
never as a plain value. The default key names are `AZURE_SPEECH_KEY` and
`GOOGLE_TTS_API_KEY`.

`spec.objectStore` is the S3-compatible store shared by Audio Overlay and TTS
clip storage. It is used only when one of them is enabled. By default the operator
runs a single SeaweedFS pod with a PVC (`<name>-object-store`). With
`spec.objectStore.external` (endpoint, `useSSL`, `region`, and a Secret with
`accessKey`/`secretKey`), for example a Cloudflare R2 bucket, nothing is
deployed and both features use that service. See
[`k8s/examples/production.yaml`](../k8s/examples/production.yaml) (Azure with
in-cluster SeaweedFS) and
[`k8s/examples/external-object-store.yaml`](../k8s/examples/external-object-store.yaml)
(Google with R2).

For TTS clip storage, an external Cloudflare R2 bucket is the recommended
store: R2 has a free tier and no egress charges, and it needs no PVC in the cluster.
Give the bucket a 1-day lifecycle rule on `<prefix>/rooms/` (by default
`tts/rooms/`). The server deletes a room's clips when the room ends, so the
rule is only a backstop for clips left behind by a crashed pod.

### Ingress is optional

If `spec.networking.ingress.enabled` is `false` (the default for local/dev
installs) no Ingress is created. You can reach the services directly via
`kubectl port-forward` or by configuring your own ingress separately.

---

## Release Artifacts

Releases are cut by release-please ([`docs/developers/releasing.md`](developers/releasing.md)):
merging its release PR tags `vX.Y.Z`, and `release.yml` then pushes the images and
attaches these artifacts to the GitHub release:

| Artifact | Format | Contents |
|---|---|---|
| `gamma-server-<version>.tgz` | npm tarball (`npm pack`) | Compiled server JS + `package.json` |
| `gamma-client-<version>.tar.gz` | gzip tarball | Compiled SPA static files (`client/app/dist/`) |
| `gamma-operator-<version>.tgz` | Helm OCI tarball | Helm chart pushed to `oci://ghcr.io/<owner>/helm-charts` |
| `gamma-v<version>.aab` | Android App Bundle | **Unsigned** AAB (+ mapping, SHA-256) from `mobile-release.yml`; signed in the private deploy repo |

Tarballs are used instead of zip files because the target environment is Linux and
`tar`/`gzip` are universally available without additional tooling.

The server tarball follows the [npm pack](https://docs.npmjs.com/cli/v10/commands/npm-pack)
convention, so it stays as `.tgz` rather than a generic `.tar.gz`: it can be installed
directly with `npm install gamma-server-<version>.tgz` or published to any npm-compatible
registry with `npm publish gamma-server-<version>.tgz`.
The package is marked `"private": true` so it will not be accidentally published to
the public npm registry.

---

## Local Development

For local development (`make dev`) neither Kubernetes nor Docker is required:

```
npm run dev          # starts Colyseus server + client/app Vite dev server concurrently
```

The server uses an in-memory state backend (`STATE_BACKEND=memory`). Redis is only
used in Kubernetes deployments where the operator sets `STATE_BACKEND=redis` and
`REDIS_URL` automatically.

See [k8s-operator-design.md](./k8s-operator-design.md) for full operator design
details and [architecture.md](./architecture.md) for the application architecture.
