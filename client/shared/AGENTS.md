# CLIENT SHARED

## OVERVIEW
Shared code used by `client/app` but living outside the Vite build root. All critical.

## FILES

### `colyseusClient.ts` — connection layer
Server URL resolution (async, first match wins — see the file header):
1. Stored override (Capacitor Preferences on native, localStorage on web) set via `ServerSettingsScreen` (reachable from "Change server" on connection/version error panels) — honoured even for localhost, except in-cluster `*.svc` hosts
2. Build-time `__SERVER_URL__` define (only when `VITE_SERVER_URL` is set at build)
3. `import.meta.env.VITE_SERVER_URL`
4. `window.__GAMMA_CONFIG__?.serverUrl` — runtime injection via `/config.js` (container deployments)
5. Native app: `HOSTED_SERVER_URL` (`wss://gammagames.xyz`). A WebView's origin (`capacitor://localhost`, `https://localhost`) is never a server
6. Web: auto-derive from the page origin (dev ports `5173`, `5174`, or `VITE_DEV_CLIENT_PORT` → `ws(s)://hostname:<VITE_DEV_SERVER_PORT || 2567>`, otherwise `ws(s)://hostname/ws` matching the page scheme)

Steps 2–4 ignore localhost / `*.svc` URLs that a phone on the LAN could never reach.
`window.__GAMMA_CONFIG__.publicUrl` (optional) is the web URL TVs show in their join QR code.
`window.__GAMMA_CONFIG__.turnstileSiteKey` (optional) enables the Cloudflare Turnstile widget on the Host screen.

**Key exports:**
```typescript
HOSTED_SERVER_URL                                                   // "wss://gammagames.xyz"
getClient(): Promise<GammaClient>                                   // lazy singleton (Colyseus.Client subclass with reconnectWithOptions)
createRoom(name, signal?, turnstileToken?): Promise<Room>           // host creates room (role: "player")
joinRoom(code, name, signal?): Promise<Room>                        // join by room code (looked up via GET /api/rooms/:code)
joinAsViewer(code, signal?): Promise<Room>                          // join as display (role: "view_screen")
reconnectRoom(reconnectionToken, signal?): Promise<Room>
getReclaimKey(): Promise<string>                                    // per-device secret sent as `reclaimKey`
testServerConnection(url, timeoutMs?): Promise<boolean>             // GET /health
ensureResolved() / getServerUrl() / setServerUrl() / resetServerUrl()
normalizeServerUrl(url) / getServerHttpBaseUrl() / peekResolvedServerUrl()
fetchClientConfig(signal?): Promise<ClientConfigInfo | null>        // GET /api/client-config (min app version, store links); null on any failure
withClientVersion(options) / withConnectionTimeout(...) / JoinAbortedError
```
Every create, join (player and display) and reconnect carries `clientVersion`
(`CLIENT_VERSION` from `version.ts`) so the server can refuse builds below
`MIN_CLIENT_VERSION` (4013). colyseus.js' `reconnect()` sends only the token,
so `reconnectRoom` makes the same `reconnect` matchmaking request through
`GammaClient.reconnectWithOptions` with the version added.
Joins are wrapped in `withConnectionTimeout` and accept an `AbortSignal`; a
join that succeeds after a timeout/cancel is left immediately (no ghost
players) and the caller gets `JoinAbortedError`. RES-07: after a *cancel* the
late room is left with consent (slot removed); after a *timeout* it is left
without consent, so the server keeps the slot and the retry reclaims it by
name + device key (a consented leave mid-game used to lock the player out).

### `types.ts` — shared TypeScript types & game catalog
Defines `RoomState`, `PlayerState`, `DontGetCaughtPlayerState`, `DEFAULT_PLAYER_STATE`, `GameConfig`, `BracketState`/`BracketRound`/`Heat`, `GuardState`, `DevicePermissionState`, `Phase`, `Role` (`"player" | "view_screen"`), `ClientRole` (`"player" | "viewer"`), `ROLE_PLAYER`, `ROLE_VIEW_SCREEN`, `toWireRole()`, `TILE`/`TILE_SIZE_PX`, `GAME_REGISTRY` (all 22 games as `GameMeta` + `GameModeOption`), and helpers `getGameUnavailableReason`, `getRoundLabel`, `getRoundProgressLabel`. **Edit here first** when adding new state fields or games; ensure server Schema stays in sync. `server/tests/client-shared-mirror.types.ts` type-checks that every mirrored field exists on the server Schema — a drift fails `tsc -p server/tsconfig.test.json`.

### `instructionSlides.ts` — game instruction slides loader
Exports `InstructionSlide`, `InstructionSlideModes`, `SLIDE_DURATION_MS` (`7500`), `SLIDE_TRANSITION_MS` (`400`), `getSlideDurationMs()`, `GAME_INSTRUCTIONS` (loaded eagerly via `import.meta.glob("../app/src/games/player/*.instructions.json")`), and `getInstructionSlides(gameId, gameMode)`.

### `version.ts` — app ↔ server version checks
`MIN_SERVER_VERSION`, `isServerVersionCompatible`, `isServerVersionAtLeast` (the app refuses a server that is too old) and the reverse: `CLIENT_VERSION` (this build, from the `__APP_VERSION__` define = `client/app/package.json`, which release-please keeps equal to the release tag) and `isClientUpdateRequired(min)`.

### `playerIconDesign.ts` — player icon serialization
Compact v2 parsing, memoized `parseCache`, 20 KB serialized cap, CSS-injection colour guard (`isSafeIconColor`, mirrored with `server/src/utils/playerIconDesign.ts`), `readableTextOn`, `designFromPlayer`, and `getIconStrokeRenderWidth`. Used by `components/PlayerIcon.svelte`, `components/IconDesignEditor.svelte`, and `DreamPitchDrawing.svelte`.

## NOTES
- `client/app/tsconfig.json` includes `../shared/**/*` so these files compile as part of the client build.
- Do not add Svelte components here — shared/ is TypeScript only.
