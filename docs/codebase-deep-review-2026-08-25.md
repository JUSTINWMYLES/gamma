# Gamma Codebase Deep Review — 2026-08-25

Multi-agent audit of the full repository: Colyseus game server (core + 18 game modules), Svelte client, Go Kubernetes operator, Python/Go TTS pipeline, Capacitor mobile, helm/k8s manifests, CI workflows, e2e/test suites, and the uncommitted working-tree diff (branch `fix/google-app-ios-lobby-taps`).

**Method:** 9 parallel subsystem reviewers produced 99 raw findings with quoted code evidence. Every finding was checked by an independent adversarial verifier that read the actual code and tried to refute it. **40 findings survived verification** (70 refuted — fabricated evidence, precluded scenarios, or incorrect framework claims), plus 3 additional leads from a completeness pass (marked unverified — no adversarial pass).

**Severity totals:**
- **CRITICAL**: 2
- **HIGH**: 9
- **MEDIUM**: 17
- **LOW**: 12

---

## Confirmed Findings

### [CRITICAL] Stale round timeout mutates live next-round state: after round N ends early, its untracked 60s timer fires during round N+1 and sets round N+1's ended flag, killing the round

- **File:** `server/src/games/registry-27-word-build/index.ts` (line ~224) — **Category:** `correctness`
- **Severity corrected by verifier:** high → critical

The per-round timeout closure reads the LIVE this.round instead of capturing round N's RoundData, and the timer is only ever cleared at teardown (this._extraTimers), never between rounds. Repro: both teams finish round 1 at ~30s -> _handleDone sets rd.ended=true and resolves roundResolve (line 410-414) but the setTimeout(60_000) stays armed; BaseGame cadence is confirm 15s + results 5s + round_end 4s + countdown 3s + mount 0.5s + setup ~1s = ~28s of gap, so round 1's timer fires ~2s into round 2's live-building window. It sees this.round = round 2's fresh data with ended=false and sets ended=true. Then _handleDone early-returns forever (line 392: if (!rd || rd.ended) return), sendRoundStateSync returns nothing (lines 313-315), teamDone stays empty, and round 2 wedges for its full 60s and scores both teams 0. Any fast round poisons the following round; with 3+ rounds roughly every second round is dead.

**Evidence:**
```
await new Promise<void>((resolve) => {
  this.roundResolve = resolve;

  const timeout = setTimeout(() => {
    if (this.round && !this.round.ended) {
      this.round.ended = true;
      resolve();
    }
  }, roundDurationMs);

  this._extraTimers.push(timeout);
});
```

**Suggested fix:** Capture the round data in the closure (const rd = this.round before creating the promise, then use rd instead of this.round) or clear the timer handle when the round resolves early: store it in this.roundTimeout and clearTimeout it in _handleDone when both teams finish, mirroring the activeRound round-token guard used in registry-17-fire-match-blow-shake.
**Verifier notes:** Finding is accurate but understates impact: round N+1 does not merely "wedge for 60s and score 0" — its own 60s timer's guard fails once ended=true is set, so the round's await never resolves and the entire game hangs indefinitely with no watchdog recovery. Suggested fix is correct: capture `const rd = this.round` in the timeout closure, or store the timeout handle and clearTimeout it in _handleDone when both teams finish early.

---

### [CRITICAL] Operator can never create its per-namespace RoleBinding: RBAC privilege-escalation check rejects it (no 'bind' verb, no write perms held)

- **File:** `operator/internal/controller/server.go` — **Category:** `security`

reconcileOperatorRoleBinding (Reconcile Step 0) creates a RoleBinding referencing the '<release>-gamma-operator-resources' ClusterRole, which grants create/update/patch/delete on deployments, statefulsets, services, secrets, PVCs, PDBs, HPAs, ingresses. Kubernetes RBAC admission blocks a RoleBinding create/update unless the caller already holds every permission being granted at that scope OR has the 'bind' verb on the referenced role. The operator SA's own ClusterRole (helm/gamma-operator/templates/clusterrole.yaml) grants only get/list/watch on those resources cluster-wide plus rolebindings CRUD — it never has the write verbs, and no rule grants 'bind' on the -resources ClusterRole, and clusterrolebinding.yaml only binds the read-only role. Result: the RoleBinding create is rejected with Forbidden ('is attempting to grant RBAC permissions not currently held'), transientError requeues forever, and every GammaInstance wedges at Step 0 with no resources ever created. The M10 design cannot work as shipped. Fix: add a rule granting verbs ["bind"] on resourceNames [<release>-gamma-operator-resources] in the operator ClusterRole (or grant the operator the same write permissions cluster-wide, defeating M10).

**Evidence:**
```
rb := &rbacv1.RoleBinding{...}
return r.createOrUpdate(ctx, instance, rb, func() error {
    rb.RoleRef = rbacv1.RoleRef{Kind: "ClusterRole", Name: operatorResourcesClusterRole()}
    rb.Subjects = []rbacv1.Subject{{Kind: "ServiceAccount", Name: operatorServiceAccount(), ...}}
```

**Suggested fix:** Add a ClusterRole rule: apiGroups ["rbac.authorization.k8s.io"], resources ["clusterroles"], verbs ["bind"], resourceNames [<release>-gamma-operator-resources]. Alternatively use a plain (namespaced) Role for the resources role so no bind check is needed... still requires bind for RoleRef to ClusterRole? Actually RoleRef to a namespaced Role does NOT require bind. Switching the resources role to a namespaced Role created per-instance avoids the bind check entirely.
**Verifier notes:** Wrong file/line in the claim: the function is reconcileOperatorRoleBinding in operator/internal/controller/rbac.go (lines 57-81), invoked as Step 0 from operator/internal/controller/gammainstance_controller.go:132. The primary fix is correct: add a ClusterRole rule with verbs ["bind"] on resources ["clusterroles"] with resourceNames [{{ include "gamma-operator.fullname" . }}-resources] so the bind is scoped to exactly that role. However, the claim's alternative suggestion is wrong: switching the resources role to a namespaced Role does NOT avoid the check — privilege-escalation prevention applies to Role roleRefs too (the caller must hold the granted permissions at the binding scope or have 'bind' on the Role). Escalating the operator to cluster-wide write access would work but defeats the M10 blast-radius goal and should not be the fix.

---

### [HIGH] Stale pendingReconnects entry after a successful Colyseus reconnect — a later same-name join force-closes the live player's socket

- **File:** `server/src/rooms/GammaRoom.ts` (line ~392) — **Category:** `correctness`

When a non-consenting client disconnects, onLeave registers pendingReconnects.set(sessionId, {client: previousClient}) and awaits allowReconnection(). On SUCCESSFUL reconnection the entry is never deleted (only the catch path at line 401 deletes it). The code assumes _onPlayerJoin's 'existing' branch (line 476-478) clears it, but in @colyseus/core 0.15 the reconnection branch of Room._onJoin resolves the allowReconnection deferred WITHOUT re-invoking onJoin (node_modules/@colyseus/core/build/Room.js: 'if (isWaitingReconnection) { ... await this._reconnections[...].resolve(client); }' with no this.onJoin call), so that branch is dead code on the reconnect path and the entry persists. Worse: when the reconnect succeeds, Colyseus mutates previousClient in place ('previousClient.ref = newClient.ref; previousClient.state = RECONNECTED'), so the stale PendingReconnect.client now owns the LIVE socket. Any later join attempt with the victim's name runs onAuth -> _findPendingReconnectByName (line 328-336), matches the stale entry, and calls pendingReconnect.client.leave(4007) — closing the actively-playing victim's connection — before correctly rejecting the joiner with 4002. Any user (or attacker) typing a duplicate name thus knocks the current holder offline mid-game, and every successful reconnect leaves a live-client handle in the map.

**Evidence:**
```
        try {
          await this.allowReconnection(client, RECONNECT_GRACE_SECONDS);
          player.isConnected = true;
          player.disconnectedAt = 0;
          GammaRoom.playerReconnects.add(1, { roomCode: this.state.roomCode });
          console.log(`[GammaRoom] player reconnected — id=${client.sessionId}`);
        } catch {
```

**Suggested fix:** Delete the entry on the reconnect-success path: add `this.pendingReconnects.delete(client.sessionId);` immediately after `await this.allowReconnection(...)` succeeds. Also delete the entry in the disconnect() / room-dispose path. Optionally guard `_findPendingReconnectByName` matches by verifying the pending client's player slot is still disconnected before issuing leave(4007).
**Verifier notes:** Claim is accurate, including the framework-behavior details and the in-place ref mutation. Suggested fix is correct: add `this.pendingReconnects.delete(client.sessionId);` immediately after the successful `await this.allowReconnection(...)` in onLeave (~line 393), and ideally also guard _findPendingReconnectByName matches by checking the referenced player's slot is still disconnected (state.players.get(id)?.isConnected === false) before issuing leave(4007), so a stale entry can never reach a live socket. Also worth deleting stale entries in onDispose for completeness.

---

### [HIGH] mark_inapp_browser opt-in turns any client into a per-tick full-state receiver — multi-MB egress amplification every patch tick (iconDesign up to 2 MB per player)

- **File:** `server/src/rooms/GammaRoom.ts` (line ~712) — **Category:** `security`

Any connected client can send a single unauthenticated `mark_inapp_browser` message; the comment claims 'a malicious opt-in gains nothing', but it adds that client to gsaClientIds, after which broadcastPatch() calls sendFullState(client) on EVERY patch tick that has changes (default patch rate 20 Hz). The replicated RoomState embeds PlayerState.iconDesign, whose sanitizer allows up to MAX_ICON_DESIGN_STORED_LENGTH = 2_000_000 chars per player (server/src/utils/playerIconDesign.ts:74). With a full lobby (16 players) at high tick-activity (e.g. Don't Get Caught position updates every tick), one GSA-flagged client forces full-state serialization + delivery of up to ~32 MB per tick (~640 MB/s) — from a single raw-WebSocket message. Even absent 2 MB icons, continuous in-round updates mean 20 full-state payloads/sec per flagged client, unbounded client count. Beyond DoS cost, the full snapshot is delivered to a client with no auth over and over. The same mechanism is what the legitimate GSA fix needs, but it lacks any throttling or payload-size control.

**Evidence:**
```
    this.onMessage("mark_inapp_browser", (client, _data) => {
      if (!this.gsaClientIds.has(client.sessionId)) {
        this.gsaClientIds.add(client.sessionId);
        ...
  broadcastPatch(): boolean {
    const hasChanges = super.broadcastPatch();
    if (hasChanges && this.gsaClientIds.size > 0) {
      for (const c of this.clients as Iterable<Client>) {
        if (this.gsaClientIds.has(c.sessionId)) {
          ... this.sendFullState(c);
```

**Suggested fix:** Throttle full-state resends per flagged client (e.g. 1 Hz ceiling, coalescing changes), and/or exclude iconDesign from the fast-changing state (send it once via client.send and strip it from PlayerState). At minimum, only send the full state when the serializer's own change tree differs since the last full-state send to that client.
**Verifier notes:** Real, easily triggered, unhandled — but temper the extremes: the 32 MB/tick case requires 16 colluding near-max-icon players in one room; realistic impact is ~2-20 MB/s of server serialization + egress per flagged client from a single unauthenticated message at the default 20 Hz patch rate during active games. No confidentiality loss (snapshot equals patch content), so this is an amplification DoS/cost vector, not a disclosure. A per-client resend ceiling (e.g. 1-2 Hz) or excluding iconDesign from per-tick full-state resends would close it while preserving the legitimate GSA fix.

---

### [HIGH] kick_player against a disconnected (mid-grace) player never cancels the pending reconnection — the kicked player reconnects as a ghost

- **File:** `server/src/rooms/GammaRoom.ts` (line ~816) — **Category:** `correctness`
- **Severity corrected by verifier:** medium → high

kick_player deletes the target's PlayerState and closes the client only if it is currently connected. If the host kicks a player who is mid-reconnect-grace (isConnected === false, slot still in state.players, allowReconnection pending): state.players.delete(targetId) succeeds, but the `targetClient` lookup in this.clients finds nothing (disconnected clients are removed from this.clients by Colyseus _onLeave), so no close code is sent and the pending allowReconnection/reserved seat is never rejected. If that player reconnects within the window, Colyseus's isWaitingReconnection branch pushes them back into this.clients without calling onJoin (no fresh PlayerState is created) and the awaiting onLeave then sets isConnected=true on the ORPHANED PlayerState object that was already deleted from the map. Result: a kicked player silently rejoins as a ghost — present in this.clients, receiving every broadcast, absent from state.players, immune to future kicks (host UI enumerates state.players), and able to hold their name freed for someone else. The room stays in this inconsistent state until the ghost disconnects.

**Evidence:**
```
      // Remove from state
      this.state.players.delete(targetId);
      // Disconnect the client
      const targetClient = [...(this.clients as Iterable<Client>)].find(
        (c) => c.sessionId === targetId,
      );
      if (targetClient) {
```

**Suggested fix:** In kick_player, also remove/close any pendingReconnects entry for targetId (client.leave(4001) on the stored client rejects its allowReconnection token path on next close, and deleting the map entry blocks the reclaim path). Additionally, in the allowReconnection success branch of onLeave, verify this.state.players still contains client.sessionId; if not (slot was removed), call client.leave(4001) and return instead of reviving the orphaned PlayerState.
**Verifier notes:** The suggested fix is correct and minimal: (1) in kick_player, after state.players.delete, also delete pendingReconnects.get(targetId) and call its stored client.leave(4001) so the allowReconnection await rejects instead of resolving; (2) belt-and-braces, in onLeave's allowReconnection success branch (GammaRoom.ts:393), check this.state.players.has(client.sessionId) and, if absent, call client.leave(4001) and return instead of touching the orphaned PlayerState. Additional leak worth fixing at the same time: the allowReconnection success path never deletes the pendingReconnects entry (line 392-396), so even non-kicked reconnects leave stale map entries forever.

---

### [HIGH] /__diag endpoint is an unauthenticated, unbounded disk-write sink

- **File:** `server/src/index.ts` (line ~92) — **Category:** `security`
- **Severity corrected by verifier:** medium → high

The diagnostic tap-log endpoint manually streams the request body into a string with no size cap (express.json's 100 kb limit only applies to application/json; the endpoint's own for-await reader accepts text/plain of any length), then appendFileSync appends attacker-controlled JSON fields to diag-tap.log on every request. There is no auth, no rate limit, and no log rotation — any internet client can POST endlessly to fill the server's disk, and sendBeacon from a hostile origin works because the CORS failure merely hides the response, not the side effect (the write still happens). The synchronous appendFileSync on the hot path also stalls the event loop under volume. The code is marked TEMPORARY but it is committed on this branch and runs on the same public port as the game server.

**Evidence:**
```
      void (async () => {
        try {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          ...
          appendFileSync(diagLogPath, JSON.stringify({ t: Date.now(), ...parsed }) + "\n");
```

**Suggested fix:** Cap the raw body (abort collection past e.g. 16 KB, res.destroy the socket), gate the endpoint behind a shared-secret header or bind it off by default (only enable with an env flag), and append asynchronously with a size-rotated file. Ideally remove it entirely when stripping the diagnostic, as the comment promises.
**Verifier notes:** Claim is accurate in all technical details. Suggested fix is sound: cap the raw body (abort and destroy the socket past ~16 KB), gate behind a shared-secret header or an env flag (default off), and use async append with rotation — or strip the endpoint entirely as the TEMPORARY comment promises. Minor addition: the spread `{ t: Date.now(), ...parsed }` lets the attacker override the `t` field, but that is cosmetic compared to the unbounded write itself.

---

### [HIGH] Unhandled game exceptions leave the room wedged in its current phase — BaseGame.start has no try/catch and GammaRoom's catch only logs

- **File:** `server/src/games/BaseGame.ts` (line ~185) — **Category:** `error-handling`
- **Severity corrected by verifier:** medium → high

BaseGame.start() awaits runRounds() without a try/catch, so any throw from a game (null-deref, a broadcast serialization error, an exception inside a tally helper) propagates to GammaRoom._startGame's .catch (server/src/rooms/GammaRoom.ts:1175-1186), which only console.error's and closes the OTEL span. The room's state.phase stays at whatever it was (e.g. "in_round"), no game_over broadcast is sent, TVs/phones stay on a frozen game screen, and play_again is gated on phase === "game_over" (GammaRoom.ts:984), so the only recovery is a host pressing end_game_to_lobby. Consequence: one stray exception silently strands the whole party with no user-visible error.

**Evidence:**
```
async start(): Promise<void> {
  this.setPhase("game_loading");
  await this.onLoad();
  if (this.isCancelled()) return;
  ...
  await this.runRounds();
  if (this.isCancelled()) return;
  this.setPhase("game_over");
}
```

**Suggested fix:** Wrap the start() body in try/catch: on error (when not cancelled) log, set phase to game_over (or a new error phase) so clients show the scoreboard and play_again/end_game_to_lobby become reachable, and then rethrow or report. Alternatively have GammaRoom's catch reset the room to lobby via _resetToLobby() when runId still matches.
**Verifier notes:** Claim is accurate as written. Minor correction for completeness: the runWave try/catch inside runBracketWaves (BaseGame.ts:416-420) means a throw specifically inside a bracket game's runWave callback does NOT wedge — it returns normally and start() still reaches game_over. But that catch also swallows the error and skips the champion reveal, and it protects only that one call site. The suggested fix is sound: wrap start()'s body in try/catch and, when not cancelled, setPhase("game_over") (or an error phase) before rethrowing/reporting, or have GammaRoom's catch at :1175 invoke _resetToLobby() when runId still matches. Also note the stale OTEL span is ended but the game instance and its registered _timers are never torn down on the error path (this.game stays set; pending delay timers still fire), which the fix should address by calling game.teardown().

---

### [HIGH] withConnectionTimeout abandons in-flight room joins, leaving zombie WebSocket connections that hold the player's name slot forever

- **File:** `client/shared/colyseusClient.ts` (line ~162) — **Category:** `resource-leak`

withConnectionTimeout races the join against an 8s timer but never cancels or cleans up the underlying operation when the timer wins. If client.create()/joinById() completes after the race rejects, a fully-connected Colyseus Room (open WebSocket, registered server-side player slot) is resolved into a promise nobody owns: no listeners are wired, and nobody ever calls room.leave(). The server sees a permanently-connected player holding that name. When the user retries the join with the same name after the timeout error, server onAuth's duplicate-name check finds the zombie still connected (disconnectedAt=0, not reclaimable via _findDisconnectedPlayerByName) and throws ServerError 4002 'name already taken', so every retry deterministically fails until the page is reloaded. Likely to hit on any flaky network, which is precisely the environment the timeout exists for.

**Evidence:**
```
return await Promise.race([
  operation,
  new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Timed out connecting to the room. Check server ingress and WebSocket routing."));
    }, ROOM_CONNECT_TIMEOUT_MS);
  }),
]);
```

**Suggested fix:** After the race, keep the operation in flight: `operation.then(room => { if (timedOut) room.leave(); })` so a late-completing join leaves its room immediately; also call room.leave() on the rejected path when the promise settles.
**Verifier notes:** Severity high (user-visible deterministic failure loop + server-side slot/room leak), not critical: no data loss or crash, and recovery is possible via page reload. One refinement to the fix suggestion: also handle createRoom/hostRoom — a late create() leaves an entire ghost room (code claimed, connected zombie host), which room.leave() alone as host may dispose, but the timeout wrapper is shared so a single fix in withConnectionTimeout covers all four helpers. Also note the zombie's rejection path needs no handling: Promise.race internally observes the loser, so no unhandled rejection occurs.

---

### [HIGH] /__diag endpoint accepts unauthenticated unbounded bodies and appendFileSync()s every request, enabling disk-exhaustion and event-loop DoS on the game server

- **File:** `server/src/index.ts` (line ~92) — **Category:** `security`

The temporary tap-diagnostic sink registered in production POST /__diag reads the entire request body and synchronously appends it to diag-tap.log, 204-ing unconditionally, with no auth, no rate limit, and no body-size cap (express.json()'s 100kb default doesn't apply since the content-type is text/plain). Any client on the network can flood it; appendFileSync blocks the Node event loop per request, stalling ALL game rooms (Colyseus tick/heartbeat runs on the same loop), and unbounded appends fill the container/disk. It is reachable (non-browser requests pass isOriginAllowed with no Origin header at all).

**Evidence:**
```
app.post("/__diag", (req, res) => {
  void (async () => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      ...
      appendFileSync(diagLogPath, JSON.stringify({ t: Date.now(), ...parsed }) + "\n");
    } catch { /* diagnostic only — never fail the request */ }
  })().finally(() => res.status(204).end());
});
```

**Suggested fix:** Gate the route behind a dev/preview env flag (process.env.NODE_ENV !== 'production' or an explicit ENABLE_DIAG), cap body size (abort > 4KB), and buffer writes asynchronously — or strip it now as the comments already intend.
**Verifier notes:** Claim is accurate. Corrections/refinements: (a) the 204 is only sent after the full body streams (the .finally), so disk-fill rate tracks attacker bandwidth 1:1; (b) in addition to disk exhaustion, there is an easier single-request kill — an uncapped multi-GB text/plain body exhausts the JS heap via string accumulation and crashes the process; (c) suggested fix is correct: gate behind an explicit ENABLE_DIAG env flag (or strip before merge), cap body bytes (abort & destroy socket >4KB), and use async buffered writes.

---

### [HIGH] Debug pill overlay renders permanently on all iOS devices in production

- **File:** `client/app/src/lib/browserEnv.ts` (line ~178) — **Category:** `bad-implementation`

installIOSTapShim() unconditionally appends a fixed-position "shim ready" diagnostic pill (z-index 2147483647, top-center) on every iOS page load — there is no import.meta.env.DEV or any other gate (grep confirms no DEV check anywhere around ensureDiag/renderDiag). renderDiag() then re-paints it on every touchstart/touchend/click, so production iOS users permanently see a green-on-black counter pill ('shim | ts:1 te:1 tap:...') overlaying the top of the app, and it re-creates itself if removed (ensureDiag checks document.body.contains). Additionally reportDiag() fires a navigator.sendBeacon to `http://<hostname>:2567/__diag` (hardcoded plain-HTTP dev port) on every iOS tap, generating failing network chatter in production. The file's own comment says this is a TEMPORARY diagnostic to strip once the tap issue is fixed; it is not stripped.

**Evidence:**
```
  // Show "shim ready" as soon as the body exists (confirms the shim installed).
  if (document.body) ensureDiag();
  else document.addEventListener("DOMContentLoaded", () => { ensureDiag(); }, { once: true });
```

**Suggested fix:** Gate ensureDiag()/renderDiag() and reportDiag() behind import.meta.env.DEV (or a query-param/opt-in flag) so the pill and the beacons never appear in production builds.
**Verifier notes:** Real and accurately described. Severity high (user-visible breakage in production for all iOS users: permanent debug overlay plus guaranteed failing beacon traffic), not critical — the pill has pointer-events:none so it never blocks input and no data loss/crash is involved. Suggested fix is correct: gate ensureDiag/renderDiag/reportDiag (and its call sites in App.svelte and LobbyScreen.svelte) behind import.meta.env.DEV or an explicit opt-in flag before shipping.

---

### [HIGH] Backing out of Join/Host during an in-flight join still drops the user into the room (screens/race)

- **File:** `client/app/src/App.svelte` (line ~306) — **Category:** `race-condition`

onJoin()/onHost() resolve asynchronously with no cancellation or stale-check. The Join screen's Back button (`on:click={() => { playerView = "landing"; ... }}`) and HostScreen's on:back set playerView back to 'landing', but when the pending join promise then resolves it unconditionally executes `playerView = "room"; rememberActivePlayerSession(...)`, yanking the user into a room they chose to leave, arming session auto-rejoin for it on next load, and leaving them connected with no way to cleanly exit except the leave button. Worse, if the join then FAILS after the user backed out, the catch hits the `else` branch and does `error = message; throw e;` — throwing out of a fire-and-forget event-handler promise, producing an unhandled promise rejection AND an error overlay over the landing screen for a join the user already cancelled. Same structure for viewer: Back on the viewer join form calls resetToRoleSelect(), but a pending viewerJoinRoom() still resolves and sets `room`, `state`, `viewerView = "room"`, and saves the session — a zombie room connection that renders the fixed leave button and viewer room-code chrome on top of the role-select screen.

**Evidence:**
```
      room = r;
      myId = r.sessionId;
      state = r.state;
      phase = state.phase;
      playerView = "room";
      rememberActivePlayerSession(normalizedRoomCode, trimmedName);
    } catch (e) {
      const message = describeError(e);
      if (playerView === "join") {
        joinError = message;
        return;
      }
      error = message;
      throw e;
    }
```

**Suggested fix:** Capture a join-generation token (or check role/playerView are still the target view) before applying the resolved room; on failure, never `throw` from the catch — always surface via joinError/error. For the viewer path, bail out if role !== 'viewer' after the await.
**Verifier notes:** Minor correction: the viewer room-code badge (App.svelte:620) does not render in the viewer-backout case because resetToRoleSelect sets role="none" and the badge is gated on role === "viewer"; only the fixed leave button (line 606) and the re-armed session materialize. The suggested fix (join-generation token or post-await view check, and never rethrow from the user-initiated catch) is sound.

---

### [MEDIUM] Room-code claim is racy, never expires, and the 12-attempt fallback produces an unjoinable 6-character code

- **File:** `server/src/rooms/GammaRoom.ts` (line ~265) — **Category:** `gap`

Three compounding defects in _generateUniqueRoomCode / onDispose: (1) The uniqueness claim is a non-atomic exists() then set(); with a shared RedisPresence two concurrent room creates can both observe !taken and both claim the same code — clients join the *first* metadata match, silently routing players into the wrong room. (2) presence.set(`roomCode:${code}`, this.roomId) has no TTL; if the process dies hard (SIGKILL/OOM — anything bypassing the graceful onDispose del), the key persists in Redis forever, permanently blocking that code and slowly depleting the ~332k 4-char space across restarts, making collision retries and the fallback progressively more likely. (3) The fallback `generateRoomCode() + this.roomId.slice(-2).toUpperCase()` yields a 6-character code, but the client join UI hard-rejects anything that isn't exactly 4 chars (JoinScreen.svelte: `if (!roomCode.trim() || roomCode.length !== 4) { localError = ... }` and maxlength="4") — so whenever the retry loop or a stale-key collision forces the fallback, the room is created but no player can ever type its code to join.

**Evidence:**
```
      const code = generateRoomCode();
      const taken = await this.presence.exists(`roomCode:${code}`);
      if (!taken) {
        this.presence.set(`roomCode:${code}`, this.roomId);
        return code;
      }
    ...
    const fallback = generateRoomCode() + this.roomId.slice(-2).toUpperCase();
    this.presence.set(`roomCode:${fallback}`, this.roomId);
    return fallback;
```

**Suggested fix:** Use an atomic claim with expiry, e.g. Redis SET key value NX EX <ttl> (or a Lua check-and-set; LocalPresence needs an equivalent mutex), refresh the TTL while the room lives, and delete it in onDispose. Keep the fallback within the 4-char contract (e.g. extend the alphabet/reject creation with a server error) or relax the client-side length check to accept the documented fallback shape.
**Verifier notes:** Severity corrected from the implied 'gap'/high framing to medium: none of the three defects breaks production under normal operation; each requires a rare trigger (collision + concurrency, hard kill, 12 consecutive collisions). Fix suggestion is sound and cheap: RedisPresence exposes setex(key, value, seconds) which is unused here; combining an atomic SET NX EX with periodic TTL refresh and an onDispose delete addresses (1) and (2); the fallback should stay within the 4-char contract or creation should fail with a server error rather than minting an unjoinable code.

---

### [MEDIUM] request_round_state is deliberately exempted from the rate limiter, allowing unthrottled re-send amplification

- **File:** `server/src/rooms/GammaRoom.ts` (line ~972) — **Category:** `bad-implementation`
- **Severity corrected by verifier:** low → medium

The game_input handler returns early for action === 'request_round_state' BEFORE the _isRateLimited check (60 msg/s). An authed player (any raw-WS client that joined with a name) can spam this at websocket speed; every message invokes the active game's sendRoundStateSync, which resends full round-state payloads to that client (e.g. Escape Maze resends maze_mode + the full maze_generated tile array). The intent — 'reconnects are never throttled' — conflates rate limiting with correctness; a reconnecting client needs ONE resend, the exemption grants unlimited ones, and the payloads are moderate but the cost is per-message serialization work. There is also no dedup: nothing stops the same client from requesting the same resend thousands of times in the window.

**Evidence:**
```
      const input = data as { action?: string } | null;
      if (input?.action === "request_round_state") {
        if (this.game?.sendRoundStateSync) this.game.sendRoundStateSync(client);
        return;
      }

      if (this._isRateLimited(client.sessionId)) return;
```

**Suggested fix:** Apply a dedicated, generous throttle for request_round_state (e.g. min 1 s interval per client — reconnects still always succeed within a second, spam doesn't), instead of routing it around the limiter entirely.
**Verifier notes:** Claim is accurate as stated (code lines 972-977 confirmed verbatim). Suggested fix is sound — replace the full exemption with a per-client minimum interval (e.g. a map like customizeLastAt with ~1s spacing) before invoking sendRoundStateSync, preserving the single reconnect resend while bounding spam.

---

### [MEDIUM] View-screen joins are entirely uncapped — unlimited connected clients bypass the MAX_LOBBY_PLAYERS bound

- **File:** `server/src/rooms/GammaRoom.ts` (line ~282) — **Category:** `gap`
- **Severity corrected by verifier:** low → medium

The S17 lobby cap (MAX_LOBBY_PLAYERS = 16) is enforced only in onAuth for the player path; view_screen/viewer joins return true before any count check, and each joined view screen adds a live Colyseus client (socket, serializer subscription, per-tick patch delivery, and full per-tick state if also marked inapp). A raw client can open thousands of view-screen connections to a room, consuming sockets and patch bandwidth on every broadcast — there is no viewScreen cap and no per-room maxClients setting on the GammaRoom at all.

**Evidence:**
```
    // View screens never need a name and never collide with players.
    if (isViewScreen) {
      console.log(`[GammaRoom] view screen authed — role=${role} code=${this.state.roomCode}`);
      return true;
    }
```

**Suggested fix:** Cap view screens deliberately (e.g. 4 per room, matching the multi-TV support added in S65) in onAuth for the view-screen path, and/or set a room-level maxClients so total connected sockets are bounded regardless of role.
**Verifier notes:** The suggested fix (explicit view-screen cap in onAuth, e.g. 4 per room, and/or setting Colyseus maxClients on GammaRoom to bound total sockets) is correct and sufficient.

---

### [MEDIUM] Four games (wanted-ad, medical-story, western-standoff, news-broadcast) zero all player scores in onLoad, defeating the game queue's cumulative score tracking; the other 14 games do not

- **File:** `server/src/games/registry-28-wanted-ad/index.ts` (line ~90) — **Category:** `gap`

GammaRoom._advanceOrResetToLobby (server/src/rooms/GammaRoom.ts:1205-1211) explicitly preserves scores between queued games ('Reset player game state (keep scores for cumulative tracking)'), and _resetToLobby only zeroes them on full lobby reset (GammaRoom.ts:1270). But registry-28-wanted-ad/index.ts:90, registry-43-medical-story/index.ts:170, registry-44-western-standoff/index.ts:104, and registry-45-news-broadcast/index.ts:144 each do player.score = 0 in onLoad. A queue like [tap-speed, news-broadcast] keeps cumulative totals into game 2 per the room design, then news-broadcast silently wipes everyone's total as it loads; a queue skipping those games keeps totals. Inconsistent, user-visible scoreboard behavior that depends on which titles are queued.

**Evidence:**
```
protected override async onLoad(): Promise<void> {
  for (const player of this.room.state.players.values()) {
    player.score = 0;
    player.isReady = false;
    player.isEliminated = false;
  }
}
```

**Suggested fix:** Remove the player.score = 0 from onLoad in the four games (wanted-ad, medical-story, western-standoff, news-broadcast) to match the cumulative-score queue convention, or — if per-game scores should reset — move the reset into GammaRoom._advanceOrResetToLobby so all games behave identically.
**Verifier notes:** Evidence, file, and line citations are accurate. The suggested fix is correct (remove score=0 from the four onLoad bodies, or centralize the reset in _advanceOrResetToLobby). Severity kept at medium rather than high: the defect only manifests in multi-game queue sessions containing one of these four titles, and the loss is limited to displayed cumulative scoreboard totals (per-round scoring within the game itself still works via +=). Worth flagging that whichever convention is intended, the inconsistency itself is the bug — the fix should pick one convention globally.

---

### [MEDIUM] Western-standoff seeds its bracket with Date.now() instead of a seeded RNG, violating the repo's deterministic-draw convention

- **File:** `server/src/games/registry-44-western-standoff/index.ts` (line ~111) — **Category:** `bad-implementation`

onLoad sets this.bracketSeed = Date.now() and builds the bracket from it. Every other bracket/round-draw game in the registry derives seeds from the room code via stringSeed(`${roomCode}:...`) + seededRng (utils/rng), per AGENTS.md ('Always use server/src/utils/rng.ts seeded RNG'). With a wall-clock seed the bracket draw is not reproducible from the room code, so server tests cannot replay a tournament and a draw cannot be audited/debugged after the fact; duel timeoutSeed (line 481: this.bracketSeed + this._stringSeed(matchId)) inherits the nondeterminism.

**Evidence:**
```
this.room.state.gameConfig.matchMode = "1v1_bracket";
this.bracketSeed = Date.now();

const playerIds = this._activePlayers().map((player) => player.id);
this.room.state.bracket = buildBracket(playerIds, this.bracketSeed);
```

**Suggested fix:** Replace with this.bracketSeed = stringSeed(`${this.room.state.roomCode}:bracket`) as tap-speed, escape-maze, and dont-get-caught do; keep the per-duel timeoutSeed derived from it.
**Verifier notes:** Suggested fix stands: this.bracketSeed = stringSeed(`${this.room.state.roomCode}:bracket`) with stringSeed imported from ../../utils/rng (replacing the local _stringSeed duplicate). Note bracket.ts's docstring ("use Date.now()") should also be updated to match the actual convention.

---

### [MEDIUM] Tap-speed dereferences this.currentMatch with a non-null assertion right after the match wait; teardown nulls it after resolving the wait, producing a TypeError

- **File:** `server/src/games/registry-03-tap-speed/index.ts` (line ~375) — **Category:** `error-handling`

teardown() (lines 615-619) resolves matchResolve and then sets this.currentMatch = null. When that unblocks _runMatch mid-heat (host presses end_game_to_lobby during a match), the continuation in _run1v1Heat runs const cm = this.currentMatch! -> _resolveMatchOutcome(cm), which immediately reads cm.player1DisconnectedAt on null → TypeError. Same pattern at line 436 (const mm = this.currentMultiMatch! after _runMultiMatch). The practice-round path was hardened ('const cm = this.currentMatch; if (!cm) continue;' at lines 828-829) proving intent; the tournament path was missed. The throw propagates out of runRounds to GammaRoom's catch; because end_game_to_lobby bumps activeGameRunId first, it is silently swallowed there, but any teardown path that does not bump the run id (e.g. room disposal) logs a spurious game error, and the code relies on that runId guard as de-facto exception handling.

**Evidence:**
```
await this._runMatch(heat.id, heatP1, heatP2);

const cm = this.currentMatch!;
const outcome = this._resolveMatchOutcome(cm);
```

**Suggested fix:** Replace the non-null assertions with early returns as in the practice loop: const cm = this.currentMatch; if (!cm) return; in both _run1v1Heat and _runMultiHeat.
**Verifier notes:** Claim is accurate, including the evidence quotes and the practice-vs-tournament asymmetry. The suggested fix (null-check early return in _run1v1Heat and _runMultiHeat, matching lines 828-829) is correct. Minor refinement: the throw also affects error telemetry — in the disposal path the catch sets no span (already nulled in onDispose) but logs a spurious console.error; in the end_game_to_lobby path the error is fully swallowed by the runId guard, which effectively serves as de-facto exception handling for teardown ordering. An alternative/complementary fix is to reorder teardown to null currentMatch/currentMultiMatch before resolving matchResolve, or to make _runMatch's promise reject with a cancellation sentinel that callers handle.

---

### [MEDIUM] Tap-speed match timeout uses the live this.currentMatch, so with a short RECONNECT_GRACE a forfeited match's leftover timeout can end the next match early

- **File:** `server/src/games/registry-03-tap-speed/index.ts` (line ~717) — **Category:** `race-condition`
- **Severity corrected by verifier:** low → medium

_runMatch's setTimeout(() => this._endMatch(), durationMs) is pushed to _extraTimers (only cleared at teardown) and _endMatch operates on the LIVE this.currentMatch. If a match ends early via disconnect forfeit (requires RECONNECT_GRACE_SECONDS below ~8s, since gap between heats is result 4s + inter 3s + preview 2s + countdown 3s = 12s), the stale timer fires during the next match, flips the next match's ended flag, broadcasts tap_match_end for it, and resolves the next match's matchResolve — cutting that match short and skipping its remaining tap window. Default RECONNECT_GRACE_SECONDS is 30s (config.ts:24-27), which masks this, but the env knob exists and the same pattern applies to _runMultiMatch/_endMultiMatch (lines 498-537).

**Evidence:**
```
// Wait for match to end (timer or disconnect)
await new Promise<void>((resolve) => {
  this.matchResolve = resolve;

  // Set the main timeout
  const timeout = setTimeout(() => {
    this._endMatch();
  }, durationMs);
  this._extraTimers.push(timeout);
});
```

**Suggested fix:** Capture the match in the closure (const cm = this.currentMatch) and call _endMatch only if this.currentMatch === cm, or clear the timeout handle in _endMatch (store it on the match object) so an early end always disarms it.
**Verifier notes:** Suggested fix is sound: capture const cm = this.currentMatch in the timeout closure and no-op unless this.currentMatch === cm, or store the timeout handle on the match and clearTimeout it in _endMatch/_endMultiMatch. Two claim corrections: (1) tap-speed's own default is 60s (index.ts:40); the 30s default lives in config.ts and is used elsewhere, but both read the same env var and both defaults mask the bug. (2) The _runMultiMatch variant is not actually exploitable since multi matches can only end on the timer. Also worth a separate note: index.ts:40 uses Number(process.env…?? 60) without the NaN guard that config.ts's parsePositiveIntEnv provides (a malformed env value yields NaN grace, breaking forfeit detection — tangential hardening gap).

---

### [MEDIUM] No stale/async guard after await doJoin()/doViewerJoin(): tapping Back mid-join produces an invisible, permanently-connected room that locks the player's name

- **File:** `client/app/src/App.svelte` (line ~295) — **Category:** `race-condition`

onJoin/viewerJoinRoom/onHost await the network join, then unconditionally wireRoom + assign room/state/playerView. Nothing checks whether the user navigated away during the await. The viewer join_code screen keeps a Back button (resetToRoleSelect) visible during connecting, as does the player join screen. Sequence: user starts join -> taps Back (cleanupConnectedRoom: room is null so nothing left; role='none') -> join resolves -> wireRoom attaches listeners, room is set, playerView='room', but role is 'none' so the UI stays on RoleSelectScreen while a live room connection (holding the user's chosen name on the server) persists with no UI to leave it. Subsequent same-name joins then fail with name-taken until reload.

**Evidence:**
```
const r = await doJoin(normalizedRoomCode, trimmedName);
reconnectAttempted = false;
cleanupRoomListeners = wireRoom(r, {...});
room = r;
myId = r.sessionId;
... playerView = "room";
```

**Suggested fix:** Capture a join-generation counter (incremented by cleanupConnectedRoom/resetToRoleSelect) before the await; after resolve, if the generation changed, call r.leave() and return without touching app state.
**Verifier notes:** Fix suggestion (join-generation counter checked after the await, calling r.leave() if stale) is appropriate. Additional cheap hardening: hide/disable the Back buttons while a join is in flight, and set connecting=true in the player onJoin path so the user gets visible feedback instead of a dead-looking screen that invites a Back tap. Correct the claim's wording: the room is orphaned behind role-select but NOT invisible or permanent — the fixed Leave button (App.svelte:606) still renders and consented leave frees the name immediately, and a page reload reclaims the name via the server's reconnect-grace/name-reclaim path.

---

### [MEDIUM] isIOS() misses iPad Safari/Chrome's default desktop UA, so the iOS tap shim, reportDiag, and all GSA workarounds never install on iPads

- **File:** `client/app/src/lib/browserEnv.ts` (line ~35) — **Category:** `bad-implementation`

Since iPadOS 13, iPads default to 'Request Desktop Website' and report "Macintosh ... like Mac OS X" in the UA with maxTouchPoints > 1 — /iPhone|iPad|iPod/ does not match. Those iPads run the same WKWebView with the same iOS 18.2+ click-synthesis regression this shim fixes, but installIOSTapShim() early-returns and reportDiag stays silent, leaving buttons that highlight but never fire — the exact user-visible bug this branch exists to fix — on a plausible party-game device class.

**Evidence:**
```
export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPhone|iPad|iPod/i.test(navigator.userAgent);
}
```

**Suggested fix:** Also match the iPad desktop-UA case: `(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) || /iPhone|iPad|iPod/i.test(navigator.userAgent)`.
**Verifier notes:** Narrow scope: only installIOSTapShim() and reportDiag() are iPad-desktop-UA blind; isGoogleInAppBrowser()-gated GSA workarounds (roomConnector.ts:209, server mark_inapp_browser full-state) still fire because the GSA token survives in iPad UAs. Suggested fix is correct and standard: isIOS() should return true for (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) || /iPhone|iPad|iPod/i.test(navigator.userAgent). File: /Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/lib/browserEnv.ts lines 35-38.

---

### [MEDIUM] tapAction's touchcancel double-fire: the trailing-touchend path no longer stopPropagation()s, so the global shim re-invokes __gammaTapHandler for the same gesture

- **File:** `client/app/src/lib/tapAction.ts` (line ~124) — **Category:** `correctness`

onTouchCancel fires the handler and sets firedByCancel, explicitly anticipating 'a later touchend for the same gesture'. But the firedByCancel early-return in onTouchEnd does NOT call e.stopPropagation() (only the normal path does). That trailing touchend therefore bubbles to the document-level iOS shim listener in browserEnv.ts, whose own tracking state is still armed from its touchstart; the movement check passes, target resolution finds the button's __gammaTapHandler, and the shim invokes the handler a second time (browserEnv.ts:358-362). One physical tap fires chooseSetupOption/selectLocation (or 'Start Game' if a use:tap button) twice. The code's own comment proves the trailing-touchend delivery is anticipated, so stopPropagation must cover that path too.

**Evidence:**
```
const onTouchEnd = (e: TouchEvent): void => {
  if (firedByCancel) {
    armed = false;
    return;   // no e.stopPropagation() — event bubbles to the shim
  }
```

**Suggested fix:** In the firedByCancel branch of onTouchEnd, also call e.preventDefault() and e.stopPropagation() (guarding on e.cancelable as needed) before returning, so the shim cannot re-fire the same gesture.
**Verifier notes:** Fix suggestion is correct: call e.preventDefault() (guarded on cancelable) and e.stopPropagation() in the firedByCancel branch of onTouchEnd at tapAction.ts:124 before returning. Also apply the same to the multi-touch early-return at tapAction.ts:130-133, which has the identical missing-stopPropagation gap and would likewise let the bubbling touchend reach the shim. Files: /Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/lib/tapAction.ts (lines 122-144), /Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/lib/browserEnv.ts (lines 238-377).

---

### [MEDIUM] fireTap treats a disarmed gesture as a zero-movement tap: multi-touch/pinch sequences ending over a use:tap button still invoke the handler

- **File:** `client/app/src/lib/tapAction.ts` (line ~106) — **Category:** `correctness`

const moved = armed && !isTapMovement(...) — when armed is false (a second finger landed, which onTouchStart handles by setting armed=false; or any other disarm), moved is false and fireTap still calls current(). The comment justifies the fallback for 'GSA delivers touchend without a touchstart', but that case is indistinguishable from a deliberately-disarmed multi-touch gesture: a two-finger tap or a pinch (deviceLockdown preventDefaults the pinch zoom but never disambiguates the tap) that ends with final lift over the Start/Leave button fires the action. Multi-touch rejection (e.touches.length > 0 in onTouchEnd) only protects until the LAST finger lifts, at which point the disarmed-but-fires fallback kicks in.

**Evidence:**
```
const moved = armed && !isTapMovement(downX, downY, upX, upY);
armed = false;
if (moved) return; // swipe/scroll
...
current();
```

**Suggested fix:** Track 'was disarmed by a multi-touch observation at this node' separately from 'GSA missed touchstart' (e.g. only accept the fallback if no touchstart/multi-touch event was ever seen for this gesture), or drop the fallback now that the document-level shim covers the overlay/offset cases it was written for.
**Verifier notes:** Claim is accurate as written. The suggested fix direction is sound: distinguish 'armed=false because a multi-touch touchstart was observed' from 'never armed (GSA missed touchstart)' — e.g. a sawMultiTouch flag set in onTouchStart when e.touches.length>1 that makes fireTap return without invoking current(), reset on each single-touch touchstart. The fallback should only activate when no touchstart was ever observed for the gesture on this node.

---

### [MEDIUM] suppressClick is left latched when the browser never synthesizes a click, swallowing the next legitimate mouse/keyboard/programmatic click on that element

- **File:** `client/app/src/lib/tapAction.ts` (line ~165) — **Category:** `correctness`

fireTap sets suppressClick=true expecting the synthesized click to consume it. On GSA (the primary target of this branch) no native click ever arrives, so suppressClick stays true until the next touchstart. Any non-touch activation before then — iPad trackpad/trackpad-mouse click on iOS (which dispatches click without touch events), a keyboard Space/Enter activation on a focused button (accessibility), or a programmatic el.click() from app code — hits onClick with suppressClick still true and is silently swallowed, with preventDefault+stopPropagation so nothing else sees it either.

**Evidence:**
```
const onClick = (e: MouseEvent): void => {
  if (suppressClick) {
    suppressClick = false;
    e.preventDefault();
    e.stopPropagation();
    return;
  }
```

**Suggested fix:** Expire suppressClick with a timestamp (e.g. suppressClickUntil = performance.now() + 400, matching the shim's 350ms window) instead of a boolean, so stale suppression cannot eat an unrelated later activation.
**Verifier notes:** Claim and fix suggestion are accurate as written. Minor refinement: the latch persists even on non-GSA iOS because onTouchEnd already calls preventDefault(), so the fix benefits all touch adopters, not just GSA. A timestamped suppressClickUntil (~350-500ms window, matching the shim's 350ms at browserEnv.ts:372) preserves double-fire protection while preventing stale suppression; alternatively, only set the flag when a click is actually expected.

---

### [MEDIUM] reportDiag runs in production builds and hardcodes http://hostname:2567, so every iOS touch fires a beacon that is either mixed-content-blocked or hits an exposed debug port

- **File:** `client/app/src/lib/browserEnv.ts` (line ~61) — **Category:** `bad-implementation`

reportDiag is invoked from touchstart/touchend handlers and tap handlers for EVERY iOS user with no DEV/build gate. The URL is hardcoded http://<page-hostname>:2567 — on the https production deployment the mixed-content beacon is blocked (console noise on every tap), and anywhere it does reach the server it unauthenticatedly logs all tap coordinates, button text, and the full UA. This also means every tap on iOS does a network round trip in a latency-sensitive input path.

**Evidence:**
```
const url = `http://${window.location.hostname}:2567/__diag`;
const body = JSON.stringify({ seq: ++diagSeq, ...ev });
... sendBeacon(url, new Blob([body], { type: "text/plain" }));
```

**Suggested fix:** Wrap reportDiag (and its call sites, or its entry guard) in import.meta.env.DEV, and derive scheme/port from the resolved server URL instead of hardcoding http:2567.
**Verifier notes:** Severity adjusted down: the beacon fails silently in production (mixed-content blocked, errors swallowed) and is fire-and-forget, so there is no user-visible breakage, data exposure of others' data, or latency hit; the harms are per-tap blocked network requests on iOS prod clients, an unauthenticated log-append endpoint exposed in the production server build, and temporary debug code shipped ungated. Suggested fix is correct: gate reportDiag (or its call sites) behind import.meta.env.DEV and derive scheme/port from the resolved server URL (colyseusClient's httpBase) rather than hardcoding http:2567; also remove or protect /__diag server-side before release since it accepts unauthenticated arbitrary POST bodies appended to disk.

---

### [MEDIUM] The microphone stream cached in permissions is never released; releaseMicStream has zero call sites

- **File:** `client/app/src/lib/permissions.ts` (line ~55) — **Category:** `resource-leak`

cacheMicStream is called from the lobby consent flow and from AudioOverlay/SoundReplication, and the comment promises the stream is 'kept alive' for reuse — but nothing ever calls releaseMicStream: not on room leave (cleanupConnectedRoom/resetToRoleSelect in App.svelte), not on component destroy. After a user grants mic access once and finishes/launches any mic game, the microphone stays open (hardware indicator lit on iOS, battery, privacy) for the remainder of the page session even after they leave the room.

**Evidence:**
```
export function releaseMicStream(): void {
  if (_cachedMicStream) {
    _cachedMicStream.getTracks().forEach((t) => t.stop());
    _cachedMicStream = null;
  }
}  // grep: no callers outside this file
```

**Suggested fix:** Call releaseMicStream() from App.svelte's cleanupConnectedRoom() (or when phase leaves in_round of a mic game), so mic access is scoped to room membership.
**Verifier notes:** Claim is accurate. Suggested fix is sound: call releaseMicStream() from App.svelte's cleanupConnectedRoom() (client/app/src/App.svelte:176) — but note the cached stream is acquired at lobby consent, not when a mic game starts, so releasing on room leave means the lobby may re-prompt if the user rejoins; an alternative is releasing on explicit "leave room"/resetToPlayerLanding only, keeping it during auto-rejoin. Not a security compromise (no recording occurs while idle), so medium (privacy/resource leak with user-visible indicator) rather than high.

---

### [MEDIUM] Server Deployment replicas reset to 1 every reconcile while HPA is managing them (proxy multi-replica mode fights the autoscaler)

- **File:** `operator/internal/controller/server.go` — **Category:** `correctness`
- **Severity corrected by verifier:** high → medium

reconcileServerDeployment always sets Deployment.Spec.Replicas to instance.Spec.Server.Replicas (default 1) on every create-or-update, including when instance specifies autoscaling/server HPA enabled. But reconcileHPA creates an HPA targeting the same Deployment. With spec.replicas hard-set to 1 and the operator calling update on every reconcile, each reconcile resets the Deployment's replica count back to 1, fighting the HPA that just scaled it up. Kubernetes HPA docs explicitly say: 'If a Deployment's spec.replicas is set and also managed by an HPA, do not set spec.replicas in the manifest' — the operator violates this. Result: pods flap between 1 and N, rooms get killed mid-game when reconcile wins, autoscaling effectively broken.

**Evidence:**
```
dep := &appsv1.Deployment{...}
mutate := func() error {
    ...
    replicas := int32(1)
    if instance.Spec.Server.Replicas != nil { replicas = *instance.Spec.Server.Replicas }
    dep.Spec.Replicas = &replicas
    ...
}
```

**Suggested fix:** In the mutate fn, only set dep.Spec.Replicas on creation (when dep.ResourceVersion == "") or when autoscaling is disabled; when server.autoscaling.enabled is true, leave Spec.Replicas untouched after creation.
**Verifier notes:** Evidence quoted is stale: server.go:51-55 already omits replicas when autoscaling is enabled. But that does not fix the fight — the mutate function wholesale-replaces deploy.Spec, so CreateOrUpdate PUTs the Deployment with spec.replicas omitted, and the apiserver's SetDefaults_Deployment stamps it to 1 on update, resetting any HPA-managed count. The unit test at gammainstance_controller_test.go:722 uses a fake client with no defaulting, so it gives false confidence. Real fix: on update, preserve the fetched object's Spec.Replicas when autoscaling is enabled (deploy.Spec.Replicas = existing.Spec.Replicas before overwriting the rest of the spec), or use a patch that excludes replicas. Only affects instances with spec.autoscaling.enabled=true AND the gamma.io/colyseus-proxy annotation (otherwise capServerReplicas pins everything to 1, including HPA min/max).

---

### [MEDIUM] Metrics label cardinality: roomCode label unbounded

- **File:** `server/src/rooms/GammaRoom.ts` — **Category:** `bugs`

GammaRoom telemetry GammaRoom.playerReconnects counter incremented inside allowReconnection success but roomCode label high-cardinality? roomCode per room label into metrics — unbounded label cardinality kills prometheus TSDB over many rooms.

**Evidence:**
```
add(1, { roomCode }) label per room
```

**Suggested fix:** Drop roomCode label or aggregate.
**Verifier notes:** Fix suggestion is correct: drop the roomCode attribute from counters (keep it on spans/logs, e.g. line 1150's span attribute is fine), or add an OTel View with attribute filtering. Also apply to roomsCreated, viewScreensJoined, gamesStarted, gamesCompleted which share the pattern.

---

### [MEDIUM] Release builds send node_modules to docker context; VERSION not injected

- **File:** `.github/workflows/release.yml` — **Category:** `bugs`
- **Severity corrected by verifier:** low → medium

release.yml docker build context is repo root but Dockerfile path server/Dockerfile; .dockerignore missing → node_modules sent to builder each time (build slow, cache-busting); also build-args VERSION not plumbed into server bundle (version.ts stays dev).

**Evidence:**
```
context: . without .dockerignore
```

**Suggested fix:** Add .dockerignore; pass VERSION build-arg.
**Verifier notes:** Half the claim is stale/fabricated: a root .dockerignore exists (679 bytes) and excludes node_modules/, **/node_modules/, .git/, e2e-server.log, etc. — its header comment explicitly documents fixing the build-context bloat the claim asserts, and it applies to the release.yml builds that use context: . The other half is real: release.yml build-push-images passes no build-args, server/Dockerfile has no ARG VERSION, and server/src/version.ts bakes SERVER_VERSION from server/package.json, which is pinned at 0.1.0 while release tags are at v0.4.0 — the npm pkg set in create-release only affects the tarball asset, not the images. Correct fix: pass the computed version into the docker build (build-args VERSION=... and ARG VERSION; or run npm pkg set version before the Docker build / commit the bump as part of the tag job). Not high/critical because the failure mode is an incorrect version string reported to clients rather than a broken build; but it does silently defeat the app↔server version handshake's purpose.

---

### [LOW] News-broadcast and audio-overlay derive round/session RNG from Date.now() instead of seeded room-code RNGs

- **File:** `server/src/games/registry-45-news-broadcast/index.ts` (line ~157) — **Category:** `bad-implementation`

registry-45-news-broadcast uses const roundSeed = Date.now() to seed headline assignment order, fallback headline picks, and the TV presentation order (createPresentationOrder(playerIds, roundSeed + 2), line 182), so none of those are reproducible per room code. registry-26-audio-overlay does the same in _createSessionRng (line 1406): `${this.room.roomId}:${round}:${Date.now()}:${playerIds...}`, making category-chooser pick, GIF derangement, and recording order non-reproducible. Both games otherwise hand-roll or use seededRng; the convention everywhere else is seededRng(stringSeed(`${roomCode}:${round}:...`)) which supports replay/testing. Not user-breaking but defeats deterministic debugging of who was assigned what.

**Evidence:**
```
const roundSeed = Date.now();
const voices = await this._resolveVoices();
const roundId = `round-${round}`;
...
presentationOrder: createPresentationOrder(playerIds, roundSeed + 2),
```

**Suggested fix:** Seed from the room code: stringSeed(`${this.room.state.roomCode}:${round}`) in news-broadcast; drop the Date.now() component from audio-overlay's seedSource so the FNV hash is a pure function of room id + round + roster.
**Verifier notes:** Evidence is accurate as quoted. Suggested fix is sound; for news-broadcast use stringSeed(`${this.room.state.roomCode}:${round}:news`) so distinct offsets (+2/+11/+21/+31) still separate the draws, and for audio-overlay drop the Date.now() component from _createSessionRng's seedSource. One nuance: making outcomes room-code-derived also makes them player-predictable in principle (room code is known to all participants), but that tradeoff is already accepted by every other seeded game in the repo, so it is not a reason to keep Date.now().

---

### [LOW] Paint-match pushes timers into BaseGame's private _timers array via an unchecked cast, which breaks silently if the parent field is renamed or refactored

- **File:** `server/src/games/registry-40-paint-match/index.ts` (line ~400) — **Category:** `bad-implementation`

_registerTimer reaches into the parent's private field: (this as unknown as { _timers: ... })._timers.push(timer). Because _timers is TypeScript-private only, this works at runtime today, but any rename/refactor of BaseGame's timer storage makes this throw TypeError at registration time — inside _waitForSubmissionsOrTimeout — or, worse with a non-array replacement, silently skip cleanup so timers leak past teardown. Every other game tracks its own _extraTimeouts list instead.

**Evidence:**
```
private _registerTimer(timer: ReturnType<typeof setTimeout>): void {
  // Access the parent's private _timers array
  (this as unknown as { _timers: ReturnType<typeof setTimeout>[] })._timers.push(timer);
}
```

**Suggested fix:** Track the timer in a game-owned _extraTimeouts array cleared in teardown() (the pattern used by every other registry game), or expose a protected registerTimer/clearableDelay API on BaseGame.
**Verifier notes:** Evidence and failure analysis are accurate, but severity should be low, not implied medium/high: no current-day defect exists; the timer functions and is cleaned up by BaseGame.teardown(). Also the claim's "silently skip cleanup so timers leak past teardown" scenario is wrong — a rename makes `.push` throw a TypeError immediately at round start, a loud failure, not a silent leak. The suggested fix is valid; note BaseGame already exposes a protected `delay(ms)` that registers timers (line 495), though paint-match's combined setInterval+setTimeout pattern would still need a small owned-timer list or a generalized protected helper. Adjacent but distinct real issue for a future audit: `_waitForSubmissionsOrTimeout`'s 200ms `check` interval is never registered anywhere — if teardown clears only the timeout, the timeout callback (which calls `clearInterval(check)`) never fires, so the interval keeps running until `this.roundData` becomes null.

---

### [LOW] Reconnect WS diagnostic hook installs only on the first room's socket; after any reconnect it silently measures the dead socket

- **File:** `client/app/src/lib/roomConnector.ts` (line ~242) — **Category:** `bad-implementation`

The __gammaWsDiag hook is guarded by a global _installed flag, so on the reconnect/new-room path the fresh Room's new WebSocket is never wrapped — ws14/ws15 counts then reflect the old, dead socket and freeze. Since the entire overlay exists to observe whether patch frames arrive (including through reconnects, the GSA scenario), it goes blind at exactly the moment it matters, and App.svelte's overlay will misleadingly show flat ws15 forever.

**Evidence:**
```
if (!diag._installed) {
  diag._installed = true;
  const orig = ws.onmessage as ((ev: MessageEvent) => void) | null;
  ws.onmessage = (ev: MessageEvent) => { ... };
```

**Suggested fix:** Key the install guard to the WebSocket instance (store the hooked ws and re-hook when wireRoom hands a new one), restoring the old handler on the previous socket.
**Verifier notes:** Claim's mechanics are fully accurate, but impact framing overstates severity: this is a DEV-only debug overlay (import.meta.env?.DEV gate at roomConnector.ts:224; dev-only diagTimer in App.svelte:447-449), so the consequence is a misleading developer diagnostic, not user-visible breakage. Fix suggestion is correct: store the hooked WebSocket instance and re-hook when wireRoom receives a new one, restoring the prior socket's onmessage handler.

---

### [LOW] errorReturnTimer is never cleared in onDestroy, so it can fire cleanup logic on a torn-down component

- **File:** `client/app/src/App.svelte` (line ~538) — **Category:** `resource-leak`

The C14 auto-return setTimeout errorReturnTimer is re-armed by the reactive error block but onDestroy only clears diagTimer. If the root component is destroyed within 4s of an error (HMR app.$destroy in main.ts, or a full teardown), the timer still fires resetToRoleSelect() -> cleanupConnectedRoom() on a destroyed instance, redundantly calling room?.leave(), clearSession().toUpperCase etc. Benign in practice but it is a live timer referencing destroyed-component closures.

**Evidence:**
```
$: if (error) {
  clearTimeout(errorReturnTimer);
  errorReturnTimer = setTimeout(() => { if (error) resetToRoleSelect(); }, 4000);
}
```

**Suggested fix:** clearTimeout(errorReturnTimer) in onDestroy.
**Verifier notes:** Fix suggestion is correct: add `clearTimeout(errorReturnTimer)` in the onDestroy at client/app/src/App.svelte:479. Note typing: errorReturnTimer is `ReturnType<typeof setTimeout> | undefined` at line 126 while clearTimeout is already used on it in the reactive block, so the symmetric cleanup is straightforward.

---

### [LOW] isMotionPermissionGrantedThisSession dereferences the DeviceMotionEvent global without a guard, throwing ReferenceError in non-DOM environments

- **File:** `client/app/src/lib/permissions.ts` (line ~122) — **Category:** `gap`

Unlike isSecurePermissionContext (which guards typeof window) in the same file, isMotionPermissionGrantedThisSession reads `DeviceMotionEvent` bare. In any non-browser context (SSR, node-based unit tests importing lib code without jsdom) this throws ReferenceError instead of returning a value. Low impact because current callers are browser-only, but it is an inconsistent, unguarded global access in a module that otherwise defends against it.

**Evidence:**
```
const motion = DeviceMotionEvent as unknown as {
  requestPermission?: () => Promise<string>;
};
return typeof motion.requestPermission !== "function";
```

**Suggested fix:** Guard with `typeof DeviceMotionEvent === 'undefined'` and return true (implicitly granted) in that case.

---

### [LOW] loadGameComponent re-runs on every server state patch (~20 Hz), reloading and reassigning the game component continuously

- **File:** `client/app/src/screens/player/GameScreen.svelte` (line ~31) — **Category:** `bad-implementation`
- **Severity corrected by verifier:** medium → low

`$: void loadGameComponent(state.selectedGame)` — Svelte's dependency analysis registers `state` (not just `state.selectedGame`) as the dependency, and App.svelte's handleRoomState reassigns `state = s` on every onStateChange (games patch at 20 Hz). So during in_round this fires ~20 times/sec: each call re-invokes `loader()` (cached dynamic import, but still a new promise + await microtask per patch) and does `ActiveComponent = component`, invalidating the variable feeding `<svelte:component this={ActiveComponent}>` every patch. Two real failure modes: (1) if a transient import failure occurs mid-game, the catch sets ActiveComponent = null and the mounted game UI is destroyed and replaced by the DGC fallback UI until the next patch reloads it — visible flicker/loss of in-component local state; (2) the churn also defeats the race guard's intent, since 20 in-flight loads at once rely on `gameId === state.selectedGame` being stable across arbitrary interleavings.

**Evidence:**
```
  $: void loadGameComponent(state.selectedGame);

  /** Dynamically load the active game's component; guard against the game
   * changing while an older import is still in flight. */
  async function loadGameComponent(gameId: string) {
```

**Suggested fix:** Track the last requested game id in a plain variable and skip when unchanged (let lastLoadedId; if (gameId === lastLoadedId) return; lastLoadedId = gameId), or gate on hasComponent && !ActiveComponent.
**Verifier notes:** The re-run-per-patch mechanism is real, but the described flicker/state-loss and broken-race-guard scenarios do not occur (module-map caching and strict constructor comparison in svelte:component preclude them). Real finding reduces to per-patch wasted async work; the suggested fix (skip when gameId unchanged) is apt. See /Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/screens/player/GameScreen.svelte lines 31-51 and /Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/App.svelte line 229.

---

### [LOW] TV round-end screen always says 'Next round starting soon...' after the final round

- **File:** `client/app/src/screens/viewer/RoundEndScreen.svelte` (line ~30) — **Category:** `correctness`
- **Severity corrected by verifier:** medium → low

The player RoundEndScreen computes isLastRound (`!state.isPracticeRound && state.currentRound >= state.gameConfig.roundCount`) and shows 'That's the last round — game over!', but the viewer version has no equivalent check: after the last round the TV tells the whole room to expect another round while the server is actually about to enter game_over. Every session ends with the shared screen giving wrong information at exactly the payoff moment.

**Evidence:**
```
  <p class="text-app-muted animate-pulse">Next round starting soon...</p>
```

**Suggested fix:** Add the same isLastRound derivation the player screen uses and render a 'Final scores coming up…' (or similar) message when currentRound >= state.gameConfig.roundCount and !state.isPracticeRound.
**Verifier notes:** Claim is accurate as described, but severity should be low rather than high: the incorrect "Next round starting soon..." string appears only during the final round's 4-second round_end window (BaseGame._runConfiguredRound setPhase("round_end") + delay(4000)), after which the viewer transitions through ViewerScoreboard (6s) to ViewerGameOver with correct final standings. The suggested fix is sound — add the same isLastRound derivation (!state.isPracticeRound && state.currentRound >= state.gameConfig.roundCount) used by the player screen and swap the message.

---

### [LOW] Tilt input loop keeps sending game_input after the player is eliminated

- **File:** `client/app/src/screens/player/GameScreen.svelte` (line ~207) — **Category:** `correctness`

The 50ms send loop only suppresses movement for the joystick (the joystick UI isn't rendered when eliminated, so joystickActive stays false), but in tilt mode it keeps broadcasting `game_input` for an eliminated player for the whole round — the deviceorientation listener is never stopped on elimination. Depending on the game's input validation this is either wasted 20 Hz traffic per eliminated phone for the rest of the round, or (if a game doesn't guard eliminated players server-side) eliminated players moving on the TV. There is no `if (me?.isEliminated) stopTilt()` reactive or check.

**Evidence:**
```
      } else if (controlMode === "tilt") {
        if (Math.abs(tiltDx) > 0.05 || Math.abs(tiltDy) > 0.05) {
          room.send("game_input", { action: "move", dx: tiltDx, dy: tiltDy });
        }
      }
```

**Suggested fix:** Add `$: if (me?.isEliminated && tiltEnabled) stopTilt();` and/or skip the tilt send when me?.isEliminated.
**Verifier notes:** The suggested fix is correct and appropriate: add `$: if (me?.isEliminated && tiltEnabled) { stopTilt(); controlMode = "joystick"; }` (or skip the send when me?.isEliminated). Note the claim's conditional escape hatch is unnecessary — the only game using this fallback UI already guards eliminated players server-side, so it is purely wasted traffic and an unstopped sensor listener. Also worth noting: sendInterval/deviceorientation are properly cleared on destroy, so this is not a cross-lifecycle leak.

---

### [LOW] Secret rotation without pod-template checksum — pods keep stale credentials after rotation

- **File:** `operator/internal/controller/object_store_auth.go` — **Category:** `security`
- **Severity corrected by verifier:** medium → low

Object store auth credentials (access key/secret) are generated and stored in a Secret, but reconcileObjectStoreAuth passes them to the server Deployment as plain envFrom secretRef AND injects them into the TTS worker Deployment too — broader exposure than needed; also the secret keys are regenerated (rotate) whenever the secret annotation/hash drifts, but the running pods aren't restarted (no rollout trigger), so pods keep OLD creds while object store got NEW creds → 403s until manual restart.

**Evidence:**
```
hash annotation on deployment template? missing — only on the secret itself
```

**Suggested fix:** Add checksum/sha256 annotation of the secret data to the pod template spec so changes trigger rollout.
**Verifier notes:** Corrections: creds are injected via env valueFrom.secretKeyRef, not "plain envFrom"; there is no drift-based automatic rotation (fabricated) — keys are generated once and only manual Secret deletion regenerates. Remaining true issue: deleting the Secret to rotate does not roll pods, so stale in-memory creds persist and a partial restart can desync server vs clients. Add a sha256-of-secret-data annotation on the SeaweedFS/TTS/server pod templates, or document an explicit rollout step on rotation. Also note TTS worker's access to the creds is functionally required (MINIO_* bucket writes), not excessive.

---

### [LOW] RBAC manifests drifted from kubebuilder markers — helm deploys get a narrower role than marker-generated deploys

- **File:** `operator/internal/controller/gammainstance_controller.go` — **Category:** `security`
- **Severity corrected by verifier:** medium → low

rbac markers in gammainstance_controller.go (+kubebuilder:rbac comments) grant the operator more than helm clusterrole.yaml provides — generated rbac role (config/rbac/role.yaml from markers) includes secrets get/list/watch create update delete cluster-wide, but helm chart's clusterrole.yaml is hand-written and narrower. Deployments using HELM get a different, narrower role than kustomize/default deploys, causing latent Forbidden errors that the tests (envtest) don't catch because envtest runs with cluster-admin-ish default? Report: the two RBAC sources have drifted and neither CI check exists.

**Evidence:**
```
+kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch;delete
```

**Suggested fix:** Generate helm clusterrole.yaml from controller-gen rbac:roleName output in CI and diff, or delete the hand-written one.
**Verifier notes:** Fix suggestion stands (generate rbac from markers in CI and diff against the Helm clusterroles, or align markers with the M10 split: add markers for rbac.authorization.k8s.io/rolebindings, coordination.k8s.io/leases, and namespaces read so marker-derived roles are at least functional). Note: standard controller-gen cannot express the Helm chart's read-cluster-wide/write-namespaced split; a diff would need to account for that intentionally.

---

### [LOW] E2E orphan server processes after timeouts

- **File:** `e2e/globalSetup.ts` — **Category:** `gaps`

e2e/globalSetup.ts starts server+client but globalTeardown doesn't kill spawned child on test timeout → orphan node processes accumulate locally.

**Evidence:**
```
teardown lacks child.kill('SIGKILL') fallback
```

**Suggested fix:** Track pid and force-kill in teardown.
**Verifier notes:** Teardown already kills whole process groups via negative-pid SIGTERM (detached:true in setup), covering npm-wrapper grandchildren. Only a SIGKILL escalation after grace timeout is missing; optional hardening, e.g. retry with process.kill(-pid, "SIGKILL") after ~2s if ports still bound.

---

### [LOW] sendFullState unconditional per patch tick for GSA clients — lobby churn causes full-state spam

- **File:** `server/src/rooms/GammaRoom.ts` — **Category:** `bugs`
- **Severity corrected by verifier:** medium → low

GammaRoom broadcast patch filter: sendFullState invoked for GSA clients on EVERY broadcastPatch with changes, but no guard when state.phase === 'lobby' and no material change → full-state spam in lobby chatter (player joins/leaves), wasted bandwidth on iOS GSA.

**Evidence:**
```
if (hasChanges && gsaClientIds.size>0) { ...sendFullState }
```

**Suggested fix:** Coalesce: only resend full state if >N ms since last resend per client.
**Verifier notes:** Downgrade from implied bug severity to low. The lobby-scoped "full-state spam" failure does not occur meaningfully (hasChanges gate + no per-tick lobby state mutation + customize_player throttle). The uncoalesced resend is real and an opt-in, documented workaround; the suggested per-client min-interval resend in broadcastPatch (e.g., track lastFullStateAt per sessionId in gsaClientIds) is a reasonable bandwidth optimization for gameplay phases, but no correctness issue exists.

---

## Additional Leads (completeness pass — NOT adversarially verified)

These came from the final completeness critic and did not go through a refutation pass. Treat as leads to check, not confirmed bugs.

### [HIGH] iOS release builds cannot connect to any server: ios-build never sets VITE_SERVER_URL, and this branch deleted the runtime override

- **File:** `Makefile` — **Category:** `mobile-release`

The only documented iOS release path — `make ios-build` (mobile-release.yml:11 explicitly says 'iOS is NOT built here ... built locally on the Mac (`make ios-build`)') — builds the Svelte bundle with only `VITE_MOBILE_BUILD=1` and never sets `VITE_SERVER_URL`, unlike the Android path (`.github/workflows/mobile-release.yml:61` sets `VITE_SERVER_URL: wss://gammagames.xyz`). In the built app: `__SERVER_URL__` is undefined (vite.config.ts:167-169 injects it only when VITE_SERVER_URL is set), `window.__GAMMA_CONFIG__` in the bundled `mobile/ios/App/App/public/config.js` is just `window.__GAMMA_CONFIG__ = window.__GAMMA_CONFIG__ || {};` (no serverUrl), and this branch deleted the last fallback — the stored-override phase in client/shared/colyseusClient.ts (HEAD had Phase A reading @capacitor/preferences/localStorage plus ServerSettingsScreen.svelte to set it; both removed in this diff, and the new comment states 'There is no user-configurable override'). So resolveServerUrl() falls to the auto-derive branch: in the iOS WebView the origin is `capacitor://localhost`, so it returns `ws://localhost/ws` — the phone tries to connect to itself. The old HEAD header even warned: 'auto-derive ... web only; a WebView origin like capacitor://localhost would otherwise resolve to the phone itself.' capacitor.config.ts:7-8 still claims the app connects to 'wss://gammagames.xyz by default, configurable in the Server settings screen' — both halves are now false for the documented iOS release path. A TestFlight .ipa produced exactly per the docs boots completely unable to join or create rooms, with no in-app recovery.

```
Makefile:139-141 — `# VITE_MOBILE_BUILD (§8.8): phone build... VITE_MOBILE_BUILD=1 npm run build --workspace=client/app` (no VITE_SERVER_URL). client/shared/colyseusClient.ts:97 — `return \`${protocol}://${window.location.hostname}${originPort}/ws\``; line 126-127 — 'Resolve the server URL once (cached). There is no user-configurable override'. .github/workflows/mobile-release.yml:11 — 'iOS is NOT built here ... built locally on the Mac (`make ios-build`)'. git status: ` D client/app/src/screens/ServerSettingsScreen.svelte`; HEAD version of colyseusClient.ts lines 27-31 imported @capacitor/preferences with SERVER_URL_STORAGE_KEY 'gamma-server-url' — gone in working tree. mobile/ios/App/App/public/config.js:1 — `window.__GAMMA_CONFIG__ = window.__GAMMA_CONFIG__ || {};`
```

**Suggested fix:** Set VITE_SERVER_URL=wss://gammagames.xyz in the ios-build recipe (`VITE_MOBILE_BUILD=1 VITE_SERVER_URL=wss://gammagames.xyz npm run build --workspace=client/app`), and/or restore a guard in resolveServerUrl: if Capacitor.isNativePlatform() and the derived origin is a WebView (capacitor:// / https://localhost), fall back to the production default instead of ws://localhost/ws. Also fix the stale capacitor.config.ts comment (the Server settings screen no longer exists).

---

### [HIGH] Audio Overlay discards the client-sent mimeType and hardcodes 'audio/webm' for every stored/payloaded clip — iOS clips are audio/mp4

- **File:** `server/src/games/registry-26-audio-overlay/index.ts` — **Category:** `audio-recording`

iOS WKWebView records exclusively audio/mp4 (client/app/src/lib/recorder.ts: 'iOS WKWebView only supports `audio/mp4`; desktop browsers support `audio/webm`'). The Audio Overlay phone client deliberately tells the server which container it used: `room.send('game_input', { action: 'submit_recording', audioBase64, ..., mimeType: pickRecorderMimeType() })` with the comment '§8.1: tell the server which container we recorded so it can pick a parser (webm vs mp4) instead of assuming WebM' (client/app/src/games/player/AudioOverlay.svelte:371-378). The server never reads it: `case 'submit_recording': void this._handleRecordingSubmission(client, input.audioBase64, input.durationSecs);` (lines 674-675) drops the argument, and the object-store offload hardcodes the type: `const stored = await storeAudioOverlayClip(clipBytes, 'audio/webm')` (line 996) even though the store supports audio/mp4 (audioOverlayObjectStore.ts ALLOWED_AUDIO_CONTENT_TYPES includes 'audio/mp4'). Two consequences: (1) stored iOS clips are served from /api/audio-overlay/clips/:clipId with `Content-Type: audio/webm` plus `X-Content-Type-Options: nosniff` while the bytes are mp4; (2) when clips stay inline, the TV plays them via a hardcoded label: `playAudioSource(\`data:audio/webm;base64,${base64}\`)` (client/app/src/games/viewer/AudioOverlayTV.svelte:154). Any UA that trusts the declared container (WebKit — Safari TVs, iOS devices acting as viewer, and strict media pipelines with nosniff) fails or misdecodes iOS-originated clips. The sibling recording game does this correctly — Sound Replication threads mimeType all the way to container parsing (`_extractFrameSizes(audioBytes, attempt.mimeType)`, registry-06 index.ts:627 and `_isWebM`/`_isMP4` sniffers at 747-763) — confirming Audio Overlay is an accidental omission, not a design choice.

```
server/src/games/registry-26-audio-overlay/index.ts:674-675 — `case "submit_recording": void this._handleRecordingSubmission(client, input.audioBase64, input.durationSecs);` (mimeType accepted nowhere; signature at 903-907 takes only audioBase64/durationSecs). line 996 — `const stored = await storeAudioOverlayClip(clipBytes, "audio/webm");`. client/app/src/games/player/AudioOverlay.svelte:377 — `mimeType: pickRecorderMimeType()` with comment 'tell the server which container'. client/app/src/games/viewer/AudioOverlayTV.svelte:154 — `playAudioSource(\`data:audio/webm;base64,${base64}\`)`. client/app/src/lib/recorder.ts:4-5 — 'iOS WKWebView only supports `audio/mp4`'.
```

**Suggested fix:** Accept `input.mimeType` in _handleRecordingSubmission, normalize against ALLOWED_AUDIO_CONTENT_TYPES, thread it into storeAudioOverlayClip and into the playback payloads (audioMimeType field), and have AudioOverlayTV build the data URL with `data:${audioMimeType}` falling back to webm. Mirror the container-sniffing pattern already used in registry-06.

---

### [HIGH] iOS mic privacy string claims 'Recordings are not stored' but every Audio Overlay clip is uploaded to an external R2/S3 bucket with up to 24h retention

- **File:** `mobile/ios/App/App/Info.plist` — **Category:** `privacy-compliance`

NSMicrophoneUsageDescription states: 'Gamma records a short audio clip ... and sends it to the game server so the other players can imitate it. Recordings are not stored.' In fact the server pushes every submitted Audio Overlay recording to an external object store: DEFAULT_BUCKET = 'gamma-audio-overlay-clips' (audioOverlayObjectStore.ts:4), and registry-26 offloads each clip via storeAudioOverlayClip after submission (index.ts:963-1012). Deletion relies on two layers, both weak: the app-side sweep is opt-in and off by default — 'only starts when AUDIO_OVERLAY_SWEEP_ENABLED is truthy (default false)' (audioOverlayObjectStore.ts:410,418) and nothing in helm/, k8s/, or docs sets it (grep finds it only in server/src/index.ts and the util) — with a default TTL of 24h (line 346, `24 * 60 * 60 * 1000`); the 'authoritative guarantee' is an R2 bucket lifecycle rule described only in a code comment, with no infra-as-code in this repo creating it. So in a real deployment with the store enabled, user voice recordings persist in third-party cloud storage for ~24h (or indefinitely if the operator's bucket has no lifecycle rule), directly contradicting the App Store permission string shown to users at record time. This is an App Store review / privacy nutrition-label risk, not just a wording nit.

```
mobile/ios/App/App/Info.plist:28 — 'Recordings are not stored.' server/src/utils/audioOverlayObjectStore.ts:333-335 — 'T14: best-effort scheduled sweep ... crash-orphaned clips; the R2 bucket lifecycle rule (Layer 3) is the authoritative guarantee.' lines 408-411 — 'start the best-effort audio-overlay clip sweep on an interval. Opt-in: only starts when AUDIO_OVERLAY_SWEEP_ENABLED is truthy (default false)'. line 346 — default TTL `24 * 60 * 60 * 1000`. registry-26 index.ts:995-996 — `if (isAudioOverlayObjectStoreEnabled()) { const stored = await storeAudioOverlayClip(clipBytes, "audio/webm"); ...`
```

**Suggested fix:** Either (a) make the disclosure accurate — e.g. 'Clips are kept on the server for up to 24 hours, then automatically deleted' — and declare it in the App Store privacy labels, or (b) make deletion actually match the string: delete clips at round end (deleteAudioOverlayClips already exists and is wired for some paths), enable the sweep by default when the store is configured, and codify the R2 lifecycle rule in helm/k8s/docs rather than a comment-only requirement.

---

## Notable Refuted Claims (70 total)

These were reported by reviewers but rejected by adversarial verification (fabricated/stale evidence or scenario precluded by surrounding code). Kept for transparency.

- **client/app/src/screens/player/LobbyScreen.svelte**: Lobby setup actions call room.send() unguarded: a send on a closed socket throws synchronously after the optimistic UI already advanced, permanently desyncing the wizard from the server — The quoted code is real and current: /Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/screens/player/LobbyScreen.svelte:341 (selectLocation) and the unguarded sendSetup at :337-339 match the evidence exactly, and syncPermissionsToServer (:180-193) does carry a try/catch with the quoted comment
- **client/app/src/screens/player/LobbyScreen.svelte**: Optimistic lobby setup state latches forever: once any host action sets optimisticSetupStep non-null, the wizard never follows server state again — The quoted code is real (LobbyScreen.svelte:275-277), and it is literally true that optimisticSetupStep/LocationMode/ActivityLevel/HasSecondaryDisplay are never set back to null within a mounted instance (only resetSetup reassigns them to non-null values). But the claimed failure scenario is refuted
- **client/app/src/screens/player/LobbyScreen.svelte**: Unguarded room.send() in screen handlers and in a reactive statement — a throw escapes into the Svelte update cycle — The quoted code is accurate (LobbyScreen.svelte:457-460 reactive sendSetup; bare room.send in ready/unready/start/kickPlayer/updateConfig) and the colyseus.js internals check out (Room.js:104-122 and WebSocketTransport.js:13-20 have no readyState guard — browser ws.send throws InvalidStateError only
- **client/app/src/screens/player/LobbyScreen.svelte**: Optimistic lobby setup values are permanently pinned once touched — server can never override them again on that mount — The quoted code is real (LobbyScreen.svelte lines 275-277, 295-303, 398-408), and the mechanical observation — optimistic values never revert to null once set — is true. But it is a documented, deliberate design: the comment at lines 241-254 states the host is authoritative for setup and the server 
- **client/app/src/App.svelte**: errorReturnTimer is never cleared on destroy or manual reset — Evidence quote is accurate (App.svelte lines 536-539), and onDestroy (lines 479-488) indeed omits clearTimeout(errorReturnTimer). However the claimed failure scenario is precluded. There is a single errorReturnTimer variable, and the reactive block `clearTimeout(errorReturnTimer); errorReturnTimer =
- **operator/internal/controller/redis.go**: Flipping spec.redis.enabled=false leaks the Redis data PVCs (and their PVs) until the whole instance is deleted — The claim's quoted evidence is fabricated. gammainstance_controller.go lines 157-173 contain an explicit else branch for the redis.enabled=false path (marked M7/D41) that deletes the StatefulSet, Service, ConfigMap, PDB, and auth Secret via deleteResource. The ownership mechanism in the claim is als
- **operator/internal/controller/gammainstance_controller.go**: Finalizer cleanup aborts on any single resource deletion error — instance stuck in Terminating forever — The claim is largely fabricated. The quoted evidence references a `r.cleanup(...)` function that does not exist; the actual code calls `finalizeInstance` (gammainstance_controller.go lines 74-85, 360-379). The described scenario — cleanup deleting multiple resource types (LoadBalancer services, etc.
- **operator/internal/controller/tts.go**: TTS Service targetPort mismatches container port — Service unreachable — The claimed port mismatch does not exist in the current tree. In /Users/monica/GitHub/JUSTINWMYLES/gamma/operator/internal/controller/tts.go, both the TTS API Service and the Deployment are built from the same variable: `port := instance.Spec.TTS.API.APIPort()`. The Service at lines 40-45 sets `Port
- **operator/internal/controller/networking.go**: Ingress never gets TLS section despite tls.enabled / cert-manager annotation — HTTPS broken — In /Users/monica/GitHub/JUSTINWMYLES/gamma/operator/internal/controller/networking.go reconcileIngress: (1) PathType IS set — pathTypePrefix := networkingv1.PathTypePrefix at line 60 is assigned to every HTTPIngressPath (lines 74, 90, 102, 114). (2) TLS IS configured — lines 131-141: when instance.S
- **server/src/redis_store.go**: Redis job deserialization conflates missing vs corrupt → poison jobs requeue forever — The quoted evidence `except (json.JSONDecodeError, TypeError): return None` does not exist anywhere in the repo (zero JSONDecodeError matches in any .py file), and there is no get_job() in redis_store.py. The actual corruption handling lives in the Lua claim script (tts/worker/redis_store.py lines 2
- **tts/worker/health_server.py**: TTS health endpoint always 200 — liveness probe can't detect dead worker — The quoted evidence `def health(): return {"status": "ok"}` does not exist in tts/worker/health_server.py. The actual /healthz handler (lines 29-53) already performs the exact checks the suggested fix demands: it verifies the health file exists and calls self._redis_store.ping(), returning 503 with 
- **tts/worker/worker.py**: Error-path redis result keys have no TTL — unbounded redis memory growth — The quoted evidence is fabricated. tts/worker/worker.py contains no BLPOP and no `r.set(result_key, json.dumps({"status": "error" ...}))` — a grep for BLPOP/blpop/result_key/RESULT_TTL across the whole tts/ tree returns zero matches (outside __pycache__). The worker claims jobs via a Lua ZRANGEBYSCO
- **tts/worker/audio.py**: ffmpeg failure yields 0-byte audio uploaded as success — The quoted evidence does not exist in the current code. In tts/worker/audio.py, encode_mp3() runs ffmpeg via subprocess.run with check=False, but then explicitly checks `completed.returncode != 0` (line 85) and raises RuntimeError with stderr. It further guards the success-empty case: `if not payloa
- **tts/worker/object_store.py**: Presigned URLs valid 7 days — long-lived public audio links — Read /Users/monica/GitHub/JUSTINWMYLES/gamma/tts/worker/object_store.py in full (75 lines). It uses the minio Python client (import minio.Minio), not boto3, and exposes only ensure_bucket, put_bytes, and delete — no GET URL generation of any kind. The quoted evidence `generate_presigned_url('get_obj
- **tts/worker/voices.py**: Voice name used in filesystem path without allowlist — path traversal — The quoted evidence `path = VOICES_DIR / f"{voice}.pt"` does not exist anywhere in the repo (no VOICES_DIR, no .pt path-from-voice-name construction). The actual tts/worker/voices.py implements a VoiceRegistry that loads voices from a server-controlled manifest file; the only filesystem path built i
- **tts/api-go/main.go**: TTS api-go: token compare not constant-time; no per-request timeout — Both claims are refuted by the actual code. (1) The auth token comparison already uses crypto/subtle: tts/api-go/internal/app/server.go:152 does `if subtle.ConstantTimeCompare(provided, expected) != 1` with the comment "Comparison uses constant time to avoid timing leaks." The quoted evidence `if to
- **server/../.github/workflows/release.yml**: Release workflow installs devDependencies into runtime image — Both parts of the claim are refuted by the actual code. First, the server image is built by /Users/monica/GitHub/JUSTINWMYLES/gamma/server/Dockerfile, whose runtime stage explicitly runs `npm ci --workspace=server --omit=dev --ignore-scripts` (line 39) and sets NODE_ENV=production (line 55). The quo
- **server/src/index.ts**: Server binds port before async config validation completes — Fabricated. No `validateConfig` function exists anywhere in the codebase — grep across server/src returns zero hits. The quoted evidence "app.listen(port); await validateConfig()?" does not appear in server/src/index.ts. Config is read synchronously: `const PORT = Number(process.env.PORT ?? 2567)` a
- **helm/gamma/values.yaml**: Helm chart lacks PDB/topology spread for server pods — The claim cites helm/gamma/values.yaml and helm/gamma-server — neither exists in the repo. The only chart is helm/gamma-operator, whose values.yaml contains no gsa/inappBrowser flag or telemetry opt-out (both invented; telemetry lives in the GammaInstance CRD). The chart installs only the operator, 
- **client/app/public/config.js.template**: config.js.template still ships deleted ServerSettingsScreen feature flag — The claimed evidence is fabricated. repo's only config template is client/app/docker/config.js.template (no file exists at client/app/public/config.js.template) and it reads only: window.__GAMMA_CONFIG__ = { serverUrl: "${GAMMA_SERVER_URL}" }; — there is no features: { serverSettings: true } block. 
- ...and 50 more (see workflow artifacts)
