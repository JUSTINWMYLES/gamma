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

### Rate Limiting

`GammaRoom` enforces per-client message rate limiting at 60 messages/second for `game_input` messages. The rate tracker uses a sliding 1-second window. Rate-limited messages are silently dropped. State is cleaned up on player disconnect.

### CORS Configuration

HTTP CORS is configurable via the `ALLOWED_ORIGINS` environment variable (comma-separated). The policy is **fail-closed**: when `ALLOWED_ORIGINS` is unset or empty, only requests with no `Origin` header (non-browser clients) and same-origin requests are allowed — arbitrary origins are never reflected. Set `ALLOWED_ORIGINS` explicitly in production (e.g. `https://gamma.example.com`) and in browser-based local development (e.g. `http://localhost:5173`).

The `/matchmake/*` endpoints are intercepted by Colyseus core before Express middleware; the controller's `getCorsHeaders` is overridden to apply the same fail-closed policy (mobile-app-design §7.3).

### WebSocket Origin Validation

`onAuth()` in `GammaRoom` applies the same fail-closed policy to the WebSocket upgrade `Origin` header: non-browser clients (no `Origin` header) are always allowed; otherwise the origin must appear in `ALLOWED_ORIGINS`, or — when it is unset — match the request `Host` (same-origin). Connections from disallowed origins are rejected with ServerError 4001.

The origin is read from the third `onAuth` argument (the HTTP request), not `client.upgradeReq`, which is never populated with the installed `ws-transport@0.15.3` (mobile-app-design §7.1).

### Capacitor WebView origins

Native app builds (Capacitor) connect from WebView origins that are not browser origins. To let a native build join a locally-hosted server for testing, include the WebView origins in `ALLOWED_ORIGINS` (mobile-app-design §7.2):

- `capacitor://localhost` (iOS)
- `https://localhost` (Android default scheme)
- `http://localhost` (Android cleartext/dev scheme)

Example: `ALLOWED_ORIGINS=http://localhost:5173,capacitor://localhost,https://localhost,http://localhost`. Production deployments should list the public web origin plus the WebView origins.

### Cloudflare Turnstile Verification (Optional)

Room creation (`create` and `joinOrCreate` matchmaking requests) can optionally require a Cloudflare Turnstile token to deter automated room flooding alongside per-address rate limiting (`ROOM_CREATE_PER_ADDRESS_LIMIT`) and per-process room caps (`MAX_ROOMS_PER_PROCESS`).

- **Opt-in / disabled by default:** Enabled on the server only when `TURNSTILE_SECRET_KEY` is non-empty, and on the web client only when `window.__GAMMA_CONFIG__.turnstileSiteKey` (`GAMMA_TURNSTILE_SITE_KEY` in container deployments) is set.
- **Scope:** Enforced on **all** `create` and `joinOrCreate` requests when enabled — never on `join`, `joinById`, `reconnect`, or ADR-009 pod hand-offs. Runs before per-address room-creation quota accounting so rejected or expired tokens do not consume a host's room quota.
- **Verification:** The server validates token syntax locally, verifies it server-side against Cloudflare's `siteverify` endpoint (forwarding the real client address from `resolveClientAddress` when available), checks the returned `hostname` against `TURNSTILE_EXPECTED_HOSTNAME` (or the first non-loopback `https://` entry in `ALLOWED_ORIGINS`), and strips `turnstileToken` before Colyseus room creation.
- **Fail-closed:** Missing/invalid tokens, hostname mismatches, and `siteverify` timeouts or upstream 5xx/network errors all refuse room creation with ServerError code `4016` and a retryable error message. Neither `TURNSTILE_SECRET_KEY` nor client tokens are ever logged.
- **CSP:** The client container's Content-Security-Policy allows `https://challenges.cloudflare.com` in `script-src` and `frame-src`. The Turnstile script is only fetched when `turnstileSiteKey` is configured.
- **Native builds (Capacitor):** Because Turnstile is enforced on all room-creation requests without an `Origin`-based bypass, native mobile apps cannot complete a browser Turnstile widget today. Keep Turnstile disabled on deployments serving native app hosts until native attestation (App Attest / Play Integrity) is added.

---

## Room Code Enumeration

Room codes are 4 uppercase alphanumeric characters (`[A-Z0-9]`), giving a space of 36⁴ = 1,679,616 possible codes. With a default session of ~30 minutes and a small deployment, the probability of guessing an active code by random scanning is low but not negligible.

### Mitigations in place

- Room codes are generated with a seeded LCG RNG (`server/src/utils/rng.ts`). The seed is `Date.now()` at room creation, making the code unpredictable from the outside.
- Players can only join a room that is in the `lobby` phase (joining is rejected once the game starts).

### Recommended additions

- Add an optional host-set room PIN (4-digit numeric) that must accompany the room code on join.
- Implement per-IP rate limiting on the `/join` HTTP endpoint and the `joinRoom` Colyseus match endpoint.
- Expire rooms that have been in `lobby` for more than N minutes without a game starting.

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

Gamma collects only what is needed to run a session:

| Data | Stored? | Retention |
|------|---------|-----------|
| Player display name | In-memory room state only | Discarded when room closes |
| Session ID (UUID) | In-memory | Discarded when room closes |
| Player position (x, y) | In-memory, broadcast to room | Discarded when room closes |
| IP address | Colyseus access log | Depends on web server log rotation policy |

No personally identifiable information is persisted to disk or a database by the application itself.

### Recommendations

- Set a short log rotation policy (e.g. 7 days) on web server access logs.
- Avoid logging player names at the server layer — log session IDs only.
- Add a privacy notice to the join screen informing players that their display name is visible to all other players in the room.

---

## Dependency Security

Run `npm audit` regularly to check for known vulnerabilities in dependencies:

```bash
npm audit
npm audit --workspace=server
npm audit --workspace=client/app
```

Pin dependency versions in production builds. Consider integrating `npm audit` into CI.

---

## Anti-Cheat

Because the server is fully authoritative, most common cheats (speed hacks, wall hacks, position teleport) are automatically prevented. Remaining vectors:

| Cheat | Status | Notes |
|-------|--------|-------|
| Speed hack | Mitigated | Server applies fixed `PLAYER_SPEED` per input event regardless of frequency |
| Wall hack | Mitigated | Server checks `isWalkable()` before moving |
| Hiding exploit | Partially mitigated | Server validates that the player's current tile is a valid hiding spot before setting `isHiding` |
| Bot/macro input | Mitigated | Rate limiting caps at 60 messages/second per client |
| Session spoofing | Mitigated by Colyseus | Session IDs are server-generated UUIDs; clients cannot forge them |

---

## Known Gaps

1. No input schema validation library (e.g., `zod`); messages are cast directly to their expected types.
2. Room codes have no secondary PIN protection.
3. Production TLS setup is not automated in the Helm chart (cert-manager integration is a future task).
4. No CSRF protection on the HTTP API (low risk — there are no mutating HTTP endpoints, only WebSocket).
5. Redis deployed without authentication in operator (S1 — requires `requirepass` configuration).
6. ~~TTS API has no authentication on endpoints (S2)~~ — resolved by removal: speech runs inside the game server (ADR-010). The Azure/Google key is read from the environment (a Kubernetes Secret), never logged and never sent to clients; restrict a Google key to the Text-to-Speech API.
7. Object store credentials have hardcoded defaults; should require `secretRef` (S3).
8. Containers run as root; no Kubernetes security contexts defined (S9, S10).
9. Dockerfile base images not pinned to SHA256 digest (S16).
10. No NetworkPolicy resources defined for pod-to-pod traffic isolation (S21).
