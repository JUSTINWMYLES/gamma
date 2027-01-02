# Kubernetes Client Runtime Config

## Summary

The public Gamma client must receive a browser-reachable Colyseus base URL at deployment time. This must not be baked into the `gamma-client` image.

The client image in this repo supports runtime injection via `/config.js` (rendered at container startup by `client/app/docker/40-gamma-runtime-config.sh` from `config.js.template`):

```text
GAMMA_SERVER_URL           -> window.__GAMMA_CONFIG__.serverUrl
GAMMA_TURNSTILE_SITE_KEY   -> window.__GAMMA_CONFIG__.turnstileSiteKey
```

`GAMMA_TURNSTILE_SITE_KEY` is wired by the operator from `spec.turnstile.siteKey`, validated at container startup (`^[A-Za-z0-9_-]{1,128}$`), and consumed by `client/app/src/lib/turnstile.ts` on the web Host screen (skipped automatically in native Capacitor WebViews).

## Current runtime design

- `client/app/index.html` loads `/config.js` before the SPA entrypoint (served by nginx with `Cache-Control: no-cache` and `expires off`).
- `client/shared/colyseusClient.ts` resolves the server URL in order (first match wins):
  1. Stored override (`Preferences` on native / `localStorage` on web)
  2. Build-time `__SERVER_URL__` define
  3. `import.meta.env.VITE_SERVER_URL`
  4. `window.__GAMMA_CONFIG__.serverUrl` (injected from `GAMMA_SERVER_URL`)
  5. Native fallback `HOSTED_SERVER_URL` (`wss://gammagames.xyz`)
  6. Web auto-derive from `window.location` (dev ports → `ws(s)://<host>:2567`; otherwise `ws(s)://<host>/ws`)
- Steps 2–4 automatically ignore `localhost`, `127.0.0.1`, `::1`, and in-cluster `*.svc` URLs that a phone on the LAN could never reach.
- `window.__GAMMA_CONFIG__.publicUrl` is also read by `lib/joinUrl.ts` for TV join QR codes if provided by a custom `/config.js` (it is not currently templated by `config.js.template`).

## Operator behavior

The operator sets the client runtime server URL in this order:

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
