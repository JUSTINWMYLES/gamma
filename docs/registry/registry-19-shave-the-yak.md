## Title

Shave The Yak

## ID

registry-19-shave-the-yak

## One-line Summary

Time-limited swipe mini-game: shave as much of a 3D cartoon yak as possible; slipping off the yak mid-swipe shoves it aside and resets your combo.

## Long Description

A cartoon yak covered in shaggy fur stands on each player's phone. Players get 20 seconds (configurable) to shave as much of it as they can: swiping a finger across the fur shaves it off, and dragging the grass beside the yak turns the camera so they can reach its sides, back and belly. Slipping off the yak in the middle of a swipe is a miss: the yak is shoved the way the finger pushed it (it skids and turns, then drifts back to the middle over a few seconds) and the combo resets.

Players are ranked by how much of the yak they shaved (% of the visible fur), with a small bonus for shaving cleanly.

## Target Platforms

- Primary: mobile, web (phone controller); TV shows the live race

## Core Mechanics

- Touch hit detection on a 3D yak: a swipe that starts on the fur shaves it (raycast to the fur shell's UV texture, erased locally and sent to the server); a drag that starts beside the yak turns the camera; two fingers on the grass zoom and turn.
- Yak movement: a swipe that slips off the yak is a miss. The server turns the push into a shove — the yak slides along the swipe (up to a limit) and turns by the push's torque, like a turntable seen from above — and the pose then decays back to the centre (time constant 3 s), so a miss is a setback rather than a permanent change.
- Combo: shaving without slipping builds a streak. Every 2 % of the yak shaved in a row adds one combo level, up to 5; fur shaved at level L earns ×(1 + 0.01·L), so ×1.00 … ×1.05. A miss resets the streak. The streak counts fur, not strokes, so one long scrub builds it exactly as fast as many flicks.
- Scoring: `score = round(% shaved × 10 + combo bonus)`; the bonus is at most 5 %, so the score is mainly the % shaved, and between players who never slip, more fur always scores more.
- Shaved %: the server keeps one mask per fur shell (body 300 × 280, head 150 × 140) and weighs every cell by the patch of fur surface it covers. Cells buried inside another part (head fur inside the body or snout, body fur inside the head or legs) are worth nothing, so a fully shaved yak reads 100 % and the bar follows the skin you can see (`furWeights.ts`).
- Ranks: S ≥ 90 %, A ≥ 70 %, B ≥ 50 %, C ≥ 25 %, else D. The thresholds live only on the server (`shavedPercent.ts`, `RANK_THRESHOLDS`) and are sent to the clients.

## Player Interactions

- Controls: swipe the fur to shave; drag the grass to turn; two-finger pinch on the grass to zoom. A second finger that lands during a shave ends that stroke.
- Phone feedback: fur erases under the finger; fur clippings fall to the grass; "+N %" floaters at the finger; a progress bar with C/B/A/S rank ticks and a rank chip that pops when you climb; a combo multiplier pill (×1.00 … ×1.05, "MAX"); a pink edge flash plus an error vibration on a miss, and the multiplier pill shakes back to ×1.00; a light tick when a stroke starts on fur; the timer pulses over the last 5 seconds.
- TV: one column per player in a fixed order, a crown over the leader, bars that fill as players shave with "+N %" chips on big jumps, rank letters, points and combo multipliers.

## Required Inputs / Sensors

- `touch` for swipes (primary). Needs WebGL 2; without it the phone says so instead of showing a blank view.

## Outputs / Network

- Phone → server: `game_input { action: "swipe", strokeId, part: "body" | "head", points: [x0,y0, …] (2–32 points), onTarget }`, batched to ≤ 20 messages/s. On-target points are fur-texture coordinates (0–300 × 0–280); a miss carries two viewport points scaled to the same range (last spot on the fur, where the finger left the yak).
- Server → phone: `shave_update` (%, rank, score, combo, multiplier, yak pose), `yak_nudge` (absolute pose + the reset combo), `yak_mask_sync` (run-length masks, after a refresh mid-round).
- Server → everyone: `yak_round_start { round, participantIds, bracket, rules }`, `yak_round_over { round, practice, players[] }` (by place).
- Server → displays only: `shave_progress_all { players[] }` every 500 ms while anything changed.

## UI Flow

1. Lobby: players join and ready up; the host can set the round time (default 20 s) and the number of rounds (1–3).
2. Instructions (4 slides), then a 3-second countdown.
3. In round: players shave; the phone shows shaved %, rank, score, combo multiplier and time left; the TV shows the race.
4. Time's up (about 3.5 s, still in the round): each phone stamps "Time's up!", its rank letter, its place and score, and the camera turns once slowly around the shaved yak (the "replay of the shaved area"). The TV stamps "Time!", then each column's rank and place one after another; the winner gets a crown and confetti.
5. Round end (scores), next round or the scoreboard and game over.

## State Machine

- `lobby` -> `instructions` -> `countdown` -> `in_round` (play, then the reveal hold) -> `round_end` -> (`countdown` …) -> `scoreboard` -> `game_over`

## Data Structures

- PlayerRound (server, per player per round): body and head masks, shaved weight per shell, hits, misses, combo streak / level / best, bonus points, yak pose (offset, yaw, time set), colour slot.
- RoundResult (`yak_round_over`): `{ playerId, playerName, slot, shavedPercent, rank, score, comboMax, hits, misses, place }`.
- GameConfig: `{ timeLimitSecs, roundCount, practiceRoundEnabled }`.

## Assets

- The 3D yak is built in code on the phone (three.js spheres, tubes and cylinders, a procedural fur canvas texture). Its look is fixed; only its pose and the camera move.
- No image or sound assets.

## Performance & Constraints

- Swipes are batched (≤ 20 messages/s per phone); the TV board is sent only when something changed, only to displays.
- Fur clippings are pooled (60) and time-based; reduced motion keeps one per sample and skips the hop, floaters, shakes and the reveal spin.

## Failure Modes & Recovery

- Refresh mid-round: the server re-sends the line-up, HUD stats, yak pose and the shaved masks, and the phone clears those patches from its fresh fur. A refresh during the reveal gets the result.
- A display that joins mid-round gets the line-up and the race board.
- Swipes after the timer (or during the reveal) are ignored by the server.

## Test Cases / Acceptance Criteria

- On-target swipes increase the shaved %; a miss shoves and turns the yak by the push's torque, resets the combo, and the pose recovers over time.
- Shaved % matches the weighted mask; a fully shaved yak reads 100 % (S rank).
- A long scrub never loses to fewer % shaved with flicks; the combo bonus stays ≤ 5 %.
- Rounds last the configured time, then hold for the reveal; the reveal's places match the banked scores.
- See `server/tests/shave-the-yak.test.ts`.

## Not built

- Bracket (1v1) mode exists on the server (only each wave's heat players shave; the champion gets +200) but no lobby control turns it on.
- An optional accelerometer "shake to stabilise" and camera proof were in the first draft; they are not part of the game.
