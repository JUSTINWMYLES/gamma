## Title

Camp Fire

## ID

registry-17-fire-match-blow-shake

## One-line Summary

A race: strike a match, blow the flame up, shake to fan it to full blaze, then douse it. First fire out wins.

## Long Description

Every player races through the same four stages on their own fire. The phone shows your fire (the same night-scene campfire as the TV) and the control for the current stage. The TV shows everyone's fire in a grid, each one reacting live to its player's sparks, gusts, shakes and water, with a finish-place medal as each fire goes out. Ranking is by finish order. Players who don't finish are ranked by stages completed, then progress on their current stage.

Each stage has a target; every accepted input adds progress. Targets grow each round.

| Stage | Phone input | Gain per input | Target (round 1, +per round) |
|---|---|---|---|
| Strike | Swipe across the striker strip (one stroke ≥ ~22 % of its width) / tap it | 2 per stroke / 1 per tap | 16 (+4) |
| Blow | Blow on the mic: breath meter, frames every 150 ms while above threshold | amplitude 0.5–2 (clamped 0.3–2 on the server) | 30 (+5) |
| Shake | Shake: accepted at > 1.45 g, 220 ms debounce | 3 × magnitude (magnitude clamped 0.5–2.5) | 80 (+12) |
| Douse | Tap the water button | 1 per tap | 30 (+8) |

A decent player takes roughly 2–5 s per stage, and blow and shake are the longest.

## Sensors and fallbacks

- **Breath meter (mic).** The phone opens the mic during Strike, with echo cancellation, noise suppression and auto gain turned off. It reuses the lobby's stream when there is one. It learns the room's noise floor (its first ~0.5 s of Blow plus the Strike period), and a blow counts at 15 dB above that floor (at least −38 dBFS, floor capped at −35 dBFS). Audio never leaves the phone; only "blow, amplitude x" messages are sent. If the AudioContext is suspended (iOS), the phone shows "Tap to light your breath meter".
- **Mic fallback.** If the mic is off (skipped in the lobby), blocked, unavailable, digitally silent for 1.5 s, or produces no blow for 5 s, the phone offers "Tap fast to blow" (0.75 per tap, slower than blowing). If the mic was skipped, it also offers "Turn on mic".
- **Motion fallback.** If motion is off, there are no devicemotion events for 3 s, or no shake for 5 s, the phone offers "Tap fast to fan" (2 per tap, slower than shaking). If motion is off or stalled on iOS, it also offers "Turn on motion".
- **Mid-game grants.** Turning a sensor on in-game sends `fire_sensor_status {available: true}`, which the server records as a game-scoped grant (sensor messages are otherwise gated on the lobby permission). `available: false` marks the TV tile "no mic" / "no motion". Tap-fallback players show "tapping" on the TV.
- There is no auto-skip: a stage is only ever passed by doing it, whether by sensor or by tapping.

## Round flow

1. 3 s countdown, then `fire_round_start` (targets, `timeLeftMs`, snapshot). Clients count down locally from `timeLeftMs` and re-anchor on every `fire_update`.
2. Inputs: `fire_strike {swipe}`, `fire_blow {amplitude}`, `fire_blow_tap`, `fire_shake {magnitude}`, `fire_shake_tap`, `fire_tap`, `fire_sensor_status {sensor, available}`.
3. `fire_update` goes out every 250 ms when something changed (1 s heartbeat), with `{timeLeftMs, lastCall, players[]}`.
4. On each stage completion the player gets `fire_player_stage_complete {stage, stageIndex, stageMs}`. On finishing, they get `fire_player_finished {place, timeMs, racers}` (ties share a place). The phone shows e.g. "1st! 8.4 s".
5. **Last call:** once someone has finished and at most a quarter of the racers (at least one) are still going, the round timer drops to at most 10 s. Dropped or long-disconnected players don't hold the round open.
6. The round ends when every racer has finished, last call runs out, or the lobby time limit is reached. `fire_round_end {reason, playerResults[rank, timeMs, stagesCompleted…]}` is followed by a 4 s results hold.

## Scoring (per round)

- Finishers: 100 + (n − rank + 1) × 15, where n is the number of racers.
- Non-finishers: 20 per completed stage. They get no rank bonus.
- A racer who drops out (past the reconnect grace, or leaves) keeps the progress they made. Their fire stays on the TV, they are ranked and counted in n, and the points reach them when they come back. A racer who comes back mid-round sits out the rest of it, with their fire under their new session.
- Bracket heats use the same kept progress: a racer who won the race and then dropped still wins the heat, and plays the next one if they are back before it starts. A heat place whose player was away when the heat started ranks below every racer, even one who never moved.

Default 3 rounds (`1–6`), `1–16` players. Fixed-tree bracket mode (`supportsBracket = true`, `bracketCapable = true` via `BaseGame.runBracketWaves`) is supported: finishers are ordered by time, others by stages and progress.

## Target Platforms

- Primary: phone with mic and accelerometer; every stage is also playable by touch alone.
- TV: optional (display only).

## Test Cases / Acceptance Criteria

- `server/tests/fire-match-blow-shake.test.ts`: rules, gating, fallbacks, ranking, last call, resync, audit fixes.
- `client/app/src/games/shared/campfire.test.ts`: blow detector, swipe counter, local progress, timers.
- `client/app/src/games/viewer/campfireLayout.test.ts`: 1–16 fires fit 960×540 / 1280×720 / 1920×1080 TVs.
