# Kubernetes Client Runtime Config

## Summary

The public Gamma client must receive a browser-reachable Colyseus base URL at deployment time. This must not be baked into the `gamma-client` image.

The client image in this repo now supports runtime injection via:

```text
GAMMA_SERVER_URL
```

which is rendered into `/config.js` at container startup.

## Current runtime design

- `client/app/index.html` loads `/config.js` before the SPA entrypoint
- `client/shared/colyseusClient.ts` reads `window.__GAMMA_CONFIG__.serverUrl` first
- if no runtime URL is provided, the client derives the URL from `window.location`
- local Vite dev still auto-derives `:2567`

## Operator behavior

The operator now sets the client runtime server URL in this order:

1. `spec.client.serverUrl`
2. derived from the public host of `spec.networking`: `wss://<host>/ws` in tunnel mode, `wss://` or `ws://` per `gateway.tls` in gateway mode, and per `ingress.tls.enabled` in the deprecated ingress mode
3. omitted entirely, letting the client derive from browser location

## Deployment repo requirements

The deployment repo still needs to ensure that Colyseus traffic is routed correctly.

Colyseus requires both:
- HTTP matchmaking under `/matchmake/...`
- WebSocket room traffic after matchmaking

If you keep a `/ws` prefix for the server, your routing must send the full Colyseus surface area under that prefix to the server. The operator's tunnel, gateway and ingress modes do this.

For example, a working public base URL could be:

```text
wss://gammagames.xyz/ws
```

But the routing must then forward at least:
- `/ws/matchmake/...`
- `/ws/<processId>/<roomId>?sessionId=...`

If path-prefix routing becomes awkward, use a dedicated real-time hostname instead.

Example:
- `https://gammagames.xyz/` for the SPA
- `wss://rt.gammagames.xyz/` for Colyseus

## Custom Resource usage

You may now set this explicitly on a `GammaInstance`:

```yaml
spec:
  client:
    image: ghcr.io/justinwmyles/gamma-client:<tag>
    serverUrl: wss://gammagames.xyz/ws
```

If omitted and `spec.networking.host` is set (tunnel or gateway mode), or the deprecated ingress is enabled with a host, the operator derives it automatically.

## App links (`/.well-known/`)

The same start-up script (`client/app/docker/40-gamma-runtime-config.sh`) writes the two files that let the store apps open the site's join links (`https://<host>/?join=CODE`) instead of the browser:

| Env | Operator field | File |
|---|---|---|
| `GAMMA_ANDROID_CERT_FINGERPRINTS` | `spec.client.appLinks.androidCertFingerprints` | `/.well-known/assetlinks.json` |
| `GAMMA_ANDROID_PACKAGE` (default `com.gamma.party`) | `spec.client.appLinks.androidPackage` | (its package name) |
| `GAMMA_IOS_APP_IDS` | `spec.client.appLinks.iosAppIds` | `/.well-known/apple-app-site-association` |

Lists are comma-separated in the env. Each file is written only when its list is set; nginx serves both as `application/json` and answers 404 (never the SPA's `index.html`) when one isn't there. A malformed value stops the container with a message instead of serving a file that fails verification (the CRD rejects such values first). The values are public, so they are plain env, not Secrets. Setup steps are in `docs/mobile/README.md`, "Deep links".
