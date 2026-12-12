# Rainy-day resilience audit

**Status:** implemented on `worktree-agent-a713a3a6655abcebb` (based on `feature/revamp` at 9ae4819), 2026-12-10. The follow-ups that closed the "Remaining" list (host return, parked players across a room move, input resend, returners in teams and brackets, local drafts, sensors after a resume, the per-game items) landed on `feature/revamp` on 2026-12-11.

**Scope:** every way a player's phone or a TV having a bad time (poor Wi-Fi, app in the background, tab closed, storage lost) can break a game or stop someone getting back in. The audit covers the room (`server/src/rooms/GammaRoom.ts`), the game base class (`server/src/games/BaseGame.ts`), the client connection layer (`client/app/src/App.svelte`, `client/app/src/lib/roomConnector.ts`, `client/shared/colyseusClient.ts`) and all 21 game plugins.

**Labels used below**
- **works:** the game carries on and the player gets back in without help.
- **degraded:** the game carries on but stalls, wastes time, or loses some work.
- **broken:** a player is locked out, a game gets stuck, or the room is lost.

"Before" line references are to commit 9ae4819.

## The short version

Before this change, three problems caused most of the trouble:

1. **A phone away for more than 30 s was locked out for the rest of the game, and lost its score.**
   - When the reconnect grace expired, the slot was deleted (`GammaRoom.ts:869-876`).
   - From then on, every join outside the lobby was refused with 4004 "Game already in progress" (`:465`, `:694`).
   - The client treats 4004 as final (`roomConnector.ts:292`).
   - Locking the phone for a minute in the middle of a round is enough to trigger this. So is a long Wi-Fi blip, or the OS killing the app.
2. **The client gave up after 25 s, then sent the player to the start screen and forgot the room.**
   - The 25 s window is set at `App.svelte:98`.
   - Six seconds after giving up, the app returned to the start screen (`:719`) and cleared the session, so the room code was gone too (`resetToRoleSelect`).
3. **A connection that died silently was not noticed for about a minute.**
   - This happens on a Wi-Fi to cellular switch, when a router drops idle connections, or when a phone sleeps with the app open.
   - The server pinged every 12 s and allowed 4 misses (`index.ts:211-212`), so detection took 48–60 s.
   - The client had no detection at all. On resume, the app only checked `connection.isOpen`, which stays true on a half-open socket (`App.svelte:641-645`).
   - Meanwhile the phone showed a live game whose taps went nowhere, and the server kept waiting on a player it believed was present.

All three are fixed now. A summary of every scenario follows, then the changes, then what is left.

## Scenarios

| # | Scenario | Before | After |
|---|---|---|---|
| 1 | Brief network blip (< 15 s) | **works**: token reconnect; waits keep blocking on the player for 15 s | **works**; unchanged |
| 2 | Silent dead socket (Wi-Fi ↔ cellular, NAT timeout, half-open) | **broken**: ~48–60 s before the server notices; the client never notices, so taps vanish until the OS closes the socket | **works**: client watchdog drops the socket after ~12 s without a heartbeat and reconnects (RES-04); the server notices in ~18–24 s (RES-05) |
| 3 | Phone locked or app in the background for 5 s | **works** | **works** |
| 4 | Background for 30 s | **degraded**: on resume a half-open socket looks open (`App.svelte:643`); the client finds out only when the server closes it; the grace may already have run out → case 6 | **works**: the watchdog fires about 6 s after resume, or the OS close triggers the reconnect; past the grace the player is parked → case 6 |
| 5 | Background for 2 min / 10 min | **broken**: locked out (4004), score lost | **works**: rejoin by name + device key restores score, icon and permissions; the player sits out the current round and plays from the next one (RES-01/02). After a 10 min absence they come back the same way while the room exists (RES-03 keeps it 5 min after everyone leaves) |
| 6 | Away longer than the 30 s grace during a game | **broken**: `_cleanupExpiredPlayerSlot` deleted the slot (`GammaRoom.ts:876`), then 4004 on return | **works**: the slot is parked (RES-01); the return restores it with `sittingOut` (RES-02) |
| 7 | App killed by the OS (native) | **works within 30 s** (session in Preferences); **broken** after that (case 6) | **works**: auto-rejoin on relaunch; past the grace the player is restored from the parked slot |
| 8 | Web tab closed by accident | **broken**: the session lives in `sessionStorage` (`roomConnector.ts:88`) and dies with the tab, so a reopened tab shows no rejoin and the code must be retyped; past the grace, 4004 | **works**: a `localStorage` last-room hint (no token) brings back the "Back to CODE" tile for 3 h (RES-08); rejoin goes through name + device key |
| 9 | Page refresh | **works**: token rejoin (e2e R01/R02) | **works** |
| 10 | Browser storage lost (private mode, cleared site data) | **degraded/broken**: a new device key cannot reclaim, "already taken" for 30 s, then 4004 | **degraded**: during the game the name stays kept for its owner, with a clear message (RES-06). From the results screen on, they can join fresh (fresh joins now allowed at `game_over`) |
| 11 | New device, same person | same as 10 | same as 10 |
| 12 | Reconnection token expired or rejected | **works**: falls back to name + key after 2 attempts | **works**; the loop now keeps going for 3 min |
| 13 | High latency: join is slow (> 8 s) | **broken mid-game**: a late join was left *consented* (`colyseusClient.ts:413`), which deletes the slot (`GammaRoom.ts:504`), so the retry got 4004 | **works**: a timed-out join is left as a drop, so the slot is kept and the retry reclaims it (RES-07) |
| 14 | Join succeeds but first state never arrives (6 s) | **broken mid-game**: consented leave (`App.svelte:247`), same result as 13 | **works**: left as a drop (RES-07) |
| 15 | Device offline (airplane mode, no signal) | **broken after 25 s**: the loop burned its attempts offline, then sent the player to the start screen | **works**: the loop waits for the network and says "This device is offline…"; the `online` event retries straight away (RES-09). Verified with e2e RS01 |
| 16 | Reconnect window runs out (outage over 3 min) | **broken**: fatal panel, auto-return to start, session cleared | **works**: "Couldn't get back in" panel with Try again / Leave; the session and code are kept, and resume or back-online retries on its own (RES-09) |
| 17 | Rejoin while the room moves pods (ADR-009) | **works**: `room_moved` / 4012 handled | **works**; "room not found" during a move or restart is final only after it happens twice. Players who dropped out of the last game travel with a results-screen move and can still come back (parked players in the snapshot) |
| 18 | Server restart or crash (single pod, no hand-off) | **broken**, by design: the room is gone, and the error panel auto-returns | **broken**, by design: in-memory state cannot survive. The message now reads "This room has closed. The game may have ended, or the server restarted." |
| 19 | Host disconnects | **works**: host moves to another player at grace expiry; the host reclaims their slot (and host role) inside the grace | **works**; past the grace the room's owner (its creator, by device key) gets the host role back: at once in the lobby or on the results screen, otherwise when the game ends. Phones say who the host is now |
| 20 | All phones disconnect (venue Wi-Fi), no TV | **broken**: ~1 s after the last grace ran out, Colyseus disposed the empty room, so the result was "Room not found" | **works**: the room is kept open for `ROOM_EMPTY_KEEPALIVE_SECONDS` (300); rounds and bracket waves wait until someone is connected; players come back from their parked slots (RES-03). Verified by the real-socket test |
| 21 | All phones disconnect, TV still connected | **degraded**: the room survives (the TV is a client), rounds play out to nobody, and every player is locked out after 30 s | **works**: same as 20; the TV keeps showing the game |
| 22 | TV disconnects or refreshes | **works** for a short blip (the TV rejoins and gets `sendRoundStateSync`); **broken** after 25 s (gives up) | **works**: TVs keep retrying until the room is gone (RES-09) |
| 23 | TV joins late or mid-round | **works**: round-state sync on join | **works** |
| 24 | Duplicate tab (4008) | **works**: the newest tab wins, and the old one says "You're now playing from another tab" | **works** |
| 25 | Kicked (4010) | **works**: final, the session is cleared | **works** |
| 26 | Message sent while disconnected | **degraded**: `ws.send` on a closed socket drops it silently | **works**: game input is numbered and kept for 20 s; after the reconnect the phone asks what arrived and resends the rest once, if the same phase of the same round is still on (RES-10). Unsent text and drawings come back after a remount or reload (local drafts) |
| 27 | Client timers after resume | **works**: deadline-based countdowns (`lib/countdown.ts`) and a remount resync | **works** |
| 28 | Mid-round resync | **works** for almost all games (`requestRoundState` on mount). Exceptions are under "Per-game findings" | **works**; see per-game notes |
| 29 | Mic or motion permission after resume | **degraded**: a mic track can be muted or ended after a long background on iOS. The lobby consent is kept (`micPermission` on the slot) | **works** in unit tests, not yet on a real phone: permission flags survive a park and return; `lib/mediaResume.ts` re-acquires an ended mic track the next time a game needs it (asking for a tap when the phone wants one, never re-asking a refused permission), resumes suspended or interrupted audio, and motion games restart their "no motion?" checks on resume. Audio Overlay keeps an unsent dub across a reconnect |
| 30 | Every "wait for all" gate with someone absent | **works** in most games (15 s tolerance, hard timeouts); the exceptions are listed per game | **works**; fixed: Wanted Ad votes, Medical Story when everyone is away, Western Standoff when the room is empty |

## What changed

### Server

| ID | Change | Where |
|---|---|---|
| RES-01 | **Parked slots.** When the grace expires after a game has started, the player's name, score, elimination flag, team, icon and mic/motion permissions are stored with their device key, keyed by normalised name. This is server-only and never replicated. The slot is then removed exactly as before, so every game sees the same `onPlayerDropped` it always did. A join with the same name and device key restores the player under the new session. While the game runs, another device asking for the name gets a 4002 that explains it is being kept. Records are only made for slots that have a device key, so nobody can take over a name just by typing it. There are at most 32 records, each kept for up to 1 h, and all are cleared when the room returns to the lobby. | `GammaRoom._parkPlayerSlot`, `_restoreParkedPlayer`, `onAuth`, `_onPlayerJoin`, `_cleanupExpiredPlayerSlot`, `_onBackToLobby` |
| RES-02 | **Sitting out.** A restored player has `PlayerState.sittingOut = true`. `isPlayerActive` and `isPlayerBlockingWait` treat them as absent, and the room ignores their `game_input`, except `request_round_state`. `BaseGame._runConfiguredRound` clears the flag when the next round starts. Games that fix their teams or groups once per game (Grid Tap, Word Build, Bird Flight) return false from `readmitsReturningPlayers()` and readmit a returner to their own team at the next round instead (`onPlayerReturned`). Bracket games let a returner in when the wave or duel holding their place starts. | `PlayerState.ts`, `BaseGame.clearSittingOut` / `readmitsReturningPlayers`, `GammaRoom` `game_input` handler |
| RES-03 | **Empty rooms stay alive.** If the last client leaves after a game has started, `autoDispose` is turned off for `ROOM_EMPTY_KEEPALIVE_SECONDS` (default 300, settable by env). Any join releases the hold. `BaseGame.waitWhileNobodyConnected()` pauses before each round and each bracket wave, and Western Standoff pauses before each heat, while every slot is disconnected or only parked players remain. The pause is capped at the same keep-alive. | `GammaRoom._maybeHoldEmptyRoom` / `_releaseEmptyRoomHold`, `BaseGame` |
| RES-04 | **Heartbeat.** The room broadcasts `"hb"` every 4 s while any client is connected, and stops once the room has moved. | `GammaRoom.onCreate`, `config.HEARTBEAT_INTERVAL_MS` |
| RES-05 | **Faster dead-socket detection.** WebSocket ping every 6 s with 3 retries (was 12 s × 4), settable through `WS_PING_INTERVAL_MS` / `WS_PING_MAX_RETRIES`. | `server/src/index.ts`, `config.ts` |
| RES-06 | **Clearer "name taken".** When a disconnected player's name is being kept, the message says so and tells them to rejoin from that phone or pick another name. | `GammaRoom._nameTakenMessage` |
| — | **Fresh joins at the results screen.** Someone whose phone lost its device key, or a newcomer, can join at `game_over` instead of waiting for the lobby. | `GammaRoom._acceptsFreshPlayers` |
| — | **Per-game absence fixes**, listed under "Per-game findings": Wanted Ad, Medical Story, Don't Get Caught, Western Standoff. | game `index.ts` files |
| RES-10 | **Input applied once.** A numbered `game_input` (`_seq`) is applied once per player slot and the number is stripped before the game sees it. `input_resume` answers `input_ack { seq }` with the highest number applied, or `null` for a slot that has none yet (new, moved in from another server, or back from parking; nothing is resent then). The number moves with the slot on a reclaim. | `GammaRoom` `game_input` / `input_resume`, `_inputSeq` |
| — | **The owner gets host back.** The first host's device key is the room's owner (`_ownerKey`, carried across a room move). When the owner returns after the host role moved on, they get it back at once in `lobby` / `game_over`, otherwise when the running game ends, so the stand-in is never overruled mid-game. | `GammaRoom._returnHostToOwner`, `_ensureHost` |
| — | **Parked players across a room move.** A results-screen hand-off snapshot carries the parked records (keeping their age) and the owner key; older snapshots without them still read. | `roomHandoff.ts` (`parked`, `ownerKey`), `GammaRoom._snapshot` / `_restoreSnapshot` |
| RES-02 | **Returners told to the game.** `onPlayerReturned(previousId, newId)` runs when a parked player comes back mid-game. `resolvePlayerId` follows the old id; `BaseGame.awardPoints` / `GammaRoom.creditPoints` give points by the old id to the live slot, the new one, or the parked score. A player is parked after `onPlayerDropped`, so points given there are kept. Bracket heats not yet played take the returner's new id, and the wave runner lets them play. | `GammaRoom._restoreParkedPlayer`, `_remapBracketIds`, `BaseGame` |

### Client

| ID | Change | Where |
|---|---|---|
| RES-04 | **Connection watchdog.** Once the first heartbeat has arrived, 12 s with no heartbeat or state patch while the page is visible means the connection is dead. The client removes the room's listeners, leaves without consent, and starts the normal reconnect. Time spent hidden does not count, and a resumed page gets 6 s to hear a beat. Older servers never send a beat, so the watchdog is never armed against them. | `lib/connectionWatchdog.ts`, `wireRoom` |
| RES-07 | **Non-consented leave after a timeout.** A join that succeeds after its 8 s timeout, or whose first state never arrives, is left without consent, so the server keeps the slot. Only a join the user cancelled is left with consent. | `colyseusClient.withConnectionTimeout`, `App.attachRoom` |
| RES-08 | **Last-room hint.** On the web, a `localStorage` record of the code and name, without the token, kept for 3 h, brings back the "Back to CODE" tile after the tab was closed. It is cleared along with the session (when the player leaves, is kicked, etc.). | `roomConnector.saveSession` / `loadLastRoomHint` / `clearSession`, `App.onMount` |
| RES-09 | **Reconnect loop.** Phones retry for 3 min and TVs until the room is gone. The first two attempts use the token, then name + device key. Backoff grows 1 s per attempt up to 5 s. While offline it waits for the network and says so. The `online` event and app resume retry at once and extend the window by at least 30 s. "Room not found" is final only after it happens twice in a row. If the window runs out, a "Couldn't get back in" panel offers Try again / Leave, with no auto-return, and keeps the session and code. Definite endings (room closed, kicked, name kept for someone else) still use the error panel. | `App.svelte` `runReconnectLoop`, `recoverConnection`, `handleAppResume` |
| — | **Re-arm sensors on resume.** One watcher per game reports, once the page is back (or a watched track / context changes), which mic streams ended or are muted and which AudioContexts are suspended or interrupted. `ensureMicStream` reuses a live or cached stream, else calls getUserMedia; without a tap it never prompts for a refused permission (remembered for the session) and doesn't open the mic while hidden, and a refusal for want of a gesture becomes a "Tap to turn the mic back on" button. `resumeAudioContext` resumes now or on the next tap anywhere. Camp Fire, Sound Replication and Audio Overlay reopen the mic when the game next uses it; every sound-effect module resumes an interrupted context; Bird Flight, Camp Fire, Escape Maze, Don't Get Caught, Shave the Yak and Western Standoff restart their motion probes and re-attach listeners on resume, and stop tilt / held-button input while hidden. | `lib/mediaResume.ts`, `permissions.ts` (mic refusal), the games' phone components, `games/shared/*Fx.ts`, `campfireMic.ts`, `audioOverlay/micMeter.ts` |
| — | **Audio Overlay unsent dub.** A finished take is kept in module memory (`audioOverlay/dubDraft.ts`, keyed by room code + player name + round; too big for sessionStorage) until the server confirms it. After a remount it comes back only if the round-state reply for our turn has no `recording_submitted`; it is dropped on confirmation, on a new take, and when the round moves on. | `AudioOverlay.svelte`, `games/shared/audioOverlay/dubDraft.ts` |
| RES-02 | **Sitting-out card.** The phone shows "You're back! Your score is safe…" instead of game controls whose input the server would ignore. | `screens/player/GameScreen.svelte` |
| RES-10 | **Input resend.** Every `game_input` through an attached room is numbered and kept for 20 s (at most 40). On every (re)join the outbox asks `input_resume`, then resends, in order, what the room never applied, only if it was sent in the same phase of the same round (`phase` + `phaseStartedAt` + `currentRound`), and numbers on after the room's last number (after a page reload its own count starts again). Input typed while the question is open waits behind the resend. No answer within 3 s (an older server) or `null` resends nothing. | `lib/inputOutbox.ts`, `App.attachRoom` |
| — | **Local drafts.** Typed text, drawings and picks not yet sent are kept per room code + player + game + round in sessionStorage (memory fallback, size caps, 30 min expiry) and come back after a remount or page reload unless the server says that part is in: News Broadcast, Medical Story, Wanted Ad, Tier Ranking, Lowball, Paint Match, Bird Flight's name word. | `lib/drafts.ts`, the games' phone components |
| — | **Host change notice.** "<name> is the host now." / "You're the host now." when the role moves while everyone is in the room. | `App.svelte` |

## Per-game findings

Six audit agents read the 21 game plugins for absence and return handling; they did not run them. The table lists only what is relevant now that a dropped player leaves `state.players` exactly as before and a returner joins under a new session as a sitting-out newcomer.

| Game | Finding | State |
|---|---|---|
| Wanted Ad (28) | Voters were taken from the round-start list. A player who reclaimed their slot under a new session id during the round (this already happens today after two failed token attempts) could not vote, and the phone showed nothing. A dropped player kept the vote open for its full 20–45 s. | **fixed**: voters are read at voting start, and a refused vote gets `wa_vote_ack {accepted:false}` |
| Medical Story (43) | With everyone away for more than 15 s, the empty "expected" list counted as "all answered". Every phase skipped, and the round ended with an empty story. | **fixed**: an empty blocking list lets the phase timer run |
| Western Standoff (44) | An empty room settled duels by coin flip. A heat already forfeited by a drop could in principle be duelled again. | **fixed**: waits while nobody is connected; skips completed heats |
| Don't Get Caught (14) | A sitting-out returner earned survival points without playing (`_inPlay` ignored them). | **fixed** |
| Grid Tap (10), Word Build (27), Bird Flight (35) | Groups or teams are fixed in `onLoad`, so a returner who became "active" at the next round would have no team. | **fixed**: a returner goes back to their team, group, phone or wing (`onPlayerReturned`) and plays from the next round; one who never had a team watches. Grid Tap also no longer lights a sitting-out or eliminated phone |
| Tap Speed (03), Western Standoff (44), Don't Get Caught (14), Shave the Yak (19) | A returner whose bracket place was still to play stayed sitting out, so their input was ignored and they lost with zero (Tap Speed, Western Standoff). | **fixed**: each wave or duel lets its entrants back in, also one who comes back during the reveal or countdown; Don't Get Caught and Shave the Yak keep each player's colour for the game (in Shave the Yak a drop used to shift everyone after them). A duel forfeited when the player passed the grace stays forfeited |
| Tier Ranking (11) | The entry and ranking completion checks ignore the 15 s tolerance, so a silent drop stalls until the drop or the timeout. | **fixed**: the checks use the 15 s set with a 1 s re-check; submitted rankings survive a drop and score; the reveal says "Everyone's in!" only when they are |
| Audio Overlay (26) | `onPlayerDropped` deletes a finished dub and its votes, which matters because players often lock their phones while others record. Voided votes keep voters on the roster, so the vote runs its full timer. A TV that reconnects mid-round loses dub audio. | **fixed**: the dub, the votes for it and the player's own vote are kept and scored; the dropped player leaves the voter roster, and the vote stops waiting for a voter quiet for 15 s. A rejoining TV gets the audio of dubs already played (`dub_audio`). Scoring change: a dropped player's dub and vote now count |
| Lowball (25), Paint Match (40), Camp Fire (17) | A drop deletes work already submitted that round (bids/entries, the locked-in colour, race progress). | **fixed**: submitted work stays for the round, is shown under the player's name and scored through `awardPoints`; unsubmitted work goes as before. Scoring change: a dropped player scores for what they sent; in Camp Fire a dropped racer counts in the field and a heat place whose player was away at the start ranks last |
| Sound Replication (06), Hot Potato (07), Grid Tap (10) | Some turn or potato choices check `isConnected` rather than `isPlayerActive`, so a phone that is suspended but still looks connected can be chosen. It costs at most the turn timeout. | **fixed**: turns and the potato phone need an active player; a dropped player's take still scores; a Hot Potato holder who drops after the boom keeps their name and the −50 |
| Escape Maze (04) | `ABANDON_MS` (8 s) is short for a phone that is only briefly backgrounded. A drop after escaping erases the escape points. | **fixed**: a runner holds the race for the 15 s wait tolerance; an escape survives a drop and is scored |
| News Broadcast (45), Medical Story (43), Wanted Ad (28) | Text typed since the last draft is lost when the component remounts on a reconnect. For Wanted Ad this includes the drawing. | **fixed**: local drafts (also Tier Ranking, Lowball, Paint Match, Bird Flight) |
| Odd One Out (20), Shave the Yak (19), Hot Dog Shop (41), Tap Speed (03) | The returner-specific breakages the agents reported came from an earlier "keep the slot under the old id" design, which was dropped. With parked slots, these games see a drop exactly as before. | n/a |

## Verification

**Verified by running**
- Server unit tests:
  - `server/tests/gamma-room-resilience.test.ts`: parking and return with score; name protection; game_over and lobby behaviour; no parking without a key; the bound on parked records; the empty-room hold and its release; name-taken messages.
  - `server/tests/base-game-resilience.test.ts`: sitting out and readmission; the opt-out; waiting while nobody is connected; the keep-alive cap; parked-only rooms.
- Real-socket test, `server/tests/gamma-room-rainy-day.test.ts`, using Colyseus and colyseus.js with a 1 s grace:
  - every client receives `hb`;
  - a player who leaves without consent is parked, then comes back mid-game with their score and `sittingOut`;
  - with every client gone, the room is still there after 4 s (it used to be disposed about 1 s after the last grace ran out) and accepts the return.
- Client unit tests:
  - `connectionWatchdog.test.ts`: arming; silence; hidden time; resume grace; `wireRoom` integration.
  - `roomConnector.test.ts`: the last-room hint.
  - `colyseusClient.test.ts`: timeout → `leave(false)`, cancel → `leave(true)`.
- Playwright, `e2e/resilience.spec.ts`, using Chromium against the production client build and a real server:
  - **RS01:** `context.setOffline(true)` mid-round shows the reconnecting panel with the offline message, and going back online returns the phone to the game.
  - **RS02:** the phone's tab is closed mid-game and kept away past the grace. A new tab offers "Back to CODE", the player rejoins, sees "You're back!", and is playing again at the next round.

**Follow-ups (2026-12-11), verified by running**
- `server/tests/gamma-room-owner-return.test.ts` (host return, `onPlayerReturned`, `resolvePlayerId` / `creditPoints`, bracket places), `gamma-room-input-replay.test.ts` (numbered input, `input_resume`), a real-socket resend case in `gamma-room-rainy-day.test.ts`, a real-server hand-off that carries a parked owner back to host in `gamma-room-handoff.test.ts`, snapshot parsing in `drain.test.ts`, and per-game returner and drop tests (`helpers/returningPlayerRoom.ts` drives the real GammaRoom).
- Client: `inputOutbox.test.ts`, `drafts.test.ts` and `drafts.reconnect.test.ts` (remounts), `mediaResume.test.ts`, the dub store, `AudioOverlayTV.test.ts`.
- Playwright RS01, RS02, R01, R02 against the production build (run on spare ports with `E2E_SERVER_PORT` / `E2E_CLIENT_PORT`).

**Inferred from reading the code, not run:** the "before" behaviour in the scenario table, apart from what the existing tests already cover (4004 after the lobby; slot removal at grace expiry). I did not build and run the old commit end to end.

**Not verified:** real phones (iOS/Android suspension, Wi-Fi ↔ cellular hand-over, OS-level socket kills), Redis multi-pod deployments (`make test-multipod` needs Docker), and the native app shell.

## Remaining, and why

- **Real devices.** Everything above is covered by unit tests, the real-socket tests and Chromium e2e. Not run: real iOS / Android phones (suspension, Wi-Fi ↔ cellular hand-over, which interruptions end a mic track rather than mute it, whether WebKit's `interrupted` audio context resumes without a tap, motion after a WKWebView reload), the native shell, and Redis multi-pod (`make test-multipod` needs Docker).
- **Input resend is bounded on purpose.** Only input sent in the same phase of the same round, within 20 s, is resent; anything older is dropped rather than applied to a round it was not meant for. Input a half-open socket delivered late is never applied twice (the server drops a number it has seen).
- **Recordings.** An Audio Overlay dub is kept in memory across a remount, not across a page reload (too big for sessionStorage). Sound Replication takes and twitch inputs are not kept.
- **Product calls left as they are.** Western Standoff forfeits a player's later duels of the current round when they pass the grace, so a returner plays only duels drawn after they are back. Lowball's two-player vote skip counts only the players present. A dropped player is missing from the standings until they return (their score is safe in the parked record).
- **A TV that rejoins during the vote** gets the earlier Audio Overlay dubs with the room's second push (4 s after it joins, so a slow first load still gets them), not the first; until then the reel can play a dub without sound. The dub on screen during playback comes with the first push.
