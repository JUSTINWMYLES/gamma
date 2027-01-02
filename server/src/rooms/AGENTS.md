# SERVER ROOMS

## OVERVIEW
Single Colyseus room type `"gamma_room"` implemented in `GammaRoom.ts`. Lobby
logic, game lifecycle, reconnect/reclaim, rate limiting and OTEL telemetry live
here; everything game-specific lives in the game plugins (`../games`).

## KEY FILES
- `GammaRoom.ts` — the room
- `roomHandoff.ts` — the snapshot a room moves with (format, parsing, keys)
- `playerNameUtils.ts` — `sanitizePlayerName` (NFKC, invisible-char stripping,
  20 code points) + comparison helpers
- `../config.ts` — origin allowlist (`isAllowedOrigin`) and runtime env parsing
- `../drain.ts` — SIGTERM drain, room placement across processes (incl. the
  per-process room cap), per-pod public address
- `../redisPresence.ts` — Redis presence extensions for multi-pod hand-off and
  per-address room-creation counters
- `../matchmakeGuards.ts` — checks on every `/matchmake/*` request (minimum
  app version, optional Cloudflare Turnstile on room creation, per-address
  room-creation limit); see "Launch guards" below
- `../clientVersion.ts` — semver parsing and `MIN_CLIENT_VERSION` / store URL config
- `../roomCreationLimit.ts` — sliding-window per-address room creation limiter
- `../turnstile.ts` — optional Cloudflare Turnstile `siteverify` client & token helpers
- `../appCheck.ts` — optional local Firebase App Check RS256 JWKS verifier & token helpers
- `../clientAddress.ts` — real client address behind trusted proxies, CIDR
  matcher
- `../matchmakeRefusals.ts` — refusal codes 4013–4017, messages, OTEL counter

## GAMMAROOM INTERNALS

### Lifecycle
```
onCreate → _tryClaimRoomCode (atomic presence claim, TTL'd) → _registerMessages →
clients join (onAuth → onJoin) → host runs setup + selects game →
"start_game" → _startGame() → new GameClass(this) → game.start() →
(rounds run in BaseGame) → game_over → "play_again" → next playlist game or lobby
```
A game that throws is torn down and the room returns to the lobby with an
error message (scores kept). `onUncaughtException` catches handler/clock
errors so one bad message never crashes the process. Room discovery uses
`GET /api/rooms/:code` (and `/ws/api/rooms/:code`) in `server/src/index.ts`;
Colyseus's `getAvailableRooms` is disabled (`[]`).

### Message handlers
All lobby/control handlers are registered through `this._on(type, handler)`,
which normalises the payload to a plain object (junk → `{}`) and applies the
per-client control-message rate limit (`20 msg/s`). `game_input` is registered
directly with `this.onMessage("game_input", ...)` so it uses its own gameplay
rate limit (`60 msg/s`) and `request_round_state` cooldown (`1000 ms`).

| Message | Who | Notes |
|---------|-----|-------|
| `player_ready` / `player_unready` | player | lobby + instructions |
| `customize_player` | player | icon design stored compact (32 KB cap, strict hex colours, 500 ms cooldown) |
| `update_permissions` | player | mic/motion flags |
| `kick_player` | host | closes with 4010; name + reclaim key banned |
| `update_setup` | host | 4-step lobby setup wizard (`setupStep` 0–5, incl. `colorBlindFilter`) |
| `select_game` / `set_queue` / `clear_queue` | host | all go through `_applyGameSelection` (defaults, round bounds, bracket support); unavailable game sends `error` code `4005` |
| `update_config` | host | clamps to the selected game's bounds (`roundCount`, `timeLimitSecs` 10–300, `matchMode`, `gameMode`, `practiceRoundEnabled`, `relaxedTimers`) |
| `start_game` | host | min/max players enforced |
| `play_again` | host | advance playlist or reset to lobby |
| `end_game_to_lobby` | host | abort the running game |
| `game_input` | player | forwarded to `game.handleInput`; `request_round_state` → `game.requestRoundStateSync` (rate limited). A numbered input (`_seq`, RES-10) is applied once per slot and the number is stripped before the game sees it |
| `input_resume` | player | RES-10: answers `input_ack { seq }`, the highest `_seq` applied for this slot (`null` for a slot with none yet: new, moved in, or back from parking), so a reconnected phone resends only what was lost and a reloaded page numbers on from there |

Displays (TVs) never send messages. When a display joins mid-round the room
pushes `game.requestRoundStateSync(tv)` at +1.5 s and +4 s.

### Join roles, limits, and close codes
- `role: "player"` → `state.players` (`MAX_LOBBY_PLAYERS = 16`); first player becomes host.
- `role: "view_screen"` (alias `"viewer"`) → display; tracked in
  `viewScreenSessionIds` (`MAX_VIEW_SCREENS = 4`).
- Other room limits: `MAX_PARKED_PLAYERS = 32` (`PARKED_PLAYER_TTL_MS = 1 h`),
  `MAX_QUEUE_LENGTH = 50`, `HANDOFF_CLOSE_DELAY_MS = 3000`.
- Close / ServerError codes: `4000` invalid/missing hand-off snapshot, `4001`
  origin rejected, `4002` name taken, `4004` game in progress, `4005` game
  unavailable (`error` message on `select_game`), `4006` bad role, `4008`
  session replaced (opened elsewhere), `4009` room full, `4010` kicked, `4011`
  too many displays, `4012` room moved to another server, `4013` app update
  required, `4014` too many rooms created from this address, `4015` servers
  busy (every process at its room cap), `4016` Turnstile verification failed
  or unavailable. `4013–4016` come from the launch guards (below); the client
  treats them as final, never retried.
- `onAuth` also stores the client's real address in `client.userData.address`
  (server-only) and refuses a player build below `MIN_CLIENT_VERSION` (4013).

### Reconnect flow
1. Colyseus `allowReconnection` with the client's reconnection token.
2. Reclaim by name: a join with the same name *and the same per-device
   `reclaimKey`* (client-generated, never replicated) takes the slot back — the
   pending `allowReconnection` is rejected for real, the PlayerState and bracket
   ids migrate, and `game.onPlayerReconnected?.(oldId, newId, client)` runs.
   A matching key may also take over a half-open "connected" slot; the stale
   socket is closed with 4008.
3. Grace (30 s) runs out: the slot is removed (`onPlayerDropped`, host
   migrates). If a game has started it is first **parked** (RES-01,
   `_parkPlayerSlot`: name, score, icon, permissions, device key; server-only,
   ≤ 32 records, 1 h, cleared back in the lobby). The same name + key later
   gets a *new* PlayerState with the saved score and `sittingOut = true`
   (`_restoreParkedPlayer`, no `onPlayerReconnected` — to the game it is a
   newcomer); `game_input` from a sitting-out player is ignored except
   `request_round_state`. Another device asking for a parked name mid-game
   gets 4002 explaining it is kept. Slots without a device key are not parked.
   The running game hears `onPlayerReturned?.(previousId, newId)`;
   `resolvePlayerId` / `creditPoints` (BaseGame `awardPoints`) follow the old
   id, and bracket heats not yet played take the new id. Parked players on the
   results screen travel with a room move (`_snapshot().parked`).
   The room's owner (first host, by device key, `_ownerKey`) gets the host role
   back when they return: at once in `lobby` / `game_over`, otherwise when the
   game ends (`_returnHostToOwner`).
4. Everyone gone mid-game (RES-03): `_maybeHoldEmptyRoom` turns `autoDispose`
   off for `ROOM_EMPTY_KEEPALIVE_SECONDS` (300); any join releases it.
5. Heartbeat (RES-04): `"hb"` is broadcast every 4 s; clients treat ~12 s of
   silence as a dead socket. WebSocket ping is 6 s × 3 (RES-05).
Fresh players may join in `lobby` and `game_over` (`_acceptsFreshPlayers`).
See `docs/resilience-audit.md`.

### Moving to another server (INF-10, ADR-009)
When the process drains (SIGTERM with `GAMMA_DRAIN_MAX_SECONDS`), `drain.ts`
calls `tryHandoff({ force })` on every room each second:
- It moves only at a safe point: `lobby` (no start or game load in progress)
  or `game_over` after 3 s. A running game finishes first. With `force` (the
  drain limit), the game ends (scores kept) and the room moves in the lobby
  (`interrupted: true`).
- Moving: `_snapshot()` → presence `gamma:handoff:<random key>` (120 s) →
  `matchMaker.createRoom("gamma_room", { handoff: key })` on another process,
  whose `onCreate` reads/deletes the snapshot and `_restoreSnapshot`s it (slots
  disconnected with their reclaim keys, host slot kept, cleanup after grace,
  auto-dispose held off for the grace) → the old room re-points
  `roomCode:<code>`, broadcasts `room_moved { roomId, interrupted }`, locks,
  and closes with 4012 after 3 s. Control messages are ignored while moving.
- A forged `create` with a `handoff` option fails (no readable snapshot).
- Anything that does not survive a game boundary (game plugin state, bracket,
  maps) is not moved. Keep `_snapshot`/`_restoreSnapshot` in step with new
  lobby-level `RoomState`/`PlayerState` fields, and bump
  `ROOM_SNAPSHOT_VERSION` when the format changes incompatibly.

### Launch guards (LAUNCH-01…04)
All off unless configured; env contract in README / `.env.example`.

| Guard | Env | Enforced at | Refusal |
|---|---|---|---|
| Real client address | `CLIENT_IP_HEADER`, `TRUSTED_PROXY_CIDRS` | `clientAddress.ts` `resolveClientAddress`, used by the guards and `onAuth` | — (bad config stops the boot) |
| Per-address creation limit | `ROOM_CREATE_PER_ADDRESS_LIMIT`, `ROOM_CREATE_WINDOW_SECONDS` | `matchmakeGuards.ts` `guardMatchmakeRequest` (`create`, `joinOrCreate`) | 4014 |
| Room cap per process | `MAX_ROOMS_PER_PROCESS` | `drain.ts` `pickProcess` / `selectProcessIdToCreateRoom` | 4015 |
| Minimum app version | `MIN_CLIENT_VERSION` (+ `APP_STORE_URL`, `PLAY_STORE_URL`, `WEB_VIEWER_ONLY` at `GET /api/client-config`) | `matchmakeGuards.ts` (every method, incl. `reconnect`) and `onAuth` | 4013 |
| Cloudflare Turnstile | `TURNSTILE_SECRET_KEY`, `TURNSTILE_EXPECTED_HOSTNAME`, `TURNSTILE_VERIFY_TIMEOUT_MS` | `matchmakeGuards.ts` `guardMatchmakeRequest` (`create`, `joinOrCreate`, before per-address limit; wired via `turnstileConfigFromEnv()` in `server/src/index.ts`) | 4016 |
| Firebase App Check | `APP_CHECK_REQUIRED`, `FIREBASE_PROJECT_NUMBER`, `APP_CHECK_ENFORCE_PLAYER_JOINS`, `APP_CHECK_ALLOWED_APP_IDS` | `matchmakeGuards.ts` `guardMatchmakeRequest` (`create`, `joinOrCreate`, and player `joinById`/`join`/`reconnect`; `view_screen` `joinById` exempt; local RS256 JWKS verification in `appCheck.ts`) | 4017 |

- Colyseus answers `/matchmake/*` before Express, so the guards wrap
  `matchMaker.controller.invokeMethod` — the one call that sees the method,
  the client's options and the HTTP request. Don't move them into Express
  middleware (never runs) or a static `onAuth` (runs before the create/join
  decision, and returning data from it skips the instance `onAuth`).
- Hand-offs call `matchMaker.createRoom()` in-process: never counted, never
  refused by the cap (a draining pod moves its rooms even when the others
  are full). Joins and reconnects are never counted or capped.
- A failed creation gives its count back. Counts live in Redis
  (`gamma:roomcreate:<address>`, expiring with the window, via
  `GammaRedisPresence`) with Redis, else in a swept in-memory map. IPv6
  addresses count per /64.
- The cap is soft: other pods' room counts are persisted about once a
  second, so concurrent creation can overshoot by a room or two.
- No version = compatible (builds from before the check, raw clients); view
  screens are never version-checked.
- Refusals are counted on `gamma.matchmake.refused` (`reason` attribute).

### Host selection
- First player to join becomes host (`hostSessionId`).
- If the host leaves, host passes to another active player (falling back to
  eliminated players); a player joining a hostless room becomes host.

### Telemetry
Uses the lazily created instruments from `../telemetry.ts`. Metric attributes
never include room codes or player names.

## ANTI-PATTERNS
- Do not add game-specific logic to GammaRoom — put it in the game plugin.
- Always guard host-only messages with `_isHost(client)` and phase checks with
  `_requirePhase`.
- Never hold a `Client` across an `await`; keep the sessionId and look it up in
  `this.clients` (`_findClient`).
- Do not block the event loop with synchronous heavy work.
