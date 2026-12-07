# Audit Registry — Games (2026-12-06)

Part of the [2026-12-06 audit registry](./README.md). Severity: 🔴 critical · 🟠 high · 🟡 medium · 🔵 low.
Status: ☐ open · ✅ fixed · ⏭ deferred (reason given).

## Cross-cutting game-framework issues

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| GX-01 | 🔴 | A malformed `game_input` (wrong type / missing payload) throws synchronously inside `handleInput`; GammaRoom has no try/catch or `onUncaughtException`, so **one player can crash the Node process and every room on it**. Confirmed throw sites: Shave Yak & DGC (`input.action` on undefined), Tier Ranking (`.trim` on number, destructure null), Medical Story (`text:5`, `tests:7`), Lowball (`message.trim`, BigInt bid → `Math.round`), Wanted Ad (`wantedAdLogic.ts:52`), News Broadcast (5 text handlers), Audio Overlay `search_gifs` (unhandled rejection). | `GammaRoom.ts:875-891`; per-game handlers | ✅ |
| GX-02 | 🟠 | TVs cannot resync after a refresh: 10 `*TV.svelte` components call `requestRoundState(room)` (a `room.send` from viewer code — violates the display-only rule) and the server drops it (`_requirePlayer`). Worst: Paint Match target only on TV → round unplayable; Escape Maze blank canvas; Tier Ranking "Waiting…" for 90 s; News Broadcast/Lowball FM long dead air. | `GammaRoom.ts:405-416,876`; `*TV.svelte` | ✅ |
| GX-03 | 🟡 | Phones re-request round state during BaseGame's 500 ms pre-round grace, before `runRound` resets per-round data → previous round's state/results replayed (Odd One Out, Medical Story, Paint Match, Wanted Ad, Lowball, Audio Overlay, Hot Potato, Sound Replication, Escape Maze, Fire Match). | `BaseGame.ts:301-311` | ✅ |
| GX-04 | 🟠 | `gameConfig.matchMode` is written by Western Standoff and never reset → later Fire Match / Shave Yak / DGC / Escape Maze silently run as a bracket (with 1 active player: straight to game over). | `registry-44/index.ts:110`; `GammaRoom.ts:758-786` | ✅ |
| GX-05 | 🟡 | Practice-round leakage: `pendingScores` from practice added to round 1 (Medical Story, News Broadcast, Tier Ranking, Grid Tap scores in `runRound`); DGC practice eliminations persist; Fire Match practice safety-net timer ends real round 1 early (both use `round=1`). | `BaseGame.ts:277-293` | ✅ |
| GX-06 | 🟡 | `onLoad` sets `score = 0` in Medical Story, Wanted Ad, Western Standoff, News Broadcast — wipes playlist cumulative scores, contradicting GammaRoom's keep-scores policy. | `GammaRoom.ts:1115` | ✅ |
| GX-07 | 🟡 | No server-side `minPlayers`/`maxPlayers` on Hot Potato, Sound Replication, Western Standoff, News Broadcast → 1-player games silently skip all rounds; 16 players exceed design caps. | game classes | ✅ |
| GX-08 | 🟡 | Reconnect id migration gaps: cached payloads/votes/turns keep the old sessionId (Medical Story votes & roles, Lowball FM votes, Audio Overlay recorder/chooser, News Broadcast `expectedPlayerIds` → ~7 min dead air, Tap Speed heat ids, Fire Match bracket ids, Sound Replication `currentPlayerId`). | per game | ✅ |
| GX-09 | 🔵 | `timeLimitSecs` leaks across games when the next game has no default (Grid Tap inherits Shave Yak's 20 → 20 taps vs 20 s cap). | `GammaRoom.ts:771-775` | ✅ |
| GX-10 | 🔵 | External HTTP bodies read after the abort timer is cleared / JSON parse outside try (TTS client, Audio Overlay object store, Klipy) → a stalled body can hang `runRound`. | `ttsApiClient.ts:44-80`; `klipyMedia.ts:128-133` | ✅ |
| GX-11 | 🔵 | Game components exist only during `in_round`; dead/never-handled broadcasts (Fire Match `fire_player_*`, DGC `player_caught`, Tap Speed `round_skipped` listener). | various | ✅ |

## Per-game findings

### 03 Tap Speed
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G03-1 | 🟠 | Mid-match refresh can't tap: resync sent in `onJoin` before handlers register; no `sendRoundStateSync`; 3-player heats not synced (`index.ts:978-1003`). | ✅ |
| G03-2 | 🟠 | Reconnect during the 5 s heat preview plays the match under the old session id (`index.ts:254-434`). | ✅ |
| G03-3 | 🟡 | Champion screen never shows; scores read 0 for the whole tournament (`index.ts:325-338`). | ✅ |
| G03-4 | 🟡 | Disconnect forfeit uses a local 60 s grace > 20 s match → never fires; no `onPlayerDropped` (`index.ts:40-41,787`). | ✅ |
| G03-5 | 🔵 | Teardown TypeError (swallowed) (`index.ts:375,615`). | ✅ |

### 04 Escape Maze
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G04-1 | 🟠 | TV never enters team mode — `maze_mode` broadcast before the TV component mounts; derive from `state.resolvedGameMode` (`EscapeMazeTV.svelte:46,158`). | ✅ |
| G04-2 | 🟡 | Team mode leftovers get a dead D-pad; refresh crashes `Array.from(undefined)` (`EscapeMaze.svelte:50,118,388`). | ✅ |
| G04-3 | 🔵 | `direction: "__proto__"` sets position NaN (`index.ts:844`). | ✅ |

### 06 Sound Replication
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G06-1 | 🟠 | Malformed submission (`audioBase64:1`, `mimeType:1`) throws later in async `runRound` → room wedged in `in_round` (`index.ts:393-407,617-627`). | ✅ |
| G06-2 | 🟠 | Mid-turn refresh forfeits the turn and adds a phantom 0% row (`currentPlayerId` not migrated). | ✅ |
| G06-3 | 🟡 | `durationSecs` trusted — NaN poisons score; tiny value earns full points (`index.ts:407,647`). | ✅ |
| G06-4 | 🟡 | Effectively TV-dependent (`requiresTV=false`) and autoplay failures swallowed (`SoundReplicationTV.svelte:107`). | ✅ |
| G06-5 | 🔵 | Participation bonus paid without a submission (`index.ts:617-622`). | ✅ |

### 07 Hot Potato
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G07-1 | 🟠 | Double-tap Accept credits a pass to a player who never held the phone; holder can self-offload (`index.ts:376-422`). | ✅ (double-tap: pass number + 1.2 s minimum; self-offload: the credited player can undo with "Not me", `165966a`) |
| G07-2 | 🟡 | Disconnected (in-grace) players can be picked as potato phone/target → instant explosion (`index.ts:167-183,387,472`). | ✅ |
| G07-3 | 🔵 | Fuse predictable (20 s − 2 s/round). | ✅ |

### 10 Grid Tap Colors
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G10-1 | 🟠 | Head-to-head (8+ players) broken: lit phone shows phone color not player's, taps credited to the first matching run, overlapping targets blank each other (`index.ts:410-505`). | ✅ |
| G10-2 | 🟠 | Phone refreshed mid-round becomes a dead tile (`displayNumber=0` → `phoneIndex:-1`); no round sync. | ✅ |
| G10-3 | 🟠 | Disconnected/dropped phone stalls every run that targets it (sequences built over all assignments). | ✅ |
| G10-4 | 🟡 | "Fastest" times use whole-group completion time (`index.ts:390-399`). | ✅ |
| G10-5 | 🔵 | Lit phone progress bar shows phone owner's count, not active player's. | ✅ |

### 11 Tier Ranking
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G11-1 | 🟠 | Practice round unplayable: client echoes `roundToken = state.currentRound` (0), server expects 1 → every entry silently rejected. | ✅ |
| G11-2 | 🟡 | TV entry counter stuck at 0/N (`tr_entry_ack` only sent to submitter). | ✅ |
| G11-3 | 🟡 | Voting S on everything is dominant in small rooms (own vote counts toward consensus; ties go up). | ✅ |
| G11-4 | 🔵 | Tier buttons ~32 px; resync resets submitted UI / shows "" as locked entry. | ✅ |

### 14 Don't Get Caught
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G14-1 | 🟠 | TV draws a solid wall grid for the whole first round: `$: rebuildTileLayer();` has no reactive deps (regression) (`screens/viewer/GameScreen.svelte:156`). | ✅ |
| G14-2 | 🟡 | Disconnected players can't be caught but still score and win heats. | ✅ |
| G14-3 | 🟡 | Bracket mode timers use stale `roundDurationSecs` (60). | ✅ |

### 17 Fire Match (Blow & Shake)
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G17-1 | 🟡 | iOS phone refreshed mid-game stuck at shake stage: motion permission lost, no in-game re-grant button, server still thinks granted. | ✅ |
| G17-2 | 🟡 | Bracket-eliminated / waveless players see a dead STRIKE button; waveless players still score. | ✅ |

### 19 Shave the Yak
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G19-1 | 🟡 | Per-frame swipe messages can exceed the 60 msg/s limit on 90–120 Hz phones; combo counts per frame so everyone maxes it. | ✅ |
| G19-2 | 🟡 | Bracket mode: no elimination/wave UI; idle players still play and bank points. | ✅ |
| G19-3 | 🔵 | Client/server model divergence (nudge delta, head/body mask), TV colors follow sort order. | ✅ |

### 20 Odd One Out
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G20-1 | 🟠 | Votes accepted after the reveal change applied scores (reproduced: TV 90 vs applied 60) (`index.ts:409-441,264-281`). | ✅ |
| G20-2 | 🟡 | Stale `roundData`/`currentWindow` replayed at round start; refresh during "Got it!" skips acknowledgement. | ✅ |
| G20-3 | 🔵 | Vote buttons ~38 px and irrevocable; no "waiting for others" after Got it. | ✅ |

### 25 Lowball Marketplace
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G25-1 | 🟡 | Items seeded only by room code + round → Play Again repeats items/reserves; FM pool is a contiguous slice (`index.ts:2628-2643`). | ✅ |
| G25-2 | 🟡 | Repeat bids/messages/votes get no reply → after refresh "Offer"/"Send" do nothing for up to 180 s; `fm_reveal_entry`/`fm_result` not cached. | ✅ |
| G25-3 | 🟡 | Auto-filled "(no message submitted)" entries earn points, take reveal time, are votable. | ✅ |
| G25-4 | 🔵 | Phone shows "Seller's Minimum" before the TV reveal; FM vote list overflows TV at 6+. | ✅ |

### 26 Audio Overlay
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G26-1 | 🟠 | Base64 mode (default/dev): `audioBase64` blanked after playback, so `_assignmentHasPlayableAudio` rejects every vote → everyone scores 0 (`index.ts:600-602,1275`). | ✅ |
| G26-2 | 🟡 | No-mic players get an interactive UI that silently does nothing; "Searching…" never clears. | ✅ |
| G26-3 | 🟡 | GIF search: no throttle/phase gate/cache; `gifLabel` unvalidated & rebroadcast (`index.ts:862,887`). | ✅ |
| G26-4 | 🔵 | `mimeType` ignored (iOS mp4 played as webm). | ✅ |

### 27 Word Build
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G27-1 | 🟠 | Stale 60 s timer from a fast previous round ends the next round early → Done button ignored, both teams 0 (reproduced) (`index.ts:221-232`). | ✅ |
| G27-2 | 🟡 | Refresh after build phase: sync returns nothing → Done holder can't confirm. | ✅ |
| G27-3 | 🔵 | "✓ Correct" shown for teams that never pressed Done; finish time uses client clock. | ✅ |

### 28 Wanted Ad
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G28-1 | 🟡 | Submission/vote status not restored on refresh → resubmit loop "already turned in". | ✅ |
| G28-2 | 🔵 | Unassigned player sees misleading wait; TV scoreboard mixes round and total points. | ✅ |

### 40 Paint Match
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G40-1 | 🟡 | Reconnect sync doesn't restore `submitted`/results/submit count (`index.ts:227-239`). | ✅ |
| G40-2 | 🔵 | No `onPlayerDropped`: submit count can read 4/3; `_allSubmitted` uses full reconnect grace. | ✅ |

### 43 Medical Story
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G43-1 | 🟡 | Ties: server sends `phaseWinners` but clients render single `phaseWinner`; zero-vote "winner" shown. | ✅ |

### 44 Western Standoff
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G44-1 | 🟠 | No-motion fallback sends `{0,0,0}` and `validateShotPose` rejects as `not_turned` → automatic loss. | ✅ |
| G44-2 | 🟡 | Byes earn no points → champion can rank below runner-up; champion read only from `heats[0]`. | ✅ |
| G44-3 | 🟡 | Disconnect/timeout uses `isPlayerActive` (30 s grace) for 12 s duels → coin flip can advance a gone player. | ✅ |
| G44-4 | 🔵 | Scores 0 all tournament; `Date.now()` seed; practice duel insertion order; FIRE on `click`; resync full 12 s. | ✅ |

### 45 News Broadcast
| ID | Sev | Finding | Status |
|----|-----|---------|--------|
| G45-1 | 🔴 | End Game during TTS job creation → `this.session` null deref in fire-and-forget async → unhandled rejection kills the process (reproduced) (`index.ts:403,625-636,918`). | ✅ |
| G45-2 | 🟠 | One phone refresh makes every remaining stage hit its full timeout (`expectedPlayerIds` not migrated). | ✅ |
| G45-3 | 🟡 | Media allowlist bypass: trusts `gamma_builtin` provider id / any one allowlisted URL (`newsBroadcastLogic.ts:328-337`). | ✅ |
| G45-4 | 🟡 | Phone sync during voting has no entries → "Nothing to vote on". | ✅ |
| G45-5 | 🔵 | Script submit gives no feedback for up to ~26 s while the TTS job is created. | ✅ |
