## Title

Tap Speed Count

## ID

registry-03-tap-speed

## One-line Summary

Players tap the screen as fast as possible during a short window; counts determine scores.

## Long Description

Each round gives players a fixed time window to tap the screen. The app counts taps, debounces accidental multi-touch if needed, and reports counts. Variants include per-finger counts or alternating taps. If there are enough players, make a bracket for 1v1 competitions

## Target Platforms

- Primary: mobile (touch)

## Core Mechanics

- Tap detection and counting
- Time-limited rounds
- Anti-cheat debouncing and multi-touch handling

## Player Interactions

- Controls: rapid touch input
- Feedback: per-tap sound, combo visual, final count animation

## Required Inputs / Sensors

- `touch`

## Outputs / Network

- Send {playerId, taps, duration} to scoreboard aggregator when round ends

## UI Flow

1. Ready screen -> countdown -> tapping window -> results

## State Machine

- `idle`->`countdown`->`active`->`reporting`

## Data Structures

- Player: {id, name, tapCount}
- Round: {id, timeLimit, startTime}

## Assets

- Tap sound, progress bar, animated counter

## Performance & Constraints

- Must reliably count high-frequency taps (200+ taps/min) without missing events

## Failure Modes & Recovery

- Touch event flood -> throttle with high-resolution timestamp checks

## AI Integration Guide

- Purpose: analyze tap patterns, suggest fairness thresholds, or generate variations

## Test Cases / Acceptance Criteria

- Accurate counting across iOS/Android devices for 30s window

## Implementation Tasks

1. ~~Implement touch listener and debouncing~~ ✅
2. ~~Add visual/audio feedback~~ ✅
3. ~~Integrate scoreboard~~ ✅

## Implementation Notes

### Architecture

- **Server**: `server/src/games/registry-03-tap-speed/index.ts` — `TapSpeedGame extends BaseGame`
- **Client player**: `client/app/src/games/player/TapSpeed.svelte`
- **Client TV**: `client/app/src/games/viewer/TapSpeedTV.svelte` (+ `games/shared/TapSpeedBracketTree.svelte`, layout in `games/shared/tapSpeedBracket.ts`)
- **Shared client helpers**: `client/app/src/games/tapSpeedRealtime.ts` (wire types, count merging, roles); phone sounds in `games/shared/tapSpeedFx.ts` (WebAudio, no files)

### Bracket System

Tap Speed uses the fixed-tree bracket from `docs/tournament-bracket-design.md`
(`buildFixedBracket` / `resolveHeatFixed` / `advanceWave` in `server/src/utils/bracket.ts`).

- Players are seeded into a fixed left/right tree with a centred grand final; winners flow into fixed downstream slots.
- Most heats are 1v1. Where the player count needs it, opening heats have 3 players: `3p→2` (top 2 go through) or `3p→1`. With 9–11 players one side also has a 3-player heat in round 2.
- **Every heat of a round (wave) runs at the same time**: one preview of all heats, one shared countdown, one seeded tapping window for the whole wave. The next wave starts only once every heat of the current one is decided. A 16-player bracket is 4 waves (about 2–2.5 minutes), not 15 heats in a row.
- The game overrides `runRounds()` and stays in `in_round` for the whole bracket (it does not use `BaseGame.runBracketWaves`, which switches the room phase between waves and would remount the game component).
- Players already promoted into a later heat (e.g. a side finalist waiting for the other side) are sent as `byeIds` with the wave; their phones say "Bye — you go straight through".

### Wave Flow

1. `tap_wave_start` — every heat of the wave (2.5 s preview)
2. `tap_countdown` — one shared 3-second countdown
3. Tapping window: one seeded random duration (5–20 s) per wave, shared by all its heats
4. Entrants tap as fast as possible; live counts for every heat are broadcast together
5. Each heat resolves as it ends (`tap_heat_result`): most taps go through, ties are settled by a seeded coin flip, losers are eliminated (`isEliminated = true`)
6. 4.5 s results, then the bracket view between waves (4 s), then the next wave
7. Champion screen (6 s), then the shared scoreboard

Practice (when enabled): every opening heat — 3-player heats included — plays once as an unscored warm-up. Nobody is eliminated and nothing is recorded in the bracket.

### Anti-Cheat

- 25 ms minimum between accepted taps (debounce) — up to 40 taps/sec, well above human speed
- Taps after the window closes are ignored
- An entrant disconnected for 5 s forfeits the heat; a dropped slot forfeits at once; a heat whose rivals already left is a walkover
- A player who drops out past the reconnect grace and comes back keeps their place in a heat not yet played and plays it when its wave starts; a heat being played when they dropped is still a forfeit

### Scoring

Applied as each heat resolves, so standings are live.

| Event | Points |
|-------|--------|
| Heat won (went through) | +100 |
| Tap speed (everyone in a heat) | 10 per tap-per-second (8 taps/s ≈ 80) |
| Walkover | +100, no speed points |
| Champion bonus | +500 |
| Runner-up bonus | +200 |

Speed points use the tap *rate*, so a long random timer no longer outscores a fast thumb.

### Feedback

- **Phone**: tap pad with a press pulse, touch ripples, count pop, a combo meter with HOT! (8 taps/s) and ON FIRE! (12 taps/s), haptics (native tick, or a 10 ms vibration on Android browsers), a WebAudio click per tap that rises with the combo (Tap Speed's own Sound on/off switch, remembered on the device), countdown beeps, final counts that count up, confetti for going through
- **Spectators** (bye, knocked out, or watching) see every live heat with bars and a neutral "Alex beats Blair" line — never someone else's "You Lost"
- **TV**: the bracket tree between rounds; during a round a mosaic of every live heat (stickers, counts, bars, "+n" bursts, one shared timer) with a WINNER stamp per heat; a champion screen with crown and confetti
- **TV tree, between rounds**: the round that just ended replays on the tree. Heat by heat (staggered across the wave), the losers dim and are struck through, and the winner's sticker chip lifts off and travels along the connector — which draws in behind it — into its slot in the next heat. A bye (a side with no heat this round) travels straight through the empty column to the final, and a 3-player heat sends both its qualifiers. Then the next round's heats light up (accent ring, two pings). The first showing of the tree only lights up the opening round. Reduced motion: no travel — each new slot crossfades in and the connectors fade to the accent. Timings are tuned to fit the 4 s between-round hold with 16 players (`REPLAY_TIMING` in `games/shared/tapSpeedBracket.ts`).

### Messages

| Message | Direction | Payload |
|---------|-----------|---------|
| `tap_bracket_init` | Server → All | `{ totalPlayers, totalWaves }` |
| `tap_wave_start` | Server → All | `{ wave, totalWaves, practice, heats: [{ matchId, heatId, side, playerIds, playerNames, advancerCount, isFinal }], byeIds }` |
| `tap_countdown` | Server → All | `{ seconds }` |
| `tap_go` | Server → Entrants | `{ matchId, durationMs, endsAt }` |
| `tap_timer_start` | Server → All | `{ durationMs, endsAt, matchIds }` |
| `tap_confirmed` | Server → Tapper | `{ matchId, tapCount }` |
| `tap_counts` | Server → All (≤ 10/s) | `{ heats: [{ matchId, players: [{ playerId, taps }] }] }` |
| `tap_heat_result` | Server → All | `{ matchId, heatId, wave, practice, isFinal, advancerCount, advancingIds, standings: [{ playerId, name, taps, advanced, forfeited }], durationMs, walkover }` |
| `tap_bracket_round_advance` | Server → All | `{ newRound }` |
| `tap_tournament_complete` | Server → All | `{ championId, championName, runnerUpId, runnerUpName }` |
| `round_skipped` | Server → All | `{ reason }` |
| `game_input` | Player → Server | `{ action: "tap" }` |

Practice heats use `matchId = "practice-<heatId>"` and `wave = 0`.

### Player Metadata

- **Min players**: 2
- **Max players**: 16
- **Activity level**: none (seated, phone-only; the TV is optional)
- **Bracket**: yes (fixed tree, concurrent waves)
