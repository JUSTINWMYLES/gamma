## Title

Grid Tap Colors

## ID

registry-10-grid-tap-colors

## One-line Summary

Phones laid on the ground form a grid; players take turns racing through a 10-tap lit-phone sequence.

## Long Description

Every player's phone goes face-up on the floor in the grid the TV shows; each phone shows a big
number for its spot. The host confirms with "Phones are ready" (or the 90-second placement clock
runs out). Each round, every phone glows white for a moment (a dark phone needs waking), then
racers are announced by name and get 10 seconds to get in position. After a 3·2·1·GO on the TV,
one phone at a time lights up full-screen; tap it and the next one lights up immediately. A run is
10 taps, capped at 20 seconds.

With fewer than 8 players racers go one at a time across the whole grid. With 8–15 players two
racers go at once, and with 16 four do: the grid is split into contiguous colour lanes, one per
racer, and each racer only taps the phones glowing their lane colour (mostly other people's phones).

## Target Platforms

- Primary: mobile, local network discovery

## Core Mechanics

- Grid phone layout with server-computed patterns (2–16 players; the 17–32 layouts are unused)
- Speed taps: phone lights up → tap → next phone → repeat, 10 taps per run (20 s cap)
- Head-to-head lanes for 8+ players (2 racers, or 4 at 16 players)
- Racer announcement with a 10-second get-in-position countdown, then a 3-second 3·2·1·GO
- Turn order is reshuffled (seeded) every round
- Round metrics: overall completion time, average press time, fastest press time
- Host confirms grid placement once, before the first round (90 s auto-proceed)

## Player Interactions

- Controls: tap the currently lit phone as fast as possible
- Host: confirms phones are placed via the "Phones are ready" button (placement clock shown
  on the TV and the host's phone)
- Feedback: the lit phone fills the whole screen with the racer's colour; a tap flashes white,
  pops a check mark and buzzes; progress bars on the lit phone and the TV; a run clock per racer
  on the TV

## Scoring

- Place points on each racer's own (server-observed) completion time: 100 / 80 / 65 / 50 / 40 /
  30 / 25 / 20 / 15 / 10 (10 for every later place). Runs that hit the 20 s cap rank after every
  finisher, by taps landed. A racer who landed no taps scores 0.
- Three prizes, +50 each: fastest run and best average press (finishers only), quickest single
  press (any run). Ties share the place and each tied player gets the full prize.
- The TV shows the three prizes as award cards for 5 s at the end of each round.
- Practice rounds show the same results and awards but score nothing.

## Required Inputs / Sensors

- `touch`, `network` for coordination

## Outputs / Network

- Messages: grid_setup, grid_phone_assignment, grid_round_start, grid_player_announce,
  grid_group_start, grid_phone_light, grid_phone_state, grid_tap_confirmed, grid_tap_progress,
  grid_player_complete, grid_group_results, grid_round_scores, grid_waiting_for_admin, grid_music
- `grid_waiting_for_admin { timeoutMs (time left), totalMs }`
- `grid_group_start { …, lanes[{playerId, playerName, lane, color}], startsInMs, runCapMs, runEndsInMs }`
  (relative times, so device clocks don't matter)
- `grid_phone_state { phoneIndex, color, lit, tapped? }` (TV only; `tapped` = a landed tap)
- `grid_round_scores { round, scores, practice, categoryWinners[{category, playerId, playerName, valueMs}],
  placements[{playerId, playerName, place, rankPoints, bonusPoints, points}], displayMs }`

## UI Flow

1. Instructions (5 slides explaining the game)
2. Grid setup (first round only) → TV shows the layout and a placement clock; each phone shows
   its big number and a mini-map of the grid
3. Host confirms phones placed → game_input: admin_grid_ready (or the 90 s clock runs out)
4. Round start → all phones glow white for 2 s (grid check)
5. Racers announced (10 s countdown) → 3·2·1·GO on the TV (3 s) → run starts
6. One phone lights at a time until 10 taps are landed or the 20 s cap
7. Turn results (4 s: times, averages and a dot per press) → next racers → round awards (5 s)

## State Machine

- `game_loading` → `instructions` → `countdown` → `in_round` → `round_end` → `scoreboard`
- Server sub-phases (`syncPhase`): waiting_admin → white_ready → player_announce → playing →
  group_results → (next group) … → round_scores

## Data Structures

- PhoneAssignment: { phoneId, displayNumber, color, groupIndex }
- GridLayout: { cols, rows }
- SpeedTapPlayerResult: { playerId, completionTimeMs, tapTimesMs[], completed }
- Display metrics: overall completion, average press time, fastest press time

## Grid Layout Patterns

| Players | Grid | Layout |
|---------|------|--------|
| 2 | 2×1 | ▪▪ |
| 3 | 3×1 | ▪▪▪ |
| 4 | 2×2 | ▪▪ / ▪▪ |
| 5–6 | 3×2 | ▪▪▪ / ▪▪▪ |
| 7–8 | 4×2 | ▪▪▪▪ / ▪▪▪▪ |
| 9 | 3×3 | ▪▪▪ / ▪▪▪ / ▪▪▪ |
| 10–12 | 4×3 | ▪▪▪▪ / ▪▪▪▪ / ▪▪▪▪ |
| 13–16 | 4×4 | 4 rows of 4 |
| 17–20 | 5×4 | 4 rows of 5 |
| 21–25 | 5×5 | 5 rows of 5 |
| 26–30 | 6×5 | 5 rows of 6 |
| 31–32 | 8×4 | 4 rows of 8 |

## Assets

- Color palettes (8 colors, 4 lane colours), flash FX, countdown timer

## Performance & Constraints

- Low-latency sync to ensure phone lights align across devices
- 20-second cap per run prevents indefinite waiting
- 90-second placement clock (shown on the TV and the host's phone); the host normally proceeds
  early with "Phones are ready"
- The lobby shows a fixed "10 taps per run" row for this game instead of the time-limit stepper;
  `gameConfig.timeLimitSecs` is not read

## Failure Modes & Recovery

- Admin doesn't confirm: the 90 s placement clock auto-proceeds
- Player doesn't tap: the 20 s run cap resolves automatically ("Time!")
- Disconnected player: skipped in group rotation; their phone is never lit, and a lit phone that
  goes offline is re-targeted within 0.5 s
- Refreshed phone or late TV: `request_round_state` / `sendRoundStateSync` replays the round

## Test Cases / Acceptance Criteria

- Grid layout has enough cells for all player counts (2–32)
- Speed tap scoring: place points plus the three +50 prizes, ties shared, capped runs ranked last
- The round's awards are broadcast and held 5 s before round_end
- Placement waits up to 90 s; only the host's admin_grid_ready ends it early
- A run is always 10 taps, whatever the lobby time limit says
- Instruction slides are defined (5 slides)

## Implementation Tasks

1. ✅ Server game logic with grid layout computation
2. ✅ Player component with setup, admin ready, tap phases
3. ✅ TV component with grid visualization and player announcements
4. ✅ Instruction slides (5 themed slides)
5. ✅ Unit tests for grid layout and timing-category scoring
6. ✅ 2026-12 polish: placement screen with mini-map and clock, white grid check, full-screen lit
   phone with tap flash + haptic, TV 3·2·1·GO and run clocks, result dot strips, award cards
