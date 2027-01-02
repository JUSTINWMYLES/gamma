## Title

Shave The Yak

## ID

registry-19-shave-the-yak

## One-line Summary

Time-limited swipe mini-game: shave as much of a 3D cartoon yak as possible; slipping off the yak mid-swipe shoves it aside, sets it wobbling and resets your combo — shake your phone to steady it.

## Long Description

A cartoon yak covered in shaggy fur stands on each player's phone. Players get 20 seconds (configurable) to shave as much of it as they can: swiping a finger across the fur shaves it off, and dragging the grass beside the yak turns the camera so they can reach its sides, back and belly. Slipping off the yak in the middle of a swipe is a miss: the yak is shoved the way the finger pushed it (it skids and turns), it starts to wobble — teetering on its hooves, which makes the next swipe easier to slip off — and the combo resets. Left alone the yak only calms down slowly; shaking the phone steadies it in about half a second (players without a motion sensor hold a Steady button instead).

Players are ranked by how much of the yak they shaved (% of the visible fur), with a small bonus for shaving cleanly. At time's up every phone photographs its own shaved yak and the TV shows the photos with the results.

## Target Platforms

- Primary: mobile, web (phone controller); TV optional (shows the live race and photo finish)
- Configuration: 1–16 players, 1–3 rounds (default 1), default 20 s timer; supports fixed-tree bracket mode (`supportsBracket = true`, `bracketCapable = true` via `BaseGame.runBracketWaves`)

## Core Mechanics

- Touch hit detection on a 3D yak: a swipe that starts on the fur shaves it (raycast to the fur shell's UV texture, erased locally and sent to the server); a drag that starts beside the yak turns the camera; two fingers on the grass zoom and turn.
- Yak movement: a swipe that slips off the yak is a miss. The server turns the push into a shove — the yak slides along the swipe (up to a limit) and turns by the push's torque, like a turntable seen from above — and adds `WOBBLE_PER_MISS` (0.45, up to 1) of wobble. On the phone a wobbling yak teeters on its hooves (a roll about the ground under it plus a small yaw wiggle, amplitude ∝ wobble), so the fur moves under the finger and the next swipe slips off more easily. Shove, turn and wobble decay back to calm together, slowly (time constant 6 s).
- Shake to steady (the optional accelerometer mechanic): every shake peak the phone feels (|acceleration incl. gravity| above 15 m/s², re-armed below 11.5) is one jolt, sent as `steady`. Each jolt keeps half of the shove and turn and takes 0.3 off the wobble; once the yak's unsteadiness (the largest of wobble, shove ÷ 90 px and turn ÷ 0.7 rad) is under 0.06 it snaps back to the centre and counts as steadied. One slip takes about 3 jolts (≈ ½ s of shaking), a fully rattled yak 4–5. Jolts closer than 90 ms count once. Shaking costs shaving time, so it's a choice: steady the yak, or keep scraping at a teetering one. It doesn't score points.
- No motion (desktop, motion denied or blocked, no sensor): while the yak is wobbly the phone shows a "Hold to steady" button instead; holding it sends a jolt every 200 ms (a tap sends one), so it takes about as long as shaking. On iPhone the button also offers to turn motion on (the lobby's permission, asked again from the tap).
- Combo: shaving without slipping builds a streak. Every 2 % of the yak shaved in a row adds one combo level, up to 5; fur shaved at level L earns ×(1 + 0.01·L), so ×1.00 … ×1.05. A miss resets the streak. The streak counts fur, not strokes, so one long scrub builds it exactly as fast as many flicks.
- Scoring: `score = round(% shaved × 10 + combo bonus)`; the bonus is at most 5 %, so the score is mainly the % shaved, and between players who never slip, more fur always scores more.
- Shaved %: the server keeps one mask per fur shell (body 300 × 280, head 150 × 140) and weighs every cell by the patch of fur surface it covers. Cells buried inside another part (head fur inside the body or snout, body fur inside the head or legs) are worth nothing, so a fully shaved yak reads 100 % and the bar follows the skin you can see (`furWeights.ts`).
- Ranks: S ≥ 90 %, A ≥ 70 %, B ≥ 50 %, C ≥ 25 %, else D. The thresholds live only on the server (`shavedPercent.ts`, `RANK_THRESHOLDS`) and are sent to the clients.

## Player Interactions

- Controls: swipe the fur to shave; drag the grass to turn; two-finger pinch on the grass to zoom. A second finger that lands during a shave ends that stroke. Shake the phone (or hold the Steady button) to steady a wobbling yak.
- Phone feedback: fur erases under the finger; fur clippings fall to the grass; "+N %" floaters at the finger; a progress bar with C/B/A/S rank ticks and a rank chip that pops when you climb; a combo multiplier pill (×1.00 … ×1.05, "MAX"); a pink edge flash plus an error vibration on a miss, and the multiplier pill shakes back to ×1.00; a light tick when a stroke starts on fur; the timer pulses over the last 5 seconds. While the yak is wobbly a card over the grass says "Wobbly! Shake to steady" (or holds the "Hold to steady" button) with a pink meter of how rattled it still is; every jolt wiggles its icon and ticks the phone; steadying it stamps "Steady!" with a success vibration.
- TV: one column per player in a fixed order, a crown over the leader, bars that fill as players shave with "+N %" chips on big jumps, rank letters, points and combo multipliers. A player whose yak is wobbling gets a pink "Wobbly" chip and their name teeters until they steady it, then a mint "Steady!" chip pops. At time's up each player's photo of their shaved yak fills their bar.

## Required Inputs / Sensors

- `touch` for swipes (primary). Needs WebGL 2; without it the phone says so instead of showing a blank view.
- Optional `accelerometer` (`devicemotion`) for shake to steady, using the motion permission the lobby asks for. Every player can play without it: the Steady button replaces shaking.
- No camera. The first draft allowed an opt-in, local-only "camera-based proof"; the game doesn't use the camera (see "Not built"). The photo finish is a render of the game's own 3D view.

## Outputs / Network

- Phone → server: `game_input { action: "swipe", strokeId, part: "body" | "head", points: [x0,y0, …] (2–32 points), onTarget }`, batched to ≤ 20 messages/s. On-target points are fur-texture coordinates (0–300 × 0–280); a miss carries two viewport points scaled to the same range (last spot on the fur, where the finger left the yak).
- Phone → server: `game_input { action: "steady" }` — one jolt (sent only while the yak is unsteady, ≥ 105 ms apart).
- Phone → server: `game_input { action: "yak_photo", image }` — during the reveal only, once per round: a 240 × 180 JPEG data URL (≤ 60 000 characters; the server accepts only `data:image/jpeg|webp|png;base64,…`).
- Server → phone: `shave_update` (%, rank, score, combo, multiplier, yak pose with `wobble` and `unsteady`), `yak_nudge` (absolute pose + the reset combo), `yak_steady` (pose after a jolt, `steadied`, `steadies`), `yak_mask_sync` (run-length masks, after a refresh mid-round).
- Server → everyone: `yak_round_start { round, participantIds, bracket, rules }` (rules include `poseRecoverMs`, `steadyEpsilon`, `steadyMinIntervalMs`), `yak_round_over { round, practice, players[] }` (by place).
- Server → displays only: `shave_progress_all { players[] }` every 500 ms while anything changed (each row carries `unsteady` and `steadies`); `yak_photo { playerId, image }`.

## UI Flow

1. Lobby: players join and ready up; the host can set the round time (default 20 s) and the number of rounds (1–3).
2. Instructions (4 slides), then a 3-second countdown.
3. In round: players shave; the phone shows shaved %, rank, score, combo multiplier and time left; the TV shows the race.
4. Time's up (about 5 s, still in the round, so the photo finish stays up about 4 s): each phone stamps "Time's up!", its rank letter, its place and score, and the camera turns once slowly around the shaved yak (the "replay of the shaved area"). Half a second in, the phone photographs its settled yak from a three-quarter view and sends it to the TV. The TV stamps "Time!", then each column's rank and place one after another, and each player's photo fills their bar as it arrives; the winner gets a crown and confetti.
5. Round end (scores), next round or the scoreboard and game over.

## State Machine

- `lobby` -> `instructions` -> `countdown` -> `in_round` (play, then the reveal hold) -> `round_end` -> (`countdown` …) -> `scoreboard` -> `game_over`

## Data Structures

- PlayerRound (server, per player per round): body and head masks, shaved weight per shell, hits, misses, combo streak / level / best, bonus points, yak pose (offset, yaw, wobble, time set), last jolt time, times steadied, colour slot.
- Photos (server, this round only, cleared at the next round): playerId → image data URL.
- RoundResult (`yak_round_over`): `{ playerId, playerName, slot, shavedPercent, rank, score, comboMax, hits, misses, place }`.
- GameConfig: `{ timeLimitSecs, roundCount, practiceRoundEnabled }`.

## Assets

- The 3D yak is built in code on the phone (three.js spheres, tubes and cylinders, a procedural fur canvas texture). Its look is fixed; only its pose (shove, turn, wobble) and the camera move. The photo finish is the same scene rendered once from a second camera.
- No image or sound assets.

## Performance & Constraints

- Swipes are batched (≤ 20 messages/s per phone); the TV board is sent only when something changed, only to displays.
- Fur clippings are pooled (60) and time-based; reduced motion keeps one per sample and skips the hop, floaters, shakes and the reveal spin, and a wobbling yak leans still instead of teetering.
- Steady jolts go out only while the yak is unsteady, at most ~10 a second; the photo is one ~10–20 kB JPEG per player per round, relayed only to displays.

## Failure Modes & Recovery

- Refresh mid-round: the server re-sends the line-up, HUD stats, yak pose (with its wobble) and the shaved masks, and the phone clears those patches from its fresh fur. A refresh during the reveal gets the result.
- A display that joins mid-round gets the line-up and the race board; during the reveal it gets the board, the result and the photos so far.
- No motion events (no sensor, denied, blocked, or iOS after a reload): the Steady button appears instead of the shake prompt.
- A phone that can't take the photo (no WebGL, an error) just doesn't send one; its TV column keeps its bar.
- Swipes after the timer (or during the reveal) are ignored by the server.

## Test Cases / Acceptance Criteria

- On-target swipes increase the shaved %; a miss shoves and turns the yak by the push's torque, adds wobble, resets the combo, and the pose recovers (slowly) over time.
- Shake to steady: each jolt halves the shove and takes 0.3 off the wobble; one slip is steadied in ≤ 3 jolts, a fully rattled yak in 4–5; too-fast jolts, jolts at a calm yak and jolts after the timer do nothing.
- Photo finish: accepted only during the reveal, once per player, only as a small base64 image data URL, and sent only to displays.
- Shaved % matches the weighted mask; a fully shaved yak reads 100 % (S rank).
- A long scrub never loses to fewer % shaved with flicks; the combo bonus stays ≤ 5 %.
- Rounds last the configured time, then hold for the reveal; the reveal's places match the banked scores.
- See `server/tests/shave-the-yak.test.ts`.

## Not built

- Camera proof. The first draft only said to avoid the camera by default and that any camera-based proof must be opt-in with local-only processing; it never described a mechanic. (Its "proof fails validation → retry or manual review", "rewards persist across sessions" and "task queue and validation pipeline" lines don't belong to this game: there is no proof step, no reward store and no database here.) A camera photo kept on the phone, as that rule requires, proves nothing to anyone else; there is nothing real-world to prove (the yak is virtual and the server already holds the shaved masks); and a 20-second round with a 5-second reveal leaves no time to take one. What keeps the intent instead is the photo finish: the proof of each shave is a picture of the shaved yak itself, rendered on the phone (no camera, no permission, nothing personal), shown to the room on the TV.
