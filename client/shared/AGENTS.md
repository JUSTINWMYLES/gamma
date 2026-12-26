# CLIENT SHARED

## OVERVIEW
Shared code used by `client/app` but living outside the Vite build root. All critical.

## FILES

### `colyseusClient.ts` — connection layer
Server URL resolution (async, first match wins — see the file header):
1. Stored override (Capacitor Preferences on native, localStorage on web) set from the Server settings screen — honoured even for localhost, except in-cluster `*.svc` hosts
2. Build-time `__SERVER_URL__` define (only when `VITE_SERVER_URL` is set at build)
3. `import.meta.env.VITE_SERVER_URL`
4. `window.__GAMMA_CONFIG__?.serverUrl` — runtime injection via `/config.js` (container deployments)
5. Native app: `HOSTED_SERVER_URL` (`wss://gammagames.xyz`). A WebView's origin (`capacitor://localhost`, `https://localhost`) is never a server
6. Web: auto-derive from the page origin (dev ports → `ws://hostname:2567`, otherwise `wss://hostname/ws`)

Steps 2–4 ignore localhost / `*.svc` URLs that a phone on the LAN could never reach.
`window.__GAMMA_CONFIG__.publicUrl` (optional) is the web URL TVs show in their join QR code.
`window.__GAMMA_CONFIG__.turnstileSiteKey` (optional) enables the Cloudflare Turnstile widget on the Host screen.

**Key exports:**
```typescript
getClient(): Promise<Colyseus.Client>                               // lazy singleton
createRoom(name, signal?, turnstileToken?): Promise<Room>           // host creates room (role: "player")
joinRoom(code, name, signal?): Promise<Room>                        // join by room code (looked up via GET /api/rooms/:code)
joinAsViewer(code, signal?): Promise<Room>            // join as display (role: "view_screen")
reconnectRoom(reconnectionToken, signal?): Promise<Room>
getReclaimKey(): Promise<string>                      // per-device secret sent as `reclaimKey`
testServerConnection(url, timeoutMs?): Promise<boolean> // GET /health
peekResolvedServerUrl(): string | null                // sync; null until resolved (native invite links)
fetchClientConfig(signal?): Promise<ClientConfigInfo | null> // GET /api/client-config (min app version, store links); null on any failure
withClientVersion(options)                            // adds `clientVersion` (LAUNCH-04)
```
Every create, join (player and display) and reconnect carries `clientVersion`
(`CLIENT_VERSION` from `version.ts`) so the server can refuse builds below
`MIN_CLIENT_VERSION` (4013). colyseus.js' `reconnect()` sends only the token,
so `reconnectRoom` makes the same `reconnect` matchmaking request through a
small `Client` subclass with the version added.
Joins are wrapped in `withConnectionTimeout` and accept an `AbortSignal`; a
join that succeeds after a timeout/cancel is left immediately (no ghost
players) and the caller gets `JoinAbortedError`. RES-07: after a *cancel* the
late room is left with consent (slot removed); after a *timeout* it is left
without consent, so the server keeps the slot and the retry reclaims it by
name + device key (a consented leave mid-game used to lock the player out).

### `types.ts` — shared TypeScript types
`RoomState`, `PlayerState`, `Phase`, and other types shared between client and server. **Edit here first** when adding new state fields; ensure server Schema stays in sync. `server/tests/client-shared-mirror.types.ts` type-checks that every mirrored field exists on the server Schema (Q9) — a drift fails `tsc -p server/tsconfig.test.json`. Also exports the shared join-role types: `Role` (wire: `"player" | "view_screen"`), `ClientRole` (UI/session: `"player" | "viewer"`), and `toWireRole()` (Q7).

### `version.ts` — app ↔ server version checks
`MIN_SERVER_VERSION` / `isServerVersionCompatible` (the app refuses a server
that is too old, §14.7) and the reverse: `CLIENT_VERSION` (this build, from
the `__APP_VERSION__` define = `client/app/package.json`, which release-please
keeps equal to the release tag) and `isClientUpdateRequired(min)`.

### `playerIconDesign.ts` — player icon serialization
Parsing, sanitization, and serialization of player icon designs. Used by `components/PlayerIcon.svelte` and `components/IconDesignEditor.svelte`.

## NOTES
- `client/app/tsconfig.json` includes `../shared/**/*` so these files compile as part of the client build.
- Do not add Svelte components here — shared/ is TypeScript only.
