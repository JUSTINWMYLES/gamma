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
- **TV / Viewer** — when opened on a browser/TV and **"Big screen"** is selected, the app
  connects to the Colyseus server as `role: "view_screen"` and renders shared game
  state on the big screen.
- **Phone / Player** — when opened on a mobile browser and **"I'm playing"** is selected,
  the app connects as `role: "player"` and shows the phone input UI.

There is no need to run separate containers for the TV and phone interfaces; all
production traffic goes through `client/app`.

### Runtime server URL injection

The client image is a static SPA and must not have a deployment-specific server URL baked into the image.

At deployment time, the public Colyseus URL (and optional Turnstile site key) are provided via runtime config:
- the client container renders `/config.js` from `GAMMA_SERVER_URL` and `GAMMA_TURNSTILE_SITE_KEY`
- the SPA reads `window.__GAMMA_CONFIG__` at runtime (`docs/k8s-client-runtime-config.md`)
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
├── RoleBinding: <name>-operator-rbac   (scoped write RBAC for the operator SA)
├── Secrets: <name>-redis-auth, <name>-object-store-auth (operator-generated)
│
├── Deployment: <name>-server    (Colyseus, 1 replica)
│   │  or, with 2+ replicas: StatefulSet <name>-server (pods -0, -1, …) + PDB
│   └── Pod: gamma-server
│       └── Container: server   (node server/dist/index.js, port 2567)
│
├── Deployment: <name>-client    (nginx-unprivileged SPA, 1+ replicas)
│   └── Pod: gamma-client
│       └── Container: client   (nginx-unprivileged, port 8080)
│
├── StatefulSet: <name>-redis    (if redis backend is enabled) + PDB
│   └── Pod: gamma-redis
│       └── Container: redis    (port 6379, --requirepass)
│
├── Deployment: <name>-object-store   (SeaweedFS, only when clip storage is on
│   │                                  and spec.objectStore.external is unset)
│   ├── PVC: <name>-object-store-data
│   ├── NetworkPolicy: <name>-object-store
│   └── PDB: <name>-object-store
│
├── Service: <name>-server       (ClusterIP, port 2567)
├── Service: <name>-server-<n>   (one per server pod, with 2+ replicas)
├── Service: <name>-client       (ClusterIP, port 80 → targetPort 8080)
├── Service: <name>-redis        (headless, clusterIP: None, port 6379)
├── Service: <name>-object-store (ClusterIP, S3 API port 8333, with the store)
│
└── Networking (spec.networking.mode, one of):
    ├── tunnel:  Deployment, ConfigMap, PDB <name>-cloudflared (Cloudflare Tunnel)
    ├── gateway: HTTPRoute <name> (+ <name>-server-<n> per pod) on your Gateway
    └── ingress: Ingress <name> (deprecated, ingress-nginx)
```

---

## Traffic Routing

`spec.networking.mode` picks how traffic reaches the instance. Every mode
routes the same paths (below).

| Mode | Use it when | The operator creates | In front |
|---|---|---|---|
| `tunnel` (recommended) | Cloudflare manages the domain | A cloudflared Deployment (2 replicas, one per node), the ConfigMap with its routing rules, a PDB | Cloudflare, which terminates TLS. No load balancer, ingress controller or cert-manager in the cluster. |
| `gateway` | You run a Gateway API controller | HTTPRoutes attached to your Gateway | Your Gateway and its load balancer. TLS at the Gateway. |
| `ingress` (deprecated) | Existing installs on ingress-nginx | An Ingress for ingress-nginx | ingress-nginx and its load balancer |
| `none` | Local and test clusters | Nothing | `kubectl port-forward`, or your own routing |

Without `mode`, the operator picks `ingress` when `networking.ingress.enabled`
is true (manifests written before the modes existed), `tunnel` when
`networking.host` or `networking.tunnel` is set, and otherwise `none`.
`status.networkingMode` (the `Network` column of `kubectl get gammainstance`)
shows the mode applied. Switching modes deletes the previous mode's objects.

The public address that clients and server pods use follows the mode:
`wss://<host>/ws` in tunnel mode, `wss://` or `ws://` per `gateway.tls` in
gateway mode, and per `ingress.tls.enabled` in ingress mode. The operator
injects it into the client (`GAMMA_SERVER_URL`) unless `client.serverUrl` is
set.

### Overview (tunnel mode)

```
Browser / app
    │  https://, wss://gamma.example.com
    ▼
Cloudflare edge          TLS, DNS, rate limiting
    │  through the tunnel: cloudflared dials out, nothing listens publicly
    ▼
cloudflared ×2           one per node, rules from ConfigMap <name>-cloudflared
    │  ^/ws/p/0(/|$)                        ──► <name>-server-0:2567  (2+ pods)
    │  ^/ws/p/1(/|$)                        ──► <name>-server-1:2567
    │  ^/api/audio-overlay, ^/api/tts, ^/ws ──► <name>-server:2567
    │  anything else                        ──► <name>-client:80
    ▼
Pods
```

### Path routing

| Path | Upstream Service | Port | Protocol |
|---|---|---|---|
| `/ws/p/<n>` (prefix, 2+ server replicas) | `<name>-server-<n>` | 2567 | WebSocket to one pod |
| `/api/audio-overlay` (prefix) | `<name>-server` | 2567 | HTTP: Audio Overlay clips |
| `/api/tts` (prefix) | `<name>-server` | 2567 | HTTP: News Broadcast speech clips (`/api/tts/audio/<id>`) |
| `/ws` (prefix) | `<name>-server` | 2567 | WebSocket, matchmaking HTTP |
| `/` (prefix, catch-all) | `<name>-client` | 80 | HTTP |

A prefix matches whole path segments: `/ws` matches `/ws` and `/ws/...`,
not `/wsx`. cloudflared takes the first matching rule, in the order shown;
the Gateway API and ingress-nginx prefer the longest prefix, which gives the
same result. Requests for any other hostname get a 404 from cloudflared.

### Tunnel mode (Cloudflare Tunnel)

```yaml
networking:
  host: gamma.example.com     # tunnel mode is the default once host is set
  tunnel:
    tunnelId: <TUNNEL-UUID>   # from `cloudflared tunnel create`
    credentialsSecretRef:
      name: gamma-tunnel      # key: credentials.json (default)
    # replicas: 2             # 1..10, spread across nodes
    # image: cloudflare/cloudflared:2026.12.0
    # resources: {}           # default 100m CPU / 128Mi, requests = limits
```

- The tunnel must be **locally managed**: created with `cloudflared tunnel
  create`, which writes the credentials file the Secret holds. A tunnel created
  in the Zero Trust dashboard takes its routes from Cloudflare, and its token
  is not supported here. The operator writes the routes: `config.yaml` in the
  ConfigMap `<name>-cloudflared`, regenerated from `spec.server.replicas` (or
  the HPA maximum) on every reconcile.
- cloudflared runs with `--no-autoupdate`, as a non-root user under the
  restricted Pod Security Standard. Its metrics port 2000 serves `/ready`,
  which answers 200 once the replica holds a connection to Cloudflare. The readiness probe uses
  it, and the `NetworkingReady` condition is `True` (`TunnelConnected`) while
  at least one replica is ready. Otherwise it is `False`
  (`TunnelNotConnected`), and the phase is `Degraded`.
- The pod template carries a `gamma.io/config-hash` annotation, so a change in
  the rules (for example a new server replica count) rolls cloudflared one
  pod at a time. A cloudflared pod that stops lets requests finish for 30 s,
  then closes the WebSockets passing through it. Those clients reconnect
  through the other replica and rejoin their room within
  `RECONNECT_GRACE_SECONDS`.
- The credentials Secret is mounted as a file and cloudflared reads it only at
  start. After replacing it, run `kubectl rollout restart
  deployment/<name>-cloudflared`.
- Cloudflare closes WebSockets when it restarts edge servers for a release,
  and closes WebSockets on which nothing is sent for a while. The server pings
  every client every 6 s (`WS_PING_INTERVAL_MS`), so game connections are never
  idle. Clients reconnect after a restart like after any other drop.
- The server reads each client's address from the `CF-Connecting-IP` header
  (see "Client address" below).

### Gateway API mode

```yaml
networking:
  mode: gateway
  host: gamma.example.com
  gateway:
    parentRef:
      name: public              # your Gateway
      namespace: gateway-system # empty = the instance's namespace
      sectionName: https        # optional: one listener
    tls: true                   # default; false → clients use ws://
    behindCloudflare: false     # true → client address from CF-Connecting-IP
```

- The operator creates the HTTPRoute `<name>` (shared server paths and the
  client) and, with 2+ server pods, one HTTPRoute `<name>-server-<n>` per pod
  for `/ws/p/<n>`. An HTTPRoute holds at most 16 rules, so one route per pod
  fits any replica count. All carry `hostnames: [<host>]`.
- Server rules set `timeouts.request: "0s"`, which disables the Gateway's
  request timeout, so it cannot cut game WebSockets. HTTPRoute timeouts are
  an Extended Gateway API feature.
- The operator does not install the Gateway API CRDs, a Gateway controller or
  the Gateway. The Gateway's listener must admit routes from the instance's
  namespace (`allowedRoutes.namespaces`; the default admits only its own
  namespace) and hold the TLS certificate.
- `NetworkingReady` follows the route status the Gateway reports for our
  `parentRef`: `RouteAccepted` (`True`), `RouteNotAccepted` or
  `RouteRefsUnresolved` (`False`, with the Gateway's message), `RoutePending`
  (no answer yet). Without the Gateway API CRDs the instance still deploys,
  with `GatewayAPINotInstalled` (`False`), and the phase is `Degraded`.
- The operator reads and writes HTTPRoutes only in gateway mode, and when an
  instance leaves gateway mode, to delete its routes. It watches HTTPRoutes
  only if the CRDs existed when it started; otherwise the 30 s requeue picks up
  route status.
- If your controller does not support HTTPRoute timeouts, it may reject the
  routes: the condition then shows the Gateway's reason. Envoy Gateway
  supports them. Check other controllers, such as NGINX Gateway Fabric,
  before you rely on them.

### Ingress mode (deprecated)

`mode: ingress` (or, without `mode`, `networking.ingress.enabled: true`)
creates an Ingress for ingress-nginx, as before. ingress-nginx is retired
upstream, with no releases after March 2026. Move to `tunnel` or `gateway`.
The Ingress host is `networking.ingress.host`, or `networking.host` when
that is empty. The operator sets these annotations, and annotations in the
spec override them:

```yaml
nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
nginx.ingress.kubernetes.io/affinity: "cookie"
nginx.ingress.kubernetes.io/affinity-mode: "persistent"
nginx.ingress.kubernetes.io/session-cookie-name: "gamma-sticky"
nginx.ingress.kubernetes.io/session-cookie-max-age: "3600"
nginx.ingress.kubernetes.io/proxy-http-version: "1.1"
```

The cookie affinity annotations predate per-pod routing (`upstream-hash-by` is intentionally omitted). Nothing needs them any more (next section).

The client container also runs nginx-unprivileged (port 8080), serving the SPA's static
files with `index.html` for any other path (SPA fallback), `/config.js` with `no-cache`,
and optional `/.well-known/*` files for mobile App/Universal Links.

### No session affinity needed

Tunnel and gateway mode have no cookie affinity, and the server Service uses
`sessionAffinity: None` in those modes. Nothing on the shared paths depends on
which server pod answers:

- **Matchmaking** (`POST /ws/matchmake/...`): any pod answers. Room lookup,
  creation and reconnection go through Redis (Colyseus presence and driver),
  and the reply names the pod that hosts the room by its `publicAddress`
  (`<host>/ws/p/<n>`). The client opens the room's WebSocket there, on a
  per-pod path.
- **Audio Overlay clips** (`/api/audio-overlay`) are in the shared object
  store, or sent inline over the game connection without one.
- **Speech clips** are in the memory of the pod that hosts the room, and the TV
  fetches them through that pod's own prefix (`/ws/p/<n>/api/tts/...`).
- **One server pod** (Deployment): during a rollout the old pod leaves the
  Service endpoints as it starts draining, so new requests reach the new pod,
  which receives the rooms (ADR-009).

`sessionAffinity: ClientIP` behind cloudflared or a Gateway would be worse
than useless: every request comes from a few proxy pod addresses, so it would
pin all players to one server pod per proxy pod. Ingress and `none` mode keep
`ClientIP` as before.

### Two server pods: per-pod routing and room hand-off

With `spec.server.replicas: 2` (Redis enabled and `networking.host` or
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

Server pods spread across nodes with a topology spread constraint on
`kubernetes.io/hostname` (`maxSkew: 1`, `whenUnsatisfiable: DoNotSchedule`).
Two pods on two nodes land one per node. Four pods on two nodes land two per
node, as no anti-affinity rule forbids sharing a node. Cordoned and tainted
nodes do not count (`nodeTaintsPolicy: Honor`), so a node drain or a dead
node never blocks the replacement pod. cloudflared spreads the same way.

### Server settings, app links, observability & client address

These `spec.server`, `spec.client`, and `spec.observability` fields become container variables when set:

| Field | Variable |
|---|---|
| `server.maxRoomsPerPod` | `MAX_ROOMS_PER_PROCESS` (0 = no cap) |
| `server.roomCreateLimit.perAddress` | `ROOM_CREATE_PER_ADDRESS_LIMIT` |
| `server.roomCreateLimit.windowSeconds` | `ROOM_CREATE_WINDOW_SECONDS` (at least 1) |
| `server.clientUpdate.minVersion` | `MIN_CLIENT_VERSION` (`X.Y.Z`) |
| `server.clientUpdate.appStoreUrl` | `APP_STORE_URL` |
| `server.clientUpdate.playStoreUrl` | `PLAY_STORE_URL` |
| `client.appLinks.androidPackage` | `GAMMA_ANDROID_PACKAGE` (default `com.gamma.party`) |
| `client.appLinks.androidCertFingerprints` | `GAMMA_ANDROID_CERT_FINGERPRINTS` → `/.well-known/assetlinks.json` |
| `client.appLinks.iosAppIds` | `GAMMA_IOS_APP_IDS` → `/.well-known/apple-app-site-association` |
| `observability.enabled` / `otlpEndpoint` / `serviceName` | `OTEL_ENABLED` / `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME` |

The operator also tells the server where each client's real address is,
for per-address limits:

| Mode | `CLIENT_IP_HEADER` | `TRUSTED_PROXY_CIDRS` |
|---|---|---|
| `tunnel` | `cf-connecting-ip` | `10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7` |
| `gateway` | `x-forwarded-for` (`cf-connecting-ip` with `behindCloudflare`) | same |
| `ingress`, `none` | not set (socket address) | not set |

The server believes the header only from peers in `TRUSTED_PROXY_CIDRS`, the
private ranges cluster pods connect from. Setting either variable in
`spec.server.env` or `secretEnvVars` replaces the operator's value.

### Optional Cloudflare Turnstile on room creation

Set `spec.turnstile` to configure Cloudflare Turnstile on room
creation (`create` / `joinOrCreate`). Leave it unset to disable Turnstile
(default). Joins, reconnects and pod hand-offs are never challenged.

> **Server wiring note:** The operator injects the env vars below and `server/src/matchmakeGuards.ts` implements verification, but `server/src/index.ts` does not yet pass `turnstile: turnstileConfigFromEnv()` when constructing `guards` at startup. Wire it in `server/src/index.ts` before relying on Turnstile enforcement.

| Field | Effect |
|---|---|
| `spec.turnstile.siteKey` | Injected as `GAMMA_TURNSTILE_SITE_KEY` on the client container, written to `/config.js` as `window.__GAMMA_CONFIG__.turnstileSiteKey`. |
| `spec.turnstile.secretRef` | Referenced via `secretKeyRef` as `TURNSTILE_SECRET_KEY` on the server pods (default key: `TURNSTILE_SECRET_KEY`). |
| `spec.turnstile.expectedHostname` | Injected as `TURNSTILE_EXPECTED_HOSTNAME` on the server pods. Defaults to `PublicHost()` (`spec.networking.host`, or `spec.networking.ingress.host` in ingress mode) when omitted. |

Create the Secret in the instance's namespace (e.g.
`kubectl -n gamma create secret generic gamma-turnstile --from-literal=TURNSTILE_SECRET_KEY=<secret>`).
As with TTS credentials, user-managed Secrets are never read or hashed by the
operator (`INF-09`), so rotating the Turnstile secret requires a manual server
rollout restart (`kubectl -n gamma rollout restart statefulset/<name>-server`
or `deployment/<name>-server`).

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
[`k8s/examples/production.yaml`](../k8s/examples/production.yaml) (Azure, R2,
tunnel) and
[`k8s/examples/external-object-store.yaml`](../k8s/examples/external-object-store.yaml)
(Google with R2).

For TTS clip storage, an external Cloudflare R2 bucket is the recommended
store: R2 has a free tier and no egress charges, and it needs no PVC in the cluster.
Give the bucket a 1-day lifecycle rule on `<prefix>/rooms/` (by default
`tts/rooms/`). The server deletes a room's clips when the room ends, so the
rule is only a backstop for clips left behind by a crashed pod.

### Networking is optional

Without `networking.host` (and without the legacy `ingress.enabled`), the mode
is `none` and nothing is exposed. Reach the services with `kubectl
port-forward`, or route to them yourself and set `client.serverUrl`.

---

## Going live on DigitalOcean with Cloudflare

The rest of the launch steps (speech key, uptime alerts, store privacy forms,
sizing the room cap) are in [`docs/launch-runbook.md`](launch-runbook.md).

The production setup: a DigitalOcean Kubernetes (DOKS) cluster with two nodes,
two game server pods, and Cloudflare in front through a Cloudflare Tunnel.
[`k8s/examples/production.yaml`](../k8s/examples/production.yaml) is the
manifest. In tunnel mode the cluster needs no DigitalOcean load balancer, no
ingress controller and no cert-manager: cloudflared dials out to Cloudflare,
and Cloudflare holds the certificate.

You need: the domain on Cloudflare (the Free plan is enough), a DOKS cluster
with two nodes (2 vCPU / 4 GB each leaves room for rollouts), and `kubectl`,
`helm` and `cloudflared` on your machine.

### 1. Install the operator

```bash
helm install gamma-operator oci://ghcr.io/<owner>/helm-charts/gamma-operator \
  --version <X.Y.Z> -n gamma-system --create-namespace
kubectl create namespace gamma
```

### 2. Create the tunnel and its DNS record

```bash
cloudflared tunnel login                 # pick the zone; writes ~/.cloudflared/cert.pem
cloudflared tunnel create gamma          # prints the tunnel UUID, writes ~/.cloudflared/<UUID>.json
cloudflared tunnel route dns gamma gamma.example.com   # proxied CNAME → <UUID>.cfargotunnel.com
```

This makes a locally managed tunnel. Do not create it in the Zero Trust
dashboard: those tunnels take their routes from Cloudflare, and the operator
needs to write them.

### 3. Create the Secrets

```bash
kubectl -n gamma create secret generic gamma-tunnel \
  --from-file=credentials.json=$HOME/.cloudflared/<UUID>.json
kubectl -n gamma create secret generic gamma-tts \
  --from-literal=AZURE_SPEECH_KEY=<key>                 # if News Broadcast speech is on
kubectl -n gamma create secret generic r2-credentials \
  --from-literal=accessKey=<R2 access key ID> \
  --from-literal=secretKey=<R2 secret access key>      # if clips go to R2
```

The credentials file lets anyone run your tunnel: keep it out of Git and
anywhere public.

### 4. Apply the instance

In a copy of `production.yaml`: drop the Secret documents (made above), then
set `networking.host`, `networking.tunnel.tunnelId`, the image tags,
`allowedOrigins` and the R2 endpoint (`<account-id>.r2.cloudflarestorage.com`).
Or drop the `objectStore` block and the two `objectStore.enabled` lines: Audio
Overlay then sends audio inline and speech is made just in time.

```bash
kubectl apply -f gamma-prod.yaml
kubectl -n gamma get gammainstance           # PHASE Running, NETWORK tunnel
kubectl -n gamma get pods -o wide            # one server and one cloudflared pod per node
kubectl -n gamma logs deploy/gamma-prod-cloudflared | grep -i registered
```

`kubectl describe gammainstance gamma-prod` shows the `NetworkingReady`
condition. `TunnelNotConnected` usually means a wrong tunnel ID or Secret
key. Then open `https://gamma.example.com`.

### 5. Cloudflare settings (Free plan)

- **Certificate:** Universal SSL covers `example.com` and one level of
  subdomains (`gamma.example.com`). A deeper name such as
  `gamma.prod.example.com` needs a paid certificate. Turn on **Always Use
  HTTPS**. The SSL/TLS encryption mode concerns proxied records with an
  origin server; tunnel traffic does not depend on it. **Full (strict)** is
  the safe choice for the rest of the zone.
- **WebSockets:** on by default on all plans (Network settings). Cloudflare
  may close them when it restarts edge servers for a release, and closes idle
  ones. The server's 6 s pings keep game connections busy, and clients
  reconnect after a restart.
- **Rate limiting:** the Free plan has one rate limiting rule (match on the
  URI path, counted per IP over 10 s, block for 10 s). A good use: *URI Path
  contains `/ws/matchmake/`*, more than 30 requests in 10 s → Block. Room
  creates and joins go through these requests. A household of players behind
  one address uses a handful per game, and a flood stops at Cloudflare. The
  server's own `roomCreateLimit` handles slower abuse per address, using
  `CF-Connecting-IP`.
- **Cost:** the tunnel and the Free plan cost nothing. R2 has a free tier and
  no egress charges. The DOKS bill is the two nodes and the volume for Redis.

### 6. Operations

- **Server releases and node drains:** rooms move to the other pod at their
  next lobby or results screen (ADR-009). The PDBs keep one server pod and
  one cloudflared pod up during DOKS node pool upgrades.
- **Changing `spec.server.replicas`** rewrites cloudflared's rules and rolls
  cloudflared, one pod at a time. Players on the restarting replica reconnect.
- **Rotating the tunnel credentials:** replace the `gamma-tunnel` Secret, then
  `kubectl -n gamma rollout restart deployment/gamma-prod-cloudflared`.
- **Upgrading cloudflared:** set `networking.tunnel.image`. Releases are
  pinned, and auto-update is off.

### Alternative: Gateway API with a DigitalOcean load balancer

Use [`k8s/examples/gateway.yaml`](../k8s/examples/gateway.yaml) when traffic
should not go through Cloudflare's tunnel:

1. Install the Gateway API CRDs (standard channel) and a Gateway controller,
   for example Envoy Gateway. The controller's Service of type
   `LoadBalancer` gets a DigitalOcean load balancer (for Envoy Gateway, set
   Service annotations through an `EnvoyProxy` resource).
2. Create a Gateway with an HTTPS listener for the host, a certificate
   (cert-manager or your own Secret), and `allowedRoutes` that admit the
   `gamma` namespace.
3. Point DNS at the load balancer. If the record is proxied by Cloudflare,
   set `gateway.behindCloudflare: true` and let only
   [Cloudflare's address ranges](https://www.cloudflare.com/ips/) reach the
   load balancer (DigitalOcean firewall), or clients can forge
   `CF-Connecting-IP`.
4. Without Cloudflare in front, the server reads `X-Forwarded-For`, which
   holds the real client address only if the load balancer passes it on:
   turn on PROXY protocol on the load balancer
   (`service.beta.kubernetes.io/do-loadbalancer-enable-proxy-protocol:
   "true"`) and in the controller (Envoy Gateway: a `ClientTrafficPolicy`).

---

## Release Artifacts

Releases are cut by release-please ([`docs/developers/releasing.md`](developers/releasing.md)):
merging its release PR tags `vX.Y.Z`, and `release.yml` pushes container images
and the Helm OCI chart, and attaches release tarballs to the GitHub release:

| Artifact | Format | Destination / Contents |
|---|---|---|
| `gamma-server-<version>.tgz` | npm tarball (`npm pack`) | Attached to GitHub release — compiled server JS + `package.json` |
| `gamma-client-<version>.tar.gz` | gzip tarball | Attached to GitHub release — compiled SPA static files (`client/app/dist/`) |
| `gamma-operator-<version>.tgz` | Helm OCI chart | Pushed to `oci://ghcr.io/<owner>/helm-charts` (not attached to the GitHub release) |
| `gamma-v<version>.aab` | Android App Bundle | Attached to GitHub release (async) — **unsigned** AAB (+ mapping, SHA-256) from `mobile-release.yml`; signed in the private deploy repo |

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

```bash
make dev             # starts Colyseus server + client/app Vite dev server concurrently
make compose-up      # server + client + SeaweedFS object-store via docker-compose.yml
make test-multipod   # two server processes + Redis container for hand-off testing
make test-kind       # full local Kubernetes stack (operator, Envoy Gateway, 2 pods, Redis)
```

In `make dev` the server uses an in-memory state backend (`STATE_BACKEND=memory`).
Redis is used for multi-pod hand-off testing (`make test-multipod`) and Kubernetes
deployments where the operator sets `STATE_BACKEND=redis` and `REDIS_URL` automatically.

See [`operator/AGENTS.md`](../operator/AGENTS.md) for operator CRD/reconciler details
and [architecture.md](./architecture.md) for the application architecture.
