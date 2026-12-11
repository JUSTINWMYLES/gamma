# Gamma — Bug / Gap Audit & Azure TTS + Cloudflare R2 Migration Plan

**Date:** 2026-06-09 (original) · **Re-audited:** 2026-07-21 (see Part 4) · **Re-audited:** 2026-07-30 (see Part 5)
**Branch audited:** `fix/multi-bug-roundup`
**Fixes applied:** 2026-07-30 (see Part 6 — Remediation Log)
**Scope:** Full repository — Svelte client, Colyseus/Node server, Go k8s operator, Go/Python TTS subsystem, deployment, CI/CD, tests, docs.

> This document has four parts.
> **Part 1** is a thorough catalogue of bugs, gaps, and issues found across every layer, with severity, file references, and suggested fixes.
> **Part 2** is an implementation plan for adding Azure TTS synthesis writing to Cloudflare R2 (S3-compatible) storage, designed to stay on the free tier of both, with a robust file-pruning model (delete-after-use + scheduled sweep + storage-side lifecycle backstop).
> **Part 3** is an implementation plan for the tournament bracket, designed to retire several Part-1 findings (tie handling, byes, bracket RNG) as it lands.
> **Part 4 (2026-07-21)** re-verifies every Part-1 finding against current code and adds ~45 new findings introduced since (incl. two new games and the `PlayerProfileEditor`/`musicManager` rewrites). New IDs continue the Part-1 namespaces (C13+, S25+, T17+, D32+) so they merge. **Start here for the current state** — most Part-1 items are still open.
> **Part 5 (2026-07-30)** is an independent deep audit of `main` @ `29b3e01` with ~40 more findings (C23+, S52+, T30+, D39+, Q15+, H5+), incl. a **🔴 Critical operator bug that breaks every ClusterIP Service reconcile** and a 🔴-class operator example that can never reconcile.

Severity legend: **🔴 Critical** · **🟠 High** · **🟡 Medium** · **🔵 Low** · **⚪ Info/positive**

---

## Part 1 — Bugs, Gaps & Issues

### Table of contents
1. [Client / UI](#1-client--ui)
2. [Server game logic & rooms](#2-server-game-logic--rooms)
3. [TTS subsystem](#3-tts-subsystem)
4. [Deployment & infrastructure](#4-deployment--infrastructure)
5. [Tests, types, build config & hygiene](#5-tests-types-build-config--hygiene)
6. [Cross-cutting themes & prioritized fix list](#6-cross-cutting-themes--prioritized-fix-list)

---

### 1. Client / UI

#### Audio / music
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C1 | 🟠 High | **News Broadcast music never stops during broadcasts.** `NewsBroadcastTV` is rendered without an `on:musictrackchange` forwarder (unlike `AudioOverlayTV`), so the `dispatch("musictrackchange", {trackId: null})` it emits during presentation/voting/results is dropped and the celebration track loops over the actual broadcasts. Matches the user-reported bug. | `client/app/src/screens/viewer/GameScreen.svelte:241-242` (cf. working forwarder at `:264`); dispatch at `NewsBroadcastTV.svelte:445` |
| C2 | 🔵 Low | Viewer music-override reset relies on Svelte reactive scheduling and on the `null` (stop) vs `undefined` (use default) distinction in `musicManager`. Works today but fragile; no test guards the distinction. | `App.svelte:361-369`, `lib/musicManager.ts:70-80` |

#### Permissions / consent
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C3 | 🟡 Medium | **Motion-consent re-prompt.** Mic consent is cached in `localStorage`, but iOS motion permission is tracked only in an in-memory `_motionPermissionGrantedThisSession` flag. A reload or auto-rejoin resets it, re-showing the consent overlay. A player who reconnects directly into an in-progress game has **no path** to (re)grant motion — the consent dialog only lives in the lobby. | `screens/player/LobbyScreen.svelte:316-355`, `lib/permissions.ts:64-91`, `GameScreen.svelte:129` |
| C4 | 🔵 Low | Cached mic stream from the lobby is reused verbatim; if the OS ended the track (call/background on iOS) the game silently re-prompts. Never proactively refreshed. | `games/player/AudioOverlay.svelte:191-194`, `permissions.ts:29-50` |

#### Ranking / trophies (ties) — client side
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C5 | 🟡 Medium | **Podium still distinguishes tied players visually.** Badges/ordinals were made tie-aware, but the podium *bar color* and *label color* are still keyed off the fixed visual slot (gold-center / silver-left / bronze-right). Two players tied for 1st show one gold + one silver while both badges read "🥇 1st". | `screens/viewer/GameOverScreen.svelte:49-87` |
| C6 | 🔵 Low | RoundEnd standings use `#{i+1}` directly — ignores ties entirely, inconsistent with the tie-aware `ScoreboardScreen.displayRank` / `GameOverScreen.rankNumber`. | `screens/viewer/RoundEndScreen.svelte:17-24` |

#### TV layout / overflow
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C7 | 🟡 Medium | **Player lists can overflow the locked TV viewport with full lobbies (up to 20).** The viewer lobby switches to a 2-column grid at ≥13 players but has no `max-height`/clamp; with 20 players plus the `text-8xl` room code and setup chips it can exceed the `h-screen overflow-hidden` root. In-game sidebar lists also render all players unbounded. Users were told no scroll/zoom should be needed. | `screens/viewer/LobbyScreen.svelte:28,31,72-90`; `screens/viewer/GameScreen.svelte:296` |

#### Color match / Paint Match
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C8 | 🟡 Medium | **Neon/saturated greens & cyans are unreachable** — confirmed root cause of the "neon green not achievable" report. The mixer uses subtractive **RYB** primaries; the RYB→RGB cube caps the green channel for yellow+blue blends at ~128, so `rgb(0,255,0)` literally cannot be produced. This is a gamut limitation, not a code defect. **Fix path:** add a green (and ideally cyan) primary, or offer an additive RGB-channel mode; ensure the server target generator only picks in-gamut colors otherwise. | `games/player/PaintMatch.svelte:64-118` + server `registry-40-paint-match/colorUtils.ts` |

#### Memory / lifecycle
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C9 | 🟡 Medium | **Game components never deregister `room.onMessage` handlers on destroy.** The unsubscribe fn returned by `room.onMessage` is discarded everywhere. In a multi-game playlist (no re-join between games), game-unique message types leave stale closures bound to torn-down component state; if the server re-emits one it runs against destroyed state. Only `wireRoom`'s `removeAllListeners` on full room-leave cleans up, which doesn't run between playlist games. | all `games/player/*.svelte` & `games/viewer/*.svelte` (e.g. `AudioOverlay.svelte:636-668`, `NewsBroadcast.svelte:708-741`, `PaintMatch.svelte:152-187`); cleanup at `roomConnector.ts:189-191` |
| C10 | 🔵 Low | ShaveYak pointer listeners on the canvas are never removed and one is an un-removable inline closure — inconsistent with the careful Three.js disposal next to it. | `games/player/ShaveYak.svelte:662-668,695-714` |

#### Cosmetic / a11y / theming
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C11 | 🔵 Low | Leave-room button glyph is bottom-heavy (door + lower arrow in a 0-20 viewBox) — matches the "arrow part is too low, needs centering" report. | `App.svelte:421-424` |
| C12 | 🟡 Medium | **Light-mode fragility is structural.** Several game surfaces are hardcoded dark (`bg-slate-950/90`, `bg-gray-950`); light mode "works" only because `global.css` enumerates `.light .bg-...` overrides. Any shade/opacity not in that list (e.g. `bg-slate-900/85`, inline `style="background:…"`) reintroduces dark-on-dark. This override-list approach is the recurring cause of "light mode is broken" reports. **Fix:** migrate game surfaces to the semantic CSS variables already defined (`--bg-surface`, `--text-primary`, …) so light mode is correct by construction. | `games/player/NewsBroadcast.svelte:756`, `WantedAd.svelte:318`, `PaintMatch.svelte:222`, `global.css` |

#### ⚪ Verified already fixed (do not re-fix)
Complex player-icon save (compact serialization + server sanitize), AudioOverlay mic re-prompt & auto-submit & music-during-gif-selection, News Broadcast "update headline" removal & gif submit button & logo in presentation & winners on TV, Wanted Ad vote-card scroll/centering/icon-size, Scoreboard ties, Medical Story sidebar alignment & music carry-over, and the no-`room.send()`-in-viewer rule (grep clean).

---

### 2. Server game logic & rooms

#### Convention violation — `Math.random()` instead of seeded RNG
`games/AGENTS.md` mandates the seeded `utils/rng.ts`. Violated in 8 games; some affect fairness, not just determinism.

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S1 | 🟠 High | **Odd-One-Out** hidden-role assignment uses `[...players].sort(() => Math.random()-0.5)` — both a convention violation **and a statistically biased shuffle**, so some players are disproportionately "odd". | `registry-20-odd-one-out/index.ts:135` (also prompt pick `:392`) |
| S2 | 🟡 Medium | **Tap-Speed** decides equal-tap winner with `Math.random()<0.5` (unauditable) + random match duration. | `registry-03-tap-speed/index.ts:686,454` |
| S3 | 🟡 Medium | Hot-Potato holder selection. | `registry-07-hot-potato/index.ts:579,588` |
| S4 | 🟡 Medium | Lowball-Marketplace auto-bid/shuffle/item pick. | `registry-25-lowball-marketplace/index.ts:2256,2275,2510` |
| S5 | 🟡 Medium | Sound-Replication shuffle. | `registry-06-sound-replication/index.ts:215` |
| S6 | 🔵 Low | Word-Build done-button assignment. | `registry-27-word-build/index.ts:149` |
| S7 | 🔵 Low | Grid-Tap-Colors tap sequence. | `registry-10-grid-tap-colors/index.ts:524` |
| S8 | 🔵 Low | Paint-Match `randomRGB` target generation. Note: several `*Logic.ts` helpers accept an injectable `rng` but callers pass nothing, falling back to `Math.random`. | `registry-40-paint-match/colorUtils.ts:290-292` |

> Fix pattern: derive a per-round seed (e.g. `roomId + round + sorted playerIds`, as `audio-overlay` already does) and use `seededShuffle`/`seededRng`; wire it through the `*Logic.ts` helpers that already accept an `rng` param.

#### Scoring / tie-ranking
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S9 | 🟠 High | **Paint-Match assigns strict distinct ranks on ties** (`rank = i+1`). This is the canonical "ties produce distinct 1st/2nd trophies" bug from `docs/issues.md`. | `registry-40-paint-match/colorUtils.ts:250-256` |
| S10 | 🟠 High | **Shave-the-Yak** leaderboard shares the same distinct-rank flaw. | `registry-19-shave-the-yak/shavedPercent.ts:241` + `index.ts:312` |
| S11 | 🟡 Medium | **Don't-Get-Caught / Escape-Maze** bracket heat ranking ignores ties; because advancement is `ranked.slice(0, advanceCount)`, iteration order silently decides which tied player advances. | `registry-14-dont-get-caught/index.ts:1100`, `registry-04-escape-maze/index.ts:1164` |
| S12 | 🟡 Medium | **Medical-Story** runner-up points go only to the *first* second-place player (`find(r => r.voteCount < maxVotes)`); other equally-voted runners-up get nothing. | `registry-43-medical-story/medicalStoryLogic.ts:439-445` |
| S13 | 🔵 Low | **Audio-Overlay** winner bonus uses `if (vc > maxVotes)` so on a vote tie a single arbitrary player gets the bonus (Wanted-Ad & News-Broadcast handle this correctly via `=== highest`). | `registry-26-audio-overlay/index.ts:1056-1072` |

> Fix pattern: standard-competition ranking — equal sort-key rows share a rank, the next rank skips by the count of ties; award shared bonuses to all entries matching the top/second count.

#### Timers / leaks / phase races
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S14 | 🟡 Medium | `GammaRoom._schedulePlayerSlotCleanup` uses an **untracked `setTimeout`** (up to `RECONNECT_GRACE_MS`) never cleared on dispose — fires against a torn-down room and keeps the room object alive. | `rooms/GammaRoom.ts:384-386` |
| S15 | 🟡 Medium | **Odd-One-Out** voting `setInterval`(200ms) + `setTimeout`(20s) are local/untracked; teardown only nulls `roundData`. They keep firing against `roundData=null` after teardown. This game has no `_extraTimers` array. | `registry-20-odd-one-out/index.ts:226-236,276-279` |
| S16 | 🔵 Low | Systemic: untracked wait-loop `setInterval`/`setTimeout` in async helpers, not cleared in teardown (self-guarded, bounded impact). | `registry-26-audio-overlay/index.ts:934,945,955,985,1008,1018`; `registry-25-lowball-marketplace/index.ts:2078,2086,2521,2527` |

#### Player-count / lobby gating
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S17 | 🟠 High | **No min/max player enforcement.** `_startGame` checks ready-state + `requiresTV` only — no per-game `minPlayers`/`maxPlayers` (no such field exists on `BaseGame`). A host can start with 1 player; games silently no-op round after round. **No upper bound** on `state.players.size` either, so a lobby can grow unbounded. | `rooms/GammaRoom.ts:730-815` |
| S18 | 🔵 Low | Kick / host migration don't enforce any remaining-player minimum (combined with S17, a room can drop below playable size silently). | `rooms/GammaRoom.ts:512-531` |
| S19 | 🔵 Low | `set_queue` has no length cap — an authed host can push an arbitrarily long array into replicated `gameQueue`. | `rooms/GammaRoom.ts:689-713` |

#### Untrusted payload validation
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S20 | 🟡 Medium | **Client media URLs are not scheme-validated.** News-Broadcast `previewUrl`/`playbackUrl`/`fallbackImageUrl` are only length-trimmed; a crafted submission can store `javascript:`/`data:` URLs rendered on TV/phone → stored-XSS surface. (Audio-overlay correctly restricts to server-vended `allowedGifUrls`.) | `registry-45-news-broadcast/newsBroadcastLogic.ts:256-279` |
| S21 | 🔵 Low | `customize_player` is not phase-gated and `iconBgColor` accepts any ≤20-char string (no hex/preset allowlist), unlike the sanitized `iconDesign`. | `rooms/GammaRoom.ts:450-483` |
| S22 | 🔵 Low | `audioOverlayObjectStore.storeClip` trusts caller bytes/content-type (bounded today by the caller's ~2.8 MB cap, but the store itself enforces nothing). | `utils/audioOverlayObjectStore.ts:200-218` |

#### Reconnect / drop edges
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S23 | 🔵 Low | Fast page-refresh reconnect: while a session is in `pendingReconnects`, same-name joins are rejected (4003) until the Colyseus grace window *fully expires*, producing a confusing reject loop. Name reclaim should cancel the pending Colyseus reconnection instead. | `rooms/GammaRoom.ts:163-209,337` |
| S24 | 🔵 Low | `update_config` validates `gameMode` against a global union regardless of the selected game (e.g. `team` while a non-maze game is selected). | `rooms/GammaRoom.ts:610-621` |

#### ⚪ Verified clean
Seeded `rng.ts` correct; `generateRoomCode` uses `crypto.randomBytes`; no raw-client-across-`await` violations; single `"gamma_room"` type; `activeGameRunId` correctly guards stale game promises; external calls (TTS/Klipy) have `AbortController` timeouts and null-safe handling.

---

### 3. TTS subsystem

#### Bugs / gaps
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| T1 | 🟠 High | **Content-hash dedup is computed but never used.** `ContentHash = sha256(text, voiceID, modelVersion)` is stored on every job but nothing reads it — no `hash→jobID` index, every create allocates a fresh UUID and enqueues a fresh synthesis. Identical scripts / reconnect re-creates trigger duplicate synthesis and duplicate object writes. **Directly relevant to free-tier cost.** | `tts/api-go/internal/app/server.go:201`, `redis_store.go:77-92` |
| T2 | 🟡 Medium | If T1 dedup is added, it's **unsound while sampling is non-deterministic** (`do_sample=True`, no fixed seed). The hash omits sampling params/seed/locale. Enable dedup only with deterministic synthesis. | `tts/worker/settings.py:90-91,98`; `server.go:201` |
| T3 | 🟡 Medium | **`ExpiresAt` fixed at creation, never extended.** Retention is "2h after creation," not "2h after room completion" (design intent). A job created early in a long game can be deleted by the cleanup loop before the reveal phase. Worker `mark_ready` never refreshes the `:expiries` ZSET. | `server.go:205`; worker `redis_store.py:89-123` |
| T4 | 🟡 Medium | **Artifact streaming ignores errors after headers are sent.** `handleGetArtifact` writes `Content-Length` + 200, then `io.Copy` with error ignored — a delete-between-Stat-and-Copy or mid-read failure yields a 200 with a truncated body; the Node client treats it as success and plays corrupt audio. | `server.go:276-280` |
| T5 | 🟠 High | **Cleanup deletes Redis state even when the object delete fails** → orphaned object-store files with no record to ever clean them again (a slow leak toward R2's 10 GB cap). Cleanup is capped at 200/tick on a 10-min interval with no failure metric/retry. | `server.go:332-341,411-418` |
| T6 | 🔵 Low | `DeleteObject` treats NoSuchKey as an error; idempotent cleanup of never-synthesized jobs then "fails". (MinIO returns nil; R2/S3 differ.) | `minio_store.go:72-80` |
| T7 | 🟡 Medium | Lease recovery uses **linear** backoff (`now + retryCount·1s`) while the worker uses **exponential** — two policies for one `RetryCount` field, which both components increment (double-counting). | `server.go:386` vs `worker.py:343-347` |
| T8 | 🟡 Medium | Lease-expiry race: a slow-but-alive worker (CPU starvation) can have its job requeued and re-synthesized by a second worker; mid-generation lease loss isn't checked (only before/after upload). Wasted CPU; concurrent same-key writes (last-writer-wins, tolerable). | `server.go:346-388`; `worker.py:151-168,200,213` |
| T9 | 🟠 High | **All TTS API endpoints are unauthenticated**, including `DELETE /tts/rooms/:roomId/artifacts` (roomIds are short and user-visible → anyone can wipe a room's audio mid-game) and `POST /tts/jobs` (CPU DoS / post-migration Azure quota exhaustion). `/metrics` is public. | `server.go:95-106` |
| T10 | 🟡 Medium | **No request-size / text-length limit** on job creation. Combined with T9 this is a cheap DoS; post-Azure a single huge request can blow the entire F0 monthly free quota. | `server.go:158-219` |
| T11 | 🔵 Low | Path-segment sanitizer allows `.`/`..` (only strips `[^a-zA-Z0-9._-]`), so `roomID=".."` survives and `filepath.Join` collapses it, escaping the `news-broadcast/` prefix and breaking room-scoped deletion. | `server.go:469-489` |
| T12 | 🔵 Low | Encoder-availability failures (missing ffmpeg/lameenc) are mis-classified as **retryable** and burn all retries before `failed_final`. | `tts/worker/audio.py:30-44`; `worker.py:252-255` |
| T13 | 🔵 Low | `runtime.synthesize` mutates shared `self.manifest[...]`/`self.rng` per call — safe under the single-job loop today, latent corruption if synthesis is ever made concurrent. Full waveforms held in memory (no streaming) → RSS spike on very long text. | `runtime/moss_tts_nano/runtime.py:590-598` |
| T14 | 🟡 Medium | **Audio-overlay clip pruning is fragile.** Teardown does `void deleteAudioOverlayClips(...)` (fire-and-forget, only clips that reached `storedClipIds`). A crash between `putObject` and `storedClipIds.add`, or a killed process, orphans clips forever — **there is no backup cleanup loop and no bucket TTL for this bucket** (unlike TTS). | `utils/audioOverlayObjectStore.ts:252-273`; `registry-26-audio-overlay/index.ts:609-623,825-840` |
| T15 | 🔵 Low | Node TTS client can't distinguish "pending" from "disabled/unreachable" — both return `null`. A transient 8s timeout permanently marks a submission `failed_final` with no retry, even though the POST may have succeeded server-side (non-idempotent). | `registry-45-news-broadcast/ttsApiClient.ts:57-65,89-103` |
| T16 | 🔵 Low | `/readyz` does a **write+delete** to the object store on every probe (`EnsureBucket` + `PutFile` + `DeleteObject`). Frequent k8s probes consume R2 Class A write quota purely for health checks. | `minio_store.go:82-99`, `server.go:121` |

> **Migration-readiness summary** for these items is in [Part 2](#part-2--azure-tts--cloudflare-r2-migration-plan). T5, T14, T16 are the pruning/cost items that the R2 plan resolves with a storage-side lifecycle backstop; T1/T2/T9/T10 are the quota-protection items to fix *before* going live on Azure F0.

---

### 4. Deployment & infrastructure

#### Secrets & credentials
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D1 | 🟠 High | **Default object-store creds baked into the operator binary** (`"gamma"`/`"gammalocal"`) used when no `secretRef` is given — and `secretRef` isn't required. A `GammaInstance` with TTS/audio-overlay enabled can deploy with publicly-known credentials. Same defaults in compose & `.env.example`. (Already noted as gap S3 in `docs/security.md`.) | `operator/api/v1alpha1/gammainstance_types.go:644,660` |
| D2 | 🟠 High | **Redis has no authentication.** Generated `redis.conf` never sets `requirepass`; any namespace pod can read/write game state + the TTS queue. | `operator/internal/controller/redis.go:28-34` |
| D3 | 🟡 Medium | TTS API has no auth and is reachable namespace-locally (also T9). | `operator/internal/controller/networking.go:88-99` |

#### Docker
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D4 | 🟠 High | **Server & client images run as root** (no `USER`). Only the TTS worker and operator drop privileges. | `server/Dockerfile`, `client/app/Dockerfile` |
| D5 | 🟡 Medium | Base images not pinned to digests (floating `node:20-alpine`, `nginx:1.25-alpine`, etc.) → non-reproducible builds. | all Dockerfiles, `docker-compose.yml:17,30` |
| D6 | 🔵 Low | `npm install` (not `npm ci`) in image builds → lockfile drift. | `server/Dockerfile:11,28`, `client/app/Dockerfile:23` |
| D7 | 🔵 Low | SeaweedFS console/filer port (9333) exposed via Service and published to host in compose. | `operator/internal/controller/object_store.go:67-72`, `docker-compose.yml:37` |

#### Kubernetes / operator-managed workloads
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D8 | 🟠 High | **No `securityContext` on any managed pod/container** (`runAsNonRoot`, `readOnlyRootFilesystem`, `drop: [ALL]`, etc.). The operator's *own* pod is hardened but the workloads it creates are not — rejected by `restricted` PodSecurity, runs game pods as root. | `server.go:69`, `client.go:49`, `redis.go:66`, `object_store.go:103`, `tts.go:76,137` |
| D9 | 🟡 Medium | **No guaranteed resource limits** on managed pods (defaults to empty; `basic.yaml` sets none) → no QoS, node OOM risk. | `server.go:83`, `client.go:62`, `redis.go:82`, `tts.go:83,146`, `object_store.go:125` |
| D10 | 🟡 Medium | **SeaweedFS probe path likely wrong** — `HTTPGet /` on the S3 port (8333) typically returns 403/404, so the k8s probe fails and crash-loops the store. The whole TTS stack is gated on this deployment being ready. | `operator/internal/controller/object_store.go:129-148` |
| D11 | 🟡 Medium | Operator **hard-fails (marks `Failed`) on transient errors**; the `replicas>1` permanent config error is returned as retriable → requeues forever with backoff instead of stopping. | `gammainstance_controller.go:54-60,196-213` |
| D12 | 🟡 Medium | **Status-update race:** an early `Status().Update("Deploying")` plus a later `updateStatus`/`setFailedStatus` on a now-stale object can conflict; no `RetryOnConflict`/merge-patch. | `gammainstance_controller.go:62-68,184-187,216-234` |
| D13 | 🔵 Low | No finalizer; Redis PVCs from `VolumeClaimTemplates` aren't owner-referenced and are left behind on instance deletion. | `gammainstance_controller.go` |
| D14 | 🔵 Low | `removeCondition` filters a slice in place via `[:0]` aliasing — safe but fragile next to the multi-write status flow. | `gammainstance_controller.go:490-501` |
| D15 | 🔵 Low | Replica-cap logic duplicated in 3 places (`server.go`, `autoscaling.go`, `Reconcile`) with inconsistent behavior (hard-Fail vs silent cap). | `server.go:40-48` vs `gammainstance_controller.go:54` |
| D16 | 🔵 Low | ClusterRole grants `events` but the controller never emits any (no `EventRecorder`); no PDB RBAC. | `helm/.../clusterrole.yaml`, `gammainstance_controller.go:31-38` |
| D17 | 🔵 Low | CRD duplicated in `k8s/crds/` and `helm/.../templates/crds/` (drift risk; templated CRDs re-apply on every upgrade and can fail on immutable-field changes). | both CRD copies |
| D18 | 🔵 Low | Single-replica Redis/SeaweedFS with persistent data and **no PodDisruptionBudget** — a node drain takes them down ungracefully. | `redis.go:45`, `object_store.go:85` |

#### docker-compose ↔ k8s drift
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D19 | 🟡 Medium | **CORS/origin allow-all by default.** When `ALLOWED_ORIGINS` is unset, HTTP CORS defaults to `*` and WS origin validation is disabled. The operator exposes no first-class field for it (only generic `spec.server.env`), and no example sets it → prod defaults to allow-all. | `server/src/index.ts:38-42`, `config.ts:24-28`, `server.go:136-219` |
| D20 | 🔵 Low | preStop drain (`sleep 15`) is shorter than `RECONNECT_GRACE_SECONDS` (up to 60) — sessions exceeding 15s of drain are killed on rolling updates. | `server.go:70,104-110` |
| D21 | 🔵 Low | `.env.example` leaves `TTS_API_URL` empty with confusing guidance → silently-disabled TTS for non-compose runs. | `.env.example:11` |

#### Runtime config & graceful shutdown
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D22 | 🔵 Low | `/config.js` (runtime `serverUrl` injection) has no `Cache-Control: no-store` → a CDN/browser can cache a stale endpoint across redeploys. | `client/app/Dockerfile:43-44`, `docker/40-gamma-runtime-config.sh` |
| D23 | 🔵 Low | Server handles `SIGTERM` but not `SIGINT`; `gracefullyShutdown()` isn't awaited and `process.exit` is never called; two independent SIGTERM handlers (server + telemetry) with no coordination. | `server/src/index.ts:163-165`, `telemetry.ts:98-99` |

#### CI / CD
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D24 | 🟠 High | **Release doesn't depend on CI passing.** `release.yml` triggers on push to main and builds/pushes images + cuts a GitHub release without `needs:` on `ci.yml` — a commit that fails lint/test/e2e still ships `:latest` and a public release. | `.github/workflows/release.yml:113-116` |
| D25 | 🟡 Medium | No container image vulnerability scanning anywhere (no Trivy/Grype/Scout); `npm audit` only for server; no `govulncheck` for the two Go modules. | `.github/workflows/ci.yml`, `release.yml` |
| D26 | 🟡 Medium | Release auto-bumps version + pushes images + tags on **every** main push (defaults to `patch` with no matching prefix), and **force-pushes** tags (`git push --force`) which can clobber existing releases. | `release.yml:79-81,110` |
| D27 | 🟡 Medium | Mutable `:latest` re-tagged every push; operator/helm/examples default image refs to `:latest` with `pullPolicy: IfNotPresent` → nondeterministic running image. | `release.yml:148-164`, `values.yaml:13-14`, `gammainstance_types.go:166,189,213` |
| D28 | 🔵 Low | Operator Docker image is never built in CI (only at release); envtest setup unverified so controller tests may silently skip. | `ci.yml:67-85` |
| D29 | 🔵 Low | All CI jobs use `npm install` not `npm ci` (defeats lockfile determinism + `cache: npm`). | `ci.yml:25,62,162`, `release.yml:211` |

#### Tooling / state
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D30 | 🟡 Medium | **Smoke test targets the wrong room name** — POSTs to `…/gamma` but the room is `gamma_room`, so S03–S05 always fail against a healthy server and S06 passes for the wrong reason. | `scripts/smoke-test.mjs:122,160,184` |
| D31 | 🟡 Medium | Redis is enabled-by-default and labeled as "game state persistence," but Colyseus `RedisDriver`/`RedisPresence` only share room directory + presence, **not in-room game state** (which is pod-local; replicas are capped at 1). Docs/CRD overstate HA durability. | `server.go:142`, `gammainstance_types.go:16` |

#### ⚪ Verified clean
Multi-replica correctly blocked + sticky sessions configured; Redis driver/presence wired only when `STATE_BACKEND=redis` + `REDIS_URL` set; runtime-config injection mechanism itself is correct.

---

### 5. Tests, types, build config & hygiene

#### Tests
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| Q1 | 🟠 High | **Client unit tests never run in CI or by root `test`.** `client/app` has a real vitest suite (`roomConnector.test.ts`) and a `test` script, but root `test` runs only `--workspace=server` and the client CI job only builds. | `package.json`, `ci.yml`, `client/app/src/lib/roomConnector.test.ts` |
| Q2 | 🟡 Medium | `registry-06-sound-replication` has **zero** test coverage (not even in `reconnect-drop-games.test.ts`) — a mic/audio game, the most failure-prone class. | `server/tests/` |
| Q3 | 🟡 Medium | No server-side tests for the News Broadcast TTS client / async flow (submit, poll-until-ready, timeout, captions-only fallback). | `registry-45-news-broadcast/ttsApiClient.ts` |
| Q4 | 🟡 Medium | E2E exercises only one game (registry-14); `fullyParallel:false` + shared live server → serial + slow; no e2e for bracket/voting/TTS/reconnect. | `e2e/game-flow.spec.ts`, `playwright.config.ts` |
| Q5 | 🔵 Low | Flaky-by-design e2e: timing assertion `t1>t2` across a 2s wait, `?? "99"`/`?? "0"` fallbacks that mask missing elements, `.click().catch(()=>{})`, `retries:2` masking intermittency. | `e2e/game-flow.spec.ts` |
| Q6 | ⚪ Info | Strong reconnect/drop + tie coverage **exists but is uncommitted** (see H1). | `server/tests/*reconnect-drop*`, `base-game-wait-tolerance.test.ts` |

#### Types
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| Q7 | 🟠 High | **Role enum mismatch.** Wire protocol uses `"view_screen" | "player"`; `roomConnector.ts` persists `"player" | "viewer"`. No shared `Role` type unifies them, so `"view_screen"` vs `"viewer"` can drift undetected. | `roomConnector.ts:24`, `colyseusClient.ts:150-195`, `GammaRoom.ts:41` |
| Q8 | 🟡 Medium | `static requiresSecondaryDisplay` on `BaseGame` is **dead config** — only `requiresTV` is ever read. Two near-identical concepts, one enforced and one inert. | `BaseGame.ts:99`, `GammaRoom.ts:759` |
| Q9 | 🟡 Medium | `client/shared/types.ts` is a hand-maintained mirror of the Colyseus schema with no compile-time link; registry-14-specific fields (`x/y/isDetected/…`) leak onto the global `PlayerState` and can silently diverge. | `client/shared/types.ts` vs `server/src/schema/*` |
| Q10 | ⚪ Info | Server has zero `any`; client has 6, and `no-explicit-any` is `warn` (never fails CI). | `client/app/src/**` |

#### Build config
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| Q11 | 🟡 Medium | Server `tsconfig` **excludes `tests/`**, so CI's `tsc --noEmit` never type-checks the large test suite. | `server/tsconfig.json:12` |
| Q12 | 🔵 Low | Lint ignores `**/*.test.ts` and doesn't cover `client/shared/**` → tests + `types.ts`/`colyseusClient.ts` are unlinted. | `.eslintrc.json`, `package.json:19` |
| Q13 | 🔵 Low | `e2e/` and `scripts/` are covered by no tsconfig and ignored by eslint → unchecked by any project-level `tsc`. | root `tsconfig.json` |
| Q14 | ⚪ Info | Confirmed compliant: `verbatimModuleSyntax` is correctly **absent** from `client/app/tsconfig.json`; svelte/tailwind/postcss/playwright configs are correct. | `client/app/tsconfig.json` |

#### Hygiene & docs
| # | Sev | Issue | Location |
|---|-----|-------|----------|
| H1 | 🟠 High | **Large uncommitted working tree** includes real, wired-in features — `PlayerProfileEditor.svelte` (imported by `LandingScreen` + `PlayerCustomizer`) and `playerProfilePreview.ts` (imported by `LandingScreen`), plus 4 real test suites and design docs. **Committing the modified files without these untracked ones will break the client build** (missing import). | working tree |
| H2 | 🔵 Low | `.gitignore` has **no Python ignore** (`__pycache__/`, `*.pyc`); the dirs exist on disk and could be accidentally added. (`server/dist/`, `e2e-server.log` (≈276 KB), `test-results/` are local clutter but correctly gitignored — delete locally, no repo change.) | `.gitignore`, `tts/worker/__pycache__` |
| H3 | 🟡 Medium | `docs/architecture.md` is stale — lists **Phaser** (not present anywhere; client is Svelte + Three.js) and conflates `requiresTV`/`requiresSecondaryDisplay`. | `docs/architecture.md` |
| H4 | 🔵 Low | `docs/codebase-audit.md` says "all items fixed," cites the wrong branch (`fix/multi-bug-roundabout`), and is frozen at 2026-05-02 — already drifting from the in-flight reconnect/profile work. | `docs/codebase-audit.md` |

---

### 6. Cross-cutting themes & prioritized fix list

**Recurring root causes**
- **Tie handling** is implemented per-game and inconsistently — extract one shared standard-competition ranking helper (server) and one tie-aware display helper (client), and route every game/screen through them (C5, C6, S9–S13).
- **Light mode** breaks because surfaces use literal Tailwind shades patched by an override-list; switch to semantic CSS variables (C12).
- **Timer/listener lifecycle** — both client (`room.onMessage` unsubscribes) and server (untracked timers) leak across the multi-game/dispose boundary (C9, C10, S14–S16).
- **Free-tier safety for TTS** depends on dedup + quota guards + reliable pruning, none of which are currently complete (T1, T5, T9, T10, T14, T16) — addressed by Part 2.
- **Supply-chain / runtime hardening** — root containers, no securityContext, default creds, unauthenticated services, release-without-CI (D1–D4, D8, D24).

**Suggested order of attack**
1. 🔴/🟠 **Ship-blocking correctness:** H1 (commit the build-breaking untracked features), C1 (news music), S9/S10/S17 (ties + player-count), Q7 (role enum).
2. 🟠 **Security/supply-chain:** T9 + T10 (TTS auth + size cap), D1/D2/D4/D8 (creds, root, securityContext), D24 (gate release on CI).
3. 🟡 **Reliability:** S14/S15 (timers), T3/T5 (TTS retention/orphans), D10/D11/D12 (operator), D30 (smoke test).
4. 🟡 **Quality systems:** Q1/Q11 (client tests + test type-check in CI), C12 (semantic theming), shared tie helpers.
5. 🔵 Everything else as cleanup.

---
---

## Part 2 — Azure TTS + Cloudflare R2 Migration Plan

> **Done differently (2026-12, ADR-010):** instead of putting Azure behind the existing TTS API and worker, the game server now calls Azure *or* Google directly (`server/src/tts/`), keeps clips in memory and can optionally use an R2 bucket. The TTS API, worker and Redis queue were removed. The plan below is kept for its analysis (dedup, character caps, retries), which the new code follows.

**Goal:** replace local MOSS-TTS-Nano synthesis with Azure Cognitive Services TTS, and store artifacts in Cloudflare R2 (S3-compatible) instead of MinIO/SeaweedFS — staying within **both free tiers**, with a pruning model that guarantees storage never accumulates.

### 2.0 Why this is low-risk
The subsystem is already cleanly layered:

```
Node game server ──HTTP──> Go TTS API ──Redis queue──> Python worker ──synthesis
       │                        │                              │
       └── object proxy ────────┴──────── S3 object store ─────┘
```

- The **object store** is accessed only through S3-compatible clients (`minio-go` in Go, `minio` SDK in Python, `minio` npm in Node) with **fully env-driven** endpoint/key/bucket config. R2 *is* S3-compatible, so the connection code is reusable as-is.
- The **synthesis engine** is isolated entirely inside the Python worker's `_synthesize_job` + `runtime/` tree. The Go API, Redis queue, and Node side are engine-agnostic.

So the migration is two contained swaps plus a hardened pruning model.

### 2.1 Free-tier budgets to design against

| Service | Free tier | Implication |
|---|---|---|
| **Cloudflare R2** | 10 GB storage; **Class A** (writes/lists) 1M/mo; **Class B** (reads) 10M/mo; **egress free** | Egress-free is ideal for streaming audio. The binding constraint is **storage (10 GB)** and **Class A writes**. → aggressively prune; minimize PUT/LIST; avoid write-on-healthcheck. |
| **Azure Speech (F0)** | **0.5M characters/month** neural; low concurrency (~20 req/min historically) | The binding constraint is **monthly characters**. → enforce per-request char caps, dedup identical text, and ideally track cumulative monthly usage. |

These budgets directly motivate three things this plan bakes in: **dedup (T1/T2)**, **char/quota guards (T9/T10)**, and a **three-layer pruning model** (below).

### 2.2 Object store → Cloudflare R2

**Config changes (no code logic changes for connection):**

| Component | Env vars to set |
|---|---|
| Go TTS API (`tts/api-go/internal/app/config.go`) | `MINIO_ENDPOINT=<accountid>.r2.cloudflarestorage.com`, `MINIO_USE_SSL=true`, `MINIO_ACCESS_KEY=<R2 token id>`, `MINIO_SECRET_KEY=<R2 token secret>`, `MINIO_BUCKET_NAME=gamma-tts` |
| Python worker (`tts/worker/settings.py`) | same `MINIO_*` set |
| Node (`server/src/utils/audioOverlayObjectStore.ts`) | `AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT/_USE_SSL/_ACCESS_KEY/_SECRET_KEY/_BUCKET` |

**Code changes required:**
1. **Bucket auto-create must become tolerant.** R2 buckets are provisioned out-of-band (dashboard/API) and `MakeBucket` semantics differ. Make `EnsureBucket` (Go `minio_store.go:35-47`), `ensure_bucket` (Python `object_store.py:24-31`), and `ensureBucket` (Node `audioOverlayObjectStore.ts:166-198`) treat "already exists / not supported" as non-fatal, or skip creation and require a pre-provisioned bucket.
2. **Region.** R2 uses region `auto`. `minio-go`'s `NewStaticV4(..., "")` signs as `us-east-1`, which R2 accepts — verify; if signing fails, pass region explicitly. Add `region="auto"` to the Python `Minio(...)` constructor if needed.
3. **Stop writing on healthcheck (T16).** Change `/readyz`'s `Healthcheck` to a read-only `BucketExists`/`HeadBucket`; gate the write-test behind `/readyz?deep=1`. (Saves Class A ops.)
4. **Treat NoSuchKey as success in `DeleteObject` (T6)** — required for idempotent pruning on R2.
5. **(Optional optimization)** Today every playback streams through the Go API + Node (two hops, plus a `Stat` per GET). Because R2 egress is free, you can optionally switch `handleGetArtifact` to return an **R2 presigned GET URL** (or use a public bucket + custom domain) and have the Node client return the URL instead of bytes — halving Class B ops and offloading streaming. Not required for free-tier compliance, but it reduces read-op count and server CPU.

> Note: the same R2 bucket strategy applies to the **audio-overlay clips** bucket (`audioOverlayObjectStore.ts`), which currently has **no** server-side pruning backstop (T14) — the lifecycle rule in §2.4 fixes that.

### 2.3 Synthesis engine → Azure TTS (Python worker only)

The Go API / Redis queue / lease / retry / heartbeat machinery is **reused unchanged**. Only the worker's synthesis call changes.

**Replace** `_synthesize_job` (`tts/worker/worker.py:259-285`):
- Call Azure Speech REST: `POST https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`
  - Header `Ocp-Apim-Subscription-Key: <key>` (or AAD bearer)
  - Header `X-Microsoft-OutputFormat: audio-24khz-48kbitrate-mono-mp3`
  - Body: SSML — `<speak><voice name="en-US-…Neural">…</voice></speak>`
- Azure returns **already-encoded MP3 bytes** → upload directly via `object_store.put_bytes`; **`encode_mp3` (`audio.py`) becomes unnecessary**.
- Derive `durationMs` from the MP3 (e.g. `mutagen`) since there's no raw waveform — this field feeds presentation timing in `index.ts`, so it must be populated.
- **XML-escape user text** before embedding in SSML (new injection surface — SSML injection).

**Voice mapping:** remap `manifest.json` `engineVoiceName` from MOSS names (`Junhao`, …) to Azure neural voices (`en-US-GuyNeural`, `en-US-AriaNeural`, …). The 6 `voice_pack`/voice-cloning placeholder entries have **no standard-Azure equivalent** (Azure Custom Neural Voice is gated/paid) — repoint them to standard voices with SSML styles (`<mstts:express-as style="newscast|cheerful|sad">`) or drop them. Rewrite `resolve_for_job` (`voices.py:72-99`) and the builtin-voice check (`worker.py:99-103,261-264`) against the Azure voice list.

**Delete / slim down:**
- Remove the entire `tts/worker/runtime/**` tree (ONNX, ORT, sentencepiece, text-normalization), warmup (`worker.py:111-113`), and runtime construction.
- `requirements.txt`: drop `onnxruntime`, `sentencepiece`, `soundfile`, `huggingface_hub`, `lameenc`, wetext deps; add `httpx`/`requests` (REST) **or** `azure-cognitiveservices-speech`. REST is recommended (lighter, stateless).
- `Dockerfile`: drop `ffmpeg`, `libgomp1`, `libsndfile1` and the model-download step — the image shrinks dramatically.

**New env vars** (`settings.py`): `AZURE_SPEECH_KEY` (secret), `AZURE_SPEECH_REGION`, `AZURE_SPEECH_ENDPOINT` (optional), `AZURE_TTS_OUTPUT_FORMAT`, `AZURE_TTS_DEFAULT_STYLE`. Retire MOSS-specific vars (`TTS_MODEL_DIR`, `TTS_SAMPLE_MODE`, `TTS_DO_SAMPLE`, `TTS_MAX_NEW_FRAMES`, `TTS_CPU_THREADS`, `TTS_RANDOM_SEED`, `TTS_MP3_BITRATE_KBPS`, …). Repurpose `TTS_MODEL_VERSION`/`hashContent` input (`config.go:48`, `server.go:201`) to an **Azure voice/version identifier** so the content hash stays meaningful for dedup.

**Error mapping into the existing retry framework** (`worker.py:343-347`):
- `429` / `5xx` → `RetryableJobError` (respect `Retry-After`).
- `400` (bad SSML) → `FatalJobError`.
- `401/403` (bad key) → fail **readiness**, not per-job (environment-fatal).

**Side benefit:** Azure REST calls are sub-second, far shorter than the 90s lease, so lease-expiry false positives (T8) become rare.

### 2.4 The pruning model (the core of staying free)

Storage must be guaranteed to drain even under crashes, partial failures, and quota pressure. Use **three independent layers** so no single failure leaks files:

**Layer 1 — Delete-after-use (eager, app-driven).**
- When a room ends / game completes, the Node server calls `DELETE /tts/rooms/:roomId/artifacts` (already exists, `server.go:300-319`) and `deleteAudioOverlayClips(...)`. **Make these awaited and logged, not fire-and-forget (T14).**
- Fix `deleteJob` so Redis state is removed **only after** the object delete succeeds, or push failed deletes onto a `pending-object-deletion` set that the sweep retries (T5). Treat NoSuchKey as success (T6).

**Layer 2 — Scheduled sweep (the existing cleanup loop, hardened).**
- Keep `cleanupExpiredJobsLoop` (`server.go:321-344`) but:
  - Set retention from **room completion**, not creation — extend `ExpiresAt` on `mark_ready` or have Node `PATCH` it on room end (T3).
  - Add a failure metric + retry for object deletes (no longer drop the expiries entry when the object delete fails — T5).
  - Add a **second sweep that lists the bucket** and deletes any object whose key has no live Redis job (orphan reaper) — this catches crash-orphans (clip uploaded but never recorded). Run it infrequently (e.g. hourly) to stay within Class A/B list budgets, and scope it to the known key prefixes (`news-broadcast/`, `audio-overlay-clips/`).

**Layer 3 — Storage-side lifecycle (R2 backstop, the safety net).**
- Configure an **R2 bucket lifecycle rule** to expire objects after N hours (e.g. 24h) on **both** the `gamma-tts` and audio-overlay prefixes/buckets. This is the authoritative guarantee: even if Layers 1 & 2 both fail (process killed, network partition, code bug), R2 itself deletes the files. **This is the single most important free-tier safeguard** and the only durable pruning the audio-overlay clips currently have.

**Quota guards (protect Azure F0 + R2 Class A) — do before going live:**
- **Auth all TTS endpoints (T9):** shared-secret/bearer middleware (the Node server is the only legitimate caller); gate destructive routes + `/metrics`; validate roomId ownership on delete.
- **Cap text length per request (T10):** reject oversized `req.Text` with 400 (e.g. a few thousand chars) — one abusive request must not exhaust the 0.5M monthly chars.
- **Enable content-hash dedup (T1) with deterministic synthesis (T2):** add a `{prefix}:hash:{contentHash}` → ready-jobID index; on create, return the existing artifact instead of re-synthesizing. Include voice/format/style in the hash. This is both a cost (fewer Azure chars) and storage (fewer objects) win. Add a client idempotency key so transient timeouts don't create duplicate jobs (T15).
- **Reject `.`/`..` path segments (T11)** so room-scoped deletion can't be escaped (otherwise the sweep can miss orphans).

### 2.5 Migration steps (suggested order)

1. **Provision** R2 bucket(s) + API token; Azure Speech F0 resource + key/region.
2. **Harden first (still on MinIO/MOSS):** add TTS auth (T9), text cap (T10), dedup (T1/T2), fix `deleteJob` ordering + NoSuchKey (T5/T6), retention-from-completion (T3), awaited clip deletes (T14), read-only readiness (T16), path-segment fix (T11). Add tests (Q3).
3. **Swap object store → R2:** set `MINIO_*`/`AUDIO_OVERLAY_*` env, make bucket-create tolerant, add lifecycle rules (Layer 3). Validate with the (fixed) smoke test (D30) and `/readyz`.
4. **Swap engine → Azure:** rewrite `_synthesize_job`, remap voices, trim `requirements.txt`/`Dockerfile`, add `AZURE_*` env + SSML escaping. Keep the Go API/queue untouched.
5. **Add the orphan-reaper sweep (Layer 2)** and dashboards for `gamma_tts_*` metrics + R2 storage usage + Azure char consumption.
6. **Wire operator/compose:** add first-class CRD fields / compose env for the new `AZURE_*` and R2 settings; require `secretRef` (fixes D1) and never ship the `gamma`/`gammalocal` defaults.

### 2.6 Config/env touchpoint reference

| Concern | Go API | Worker | Node |
|---|---|---|---|
| Object endpoint / SSL | `MINIO_ENDPOINT` / `MINIO_USE_SSL` | same | `AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT` / `_USE_SSL` |
| Object keys | `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` | same | `..._ACCESS_KEY` / `..._SECRET_KEY` |
| Bucket | `MINIO_BUCKET_NAME` | same | `..._BUCKET` |
| Redis | `REDIS_URL` / `TTS_REDIS_KEY_PREFIX` | same | — |
| Engine id (hash/metadata) | `TTS_MODEL_VERSION` → Azure voice id | — | — |
| Azure (new) | — | `AZURE_SPEECH_KEY/REGION/ENDPOINT/OUTPUT_FORMAT/DEFAULT_STYLE` | — |
| TTS API base | — | — | `TTS_API_URL` |

**Hardcoded values to revisit:** artifact prefix `"news-broadcast"` (`server.go:471`); audio-overlay extension `.webm` + bucket/prefix defaults (`audioOverlayObjectStore.ts:4-5,163`); the `gamma`/`gammalocal` default credentials across all three components (must not ship). No endpoint hostnames are hardcoded in connection logic — all env-driven.

---
---

## Part 3 — Tournament Bracket Implementation Plan

**Design spec:** `docs/tournament-bracket-design.md` (canonical) — a fixed left/right March-Madness tree for **2-20 players**, everyone active in wave 1, no first-round byes, pure `1v1` after the opening wave except for the three forced `9/10/11` wave-2 heats, synchronous waves, banded runtime (2-8 → ≤3 waves, 9-20 → 4 waves).

This part turns that design into code and folds it into the prioritized work from Part 1.

### 3.0 Why this is also a bug fix
The current `server/src/utils/bracket.ts` is incompatible with the design and is the root of two Part-1 findings:
- **S11** (bracket advancement ignores ties → iteration order silently decides who advances) — `advanceBracket` collects advancers and `seededShuffle`s them into the next round, so placement is non-fixed and tie handling is undefined.
- The builder creates **size-1 byes** (`buildRoundFromPlayers` lines 72-78) — exactly the first-round byes the design forbids.

So adopting this design *replaces* the reshuffle/bye logic rather than adding a parallel system.

### 3.1 Schema changes — `server/src/schema/BracketState.ts`
Extend `Heat` with the fixed-tree metadata the TV and scheduler need (the design's "Recommended Schema Direction"):

```ts
class Heat extends Schema {
  @type("string") id = "";
  @type(["string"]) playerIds = new ArraySchema<string>();
  @type(["string"]) advancingIds = new ArraySchema<string>();
  @type("string") status: "pending" | "in_progress" | "complete" = "pending";
  // NEW — fixed-tree placement
  @type("string") side: "left" | "right" | "center" = "left";
  @type("number") level = 0;            // 0 = opening wave; equals the synchronous wave index
  @type("number") slot = 0;             // position within the side at this level (TV ordering)
  @type("string") nextHeatId = "";      // where this heat's winner(s) flow
  @type("number") nextHeatSlot = 0;     // which entrant index of nextHeat to fill
  @type("number") advancerCount = 1;    // 1, or 2 for 3p→2 heats
}
```
- Keep `BracketRound` but redefine it semantically as **one synchronous wave / one TV column** (not "whatever is pending"). Add `@type("number") waveIndex`.
- Add `@type("number") totalWaves` and `@type("string") championId` to `BracketState`.
- Retain the `Match`/`Heat` alias for backward compat during migration.

### 3.2 Builder rewrite — `server/src/utils/bracket.ts`
Replace `buildBracket`/`advanceBracket`/`buildRoundFromPlayers` with a **precompute-the-whole-tree** builder implementing the *Governing Algorithm* (design §"Governing Algorithm"):

1. `chooseBand(N)` → `{ targetWaves, M }` per the band table.
2. `splitSides(shuffled)` → fixed `left`/`right` with size diff ≤ 1 (left gets the extra). Use `seededShuffle` from `utils/rng.ts` (fixes the Math.random concerns in the bracket-capable games too).
3. `buildSide(players, sideSurvivors)` → choose the gentlest opening heat mix (`x` `1v1`, `g` `3p→2`, `h` `3p→1`) solving `2x+3g+3h = p`, survivors `x+2g+h = s`, preferring `1v1` > `3p→2` > `3p→1`; if one wave can't reach `s` (heavy side of 9/10/11) emit a wave-2 `3p→2`. Return the side's full level list.
4. `linkTree(...)` → set every `nextHeatId`/`nextHeatSlot` so winners flow into fixed downstream slots; build the centered grand final; compute `totalWaves`.
5. Emit all `BracketRound`s (one per wave) up front — `pending` heats for future waves render dimmed on TV.

Replace `advanceBracket` (no more reshuffle) with:
- `resolveHeat(heat, orderedFinishers)` → uses the **shared tie-aware ranking helper** (see 3.4) to pick the top `advancerCount`, writes `advancingIds`, sets `status="complete"`, and **pushes the advancer(s) into the precomputed `nextHeatId`/`nextHeatSlot`**.
- `isWaveComplete(state, waveIndex)` and `advanceWave(state)` → only flips to the next wave when every heat in the current wave is `complete`.

Add a deterministic tiebreak for advancement (design requires "resolve ties deterministically") — e.g. seeded coin-flip keyed on `(heatId, playerIds)` — so S11's "iteration order decides" is eliminated.

### 3.3 Scheduling — wave lifecycle
Add a small reusable helper (in `BaseGame` or a `bracketRunner.ts`) so each bracket-capable game doesn't reimplement it:
1. reveal active wave's heats → optional shared countdown → start all heats in the wave **synchronously** → await all resolved → `advanceWave` → reveal next → … → champion reveal.
2. Use the existing tracked-timer pattern (and **fix S14/S15/S16** while here — register every wave timer so `teardown()` clears them).
3. Estimate duration as `intro + targetWaves·waveBlock + (targetWaves-1)·gap + reveal` (stable because heats in a wave run together).

### 3.4 Shared tie-aware ranking (couples Part 1 → bracket)
Create one `rankWithTies(results, key)` helper (standard-competition ranking) and route through it:
- the bracket's `resolveHeat` advancer selection,
- the tie bugs **S9-S13** (Paint-Match, Shave-the-Yak, Don't-Get-Caught/Escape-Maze, Medical-Story, Audio-Overlay),
- the client display fixes **C5/C6**.

This makes "ties produce shared placement" true everywhere with a single source of truth — the highest-leverage shared fix in the whole report.

### 3.5 Games to wire
Per the design's compatible-game profile (heats resolvable independently within a wave, deterministic ties):
- `registry-03-tap-speed` — classic `1v1` duels; add opening-`3p→2`/`3p→1` support (currently also uses `Math.random` tiebreak, **S2** — fix with seeded RNG here).
- `registry-19-shave-the-yak` — parallel score heats (carries **S10** tie fix).
- `registry-17-fire-match-blow-shake` — parallel score/time heats.
- `registry-04-escape-maze` / `registry-14-dont-get-caught` already run heat-based; migrate them onto the fixed-tree runner and the tie helper (**S11**).

Add `static bracketCapable = true` (and `minPlayers`/`maxPlayers` per **S17**) to these game classes; `GammaRoom._startGame` should refuse to start a bracket game below its minimum.

### 3.6 Client / TV rendering
- **Viewer:** render the fixed `left`/`right`/`center` tree from `room.state.bracket` (Schema-driven, no `room.send` per the viewer rule). Heat cards show entrants, `pending`/`in_progress`/`complete`, advancer(s); `3-player` heats render as one card with three rows (not a fake mini-bracket); later-wave waits render as promoted-finalist slots, not blank boxes; current wave highlighted; future heats dimmed. Reuse the bounded-roster approach from **C7** so a 20-player bracket fits the locked TV viewport.
- **Player (phone):** show "your current heat", "your next possible heat", and a waiting state while the rest of the wave finishes.

### 3.7 Tests
- **Server (new `bracket.test.ts`):** build for every `N` in 2-20 and assert — side sizes differ by ≤1; **no size-1 (bye) heats**; opening waves use `3p→2`/`3p→1` only in the documented bands; `9/10/11` produce exactly one wave-2 `3p→2` and a recorded wait; total waves match the band table (`{2:1,3:2,4:2,5-8:3,9-20:4}`); every player appears in exactly one wave-1 heat; advancer count per heat equals `advancerCount`; winners land in the precomputed `nextHeatId/Slot`; the whole tree resolves to exactly one `championId`. Add a deterministic-tiebreak test (same seed → same advancer).
- **Client:** TV renders left/right/center for representative sizes `5, 8, 12, 20`; current wave highlighted; `3-player` cards and waits render correctly.
- **e2e:** extend Part-1 **Q4** to drive a bracket game (e.g. Tap Speed, 8 players) lobby→waves→champion.

### 3.8 Sequencing within the overall plan
Do this as one slice because the pieces are coupled:
1. Land the **shared tie helper** (3.4) — unblocks S9-S13 + C5/C6 immediately.
2. Schema + builder rewrite (3.1-3.2) with the per-count test matrix (3.7) — also closes **S11** and the bye bug.
3. Wave runner (3.3) — also closes **S14/S15/S16** timer leaks and seeds **S17** min-player gating.
4. Wire the 4-5 bracket games (3.5) — folds in **S2/S10** RNG/tie fixes.
5. TV/phone rendering (3.6) — reuses **C7** roster clamping.

This keeps the bracket work from drifting from the rest of the audit: every bracket step also retires one or more Part-1 findings.

---

## Part 4 — 2026-07-21 Re-audit: verification & new findings

**Re-audit date:** 2026-07-21 · **Branch:** `fix/multi-bug-roundup` (HEAD `bd6d596`)
**Method:** Five parallel deep-dive passes (new games, modified games, TTS, client, infra) re-verified every Part-1 finding against current code and hunted for regressions/issues introduced by the ~12k lines changed since the 2026-06-09 audit (notably the new `registry-11-tier-ranking` and `registry-44-western-standoff` games, the `PlayerProfileEditor`, and large `musicManager`/`roomConnector`/`App.svelte`/Medical-Story rewrites). New findings continue the existing ID namespaces (C#, S#, T#, D#, Q#, H#) so they merge with Part 1.

> **Headline:** Of the Part-1 findings re-checked, **only H1 (uncommitted build-breaking tree) and C11 (leave-room glyph) are fixed**; **C7 and C9 are partially fixed**; **everything else in Part 1 is still open.** The audit's recommended fixes were largely not applied in the ~6 weeks since. Part 3 (tournament bracket + shared tie helper) was **not implemented** — `bracket.ts` still emits size-1 byes and reshuffles advancers with no tie handling, and no shared `rankWithTies` helper exists anywhere. Meanwhile the new games and rewrites introduced ~45 new findings, including one **🔴 Critical room hang**.

### 4.1 Status of Part-1 findings

| Area | Fixed | Partially fixed | Still present |
|------|-------|-----------------|---------------|
| Client (C) | C11 | C7, C9 | C1, C2, C3, C5, C6, C12 |
| Server (S) | — | — | S1–S24 (all re-checked) |
| TTS (T) | — | T2 (default now deterministic), T8 (worker checks lease before upload) | T1, T3–T7, T9–T16 |
| Infra (D) | H1 | — | D1–D31, Q1, Q11 (all re-checked) |

Notable confirmations: `Math.random()` is **still present in every game flagged in S1–S8** and now also in the new `registry-11-tier-ranking` (`tierRankingLogic.ts:59,70`) and `registry-43-medical-story` (`medicalStoryLogic.ts:154,244`). `GammaRoom._schedulePlayerSlotCleanup` still uses an untracked `setTimeout` (S14). `_startGame` still has no min/max-player enforcement (S17). `customize_player` is still unphase-gated with an unsanitized `iconBgColor` (S21). The page-refresh reject-loop is still ~`RECONNECT_GRACE_SECONDS` (default 30s) long (S23). CORS/origin still default to allow-all when `ALLOWED_ORIGINS` is unset (D19). `smoke-test.mjs` still POSTs to `…/gamma` instead of `gamma_room` (D30).

### 4.2 New findings — Client / UI (C13–C22)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C13 | 🟠 High | **Music resumes during the error/connecting overlay.** `MusicManager.onUserInteraction` unconditionally calls `audio.play()` if `audio.src` is set. The error-path reactive branch only calls `music.pause()` and never clears `audio.src`/`currentTrack`. A viewer who is kicked/disconnected then clicks "Back to Start" resumes the stale track audibly before the screen transitions. | `lib/musicManager.ts:138-147`; `App.svelte:366-372, 307-309` |
| C14 | 🔵 Low | Error overlay reads "Returning to start…" but the viewer/host catch paths set `error` directly with no `setTimeout`, so nothing auto-returns — the user must click. Dead/misleading text. | `App.svelte:469-479, 190-193, 258-261` |
| C15 | 🟡 Medium | **`PlayerProfileEditor` reactive block overwrites the user's typed name.** `$: if (!showNameField) { draftName = name; }` has no "last value" guard (unlike the sibling guarded blocks), so toggling `showNameField` from true→false discards the in-flight draft. Latent for current callers (PlayerCustomizer hides the field), real for any future caller that toggles it live. | `components/PlayerProfileEditor.svelte:35-47` |
| C16 | 🟡 Medium | **`MusicManager.onMusicEnded` is dead code that masks a replay bug.** `sync()` sets `audio.loop = config.loop ?? true`; the only `loop:false` track is `discovery_hit`, whose `onMusicEnded` immediately `return`s on `loop===false`. So `onMusicEnded` never replays anything, and adding another `loop:false` track expecting replay will silently no-op. | `lib/musicManager.ts:178, 203-221` |
| C17 | 🔵 Low | Viewer auto-rejoin flashes the manual "Join a Room as Display" form for one frame before "Connecting…" appears. | `App.svelte:330-333, 492-519` |
| C18 | 🟡 Medium | **`MusicManager.sync` `await play()` race** — a second `sync` during a back-to-back phase transition (countdown→in_round→round_end) can `pause()`+swap `src` before the first `play()` resolves, leaving audio paused with a stale track until the next user gesture. Flaky music start. | `lib/musicManager.ts:182-201` |
| C19 | 🔵 Low | `cleanupConnectedRoom` sets `leavingVoluntarily=true` before `room.leave()`, suppressing the "You were kicked" message if the server's 4001 lands in the same window. | `App.svelte:127-143`; `roomConnector.ts:181-187` |
| C20 | 🔵 Low | `createProfilePreviewPlayer` hardcodes every `PlayerState` field — any new required schema field breaks this file at compile time. Maintainability landmine. | `lib/playerProfilePreview.ts:3-25` |
| C21 | 🔵 Low | `WesternStandoffTV` has no `on:musictrackchange` forwarder (same shape as C1). Benign today (it dispatches none) but will hit the C1 bug the moment it wants per-subphase music. | `screens/viewer/GameScreen.svelte:243-244` |
| C22 | 🔵 Low | **`NewsBroadcast.svelte` (player side) still leaks all 26 `room.onMessage` handlers** — the TV was fixed but the player component wasn't; largest single-component leak. Re-registers on each phase remount. | `games/player/NewsBroadcast.svelte:709-734` |

> C9 status detail: of 36 game components, only **3** properly unsubscribe (`WesternStandoff`, `WesternStandoffTV`, `NewsBroadcastTV`). The other 33 still discard the `room.onMessage` return value (bounded by `wireRoom`'s `removeAllListeners()` on full room-leave, but stale across playlist/phase transitions).

### 4.3 New findings — Server game logic (S25–S51)

#### registry-11-tier-ranking (never previously audited)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S25 | 🟡 Medium | RNG convention violation — `selectCategoryChooser`/`pickRandomSuggestion` default to `Math.random`; callers pass no rng. Same family as S1/S5/S8. | `tierRankingLogic.ts:57-62,70-72`; `index.ts:133,261` |
| S26 | 🟠 High | **No server-side length cap on `category`/`entry` strings.** Client `maxlength=60` is the only bound; a raw-WS client can send a multi-MB string that is replicated to every phone/TV and held in state for the round (memory/bandwidth DoS). Same class as S20. | `index.ts:330-386` |
| S27 | 🟠 High | **Reconnection mid-round silently drops the player's `pendingScores`.** No `onPlayerReconnected` override; `pendingScores` is keyed by old sessionId, so `scoreRound`'s `players.get(oldId)` returns undefined and a player who refreshes during results gets 0 despite correct predictions. (Western Standoff does this correctly.) | `index.ts` (no override); cf. `registry-44:294-322` |
| S28 | 🟡 Medium | **Stale `tr_submit_rankings` locks the player out of the next round.** No round token; a delayed round-1 packet arriving in round-2's ranking phase fails the case-sensitive `entries.includes` check, stores an empty vote map, and marks the player submitted → 0 for round 2. | `index.ts:388-413` |
| S29 | 🔵 Low | Phase timeouts not cleared on early resolve (no-op on fire, but accumulate in `_extraTimers`). Same family as S16. | `index.ts:259-311` |
| S30 | 🔵 Low | Votes from players outside `expectedRankingPlayerIds` still count toward consensus (no membership check in `_handleSubmitRankings`). | `index.ts:388-413`; `tierRankingLogic.ts:154-186` |
| S31 | 🔵 Low | Case-sensitive `entries.includes(item)` vs. case-insensitive normalization elsewhere — a casing mismatch silently drops every vote and still marks submitted. | `index.ts:401` |
| S32 | ⚪ Info | No `minPlayers`/`maxPlayers` enforced; `MIN_PLAYERS`/`MAX_PLAYERS` constants exist but are unused. At 20 players the 90s ranking phase is far too short. Same systemic gap as S17. | `tierRankingLogic.ts:256-259` |
| S33 | 🔵 Low | `this.round` not cleared on skip paths; previous round's `RoundData` lingers (safe today via resolve-null guards, latent trap). | `index.ts:125-128,170-173` |

#### registry-44-western-standoff (never previously audited)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S34 | 🔴 Critical | **Player drop mid-bracket hangs the room in an infinite busy-loop.** No `onPlayerDropped` override. When a player who already won a duel lets reconnect grace expire, their stale sessionId stays in the next round's heat. The bracket loop does `if (!player1 \|\| !player2) continue;` **without marking the heat complete**, so `pendingHeats` never shrinks and the `while(true)` re-enters with no `await` between iterations when all remaining heats are stale → synchronous infinite loop pinning a CPU core, room never advances. Even with valid heats remaining, the `INTER_MATCH_DELAY` path still loops forever on the stale heat. | `index.ts:156-223` (loop), `:183-187` (skip), `:218-221` (delay loop) |
| S35 | 🟠 High | **`runRounds` override bypasses BaseGame round tracking and OTEL.** Never calls `super.runRounds()`/`runScoredRound()`/`scoreRound()`, so `_roundsCompleted` stays 0 → `gameProgressGauge` records 0%, `round_end` phase is never entered, and the no-op `runRound`/`scoreRound` are dead code. Structural, not a crash. | `index.ts:118-245, 247-253` |
| S36 | 🟡 Medium | RNG convention violation — `bracketSeed = Date.now()` (non-reproducible, unauditable). Same family as S2/S3/S4. | `index.ts:112` |
| S37 | 🟡 Medium | **Tournament scoring ties the runner-up with semi-finalists** (`MATCH_WIN_POINTS=1` per win), yet `standoff_tournament_complete` names a single `runnerUpId`; the TV shows one runner-up while the leaderboard ties them with others. Same family as S9–S13. | `index.ts:26,207,225-238`; `WesternStandoffTV.svelte:210,324` |
| S38 | 🟡 Medium | **1-player edge: bracket built with a bye "champion" before the `<2` skip.** `onLoad` unconditionally `buildBracket([playerId], seed)` → a phantom champion replicated to clients; the skip path returns before announcing. Fix: gate `buildBracket` on `playerIds.length >= 2`. Same family as S17/S18. | `index.ts:103-116,130-138` |
| S39 | 🔵 Low | Both-disconnect duel picks a (deterministic but) disconnected player as winner who advances and accrues a point. | `index.ts:613-643` |
| S40 | 🔵 Low | Practice duel always picks the first two players by insertion order — no randomization. | `index.ts:324-335` |
| S41 | 🔵 Low | Inconsistent seed between `_fallbackOutcome` (`bracketSeed`) and `_resolveLiveTimeout` (`bracketSeed + hash(matchId)`) for the same "pick a winner" op. | `index.ts:666,725` |
| S42 | ⚪ Info | `extraTimeouts`/`extraIntervals` accumulate dead ids across duels (cleared at teardown; bounded). Same family as S16. | `index.ts:100-101,483-504` |

#### Regressions / new issues in modified games

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S43 | 🟡 Medium | **Hot-Potato voting `setInterval` is untracked** (only the timeout is registered via `_registerTimer`). On teardown `this.round=null`; the interval's `every` checks `this.round?.votes.has(...)` → `undefined` → never self-clears → leaks every 200ms if the players map isn't emptied. | `registry-07-hot-potato/index.ts:464-478` |
| S44 | 🟡 Medium | **Lowball `_waitForAllBidsOrTimeout`/`_waitForConditionOrTimeout` use untracked `setInterval`+`setTimeout`** (not in `_extraTimers`, not `this.delay()`). On teardown `roundData`/`fmRoundData` null → interval condition falsy → never resolves; bounded leak up to `timeoutMs` (182s for FM browse). Same pattern as S15, newly present here. | `registry-25-lowball-marketplace/index.ts:2076-2091,2515-2532` |
| S45 | 🟡 Medium | **Lowball FM winner tie awards the 100-pt bonus to only one player** (strict `>`; first by submission order). Same class as S12/S13. | `registry-25-lowball-marketplace/index.ts:2456-2477` |
| S46 | 🟡 Medium | **Lowball `fm_vote` has no phase gate** — only checks `fmRoundData` non-null, not whether voting started. Out-of-sync votes can resolve the voting wait prematurely. (Medical-Story correctly gates on `votingResolve`.) | `registry-25-lowball-marketplace/index.ts:2413-2426` |
| S47 | 🔵 Low | Medical-Story role-assignment tie-break and "no votes→assign randomly" use `Math.random` (helpers' default), feeding non-deterministic scoring via `getPhaseVoteWeight`. Same family as S1–S8. | `medicalStoryLogic.ts:154,228,232,244`; `index.ts:204,206` |
| S48 | 🔵 Low | Medical-Story `ms_phase_result` sends only `results[0]` as `phaseWinner` while `computePhasePoints` correctly awards all tied first-place players — TV shows one winner, multiple got winning points. | `index.ts:308,319-327` |
| S49 | 🔵 Low | Medical-Story: 0-vote "winners" (all submitters tie at 0 votes) each receive `PHASE_WIN_POINTS` (100) — points inflation the runner-up guard (`voteCount > 0`) doesn't catch. | `medicalStoryLogic.ts:431-437` |
| S50 | 🔵 Low | Western Standoff `liveMonitorInterval` not pushed to `extraIntervals` (only cleared via explicit `_clearLiveMonitor` in teardown); inconsistency vs every other interval in the file. | `registry-44-western-standoff/index.ts:497-505` |

#### Cross-cutting server (GammaRoom)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S51 | 🟡 Medium | **`_startGame` race leaks a game instance.** Phase stays `"lobby"` across the `await loadGame`, and there is no re-check or guard afterward. A double Start (or an `end_game_to_lobby` issued during the loadGame await) can overwrite `this.game` with a second `GameClass` while the first `start()` is still running; the first instance is never torn down (its reference is lost) and keeps mutating room state / running timers. `activeGameRunId` only guards the `.then`/`.catch` resolution, not the orphaned instance. | `rooms/GammaRoom.ts:730-815` (await at `:754`, no re-check) |

> **Meta (not a single-line bug):** `server/src/utils/bracket.ts` is **unchanged** from Part 1 — it still creates size-1 byes (`:73-78`) and `advanceBracket` still reshuffles advancers with no tie handling (`:110`). Part 3's shared `rankWithTies` helper was never created (grep returns nothing). So S11's "iteration order decides advancement" and the bye bug remain, and every new bracket-capable game (Western Standoff, Tap Speed) inherits them.

### 4.4 New findings — TTS subsystem (T17–T29)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| T17 | 🟡 Medium | **`EnqueueJob` is non-atomic.** `RemoveFromQueues` (ZRem) and `ZAdd` are two independent round-trips; a drop between them leaves a job removed from all queues but not re-added → stuck (no claim, no lease to expire) until `ExpiresAt` cleanup. Triggered by `UpdatePriority` and `recoverExpiredLeasesLoop`. | `tts/api-go/internal/app/redis_store.go:118-123` |
| T18 | 🟡 Medium | **`recoverExpiredLeasesLoop` resurrects ready jobs.** `LoadJob → RetryCount++ → SaveJob` (unconditional `SET`, no CAS on `LeaseOwner`). If the worker's `mark_ready` lands between the server's Load and Save, the server overwrites `status=ready` with `queued` → re-synthesis + object overwrite. (T8's worker-side fix doesn't cover this server-side race.) | `server.go:360-385` |
| T19 | 🟡 Medium | **`mark_ready` returning `None` orphans the uploaded artifact.** After `put_bytes` succeeds, a lease-ownership mismatch makes `mark_ready` return `None`; the worker logs and `return`s without failing the job → artifact orphaned, job re-queued and re-synthesized. | `tts/worker/worker.py:230-240` |
| T20 | 🟡 Medium | **Lease loss discards completed synthesis.** `is_lost` is checked *after* `_synthesize_job` completes but before upload; a Redis hiccup longer than the heartbeat interval throws away the whole waveform and re-runs it elsewhere (2× Azure chars/GPU). | `tts/worker/worker.py:200-214` |
| T21 | 🟠 High | **`handleDeleteRoomArtifacts` silently swallows per-job failures and returns success.** `LoadJob`/`deleteJob` errors are `continue`d; the response reports only successful IDs. Combined with T5 (Redis state deleted even when object delete fails), failures produce silent orphans the caller can't see. | `server.go:300-319` |
| T22 | 🔵 Low | `queueDepthGauge` (`ZCard`) overcounts — includes future-scheduled `failed_retryable` retries as "runnable." Misleading autoscaling/dashboard. | `server.go:393-408` |
| T23 | 🔵 Low | `hashContent` omits `Locale`/`sample_mode`/`do_sample`/`random_seed`/`max_new_frames`/`mp3_bitrate`. If T1 dedup is ever wired, two jobs with same text+voice but different config would collide to one artifact. | `server.go:201,491-498` |
| T24 | 🔵 Low | Go voice availability marks builtin voices `Available` on `EngineVoiceName != ""` only; the worker separately validates against the loaded ONNX manifest. A manifest/model mismatch → `/readyz` passes, jobs created, then `failed_final` at the worker. | `tts/api-go/internal/app/voices.go:101-106`; `worker.py:99-103,261-264` |
| T25 | 🔵 Low | `voices.resolve_for_job` silently falls back to a builtin voice when `source` is empty/unknown but the preset is builtin — the job renders with a different voice than selected, no warning. | `tts/worker/voices.py:94-95` |
| T26 | 🔵 Low | Negative-duration env vars (`envDuration`/`envDuration` in both worker and Go) produce negative backoffs → `failed_retryable` re-claimed immediately → retry storm that can exhaust Azure F0 monthly chars in minutes. | `tts/worker/settings.py:141-158`; `config.go:83-96` |
| T27 | 🔵 Low | `text_normalization_language` hardcoded `"en"` regardless of `job.locale` — misleading for any future locale-aware normalization / Azure SSML voice selection. | `tts/worker/runtime/text_normalization_pipeline.py:55` |
| T28 | 🔵 Low | **No Azure/R2 code exists yet; R2 blockers still open.** Repo-wide search for `azure`/`AZURE_`/`r2`/`cloudflare` returns zero code hits. Go `EnsureBucket` still doesn't tolerate `BucketAlreadyExists` (Python side does), Go `DeleteObject` still treats `NoSuchKey` as error (T6), `/readyz` still writes (T16), audio-overlay bucket has no lifecycle rule (T14). | `minio_store.go:35-47`; `object_store.py:24-31`; `audioOverlayObjectStore.ts` |
| T29 | 🔵 Low | `handleUpdatePriority` returns the in-memory `job` pointer (not a fresh `LoadJob`); if `EnqueueJob` fails after `SaveJob` (T17), the caller still gets 200 with the new priority though the job is now stuck in no queue. | `server.go:234-253` |

### 4.5 New findings — Deployment / infra / CI (D32–D38)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D32 | 🟠 High | **`replicas>1` Reconcile gate ignores the `gamma.io/colyseus-proxy` annotation** that `server.go`/`autoscaling.go` honor. A user who sets the annotation + `replicas: 2` (the documented multi-replica opt-in) is permanently hard-failed before `server.go` runs — `Phase=Failed` forever. | `gammainstance_controller.go:54-60`; cf. `server.go:40-42`, `autoscaling.go:38-46`, `gammainstance_types.go:70-75` |
| D33 | 🟠 High | **Colyseus matchmaking HTTP routes aren't aliased under `/ws` → ingress-fronted prod 404s on create/join.** With ingress enabled, `client.go` derives `GAMMA_SERVER_URL=wss://<host>/ws` and the client SDK POSTs to `…/ws/matchmake/joinOrCreate/gamma_room`, but nginx doesn't strip `/ws` and `@colyseus/core` mounts at root. The server only aliases `/ws/api/...` for the audio proxy, not `/ws/matchmake/...` for Colyseus itself. Local (direct port 2567) works; ingress is unplayable. | `networking.go:100-111`; `client.go:97-103`; `server/src/index.ts:125,127`; `client/shared/colyseusClient.ts` |
| D34 | 🟡 Medium | CI `npm audit --audit-level=high` runs without `--omit=dev` and isn't advisory — a high-sev advisory in a dev-only dep blocks unrelated PRs, while `client/app` has no audit at all. | `ci.yml:37-38` |
| D35 | 🟡 Medium | `release.yml` re-fetches tags `--force` and computes the changelog via `git log "${LATEST_TAG}..HEAD"` with a full-history fallback; a mis-bumped/orphaned tag (made possible by the force fetch + `git push --force`) can overwrite a published release. | `release.yml:30,44,110` |
| D36 | 🟡 Medium | Compose Redis runs `--appendonly no` while the operator sets `appendonly yes` — TTS queue metadata / room directory lost on compose restart; "works in compose, breaks in prod" drift, and contradicts the "game state persistence" claim (D31). | `docker-compose.yml:18`; `operator/internal/controller/redis.go:28-34` |
| D37 | 🔵 Low | Operator Docker image is never built in CI (only `go vet`/`go test`); a Dockerfile break lands only on a main push that cuts a release. | `ci.yml:68-85` |
| D38 | 🔵 Low | Operator Dockerfile builds on `golang:1.25` (Debian) while `tts/api-go/Dockerfile` builds on `golang:1.25-alpine` — two Go modules on different bases; drift risk. | `operator/Dockerfile`; `tts/api-go/Dockerfile:1` |

### 4.6 Updated cross-cutting themes & prioritized fix list

**New recurring root causes confirmed or worsened since Part 1**
- **RNG convention is now violated in *more* games, not fewer** — S1–S8 are all still open and the two new games add S25, S36, S47. The "injectable `rng` that callers don't pass" pattern (S8) repeats in Tier Ranking and Medical Story. A repo-wide sweep replacing `Math.random`/`Date.now()` seeds with `seededRng(roomId+round+sortedPlayerIds)` is the single highest-leverage cleanup.
- **Tie handling is still per-game and inconsistent** — the shared `rankWithTies` helper proposed in §3.4 was never built, so new games (S37, S45) and existing ones (S9–S13, S48) keep reintroducing the same distinct-rank/single-winner-on-tie bug. This remains the highest-leverage shared fix.
- **Untracked interval/timeout leaks spread to two more games** (S43 Hot-Potato, S44 Lowball) following the S15 pattern, despite `BaseGame._timers`/`trackTimeout` existing. New games should be required to use the tracked helpers; `GammaRoom._schedulePlayerSlotCleanup` (S14) still doesn't.
- **Bracket drop-handling is unsafe** — S34 (Critical) shows `bracket.ts`'s "skip missing player without marking complete" turns any mid-bracket drop into a room hang. The Part-3 rewrite (fixed tree + `onPlayerDropped` cleanup + deterministic tiebreak) is now a correctness prerequisite, not just a feature.
- **TTS lease/queue non-atomicity** (T17–T20) is a cluster of resurrection/duplicate-synthesis races that, on Azure F0, directly waste the monthly char quota — fix alongside the T1/T9/T10 quota guards before going live.

**Suggested order of attack (updated)**
1. 🔴 **Ship-blocking / room-hang:** **S34** (Western Standoff busy-loop — blocks any bracket game with a dropper), then the Part-1 🔴/🟠 set still open: **C1** (news music), **S9/S10/S17** (ties + player-count), **Q7** (role enum), **S26/S27** (Tier Ranking DoS + reconnect score loss).
2. 🟠 **Security / supply-chain / quota:** **T9 + T10 + T21** (TTS auth, size cap, silent delete failures), **D1/D2/D4/D8/D32/D33** (creds, root, securityContext, operator gates), **D24** (gate release on CI).
3. 🟠 **Cost / free-tier:** **T17–T20** (lease/queue races) + **T1/T2** (dedup) before Azure go-live.
4. 🟡 **Reliability:** **S51** (`_startGame` race), **S43/S44** (new timer leaks), **S14/S15** (still-open timers), **T3/T5** (TTS retention/orphans), **D10/D11/D12** (operator), **D30** (smoke test).
5. 🟡 **Quality systems:** **Q1/Q11** (client tests + test type-check in CI — still open), **C12** (semantic theming), the shared tie helper (§3.4), the bracket rewrite (Part 3 — now also fixes S34).
6. 🔵 Remaining cleanup (C13–C22, S29–S50 minor, T22–T29, D34–D38).

---

## Part 5 — 2026-07-30 Independent deep audit (main @ `29b3e01`)

**Re-audit date:** 2026-07-30 · **Branch:** `main` (HEAD `29b3e01`, clean tree)
**Method:** Six parallel deep-dive passes (client, game plugins, server core, TTS, operator/Helm/k8s, root infra/CI/tests/docs) against the full Part 1–4 catalogue; every finding below was re-verified in code by the audit lead (exact file:line reads or command runs) before inclusion. New IDs continue the namespaces (C23+, S52+, T30+, D39+, Q15+, H5+).

> **Headline:** one **🔴 Critical operator bug (D39)** — every ClusterIP Service reconcile wholesale-replaces `svc.Spec` and drops the apiserver-allocated `clusterIP`, so the second reconcile of any `GammaInstance` fails on an immutable-field error and the instance wedges in `Phase=Failed` forever. Combined with **D32/D40**, the shipped production example can never reconcile. Server-side, the big new cluster is **reconnect identity (S52)**: 7 more games key round state by sessionId with no `onPlayerReconnected`, so a page refresh silently zeroes or locks out the player. Part 1–4 findings were *not* systematically re-verified this round (Part 4's status table stands); this part is additive.

### 5.1 New findings — Client / UI (C23–C29)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| C23 | 🟡 Medium | **Sound-Replication kills the shared lobby-cached mic stream.** `requestMic()` reuses `getCachedMicStream()`, but `mediaRecorder.onstop` → `stopMediaStream()` unconditionally `track.stop()`s those tracks, destroying the stream the lobby consent flow cached for the session. AudioOverlay and FireMatchBlowShake explicitly guard the cached stream ("Keep the cached consent stream alive"); SoundReplication doesn't, and never re-caches a fresh one. After one recording, every later mic turn must `getUserMedia` again mid-game — the exact re-prompt the cache exists to prevent. Distinct from C4 (stale cache, not destroyed cache). | `games/player/SoundReplication.svelte:117,156-162,179-184`; contrast `AudioOverlay.svelte:222-233`, `FireMatchBlowShake.svelte:125-127` |
| C24 | 🟡 Medium | **Player-side final standings/winner are not tie-aware (only the viewer was fixed in Part 1).** Player `GameOverScreen` computes `allTied = every(p.score === top)` — a *partial* tie for 1st declares a single arbitrary winner: the sort-top tied player sees "You Win!", the equally-scored other sees "Winner: \<other\>" / "#2". Standings rows use raw `#{i+1}`; player `ScoreboardScreen` has a tie-aware header rank but still lists `#{i+1}` rows. Same family as C5/C6 (viewer-only). | `screens/player/GameOverScreen.svelte:10-14,43,53-55`; `screens/player/ScoreboardScreen.svelte:30` |
| C25 | 🟡 Medium | **`getAvailableRooms` is not covered by the 8s connect timeout.** `withConnectionTimeout` wraps only `create`/`joinById`; the room-listing HTTP call runs unguarded first in both `joinRoom` and `joinAsViewer`. A stalled listing request (hanging proxy/ingress) leaves the player stuck on "Joining..." and the viewer on "Connecting..." indefinitely, defeating `ROOM_CONNECT_TIMEOUT_MS`. | `client/shared/colyseusClient.ts:161-166,186-195` (timeout at `:125-140`) |
| C26 | 🟡 Medium | **Theme store touches `localStorage` at module scope with no try/catch.** `getInitialTheme()` reads `localStorage` at import time and the immediate `theme.subscribe` fires `setItem` — both unguarded, unlike `roomConnector`'s storage helpers. Where storage access throws (blocked cookies, some embedded WebViews) the import itself throws and the SPA never boots. Same unguarded pattern at `screens/player/GameScreen.svelte:38` (`gamma_control_mode`, also accepts any garbage value as `ControlMode`). | `stores/theme.ts:15,41-46`; `screens/player/GameScreen.svelte:38,45,50` |
| C27 | 🔵 Low | **InstructionSlideshow crossfade timeout is untracked.** `goToSlide`'s `setTimeout(…, SLIDE_TRANSITION_MS)` is never stored, so `onDestroy` → `clearAutoAdvance()` can't cancel it; destroyed-mid-crossfade the pending timeout calls `scheduleAutoAdvance()` on the dead component, spinning a 50ms progress interval chain against destroyed state. Same shape: `TapSpeed.svelte`'s 4s "eliminated" timeout is also untracked. | `components/InstructionSlideshow.svelte:52-63,108-110`; `games/player/TapSpeed.svelte:220-224` |
| C28 | 🔵 Low | **Viewer map JSON re-parsed every animation frame despite "cached" comment.** `draw()` runs at rAF and unconditionally `JSON.parse(state.mapTiles)` for the 36×24 tile array; the inline comment claims it only re-parses on change but no cache exists. Wasted TV CPU + misleading comment. | `screens/viewer/GameScreen.svelte:99-103` |
| C29 | 🔵 Low | **Icon-design undo history grows unboundedly.** Every stroke start/background change pushes a full deep clone of the entire design with no cap; long drawing sessions accumulate hundreds of complete snapshots. | `components/IconDesignEditor.svelte:91-93,106,157` |

### 5.2 New findings — Server game plugins (S52–S58)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S52 | 🟠 High | **Seven more games have no `onPlayerReconnected` — a page-refresh reconnect silently destroys round progress and/or points** (S27 flagged tier-ranking; the defect is widespread). Verified per game: **word-build** — done-button holder refreshes → `_handleDone`/`_handleConfirm` find no assignment, team stalls to the full 60s timeout every round (`registry-27/index.ts:268-276,296-314`); **shave-the-yak** — `playerRounds` keyed by old id: can't swipe, `scoreRound` reads stale map → points lost (`registry-19/index.ts:296-305,345`); **paint-match** — `submissions` keyed old id → `scoreRound`'s `players.get(result.playerId)` misses (`registry-40/index.ts:164-171`); **grid-tap-colors** — taps rejected on `phoneId !== sessionId`, lights sent to dead id (`registry-10/index.ts:380-382`); **sound-replication** — `turnOrder[currentTurnIndex]` is the old id → submission rejected, auto-empty attempt scored 0 (`registry-06/index.ts:366-372`); **escape-maze** — `playerPositions.get(sessionId)` fails → cannot move for the rest of the round (`registry-04/index.ts:752`); **dont-get-caught** — `caughtThisRound` keyed old id → reconnect *erases* catch penalties, a scoring advantage (`registry-14/index.ts:412`). Fix pattern: copy wanted-ad / western-standoff's sessionId-migration override. | per-game `index.ts` (all under `server/src/games/`) |
| S53 | 🟡 Medium | **`Date.now()` seeds in four more games** — same unauditable-seed class as S36, never flagged: escape-maze `mazeSeed`+`bracketSeed`, dont-get-caught `bracketSeed` + per-round map seed `Date.now() + round*1_000_003`, fire-match and shave-yak `bracketSeed`. All feed the seeded-RNG machinery; only the seed source violates the convention. | `registry-04/index.ts:230-231`; `registry-14/index.ts:200,365`; `registry-17/index.ts:116`; `registry-19/index.ts:126` |
| S54 | 🟡 Medium | **Score-reset policy contradiction across the playlist boundary.** `GammaRoom._advanceOrResetToLobby` explicitly keeps scores ("keep scores for cumulative tracking"), but 16 of 18 game plugins zero `p.score = 0` in their own `onLoad()` — silently wiping the cumulative scoreboard mid-playlist. Only dont-get-caught and shave-the-yak honor the cumulative design, so playlist scoring depends on game order and neither policy is consistently applied. | `rooms/GammaRoom.ts:833-844` vs e.g. `registry-40/index.ts:108`, `registry-27/index.ts:113` (grep `\.score = 0`) |
| S55 | 🟡 Medium | **Paint-Match accepts NaN mix components → permanent NaN score corruption.** `_isValidMix` only checks `typeof x === "number"`; msgpack can carry float64 NaN. `clamp01(NaN)` propagates through `mixToRGB`→`deltaE`→`computeScore`, then `player.score += NaN` permanently poisons the replicated score and leaderboard comparisons. Fix: `Number.isFinite` in `_isValidMix`. | `registry-40-paint-match/index.ts:258-267`; `colorUtils.ts:309-311,238-241` |
| S56 | 🟡 Medium | **Don't-Get-Caught movement is not rate-limited → trivial speed hack.** Every `"move"` input advances a fixed 0.15 tiles with no debounce; the comment assumes "~20 events/s" but nothing enforces it. A scripted client sending hundreds of moves/sec outruns any guard. Escape-Maze solves the identical problem with `MOVE_DEBOUNCE_MS` — this game has no equivalent. (Note: `game_input` has a generic per-message rate limit, GammaRoom.ts:666, but no per-move budget.) | `registry-14-dont-get-caught/index.ts:1035-1058,426-436`; cf. `registry-04/index.ts:756` |
| S57 | 🟡 Medium | **Word-Build confirm-phase `checkInterval` leaks on teardown.** `_runConfirmPhase`'s 200ms `setInterval` is only cleared by its companion timeout; the timeout is in `_extraTimers` but the interval is tracked nowhere. `teardown()` clears the timeout → interval never fires its clear path → runs every 200ms forever against the stale captured `rd`. Same leak shape as S43. | `registry-27-word-build/index.ts:332-346,257-264` |
| S58 | 🟡 Medium | **Fire-Match assigns strict distinct ranks on identical performance** — new instance of the S9–S13 tie family in an unflagged game. `scoreRound` sorts and awards `(sorted.length - rank) * 15`, so byte-identical results get different bonuses by array order; `_rankPlayersForBracket` does `rank: i+1` for advancement, so a tie silently picks who advances by iteration order. Shave-yak's `_rankPlayersForBracket` has the same strict-sort advancement on tied shave %. | `registry-17-fire-match-blow-shake/index.ts:353-362,523-546`; `registry-19-shave-the-yak/index.ts:412-424` |

### 5.3 New findings — Server core / GammaRoom (S59–S66)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| S59 | 🟠 High | **Consented (voluntary) leave creates a permanent ghost slot and never migrates the host.** `onLeave` sets `disconnectedAt=0` for consented leaves and schedules no cleanup; `_cleanupExpiredPlayerSlot` and `_findDisconnectedPlayerByName` both require `disconnectedAt > 0`, so the slot can never be removed or reclaimed. If the **host** clicks "Leave Room", `hostSessionId` points at the ghost forever (host migration only runs in `_cleanupExpiredPlayerSlot`), bricking the lobby — nobody can `select_game`/`start_game`/`kick_player` while a connected TV keeps the room alive. A same-name rejoin also spawns a duplicate instead of reclaiming. | `rooms/GammaRoom.ts:163-198` (`disconnectedAt = consented ? 0 : Date.now()`), host migration only at `:404` |
| S60 | 🟡 Medium | **`role` join option is never validated, bypassing the duplicate-name check.** `onAuth` returns `true` for any `role !== "player"` (skipping the 4002 taken-name check), but `onJoin` routes only `"view_screen"` to the TV path — any other string (including the `"viewer"` value the client persists per Q7, or garbage) falls into `_onPlayerJoin`, which never re-checks `_findConnectedPlayerByName`. A client sending `role:"viewer"` with a taken name creates a second live player with that name. | `rooms/GammaRoom.ts:144,128,156-158` |
| S61 | 🟠 High | **`customize_player` is unratelimited and can write up to ~2 MB into replicated state per message.** The rate limiter is applied only to `game_input`. Each `customize_player` accepts 750 KB of input and stores up to `MAX_ICON_DESIGN_STORED_LENGTH = 2_000_000` chars in `PlayerState.iconDesign`, rebroadcast to every phone/TV on every patch. A malicious client can sustain multi-MB/s egress amplification per room (ws `maxPayload` 4 MB fits). S21 covers phase-gating/`iconBgColor`; the storage-size × no-rate-limit amplification is separate. | `rooms/GammaRoom.ts:450-483,666,957-967`; `utils/playerIconDesign.ts:73-74` |
| S62 | 🟡 Medium | **`update_config` / `update_setup` numeric fields lack typeof checks → NaN into replicated Schema.** `Math.max(1, Math.min(data.roundCount, 10))` yields `NaN` for non-number input (msgpack carries NaN/strings directly), writing `NaN` into `gameConfig.roundCount`/`timeLimitSecs`/`setupStep`. `roundCount = NaN` makes every `round <= roundCount` comparison false — games can end instantly; NaN replicates to all clients. S20–S22 cover URL/bytes validation, not numeric clamps. | `rooms/GammaRoom.ts:598-606,645-647` |
| S63 | 🔵 Low | **`state.bracket` is never reset on game end.** `_advanceOrResetToLobby`/`_resetToLobby` clear guards, mapTiles, round counters, etc. but not `state.bracket`, so a completed bracket's full rounds/heats stay replicated into the lobby and the next (possibly non-bracket) game until another bracket game overwrites it. | `rooms/GammaRoom.ts:823-875,878-926` |
| S64 | 🔵 Low | **No room-code uniqueness enforcement.** `generateRoomCode` picks a random 4-char code (~332k space; birthday collisions likely with a few hundred live rooms) and `onCreate` doesn't check collisions; clients join the **first** `getAvailableRooms` metadata match, so a duplicate code silently joins the wrong room. | `utils/rng.ts:43-49`; `rooms/GammaRoom.ts:113-117`; `client/shared/colyseusClient.ts:161-166,190-194` |
| S65 | 🔵 Low | **Multiple view screens corrupt `viewScreenConnected`.** `_onViewScreenJoin` unconditionally overwrites `viewScreenSessionId`; when the *newer* TV disconnects, `onLeave` clears the flag even though an earlier TV is still connected — blocking `requiresTV` games. No cap or replacement policy for view screens. | `rooms/GammaRoom.ts:228-235` vs `:201-205` |
| S66 | 🔵 Low | **`config.ts` env parsing has no NaN/range guard.** `Number(process.env.RECONNECT_GRACE_SECONDS ?? 30)` with a malformed value yields NaN/negative, propagating into `allowReconnection(client, NaN)` and `setTimeout(NaN)` → reconnection silently breaks from a config typo. Same for `ACTIVE_WAIT_TOLERANCE_SECONDS`. | `config.ts:10-21`; consumed at `rooms/GammaRoom.ts:183,367,382` |

### 5.4 New findings — TTS subsystem (T30–T37)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| T30 | 🟡 Medium | **Orphan `:expiries`/`:leases` ZSET members are never reaped, and prod Redis eviction creates them.** Both Go loops skip missing jobs with `continue` without `ZRem`ing the ZSET entry that led them there. The operator deploys Redis with `maxmemory-policy allkeys-lru`, so job keys can be evicted while ZSET members survive; dead members have the oldest scores, are returned first by `ZRANGEBYSCORE` every tick, and consume the 200-entry cap — once ≥200 accumulate, real expired jobs/leases are permanently starved out of cleanup and lease recovery. | `tts/api-go/internal/app/server.go:336-338,360-363`; policy at `operator/internal/controller/redis.go:30-31` |
| T31 | 🟡 Medium | **`UpdatePriority` is a CAS-less read-modify-write on a live production path, and resets retry backoff.** It `LoadJob`s then unconditionally `SaveJob`s — if the worker's `mark_ready` lands in between, the stale snapshot is written back with `status=processing` and the old lease, but `SaveJob` never re-adds the `:leases` entry, so the job is stuck "processing" forever until expiry deletes it *and its artifact*. The Node server PATCHes priority for all non-terminal jobs (incl. `processing`) during presentation scheduling, so this race is exercised routinely. Separately, a `failed_retryable` job is re-enqueued with `runAt = now`, wiping the worker's scheduled exponential backoff. | `tts/api-go/internal/app/redis_store.go:125-135`; caller `registry-45-news-broadcast/index.ts:906,916-918` |
| T32 | 🟡 Medium | **SIGTERM stops lease renewal while a job is still synthesizing → guaranteed duplicate synthesis on pod termination.** `shutdown()` sets `stop_event`, which immediately ends `_heartbeat_loop` (the only lease-renewal path), but `run()` lets the in-flight `_process_job` run to completion with no further renewals. Any job whose remaining synthesis exceeds the lease remainder (≤90s) is requeued and synthesized twice; this worker's later `mark_ready` then fails the lease check, orphaning the uploaded artifact (compounds T19). On Azure F0 every mid-job deploy/scale-down burns double characters. | `tts/worker/worker.py:146-149,151-168,135-141` |
| T33 | 🟡 Medium | **Python Redis client has no socket/connect/read timeouts.** `redis.Redis.from_url(config.redis_url, decode_responses=True)` leaves redis-py defaults (`socket_timeout=None`), so a half-open connection blocks `claim_next_job`/`renew_lease`/`mark_ready` indefinitely — worker loop and heartbeat thread both wedge, the lease expires, and the job is resurrected elsewhere while the stuck worker only recovers via k8s liveness restart (the health `ping` blocks the same way). The Go side is safe (go-redis v9 defaults 3s). | `tts/worker/redis_store.py:172`; `tts/worker/health_server.py:42-47` |
| T34 | 🔵 Low | **Malformed `REDIS_URL` is silently mangled instead of failing.** When `redis.ParseURL` errors, `NewRedisStore` falls back to `Addr: strings.TrimPrefix(cfg.RedisURL, "redis://")` — dropping auth/db/TLS settings and potentially dialing an unintended host (a `rediss://` URL becomes a literal `rediss://…` address), with no log or error. | `tts/api-go/internal/app/redis_store.go:20-23` |
| T35 | 🔵 Low | **All 8 `previewPath` manifest entries dangle.** `tts/voices/previews/` contains only a README; `previewPath` is parsed into `VoicePreset` and returned by `GET /tts/voices`, but no file exists, nothing serves previews, nothing generates them. Migration note: after the Azure voice remap every preview must be regenerated anyway — generate-and-store (R2) or drop the field. | `tts/voices/manifest.json:11,19,…,73`; `tts/api-go/internal/app/types.go:93` |
| T36 | 🔵 Low | **`packPromptAudio` has no containment check in either component.** Both sides join the manifest-relative path without verifying it stays under the voices tree, so a manifest entry with `../` or an absolute path reads arbitrary files. Inert today (manifest is image-baked), but the R2/Azure plan contemplates externally managed packs — add a containment check when that lands. | `tts/api-go/internal/app/voices.go:112`; `tts/worker/voices.py:40,87` |
| T37 | 🔵 Low | **`/readyz` worker-freshness check is clock-skew-sensitive.** It compares the worker-reported `updatedAt` against the API pod's clock; a worker with a fast clock yields negative age (dead worker looks healthy) and a slow clock flaps readiness. Use server-side receipt time instead. | `tts/api-go/internal/app/server.go:135`; timestamp at `tts/worker/redis_store.py:196-203` |

### 5.5 New findings — Operator / Helm / k8s (D39–D47)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D39 | 🔴 Critical | **Every ClusterIP Service reconcile fails permanently after creation.** All Service mutators wholesale-replace `svc.Spec = corev1.ServiceSpec{...}` without preserving the apiserver-allocated `clusterIP`. `controllerutil.CreateOrUpdate` detects drift and issues an `Update`, which the API server rejects (`spec.clusterIP: Invalid value: "": field is immutable`). On the second reconcile (unconditional 30s requeue) the instance flips to `Phase=Failed` and never recovers, and client/Ingress/HPA reconciles (which run after the server Service) are skipped forever. Affects server, client, tts-api, and object-store Services (only the Redis headless Service survives because it pins `ClusterIP: "None"`). Fake-client unit tests can't catch this — no apiserver validation. Fix: preserve `svc.Spec.ClusterIP` (and `ClusterIPs`/`IPFamilies`) in the mutator, like the object-store PVC reconciler already guards immutable fields. | `operator/internal/controller/server.go:237-254`, `client.go:121-133`, `tts.go:37-48`, `object_store.go:58-75` |
| D40 | 🟠 High | **`k8s/examples/production.yaml` is unreconcilable as shipped.** It sets `spec.server.replicas: 3` (HPA min 2/max 20) without the `gamma.io/colyseus-proxy` annotation, so the Reconcile gate hard-fails it into permanent `Phase=Failed` (cf. D32); even with the gate fixed, server.go/autoscaling.go silently cap it to 1 replica — the "production" topology is fictitious either way. | `k8s/examples/production.yaml:13,115-119`; gate at `gammainstance_controller.go:54-60` |
| D41 | 🟡 Medium | **No Redis cleanup path.** TTS, Ingress, HPA, and the object store all have disable→delete branches, but the Redis step has no `else`: flipping `spec.redis.enabled` true→false leaves the StatefulSet, headless Service, ConfigMap (and PVCs) running forever while the server Deployment is reconfigured to `STATE_BACKEND=memory`. | `gammainstance_controller.go:86-96`; contrast `tts.go:230-260` |
| D42 | 🟡 Medium | **`spec.server.annotations` is documented but never applied.** The field comment says "Annotations applied to the server Deployment," yet `reconcileServerDeployment` never sets `deploy.Annotations` or pod-template annotations — the map is only read by `hasColyseusProxy`. Users adding LB/mesh annotations are silently ignored. | `gammainstance_types.go:70-75` vs `server.go:22-133,266-272` |
| D43 | 🟡 Medium | **Redis StatefulSet Spec replaced wholesale → immutable-field edits wedge the instance.** Changing e.g. `spec.redis.storage.size` rewrites `volumeClaimTemplates`, the API server rejects the update as Forbidden, and the instance stays `Failed` forever with no self-heal (manual STS deletion required). The object-store PVC reconciler explicitly guards immutable fields — the Redis path doesn't. | `redis.go:56-144`; contrast `object_store.go:27-38` |
| D44 | 🔵 Low | **Dead env var with a misleading safety claim.** The operator injects `COLYSEUS_SEAT_RESERVATION_TIME=60` with a comment implying it mitigates multi-replica seat-reservation failures, but nothing reads it — Colyseus takes `seatReservationTime` as a code option, not an env var. | `server.go:151-158` (only occurrence repo-wide) |
| D45 | 🔵 Low | **Helm metrics are half-wired.** `metrics.enabled`/`metrics.port` only set the bind address and container port; the chart ships no Service/ServiceMonitor/PodMonitor, so nothing can scrape the operator's metrics endpoint. | `helm/gamma-operator/values.yaml:47-49`, `templates/deployment.yaml:30-40` |
| D46 | 🔵 Low | **Operator logger runs in zap Development mode in production** (`zap.Options{Development: true}`) — console-encoded logs and DPANIC→panic semantics in the shipped controller-manager. | `operator/cmd/main.go:41` |
| D47 | 🔵 Low | **No validating webhook and no CEL validations in the CRD**, so cross-field invariants are only caught at reconcile time. E.g. with the proxy annotation set, `autoscaling: {minReplicas: 5, maxReplicas: 2}` produces an HPA the API server rejects (max < min) → permanent `Failed`. Zero `x-kubernetes-validations` in the CRD. | `autoscaling.go:30-46`; `k8s/crds/gamma.io_gammainstances.yaml` |

### 5.6 New findings — Root infra / CI / compose (D48–D52)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| D48 | 🟡 Medium | **No `.dockerignore` anywhere in the repo.** `COPY server/ ./server/` and `COPY client/app/ ./client/app/` run *after* `RUN npm install`, so the host's `node_modules/` (macOS-native binaries included) is copied into the image over the container-installed workspace deps, along with `dist/`, `__pycache__/`, `test-results/`; every build also tars the entire 450+-directory root `node_modules/` as build context. Builds survive today only because npm hoists deps to the untouched root `/app/node_modules` — slow, bloated, one hoisting change away from breaking. | `server/Dockerfile:11,14`, `client/app/Dockerfile:23,26`, `tts/worker/Dockerfile:15` (glob `**/.dockerignore` → 0 matches) |
| D49 | 🟠 High | **Compose `tts-worker` named volume is root-owned but the worker runs as `USER gamma`.** The image never creates `/tmp/tts-models`, so Docker creates the mountpoint as `root:root 0755`; the worker's `local_dir.mkdir(parents=True, …)` → `PermissionError` on the first model download → crash-loop, and `TTS_REQUIRE_WORKER_READY: true` gates the whole TTS stack on it. *Caveat: reasoned from standard Docker named-volume semantics (mount targets absent from the image are created root-owned) — not runtime-verified (no Docker on the audit machine).* Fix regardless: `mkdir -p /tmp/tts-models && chown gamma` in the Dockerfile. | `tts/worker/Dockerfile:18-19`, `docker-compose.yml:99-100,58`, `tts/worker/runtime/moss_tts_nano/runtime.py:111` |
| D50 | 🟡 Medium | **Release workflow has no `concurrency` guard.** Two merges to `main` in quick succession run the full release pipeline concurrently: both compute the same next version, both force-push the same tag, both push identical image tags, and the release action races on the same release. Combined with the force-push (D26/D35) this makes "latest release" nondeterministic. | `.github/workflows/release.yml` (no `concurrency:` key; grep-verified across both workflows) |
| D51 | 🟡 Medium | **Compose stack can't pass `KLIPY_API_KEY` to the server.** `.env.example` and docs list it as required for Audio Overlay GIF search and News Broadcast media search, and the server warns `KLIPY_API_KEY: NOT SET`, but the compose `server:` env block has no `KLIPY_API_KEY` entry — in the "full stack" compose deployment those features silently degrade with no way to configure them via `.env`. | `docker-compose.yml:122-132`; `.env.example:74-77`; `server/src/index.ts:159` |
| D52 | 🔵 Low | **Makefile default registry doesn't match the release registry.** `REGISTRY ?= ghcr.io/gamma` (also `DOCKER_REGISTRY=ghcr.io/gamma` in `.env.example`) but the release workflow pushes to `ghcr.io/${{ github.repository_owner }}` — `make docker-push` with defaults tags images for a namespace where no released image exists. | `Makefile:6`; `.env.example:91`; `release.yml:151` |

### 5.7 New findings — Tests / build config (Q15–Q17) & hygiene (H5)

| # | Sev | Issue | Location |
|---|-----|-------|----------|
| Q15 | 🟠 High | **ESLint is neither run in CI nor passing locally.** The CI jobs named "Lint & Test – Server/Client" contain no eslint step (only `tsc`/`vitest`/`npm audit`/`vite build`), and `npm run lint` on clean `main` reports **143 errors / 95 warnings** (re-verified 2026-07-30) — including 5 hard parse errors because the glob `client/**/*.{ts,svelte}` sweeps in `client/shared/*.ts` and `client/app/vite.config.ts`, which fall outside the `.eslintrc.json` overrides that only configure the TS parser for `client/app/src/**`. | `.github/workflows/ci.yml:13-65`; `package.json:19`; `.eslintrc.json:34,50` |
| Q16 | 🟡 Medium | **CI e2e tests the Vite dev server, not the production build.** The e2e job builds the client and then Playwright's `globalSetup` spawns `npm run dev:client` — the built bundle is never served, so minification/Tailwind-purge regressions and the `/config.js` runtime-injection path are never exercised; the build step in the e2e job is pure waste. | `ci.yml:168-172`; `e2e/globalSetup.ts:53`; `playwright.config.ts:15` |
| Q17 | 🟡 Medium | **e2e teardown kills the npm wrapper, not the server.** Processes are spawned with `shell: true` and torn down with `p.kill("SIGTERM")`, which kills the `sh`/`npm` wrapper and orphans the `ts-node-dev`/`vite` grandchildren — ports 2567/5173 stay bound, and the *next* run either fails to bind or silently tests against a stale server. Playwright also skips `globalTeardown` when `globalSetup` throws, leaving orphans in that path too. | `e2e/globalSetup.ts:44-58`; `e2e/globalTeardown.ts:12` |
| H5 | 🔵 Low | **Docs tell devs to run `make generate`, which doesn't exist at the root.** The root Makefile's target is `operator-manifests` (`generate` exists only in `operator/Makefile`), but root `AGENTS.md`, `docs/codebase-audit.md`, and `docs/k8s-operator-design.md` all say `make generate` — following the docs fails with "No rule to make target". | `Makefile:99-100` vs `AGENTS.md:57`, `docs/codebase-audit.md:142`, `docs/k8s-operator-design.md:1023` |

### 5.8 Verified clean this round (do not re-audit)

- **No `room.send()` in viewer code** — the display-only convention holds across all `games/viewer/**` and `screens/viewer/**`.
- **Music registry consistency** — every non-empty `musicTrack` in `GAME_REGISTRY` exists in `TRACK_CONFIG`.
- **Worker-side Lua scripts** (`claim`/`renew_lease`/`mark_ready`/`mark_failure`) are genuinely atomic, check `leaseOwner`, and self-clean queue/lease entries for missing/corrupt payloads — T30's orphan growth is limited to the Go expiries/leases loops, not the claim path.
- **Operator owned-resource GC** — owner references are uniformly set via `createOrUpdate`; the two CRD copies are byte-identical apart from the Helm guard/labels (no drift beyond D17); leader-election RBAC matches the Deployment flags.
- **Release npm-tarball asset name** — `npm pack` on scoped `@gamma/server` yields `gamma-server-<version>.tgz`, matching the release `files:` glob.
- **Wanted-ad and tap-speed plugins** are exemplary for reconnect handling and input gating (use as fix templates for S52).
- **Name-reclaim ordering in GammaRoom** is safe — `pendingReconnects` is only cleared after `allowReconnection` rejects, and the stale slot-cleanup timer no-ops on an already-migrated slot.

### 5.9 Updated cross-cutting notes (additive to §4.6)

- **Reconnect identity is the largest unowned server gap.** S52 shows the S27 pattern (sessionId-keyed round state with no `onPlayerReconnected`) in 7 more games — 8 of ~18 plugins total. A shared `BaseGame.remapSessionId(oldId, newId)` helper (or a convention enforced in `games/AGENTS.md` + tests) would retire the whole class at once.
- **Operator resource updates need a "preserve apiserver-allocated fields" pass.** D39 (clusterIP) and D43 (volumeClaimTemplates) are the same bug shape: wholesale `Spec` replacement in `CreateOrUpdate` mutators. Sweep every mutator for immutable/allocated fields; add an envtest (not fake-client) suite so apiserver validation actually runs in CI (extends D28/D37).
- **TTS quota-wasting races keep compounding.** T30–T33 add to T17–T20: orphan ZSET starvation, CAS-less priority updates, SIGTERM lease loss, and unwedged-able Python Redis clients all burn Azure F0 characters or strand artifacts. The §2.5 "harden first" step should explicitly include T30–T33.
- **Client trust boundary is still porous in new ways:** NaN into replicated Schema (S55, S62), 2 MB replicated writes with no rate limit (S61), unvalidated `role` (S60). A single "validate every numeric/enum field from msgpack" rule in `GammaRoom` handlers covers all three.
- **The e2e/lint safety nets are nominal, not real** (Q15–Q17): lint isn't in CI and fails locally; e2e tests a dev server and leaks processes. Fixing the harness is a prerequisite for trusting any of the larger fixes above.

**Suggested order of attack (delta over §4.6):**
1. 🔴 **D39 first** — one-line-ish fix (preserve `clusterIP`) that un-wedges every k8s deployment; then **D32/D40** so `production.yaml` can reconcile at all.
2. 🟠 **S52** (shared reconnect-remap helper across the 8 games), **S59/S61** (host-ghost + icon-size rate limit), **Q15** (make lint real: fix parse-error globs, add to CI), **D49** (compose worker volume).
3. 🟡 **S54** (pick one score-reset policy), **S55/S56/S62** (numeric validation + move debounce), **T30–T33** (TTS race cluster with T17–T20), **D41–D43** (operator lifecycle), **Q16/Q17** (e2e harness).
4. 🔵 Everything else.

---

## Part 6 — Remediation Log (2026-07-30 →)

This section tracks fixes applied to `main` against the findings above. Each entry cites the finding ID(s) it retires and the file(s) touched. Statuses move findings from "Still present" to **✅ Fixed**.

### 6.1 Operator / Helm / k8s

- ✅ **D39 (Critical)** — Every ClusterIP Service reconcile no longer drops the apiserver-allocated `clusterIP`. Added a shared `applyServiceSpec(svc, desired)` helper that preserves `ClusterIP`/`ClusterIPs`/`IPFamilies` across the wholesale `svc.Spec` replacement, and routed all Service mutators through it (`server.go`, `client.go`, `tts.go`, `object_store.go`, `redis.go`). Operator builds and `internal/controller` tests pass.
- ✅ **D32** — The `replicas>1` Reconcile gate now honors the `gamma.io/colyseus-proxy` annotation (via `hasColyseusProxy`), so a proxy-fronted multi-replica instance reconciles instead of hard-failing into permanent `Phase=Failed` (`gammainstance_controller.go`).
- ✅ **D40** — `k8s/examples/production.yaml` now sets `spec.server.annotations: {gamma.io/colyseus-proxy: "true"}` alongside `replicas: 3`, so the example is reconcilable. (`server.go`/`autoscaling.go` already honored the annotation; the gate was the blocker.)
- ✅ **D42** — `spec.server.annotations` is now applied to both the server Deployment object and its pod template (previously read only by `hasColyseusProxy` and never written), so LB/mesh annotations take effect (`server.go`).

### 6.2 Server — Western Standoff (Critical)

- ✅ **S34 (Critical)** — Added `onPlayerDropped(sessionId)` to `registry-44-western-standoff`: when a dropped player is in a pending heat, the heat is resolved by forfeit via the new `_forfeitHeat(heat, droppedId)` helper (surviving opponent advances, 1v1 win points awarded, heat marked complete). Also hardened the main loop's missing-player path to call `_forfeitHeat` instead of a bare `continue`, so a heat that loses a player mid-resolution can no longer spin a synchronous infinite busy-loop (`registry-44-western-standoff/index.ts`).

### 6.3 Server — Shared tie-handling helpers

- ✅ **New `server/src/utils/ranking.ts`** — A shared, deterministic ranking module exporting `rankWithTies` (standard-competition "1224" ranking with an `ascending` option for "lower-is-better" keys like distance/time), `topTied` (all items tied for the top value), `topNWithTies`, `pickTopN` (exact-N advancement with a seeded Fisher–Yates tiebreak at the cut rank), `rankSorted` (multi-key ranking over a pre-sorted array via an `equal` predicate), and `pickTopNSorted` (multi-key exact-N with seeded tiebreak). This retires the "iteration order decides who advances" bug class (S11/S58) and the "only one of several tied players gets the winner bonus" class (S12/S13/S45/S48) at their root.

### 6.4 Server — Per-game tie / reconnect fixes

- ✅ **S9** — `registry-40-paint-match/colorUtils.ts`: `rankResults` now pre-sorts by (distance asc, score desc) then applies `rankWithTies(..., { ascending: true })`, so equally-accurate painters share a rank instead of being ranked by submission order.
- ✅ **S52 (paint-match)** — Added `onPlayerReconnected` migrating `roundData.currentMixes` and `roundData.submissions` from old→new sessionId.
- ✅ **S10 / S58 / S52 (shave-the-yak)** — Leaderboard `place` is now tie-aware via `rankWithTies`; heat advancement uses `pickTopN` (seed `bracketSeed + _stringSeed(heatId)`) so ties at the cut rank are broken deterministically, not by iteration order; `onPlayerReconnected` migrates `playerRounds`; added `_replaceBracketPlayerId` + `_stringSeed` (FNV-1a).
- ✅ **S13 (audio-overlay)** — Winner bonus now awards to *all* players tied at `maxVotes` via `topTied`; the single `winner` field is a deterministic first-by-playerId representative.
- ✅ **S12 / S49 (medical-story)** — `computePhasePoints` returns empty when `maxVotes <= 0` (S49) and awards runner-up points to *all* players tied at the second-highest vote count (S12).
- ✅ **S48 (medical-story)** — Broadcasts `phaseWinners` (the full tied set) alongside the existing `phaseWinner` representative in `ms_phase_result`.
- ✅ **S45 (lowball-marketplace)** — FM winner bonus now awards to all tied players via `topTied`.
- ✅ **S58 (fire-match-blow-shake)** — Round rank bonus is now tie-aware via `rankSorted` with a `samePerformance` equality predicate; advancement uses `pickTopNSorted`; added `_stringSeed`.
- ✅ **S11 / S52 (dont-get-caught)** — Advancement uses `pickTopNSorted` (survival: non-eliminated, then fewest catches, then lowest meter); `onPlayerReconnected` migrates `caughtThisRound` preserving the penalty; added `_replaceBracketPlayerId` + `_stringSeed`.
- ✅ **S11 / S52 (escape-maze)** — Advancement uses `pickTopNSorted` (escaped-by-order, then distance); `onPlayerReconnected` migrates `playerPositions`, `teams[].memberIds/roles/lastShakeAt`; added `_replaceBracketPlayerId` + `_stringSeed`.
- ✅ **S52 (word-build)** — `onPlayerReconnected` migrates `round.assignments` (with `.sessionId`), `round.teams[].playerIds`, and `pendingScores`.
- ✅ **S52 (grid-tap-colors)** — `onPlayerReconnected` migrates `phoneAssignments[].phoneId`, `playerGroups[][]`, and the active speed-tap map (key + `.playerId`).
- ✅ **S52 (sound-replication)** — `onPlayerReconnected` migrates `turnOrder[]`, the `attempts` map (with `.playerId`), and `pendingScores`.
- ✅ **S27 / S52 (tier-ranking)** — `onPlayerReconnected` migrates `round.chooserId`, `entryPlayersSubmitted`, `rankingsSubmitted`, `playerVotes`, `expectedEntryPlayerIds`, `expectedRankingPlayerIds`, and `pendingScores`, so a chooser who refreshes mid-category-pick can still submit and a refreshed player keeps their pending score.
- ✅ **S26 (High)** — Tier Ranking now enforces a server-side length cap on category (`MAX_CATEGORY_LENGTH=60`) and entry (`MAX_ENTRY_LENGTH=60`) strings, rejecting oversized inputs with an ack `reason`. The client's `maxlength=60` can be bypassed by a raw-WebSocket client; without this cap a multi-MB string would be replicated to every connected player (memory/bandwidth DoS). Constants live in `tierRankingLogic.ts`; guards in `_handleSetCategory` / `_handleSubmitEntry`.

*All server-side edits type-check clean (`npx tsc -p tsconfig.json --noEmit` → exit 0).*

### 6.5 Server — GammaRoom core (S14–S24, S51, S59–S66)

- ✅ **S14** — `_schedulePlayerSlotCleanup` timers are now tracked in a `_slotCleanupTimers` map and cleared in `onDispose`, so a deferred slot cleanup can no longer fire against a torn-down room (which previously kept the room object alive). Re-arming a pending cleanup for a session now clears the prior timer.
- ✅ **S17 / S18** — Added per-game `static minPlayers`/`maxPlayers` to `BaseGame` (and the `GameConstructor` type). `_startGame` now refuses to start when the connected-player count is below `minPlayers` or above `maxPlayers` (with a broadcast reason), so a host can no longer start with 1 player or grow a lobby unbounded. A hard `MAX_LOBBY_PLAYERS=16` cap is enforced in `onAuth` (fresh joins rejected with 4009; reconnects/reclaims still allowed).
- ✅ **S19** — `set_queue` now caps the queue length at 50 before filtering, so an authed host can't push an arbitrarily long array into the replicated `gameQueue`.
- ✅ **S20** — News-Broadcast media URLs (`previewUrl`/`playbackUrl`/`fallbackImageUrl`) are now scheme-validated via a new `safeMediaUrl` helper that accepts only `http:`/`https:` or site-relative URLs and collapses `javascript:`/`data:`/`file:` to empty (stored-XSS surface closed). `newsBroadcastLogic.ts`.
- ✅ **S21** — `customize_player`'s `iconBgColor` is now restricted to the editor's 12 preset swatches or a strict `#rrggbb`/`#rgb` hex (previously any ≤20-char string rendered as CSS `background-color`).
- ✅ **S22** — `audioOverlayObjectStore.storeClip` now enforces its own bounds: rejects empty/non-Buffer payloads and payloads over `MAX_CLIP_BYTES` (3 MB), and coerces non-audio `contentType` to `audio/webm` via an `ALLOWED_AUDIO_CONTENT_TYPES` allowlist. The store no longer trusts caller bytes/content-type.
- ✅ **S23** — Fast page-refresh reconnect no longer loops a 4003 reject through the whole grace window. A same-name join while the original is mid-grace now cancels the pending Colyseus reconnection (`client.leave(4007)`) in `onAuth`/`_onPlayerJoin` and reclaims the existing slot via the name-reclaim path. `PendingReconnect` now holds the `client` reference for this.
- ✅ **S24** — `gameMode` is now validated against the *selected* game's allowed modes via a shared `_allowedGameModesFor` helper (used by both `select_game` and `update_config`), so e.g. `team` is rejected while a non-maze game is selected.
- ✅ **S51** — `_startGame` race fixed: a synchronous `_startInProgress` re-entrancy guard prevents a double-Start or an `end_game_to_lobby` during the `await loadGame` from orphaning a second game instance. The guard is set at entry, cleared on every exit path, and also cleared by both reset paths (which the post-await re-check tests). A `loadGame` try/catch + post-await state re-check (`phase`/`game`/`_startInProgress`) abort cleanly on concurrent mutation.
- ✅ **S59** — Consented leaves now free the slot immediately via a shared `_removePlayerSlot` helper (migrate host if the leaver was host, notify the active game's `onPlayerDropped`, delete the player). Previously a consented leave left a permanent ghost slot (`disconnectedAt=0`) that neither reclaim nor cleanup could ever remove, and a consenting host bricked the lobby forever.
- ✅ **S60** — `role` is now validated strictly in `onAuth`: `"view_screen"` and the historical `"viewer"` alias route to the display-only path, `"player"` goes through the duplicate-name check, and any other string is rejected with 4006. A raw-WS client can no longer bypass the duplicate-name check with a bogus role.
- ✅ **S61** — `customize_player` is now throttled per client (min 500 ms between accepts via `_isCustomizeRateLimited`), bounding the ~2 MB replicated `iconDesign` amplification that the unratelimited path allowed.
- ✅ **S62** — `update_config`/`update_setup` numerics (`roundCount`, `timeLimitSecs`, `setupStep`) are now guarded by a `clampInt` helper that rejects non-finite/non-number input (returns `null`) before clamping, so msgpack NaN/strings can no longer write `NaN` into the replicated `GameConfig`/setup state.
- ✅ **S63** — `state.bracket` is now reset to a fresh `BracketState()` in both `_advanceOrResetToLobby` and `_resetToLobby`, so a completed bracket's rounds/heats no longer stay replicated into the lobby and the next (possibly non-bracket) game.
- ✅ **S64** — Room codes are now unique within the presence scope. `_generateUniqueRoomCode` claims the code via `presence.exists` (awaited — RedisPresence is async) and retries up to 12 times, with a roomId-suffixed fallback; `onCreate` is now async; the claim is released in `onDispose`. A duplicate code can no longer silently route players into the wrong room.
- ✅ **S65** — Multiple view screens are now tracked in a `viewScreenSessionIds` set; `viewScreenConnected` stays true while *any* TV is connected and only drops when the last leaves, with the representative `viewScreenSessionId` falling back to a remaining member. A newer TV disconnecting no longer blocks `requiresTV` games while an older TV is still live.
- ✅ **S66** — `config.ts` env parsing now uses a `parsePositiveIntEnv` helper that rejects malformed/empty/whitespace values (returns the fallback) instead of yielding NaN/negative, so a config typo can no longer break `allowReconnection(client, NaN)` / `setTimeout(NaN)`.
- ✅ **Q7 (partial)** — The server now accepts `"viewer"` as a view-screen alias alongside `"view_screen"`, unifying the wire/internal role values at the trust boundary (full shared `Role` type + client-side cleanup tracked under client tasks).

*All GammaRoom edits type-check clean and the full server suite passes (520/520).*

### 6.6 Server — RNG convention sweep (S1–S8, S25, S47, S53)

Every server game that reached for `Math.random()` / hand-rolled Fisher–Yates now uses the seeded RNG helpers in `server/src/utils/rng.ts` (`seededRng`, `seededShuffle`, `stringSeed`), per the `AGENTS.md` convention. Seeds are derived deterministically from `roomCode:round:tag` so a given room+round is reproducible (and so content-hash dedup of TTS is stable). A shared FNV-1a `stringSeed(value)` helper was added to `rng.ts` to consolidate the duplicated `_stringSeed` implementations.

- ✅ **S1** (odd-one-out) — role assignment uses `seededShuffle(players, stringSeed(\`${roomCode}:${round}:roles\`))`; prompt-pair pick uses `seededRng(stringSeed(\`${roomCode}:${round}:prompt\`))`.
- ✅ **S2** (tap-speed) — match duration and tiebreak winner use `seededRng` keyed on `roomCode:matchId:{duration|tiebreak}`.
- ✅ **S3** (hot-potato) — `_randomPlayer`/`_randomPlayerExcluding` take an `rng` from `seededRng(stringSeed(\`${roomCode}:${roundNum}:holder\`))`.
- ✅ **S4** (lowball) — item pick, auto-assign pick, and reveal shuffle all seeded per round/tag.
- ✅ **S5** (sound-replication) — player shuffle uses `seededShuffle` keyed on `roomCode:round:shuffle`.
- ✅ **S6** (word-build) — done-button index seeded per round+team (`roomCode:roundNum:done:${teamId}`).
- ✅ **S7** (grid-tap-colors) — tap sequence seeded per round+player (`roomCode:round:seq:${playerId}`).
- ✅ **S8** (paint-match) — `generateTargetColor`/`randomRGB` gained an injectable `rng` param (default `Math.random`, per the helper convention); the caller passes `seededRng(stringSeed(\`${roomCode}:${round}:target\`))`.
- ✅ **S25** (tier-ranking) — category chooser and suggestion pick seeded per round/tag.
- ✅ **S47** (medical-story) — role votes and random role assignment share one `seededRng(stringSeed(\`${roomCode}:${roundNum}:roles\`))`.
- ✅ **S53** (shave-the-yak) — `stringSeed` imported from `utils/rng`; `bracketSeed = stringSeed(\`${roomCode}:bracket\`)`; heat tiebreaks use `this.bracketSeed + stringSeed(heatId)`; local `_stringSeed` removed.

*tsc exit 0; vitest 520/520 (no regressions).*

### 6.7 Server — Timer / listener lifecycle leaks (S15, S16, S43, S44, S50, S57)

The recurring pattern across games: a wait-loop `setInterval` (and often its companion `setTimeout`) is created inside a `Promise` and self-clears on resolve, but is never registered with the game's tracked-timer set — so `teardown()` can't clear it. After teardown nulls the round/session state, the interval's condition goes permanently falsy and it ticks forever (a real busy-loop for helpers that iterate players, e.g. `_recordingEligiblePlayers()`). Fix: each affected game now keeps a `_extraIntervals` (and where needed `_extraTimeouts`) array, registers the handles on creation, and clears them in `teardown()`. (Node's `clearTimeout`/`clearInterval` are interchangeable on `Timeout` handles; dedicated interval arrays keep the types unambiguous.)

- ✅ **S15** (odd-one-out) — the final-voting-window poll interval + fallback timeout are now tracked and cleared in `teardown()` (game previously had no timer tracking at all).
- ✅ **S16** (audio-overlay) — all four wait helpers (`_waitForCategoryOrTimeout`, `_waitForAllSelectionsOrTimeout`, `_waitForRecordingOrTimeout`, `_waitForAllVotesOrTimeout`) now register their interval/timeout; `teardown()` clears them before nulling `session`, killing the post-teardown busy-loop.
- ✅ **S43** (hot-potato) — voting `checkInterval` now pushed to `_extraIntervals` and cleared in `teardown()` (the holder `timerInterval` was already cleared via `_clearTimerInterval`).
- ✅ **S44** (lowball) — `_waitForAllBidsOrTimeout` and `_waitForConditionOrTimeout` now track their interval + fallback timeout; `teardown()` clears both (bounds the previous up-to-182s FM-browse leak).
- ✅ **S50** (western-standoff) — `liveMonitorInterval` pushed to `extraIntervals` so `teardown()` clears it (Critical — previously a busy-loop on drop).
- ✅ **S57** (word-build) — confirm-phase `checkInterval` now tracked in `_extraIntervals` and cleared in `teardown()` (companion timeout was already in `_extraTimers`).

*tsc exit 0; vitest 520/520.*

### 6.8 Client — onMessage listener leak sweep (C9, C10, C22, C27)

Systemic fix for the client-side leak: ~30 game components (player + viewer/TV) called `room.onMessage(type, fn)` and discarded the returned unsubscribe function. In a multi-game playlist there is no full room-leave between games (only `wireRoom`'s `removeAllListeners` on a real leave clears them), so stale closures stayed bound across games and could run against destroyed component state if the server re-emitted that message type.

Applied the proven `NewsBroadcast`/`WesternStandoff` pattern to every leaking component: declare `interface Unsubscribe { (): void; }` + `let unsubs: Unsubscribe[] = []`, capture every `room.onMessage(...)` return into `unsubs`, and in `onDestroy` call `for (const unsub of unsubs) unsub(); unsubs = [];` (preserving all existing timer/animation/three.js/audio cleanup).

- ✅ **C9 (player)** — 15 components, 141 handlers: AudioOverlay, WantedAd, EscapeMaze, FireMatchBlowShake, LowballMarketplace, HotPotato, GridTapColors, ShaveYak, MedicalStory, SoundReplication, TapSpeed, PaintMatch, OddOneOut, TierRanking, WordBuild.
- ✅ **C9 (viewer/TV)** — 15 components, 120 handlers: HotPotatoTV, SoundReplicationTV, EscapeMazeTV, OddOneOutTV, LowballMarketplaceTV, AudioOverlayTV, TierRankingTV, GridTapColorsTV, PaintMatchTV, TapSpeedTV, WantedAdTV, ShaveYakTV, MedicalStoryTV, WordBuildTV, FireMatchBlowShakeTV.
- ✅ **C10** (ShaveYak player) — pointer listeners named and removed in onMount-return cleanup (in addition to the C9 fix).
- ✅ **C22** (NewsBroadcast player) — original reference template for the `unsubs` pattern (26 handlers).
- ✅ **C27** — `InstructionSlideshow` crossfade `transitionTimer` and `TapSpeed` eliminated-state `eliminatedTimer` are now tracked and cleared in `clearAutoAdvance`/`onDestroy`, so a destroy-mid-crossfade no longer schedules against a dead component.

*Client `tsc` (app/tsconfig.json) exit 0 for both sweeps. `svelte-check` is blocked repo-wide by a pre-existing top-level-`await` in `vite.config.ts` (affects all 882 files, including the reference templates); the only file-specific errors it surfaces are pre-existing and in files not touched by this work.*

### 6.9 TTS — "Harden first" (Part 2 §2.4) — T1, T2, T3, T5, T6, T9, T10, T11, T14, T15, T16

The hardening step is done while still on MinIO/MOSS (no Azure/R2 provisioning required). Go API (auth, dedup, idempotency, ordering, readiness, R2-readiness) + Python worker (deterministic synthesis, retention-from-completion, NoSuchKey) + Node (awaited clip deletes, opt-in sweep backstop).

**Go API (`tts/api-go/internal/app/`)**
- ✅ **T9** — Shared-secret bearer auth middleware (`TTS_API_SECRET`, empty = disabled for local dev). Applied structurally via `router.Group("", authMiddleware)`; `/healthz` + `/readyz` stay public for k8s probes; everything else (incl. `/metrics` and all `/tts/*`) gated. Constant-time compare; 401 `{"error":"unauthorized"}` on mismatch.
- ✅ **T10** — `handleCreateJob` rejects `len(text) > MaxTextLength` (`TTS_MAX_TEXT_LENGTH`, default 3000) with 400 `{"error":"text too long"}`, capping one abusive request from exhausting the Azure F0 monthly char budget.
- ✅ **T1** — Content-hash dedup: `{prefix}:hash:{contentHash}` → jobId index (`SET NX`). On create, if an existing ready/queued/processing job matches the hash it is returned (200) instead of re-synthesizing; stale index entries (job gone/expired/failed) are dropped before proceeding.
- ✅ **T15** — Idempotency key: `IdempotencyKey` on `CreateJobRequest` + `Job`; `{prefix}:idem:{key}` → jobId (`SET NX`). Looked up before dedup; on a hit the existing job is returned (200). The key is also stored on `Job` so `deleteJob` can clean the idem index (otherwise stale client-supplied keys would point at dead jobs forever).
- ✅ **T11** — `validateObjectSegment` rejects `.`/`..`/path-separator in room/round/player ids (400) before `buildArtifactKey`, so room-scoped deletion can't escape the prefix.
- ✅ **T5** — `deleteJob` now deletes the object first and preserves Redis state on any non-NoSuchKey object failure (adds the jobID to a `{prefix}:pending-object-deletions` set, returns `errPendingObjectDeletion`). `handleDeleteJob` → 202 `{"deleted":false,"pendingObject":true}` on pending, 200 on full delete. `handleDeleteRoomArtifacts` counts pending deletes separately (`pendingCount`). A `pendingObjectDeletionRetry` runs each cleanup tick to drain the pending set, so a transiently-failing delete is retried until it returns NoSuchKey. Fixes the orphaned-object-with-no-record leak toward R2's 10 GB cap.
- ✅ **T6** — `DeleteObject` treats NoSuchKey/404 as success (`isNoSuchKey` helper) — required for idempotent pruning on R2.
- ✅ **T16** — `/readyz` is now read-only (`BucketExists`, no Class A writes); the old write+delete probe is gated behind `/readyz?deep=1` (`DeepHealthcheck`).
- ✅ **R2 readiness** — `MINIO_REGION` config (default `us-east-1`, set `auto` for R2) passed to `minio.New`; `EnsureBucket` tolerates pre-provisioned R2 buckets (`BucketAlreadyOwnedByYou`/`BucketAlreadyExists` or a re-`BucketExists==true` treated as success).

**Python worker (`tts/worker/`)**
- ✅ **T2** — Deterministic synthesis by default: `TTS_DO_SAMPLE` default flipped to `False`, `TTS_RANDOM_SEED` defaults to `0` (was `None`). Documented that enabling sampling opts out of content-hash dedup. (For the Azure engine this is inherent.)
- ✅ **T3** — Retention from completion: `mark_ready` now extends `ExpiresAt` to `now + retention` (`TTS_RETENTION`, default 2h — reused from the Go env so operators set one knob), writes the new `expiresAt` into the stored job payload, and `ZADD`s the refreshed score into the `:expiries` ZSet (mirroring Go `SaveJob`). A job that queued for the whole retention window no longer expires before it's synthesized. The Go creation-time `ExpiresAt` is left as-is and overridden on success.
- ✅ **T6 (Python)** — `ObjectStore.delete` swallows `NoSuchKey`/`NotFound` (`is_no_such_key` helper) and re-raises anything else.

**Node (`server/src/`)**
- ✅ **T14** — Audio-overlay `teardown()` clip delete is now `await`ed with try/catch (warn on failure, no crash) instead of fire-and-forget `void deleteAudioOverlayClips(...)`; the `storedClipIds` snapshot/clear still runs synchronously before the await. Added an opt-in sweep backstop `startAudioOverlaySweep()` (`AUDIO_OVERLAY_SWEEP_ENABLED` default false; `AUDIO_OVERLAY_CLIP_TTL` 24h; `AUDIO_OVERLAY_SWEEP_INTERVAL` 1h; `AUDIO_OVERLAY_SWEEP_MAX_PER_RUN` 200) wired into `server/src/index.ts` boot — lists objects under the audio-overlay prefix and deletes those older than the TTL, capped per run (Class-A-light), `unref()`d. The R2 lifecycle rule (Layer 3) remains the authoritative backstop.

*Go: `go build`/`go vet`/`go test` all pass (new `harden_test.go` covers `validateObjectSegment`, `isNoSuchKey`, `isBucketAlreadyOwned`, `authMiddleware`; no redis/minio required). Python: `py_compile` clean (no python tests exist in-tree; the `mark_ready` Lua path needs a live Redis to exercise). Node: `tsc` exit 0; server `vitest` 520/520.*

### 6.10 TTS hardening — round 2 (T4, T7, T12, T17-T23, T26, T29-T34)

Round 2 split across two agents (Go API concurrency/queue correctness; Python worker lifecycle). Both `go build`/`go vet`/`go test` and `py_compile` exit 0; server `tsc` exit 0; full server `vitest` **581/581** (was 520; +61 bracket tests).

**Go API (`tts/api-go/internal/app/`)** — T4, T7, T17, T18, T21, T22, T23, T29, T30, T31, T34
- ✅ **T34** — `NewRedisStore` returns `(*RedisStore, error)`; `redis.ParseURL` failure is a hard error (no silent `TrimPrefix` fallback that drops auth/db/TLS).
- ✅ **T17** — `EnqueueJob` combines the 3× `ZRem` + `ZAdd` into one `TxPipeline` (atomic).
- ✅ **T18** — `CompareAndRequeue` backed by a registered Lua script: only requeues when `status==processing && leaseOwner==expected && leaseExpiresAt==expected`; on owner/expiry mismatch it returns 0 **without** touching the live `:leases` entry (so a freshly-renewed lease is never dropped). `expectedExpiresAt` rendered with `formatLeaseExpiresAtMilli` to match the Python worker's `isoformat(timespec="milliseconds")` Z format.
- ✅ **T31** — `UpdatePriorityCAS` Lua: always patches stored `priority`/`updatedAt` (re-`cjson.encode` preserving the active lease); only moves the queue member when status is `queued`/`failed_retryable`, preserving the worker's scheduled `runAt` backoff. Never clobbers a concurrent `mark_ready` with a stale `processing` snapshot.
- ✅ **T7** — `leaseRetryBackoff` = `min(max, base * 2^(retryCount-1))` (`TTS_LEASE_RETRY_BACKOFF_BASE`/`_MAX`, default 2s/30s), identical to the worker's `_retry_run_at`. `RetryCount` incremented once per lease loss in the recovery path.
- ✅ **T22** — `QueueDepth` via `ZCount(-inf, now]`; `refreshQueueDepthLoop` uses it.
- ✅ **T30** — `RemoveFromExpiries`; the expired-job and expired-lease loops `ZRem` stale ZSET members when the job key is gone, draining a larger follow-up batch when the whole batch was stale (200 stays default).
- ✅ **T29** — `handleUpdatePriority` uses `UpdatePriorityCAS` and returns a fresh `LoadJob`.
- ✅ **T4** — `handleGetArtifact` uses `http.ServeContent` (LastModified/Size, no fixed `Content-Length`) + a `loggingReadSeeker` for mid-read errors.
- ✅ **T23** — `Locale` + the 5 server-wide synthesis config fields (`SampleMode`/`DoSample`/`RandomSeed`/`MaxNewFrames`/`MP3BitrateKbps`) feed `hashContent` for dedup.
- ✅ **T21** — `DeleteRoomArtifactsResponse` gains `FailedCount`/`FailedJobIDs` (both `omitempty`) populated best-effort from `LoadJob`/redis errors.
- ✅ Tests — `leaseRetryBackoff`, `formatLeaseExpiresAtMilli`, `queueKeyIndex`, the two Lua script shapes, `hashContent` config inputs, and `FailedCount`/`FailedJobIDs` `omitempty` (no redis needed; miniredis deliberately not added to `go.mod`).

**Python worker (`tts/worker/`)** — T12, T19, T20, T26, T32, T33
- ✅ **T12** — `EncoderUnavailableError(FatalJobError)`; the missing-ffmpeg/lameenc branch in `audio.encode_mp3` raises it so the fatal handler marks `failed_final` immediately instead of burning the retry budget.
- ✅ **T32** — SIGTERM drain: `shutdown()` sets `stop_event` (stops *claiming*) but the heartbeat loop keeps *renewing* the in-flight lease until the job completes or `drain_timeout` (`TTS_WORKER_DRAIN_TIMEOUT`, default 120s) elapses, using a never-set `_drain_tick` cadence event (avoids busy-looping on the already-set `stop_event`). `run()` joins the heartbeat thread with a bounded timeout.
- ✅ **T20** — Removed the two pre-upload `is_lost` raises; they now log+proceed and let `mark_ready`'s ownership check decide (a Redis hiccup no longer throws away a finished waveform).
- ✅ **T19** — When `mark_ready` returns `None` (lease lost after upload), the worker best-effort deletes the just-uploaded artifact (via the T6 NoSuchKey-swallowing `object_store.delete`) and marks the job `failed_retryable` (not final) so it re-synthesizes cleanly.
- ✅ **T26** — `env_duration` clamps any negative duration to the fallback (s/ms/m/h); `env_duration_seconds` helper; `_retry_run_at` floors backoff at `RETRY_BACKOFF_MIN_SECONDS` (1.0).
- ✅ **T33** — `redis.Redis.from_url` passes `socket_timeout`/`socket_connect_timeout`/`health_check_interval` from config (`TTS_REDIS_*`, defaults 3s/3s/30s); a half-open connection can no longer block claim/renew/healthz.
- ✅ Tests — new `test_hardening.py` (15 stdlib unittests): `EncoderUnavailableError` classification, `env_duration`/`env_duration_seconds` clamping, config field population, `RETRY_BACKOFF_MIN_SECONDS`. (The runtime paths in `worker.py` need numpy/redis/lameenc/ffmpeg, absent in this env, so they are `py_compile`-clean and logic-reviewed but not unit-run here.)

### 6.11 Tournament bracket — core (Part 3 §3.4)

The fixed-tree bracket builder + resolver + schema landed (`server/src/utils/bracket.ts`, `server/src/schema/BracketState.ts`), with the legacy round-by-round API preserved verbatim alongside. **61 new tests** (`server/tests/bracket.test.ts`) cover every N in 2..20; full suite **581/581** (was 520).

- ✅ **Schema** — `Heat` gains `side`/`level`/`slot`/`nextHeatId`/`nextHeatSlot`/`advancerCount`; `BracketRound` gains `waveIndex`/`status`; `BracketState` gains replicated `totalWaves`/`championId` and a non-replicated server-only `seed` for the deterministic tiebreak. All existing fields/types preserved; `Match = Heat` alias retained.
- ✅ **Builder** — `chooseBand`/`solveOpening`/`splitSides`/`buildSideTree`/`buildFixedBracket` implement the §Governing Algorithm + Player Count Matrix. The 9/10/11 heavy side (p=5) emits a single wave-2 `3p→2` then a wave-3 1v1 side final; the lighter side finishing earlier is vacuously complete (`isWaveComplete`/`advanceWave` treat a side with no heat in a wave as complete), so the wait never blocks.
- ✅ **Tiebreak (S11 closure)** — `resolveHeatFixed` uses `pickTopN` → `rankWithTies` (standard-competition) with cutoff ties broken by `seededShuffle` keyed on `(state.seed ^ stringSeed(heatId)) >>> 0`; `lowerIsBetter` read from the first finisher. Verified: 3-way ties in 3p→2 advance exactly 2 deterministically across 20 trials; same `(playerIds, seed)` → identical tree.
- ✅ **Naming deviation (documented)** — live games import the legacy `resolveHeat(heat, advancingIds)`, so the new resolver is exported as `resolveHeatFixed` (same-name exports impossible). Legacy `resolveHeat`/`buildBracket`/`advanceBracket`/`buildRoundFromPlayers`/`getMatchPlayers`/`resolveHeat1v1` untouched.

**Remaining Part 3 work (not yet wired):** §3.3 wave runner (`advanceWave`/`isWaveComplete` integration into the room's phase transitions), §3.5 game wiring (TapSpeed/ShaveYak/FireMatch/EscapeMaze/DontGetCaught → call `resolveHeatFixed` + write advancers into `nextHeatId` slots), §3.6 TV/phone rendering of the fixed `left`/`right`/`center` tree from `room.state.bracket` (Schema-driven, no `room.send`; reuse the C7 roster clamp for 20-player brackets).

### 6.12 Client/UI fixes — round 2 (C1, C3, C5-C8, C12-C29)

Shared tie-aware client helper landed at `client/app/src/lib/ranking.ts` (`displayRank`/`rankOf`, standard-competition, mirroring server `rankWithTies`). `client/app/src/lib/permissions.ts`, `stores/theme.ts`, `shared/colyseusClient.ts`, `shared/types.ts`, and 12 screens/components edited. **Client `tsc` (app/tsconfig.json) exit 0** after every batch; server `tsc` exit 0; full server `vitest` 581/581.

- ✅ **C1 (🟠 High)** — `NewsBroadcastTV` now forwards `on:musictrackchange` (`GameScreen.svelte`), so its `dispatch("musictrackchange", {trackId: null})` reaches `App.onViewerMusicTrackChange` and the celebration track stops during broadcasts.
- ✅ **C21** — `WesternStandoffTV` given the same `on:musictrackchange` forwarder (forward-compat; same shape as C1).
- ✅ **C5** — Viewer `GameOverScreen` podium bar/label colors keyed off the player's resolved rank (`podiumColor`/`podiumLabelColor(rank)`), not the fixed visual slot — two players tied for 1st both render gold.
- ✅ **C6** — `RoundEndScreen` standings use `displayRank` (tie-aware), not `#{i+1}`.
- ✅ **C24** — Player `GameOverScreen` winner detection is now tie-aware: a partial tie for 1st (`topScorers.length > 1`) shows "Tied for First!" with co-winners instead of a single arbitrary winner; standings rows and `myRank` use `displayRank`/`rankOf`. Player `ScoreboardScreen` rows also switched to `displayRank`.
- ✅ **C13 (🟠 High)** — `MusicManager._syncImpl` clears `audio.src` (not just pause) on the terminal/error/!statePresent path, so a later `onUserInteraction` can't resume the stale track after a kick/disconnect. The transient `connecting` path pauses but keeps the track buffered.
- ✅ **C16** — `onMusicEnded` no longer early-returns on `loop === false`; the handler only fires for `loop:false` tracks (native looping suppresses `ended`), so it now actually replays them instead of being dead code that masked a replay bug.
- ✅ **C18** — `sync()` is serialized (`syncGen` + `syncChain`); the newest sync wins, older ones abandon via gen guards, and a raced `play()` is retried once if still current+paused. Back-to-back phase transitions no longer leave audio paused with a stale track.
- ✅ **C14** — Error overlay auto-returns to start after 4s via a centralized reactive timer (`errorReturnTimer`), so the join/host catch paths (which set `error` without a timeout) now match the "Returning to start…" text instead of requiring a click.
- ✅ **C17** — Saved-viewer auto-rejoin sets `connecting = true` before `viewerJoinRoom`, so the first viewer render shows "Connecting…" instead of flashing the manual join form.
- ✅ **C15** — `PlayerProfileEditor` removed the unguarded `$: if (!showNameField) { draftName = name; }` block; the draft now persists across visibility toggles (the name-prop-change guard already adopts external name changes).
- ✅ **C20** — `createProfilePreviewPlayer` spreads a new shared `DEFAULT_PLAYER_STATE` (`shared/types.ts`) instead of hardcoding every field, so a newly-required `PlayerState` field only needs adding to the default in one place.
- ✅ **C25** — `joinAsViewer`/`joinRoom` wrap the whole `getAvailableRooms` + `joinById` flow in `withConnectionTimeout`, so a stalled room-listing HTTP call is bounded by `ROOM_CONNECT_TIMEOUT_MS` (it previously ran unguarded before the timeout).
- ✅ **C26** — `stores/theme.ts` wraps `localStorage` access in try/catch (`safeGetTheme`/`safeSetTheme`) so a blocked-storage environment can't brick the SPA at import. Player `GameScreen` `gamma_control_mode` is now read via `loadControlMode` (try/catch + validated against the two valid modes, rejecting garbage casts) and written via `saveControlMode`.
- ✅ **C23** — `SoundReplication` now caches a fresh mic stream (`cacheMicStream`) and `stopMediaStream` keeps the cached consent stream alive (only stops tracks it owns), matching AudioOverlay/FireMatchBlowShake — later recording turns no longer re-prompt mid-game.
- ✅ **C28** — Viewer `GameScreen.draw()` uses a reactively-cached parsed tile array (re-parsed only when `state.mapTiles` changes) instead of `JSON.parse`-ing the 36×24 array every animation frame.
- ✅ **C29** — `IconDesignEditor` undo history capped at `MAX_HISTORY` (50) via `shift()` on overflow, so long drawing sessions don't accumulate hundreds of full deep clones.
- ✅ **C7** — Viewer `LobbyScreen` player list is bounded (`max-h-[55vh] overflow-y-auto`) and the room code/outer padding shrink when `densePlayerList` (≥13); viewer `GameScreen` HUD player list is bounded (`max-h-[40vh] overflow-y-auto`). A 20-player lobby now fits the locked TV viewport.
- ✅ **C8** — Server `generateTargetColor` now generates in-gamut targets via `mixToRGB(randomMix(rng))` (white/black biased low for saturation), so it can never request an unwinnable out-of-gamut colour like pure neon green/cyan; the client preview's RYB green corner is aligned to the server's 200 (was 128, diverging from the authoritative server mix). +2 paint-match tests (48 total).
- ✅ **C3** — Motion-permission session flag backed by `sessionStorage` (`gamma-motion-granted`) so a reload/auto-rejoin no longer re-prompted iOS motion consent. (The mid-game grant path — a reconnect directly into an in-progress game — remains lobby-only; the persisted flag removes the re-prompt for the common reload case.)
- ✅ **C12** — Concrete breakage fixed: added the 5 missing `.light` opacity overrides (`bg-slate-950/70`, `/95`, `bg-slate-900/40`, `/50`, `/70`) that NewsBroadcast used but the override list lacked. Added semantic theme utility classes (`.bg-app-surface`, `.text-app-primary`, …) backed by the existing CSS variables as the recommended migration target. **Full migration of existing hardcoded surfaces to the semantic vars is deferred as a QA-gated pass** — the solid slate/gray shades are already covered by the override list (so there is no current visible breakage), and a blind repo-wide surface migration needs visual verification to avoid regressions.

**Accepted as low-risk / by-design (not changed):**
- **C2** (Low) — music-override null-vs-undefined distinction works today; the `MusicManager` is not unit-testable in the client harness without a DOM/HTMLAudioElement mock. Behavior preserved.
- **C4** (Low) — `getCachedMicStream` already validates `readyState === "live"` and returns `null` for an OS-ended track, so the game falls back to `getUserMedia` (the documented behavior). No proactive refresh added; the existing fallback is the intended safety net.
- **C19** (Low) — `leavingVoluntarily` suppresses the "kicked" message for a genuinely voluntary leave; the rare race where the server sends 4001 in the same window as a voluntary leave is benign (the user is leaving anyway). Surfacing "kicked" to a user who just clicked Leave would be the worse behavior.

*Verification: client `tsc` exit 0; server `tsc` exit 0; server `vitest` 581/581 (incl. 48 paint-match, 61 bracket); `go build`/`vet`/`test` exit 0; `py_compile` exit 0; `python3 -m unittest test_hardening` 15/15.*

---

## 6.13 Infra / CI / compose / docs round (D/Q/H) — 2026-07-30

### Done (verified: `go build`/`vet`/`test` exit 0; operator tests green incl. 2 new)

- ✅ **D1** (High) — Operator no longer bakes the public `gamma`/`gammalocal` object-store creds into the binary. New `object_store_auth.go`: when no `spec.tts.objectStore.credentials.secretRef` is given, the operator provisions `<instance>-tts-object-store-auth` with random `accessKey`/`secretKey` and sources both the SeaweedFS server **and** all clients (server audio-overlay, TTS API, TTS worker) from it via `objectStoreCredEnvVars(...)`. This also fixes a latent mismatch where a user-supplied `secretRef` was used by clients but SeaweedFS still booted with the defaults. (`operator/internal/controller/{object_store_auth.go,object_store.go,server.go,tts.go,gammainstance_controller.go}`) + test `TestReconcile_ObjectStoreAuthGenerated`.
- ✅ **D2** (High) — Redis now authenticates. New `redis_auth.go`: operator provisions `<instance>-redis-auth` with a random 32-char password, runs `redis-server … --requirepass "$REDIS_PASSWORD"` (password injected via env from the Secret, never in the command), and embeds it in `REDIS_URL` (`redis://:<pw>@host/0`) for the server and TTS API/worker. Password is generated once and reused across reconciles. (`operator/internal/controller/{redis_auth.go,redis.go,server.go,tts.go,gammainstance_controller.go}`) + test `TestReconcile_RedisAuthEnforced`. Added `secrets` RBAC. *(Compose/`.env.example` still ship the literal defaults for local dev — flagged below.)*
- ✅ **D8** (High) — New `security.go` helpers (`restrictedPodSecurityContext`, `restrictedContainerSecurityContext`) apply restricted Pod Security to every managed workload: server (uid 1000), client (uid 101), redis (uid 999 + fsGroup 999), seaweed (uid 1000 + fsGroup 1000), TTS API (non-root), TTS worker (non-root). All set `runAsNonRoot`, `allowPrivilegeEscalation: false`, `drop: [ALL]`, `seccompProfile: RuntimeDefault`.
- ✅ **D10** (Medium) — SeaweedFS readiness/liveness probes switched from `HTTPGet /` (which returns 403/404 on the S3 port and crash-looped the store that gates the whole TTS stack) to `TCPSocket` on the S3 port.
- ✅ **D4** (High) — Server Dockerfile `USER node` (uid 1000); client Dockerfile switched to `nginxinc/nginx-unprivileged:1.25-alpine` (`USER 101`, listens 8080); TTS API Dockerfile adds a non-root `gamma` user + `USER gamma`. Operator `client.go` updated: container port + probes + Service targetPort → 8080 (Service still exposes :80).
- ✅ **D6** (Low) — Both app Dockerfiles switched `npm install` → `npm ci` (all workspace `package.json`s copied so the lockfile validates); reproducible, no drift.
- ✅ **D22** (Low) — Client nginx serves `/config.js` with `Cache-Control: no-store` so a CDN/browser can't cache a stale `serverUrl` across redeploys.
- ✅ **D24** (High) — Release now gates on CI: `release.yml` adds a `require-ci` job that polls the `ci.yml` run for the pushed SHA and refuses to release unless it concluded `success`; all release jobs depend on it (via `tag`).
- ✅ **D26** (Medium) — Release tag push no longer uses `--force` (can't clobber a published release tag); made idempotent for re-runs.
- ✅ **D27** (Medium) — Helm `values.yaml` operator image `pullPolicy: IfNotPresent` → `Always` (default tag is the mutable `:latest`). Operator-managed game pods don't set `pullPolicy`, so k8s already defaults to `Always` for `:latest`.
- ✅ **D30** (Medium) — Smoke test was POSTing to `…/matchmake/joinOrCreate/gamma` but the registered room is `gamma_room` (S03–S05 always failed). Fixed to `gamma_room`; S06 now uses the real `roomId` from S03 with a wrong roomCode so the server's own room-code check rejects it (was passing for the wrong reason).
- ✅ **H2** (Low) — `.gitignore` now ignores `__pycache__/`, `*.pyc`, `*.pyo`, pytest/mypy caches, egg-info.
- ✅ **Q1** (High) — Client unit tests now run in CI (new `lint-test-client` job running `npm run test --workspace=client/app`) and in root `npm test` (now runs server + client). E2E `needs` updated.
- ✅ **Q11** (Medium) — New `server/tsconfig.test.json` type-checks `tests/` (excluded from the build tsconfig); CI runs `tsc --noEmit -p tsconfig.test.json` so test type errors fail CI.
- ✅ **D29** (Low) — All CI jobs use `npm ci` instead of `npm install`.
- ✅ **D3-operator** (Medium) — New `tts_api_auth.go`: the operator provisions `<instance>-tts-api-auth` (key `token`, 32-char random, generated once and reused across reconciles) and injects `TTS_API_TOKEN` from it via SecretKeyRef into the TTS API Deployment and the gamma server Deployment (the worker never calls the API — verified against `tts/worker` — so it gets no token). Secret is reconciled before the TTS workloads and removed by `cleanupTTS` when TTS is disabled. (`operator/internal/controller/{tts_api_auth.go,tts.go,server.go,gammainstance_controller.go}`) + tests `TestReconcile_TTSAPIAuthGenerated`, `TestReconcile_TTSAPIAuthSecretRemovedWhenTTSDisabled`. *(The gamma server's TS TTS client sending the header is tracked separately.)*
- ✅ **D19-operator** (Medium) — New optional CRD field `spec.server.allowedOrigins` (`[]string`); the operator joins it with commas into the server Deployment env `ALLOWED_ORIGINS`. Empty/absent leaves the env unset so the server fails closed to same-origin. Deepcopy + both CRD copies regenerated. (`operator/api/v1alpha1/gammainstance_types.go`, `operator/internal/controller/server.go`) + tests `TestReconcile_AllowedOriginsEnv`, `TestReconcile_NoAllowedOriginsEnvByDefault`.
- ✅ **D7** (Low) — SeaweedFS filer/console port 9333 is no longer exposed: removed from the operator object-store Service (only the S3 API port remains) and from the compose published ports. `status.ttsObjectStoreConsoleEndpoint` is deprecated (always empty). (`operator/internal/controller/object_store.go`, `gammainstance_controller.go`, `docker-compose.yml`)
- ✅ **D9** (Medium) — All operator-managed pods now get Guaranteed QoS by default: new `guaranteedResources(spec, cpu, memory)` helper (`resources.go`) returns explicit `spec.<component>.resources` untouched, else fixed `requests == limits` defaults (server 250m/512Mi, client 50m/64Mi, redis 100m/256Mi — fits the 200mb default maxmemory —, seaweedfs 250m/512Mi, tts-api 100m/256Mi, tts-worker 1000m/2Gi). `k8s/examples/basic.yaml` documents the defaults. + tests `TestReconcile_DefaultResourcesGuaranteed`, `TestReconcile_SpecResourcesOverrideDefaults`.
- ✅ **D16** (Low) — ClusterRole `events` grant removed (controller has no `EventRecorder` and emits none); added `policy/poddisruptionbudgets` RBAC for D18 and the previously-missing `secrets` rule to the Helm chart (the kubebuilder markers already granted it). Kept in sync: `+kubebuilder:rbac` markers in `gammainstance_controller.go` and `helm/gamma-operator/templates/clusterrole.yaml`.
- ✅ **D17** (Low) — CRD canonical source is the `controller-gen` output in `k8s/crds/`; the Helm `templates/crds/` copy is generated from it by `make manifests` (guard + labels added programmatically). Verified byte-identical modulo the Helm guard/labels after regeneration; documented in `operator/AGENTS.md`.
- ✅ **D18** (Low) — New `pdb.go`: single-replica Redis and SeaweedFS get a PodDisruptionBudget with `maxUnavailable: 0` so a node drain blocks instead of evicting the only replica ungracefully (rolling updates bypass the eviction API and are unaffected). Wired into the reconcile after the Redis Service / object-store Deployment; object-store PDB removed by `cleanupSharedObjectStore`. `SetupWithManager` now `Owns(&policyv1.PodDisruptionBudget{})`. + test `TestReconcile_PodDisruptionBudgetsCreated`.
- ✅ **D20** (Low) — Server preStop drain `sleep 15` → `sleep 65` (covers `RECONNECT_GRACE_SECONDS` up to 60s) and `terminationGracePeriodSeconds` 60 → 90 so the grace period covers the drain plus shutdown. (`operator/internal/controller/server.go`; `TestReconcile_ServerDeploymentHasPreStopHook` updated.)

### Done — 2026-07-31 completion round (verified: server/client tsc exit 0; server vitest 633/633; client vitest 36/36; operator + tts/api-go go build/vet/test exit 0; playwright 12/12 retries 0)

- ✅ **H1** — Entire working tree (incl. all untracked wired-in files) committed via `git add -A` as the baseline commit before this round's work began.
- ✅ **Part 3 — Tournament bracket wiring (Task #10)** — DONE & VERIFIED (prior session; re-verified this round). §3.3 wave runner (`server/src/utils/bracket.ts` + `bracket-runner.test.ts`), wave timers cleared by `teardown()` (S14/S15/S16), S17 min-player gating in `GammaRoom._startGame`; §3.5 `bracketCapable` + `minPlayers`/`maxPlayers` on registry-03/04/14/17/19, `resolveHeatFixed` + advancers, `1v1_bracket` matchMode, S63 bracket cleared between games; §3.6 `BracketTV.svelte` wired into `viewer/registry.ts` + `viewer/GameScreen.svelte`. Plus a bracket e2e (`e2e/bracket-flow.spec.ts`). *(Only a human visual skim of BracketTV layout remains as QA.)*
- ✅ **D3** (Medium) — TTS API bearer auth end-to-end. Operator: `tts_api_auth.go` provisions `<instance>-tts-api-auth` (key `token`, 32-char random, reused across reconciles), injects `TTS_API_TOKEN` via SecretKeyRef into the TTS API and gamma server Deployments (worker consumes the Redis queue directly — verified — so it gets no token); secret removed by `cleanupTTS`. api-go: middleware requires `Authorization: Bearer $TTS_API_TOKEN` on all routes except `/healthz`/`/readyz` (constant-time compare; empty token = open + startup warning for dev). Server: `registry-45-news-broadcast/ttsApiClient.ts` sends the header when `TTS_API_TOKEN` is set. Compose/`.env.example` plumb the var. Tests on all three sides.
- ✅ **D19** (Medium) — CORS fail-closed. Server: `isOriginAllowed(origin, host)` in `config.ts` — no `Origin` header → allow (non-browser); `ALLOWED_ORIGINS` set → exact-list match; unset → same-origin only; never reflects arbitrary origins. Applied to HTTP CORS middleware and `GammaRoom.onAuth` WS check (rejects with `ServerError 4001`). Operator: CRD `spec.server.allowedOrigins []string` → comma-joined `ALLOWED_ORIGINS` env. Compose dev default `http://localhost:5173`.
- ✅ **D5** (Medium) — All base images pinned to real `tag@sha256:` digests (resolved via registry HTTP APIs, multi-arch manifest-list digests) in server/client/tts-api/tts-worker/operator Dockerfiles + compose (redis, seaweedfs).
- ✅ **D11/D12/D13/D14/D15** (Medium/Low) — Controller logic: transient child-reconcile errors now requeue with backoff via `transientError()` (no Failed phase); permanent spec errors go through `setFailedStatus()` and return nil (no more infinite backoff requeue). All status writes via `updateStatusWithRetry()` (`retry.RetryOnConflict` + fresh fetch). Finalizer `gamma.io/gammainstance-finalizer` deletes `data-<instance>-redis-*` PVCs on instance deletion. `removeCondition` allocates a fresh slice (no `[:0]` aliasing). Replica-cap consolidated into `capServerReplicas()` (validation, Deployment, HPA). + 6 new controller tests.
- ✅ **D25** (Medium) — CI `build-scan-images` job: builds all 5 images and scans with Trivy (HIGH,CRITICAL, exit-code 1, ignore-unfixed). `govulncheck` added to both Go jobs. `npm audit --audit-level=high` in the client job (root lockfile covers the client tree).
- ✅ **D28** (Low) — Operator image now built in CI (same `build-scan-images` matrix). envtest verified unnecessary: all controller tests use the controller-runtime fake client; documented in `operator/AGENTS.md`.
- ✅ **D31** (Medium) — Redis HA wording corrected everywhere: kubebuilder comments, both CRD copies, `docs/k8s-operator-design.md`, ADR-007. Now states Redis holds only room directory/presence + TTS queue; in-room state is pod-local; replicas capped at 1.
- ✅ **D21** (Low) — `.env.example` `TTS_API_URL` guidance rewritten (empty = TTS disabled/captions-only; compose auto-wires; bare-metal dev → `http://localhost:8090`); documented optional `TTS_API_TOKEN` and `ALLOWED_ORIGINS` dev default added.
- ✅ **D2/D1-compose** (Low) — Prominent "LOCAL DEVELOPMENT ONLY — DO NOT DEPLOY" banner in `docker-compose.yml` + inline warnings at the literal object-store creds and passwordless Redis; matching warnings in `.env.example`. Also fixed compose client port mapping `5173:80` → `5173:8080` (D4 moved the image to nginx-unprivileged:8080 — compose client was broken).
- ✅ **D23** (Low) — Single coordinated shutdown handler for SIGTERM **and** SIGINT in `server/src/index.ts`: re-entry guard, stops the audio-overlay sweep, awaits `gameServer.gracefullyShutdown()` (10s bound), then `shutdownTelemetry()` (telemetry no longer registers its own handlers; audio-overlay's own SIGTERM handler removed).
- ✅ **Q2** (Medium) — `server/tests/sound-replication.test.ts`: 22 tests covering input gating, retries, audio cap, scoring, turn order (seeded), timeout auto-submit, reconnect migration, teardown.
- ✅ **Q3** (Medium) — `news-broadcast-tts-client.test.ts` (11 tests, stubbed fetch: request shapes, errors, timeout, bearer header) + `news-broadcast-tts-flow.test.ts` (11 tests, mocked client: submit/poll/timeout fallback `captionsOnly`, artifact attach, cleanup).
- ✅ **Q4** (Medium) — New e2e specs: `bracket-flow.spec.ts` (Tap Speed 1v1 bracket → champion), `reconnect.spec.ts` (mid-round + lobby reload rejoin), `voting-flow.spec.ts` (Tier Ranking category → entries → tier vote → results). Shared `e2e/helpers.ts`. Full suite 12/12, retries 0. *(TTS e2e intentionally uncovered — no TTS stack in the e2e env.)*
- ✅ **Q5** (Low) — Flaky e2e assertions hardened: swallowed `.click()` replaced with state-based `confirmInstructions()`, fixed sleeps + `?? "99"`/`?? "0"` fallbacks replaced with `toHaveText`/`expect.poll` numeric waits, `retries: 0` (was 2 on CI — retries mask intermittency), T06 scoreboard timeout given real headroom (25s → 45s; ~23s observed serial).
- ✅ **Q7** (High) — Shared `Role`/`ClientRole` types + `toWireRole()` in `client/shared/types.ts`; `ROLE_PLAYER`/`ROLE_VIEW_SCREEN` constants used by `colyseusClient.ts`, `roomConnector.ts` (`SessionInfo.role: ClientRole`), `App.svelte`, and mirrored in `GammaRoom.ts` (`"viewer"` kept as accepted legacy alias).
- ✅ **Q8** (Medium) — Server-side dead `requiresSecondaryDisplay` removed from `BaseGame` + all 18 game statics + docs. The client `GameMeta` flag was *not* dead (drove lobby "Requires a TV" gating) — renamed to `requiresTV` (one concept, one name) instead of deleted.
- ✅ **Q9** (Medium) — Both halves. Client: registry-14 fields quarantined, `disconnectedAt` drift fixed, and `server/tests/client-shared-mirror.types.ts` gives a compile-time link (`tsc -p tsconfig.test.json` fails on mirror/schema drift). Server: the 5 registry-14 fields (`x/y/isDetected/detectionMeter/timesCaught`) moved off global `PlayerState` into new `DontGetCaughtPlayerState` replicated via `RoomState.dgcPlayers` (same pattern as `guards`); registry-14 game, `GammaRoom` lobby reset, both GameScreens, and the mirror updated; two dead `p.x/p.y` writes in registry-04 removed.
- ✅ **Q12** (Low) — `.eslintrc.json` no longer ignores `*.test.ts`/`client/shared/**`; TS-parser overrides added for both. 0 errors on newly covered files (warnings left at the project's deliberate warn level).
- ✅ **Q13** (Low) — `e2e/tsconfig.json` + `scripts/tsconfig.json` added; root `npm run typecheck:e2e` script; wired into CI e2e job.
- ✅ **H3** (Medium) — `docs/architecture.md` corrected against the code: Svelte 4 + Vite + Tailwind + Three.js (Phaser removed), server as sole authority (`requiresTV` only), server-generated room codes, phase union matches `RoomState`, no false "TV-only Schema" claim.
- ✅ **T28 / Part-2 R2 code blockers** — Verified (1) `EnsureBucket` tolerates `BucketAlreadyExists`/`BucketAlreadyOwnedByYou`, (2) `DeleteObject` treats `NoSuchKey` as success, (3) `/readyz` read-only (deep probe behind `?deep=1`) — all landed in a prior hardening round. Implemented (4): startup lifecycle rules (`gamma-expire-<bucket>`, best-effort, never fails boot) expiring TTS artifacts and audio-overlay clips; new config `MINIO_LIFECYCLE_EXPIRY_DAYS` (default 1, 0 = disable), `AUDIO_OVERLAY_OBJECT_STORE_BUCKET`, `AUDIO_OVERLAY_OBJECT_STORE_PREFIX`. Unit-tested rule construction.

### Remaining (not yet done)

- **Part 2 — Azure TTS + Cloudflare R2 migration (Task #9):** all repo-side code blockers are done (see ✅ T28 above). The actual engine/store swap requires **external provisioning** — R2 bucket + API token, Azure F0 key — which cannot be done from the repo. Config/env touchpoints are documented in Part 2 §2.6.
- **Human QA skim of `BracketTV.svelte` visual layout** (recommended before shipping bracket; code is fully tested).

*End of report.*
