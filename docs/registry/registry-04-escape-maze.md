## Title

Escape A Maze

## ID

registry-04-escape-maze

## One-line Summary

Players race through a maze shown on the TV to reach the exit; in team mode, four phones each push one direction by shaking.

## Long Description

The maze is shown on the main tv display, and the phones are used to handle player navigation.

Two game modes:

1. Single or multiplayer maze navigation where players must find exits within a time limit. Variants include shared maze where each phone shows a different section, cooperative map stitching, or a competitive race.
2. When there are 4, 8, 12, 16, or 20 players, teams of 4 are randomly created and each player is given a specific role, either forward, left, right, back. User navigation of the maze is driven by shaking the phones. So if the forward user shakes their phone, the player in the maze will move forward

**As shipped:** mode 1 is a competitive race on one shared maze (the shared-section and map-stitching variants aren't built); each phone shows a close-up map around its own runner. Mode 2 is picked by the host ("Teams of 4") and plays with 4, 8, 12 or 16 players who all have motion on (max 16); otherwise the game plays mode 1. Directions are up, down, left, right.


## Target Platforms

- Primary: mobile, web

## Core Mechanics

- Player movement: tap or hold a side of the phone's four-wedge pad (individual); shake (team)
- Collision with walls (buzz + "Wall!" toast)
- Close-up map on the phone; the whole maze on the TV (no fog-of-war reveal)

## Player Interactions

- Controls: four-wedge tap pad with hold-to-repeat, plus arrow keys (individual); shake, or a tap button on phones without a motion sensor (team)
- Feedback: a light haptic tick per step, an error buzz and pad shake on a wall, the phone close-up map, the TV runner glide and pulse. No sound effects (the game uses haptics instead).

## Required Inputs / Sensors

- `touch`; `accelerometer` (DeviceMotion) for team mode

## Outputs / Network

- Server-authoritative positions, synced every 100 ms when something moved (see Messages below)

## UI Flow

1. Lobby (mode, rounds, time limit) -> instructions -> countdown -> race -> escaped / time's up -> 3.5 s recap -> round end

## State Machine

- `lobby`->`in_round`->`escaped`/`failed`

## Data Structures

- Maze: {width, height, tiles, start, exit, routeLength}, generated from a seed
- Runner: {id, x, y, escaped, escapeOrder, escapeTimeMs, trail, colour slot}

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
- The last round's maze is beatable well inside the time limit (route ≤ half the clock at 4 moves/s)
- Mazes grow from round 1 to the last round

## Implementation Tasks

1. ~~Maze generator and renderer~~ ✅
2. ~~Movement and collision~~ ✅
3. ~~Multiplayer sync (optional)~~ ✅

## Implementation Notes

### Architecture

- **Server**: `server/src/games/registry-04-escape-maze/index.ts` (`EscapeMazeGame extends BaseGame`) plus `mazeGen.ts` (seeded generator, BFS, per-round difficulty).
- **Client player**: `client/app/src/games/player/EscapeMaze.svelte`
- **Client TV**: `client/app/src/games/viewer/EscapeMazeTV.svelte`
- **Shared client helpers** (only this game uses them): `client/app/src/games/shared/escapeMaze.ts` (wire types, runner palette, canvas painters), `EscapeMazeMiniMap.svelte` (phone close-up map), `MazeArrow.svelte` (direction arrow).
- `requiresTV = true`: the whole maze is only on the TV. No bracket mode (`supportsBracket = false`; the old bracket path was removed).

### Game Modes

**Mode 1: Individual** (default)
- Every player has their own runner on one shared maze.
- Phone: a "You" badge in your runner's colour (it flashes on every confirmed move), a close-up map centred on you (walls, the exit or an arrow pointing to it, other runners as small dim dots), and a four-wedge pad: tap a side to step, hold it to keep walking (about 6 steps a second). Arrow keys and WASD also work.
- Wall bumps: an error buzz, a pad shake and a "Wall!" toast over the pad.

**Mode 2: Team shake** (4, 8, 12 or 16 players, all with motion on)
- Teams of 4 share one runner; each member pushes one direction (up, down, left, right).
- A shake (peak detection with hysteresis) pushes the runner your way. A "No motion sensor? Tap instead" button appears only if the phone sent no motion in the first 2 s. iOS phones that lost permission get a "Turn motion on" button.
- Falls back to individual mode if the motion-ready count isn't a multiple of 4 or anyone lacks motion. Extra players are dealt onto teams so nobody sits without a role (G04-2).

### Maze Generation (`mazeGen.ts`)

- Recursive backtracker on cells, seeded (`rng.ts`); tile map is (2W+1) × (2H+1). Pillars and the border always stay solid, so shortcuts only open a single wall between two corridors (no tunnels through rock).
- **Difficulty grows each round**: round 1 (and the practice round) is 10×7 cells with about 10% loops; the last round is 14×10 cells with about 3% loops. With one round, it plays the middle size.
- Every maze keeps a real puzzle: the perfect maze is re-carved if the route is under 1.4× the straight-line distance, and loops never cut the route below 85% of the perfect route.
- **Beatable in time**: the route (BFS length) is capped at `floor(timeLimit × moves/s × 0.5)`: 4 moves/s solo and 2 moves/s for teams, so a decent player needs at most half the clock. At 60 s that's 120 tiles solo, 60 for teams. Shortcuts along existing passages are opened until it fits, and short time limits shrink the maze.
- Start and exit sit in opposite corners, picked at random per round from the seed.
- Seed per round: `mazeSeed + round × 7919` (+104729 for the practice round).
- Tile types: WALL (0), PATH (1), EXIT (2), START (3). Mirrored to `RoomState.mapTiles` / `mapWidth` / `mapHeight`.

### Round Flow

- Round length honours the lobby time limit (`gameConfig.timeLimitSecs`, default 60 s via `static defaultTimeLimitSecs`).
- The race ends when the clock runs out, every runner has escaped, or nobody left is still racing (a disconnected runner stops holding the round open after 8 s).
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

### Messages

| Message | Direction | Payload |
|---------|-----------|---------|
| `maze_mode` | Server → client (sync only) | `{ mode }`; live clients read `RoomState.resolvedGameMode` |
| `maze_role` | Server → Player | `{ mode: "individual", controlType: "dpad" }` or `{ mode: "team", teamId, direction, teamMembers[] }` (`teamId: -1` with an empty roster when not on a team) |
| `maze_generated` | Server → All | `{ width, height, startX, startY, exitX, exitY, tiles[] }` |
| `maze_teams` | Server → All | `{ teams: [{ teamId, members: [{ id, name, direction }] }] }` |
| `maze_positions` | Server → All | `{ positions: [{ id, name, x, y, escaped, color }] }` (individual; `color` = slot 0 to 15) |
| `maze_team_positions` | Server → All | `{ teams: [{ teamId, x, y, escaped }] }` (team) |
| `maze_wall_bump` | Server → Player | `{ direction }` |
| `maze_player_escaped` | Server → All | `{ playerId, playerName, order, timeMs, color }` |
| `maze_team_escaped` | Server → All | `{ teamId, memberNames, order, timeMs }` |
| `maze_you_escaped` | Server → Player | `{ order, timeMs }` |
| `maze_timer` | Server → All | `{ timeRemaining, finishCount }` |
| `maze_round_over` | Server → TV | `{ mode, practice, reason, startTiles, runners: [{ id, name, color, team, escaped, order, timeMs, tilesFromExit, trail[] }], fastest, closest }` |
| `maze_round_over` | Server → Player | `{ mode, practice, reason, spectator, escaped, order, timeMs, tilesFromExit, startTiles, points, fastest }` |
| `game_input` | Player → Server | `{ action: "move", direction }` (individual) or `{ action: "shake" }` (team) |

After a (re)join mid-round, the server replays the round to that client (`sendRoundStateSync`): mode, maze, roster, role, timer, positions, past escapes (TV), and the recap or "you escaped" state.

### Player Metadata

- **Min players**: 1 (needs a TV)
- **Max players**: 16
- **Activity level**: some (shaking phones in team mode)
- **Default rounds**: 2 (1 to 5)
- **Round duration**: lobby time limit, default 60 seconds
