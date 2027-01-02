## Title

Hot Dog Shop

## ID

`registry-41-hot-dog-shop`

## Pitch (owner)

> Pour ketchup and mustard on as many hot dogs as possible. 3D animated hotdog moves into screen and the user has to tap on the ketchup and drag their mouse/finger across the hot dog to sqeeze the ketchup out of the bottle. There should be a meter for how much total ketchup is applied. The user can go over the limit pouring ketchup and mustard, but once the meter is filled and the user lets go/stops squeezing the bottle, then the hot dog will move off screen to the right and a new one will slide in on the left.

## One-line Summary

Head-to-head knockout heats: squeeze ketchup and mustard onto as many hot dogs as you can, filling each one to the line, and the higher score goes through.

## Long Description

Everyone is drawn into a knockout bracket (the shared fixed tree Tap Speed uses). Every heat of a round plays at the same time on a shared 30–45 second clock. Most heats are 1v1. Where the player count needs it, an opening heat has 3 players and sends 2 through (or 1 in the smallest brackets), and side finalists wait out a round as a bye.

In a heat, each phone is a hot dog counter. A 3D hot dog slides in from the left with a customer condiment order (**ketchup**, **mustard**, or **both**) and a fill line. The player picks up the ketchup or mustard (tap a bottle, or press on it and drag straight onto the dog) and drags a finger across the dog to squeeze. The stream lands where the finger is, and the faster the drag, the harder the bottle squirts (speed against precision). A fixed-scale meter (`90 ml` capacity) shows how much ordered sauce is on the dog, with each customer's fill line visibly shifting across the meter. Once the ordered sauce reaches the line (and for a **both** order, each sauce supplies at least 25% of the line) and the player lets go, the dog slides off to the right and the next one slides in from the left. The player can keep squeezing past the line: the meter runs into the striped overflow zone, sauce drips off the bun onto the counter, and the dog scores less. Sauce that misses the dog splats on the counter — and unrequested condiment poured on a single-sauce order also counts as mess.

Dogs come in three sizes (mini, classic, footlong), each with its own fill-line range and condiment order. Both players in a heat get the same seeded queue of dogs (same sizes, orders, and fill lines), so the heat is fair.

**Scoring (count + neatness).** Every dog served scores. Its *mess* is the overflow past the line plus everything that missed the dog plus any unrequested condiment on the dog, as a % of the line:

| Mess | Points | Grade |
|---|---|---|
| ≤ 5% | 150 | Perfect |
| 5–25% | 150 → 100 (−2.5 per %) | Neat ≤ 15%, then Messy |
| > 25% | 100 → 10 (−2 per %, floor 10) | Messy ≤ 40%, then Sloppy |

The heat score is the sum of the dogs' points. The higher heat score goes through. Ties go to more dogs, then the neater average, then a seeded coin flip. Room points are the heat points (live), plus 200 for each heat won (including walkovers), 500 for the champion and 200 for the runner-up.

**Key moments.**
- Live heats on the TV: dogs served, points, each player's current meter and average neatness, a SPLAT! when someone drowns a dog, and a WINNER stamp as each heat is decided.
- After every round, the **sloppiest dog** of that round is shown on every screen: the dog itself (ketchup, mustard, drips and a puddle), who made it, how far over the line it went, and what it still scored.
- The champion screen also gives the night's awards: most dogs served and the sloppiest dog overall.

Players who are knocked out, on a bye, or joined late watch every live heat on their phones when no TV is connected (or see compact "Eyes on the TV" / "Watch the TV" views when a TV is connected), get splat toasts, and see the sloppiest dog.

## Target Platforms

- Primary: phones (touch), in the Capacitor app or a mobile browser.
- Secondary: desktop browsers (mouse), and the TV for the bracket and live heats (recommended, not required).

## Core Mechanics

- A seeded queue of 60 dogs per heat (`buildDogQueue`). The first dog is always a classic; after that, sizes draw with weights 30 / 48 / 22: `mini` (24–42 ml, centre 32), `classic` (28–58 ml, centre 44), `footlong` (42–68 ml, centre 56), with consecutive targets shifted by at least 6 ml so each customer visibly asks for a different amount. Each dog also draws an equal-probability condiment order (`ketchup`, `mustard`, or `both`).
- Squeeze physics (phone):
  - Flow is 12 ml/s with the bottle held still, rising to 60 ml/s at a drag of 1.3 stage widths per second.
  - Each squeeze ramps up over 140 ms.
  - The stream takes 110 ms to reach the dog, so a dog is reported 160 ms after release.
- The meter uses a fixed `90 ml` scale (`METER_SCALE_ML`) so the fill line visibly shifts per customer. The phone serves a dog once the ordered sauce reaches ≥ 98.5% of the line (with ≥ 25% from each condiment on a `both` order) and the player lets go.
- The server validates every dog and scores it. Phones never score themselves.
- Bracket: concurrent heats per round, byes, walkovers, a 10 s disconnect forfeit, and a champion.

## Player Interactions

- Controls:
  - Pick up a bottle: tap it (`hds-bottle-ketchup` / `hds-bottle-mustard`), or press it and drag onto the dog in one motion.
  - Squeeze: press and drag anywhere on the counter (`hds-stage`). On touch the stream lands about 22 px above the fingertip, so the finger doesn't hide it.
  - Serve: let go once the meter reaches the line.
  - Keyboard: focus the counter and hold Space or Enter to squeeze across the middle of the dog; release to serve.
  - Mouse, touch and pen all use Pointer Events and play the same way.
- Feedback:
  - Visual:
    - a squishy, leaning bottle with a wobbling stream
    - sauce zigzags that stick to the dog and ride off with it
    - drips that fall and pool when overflowing, and splats on the counter for misses
    - the meter glows at the line and shakes when well over
    - "Let go to serve!" / "N% over — let go!", and a "+150 Perfect!" floater per dog
    - the dog slides off right and the next slides in from the left
  - Haptics:
    - a medium impact at the line
    - a buzz for each 15% of overflow (a warning pattern past 40%)
    - a success pattern for a perfect dog
    - countdown ticks
  - Sound (`hotDogShopFx.ts`, synthesised, with an on/off switch remembered on the device):
    - a wobbling squirt that swells with the flow
    - a ding at the line and an overflow blorp
    - a splat for misses
    - a send-off whoosh (plus a second ding for a perfect dog)
    - countdown beeps and a win chime

## Required Inputs / Sensors

- `touch` (or mouse/pen, or keyboard). No motion sensors, so no lobby permission is needed.

## Outputs / Network

Server → clients:

| Message | To | Payload |
|---|---|---|
| `hds_bracket_init` | all | `{totalPlayers, totalWaves, heatSecs}` |
| `hds_wave_start` | all | `{wave, totalWaves, practice, heatSecs, heats:[{matchId, heatId, side, playerIds, playerNames, advancerCount, isFinal}], byeIds}` |
| `hds_countdown` | all | `{seconds: 3}` |
| `hds_go` | each entrant | `{matchId, practice, durationMs, endsAt, remainingMs, dogs:[{size, target, order}]×60, served, score}` |
| `hds_timer_start` | all | `{durationMs, endsAt, remainingMs, matchIds}` |
| `hds_dog_ok` | the entrant | `{matchId, dogIndex, points, grade, mess, served, score}` |
| `hds_dog_rejected` | the entrant | `{matchId, dogIndex, reason, served}` |
| `hds_live` | all (coalesced, at most every 200 ms) | `{heats:[{matchId, players:[{playerId, served, score, fill, neat}]}]}` |
| `hds_splat` | all | a sloppy dog: `{playerId, name, matchId, practice, dogIndex, size, target, ketchup, mustard, spill, mess, points}` |
| `hds_heat_result` | all | `{matchId, heatId, wave, practice, isFinal, advancerCount, advancingIds, standings:[{playerId, name, dogs, score, neat, perfects, advanced, forfeited}], durationMs, walkover}` |
| `hds_sloppiest` | all | `{wave, practice, dog}` |
| `hds_bracket_round_advance` | all | `{newRound}` |
| `hds_tournament_complete` | all | `{championId, championName, runnerUpId, runnerUpName, topServer, sloppiest}` |
| `round_skipped` | all | `{reason}` |

Phone → server (`game_input`):
- `{action: "dog_done", matchId, dogIndex, ketchup, mustard, spill, ms}`: one finished dog (ml). `ms` is informational only, because the server times dogs on its own clock.
- `{action: "fill", matchId, dogIndex, fill}`: the live meter for spectators. It is sent at most every 150 ms; the server keeps one every 100 ms or more and clamps it to 0–4.

Server validation of `dog_done`:
- the heat is running (plus 700 ms of grace after the buzzer)
- `dogIndex` equals the dogs already served (else `out_of_order`)
- amounts are finite and ≥ 0 (`bad_amount`)
- each amount and the on-dog total are ≤ 4× the line (`too_much`)
- ordered condiment(s) on-dog ≥ 98% of the line (`under_line`)
- for a `both` order, both ketchup and mustard ≥ 25% × 98% of the line (`wrong_order`)
- at least 1 s since the previous accepted dog on the server's clock (`too_fast`)
- on-dog + spill ≤ 75 ml/s × elapsed + 20 ml (`implausible_flow`)
- at most 40 rejects per entrant per heat; after that, reports are ignored

A refused dog sends the phone back to that dog (`hds_dog_rejected.served`), and a toast explains why. The game_input room rate limit (60/s) is far above what the game sends (about 7/s).

Latency: the clock is skew-safe because phones count down from `remainingMs`. Dogs reported up to 700 ms after the buzzer still count.

## TV Requirement

- `requiresTV`: **false**. Without a TV, every phone shows its own heat, its rivals' dogs, points and meters, a full spectate view when not playing, the sloppiest-dog moment, and the champion. When a TV is connected (`viewScreenConnected`), passive phone screens (spectating, bye, bracket advance, sloppiest spotlight, champion) collapse to compact "Eyes on the TV" views.
- The TV is recommended. It shows the whole bracket (tree, and a replay between rounds), every live heat side by side, splat toasts, the sloppiest-dog spotlight and the champion with the night's awards. It never sends.

## Round Configuration

- `defaultRoundCount`: 1, `minRounds`: 1, `maxRounds`: 1. One bracket is the whole game.
- `supportsBracket`: true (`bracketCapable`: true). The game builds its fixed-tree bracket itself; it is not in the viewer's `BRACKET_CAPABLE` set, the same as Tap Speed.
- Players: 2–16.
- Rounds by player count: 2 players → 1 round, 3–4 → 2, 5–8 → 3, 9–16 → 4.
- **Heat length = the lobby's time setting clamped to 30–45 s.** The game's default is 40 s, applied when the game is selected. Values below 30 play 30 s; values above 45 play 45 s. With the lobby's ±10 stepper and the recommended 30–45 range (see the hand-off), the choices are 30, 35, 40 and 45 s.
- Practice round (lobby switch): a 20 s warm-up of every opening heat. Nothing is scored and nobody goes out, but it still gets a sloppiest-dog moment.
- Timing per round:

  | Beat | Length |
  |---|---|
  | Preview | 3 s |
  | Countdown | 3 s |
  | Heat | 30–45 s |
  | Results | 4 s |
  | Sloppiest dog | 4.5 s |
  | Bracket advance | 4 s |

  The champion reveal is 7 s. A 16-player game with 40 s heats takes about 4.5 minutes.

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`
- Slides (`HotDogShop.instructions.json`):
  1. Hot Dog Shop (game mark)
  2. Squeeze!
  3. Fill To The Line
  4. Knockout Heats
  5. Sloppiest Dog

## UI Flow

1. Lobby: pick Hot Dog Shop and set the heat length (time limit) and the practice switch.
2. Instructions (5 slides).
3. Countdown.
4. In round (one long `in_round` phase for the whole bracket):
   1. Bracket intro. The phone shows "Knockout bracket" with the player, round and heat-length chips; the TV shows the bracket tree.
   2. Optional warm-up round.
   3. For each round:
      1. Preview: the phone shows who you're up against and how to play; the TV shows the heat cards.
      2. Countdown 3-2-1-GO.
      3. Heat: the phone shows the counter, the TV shows the live mosaic.
      4. Results: the phone shows its own result card; the TV stamps WINNER / THROUGH.
      5. The sloppiest dog.
      6. Bracket advance: the TV replays the tree, and phones say "You're through" or "Knocked out".
   4. Champion.
5. Scoreboard and game over (shared screens).

## State Machine

- Room phases: `instructions` → `countdown` → `in_round` (whole bracket) → `scoreboard`.
- Game sub-phase (`syncPhase`, for resync): `idle` → `bracket_init` → (`preview` → `countdown` → `serving` → `result` → `sloppiest`?) per round → `advance` → … → `champion`. It goes to `skipped` instead when fewer than 2 players are connected.
- A heat ends when its timer runs out (+700 ms grace) or when it has no more contenders than places (forfeits).
- After the last round, the bracket's champion gets the bonuses and the game goes to the scoreboard.

## Data Structures

- Entrant (server, per live heat): `{id, served, score, messSum, perfects, fill, lastDogAt, lastFillAt, disconnectedAt, rejects}`
- Live heat: `{heatId, matchId, practice, advancerCount, isFinal, players: Entrant[], dogs: DogSpec[60], startedAt, durationMs, endsAt, ended}`
- DogSpec: `{size: "mini"|"classic"|"footlong", target: ml, order: "ketchup"|"mustard"|"both"}`
- Dog report: `{ketchup, mustard, spill}` (ml)
- Seeds: `${seedPrefix}:${matchId}:dogs` for the dog queue; tie-breaks are seeded per heat. No `Math.random()` on the server.

Example `hds_go`:
```json
{"matchId":"left-w0-s0","practice":false,"durationMs":40000,"endsAt":1765300000000,"remainingMs":40000,
 "dogs":[{"size":"classic","target":44,"order":"ketchup"},{"size":"mini","target":32,"order":"mustard"},{"size":"footlong","target":56,"order":"both"}],
 "served":0,"score":0}
```

## Assets

- No image or audio files.
  - The phone's 3D dog is built in three.js (`hotDogScene.ts`): a bun, a glossy sausage with grill marks and a checked paper tray. It uses an orthographic camera at 1 unit = 1 CSS px, the pixel ratio is capped at 2, and everything is disposed and the WebGL context lost on unmount.
  - Sauce, drips and splats are drawn on a 2D canvas over the dog.
  - Without WebGL, an SVG dog (`HotDogSvg.svelte`) is used.
- TV and phone dogs for the sloppiest moment: `HotDogSvg.svelte`. Bottles: `HotDogBottle.svelte`.
- Game mark `mark-hot-dog-shop` (icons.ts) and an animated card scene in `GameCardArt.svelte`: a bottle squeezes along a dog, the meter fills to the line, then the dog slides off and the next one slides in.
- Music: "The Entertainer" (`musicTrack: "entertainer"`).

## Performance & Constraints

- Phone: one small three.js scene (about a dozen meshes, 1 texture) and one 2D canvas.
  - The render loop runs only while something moves: a dog entering or leaving, a squeeze, drips, or the shop open.
  - Sauce strokes are capped at 80 × 400 points, splats at 160 and drips at 60.
- Network: about 7 fill messages per second while squeezing, plus one report per dog. The server coalesces live updates to at most 5 per second.
- The TV fits 1280×720 and 4:3 with no scrolling. 16 players make 8 heat cards in a 4×2 grid, and everything is sized in `vh`/`clamp()`.

## Failure Modes & Recovery

- **Reconnect mid-heat.** The phone remounts and calls `requestRoundState`. The server re-sends the round, `hds_go` with the dogs already served and the points, the timer and the live table. The counter resumes at the next dog. The server migrates the session id through live heats, results, the sloppiest-dog records, the champion payload and the bracket.
- **Disconnect.** After 10 s away the player forfeits the heat (ranked last). If the heat is left with no more contenders than places, it ends early. A heat whose rival is gone before it starts is a walkover (+200).
- **Refused dog.** The phone returns to that dog and shows the reason.
- **Fewer than 2 players.** `round_skipped`, then the scoreboard.
- **No WebGL.** The SVG dog is used, with the same gameplay.
- **No sensors** are used, so there is no sensor fallback to need. The keyboard path (hold Space) exists for accessibility and drivers.

## AI Integration Guide

- Purpose: none at runtime. Content is procedural: seeded dog sizes and lines.
- Input to model: n/a.

### Example prompt skeleton
```
Tune Hot Dog Shop for a 12-player room: {"heatSecs":40,"dogSizes":{"mini":36,"classic":48,"footlong":62}}
Return: {"weights":{"mini":0.3,"classic":0.5,"footlong":0.2},"pointsCurve":[[5,150],[25,100],[70,10]]}
```

## Test Cases / Acceptance Criteria

- Server (`server/tests/hot-dog-shop.test.ts`):
  - the dog queue is deterministic, and every heat of a round gets the same queue
  - the heat-length mapping
  - the points curve and grades, plus client parity
  - every `judgeDog` rejection reason
  - tally ordering
  - a concurrent 8-heat round, with no `hds_go` to the TV
  - live scoring, the win bonus and splats
  - the report validation sequence
  - the throttled fill relay
  - a full 16-player game: 4 rounds, a sloppiest dog each round, the champion score
  - 5 players (a 3-player heat and byes)
  - a practice round that is not scored
  - time 120 → 45 s
  - reconnect resync
  - the 10 s forfeit and walkover
  - the skip with < 2 players
  - teardown clears every timer
- Client (`client/app/src/games/shared/hotDogShop.test.ts`):
  - heat length, points, report rounding and capping
  - the flow curve stays inside the server's budget
  - the dog hit capsule and meter geometry
  - the live merge never rewinds
  - roles, titles and the skew-safe timer
- Manual: a full game on 2 phones and a TV, in both themes, with reduced motion, on a phone without WebGL, and with a mid-heat reload.

## Implementation Tasks

1. Server plugin and rules (`registry-41-hot-dog-shop/index.ts`, `hotDogShopLogic.ts`).
2. The phone counter (three.js scene, sauce canvas, meter, bottles, FX) and phone phases.
3. The TV (bracket tree, live mosaic, splats, sloppiest spotlight, champion).
4. Instructions, registry entry, mark, card theme and art, music.
5. Tests (server and client).
