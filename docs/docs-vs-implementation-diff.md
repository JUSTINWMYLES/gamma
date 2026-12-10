# Docs vs. Implementation Diff — Gamma

**Status:** For review. No code changes were made for this document (per the "documentation only" instruction).
**Date:** 2026-08-09
**Base:** working tree at `main` (`8fe47f9` + uncommitted audit fixes)
**Scope:** every game design doc in `docs/registry/` and `docs/registry-*-design.md` compared against the implementation (server plugin, client phone/TV screens, GameMeta, instructions).

---

## How to read this

- **Severity:** `CRITICAL` = wrong behavior / exploitable in normal play; `MAJOR` = a real defect or a designed feature that does not exist in code; `MINOR` = cosmetic / stale copy / edge case; `INFO` = observation, no action needed.
- Each entry below is a **doc-vs-code** difference. The "Suggested resolution" is a direction for you to action, not a change I made.
- Games with no diffs found are listed as **Clean**.

---

## 1. Summary

| Registry | Game | Implemented? | Diff status |
|---|---|---|---|
| registry-01-photo-shape | Photo Shape | ❌ No server plugin | Unimplemented (see §4) |
| registry-02-balance-game | Balance Game | ❌ No server plugin | Unimplemented |
| registry-03-tap-speed | Tap Speed | ✅ | Diffs — see §2.1 |
| registry-04-escape-maze | Escape Maze | ✅ | Diffs — see §2.2 |
| registry-05-skateboard-balance | Skateboard Balance | ❌ | Unimplemented |
| registry-06-sound-replication | Sound Replication | ✅ | Diffs — see §2.3 |
| registry-07-hot-potato | Hot Potato | ✅ | Diffs — see §2.4 |
| registry-08-ball-rolling | Ball Rolling | ❌ | Unimplemented |
| registry-09-tilt-replication | Tilt Replication | ❌ | Unimplemented |
| registry-10-grid-tap-colors | Grid Tap Colors | ✅ | Diffs — see §2.5 |
| registry-11-tier-ranking | Tier Ranking | ✅ | Diffs — see §2.6 |
| registry-12-dice-roll | Dice Roll | ❌ | Unimplemented |
| registry-13-last-to-get-instructions | Last to Get Instructions | ❌ | Unimplemented |
| registry-14-dont-get-caught | Don't Get Caught | ✅ | Diffs — see §2.7 |
| registry-15-basketball-drop | Basketball Drop | ❌ | Unimplemented |
| registry-16-tie-shoelace | Tie Shoelace | ❌ | Unimplemented |
| registry-17-fire-match-blow-shake | Fire Match (Blow & Shake) | ✅ | Diffs — see §2.8 |
| registry-18-slap-run | Slap Run | ❌ | Unimplemented |
| registry-19-shave-the-yak | Shave The Yak | ✅ | Diffs — see §2.9 |
| registry-20-odd-one-out | Odd One Out | ✅ | Diffs — see §2.10 |
| registry-21-phone-notes-song | Phone Notes Song | ❌ | Unimplemented |
| registry-22-audio-overlay | Audio Overlay | ❌/✅ | **Numbering mismatch** — doc at 22, impl at 26 (§3.2, §2.12) |
| registry-23-dad-joke-mess-up | Dad Joke Mess Up | ❌ | Unimplemented |
| registry-24-meme-silly-poses | Meme Silly Poses | ❌ | Unimplemented |
| registry-25-lowball-marketplace | Lowball Marketplace | ✅ | Diffs — see §2.11 |
| registry-26-audio-overlay | Audio Overlay | ✅ | Diffs — see §2.12 |
| registry-26-phone-stack | Phone Stack | ❌ | **Empty doc file** — see §3.2 |
| registry-27-word-build | Word Build | ✅ | Aligned — see §2.13 |
| registry-28-wanted-ad | Wanted Ad | ✅ | Diffs — see §2.14 |
| registry-29-space-invaders | Space Invaders | ❌ | Unimplemented |
| registry-30-top-down-race | Top Down Race | ❌ | Unimplemented |
| registry-31-car-jump | Car Jump | ❌ | Unimplemented |
| registry-32-whackamole | Whack-a-Mole | ❌ | Unimplemented |
| registry-33-partner-maze | Partner Maze | ❌ | Unimplemented |
| registry-34-stack-em | Stack 'Em | ❌ | Unimplemented |
| registry-35-bird-flight | Bird Flight | ✅ | New (see docs/registry/registry-35-bird-flight.md) |
| registry-36-balance | Balance | ❌ | Unimplemented |
| registry-37-pizza-parlor | Pizza Parlor | ❌ | Unimplemented |
| registry-38-a-bad-day | A Bad Day | ❌ | Unimplemented |
| registry-39-patient-operation | Patient Operation | ❌ | Unimplemented |
| registry-40-paint-match | Paint Match | ✅ | Diffs — see §2.15 |
| registry-41-hot-dog-shop | Hot Dog Shop | ✅ | New (see docs/registry/registry-41-hot-dog-shop.md) |
| registry-42-pump-gas | Pump Gas | ❌ | Unimplemented |
| registry-43-medical-story | Medical Story | ✅ | Diffs — see §2.16 |
| registry-44-western-standoff | Western Standoff | ✅ | Diffs — see §2.17 |
| registry-45-news-broadcast | News Broadcast | ✅ | Diffs — see §2.18 |

**Headline numbers:** 20 games implemented (18 audited, plus Bird Flight and Hot Dog Shop built new); 25 design docs have **no server plugin**; 2 structural doc gaps (empty `registry-26-phone-stack.md`, `registry-22`↔`26` numbering mismatch); registry index (`docs/registry.md`) and `server/src/games/AGENTS.md` stop at registry-43.

---

## 2. Implemented games — per-game diffs

### 2.1 registry-03-tap-speed

1. **Win condition** — DOC: "first to 100 taps wins the match." CODE: each match ends on a 5–20 s timer; winner is the higher tap count. The "first to 100" phrasing is approximate, not enforced. **Suggested resolution:** reword the doc.
2. **Debounce** — DOC/header comment: "Minimum 50 ms between taps." CODE: `TAP_DEBOUNCE_MS = 25` (`index.ts:52`), doubling the documented ceiling (~40 taps/s). **Resolution:** align the constant and the comment.
3. **Round structure / bracket** — DOC describes the older `buildBracket` shape; CODE uses the shared fixed-tree `buildFixedBracket` with opening **3-player heats**, 2–4 waves by entrant count, a practice round, and inter-match delays. **Resolution:** doc update.
4. **Scoring visibility** — DOC 100 win / 1 per tap / 500 champion / 200 runner-up matches the code, but points are banked in `pendingScores` and only applied at tournament end (`index.ts:334, 933`), so the live scoreboard reads `0` for everyone during play (`TapSpeedTV.svelte:632`). **Resolution:** note in the doc, or stream per-match deltas.
5. **3-player heat instructions** — `TapSpeed.instructions.json` describes head-to-head knockout only; never mentions 3-player heats. **Resolution:** add a heat slide.
6. **Added scope not in doc:** practice round; seeded tie-break advancement (S58); `tap_bracket_init` broadcasts `{ totalWaves }` but both clients read `data.totalRounds` → "X players · undefined rounds" banner (`TapSpeed.svelte:133`, `TapSpeedTV.svelte:123`). **Resolution:** fix the payload or the readers (this one is a genuine display bug worth fixing in code).

### 2.2 registry-04-escape-maze

1. **Maze size** — DOC: "12×8 cells → tile map of 25×17 tiles" (`registry-04-escape-maze.md:111`). CODE: 14×10 cells → 29×21 tiles (`index.ts:57-59,70-71`). **Resolution:** update the doc's Implementation Notes.
2. **Team-mode trigger + player counts** — DOC: teams of 4 "when there are 4, 8, 12, 16, or 20 players"; "Required Inputs: touch, optional accelerometer." CODE: `maxPlayers=16`; team mode additionally requires **every** active player to have granted motion (`index.ts:256-271`), else silent fallback to individual. **Resolution:** doc states max 16 and the all-motion requirement + fallback.
3. **Control scheme** — DOC: "swipe-to-move or on-screen joystick; optional tilt." CODE: individual = **four triangular tap-zones** + keyboard (`EscapeMaze.svelte:189-211`); team = shake or button. Also GameMeta `detailDescription` (types.ts:366) claims "Tilt, swipe, or tap" with the maze "on each player's phone" — the maze is TV-only, no tilt. **Resolution:** reword doc + instructions + GameMeta copy (the instructions slides at lines 16/55 also say swipe/joystick).
4. **Round duration** — DOC: "Round duration: 60 seconds." CODE: hard-coded 60 (`index.ts:76`); the lobby **Time Limit (s)** slider (`gameConfig.timeLimitSecs`, 10–300) is silently ignored for this game. **Resolution:** decide whether the game honours the slider; if yes, use `timeLimitSecs` (default 60) like DGC.
5. **Feature in code not in doc:** bracket mode, per-round maze regeneration, WALL_REMOVAL_RATIO loops + shortcut carving. **Resolution:** backfill doc.
6. **GameMeta/detail drift:** "swipe/tilt/maze-on-phone" copy (see #3). **Resolution:** correct `types.ts:366`.

**Status 2026-12:** rows 1–6 resolved. The registry doc documents the growing mazes (10×7 → 14×10 cells), the all-motion 4/8/12/16 team rule and fallback, the tap pad with hold-to-repeat, the honoured time limit (default 60 s) and no bracket mode (removed). GameMeta copy is corrected in types.ts.

### 2.3 registry-06-sound-replication

**Status 2026-12:** rows 1–5 resolved — 4-clip library (no category pick), the phone sends a 25 Hz loudness envelope (audio only for playback), scoring compares it with each clip's measured envelope (shape/timing/clean), timings follow each clip, constants documented in the registry doc.

1. **Single sound vs library** — DOC: "Random user selects category (or category is auto-selected)"; "Sound library (short target clips)." CODE: no category selection; target is hardcoded `"whoosh"`, only `audio/whoosh.flac` exists (`index.ts:228, 480`). Contradicts GameMeta `detailDescription` "Multiple rounds with increasingly tricky sounds" (types.ts:380). **Resolution:** implement a sound library + category selection, or trim the doc/GameMeta to a single-sound MVP.
2. **Privacy / feature extraction** — DOC: "record locally and upload only the minimal representation… consider on-device feature extraction." CODE: the phone uploads full base64 WebM audio (10–50 KB/turn; server cap 500 KB). **Resolution:** document the raw-audio transfer as an accepted trade-off, or move feature extraction client-side.
3. **"Perceptual similarity"** — DOC: "MFCCs, spectral centroid… pitch, timbre, rhythm." CODE: hand-rolled WebM frame-size energy envelope + cosine similarity (20-window). Not perceptual; scores won't reliably track perceived likeness. **Resolution:** accept as MVP and say so, or adopt a real DSP/embedding path.
4. **Target duration** — DOC implies ~1.5 s target ("1–5 s" recording). CODE: `TARGET_FEATURES.durationSecs = 1.5` but the actual file `whoosh.flac` is ~0.43 s — a *perfect* imitation scores ~5.7/20 on duration. **Resolution:** regenerate target features from the real file or replace the file with a ~1.5 s clip.
5. **Added scope not in doc:** +50 participation / +200 closest-match bonuses, retry cap 1, two-round default, hardcoded 5 s playback (vs 0.43 s audio — ~4.5 s of silence in playback). **Resolution:** document scoring constants and the playback window.
6. **Metadata:** server `requiresSameRoom=false` vs GameMeta `requiresSameRoom=true`; and `requiresTV=false` on both although only the TV plays the target sound (with no view screen the game is inaudible/unplayable, yet `_startGame` won't block). **Resolution:** align — this game is inherently same-room and needs a TV (or phone-side audio).

### 2.4 registry-07-hot-potato

1. **Core mechanic** — DOC state machine `idle→holding→passing→eliminated` and "pick between the two users who could have been holding it." CODE: a **redesigned mechanic** — ONE phone is the potato for the whole round, *all* players vote on holder vs receiver; no elimination; rounds repeat; scoring +50/−50/+25. **Resolution:** rewrite the doc to match the implemented mechanic (this is the largest doc-vs-impl gap in the game).
2. **Protocol** — DOC message shape `{fromId, toId, timeRemaining}` / "fast low-latency discovery." CODE: manual physical pass, `potato_*` messages. **Resolution:** update the doc's protocol/state-machine sections.
3. **Dropped scope** — DOC: "timer UI and vibration cues", "pass detection", "feedback: vibration + sound on selection and imminent explosion." CODE: vibration on selection/explosion; `SOUND_PLACEHOLDER` comment, **no actual explosion audio** (`HotPotato.svelte:175-180`). **Resolution:** add the explosion asset or document the placeholder.

### 2.5 registry-10-grid-tap-colors

1. **Concurrency vs sequential** — DOC: "one phone at a time… every player completes the full random sequence" (single-player). CODE: **concurrent groups** — 2 at a time for 8–15 players, 4 for 16+ (`index.ts:176`; `gridTapLogic.ts:32-36`). The concurrency is undocumented *and* collision-prone in the shared-grid design (a tap resolves the first matching active state and `return`s, stalling the other player until the 20 s cap; `grid_tap_confirmed` goes to the tapped phone's owner, not the active player). **Resolution:** either update doc + instructions slide 4 to "groups race head-to-head" **and** fix the shared-grid collisions, or remove concurrency (`concurrentPlayerCount = 1`).
2. **Client progress bug under concurrency** — `GridTapColors.svelte:148` early-returns unless `data.playerId === activePlayerIds[0]`, so in a 2–4 player group every player except the first ignores their own tap confirmations (stale progress). Also `GridTapColorsTV.svelte:142-151` blanket-unlights all non-matching phones, so the TV can never show two lit phones at once. **Resolution:** key on `me?.id` and only update `data.phoneIndex`.
3. **Grid-setup timeout** — DOC: "120-second timeout for grid setup confirmation." CODE: `GRID_READY_TIMEOUT_MS = 20_000` (`index.ts:76`). **Resolution:** align (code to 120 s or doc to 20 s).
4. **maxPlayers 32 vs lobby cap 16** — GameMeta `maxPlayers: 32` (types.ts:497) is unreachable: `GammaRoom.MAX_LOBBY_PLAYERS = 16` rejects joins at 16. The 17–32 grid layouts (`gridTapLogic.ts:325-338`) and the doc's "16+ → 4 at a time" are dead code. **Resolution:** set `static maxPlayers = 16` and update the concurrency table, or raise the lobby cap.
5. **`timeLimitSecs` overloaded as tap count** — CODE uses `gameConfig.timeLimitSecs` as the *total taps* (`index.ts:164-169`); the default 60 falls outside [3,20] and silently resets to 10. A host setting "Time limit" to 8 changes taps to 8 with no time limit applied. **Resolution:** add a dedicated `totalTaps` config field.
6. **Mode 2 dead code** — GameMeta tags advertise "memory" and the server header promises "Mode 2 – Color Sequence Memory," but `generateColorSequence`/`scoreColorSequenceRound`/`countSequenceErrors` are fully implemented and **never called** (`gridTapLogic.ts:201-284`). **Resolution:** implement Mode 2 or remove the helpers/tags/header text.
7. **Instructions** — slide "One Player at a Time" directly contradicts implemented concurrency. **Resolution:** update the slide (part of #1).

**Status 2026-12:** rows 3 (placement now 90 s with a countdown and "Phones are ready"), 5 (taps fixed at 10, shown as a lobby row), 6 (memory mode removed) and 7 (slide 4 rewritten) resolved.

### 2.6 registry-11-tier-ranking

1. **Skip threshold** — DOC: round is skipped when "fewer than 2 unique entries are collected." CODE: skips only when `entries.length < 1` (`index.ts:179`), so a single valid entry proceeds to ranking with one item. **Resolution:** align (skip when `< 2` or fix the doc).
2. **Doc claims match on everything else** — statics, GameMeta, instructions, pacing (chooser 30 s → entries 30 s → ranking 90 s → reveal) all match. **Clean otherwise.**

**Status 2026-12:** row 1 resolved (rounds with fewer than 2 entries are skipped). Consensus changed to "top tier(s) with 2+ votes, ties count", one function for display and scoring; the lobby time limit now sets the ranking window (default 90 s). The registry doc is updated.

### 2.7 registry-14-dont-get-caught

This game's `docs/registry-14-design.md` describes a **different game** to what ships. The registry doc `docs/registry/registry-14-dont-get-caught.md` is closer but still has gaps.

1. **Map** — DOC: 16×10 map with bush(2)/crate(3) hiding tiles. CODE: 36×24 **fixed** map, `HIDE_TILE_IDS = new Set()` (`tilemap.ts:19-26`), `isHidingSpot` always false. The hiding mechanic, tile legend, and symmetric-layout rationale describe a game that no longer exists. **Resolution:** rewrite the design doc for the no-hiding fixed-map design.
2. **Guard count & patrol** — DOC: "single server-side entity" following a fixed 6-waypoint loop. CODE: **6 guards** with seeded coverage-wander destinations; the fixed `PATROL_PATH` is used only by tests. **Resolution:** doc rewrite; consider removing the unused patrol-path exports.
3. **FOV** — DOC: `FOV_HALF_ANGLE = π/3` (120° cone). CODE: `Math.PI / 4` (90° cone, `index.ts:92`; overrides the los.ts default). **Resolution:** pick one value; update the doc.
4. **Detection model** — DOC: +4/tick with hiding overriding LOS to −2. CODE: base 2/tick × proximity multiplier (1–3×) × direct-LOS 4× boost, −2 decay, **no hiding**. **Resolution:** doc rewrite to the proximity/direct-LOS model.
5. **Hide mechanic** — DOC: Hide button effective on bush/crate tiles; `{ action: "move" | "hide", ... }` input. CODE: only `{ action: "move", dx?, dy? }` — no hide action anywhere. **Resolution:** delete from doc or implement.
6. **Chase exit condition** — DOC: guard returns to patrol when the target's meter drops to 0 (they hid). CODE: chase persists until catch, disconnect, or path blockage — a chase is a guaranteed catch at chase speed (~5.1–5.6 vs player ~3.0 tiles/s). The `lastKnownPos` investigation path is dead code in normal play. **Resolution:** document chase-as-guaranteed-catch, or add a "lost sight for N ticks → investigate" transition.
7. **Elimination scope** — DOC: "eliminated for the rest of the round." CODE: eliminated for the **rest of the game** in FFA mode (rounds 2–3 re-use the elimination; `_checkRoundEnd` ends early if all active players are eliminated). **Resolution:** pick round-scoped or game-scoped; update doc + GameMeta copy ("three strikes and you're out" reads game-scoped).
8. **Adaptive difficulty multiplier** — DOC: speed-up ×1.2. CODE: ×1.15 (`index.ts:428`). **Resolution:** align.
9. **Player count** — DOC: "2–8 players." CODE: 1–12. **Resolution:** update doc.
10. **Player state location** — DOC: per-player fields on `PlayerState` (`player.x`, `player.y`, `player.isHiding`…). CODE: quarantined on `RoomState.dgcPlayers` keyed by sessionId. **Resolution:** update doc (invisible to users).
11. **GameMeta copy** — `types.ts:407-409`: "reach the exit", "investigate sounds", "More guards each round", "the map gets trickier." The game has **no exit**, **no sound investigation**, guard count is constant (6), and the map is fixed (seed ignored). **Resolution:** correct the copy.
12. **Feature in code not in doc:** coverage wander with global recency dispersion, per-guard speed variance, alert exclamations, player-player push-apart, BFS with map-size budget, bracket mode.

### 2.8 registry-17-fire-match-blow-shake

1. **Doc title / mechanic inversion** — DOC title: "Match Fire (Blow & Fan)"; one-liner: "blow into the mic to *extinguish*." CODE: the blow stage **grows** the flame (fire intensity rises); extinguish is a separate 4th stage. The one-liner describes the inverse mechanic. **Resolution:** fix the doc title + one-liner.
2. **Strike count** — DOC: "strike 10 times." CODE: base target **12** (`index.ts:60-70`), escalating +3/round. **Resolution:** align.
3. **Scoring vs "finishing wins"** — DOC: "fastest overall time wins." CODE: `finished ? 100 : stagesCompleted * 20` + rank bonus `(n-rank+1)*15`. With n=5, a non-finisher who completed 3 of 4 stages (60+75=135) **outscores a slow finisher** (100+15=115). The scoreboard violates the doc's finish-wins intent (bracket advancement is unaffected — it uses the composite finisher score). **Resolution:** reweight (e.g. finishers always beat non-finishers) or document the trade-off.
4. **Round structure / modes** — DOC: one 4-stage round. CODE: multiple rounds (targets escalate) **plus a 1v1 bracket mode** with waves + practice. **Resolution:** doc update.
5. **Instructions "team effort"** — `FireMatchBlowShake.instructions.json` slide 2: "Work together to build the ultimate bonfire!", slide 3: "Team effort gets bonus points!" The game is strictly individual FFA — no team, no team bonus. **Resolution:** rewrite the slides.
6. **Dropped doc scope** — DOC's "fan" input path: no explicit fan input exists (blow doubles as the fan). **Resolution:** doc note.
7. **Doc has no scoring table** while code = completion bonus + rank bonus; blow/shake contribution is only a tie-break. **Resolution:** document the scoring.

### 2.9 registry-19-shave-the-yak

1. **Nudge mechanic is broken end-to-end** — DOC: off-target swipes nudge the yak (moving the target makes it harder). CODE: (a) `rot = (sdx*ndy − sdy*ndx)` is algebraically **always 0**, so the rotation sign is constant (`index.ts:451-455`) — clockwise-vs-counterclockwise intent is dead; (b) the phone drops the translation — `onYakNudge` (`ShaveYak.svelte:569-576`) only reads `yakRotation`, so `dx/dy`/`yakOffsetX/Y` never shift the yak; (c) the phone *adds* rotation un-clamped (`rotation.y += data.yakRotation * 0.5`) so visuals diverge from the server's ±0.5 clamp; (d) swipe coordinates are computed from the fur mesh's **UVs**, which are invariant to the 3D transform — even applied rotation doesn't shift which texture cells a swipe shaves. Net: the nudge is cosmetic and the cosmetics diverge from the server. **Resolution:** this is the game's central difficulty lever — decide whether to fix (server rotation sign + send/apply translation + UV-vs-screen coords) or drop the mechanic and say so in the doc.
2. **TV rank thresholds disagree with server** — Server `assignRank`: S≥90 / A≥70 / B≥50 / C≥25 / D<25 (`shavedPercent.ts:195-201`). TV `rankLabel`: S≥90 / A≥75 / B≥60 / C≥40 / D≥20 / F<20 (`ShaveYakTV.svelte:61-68`). The TV badge is the only rank players see (the server's authoritative `round_result` broadcast has **no client consumer**), and it labels e.g. 72% as A on the server but B on the TV. **Resolution:** drive the TV badge from the server payload or align thresholds.
3. **Champion bonus** — CODE: `onChampion` adds +200 (`index.ts:191-196`). DOC scoring table (base + combo) has no champion bonus. **Resolution:** document the bonus.
4. **Dropped doc features** — DOC: optional accelerometer **"shake to stabilize"** and optional **camera opt-in**. Neither is implemented (swipe is the only input). **Resolution:** delete from doc or implement.
5. **Bracket-mode countdown bug** — CODE bracket path uses `timeLimitSecs ?? 20` but never sets `state.roundDurationSecs`, so the phone/TV countdown starts at the 60 s RoomState default while the round lasts 20 s. **Resolution:** fix in code (set `roundDurationSecs`), or document.
6. **Instructions gaps** — slides don't mention the nudge penalty, orbit/pinch camera, or combo multiplier. **Resolution:** doc/instructions update.

### 2.10 registry-20-odd-one-out

1. **Normal players have no action** — DOC: "Everyone gets a secret action." CODE: normal players get `prompt: ""` (`index.ts:166-171`) — the "perform a normal action" mechanic is dropped in favour of "do nothing". **Resolution:** decide and align doc + instructions slide ("Normal players get nothing to do — watch for the odd behaviour"). **Resolved (2026-12):** normal players now get the pair's shared action and the odd one(s) a related one; doc and slides aligned.
2. **Ready/acknowledge gate added** — DOC: prompt → observe → vote → results. CODE adds a 15 s ready gate not in the doc. **Resolution:** document it or drop it.
3. **Pacing** — DOC implies continuous 10 s windows; CODE runs 3 × 10 s observation + 2 × 2 s pauses + 20 s final vote — roughly matches. **Clean otherwise.**

### 2.11 registry-25-lowball-marketplace

1. **Win condition** — DOC: "most creative/lowest accepted wins" (undefined). CODE classic: **lowest accepted bid wins**; FM: most votes wins. **Resolution:** name the impl win conditions in the doc.
2. **Scoring** — DOC: none specified. CODE classic: 25 participation + 100/50/25 rank bonus + **25 close-shave bonus** (bid ≤ reserve×1.1); FM: 25 + 50/vote + 100. **Resolution:** document the scoring (close-shave bonus is added scope).
3. **Round structure** — DOC: a single 2-minute scroll, "identify 2 items". CODE: 3–10 rounds (default 5); classic ~1 min/round (20 s bid + 8–25 s reveal + 15 s results); FM 180 s browse/write + 15 s/entry reveal + 20 s vote. **Resolution:** document `defaultRoundCount` and per-phase timings; the "2 items" flow matches FM loosely and classic not at all.
4. **Modes** — DOC describes only the "funny lowball offer + vote" flow. CODE: **classic** (hidden reserve, lowest-accepted-wins) is the *default* mode; funny_messages is the alternate. **Resolution:** doc must enumerate both modes (classic slides in the instructions JSON are the real description).
5. **Player counts** — Docs silent; GameMeta min 2 / max 12; server statics omit min/max so **nothing is enforced**. **Resolution:** add `static minPlayers=2 / maxPlayers=12`.
6. **Reserve exploit (CRITICAL, documented not fixed)** — CODE accepts bids during the reveal window: `_handleBid` has no phase gate and `roundData` stays alive through the reveal delay, while the phone renders the `reserve` immediately on `reveal_start` (`LowballMarketplace.svelte:676-681`). A bidder who sees the reserve can bid at/above it during the reveal → guaranteed accepted + close-shave bonus. An innocent refresh mid-reveal also re-enables bidding (stale `lastSync`). **Resolution:** gate `_handleBid` on a phase flag and/or delay sending `reserve` until `round_result`. *(This is the highest-impact issue in the lowball audit and is code, not docs — deferred per your instruction.)*
7. **NaN bid** — CODE accepts `NaN` through validation (`Math.round(NaN) === NaN` passes `bid < 1` and `bid > askingPrice`). Can't win but pollutes rankings/UI. **Resolution:** add `Number.isInteger(bid)`.

### 2.12 registry-26-audio-overlay (doc at registry-22)

> Numbering: the design doc is `docs/registry/registry-22-audio-overlay.md` with internal ID `registry-22-audio-overlay`, but the implementation, plugin dir, GameMeta and instructions all use `registry-26`. And `docs/registry/registry-26-phone-stack.md` is **empty (0 bytes)**. See §3.2.

1. **Win condition / scoring** — DOC: no win condition, no points. CODE: most votes wins; 25 + 50/vote + 100 to all tied top. **Resolution:** document.
2. **Dropped doc features (the big one)** — DOC: **plug-your-ears prompt**, **laugh-alignment-to-GIF timing**, and **audio effects (reverb, pitch)**. CODE: none of these are implemented — no alignment feature, no effects pipeline. **Resolution:** delete from the doc or implement. **Update (2026-12):** the plug-your-ears prompt (phones and TV) and clip/dub alignment (the clip restarts from its first frame when recording and playback start) are implemented; audio effects (reverb, pitch) remain dropped on purpose.
3. **Modes** — DOC: no modes described. CODE: **randomized** (default, derangement) and **record_own**. **Resolution:** doc must enumerate both.
4. **Round structure** — DOC: no structure given. CODE: one continuous round: category 30 s → GIF selection 120 s → recording 60 s/turn → voting 30 s. **Resolution:** document.
5. **Pacing** — DOC: "2 minutes to select a gif" (matches 120 s) and "60 seconds for their turn" (matches). **Resolution:** minor.
6. **Player counts** — Docs silent; GameMeta min 2 / max 12; server statics omit min/max → **nothing enforced**. **Resolution:** add statics.
7. **Protocol** — DOC message names (`broadcast_creation_start`, `gif_search_results`) and input actions differ from impl (`media_search_results`, `nb_select_gif`, etc.). **Resolution:** doc update.

### 2.13 registry-27-word-build

1. **Done-button self-report** — DOC: "fastest team to arrange correctly wins." CODE: relies on the done-button holder's **self-report** of correctness with no verification (`index.ts:330-348`) — a lying team that taps Done fast wins. **Resolution:** accept the self-report (party-game trust) and document it, or implement a server-verifiable order check (phones can't prove physical order — so likely keep self-report and say so).
2. **"Any order" is cosmetic** — DOC: "players arrange phones in any order." CODE: all 41 words have a **single canonical arrangement** (`wordBuildLogic.ts:26-66`), so only the one order counts; `validArrangements` is always length 1. **Resolution:** add multi-arrangement words or soften the doc.
3. **Reveal phase added** — DOC: teams arrange → tap Done → confirm → results. CODE adds a reveal phase before confirmation. **Resolution:** doc update.
4. **Player counts (CRITICAL)** — DOC: 6–20; GameMeta min 6 / max 20; `wordBuildLogic.MAX_PLAYERS = 20`. But the lobby caps at **16** (17–20 impossible) and the server class declares no statics, so a 4-player lobby starts a game that skips every round ("need 6+"). **Resolution:** `minPlayers = 6; maxPlayers = 16` statics (or raise the lobby cap to 20).
5. **Latent empty-fragment bug** — `selectWord`'s fallback can emit empty fragments when `count >= word.length` — unreachable today only because 16 players → max team 8 → covered by 8-letter words. Reachable the moment maxPlayers is honored or the cap is raised. **Resolution:** re-scope the fallback to words with `len >= count`.

**Resolved 2026-12:** phones no longer see their position; each team's word is judged by the other team (self-confirm only when nobody on the other team is connected; an unjudged claim stands); the reveal is part of the doc; min 6 / max 16 declared; the empty-fragment fallback is fixed; the word list covers 10 rounds + practice at every player count. Item 2 resolved 2026-12: every word lists its hand-checked real rearrangements; each team's list is worked out from its own pieces, shown at the reveal and on the judging card, and a word is never dealt if any team's pieces allow more than 3. Teams are now fixed for the whole game, as the design intended.

### 2.14 registry-28-wanted-ad

1. **Character-creation phase (largest added scope)** — DOC: **no character-creation phase**. CODE: adds a 120 s character-creation phase, 120 s poster submission, and reveal/voting loop (`index.ts:79-162`). **Resolution:** decide if character creation is a keeper (it's fully implemented and wired); if yes the doc is simply stale — update it.
2. **Reveal pacing** — DOC: 10 s per poster reveal. CODE: `POSTER_REVEAL_MS = 15_000` (`wantedAdLogic.ts:6`) — every reveal runs 50% longer. **Resolution:** pick 10 s or 15 s and sync both.
3. **Bounty type** — DOC data structures: `"bounty": "number|null"` (`registry-28-wanted-ad.md:120,128`). CODE: input accepts `string | number | null` and `normalizeBounty` **coerces to string** (`wantedAdLogic.ts:72-75`). **Resolution:** doc says string, or the code stops coercing.
4. **Player counts** — DOC: "Up to 12." GameMeta min 2 / max 12; server statics omit min/max → nothing enforced. **Resolution:** add statics.
5. **Score reset on load** — CODE `onLoad` resets `player.score = 0` (`index.ts:73`) — the only one of the four audited games to do so; in a multi-game **queue** this silently wipes cumulative score. See §3.5. **Resolution:** remove the reset or document the intent.
6. **Win condition / scoring** — matches (25/50/100 + tied-max winners all marked). **Clean otherwise.**

**Updated 2026-12:** posters are revealed for 10 s each; outlaws are invented in round 1 only and re-dealt (never your own) in later rounds; the outlaw's inventor scores +25 per vote alongside the poster's writer; posters stay anonymous until results.

### 2.15 registry-40-paint-match

1. **`supportsBracket = true` is a lie** — CODE declares `supportsBracket = true` (`index.ts:90`) but implements **no bracket** (no `bracketCapable`, no `runBracketWaves`/single-elimination) and no client consumes it. `GammaRoom` only routes bracket games via `bracketCapable`. DOC claims bracket support. **Resolution:** implement a bracket or set `supportsBracket = false` and update the doc.
2. **Scoring model** — DOC: "closest mix wins" (winner-takes-round reading). CODE: distance-based **continuous** scoring (1000 × (1 − min(1, dist/150))), every player scores proportional to closeness, every round. **Resolution:** doc update if continuous scoring is intended, or switch to rank-based.
3. **Round length** — CODE: dead `DEFAULT_ROUND_DURATION_MS = 30_000` (`index.ts:53`); actual round is `(timeLimitSecs || 30) * 1000` and `GameConfig.timeLimitSecs` defaults to **60** → a default round is 60 s, not 30 s. **Resolution:** decide 30 vs 60, set `defaultTimeLimitSecs`, delete the dead constant.
4. **Auto-submit added** — DOC: target → mix → submit → results. CODE adds auto-submit at timeout. **Resolution:** doc update.
5. **Player counts** — DOC: 2–16; GameMeta 2–16; server statics omit min/max → nothing enforced. **Resolution:** add statics.

### 2.16 registry-43-medical-story

1. **Roles DO affect the game; the doc says they don't** — DOC (`registry-43-medical-story.md:15`): "none of these roles actually affect the game." CODE: each role has **double voting power** in its specialty phase (`medicalStoryLogic.ts:365-368`), shown on phone + TV. **Resolution:** doc is stale — update it.
2. **Catchphrase copy drift** — Three wordings: client prompt `'Complete: "That\'s why they call me ___."'` (`MedicalStory.svelte:125`); doc "well that's why they call me the ___ doctor in the country" (`registry-43-medical-story.md:15`); server file comment `"well that's why they call me the ___ doctor"`. (Server comment updated in the Part A pass to flag the mismatch.) **Resolution:** pick one wording and use it everywhere.
3. **Runner-up points undocumented** — CODE: runner-up gets 25 only when ≥4 players and nextBest > 0 (`medicalStoryLogic.ts:451`); the doc omits this rule. **Resolution:** document.
4. **Round duration vs GameMeta** — each "round" is 4 sub-phases (~95 s each) + role voting → a 3-round session is ~15–20 min, notably over the GameMeta `estimatedMinutes: 10`. **Resolution:** update estimate or trim pacing.
5. **Player counts** — GameMeta min 3 / max 12 matches logic; server statics omit min/max (S17 gap). **Resolution:** add statics.

**Status 2026-12:** rows 1–4 resolved. The registry doc now describes the shipped game: double-vote roles, the open-ended brag ("That's why they call me ___.") used everywhere, runner-up +25 with 4+ players and every tied winner scoring 100, and the real timings. Each round's fixed time dropped from ~123 s to ~80 s and the lobby time limit now sets the writing window (20–90 s), so `estimatedMinutes` moves to 15. Also shipped: winners become canon in a running story, anonymous seeded-order voting, live progress (`ms_progress`), changeable votes, acked role votes, practice = complaint only.

### 2.17 registry-44-western-standoff

1. **No scoring section in the doc** — DOC has no scoring/win rule. CODE: +1 per duel win, forfeit wins also +1, applied once at tournament end; champion gets **no bonus** — players can tie on score even though the bracket has a single champion. **Resolution:** document the scoring rule. **Resolved (2026-12):** the registry doc now has a Scoring section (100 per duel won, 50 per bye, +200 champion, +100 runner-up).
2. **Bracket semantics** — `supportsBracket=true` uses the **legacy** round-by-round bracket (buildBracket/advanceBracket/resolveHeat1v1), not the fixed-tree `bracketCapable` runner; `GameScreen` deliberately doesn't list it as bracket-capable — the game TV renders its own bracket UI. Consistent, but the flag semantics differ from the newer bracket games. **Resolution:** doc note (or unify on one bracket system). **Update (2026-12):** the game TV now renders its own bracket strip from `state.bracket`, so `GameScreen`'s `BRACKET_CAPABLE` comment holds.
3. **Doc/impl otherwise align** — statics, GameMeta, instructions, round structure (10 s preview → calibrate → 3 paces → 12 s live window → single-elimination). **Clean otherwise.**

### 2.18 registry-45-news-broadcast

1. **Creation phase is 330 s, not 180 s** — BOTH docs describe a **single 180 s "broadcast creation" phase** (design doc:122; registry doc:94). CODE splits it into **script+voice 90 s + GIF 120 s + logo 120 s = 330 s** (`index.ts:198-225`). The **logo-creation phase appears in neither doc** (added scope). **Resolution:** doc update (or collapse the phases).
2. **Prebuffer timeout** — DOC: "first 2 clips ready or **12 s** timeout." CODE: `BUFFERING_MAX_WAIT_MS = 40_000`. **Resolution:** align (code to 12 s or doc to 40 s).
3. **Script length cap** — DOC: 300–350 chars. CODE: `MAX_SCRIPT_LENGTH = 150` (`newsBroadcastLogic.ts`). **Resolution:** align.
4. **Protocol names** — DOC messages `broadcast_creation_start` / `gif_search_results` and inputs `submit_headline`/`update_script`/`select_media`. CODE uses per-phase starts, `media_search_results`, `nb_submit_headline`/`nb_submit_script_voice`/`nb_select_gif`. **Resolution:** doc update.
5. **Scoring matches both docs** (25 + 50/vote + 100). Tie handling consistent (all tied top marked winners). `round_result.winner` names only the first tied winner — the Part A pass added a `winners: string[]` payload. **Clean otherwise.**

---

## 3. Cross-cutting / structural issues

**Status 2026-12:** rows 1–4 resolved in the doc: the registry doc now describes the shipped stages (script+voice 90 s, visual 120 s, logo 120 s), the 40 s prebuffer cap, the 150-char script cap and the real protocol names. Also shipped: drafts are filed at every deadline (stand-ins only for empty parts, reported via `nb_autofiled`), stock clips make the visual stage work without Klipy, a 20 s "last call" in rooms of 3+, the spoken text is headline + script, no practice round, and a newsroom TV presentation (anchor sticker, desk logo, lower third, captions).

### 3.1 Registry index and AGENTS.md are stale
- `docs/registry.md` lists entries only through **registry-43**. Both **registry-44-western-standoff** and **registry-45-news-broadcast** are missing even though their design docs exist (`docs/registry/registry-44-western-standoff.md`, `registry-45-news-broadcast.md`).
- `server/src/games/AGENTS.md` also lists implemented plugins only through registry-43 (missing 44, 45).
- **Resolution:** add the two entries to `docs/registry.md` and the AGENTS.md table.

### 3.2 registry-22 ↔ registry-26 numbering mismatch + empty phone-stack doc
- The audio-overlay design doc is `docs/registry/registry-22-audio-overlay.md`, internal `## ID: registry-22-audio-overlay`, but the **implementation, plugin dir, GameMeta, and instructions all use `registry-26-audio-overlay`**.
- Meanwhile `docs/registry/registry-26-phone-stack.md` is committed but **empty (0 bytes)** — the registry-26 doc slot is unfilled, and Phone Stack (a designed-but-unimplemented game) has no design content at all.
- **Resolution:** rename the audio-overlay doc to `registry-26-audio-overlay.md`, fix its internal ID, and either write the phone-stack doc or delete the empty file.

### 3.3 Server player-count enforcement is missing (S17) across almost every game
`BaseGame` documents that plugins should mirror MIN/MAX player constants as `static minPlayers`/`maxPlayers` so `GammaRoom._startGame` enforces them. The games that declare them: **tap-speed, escape-maze, dont-get-caught, fire-match, shave-yak, medical-story** (medical-story added in the Part A pass). The rest — **tier-ranking, odd-one-out, word-build, wanted-ad, paint-match, lowball, audio-overlay, grid-tap, hot-potato, sound-replication, western-standoff, news-broadcast** — declare neither, so the lobby upper bound is unenforced (and, worst case for word-build and grid-tap, a wrong-count lobby starts and skips every round).
`gameLoader.ts:39-43` *declares* min/max as required statics, but the `REQUIRED_STATIC_FIELDS` array (`:45-53`) omits them — the contract is stated but not enforced.
- **Resolution:** add `static override minPlayers/maxPlayers` to the 12 games above and add them to `REQUIRED_STATIC_FIELDS`.

### 3.4 Score-reset-on-load pattern
Three games reset cumulative score when they load: **wanted-ad** (`index.ts:73`), **western-standoff** (`index.ts:104`), **news-broadcast** (`index.ts:144`). In a multi-game **queue** this silently wipes each player's running total from prior games. The other 15 games do not reset.
- **Resolution:** decide the intended semantics (per-game leaderboards vs a session-wide score) and either remove the resets or document them.

### 3.5 Refresh-mid-round resilience is inconsistent (M21/S52 convention)
The convention — client calls `requestRoundState(room)` on mount; server overrides `sendRoundStateSync` (bypasses the rate limiter) — is implemented in: **shave-yak, paint-match (phone only), medical-story, western-standoff** (added this pass), and the broadcast-based games fixed in the Part A pass. **Not implemented** (server, client, or both): **word-build, wanted-ad** (neither side), **paint-match TV**, **odd-one-out** (server sync omits `voting_open` so a refreshed player can't vote), **hot-potato**, **grid-tap**, **sound-replication** (partial), **dont-get-caught**, **escape-maze** (one-shot broadcasts, no sync), **lowball** (`lastSync` stale during reveal/results), **audio-overlay** (several phases not cached). For one-shot-broadcast games a refresh strands the player for the whole phase.
- **Resolution:** implement `sendRoundStateSync` + `requestRoundState` everywhere. (Many were fixed in the Part A pass; the remaining list above is what's still outstanding.)

### 3.6 paint-match `supportsBracket` without `bracketCapable` (the "lie")
See §2.15 #1. The flag is declared but no bracket exists; `GammaRoom` routes brackets only via `bracketCapable`, so the flag is inert and misleading.
- **Resolution:** implement a bracket or flip the flag to `false` + fix the doc.

### 3.7 grid-tap `maxPlayers 32` vs lobby cap 16
See §2.5 #4. GameMeta says 32, the lobby caps at 16, and the server class declares no static — so the doc's concurrency tiers and 17–32 grid layouts are unreachable dead code.
- **Resolution:** align `maxPlayers` to the lobby cap or raise the cap.

### 3.8 DGC fixed-map + no-hiding vs design doc
See §2.7. The design doc describes hiding tiles, a single patrol guard, 120° FOV, meter-override mechanics — none of which exist. The two registry docs for DGC disagree with each other (design doc = old version).
- **Resolution:** a full design-doc rewrite for the shipped no-hiding, 6-guard, 90°-FOV, proximity-detection design.

### 3.9 Wanted-ad bounty type
See §2.14 #3. Doc schema says `number|null`; code coerces to string.
- **Resolution:** pick the type and align the doc/code.

---

## 4. Unimplemented design docs (25) — no server plugin exists

These registry entries have a design doc (and in one case nothing at all) but **no `server/src/games/registry-<id>/` plugin**; they are not playable:

| ID | Game | Notes |
|---|---|---|
| 01 | Photo Shape | |
| 02 | Balance Game | |
| 05 | Skateboard Balance | |
| 08 | Ball Rolling | |
| 09 | Tilt Replication | |
| 12 | Dice Roll | |
| 13 | Last to Get Instructions | |
| 15 | Basketball Drop | |
| 16 | Tie Shoelace | |
| 18 | Slap Run | |
| 21 | Phone Notes Song | |
| 22 | Audio Overlay | implemented as **registry-26** (§3.2) — the 22 slot is a numbering ghost |
| 23 | Dad Joke Mess Up | |
| 24 | Meme Silly Poses | |
| 26 | Phone Stack | **doc file is empty (0 bytes)** (§3.2) |
| 29 | Space Invaders | |
| 30 | Top Down Race | |
| 31 | Car Jump | |
| 32 | Whack-a-Mole | |
| 33 | Partner Maze | |
| 34 | Stack 'Em | |
| 36 | Balance | |
| 37 | Pizza Parlor | |
| 38 | A Bad Day | |
| 39 | Patient Operation | |
| 42 | Pump Gas | |

---

## 5. Part A (code fixes already applied) — for completeness

These were fixed in code during the audit pass and are recorded here so you can review them; they are not open decisions.

- **Reconnect/resync (S52/M21):** news-broadcast `_sendSync` now sends `stageEndsAt`-derived `durationMs`/`serverTimestamp` and the client calls `startStageTimer` on sync; news-broadcast `round_result` now carries `winners: string[]`; western-standoff TV now dispatches `musictrackchange` ("le_grand_chase"), matching its GameMeta `musicTrack`.
- **Phase gates:** escape-maze now gates input on `phase === "in_round"`; western-standoff `_resolveLiveTimeout` picks only from active ids.
- **Wait-gate stall fixes (`onPlayerDropped`):** added for news-broadcast (expected-player lists + per-stage cleanup) and medical-story (statics + catchphrase copy).
- **Metadata (S17):** medical-story gained `static minPlayers=3 / maxPlayers=12`.
- **GameMeta/static alignment (from earlier passes):** tap-speed (20→16), fire-match (2→1/20→16), shave-yak (2→1/20→16), escape-maze and DGC statics aligned with GameMeta; DGC elimination-scope and guard-count comments remain open (see §2.7).
- **Copy:** escape-maze and DGC GameMeta `detailDescription` corrections were noted; DGC instructions don't mention the (removed) hiding mechanic.
