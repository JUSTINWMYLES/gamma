## Title

Western Standoff

## ID

registry-44-western-standoff

## One-line Summary

Two players stand back-to-back, turn on the draw, and race to land the first valid quick-draw shot in a single-elimination western bracket.

## Long Description

Western Standoff is a same-room reaction duel built around phone orientation. The tournament runs as a 1v1 single-elimination bracket shown on the TV. Each duel begins with a 14-second “you’re up next” preview so the selected players can step into position. They stand back-to-back and lock their facing direction with the phone held up in front of them, screen facing them (the one grip, drawn on the calibrate screen). They take three paces apart, then hold “Steady…” for a random 1–3.5 seconds. When the TV flashes DRAW! and cracks the whip, players turn all the way around, keep the phone up facing their rival, and tap FIRE. The server only accepts shots after the draw and only when the device orientation proves the player turned around (≥125° from the locked facing) with the phone raised. First valid shot wins the duel and advances.

Turning early is a **false start**, enforced by the server: the first one in a duel stops the clock ("False start!" on phone and TV) and restarts the "Steady…" hold; a second one by the same duelist loses the duel. Everyone not in the duel (eliminated players too) picks the winner on their phone before "Steady…" — **"Who wins?"** — and the TV shows the crowd's split live, then who called it.

### False starts

- The duelist's phone watches for an early turn from the paces to the draw. Once the player has been turned round **in a pose that could fire** (the shot check: turned ≥125° with the phone raised) **and** the phone's top edge isn't hanging down (`sin β ≥ −0.5`) for **300 ms**, it sends `standoff_false_start` with that reading. The server re-checks the pose against the locked facing (`isFalseStartPose`, same facing math as a shot) and ignores anything else.
- Why "a pose that could fire": the facing is only trustworthy with the phone raised. Nearly flat *and* sideways, the heading drifts by up to ~90°, so a player pacing normally could read as turned; an arm hanging at the side points the phone's back anywhere (even "behind" a player still facing away). Measured over realistic grips: pacing with up to 60° of wobble reads ≤ 72° with the phone raised; an honest early about-face reads ≥ 133°.
- The gap (by design): a player who turns early with the phone lowered isn't flagged; they still have to raise it before a shot counts. No-motion duelists have no sensor and can't be flagged.
- Ruling: the first report opens a **400 ms window** for the rival's report. One duelist → a strike (`standoff_false_start`, 3 s pause, then a fresh seeded "Steady…"). Their **second** strike in the same duel loses it (result `reason: "foul"`, `foulIds: [them]`). Both inside the window → a **double false start**: no strike, just the restart. A third double false start in one duel is settled by the seeded tiebreak (`reason: "foul"`, both in `foulIds`) so the duel can't loop forever.
- Fouls count during the paces and "Steady…", not during calibration (players are still settling) and not after the draw.

### "Who wins?" (spectator picks)

- Open from the duel preview through calibration and the paces; picks **lock when the duel first leaves the paces** ("Steady…" or a false start). A spectator can change sides until then (flood guard: 20 changes per duel).
- Anyone in the room who isn't one of the two duelists can pick: eliminated players, bye players, the practice duel's onlookers. The TV never sends.
- Pays **+10** per right call, banked live when the duel resolves. Picks only pay once locked: a duel decided before "Steady…" (calibration timeout, an early walkover) voids them. Practice picks are shown but unscored.
- Reconnect: the pick is keyed by session id and migrated on reconnect; the round-state sync replays `standoff_picks`, so a reloaded phone shows its pick (and the TV its stickers).

### The grip and the orientation math

`alpha` on its own is the heading of the phone's *top edge*, which points at the sky when the phone is held upright and sideways when it is turned to landscape, so comparing raw `alpha` read an honest about-face as 90° and a quarter turn as 180°. The game instead rebuilds the full rotation `R = Rz(α)·Rx(β)·Ry(γ)` from the W3C angles and takes the heading of the direction the phone's **back** points (the way a player holding it up, screen toward their face, is facing). That heading is the same whether the phone is held portrait or sideways and has no gimbal lock. As the phone tips toward flat (face up) the top edge is blended in. A phone lying face down has no facing and can't calibrate.

- **Turned around:** facing differs from the locked facing by ≥ 125° (an honest turn reads ≈ 180°; a quarter turn reads ≈ 90°).
- **Raised:** the screen is within ~53° of vertical (`|R[8]| ≤ 0.8`), not flat at the hip.
- Server: `westernStandoffLogic.ts` (authoritative). Phone live feedback: `client/app/src/games/shared/westernStandoffPose.ts` (mirror, parity-tested).

## Target Platforms

- Primary: mobile iOS/Android
- Secondary: web viewer / TV display

## Core Mechanics

- 1v1 single-elimination bracket tournament
- 14-second duel preview before each matchup
- Per-player orientation calibration while standing back-to-back
- Shared three-pace countdown, then a seeded random “Steady…” hold (1–3.5 s), then a synchronized draw signal
- Server-authoritative shot validation using phone orientation at tap time
- First valid shot after the draw wins the duel
- Server-enforced false starts: turning early restarts “Steady…”; a second false start loses the duel; both at once is just a restart
- Spectators call the winner (“Who wins?”) before “Steady…” for a small bonus

## Player Interactions

- Controls: touch to calibrate and fire (FIRE fires on touch-down); device orientation / gyroscope for pose validation and early-turn detection; spectators tap one of two big “Who wins?” buttons
- Feedback: TV duel callout and calibration check marks, TV white flash + DRAW! slam + whip-crack, phone red flash + FIRE pop + haptic, live turn meter and “turned / phone up” checks, shake + reason on a rejected shot, muzzle flash on the winner's TV card and the loser's hat flying off, champion reveal with confetti; “False start!” stamp on phone and TV with a TV buzzer, the offender's card shaking red and a strike chip; the crowd's backers as stickers under each TV duelist card, a “Called it · +10 each” row on the result, and the spectator's own verdict on their phone

## Required Inputs / Sensors

- `touch`
- `gyroscope`
- `deviceorientation`

## Outputs / Network

- Phone output: 3D revolver (lobby/preview/between duels only — hidden from calibration to the shot so nothing jumps), preview, calibration with the grip diagram, pace countdown and “Steady…”, live turn meter, FIRE pinned to the bottom thumb zone with feedback above it, result, champion screen
- Phone output (spectators): “Who wins?” card (two duelist buttons with backer counts and a split bar) from the preview to the draw, locked at “Steady…”; after the duel “You called it! +10” / “Not your pick this time” / “No draw, so picks don't count”
- TV output: duel announcement, calibration check marks per duelist, the crowd's backers (stickers, live) under each duelist card, three paces and “Steady…”, “False start!” with strike chips and a buzzer, DRAW! with whip-crack, draw timer, result (winner, reaction time counting up, friendly reason, who called it), champion screen, leaderboard, and a bracket strip from `state.bracket` (one column per round, byes marked, live duel pulsing)
- TV music (`le_grand_chase`) plays between duels and is silenced from calibration until the result (needs the viewer music-override hook for this game)
- Key server messages:
  - `standoff_bracket_init`
  - `standoff_match_preview`
  - `standoff_calibrate_start`
  - `standoff_ready`
  - `standoff_calibration_saved`
  - `standoff_paces_countdown`
  - `standoff_steady` (the hold has begun; its length is never sent) — `{ matchId, isPractice, restart, strikes, strikesToLose }`
  - `standoff_picks` — the crowd's split `{ matchId, side1: id[], side2: id[], locked, bonus }` (on every pick change, once more when picks lock, and in the round-state sync)
  - `standoff_false_start` — `{ matchId, offenderIds, double, strikes, restartInMs, strikesToLose, isPractice }`
  - `standoff_draw` (carries `strikes`)
  - `standoff_invalid_shot`
  - `standoff_match_result`
  - `standoff_bracket_round_advance`
  - `standoff_tournament_complete`
- `standoff_ready` carries `readyPlayerIds`; `standoff_invalid_shot` carries `reason` (`too_early`, `not_turned`, `not_aimed`, `handicap`, `not_calibrated`, `invalid_orientation`, `bad_calibration`), a player-facing `message`, and `turnDeg` for `not_turned`/`not_aimed`
- `standoff_tournament_complete` carries `championBonus` / `runnerUpBonus`
- `standoff_match_result` carries `reason` (`shot`, `timeout`, `disconnect`, `foul`), `foulIds`, and `picks: { settled, winnerSide, correctIds, wrongIds, bonus }`
- Client input payloads:
  - `{ action: "standoff_calibrate_done", alpha, beta, gamma }` or `{ action: "standoff_calibrate_done", noMotion: true }`
  - `{ action: "standoff_shoot", alpha, beta, gamma }` (plus `noMotion: true` after a no-motion lock-in)
  - `{ action: "standoff_false_start", alpha, beta, gamma }` (duelist phone, after a 300 ms early turn)
  - `{ action: "standoff_pick", side: 1 | 2 }` (spectator phone; side 1 = `player1Id`)

## Scoring

- Duel win (or walkover): 100. Bye: 50. Champion bonus: +200. Runner-up bonus: +100. Right “Who wins?” call: +10.
- The pick bonus is a tenth of a duel win on purpose: it keeps the crowd playing without outweighing the bracket. Even a perfect caller who sits out all 14 other duels of a 16-player bracket banks 140, less than a player who wins two duels; with coin-flip calls it averages 70, under one duel win.
- Points land live as each heat completes, so the TV leaderboard moves during the bracket. The practice duel is unscored.
- Byes go to the advancer with the fewest byes so far (seeded draw order breaks ties), so nobody sits out twice while others haven't.

## TV Requirement

- `requiresTV`: true
- The TV is required because it provides the shared bracket, duel callout, countdown, and draw signal that all duelists must react to together. When connected (`viewScreenConnected`), passive phone screens (waiting between duels, results, champion) collapse to compact "Eyes on the TV" / "Watch the TV" views.

## Round Configuration

- `defaultRoundCount`: 1
- `minRounds`: 1
- `maxRounds`: 1
- `supportsBracket`: true

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`

## UI Flow

1. Lobby / Join
2. Game loading — motion permission must already be enabled in the lobby
3. Instructions — all players see the western duel rules and confirm readiness
4. Bracket intro on TV
5. Duel preview — selected players are announced for 14 seconds; everyone else gets “Who wins?” on their phone
6. Calibration — both duelists lock their “facing away” orientation (phone up, screen facing them); the TV stamps a check on each card
7. Pace countdown — TV counts three paces, then “Steady…” for a seeded 1–3.5 s (picks lock here). Turning early → “False start!” (3 s), then a fresh “Steady…”; a second false start loses the duel
8. Draw phase — TV flashes DRAW! and plays the whip-crack (phones crack and buzz too); players turn and fire
9. Match result — winner advances, loser is eliminated; the TV shows who called it and right calls score +10
10. Next duel, or the bracket champion reveal (held 6 s)
11. Scoreboard

## State Machine

- Room-level states: `lobby` -> `game_loading` -> `instructions` -> `in_round` -> `scoreboard` -> `game_over`
- In-round duel substates:
  - `bracket_init`
  - `match_preview`
  - `calibrating`
  - `countdown`
  - `steady`
  - `foul` (false-start window, then the 3 s “False start!” pause)
  - `draw_live`
  - `match_result`
  - `tournament_complete`
- Transitions:
  - `start_game` -> instructions / bracket intro
  - preview timer complete -> calibration
  - both players calibrated or calibration timeout -> pace countdown
  - countdown complete -> steady (seeded 1–3.5 s) -> draw live
  - early turn during countdown or steady -> foul (400 ms window) -> 3 s pause -> steady (fresh seeded hold); a duelist's 2nd false start, or the 3rd double false start -> result
  - first valid shot / disconnect / duel timeout -> result
  - all heats complete in round -> next bracket round or champion

## Data Structures

- Player: `{ id, name, score, isEliminated, currentMatchOpponentId, motionPermission }`
- Orientation snapshot: `{ alpha, beta, gamma }`
- Match state:
  - `{ matchId, player1Id, player2Id, bracketRound, stage, calibrations, readyPlayerIds, drawAt, winnerId, loserId, shooterId, reactionMs, resolutionReason }`
  - plus `picks` (spectator id → side), `picksLocked`, `fouls` (duelist id → strikes), `doubleFouls`, `steadyRestarts`, `foulWindow`, `lastFalseStart`, `foulIds`
- Bracket heat: `{ id, playerIds, advancingIds, status }`

## Assets

- `models/revolver.glb` — rendered on player phones
- `audio/whip_crack.wav` — draw signal sound (TV, and duelists' phones — primed inside the Lock tap so iOS allows it)
- Fallback icon if the revolver model or WebGL fails: the requested `revolver` icon, with the `mark-western-standoff` hat standing in until it exists
- Western UI palette / bracket display art

## Performance & Constraints

- Phone orientation checks run on the client for readiness feedback but final validation happens on the server
- Server uses only small orientation payloads; bandwidth is minimal
- Duel timeout is 12 seconds after the draw so a match cannot stall indefinitely
- Calibration timeout is 20 seconds so one missing player cannot hold the bracket forever
- Preview duration is fixed at 14 seconds for physical setup consistency

## Failure Modes & Recovery

- Missing motion sensor or permission: the phone listens from the duel preview; if no valid reading arrives within 1.5 s it offers “Enable motion” (iOS `requestPermission()` from the tap) and “Lock in without motion”. A no-motion duelist skips the pose check but FIRE only counts 2 s after the draw. Events with null axes (desktop, accelerometer-only phones) count as no sensor.
- Phone lying face down at calibration: rejected with `bad_calibration` (“Hold your phone up…”)
- Invalid orientation payload: shot/calibration request is rejected and the phone shows feedback
- Early shot before draw: rejected with `standoff_invalid_shot` / `too_early`
- Early turn before the draw: a server-ruled false start (see above). Phones only report it after a 300 ms hold in a firing pose, so a glance, sensor noise or a lowered phone doesn't trigger it
- Spectator reloads mid-duel: their pick is migrated to the new session id and replayed by the round-state sync; a duelist keeps their strikes the same way
- Player disconnect during duel: connected opponent wins by disconnect resolution once reconnect grace is exceeded
- Calibration timeout with only one calibrated player: calibrated player advances
- Calibration timeout with zero calibrated players or duel timeout after draw: winner is chosen deterministically from a seeded tiebreak helper so the bracket always progresses
- Player reconnect with new session ID: server migrates calibration, pending score, and bracket references via `onPlayerReconnected`
- Player gone past the reconnect grace: their duels still to come in the current round are forfeited at once (the rival advances). If they come back, they keep the points they won and sit out until the next duel starts. After that they fight a duel the bracket still holds for them, for example in the next round after a win, or they pick as a spectator. A duel already forfeited stays forfeited. Bye and win points drawn while they were away still reach them.

## AI Integration Guide

- Purpose: optional future use for generating western announcer lines, duel intro text, or sound-selection recommendations
- Input to model:
```json
{
  "id": "registry-44-western-standoff",
  "phase": "match_preview",
  "player1": "Alex",
  "player2": "Blair",
  "style": "dramatic-western"
}
```
- Expected model output:
```json
{
  "announcerLine": "Alex and Blair step into the dust for a high-noon showdown."
}
```

### Example prompt skeleton
```
Generate western duel announcer copy for: {"id":"registry-44-western-standoff","phase":"match_preview","players":2}
Return: {"announcerLine":"..."}
```

## Test Cases / Acceptance Criteria

- Orientation normalization handles wraparound and rejects invalid payloads
- Tests use realistic device angle triples (built from physical poses and converted to the angles Chrome reports): an honest about-face passes in portrait or sideways with ±35° wobble; a quarter turn fails; flat-at-the-hip is not aimed; a face-down phone can't calibrate
- A shot before the draw (including during “Steady…”) is rejected with `too_early`
- False starts: pacing with up to 60° wobble in any grip never fouls; an early about-face in the firing pose does; a phone hanging at the side doesn't. The first false start restarts “Steady…” (the running hold never fires the draw), the second by the same duelist loses, a double false start is a restart without a strike, and repeated doubles end in the seeded tiebreak
- Picks: spectators only, open until “Steady…”, live split broadcast, right calls pay +10 when locked, void when the duel ends before locking, unscored in practice, kept across a reconnect
- A shot after draw but without enough turn is rejected with `not_turned` and the measured `turnDeg`
- A valid shot after the draw resolves the duel immediately
- The phone's mirrored pose math matches the server on a grid of angles
- The champion screen stays up for 6 s before the scoreboard; a 5-player bracket never gives anyone two byes
- Session ID reconnect migrates current match calibration state and pending scores
- Duel flow broadcasts preview, calibration, countdown, draw, and result messages in sequence
- Stale timeouts from a previous duel cannot resolve a later duel
- Full server unit suite passes with western standoff tests included

## Implementation Tasks

1. Add server game plugin and pure orientation helper logic
2. Build bracket-driven duel lifecycle with preview, calibration, countdown, and draw phases
3. Add player phone UI with motion input, local pose feedback, and revolver model render
4. Add TV duel presentation and champion screen
5. Add instruction slides and game registry metadata
6. Add automated server tests for logic, duel flow, reconnect handling, and timeout safety
