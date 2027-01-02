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
racers go at once, and with 16 four do: the grid is split into colour lanes, one per racer, and
each racer only taps the phones glowing their lane colour (mostly other people's phones). Every
lane is its own band of whole rows on the floor (and a boxed block on the TV and the phones'
mini-map), so two racers never share a row.

Slapping a phone that isn't lit mid-run is a miss: that phone buzzes, and the TV marks the cell.
Sounds (each device's own on/off switch): a quiet blip per tap that climbs through the run, the
wrong-cell buzz, 3·2·1·GO beeps and a prize chime.

## Target Platforms

- Primary: mobile + TV (`requiresTV = true`; phones show compact "Watch the TV" views during announcements, turn results, and awards when connected)

## Core Mechanics

- Grid phone layout with server-computed patterns (2–16 players; the 17–32 layouts are unused)
- Speed taps: phone lights up → tap → next phone → repeat, 10 taps per run (20 s cap)
- Head-to-head lanes for 8+ players (2 racers, or 4 at 16 players), each a band of whole rows
- Racer announcement with a 10-second get-in-position countdown, then a 3-second 3·2·1·GO
- Turn order is reshuffled (seeded) every round
- Round metrics: overall completion time, average press time, fastest press time
- Host confirms grid placement once, before the first round (90 s auto-proceed)

## Player Interactions

- Controls: tap the currently lit phone as fast as possible
- Host: confirms phones are placed via the "Phones are ready" button (placement clock shown
  on the TV and the host's phone)
- Feedback: the lit phone fills the whole screen with the racer's colour; a tap flashes white,
  pops a check mark, buzzes and blips (the blip climbs a pentatonic scale through the run, the
  last tap sparkles); progress bars on the lit phone and the TV; a run clock per racer on the TV
- Wrong cell: after GO, a slap on an unlit phone gives a low buzz, a red flash with a shaking ×
  and a short vibration on that phone; the phone also reports it (`game_input {action:"tap"}`), and
  the server — seeing no run aimed at that phone — sends `grid_miss` to the TV, which pops a ×
  on that cell. Nobody's run changes. Follow-through slaps within 0.4 s of a light are ignored.

## Sound

`client/app/src/games/shared/gridTapFx.ts`, synthesised with WebAudio (no audio files):

| Sound | Where | When |
|---|---|---|
| Tap blip (C5 → A6 over a 10-tap run, sparkle on the last) | the tapped phone | a lit phone is tapped |
| Wrong-cell buzz | the slapped phone | an unlit phone is slapped mid-run |
| 3 · 2 · 1 ticks, brighter GO | TV, and the phones that can light up this run | the 3 s before the first light |
| Prize chime (four-note arpeggio) | TV per award card as it lands; a winner's phone | round awards |

Each device has its own switch, remembered on the device (`gamma.gridTap.sound`): on the phone
"Sound on/off" (`grid-sound`) sits bottom-right on the placement and awards screens; the TV has a
corner button (`grid-tv-sound`). Audio unlocks on the first touch/click.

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
  grid_player_complete, grid_group_results, grid_round_scores, grid_waiting_for_admin, grid_music,
  grid_miss
- `gridLayout { cols, rows, lanes[{lane, rowStart, rowEnd}] }` in grid_setup, grid_phone_assignment
  and grid_player_announce; every `phoneAssignments[]` entry (and grid_phone_assignment) carries
  the phone's floor spot `row`, `col` (0-based)
- `grid_miss { phoneIndex }` (TV only): a phone nobody was chasing was slapped after GO (at most
  once per 0.4 s per phone)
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

- PhoneAssignment: { phoneId, displayNumber, color, groupIndex, row, col }
- GridLayout: { cols, rows, lanes[{lane, rowStart, rowEnd}] } (`planLaneGrid` in `gridTapLogic.ts`)
- SpeedTapPlayerResult: { playerId, completionTimeMs, tapTimesMs[], completed }
- Display metrics: overall completion, average press time, fastest press time

## Grid Layout Patterns

Lane-aware (`planLaneGrid`). Phones are numbered in reading order (left to right, top to bottom),
so phone N is the Nth spot on the floor. Head-to-head, every lane is a band of whole rows (lane A
on top); a lane with fewer phones than its rows hold ends its last row early, which leaves a gap
on the floor (shown dashed on the TV and in the mini-map — leave it empty). `·` = empty spot.

| Players | Racers | Grid | Lanes (rows) |
|---------|--------|------|--------------|
| 2 | 1 | 2×1 | ▪▪ |
| 3 | 1 | 3×1 | ▪▪▪ |
| 4 | 1 | 2×2 | ▪▪ / ▪▪ |
| 5–6 | 1 | 3×2 | ▪▪▪ / ▪▪▪ (5: ▪▪·) |
| 7 | 1 | 4×2 | ▪▪▪▪ / ▪▪▪· |
| 8 | 2 | 4×2 | A: row 1 (4) · B: row 2 (4) |
| 9–10 | 2 | 5×2 | A: row 1 (5) · B: row 2 (4–5) |
| 11–12 | 2 | 3×4 | A: rows 1–2 (6) · B: rows 3–4 (5–6) |
| 13–15 | 2 | 4×4 | A: rows 1–2 (7–8) · B: rows 3–4 (6–7) |
| 16 | 4 | 4×4 | one row per lane (4 each) |

The original 9 → 3×3 and 10–12 → 4×3 grids put a lane boundary mid-row (both racers in one
row), so head-to-head counts use the grids above. The 17–32 solo layouts in `getGridLayout`
are unused (16 players max).

## Assets

- Color palettes (8 colors, 4 lane colours), flash FX, countdown timer
- Synthesised sounds (gridTapFx.ts): tap blip, wrong-cell buzz, countdown beeps, prize chime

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
- Player away past the reconnect grace who comes back mid-game: they sit out the rest of that
  round (their phone is never lit, since the room ignores its taps), then at the next round get
  their phone's place in the grid back and rejoin the turn rotation. Points from a run they
  finished before dropping still reach them
- Refreshed phone or late TV: `request_round_state` / `sendRoundStateSync` replays the round

## Test Cases / Acceptance Criteria

- Grid layout has enough cells for all player counts (2–32)
- Lane-aware grid (2–16): no row is shared by two lanes, numbers run in reading order, lanes
  match `assignPhones`, racers' lights stay inside their band
- A slapped unlit phone mid-run (after GO only) sends one `grid_miss` to the TV per 0.4 s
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
7. ✅ Lane-aware grids (every lane a band of whole rows, boxed on the TV and the mini-map),
   wrong-cell buzz + TV miss mark, WebAudio sounds with a per-device switch
