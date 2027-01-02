## Title

Escape A Maze

## ID

registry-04-escape-maze

## One-line Summary

Players race through a maze shown on the TV to reach the exit; in team mode, four phones each push one direction by shaking. The final round is played in the dark: phones show only what each runner has explored (or, for teams, one quarter of the map each) while the TV stitches the explored map together.

## Long Description

The maze is shown on the main tv display, and the phones are used to handle player navigation.

Two game modes:

1. Single or multiplayer maze navigation where players must find exits within a time limit. Variants include shared maze where each phone shows a different section, cooperative map stitching, or a competitive race.
2. When there are 4, 8, 12, 16, or 20 players, teams of 4 are randomly created and each player is given a specific role, either forward, left, right, back. User navigation of the maze is driven by shaking the phones. So if the forward user shakes their phone, the player in the maze will move forward

**As shipped:** mode 1 is a competitive race on one shared maze; each phone shows a close-up map around its own runner. Mode 2 is picked by the host ("Teams of 4") and plays with 4, 8, 12 or 16 players who all have motion on (max 16); otherwise the game plays mode 1. Directions are up, down, left, right.

The variants are built as a **fog round ("lights out")** that rotates in as the final round of any game with 2+ rounds (no lobby setting):

- **Map reveal / fog of war:** each runner sees 4 steps around itself. In mode 1 your phone's map shows only the ground you have explored ("each phone shows a different section"); the TV starts dark and lights up the maze as runners explore it, so the TV is everyone's explorations **stitched together** ("cooperative map stitching" inside a competitive race: explorers light the way for everyone watching the TV).
- **Map pieces (mode 2):** each teammate's phone holds a different quarter of the real map, while the TV only shows where teams have been. No one sees the whole maze; the team stitches the map together by talking. This is the closest match to "a shared maze where each phone shows a different section".
- Not built as a separate mode: a co-op mode where everyone shares one runner and the map is split across all phones. Team Shake already shares runners in fours, and splitting one map across up to 16 phones would make pieces too small to read; the quarter pieces keep the intent at a readable size.


## Target Platforms

- Primary: mobile, web

## Core Mechanics

- Player movement: tap or hold a side of the phone's four-wedge pad, or tilt the phone (individual); shake (team)
- Collision with walls (thud sound, buzz + "Wall!" toast)
- Map reveal: close-up map on the phone and the whole maze on the TV; in the final fog round the phone shows only what you've explored (or your team's map piece) and the TV reveals the maze as it's explored

## Player Interactions

- Controls: four-wedge tap pad with hold-to-repeat, plus arrow keys (individual, the default); optional tilt steering, calibrated to how you hold the phone, with Recenter (individual); shake, or a tap button on phones without a motion sensor (team)
- Feedback: synthesised sounds (footsteps per step, a thud on a wall, a shimmer when the fog map uncovers new ground, an escape chime; the TV adds escape chimes, a "lights out" swell and a fog-lift sweep), a light haptic tick per step, an error buzz and pad shake on a wall, the phone close-up map, the TV runner glide and pulse. Sound has an on/off switch on the phone (Controls sheet; speaker button in team mode).

## Required Inputs / Sensors

- `touch`; `accelerometer` (DeviceMotion) for team mode; optional `deviceorientation` for tilt steering (uses the lobby's motion permission)

## Outputs / Network

- Server-authoritative positions, synced every 100 ms when something moved (see Messages below)

## UI Flow

1. Lobby (mode, rounds, time limit) -> instructions -> countdown -> race -> escaped / time's up -> 3.5 s recap -> round end
2. Rounds 1 … N−1 are classic (lit) mazes that grow; round N (N ≥ 2) is the fog round

## State Machine

- Room phases: `lobby` → `game_loading` → `instructions` → `countdown` → `in_round` (racing → 3.5 s recap) → `round_end` → `scoreboard` → `game_over`

## Data Structures

- Maze: {width, height, tiles, start, exit, routeLength, variant, vision}, generated from a seed
- Runner: {id, x, y, escaped, escapeOrder, escapeTimeMs, trail, colour slot, seen (fog round)}
- Room (fog round): revealed tiles (the stitched map the TV shows)

## Assets

- No image assets: the maze, runner discs, exit flag and start marker are drawn on canvas (icons from `lib/icons.ts`)

## Performance & Constraints

- Procedural maze generation must be deterministic from seed for synced multiplayer

## Failure Modes & Recovery

- Out-of-sync positions -> the server is authoritative; a (re)joining phone or TV asks for a round snapshot

## AI Integration Guide

- Purpose: generate mazes, adapt difficulty, create hints

## Test Cases / Acceptance Criteria

- Deterministic maze generation from seed
- The biggest classic maze is beatable well inside the time limit (route ≤ half the clock at 4 moves/s)
- Classic mazes grow from round 1 to the last classic round
- The fog maze is escapable by a careful explorer (who only knows what it has seen) within half the clock
- Fog: a runner's phone gets only its own explored tiles; the TV gets the union; a (re)joining client gets a snapshot

## Implementation Tasks

1. ~~Maze generator and renderer~~ ✅
2. ~~Movement and collision~~ ✅
3. ~~Multiplayer sync (optional)~~ ✅

## Implementation Notes

### Architecture

- **Server**: `server/src/games/registry-04-escape-maze/index.ts` (`EscapeMazeGame extends BaseGame`) plus `mazeGen.ts` (seeded generator, BFS, per-round difficulty).
- **Client player**: `client/app/src/games/player/EscapeMaze.svelte`
- **Client TV**: `client/app/src/games/viewer/EscapeMazeTV.svelte`
- **Shared client helpers** (only this game uses them): `client/app/src/games/shared/escapeMaze.ts` (wire types, runner palette, canvas and fog painters, tilt maths), `escapeMazeFx.ts` (WebAudio sounds + the on/off switch), `EscapeMazeMiniMap.svelte` (phone close-up map, fog view and map-piece view), `MazeArrow.svelte` (direction arrow).
- `requiresTV = true`: the whole maze is only on the TV. No bracket mode (`supportsBracket = false`; the old bracket path was removed).

### Game Modes

**Mode 1: Individual** (default)
- Every player has their own runner on one shared maze.
- Phone: a "You" badge in your runner's colour (it flashes on every confirmed move), a close-up map centred on you (walls, the exit or an arrow pointing to it, other runners as small dim dots), and a four-wedge pad: tap a side to step, hold it to keep walking (about 6 steps a second). Arrow keys and WASD also work.
- **Tilt steering** (optional, Controls button in the HUD → "Tilt your phone to roll"; needs motion on in the lobby, the choice is remembered per phone). Level is however you hold the phone when tilt starts, when a new maze begins, or when you tap Recenter (the average of the first 5 readings). Tip past 9° to roll that way; the further you tip, the faster (one step every 300 ms at 9° down to 130 ms at 26°+). Hysteresis (release at 6°) and a sticky axis stop jitter on the diagonals. Rolling into a wall thuds once and stops until you tip another way or level the phone. A ring with a live dot and lit arrows shows the reading. If no orientation events arrive within 1.2 s, "Tap to enable tilt" (iOS permission) and "Use the pad" appear. The pad is the default and the fallback.
- Wall bumps: a thud, an error buzz, a pad (or tilt ring) shake and a "Wall!" toast.

**Mode 2: Team shake** (4, 8, 12 or 16 players, all with motion on)
- Teams of 4 share one runner; each member pushes one direction (up, down, left, right).
- A shake (peak detection with hysteresis) pushes the runner your way. A "No motion sensor? Tap instead" button appears only if the phone sent no motion in the first 2 s. iOS phones that lost permission get a "Turn motion on" button.
- Falls back to individual mode if the motion-ready count isn't a multiple of 4 or anyone lacks motion. Extra players are dealt onto teams so nobody sits without a role (G04-2).

### Fog round ("lights out") and map stitching

- **When:** the final round of a game with 2+ rounds (`roundVariant`); never the practice round or a one-round game. No lobby setting. `maze_generated.variant = "fog"`, `vision = 4`.
- **Vision:** a runner sees every walkable tile within 4 steps along the corridors (not through walls) plus the tiles touching those, so the walls around it show (`visibleTiles`).
- **Server:** tracks each individual runner's `seen` tiles and the room's `revealed` tiles (union). New tiles are flushed with each position sync: `maze_seen` to that runner's phone, `maze_reveal` to the TV(s). A (re)joining phone or TV gets a full snapshot (`reset: true`).
- **Phone (individual):** the close-up map draws only explored tiles; the rest is a blue-grey fog with a soft edge, and a lantern glow around you dims what you saw earlier. Other runners show only on ground you've explored. The exit (and the edge pointer to it) glows through the fog. A "Lights out!" banner opens the round and a "Lights out" chip stays on the map.
- **Phone (team), map pieces:** each teammate gets `maze_role.section`, a different quarter of the real maze (members 1–4 get top-left, top-right, bottom-left, bottom-right; a fifth or later member doubles one up; quarters share the middle row and column so they visibly join). The piece is drawn fully, with the team's runner when it's on the piece, or an arrow on the edge pointing to where it is. A 2×2 locator shows which quarter you hold.
- **TV:** a fog canvas between the maze and the live layer covers every tile nobody has uncovered; uncovered tiles fade out of the fog (about 0.4 s). Runners and the exit glow stay above the fog. A "Final round · Lights out" banner opens the round; the sidebar chip shows "Lights out · N%" uncovered. At the recap the fog lifts off the whole maze.
- **Fair:** the fog maze is its own mid-size, loopier maze (11×8 cells, 15% loops, shortest route ≤ 40% of the clock at the decent pace). `generateFogMaze` runs a careful-explorer model (`exploreMoves`: remembers what it has seen, knows where the exit glows, heads for the seen edge that is closest to walk to plus closest to the exit) on up to 6 layouts and keeps the first it escapes within half the clock at the decent pace (120 moves solo / 60 for teams at 60 s), else the easiest. At 60 s solo the explorer needs a median of about 80 moves, at most 120 (30 s at 4 moves/s). Short clocks shrink the fog maze.

### Maze Generation (`mazeGen.ts`)

- Recursive backtracker on cells, seeded (`rng.ts`); tile map is (2W+1) × (2H+1). Pillars and the border always stay solid, so shortcuts only open a single wall between two corridors (no tunnels through rock).
- **Difficulty grows each classic round**: round 1 (and the practice round) is 10×7 cells with about 10% loops; the last classic round is 14×10 cells with about 3% loops (so 2 rounds = 10×7 then the fog round; 3 rounds = 10×7, 14×10, fog; 4 rounds = 10×7, 12×9, 14×10, fog). With one round, it plays the middle size (12×9) and there is no fog round.
- Every maze keeps a real puzzle: the perfect maze is re-carved if the route is under 1.4× the straight-line distance, and loops never cut the route below 85% of the perfect route.
- **Beatable in time**: the route (BFS length) is capped at `floor(timeLimit × moves/s × 0.5)`: 4 moves/s solo and 2 moves/s for teams, so a decent player needs at most half the clock. At 60 s that's 120 tiles solo, 60 for teams. Shortcuts along existing passages are opened until it fits, and short time limits shrink the maze.
- Start and exit sit in opposite corners, picked at random per round from the seed.
- Seed per round: `mazeSeed + round × 7919` (+104729 for the practice round).
- Tile types: WALL (0), PATH (1), EXIT (2), START (3). Mirrored to `RoomState.mapTiles` / `mapWidth` / `mapHeight`.

### Round Flow

- Round length honours the lobby time limit (`gameConfig.timeLimitSecs`, default 60 s via `static defaultTimeLimitSecs`).
- The race ends when the clock runs out, every runner has escaped, or nobody left is still racing (a disconnected runner stops holding the round open after 15 s, the wait tolerance, so a phone that was only briefly backgrounded can still come back and finish).
- Then a **3.5 s recap** inside the round (`maze_round_over`): the TV draws every runner's path and names the fastest escape (or the closest runner when nobody escaped). Each phone shows its own result: place and time, or "You were N tiles from the exit", plus this round's points. Input is closed during the recap.

### Movement & Collision

- Server-authoritative; every move is checked against the tile map.
- 100 ms debounce per runner; 300 ms per-member shake debounce in team mode.
- Wall collisions send `maze_wall_bump` to the player who pushed.
- Positions are synced on a 100 ms tick when something moved, with a 1 s heartbeat.

### Runner Colours

- The server gives each player a colour slot (0 to 15) in join order. It stays the same across refresh and reconnect, and a newcomer takes the lowest free slot.
- The TV draws each runner as a sticker disc (a white ring and their initial) in that colour, with a name pill (at least 14 px). Runners sharing a tile fan out; groups of 4 or more get one "N runners" pill. Moves glide (about 150 ms). An escape bursts rings out of the exit in that runner's colour.
- Teams use four team colours; their discs show the team number.

### Scoring

| Outcome | Points |
|---------|--------|
| Escaped | 100 + place points + 5 per second left |
| Place points | 1000, 700, 500, 350, 250, 200, 150, 120, 100, 80, 60, 50, 40, 30, 20, 10 |
| Didn't escape | 25 + up to 74 for progress (by maze distance to the exit, not straight-line) |

Every escape outscores every non-escape. In team mode all members get the team's points. The practice round scores nothing.

A runner (or a member of a team) who has escaped and is then dropped keeps the escape: it stays on the board and in the recap, and its points are kept for them if they come back.

### Messages

| Message | Direction | Payload |
|---------|-----------|---------|
| `maze_mode` | Server → client (sync only) | `{ mode }`; live clients read `RoomState.resolvedGameMode` |
| `maze_role` | Server → Player | `{ mode: "individual", controlType: "dpad" }` or `{ mode: "team", teamId, direction, teamMembers[], section }` (`section` = `{ x, y, w, h, piece }` in the fog round, else `null`; `teamId: -1` with an empty roster and no section when not on a team) |
| `maze_generated` | Server → All | `{ width, height, startX, startY, exitX, exitY, tiles[], variant: "classic" \| "fog", vision }` (`vision` = 0 outside the fog round) |
| `maze_seen` | Server → Player | `{ tiles[], reset }` fog round, individual: tile indices this runner newly saw (`reset: true` = full snapshot on resync) |
| `maze_reveal` | Server → TV | `{ tiles[], reset }` fog round: tile indices anyone newly uncovered (the stitched map) |
| `maze_teams` | Server → All | `{ teams: [{ teamId, members: [{ id, name, direction }] }] }` |
| `maze_positions` | Server → All | `{ positions: [{ id, name, x, y, escaped, color }] }` (individual; `color` = slot 0 to 15) |
| `maze_team_positions` | Server → All | `{ teams: [{ teamId, x, y, escaped }] }` (team) |
| `maze_wall_bump` | Server → Player | `{ direction }` |
| `maze_player_escaped` | Server → All | `{ playerId, playerName, order, timeMs, color }` |
| `maze_team_escaped` | Server → All | `{ teamId, memberNames, order, timeMs }` |
| `maze_you_escaped` | Server → Player | `{ order, timeMs }` |
| `maze_timer` | Server → All | `{ timeRemaining, finishCount }` |
| `maze_round_over` | Server → TV | `{ mode, variant, practice, reason, startTiles, runners: [{ id, name, color, team, escaped, order, timeMs, tilesFromExit, trail[] }], fastest, closest }` |
| `maze_round_over` | Server → Player | `{ mode, variant, practice, reason, spectator, escaped, order, timeMs, tilesFromExit, startTiles, points, fastest }` |
| `game_input` | Player → Server | `{ action: "move", direction }` (individual) or `{ action: "shake" }` (team) |

After a (re)join mid-round, the server replays the round to that client (`sendRoundStateSync`): mode, maze, roster, role (with the map piece), timer, positions, the fog snapshot (`maze_seen` for a phone, `maze_reveal` for a TV), past escapes (TV), and the recap or "you escaped" state.

Tilt steering and sounds are client-only: tilt sends the same `game_input { action: "move" }` as the pad.

### Player Metadata

- **Min players**: 1 (needs a TV)
- **Max players**: 16
- **Activity level**: some (shaking phones in team mode)
- **Default rounds**: 2 (1 to 5)
- **Round duration**: lobby time limit, default 60 seconds
