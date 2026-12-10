## Title

Western Standoff

## ID

registry-44-western-standoff

## One-line Summary

Two players stand back-to-back, turn on the draw, and race to land the first valid quick-draw shot in a single-elimination western bracket.

## Long Description

Western Standoff is a same-room reaction duel built around phone orientation. The tournament runs as a 1v1 single-elimination bracket shown on the TV. Each duel begins with a 10-second “you’re up next” preview so the selected players can step into position. They stand back-to-back and lock their facing direction with the phone held up in front of them, screen facing them (the one grip, drawn on the calibrate screen). They take three paces apart, then hold “Steady…” for a random 1–3.5 seconds. When the TV flashes DRAW! and cracks the whip, players turn all the way around, keep the phone up facing their rival, and tap FIRE. The server only accepts shots after the draw and only when the device orientation proves the player turned around (≥125° from the locked facing) with the phone raised. First valid shot wins the duel and advances.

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
- 10-second duel preview before each matchup
- Per-player orientation calibration while standing back-to-back
- Shared three-pace countdown, then a seeded random “Steady…” hold (1–3.5 s), then a synchronized draw signal
- Server-authoritative shot validation using phone orientation at tap time
- First valid shot after the draw wins the duel

## Player Interactions

- Controls: touch to calibrate and fire (FIRE fires on touch-down); device orientation / gyroscope for pose validation
- Feedback: TV duel callout and calibration check marks, TV white flash + DRAW! slam + whip-crack, phone red flash + FIRE pop + haptic, live turn meter and “turned / phone up” checks, shake + reason on a rejected shot, muzzle flash on the winner's TV card and the loser's hat flying off, champion reveal with confetti

## Required Inputs / Sensors

- `touch`
- `gyroscope`
- `deviceorientation`

## Outputs / Network

- Phone output: 3D revolver (lobby/preview/between duels only — hidden from calibration to the shot so nothing jumps), preview, calibration with the grip diagram, pace countdown and “Steady…”, live turn meter, FIRE pinned to the bottom thumb zone with feedback above it, result, champion screen
- TV output: duel announcement, calibration check marks per duelist, three paces and “Steady…”, DRAW! with whip-crack, draw timer, result (winner, reaction time counting up, friendly reason), champion screen, leaderboard, and a bracket strip from `state.bracket` (one column per round, byes marked, live duel pulsing)
- TV music (`le_grand_chase`) plays between duels and is silenced from calibration until the result (needs the viewer music-override hook for this game)
- Key server messages:
  - `standoff_bracket_init`
  - `standoff_match_preview`
  - `standoff_calibrate_start`
  - `standoff_ready`
  - `standoff_calibration_saved`
  - `standoff_paces_countdown`
  - `standoff_steady` (the hold has begun; its length is never sent)
  - `standoff_draw`
  - `standoff_invalid_shot`
  - `standoff_match_result`
  - `standoff_bracket_round_advance`
  - `standoff_tournament_complete`
- `standoff_ready` carries `readyPlayerIds`; `standoff_invalid_shot` carries `reason` (`too_early`, `not_turned`, `not_aimed`, `handicap`, `not_calibrated`, `invalid_orientation`, `bad_calibration`), a player-facing `message`, and `turnDeg` for `not_turned`/`not_aimed`
- `standoff_tournament_complete` carries `championBonus` / `runnerUpBonus`
- Client input payloads:
  - `{ action: "standoff_calibrate_done", alpha, beta, gamma }` or `{ action: "standoff_calibrate_done", noMotion: true }`
  - `{ action: "standoff_shoot", alpha, beta, gamma }` (plus `noMotion: true` after a no-motion lock-in)

## Scoring

- Duel win (or walkover): 100. Bye: 50. Champion bonus: +200. Runner-up bonus: +100.
- Points land live as each heat completes, so the TV leaderboard moves during the bracket. The practice duel is unscored.
- Byes go to the advancer with the fewest byes so far (seeded draw order breaks ties), so nobody sits out twice while others haven't.

## TV Requirement

- `requiresTV`: true
- The TV is required because it provides the shared bracket, duel callout, countdown, and draw signal that all duelists must react to together.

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
5. Duel preview — selected players are announced for 10 seconds
6. Calibration — both duelists lock their “facing away” orientation (phone up, screen facing them); the TV stamps a check on each card
7. Pace countdown — TV counts three paces, then “Steady…” for a seeded 1–3.5 s
8. Draw phase — TV flashes DRAW! and plays the whip-crack (phones crack and buzz too); players turn and fire
9. Match result — winner advances, loser is eliminated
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
  - `draw_live`
  - `match_result`
  - `tournament_complete`
- Transitions:
  - `start_game` -> instructions / bracket intro
  - preview timer complete -> calibration
  - both players calibrated or calibration timeout -> pace countdown
  - countdown complete -> steady (seeded 1–3.5 s) -> draw live
  - first valid shot / disconnect / duel timeout -> result
  - all heats complete in round -> next bracket round or champion

## Data Structures

- Player: `{ id, name, score, isEliminated, currentMatchOpponentId, motionPermission }`
- Orientation snapshot: `{ alpha, beta, gamma }`
- Match state:
  - `{ matchId, player1Id, player2Id, bracketRound, stage, calibrations, readyPlayerIds, drawAt, winnerId, loserId, shooterId, reactionMs, resolutionReason }`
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
- Preview duration is fixed at 10 seconds for physical setup consistency

## Failure Modes & Recovery

- Missing motion sensor or permission: the phone listens from the duel preview; if no valid reading arrives within 1.5 s it offers “Enable motion” (iOS `requestPermission()` from the tap) and “Lock in without motion”. A no-motion duelist skips the pose check but FIRE only counts 2 s after the draw. Events with null axes (desktop, accelerometer-only phones) count as no sensor.
- Phone lying face down at calibration: rejected with `bad_calibration` (“Hold your phone up…”)
- Invalid orientation payload: shot/calibration request is rejected and the phone shows feedback
- Early shot before draw: rejected with `standoff_invalid_shot` / `too_early`
- Player disconnect during duel: connected opponent wins by disconnect resolution once reconnect grace is exceeded
- Calibration timeout with only one calibrated player: calibrated player advances
- Calibration timeout with zero calibrated players or duel timeout after draw: winner is chosen deterministically from a seeded tiebreak helper so the bracket always progresses
- Player reconnect with new session ID: server migrates calibration, pending score, and bracket references via `onPlayerReconnected`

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
