# Audit Registry — Server Core (2026-12-06)

Part of the [2026-12-06 audit registry](./README.md). Severity: 🔴 critical · 🟠 high · 🟡 medium · 🔵 low.
Status: ☐ open · ✅ fixed · ⏭ deferred (reason given).

Scope: `server/src` outside the game plugin directories (GammaRoom, schema, BaseGame, utils, telemetry, index.ts, Dockerfile).

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| SRV-01 | 🔴 | Any message with a missing/malformed payload (`customize_player`, `update_permissions`, `kick_player`, `select_game` (async), `update_config`, `update_setup`, `set_queue`, `game_input`) throws; GammaRoom has no `onUncaughtException`, so Colyseus' global handler disposes **every room** and `process.exit(1)` (repro: `room.send("customize_player")`). | `GammaRoom.ts:679-915` | ✅ |
| SRV-02 | 🟠 | `iconDesign` amplification: compact input expanded to verbose JSON in state (425 KB → 1.79 MB, ~64 ms CPU); only a 500 ms throttle → a few clients can saturate the event loop and push ~60 MB/s to a 16-player lobby. | `utils/playerIconDesign.ts:73-88`; `GammaRoom.ts:700-705` | ✅ |
| SRV-03 | 🟠 | Host can become `""` and is never re-elected (host-champion leaves while everyone else is eliminated; or all phones drop) → nobody can Play Again / End Game; room stuck forever. | `GammaRoom.ts:630-640,509,894-905` | ✅ |
| SRV-04 | 🟠 | Redis URL (with embedded password from the operator) logged in plaintext at startup. | `index.ts:158` | ✅ |
| SRV-05 | 🟠 | Slot hijack by name: during the 30 s grace any client joining with a disconnected player's name (case-insensitive) takes the slot — including the host's. `reconnectToken` declared but unused. | `GammaRoom.ts:47-52,277-289,456-491` | ✅ |
| SRV-06 | 🟡 | `/matchmake` CORS not fail-closed (Colyseus `DEFAULT_CORS_HEADERS` still sends `Access-Control-Allow-Origin: *`); `GET /matchmake/gamma_room` lists every room code. | `index.ts:173-183` | ✅ |
| SRV-07 | 🟠 | **Dev workflow broken:** with no `ALLOWED_ORIGINS` (the default for `make dev` / e2e — `.env.example` is never loaded from `server/`), the Vite origin `:5173` ≠ server `:2567` → room creation blocked by CORS. | `config.ts:63-75`; `e2e/globalSetup.ts` | ✅ |
| SRV-08 | 🟡 | All OTEL metrics are no-ops (`metrics.getMeter` runs at import, before `initTelemetry`; no proxy). Metric labels include `roomCode`/`playerName` (cardinality + PII); `SERVICE_VERSION` hard-coded. | `telemetry.ts:37,108` | ✅ |
| SRV-09 | 🟡 | Two SIGTERM handlers race ("already_shutting_down"); Colyseus exits before `shutdownTelemetry()` and the bounded drain. | `index.ts:165,206-227` | ✅ |
| SRV-10 | 🟡 | `httpServer.listen` instead of `gameServer.listen` → `matchMaker.accept()` never runs (no Redis dead-room pruning, discovery `port: undefined`). | `index.ts:187` | ✅ |
| SRV-11 | 🟡 | TTS HTTP proxy reads `arrayBuffer()` after the abort timer, outside try/catch, unbounded → upstream reset = unhandled rejection = process exit. | `index.ts:102-130`; `ttsApiClient.ts:156-161` | ✅ |
| SRV-12 | 🟡 | S23 "cancel old reconnection" is a no-op (`client.leave(4007)` on a closed socket) → old token still reconnects as a ghost and flips `isConnected` on the migrated slot. | `GammaRoom.ts:281-289,335-345,439-449` | ✅ |
| SRV-13 | 🟡 | Game `onLoad`/`runRound`/`scoreRound` errors are only logged — phase stays `game_loading`/`in_round`, no teardown, no client message. | `GammaRoom.ts:1085-1096`; `BaseGame.ts:173-188` | ✅ |
| SRV-14 | 🟡 | Same-name rejoin rejected (4002) for up to ~60 s while a half-open socket still counts as connected (12 s ping × 4). | `index.ts:152`; `GammaRoom.ts:291-293` | ✅ |
| SRV-15 | 🟡 | Docker base image is Node 20 (EOL 2026-04-30). | `server/Dockerfile:4,31` | ✅ (Node 22, INF-33) |
| SRV-16 | 🟡 | Rate-limit gaps: only `game_input` is limited; `request_round_state` bypasses it; unthrottled `console.warn` per rejected message; `set_queue` accepts an uncapped array and logs it. | `GammaRoom.ts:879-927,1246-1254` | ✅ |
| SRV-17 | 🟡 | Config goes stale across queued games: `set_queue`/queue-advance skip mode validation + per-game defaults; `resolvedGameMode` never reset; `minRounds`/`maxRounds` never enforced. | `GammaRoom.ts:772-810,912-941,1105-1158` | ✅ |
| SRV-18 | 🔵 | Name reclaim migrates only `currentMatchOpponentId`, not `state.bracket` heats/advancing/champion; 5 plugins carry their own copies. | `GammaRoom.ts:473-479` | ✅ (room-level; per-game copies tracked in GX-08) |
| SRV-19 | 🔵 | `_startGame`: a throwing game constructor leaves `_startInProgress=true` forever (no Start possible). | `GammaRoom.ts:1058-1069` | ✅ |
| SRV-20 | 🔵 | `iconDesign` colors bypass the S21 color allowlist; rendered into `style=` → CSS injection (`;mask:url(//x)` leaks viewer IPs). | `playerIconDesign.ts:106-147`; `PlayerIcon.svelte:30,67` | ✅ (server half; client half CLI-06) |
| SRV-21 | 🔵 | No `maxClients`; unlimited view screens per room. | `GammaRoom.ts:405-416` | ✅ |
| SRV-22 | 🔵 | Room-code presence keys: no TTL, non-atomic exists→set, un-awaited set/del (Redis rejection = unhandled rejection). | `GammaRoom.ts:223-238,396-398` | ✅ |
| SRV-23 | 🔵 | `kick_player` has no ban list (instant rejoin); doesn't cancel a pending reservation; reuses close code 4001. | `GammaRoom.ts:736-755` | ✅ |
| SRV-24 | 🔵 | Name sanitisation: non-string `name` throws; no NFKC / zero-width stripping; `.slice(0,20)` can split surrogate pairs. | `playerNameUtils.ts:1-4` | ✅ |
| SRV-25 | 🔵 | Env drift: `AUDIO_OVERLAY_SWEEP_*` undocumented; `STATE_BACKEND=redis` with empty `REDIS_URL` silently uses memory; object store silently uses dev creds. | `index.ts:157-177`; `audioOverlayObjectStore.ts:345-424` | ✅ |
| SRV-26 | 🔵 | Tilemap module-level mutable state shared across rooms (latent). | `utils/tilemap.ts:197-221` | ✅ |
| SRV-27 | 🔵 | Dockerfile `chown -R` duplicates node_modules layer; `client/shared` copied but unused; `BaseGame._timers` never pruned. | `server/Dockerfile:47`; `BaseGame.ts:495-500` | ✅ |
| SRV-28 | 🔵 | Dead code: `viewScreenSessionId`, unused `express.json()`, unused `reconnectToken`; stale `rooms/AGENTS.md` & `games/AGENTS.md`. | various | ✅ (code; AGENTS.md drift tracked in DOC-07) |
| SRV-29 | 🟡 | Test gaps: malformed payloads on every handler, `_startGame` edge cases, queue flow, kick, host migration, real-Colyseus reconnect, HTTP proxies, shutdown. | `server/tests/` | ✅ |
