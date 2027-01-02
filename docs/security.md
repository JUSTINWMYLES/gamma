# Security & Privacy

This document covers the threat model, implemented mitigations, and known gaps for the Gamma platform.

---

## Threat Model

| Threat | Attack vector | Impact | Status |
|--------|--------------|--------|--------|
| Input spoofing | Malicious client sends fabricated position or action messages | Unfair advantage, server crash | Mitigated |
| Room enumeration | Attacker scans all possible 4-char room codes | Joining rooms uninvited | Mitigated |
| DoS via room flooding | Client creates unlimited rooms or sends high-frequency messages | Server resource exhaustion | Mitigated |
| Sensitive data exposure | Player names or session IDs leaked in logs or to other clients | Privacy | Mitigated |
| Man-in-the-middle | WebSocket traffic intercepted | Token theft, input injection | Production-only |
| Prototype pollution / injection | Malformed JSON message payloads | Server crash, RCE | Mitigated |
| Path traversal | Malicious `gameId` sent to `loadGame()` | Arbitrary file read | Mitigated |
| Memory exhaustion | Oversized `audioBase64` payloads | Server OOM | Mitigated |

---

## Implemented Mitigations

### Input Validation (Server-Authoritative Model)

All game state is **server-authoritative**. Clients never send positions — they send intent (`action: "move"`, `dx`, `dy`). The server:

1. Clamps the direction vector to a unit vector before applying movement.
2. Checks `isWalkable()` before updating the player's position.
3. Validates that `dx` and `dy` are finite numbers before any math.
4. Ignores input messages received outside the `in_round` phase.
5. Ignores input from eliminated or disconnected players.

This means even a client that sends fabricated position data cannot move through walls or teleport — the server computes every position from scratch on each tick.

### Game ID Validation (Path Traversal Prevention)

`loadGame()` in `server/src/games/gameLoader.ts` validates `gameId` against the regex `/^registry-\d{2}-[a-z0-9-]+$/` before resolving any file path. Invalid formats are rejected immediately, preventing directory traversal attempts.

### Audio Payload Size Validation

Sound Replication game (`server/src/games/registry-06-sound-replication/index.ts`) caps `audioBase64` at 500,000 characters (~375KB decoded). Oversized submissions are rejected with `sound_submit_rejected`.

### Selected Game Validation

`select_game` handler in `server/src/rooms/GammaRoom.ts` validates the requested `gameId` against `getAvailableGames()` before setting `state.selectedGame`. Invalid games are rejected with an error message to the client.

### Queue Item Validation

`set_queue` handler in `server/src/rooms/GammaRoom.ts` filters queue items against `getAvailableGames()`, discarding any invalid entries with a warning log.

### Numeric Input Validation

Game plugins validate numeric inputs with `typeof x === 'number' && Number.isFinite(x)` guards:
- **Don't Get Caught** (`registry-14-dont-get-caught`): validates `dx`/`dy` before movement
- **Shave the Yak** (`registry-19-shave-the-yak`): validates `x1`/`y1`/`x2`/`y2` before swipe processing
- **Western Standoff** (`registry-44-western-standoff`): validates orientation via `normalizeOrientation()`
- **Fire Match Blow Shake** (`registry-17-fire-match-blow-shake`): validates `amplitude`/`magnitude`

### Rate Limiting & Matchmaking Guards

- **In-room message limits (`GammaRoom.ts`):** `60 msg/s` for `game_input`, `20 msg/s` for lobby/control messages (`MAX_CONTROL_MESSAGES_PER_SECOND`), `1000 ms` minimum interval on `request_round_state`, and `500 ms` minimum interval on `customize_player`. Rate-limited messages are silently dropped and state is cleaned up on disconnect.
- **Matchmaking limits (`matchmakeGuards.ts` / `drain.ts`):** Optional per-address room creation rate limit (`ROOM_CREATE_PER_ADDRESS_LIMIT`, code `4014`, IPv6 counted per `/64`, shared via Redis across pods), per-process room cap (`MAX_ROOMS_PER_PROCESS`, code `4015`), and minimum app version check (`MIN_CLIENT_VERSION`, code `4013`).
- **Trusted proxy IP resolution (`clientAddress.ts`):** `CLIENT_IP_HEADER` (`cf-connecting-ip` or `x-forwarded-for`) is only honoured when the socket peer is within `TRUSTED_PROXY_CIDRS`; direct headers from untrusted peers are ignored.

### Session Reclaim & Room Discovery

- **Per-device `reclaimKey`:** Each phone generates a local `reclaimKey` (never replicated in Schema) used to authenticate name-based slot reclaims and parked-player returns, preventing another player from hijacking a disconnected slot by guessing a name.
- **Room listing disabled:** Colyseus's `matchMaker.controller.getAvailableRooms` is overridden to return `[]`, so live room codes cannot be listed. Clients resolve a specific code via `GET /api/rooms/:code`.

### HTTP Security Headers & Operator Hardening

- **Client container headers (`client/app/docker/security-headers.conf`):** Sets CSP, `X-Frame-Options`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Permissions-Policy`. Express disables `x-powered-by`.
- **Kubernetes operator & container hardening:** All containers run as non-root (`server`: `node`, `client`: `nginx-unprivileged` UID 101, `operator`: `distroless:nonroot` UID 65532) with SHA256-pinned base images, restricted Pod Security Standards (`operator/internal/controller/security.go`), auto-generated Redis and SeaweedFS auth Secrets, scoped per-namespace operator `RoleBinding`s, label-filtered Secret caching, and an ingress `NetworkPolicy` on in-cluster SeaweedFS.
- **Mobile signing boundary:** Public `mobile-release.yml` produces an unsigned Android `.aab` + SHA-256; release signing keys and store uploads live in a separate private deploy repo (`docs/deploy-repo/README.md`).

### CORS Configuration

HTTP CORS is configurable via the `ALLOWED_ORIGINS` environment variable (comma-separated). In production (`NODE_ENV=production`), the policy is **fail-closed**: when `ALLOWED_ORIGINS` is unset or empty, only requests with no `Origin` header (non-browser clients) and same-origin requests (`originUrl.host === host`) are allowed — arbitrary origins are never reflected. In non-production development (`NODE_ENV !== "production"`), unset `ALLOWED_ORIGINS` also permits loopback origins and `http(s)` origins sharing the request hostname (any port). Set `ALLOWED_ORIGINS` explicitly in production (e.g. `https://gammagames.xyz`).

The `/matchmake/*` endpoints are intercepted by Colyseus core before Express middleware; the controller's `getCorsHeaders` is overridden to apply the same policy (and Colyseus's default wildcard `Access-Control-Allow-Origin: *` is deleted).

### WebSocket Origin Validation

`onAuth()` in `GammaRoom` applies the same policy to the WebSocket upgrade `Origin` header: non-browser clients (no `Origin` header) are always allowed; otherwise the origin must satisfy `isAllowedOrigin()`. Connections from disallowed origins are rejected with ServerError `4001`.

The origin is read from the third `onAuth` argument (the HTTP request), not `client.upgradeReq`, which is never populated with the installed `ws-transport@0.15.3`.

### Capacitor WebView origins

Native app builds (Capacitor) connect from WebView origins that are not browser origins. To let a native build join a locally-hosted server for testing, include the WebView origins in `ALLOWED_ORIGINS`:

- `capacitor://localhost` (iOS)
- `https://localhost` (Android default scheme)
- `http://localhost` (Android cleartext/dev scheme)

Example: `ALLOWED_ORIGINS=http://localhost:5173,capacitor://localhost,https://localhost,http://localhost`. Production deployments should list the public web origin plus the WebView origins.

### Cloudflare Turnstile Verification (Optional)

Room creation (`create` and `joinOrCreate` matchmaking requests) supports optional Cloudflare Turnstile verification (`server/src/turnstile.ts`, `server/src/matchmakeGuards.ts`, wired via `turnstileConfigFromEnv()` in `server/src/index.ts`, plus `client/app/src/lib/turnstile.ts` and `operator/internal/controller/{server,client}.go`):

- **Scope:** Enforced on `create` and `joinOrCreate` requests when `TURNSTILE_SECRET_KEY` is set — never on `join`, `joinById`, `reconnect`, or ADR-009 pod hand-offs. Runs before per-address room-creation quota accounting so rejected or expired tokens do not consume a host's room quota.
- **Verification:** Validates token syntax locally, verifies against Cloudflare's `siteverify` endpoint (forwarding the real client address from `resolveClientAddress`), checks `hostname` against `TURNSTILE_EXPECTED_HOSTNAME` (or the first non-loopback `https://` entry in `ALLOWED_ORIGINS`), and strips `turnstileToken` before room creation.
- **Fail-closed:** Missing/invalid tokens, hostname mismatches, and `siteverify` timeouts or upstream errors refuse room creation with ServerError code `4016`. Neither `TURNSTILE_SECRET_KEY` nor client tokens are logged.
- **CSP:** The client container's Content-Security-Policy allows `https://challenges.cloudflare.com` in `script-src` and `frame-src`. The Turnstile script is only fetched when `turnstileSiteKey` is configured.
- **Native builds (Capacitor):** Native WebViews skip the Turnstile widget (`lib/turnstile.ts`). Use Firebase App Check (below) for deployments serving native mobile app hosts.

### Firebase App Check Verification & TV-Only Web Mode (Optional)

To restrict room creation (and optionally player joins/reconnects) to genuine, unmodified iOS/Android app installs while keeping the web UI open as a frictionless TV/Big Screen display (`server/src/appCheck.ts`, `server/src/matchmakeGuards.ts`, `client/app/src/lib/native.ts`):

- **Local RS256 JWKS verification:** When `APP_CHECK_REQUIRED=true` and numeric `FIREBASE_PROJECT_NUMBER` is set, the server verifies the `X-Firebase-AppCheck` header (with fallback to `clientOptions.appCheckToken`, stripped before room creation) locally against cached public keys from `https://firebaseappcheck.googleapis.com/v1/jwks` using Node's built-in `node:crypto`. Missing, malformed, expired, or wrong `alg`/`typ`/`iss`/`aud`/`sub` tokens fail closed with ServerError code `4017` before touching the JWKS cache or burning per-address room-creation quotas. Unknown-`kid` refreshes are cooldown-gated to prevent outbound fetch floods, and JWKS outages fail closed (`4017`, `app_check_unavailable`).
- **Scope & viewer exemption:** Enforced on `create` and `joinOrCreate` (view screens can never invoke creating methods), and by default (`APP_CHECK_ENFORCE_PLAYER_JOINS=true`) on player `joinById`/`join`/`reconnect`. TV/display joins (`joinById` with `role: "view_screen"` or `"viewer"`) are always exempt so browsers can join existing rooms by code.
- **Coexistence with Turnstile & CORS:** When both App Check and Turnstile are configured, a valid App Check token on `create`/`joinOrCreate` satisfies the bot check without calling Turnstile `siteverify`. Colyseus matchmaking CORS headers include `X-Firebase-AppCheck` in `Access-Control-Allow-Headers` so cross-origin Capacitor WebView preflights succeed.
- **TV-only web mode (`WEB_VIEWER_ONLY=true`):** Exposed via `GET /api/client-config` (`webViewerOnly: true`). Web browsers route directly to the Big Screen room-code entry screen with App Store / Google Play download links (validated via `isSafeStoreUrl`), while native Capacitor builds keep the full player flow.

---

## Room Code Enumeration

Room codes are 4 uppercase characters from a 26-character unambiguous alphabet (`ABCDEFGHJKLMNPQRTUVWXY3469`, giving 26⁴ = 456,976 codes, with a 6-character collision fallback).

### Mitigations in place

- Room codes are generated with a CSPRNG (`crypto.randomBytes` in `server/src/utils/rng.ts`), making active codes unpredictable from the outside.
- Room listing (`getAvailableRooms`) is disabled; codes are resolved individually via `GET /api/rooms/:code`.
- Fresh players can only join a room in the `lobby` or `game_over` phases (fresh mid-game joins are rejected with `4004`; only reclaims with a matching `reclaimKey`, parked returns, and displays can join mid-game).

### Potential future additions

- Optional host-set room PIN (4-digit numeric) accompanying the room code on join.
- Per-IP rate limiting on `GET /api/rooms/:code`.
- Automatic expiry for rooms idle in `lobby` without starting a game.

---

## Transport Security

### Current state

Development runs over plain `ws://`. In production you **must** terminate TLS in front of the cluster (Cloudflare in tunnel mode, or your Gateway or load balancer) and use `wss://`.

### Checklist for production

- [ ] TLS certificate on the WebSocket endpoint (Cloudflare Universal SSL in tunnel mode; cert-manager or the cloud provider behind a Gateway).
- [ ] HTTP → HTTPS redirect on all public routes (Cloudflare: Always Use HTTPS).
- [ ] HSTS header on HTTP responses.
- [ ] `GAMMA_SERVER_URL` injected as the public `wss://your-domain/ws` runtime value for the client container, or equivalent origin-based routing in place.

---

## Privacy

### Data collected

Gamma has no persistent user database and collects only what is needed to run a session (also disclosed in `client/app/public/privacy.html`):

| Data | Where handled | Retention |
|------|---------------|-----------|
| Player display name, custom icon, scores, gameplay inputs | In-memory room state (and hand-off snapshots across pods) | Discarded when room closes |
| Session ID (UUID) & per-device `reclaimKey` | In-memory on server; `reclaimKey`, display name, theme, and last room code in browser `localStorage` / native `Preferences` | Server discards on room close; local device until cleared |
| Microphone audio (Audio Overlay, Sound Replication, Camp Fire) | In-memory, or transiently in SeaweedFS/S3/R2 when object storage is configured | Deleted after round/room (1-day bucket lifecycle backstop) |
| News Broadcast headlines/scripts | Sent to Azure AI Speech or Google Cloud TTS when `TTS_ENGINE` is configured | Not stored by Gamma past the session (1-day bucket lifecycle backstop if R2 is used) |
| GIF search terms | Proxied to Klipy when `KLIPY_API_KEY` is configured | Not stored by Gamma |
| Client IP address | Rate-limit counters (`gamma:roomcreate:<address>` in Redis/memory) and access logs | Counter expires after window (default 10 min); log retention per edge/cluster policy |

### Operational practices

- Keep a short log rotation policy (e.g. 7 days) on ingress/edge access logs.
- Metric attributes in OpenTelemetry (`telemetry.ts`) never include room codes or player names.
- Replace the placeholder contact email in `client/app/public/privacy.html` before public launch (`docs/launch-runbook.md`).

---

## Dependency Security

CI (`.github/workflows/ci.yml`) gates pull requests and builds with:
- `npm audit --audit-level=high`
- `govulncheck` on the Go operator
- Blocking Trivy HIGH/CRITICAL vulnerability scans on built container images (with explicit exclusions tracked in `.trivyignore.yaml`)

You can also run `npm audit` locally across workspaces:

```bash
npm audit
npm audit --workspace=server
npm audit --workspace=client/app
```

---

## Anti-Cheat

Because the server is fully authoritative, common client cheats (speed hacks, wall hacks, position teleport) are prevented server-side:

| Cheat | Status | Notes |
|-------|--------|-------|
| Speed hack | Mitigated | Server applies fixed `PLAYER_SPEED` / validated physics per tick regardless of message rate |
| Wall hack | Mitigated | Server checks `isWalkable()` before moving |
| Bot/macro input | Mitigated | Sliding-window rate limits (`60 msg/s` gameplay, `20 msg/s` control) |
| Session spoofing / slot hijack | Mitigated | Server-generated UUID session IDs, Colyseus reconnection tokens, and per-device `reclaimKey` |

---

## Known Gaps

1. No runtime schema validation library (e.g., `zod`) for `game_input` payloads; plugins validate fields manually.
2. Room codes have no secondary PIN protection and `GET /api/rooms/:code` has no dedicated per-IP HTTP rate limiter.
3. Production TLS setup is external to the Helm chart (Cloudflare Universal SSL in tunnel mode, or user-managed cert-manager / Gateway TLS).
4. No CSRF protection on the HTTP API (low risk — there are no cookie-authenticated mutating HTTP endpoints).
5. Kubernetes `NetworkPolicy` isolation currently covers only the in-cluster SeaweedFS object store (`object_store.go`); Redis, server, and client pods do not yet have NetworkPolicies.
