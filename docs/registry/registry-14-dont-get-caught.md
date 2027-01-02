## Title

Don't Get Caught

## ID

registry-14-dont-get-caught

## One-line Summary

A top-down night heist on the TV: steer your coloured dot past torch-carrying guards, grab coins in their beams, and survive the clock without being caught three times.

## Long Description

Everyone is a coloured dot on one shared map on the TV; each phone says which colour is yours ("You are ● Teal") and shows a small 9×9-tile map around you. Six guards patrol the yard with torches. Standing in a beam fills your detection meter (fastest in the bright middle of the beam and up close). At 30 the guard turns toward you and its beam goes orange with a "!"; at 100 it starts a real chase, beam red and pulsing. A chasing guard runs a little slower than you, so you can get away: break line of sight for about two seconds and it gives up, checks the spot it last saw you, then goes back to its patrol. If it touches you, you're caught: points lost, a red flash and buzz on your phone, a burst on the TV, and you reappear at the spot farthest from the guards.

Coins (+10) sit where the guards walk, so grabbing one is a risk. Three catches and you sit out the rest of the round; you're back for the next one. When the clock hits zero the TV holds a "Time!" beat and every phone shows its own breakdown: seconds survived, coins, a clean-escape bonus, catch penalties.

## Target Platforms & Configuration

- TV required (the map lives on the TV; `requiresTV = true`)
- Phones are controllers with a glance map, the detection meter, lives and coins
- `minPlayers`: 1, `maxPlayers`: 12; `defaultRoundCount`: 3 (`1–5`); `defaultTimeLimitSecs`: 60 s (`gameConfig.timeLimitSecs`)
- `supportsBracket = true`, `bracketCapable = true` (fixed-tree bracket via `BaseGame.runBracketWaves`)

## Core Mechanics

- Static 36×24 tile map; guards patrol with BFS pathing, idle turns and a "beat" each one tends to walk
- Vision: ±45° cone, 6 tiles, line of sight through walls; the ±15° middle counts 4× and closeness up to 3×. Total gain is capped at 6 per tick (50 ms), so 0 → 100 takes at least ~0.85 s (P10)
- Guard modes per guard: `patrol` → `alert` (meter ≥ 30; turns toward the last place it saw you, creeps closer, clears ~1 s after it stops seeing anyone) → `chase` (meter ≥ 100)
- Chase: 0.9× player speed; catch only on contact (0.6 tiles); losing sight for 2 s (40 ticks) → investigate the last known spot → patrol
- A catch resets only the guards that were after that player; the player respawns at the walkable spot farthest from the guards
- Movement: the phone sends its latest stick vector; the server moves at 3 tiles/s × deflection and drops a vector after 4 ticks without a refresh
- Coins: 6–10 per round (seeded), placed in open spots on the guards' beats and away from players; a picked coin respawns elsewhere
- Elimination is round-scoped in free-for-all: everyone starts each round with 3 lives (P9). In a bracket an elimination is a knockout
- Guard speed adapts between rounds (2.2 → 2.4 tiles/s) from the share of players still in play who were caught

## Player Interactions

- Floating joystick: touch anywhere in the lower half of the phone and drag; the base lands under your thumb (pointer events with capture, released on up/cancel)
- Tilt (optional, needs motion permission from the lobby): calibrated to how you hold the phone when it starts, a Recenter button and a live dot; if no readings arrive within 1 s the phone offers "Tap to enable tilt" or falls back to the joystick
- Haptics: a light tick when a guard spots you, a warning near full, a pulse train when a chase starts, an error buzz on a catch, a success tap on a coin
- TV sound cues (WebAudio, no assets): alert, chase start, catch, coin

## Scoring

- Survival: +2 per second in play
- Coins: +10 each
- Clean escape: +50 if you were never caught and were present for the round
- Catches: −20 each
- A round's total is added to your score (never below 0). Practice rounds show the breakdown but bank nothing
- Bracket heats rank by score tier, then fewer catches, then less time spent in the light (exposure)

## Required Inputs / Sensors

- `touch` (joystick); optional `deviceorientation` (tilt); vibration optional

## Outputs / Network

Server → clients (broadcast unless noted):

- `dgc_coins {round, start?, coins: [{id, x, y}], grab?: {id, x, y, playerId, points}}` — at round start (`start: true`), on every pickup, every 2 s, and in `sendRoundStateSync`
- `dgc_round_over {round, practice, lines: [{playerId, survivedSecs, survivalPts, coins, coinPts, catches, penalty, clean, cleanPts, out, total}]}` — when the clock hits zero (or everyone is out); the phase stays `in_round` for a 2.2 s beat after it
- `player_caught {playerId, name, timesCaught, catchesRemaining}` (to the caught phone only, when they still have a catch left)

Phone → server (`game_input`):

- `move {dx, dy}` — the latest stick vector, each −1…1, every 50 ms while held; one zero vector on release
- `request_round_state` — on mount (reconnect replays coins and, if over, the round breakdown)

State (Colyseus schema): `dgcPlayers` (`x, y, detectionMeter, isDetected, timesCaught, colorIndex, coins`), `guards` (`x, y, facingAngle, guardMode, targetPlayerId`), `mapTiles`, `mapWidth`, `mapHeight`.

## UI Flow

1. Instructions (5 slides) → countdown
2. Spawn intro (2 s): every dot pulses with a big name tag on the TV; the phone's "You are ● Colour" chip pulses
3. Play: TV map + sidebar (timer, lives, detection bar and coins per player, "+N more" when the list is full); phone HUD + glance map + joystick/tilt
4. Time! (2.2 s): TV dims the map with "Time!" and clean-escape badges; each phone shows its breakdown card
5. Round end → next round (3 by default) → scoreboard

## State Machine

Per guard: `patrol` ⇄ `alert` → `chase` → (contact → catch → `patrol`) or (lost for 2 s → investigate → `patrol`)

Per round (server): spawn → tick at 20 Hz until the clock ends or no one is left → round-over beat → score → `round_end`

## Data Structures

- `DontGetCaughtPlayerState` (schema): position, meter, detected, catches, colour index, coins this round
- `GuardState` (schema) plus server-only runtime: patrol beat, BFS path, alert/chase memory (last seen tick and spot)
- Per round (server-only): survival ticks, exposure, move intents, coins

## Assets

- Drawn icons from `lib/icons.ts`: `mark-dont-get-caught`, `dpad`, `motion`, `torch`, `coin`, `strike`, `eye`, `timer`, `flag`, `refresh`
- Everything on the map is drawn on canvas; sounds are synthesised in `client/app/src/games/shared/dontGetCaughtFx.ts`
- Shared drawing/colour helpers in `client/app/src/games/shared/dontGetCaught.ts`

## Performance & Constraints

- Server ticks at 20 Hz; clients ease positions and facing between snapshots on rAF
- The TV map scales to the space left by the sidebar at 1280×720 and up; the floor and walls are pre-rendered once per size
- The phone glance map draws only the 9×9 tiles around you

## Failure Modes & Recovery

- A phone that reconnects mid-round keeps its position, catches and survival time, and gets the coins again; any guard chasing it keeps chasing the new session
- Disconnected players are drawn dimmed with a dashed outline; guards ignore them
- A player who drops out past the reconnect grace and comes back sits out the rest of that round, then plays in their own map colour; in a bracket they play the heat they still hold when its wave starts
- A TV that joins mid-round gets the coins and (if over) the round breakdown via `sendRoundStateSync`

## Test Cases / Acceptance Criteria

- `server/tests/dont-get-caught.test.ts`: the gain cap, chase start / contact catch / escape, per-guard alert hold and clear, catches resetting only the guards involved, latest-vector movement, scoring lines, coins (spawn, pickup, seeded placement, sync), colours, round-scoped elimination, bracket benching, the exposure tie-break, adaptive difficulty, the round-over beat and teardown
- `client/app/src/games/shared/dontGetCaught.test.ts`: palette, message parsers, beam clipping, interpolation

## Implementation Tasks

Done. Possible follow-ups: more maps, a dedicated `alert` icon instead of the canvas-drawn "!".
