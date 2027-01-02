## Title

Bird Flight

## ID

Canonical ID: `registry-35-bird-flight`

## One-line Summary

Pairs of players become the two wings of one bird: flap your arms with your phone in hand to power your side, flap unevenly to steer, and glide your team's bird past trees, poles, balloons and flocks to fly the farthest with the fewest bonks.

## Long Description

The owner's brief: *"Players will be paired together and will have to act as each side of a bird. Users will then have to move their device in a flapping motion to make their side flap harder. The bird will have to glide through obstacles, whoever gets the farthest or with the least collisions will win as a paired team. The paired teams will have the chance to come up with a joint team name at the start. The bird I want as just a top down view with obstacles in the birds travel direction. Then I want a second view that shows the angle from behind the bird showing how much a user is attempting to flap their side."*

**As designed and built:**

- **Teams.** At the start, the server pairs everyone up at random (seeded). One partner is the bird's **left wing**, the other the **right wing**. With an odd number of players, one team is a **trio**: the third player is the bird's **tail**, whose flaps are added to whichever wing is weaker at that moment (at 60 % strength, so the tail balances the bird and adds power but cannot overpower a deliberate turn). Teams stay together for the whole game. Up to 8 teams (16 players).
- **Team names.** Before the first flight every team names its bird. The left wing picks the first word and the right wing the second (*Thunder* + *Pigeons*), from 8 suggestions or by typing their own single word. A trio's tail may add an optional middle word (*Thunder Disco Pigeons*) or leave it out. Both (all) partners and the TV see the name form live. Each partner locks the name in; changing a word unlocks the team. Naming ends when every team has locked in, or after 60 s (scaled `1.5×` by `relaxedTimers`; a missing word becomes that player's first suggestion).
- **Flight.** Each round is a short flight (45 s by default) over a fresh seeded course; every team flies **the same course** in its own lane. Phones read `devicemotion` and turn the arm-flap motion into a per-side flap strength (amplitude and rate, sent at 10 Hz). The server runs the physics at 25 Hz: total flap power keeps the bird up and moving (the faster it flies, the higher it flies), gliding without flapping slowly loses speed, and a stronger left flap pushes the bird to the right (and vice versa), so partners steer by flapping unevenly. Obstacles (trees, telegraph poles, hot-air balloons, flocks of geese) sit in the bird's path and must be avoided by steering. A collision costs the team: the bird is knocked back to 40 % speed, tumbles for 0.9 s (steering and flaps barely work) and loses feathers. At the end of the course is the **nest**; a team that reaches it lands and stops.
- **Both views are on the TV.** The TV shows every team's top-down lane of the same course (obstacles ahead in the travel direction) and, under each lane, a **behind-the-bird view**: the bird from behind with its left and right wings beating at each partner's real amplitude and rate, a power bar per side, tilt into turns, a dizzy tumble after a bonk. Phones show **nothing** during the flight (players can't look at them while flapping): a plain screen in the team colour with the player's side in huge type, and feedback through haptics only (a buzz on every collision). Before the flight, phones show the pairing, the player's side and team naming. The game requires a TV.
- **Winning.** A team scores on distance flown: 1 point per metre (capped at the nest), +100 for reaching the nest, and +50 for the round's winning team. Teams are ranked by distance, then fewer collisions, then the earlier nest arrival, so fewer collisions breaks a tie. Both (all three) partners get the team's points. The game runs 3 rounds by default, same teams, a new course each round.

## Target Platforms

- Primary: phones (iOS / Android, web and the Capacitor app) as wing controllers, plus a TV / shared display (required)
- Secondary: desktop browsers (tap-to-flap fallback)

## Core Mechanics

- Seeded pairing into teams of 2 (one trio when the count is odd); left wing / right wing / tail roles
- Live two-word (three-word for a trio) team naming with suggestions and a lock-in
- Flap detection on the phone (`devicemotion` → amplitude 0–1 and flap rate in Hz), tap-to-flap fallback
- Server physics: thrust from total flap power, drag while gliding, lateral push from the left/right imbalance, collisions with circular obstacles, course edges (hedges) that bounce the bird back without a penalty
- Seeded course of obstacle rows with a guaranteed reachable gap in every row; density grows with distance; the nest at the end
- Round ranking (distance → fewer collisions → earlier nest) and team points shared by every partner

## Player Interactions

- Controls:
  - **Naming:** tap a suggested word or type one word (2–12 letters), then **Lock in name**. Tail: optional middle word or **No middle word**.
  - **Flight:** hold the phone firmly and flap that arm like a wing (up and down). Faster, bigger flaps = more power. Flap harder than your partner to turn *away* from your side.
  - **Fallback:** when motion is unavailable, blocked, denied, silent for 1.5 s, or the player chooses it, the phone shows one big **Tap to flap** button: tap speed = flap strength (about 7 taps/s is full power). This is the only time a phone shows a control during the flight.
- Feedback:
  - Phone: haptics only during the flight: a heavy thump at take-off, a buzz `[90, 50, 140]` on every collision, a success pattern on reaching the nest, a triple tap when the flight ends. Results card after the flight.
  - TV: the top-down lanes (scrolling course, the bird with beating wings, banking into turns, shadow height = altitude, feather bursts and a BONK pop on collisions, the nest ribbon and order badge), the behind-the-bird views (wings at each side's real amplitude, power bars, dizzy stars), a race-progress strip comparing every bird's distance to the nest, a timer, and a results podium per round (final standings with confetti after the last round).
  - TV sound (`birdFlightFx.ts`, synthesised, persisted on/off switch in the corner): wind that rises with the birds' speed, wing whooshes panned to each lane, a cartoon bonk with a feather puff, a chirpy fanfare at the nest, a whistle at take-off, pops as name words land, a podium fanfare.

## Required Inputs / Sensors

- `accelerometer` via `devicemotion` (`acceleration`, `accelerationIncludingGravity`), using the lobby's motion permission (iOS: re-asked from a tap on the phone if this page session hasn't granted it)
- `touch` (naming, tap-to-flap fallback)
- Haptics (`lib/haptics.ts`)

## Outputs / Network

All game traffic uses messages (no Schema fields are added). Phones → server (`game_input`):

| action | payload | when | validation |
|---|---|---|---|
| `name_word` | `{ word: string }` (`""` = no middle word, tail only) | naming | trimmed; `^\p{L}[\p{L}'-]{1,11}$` (2–12 letters, one word); slot from the sender's role |
| `name_lock` | `{ locked: boolean }` | naming | sender must be on a team |
| `flap` | `{ a: 0–1, r: 0–6, m: "motion" \| "tap" }` | preflight, flight | finite numbers, clamped; ≥ 60 ms apart per player (excess dropped); stale after 500 ms |
| `request_round_state` | – | any | standard resync |

Server → clients:

| message | to | payload |
|---|---|---|
| `bird_teams` | all (on every naming change, and again at each preflight because the TV remounts after every countdown) | `{ teams: [{ id, color, colorName, name, words: { first, middle, last }, members: [{ id, role }], locks: string[] }] }` |
| `bird_you` | one phone | `{ teamId, role, suggestions: string[], partnerIds }` |
| `bird_phase` | all | `{ phase: "naming" \| "named" \| "preflight" \| "flight" \| "results", round, practice, remainingMs, totalMs, nest, roundCount, flightSecs }` |
| `bird_course` | TVs | `{ halfWidth, nest, obstacles: [[x×100, d×10, r×100, kind]] }` (`kind` 0 tree, 1 pole, 2 balloon, 3 flock) |
| `bird_tick` | TVs, 12.5 Hz | `{ t, b: [[teamId, x×100, d×10, v×10, vx×10, lp, la, lr×10, rp, ra, rr×10, tp, ta, tr×10, flags, collisions]] }` (p/a in 0–100; flags: 1 stunned, 2 nested, 4 left wing empty, 8 right wing empty) |
| `bird_bonk` | all | `{ teamId, x, d, kind, collisions }` |
| `bird_nest` | all | `{ teamId, order, timeMs }` |
| `bird_results` | all | `{ round, practice, final, nest, ranking: [{ teamId, place, distance, collisions, nested, nestMs, points }], totals: [{ teamId, total }] }` |

Latency: flaps are summaries, so 100–200 ms of latency only delays steering slightly; the TV renders ~80 ms behind the latest tick and interpolates between ticks.

## TV Requirement

- `requiresTV`: **true**
- The TV is the game: the top-down lanes and behind-the-bird views exist only there. Phones are wing controllers players can't look at while flapping.
- Layout: one column per team (up to 8), each with a header (name, distance, bonks), the top-down lane (canvas, scale chosen so at least ~30 m of course is visible ahead) and the behind-the-bird panel with the partners' stickers. Fits 1280×720 and 4:3 (960×720 / 1024×768) with 8 teams without scrolling; sizes in `vh` / `clamp()`.

## Round Configuration

- `defaultRoundCount`: 3
- `minRounds`: 1
- `maxRounds`: 5
- `supportsBracket`: false
- `defaultTimeLimitSecs`: 45. The lobby's time limit is the **flight length**, clamped by the game to 30–90 s. The nest sits at 70 % of what a perfect bird could fly in that time (`round(flight s × 14 m/s × 0.7)` to the nearest 10 m; 440 m at 45 s), so a well-coordinated team can reach it.
- Practice round: supported (lobby switch). A practice flight on its own course after naming; no points.
- Players: `minPlayers` 2, `maxPlayers` 16.

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`
- Slides: the game mark; "You're one wing" (pairs, trio tail); "Name your bird"; "Flap to fly" (motion, tap fallback); "Steer together" (flap harder to turn away from your side); "Don't bonk" (collisions slow and stun); "Fly the farthest" (scoring).

## UI Flow

1. Lobby (rounds, time limit = flight time, practice switch; motion consent)
2. Game loading
3. Instructions (slides; "Got it")
4. **Naming** (in_round, round 0): phones show the team colour, *You're the left wing* with the partner(s), the bird from behind with your side glowing, the live name, suggestion chips, a one-word input, **Lock it in** and (when motion is off) **Turn on motion for the flight**; the TV shows every team's card with the name forming live and lock ticks. Ends when all teams locked or after 60 s (scaled `1.5×` by `relaxedTimers`).
5. **Named** (3 s): TV "Meet the flocks" with every team's final name; phones "You are Thunder Pigeons!".
6. Countdown (3-2-1, generic)
7. **Preflight** (3 s, in_round): TV shows the lanes with the birds on the start line, "Round N of M" and a big 3·2·1 with *Flap to take off!*; the behind-the-bird views already respond to flapping so partners can test their wings. Phones show their side huge, *Phone in your left hand, arm out. Flap it like a wing!* and a live flap-power meter (or the tap button).
8. **Flight** (flight time): TV lanes + behind views + progress strip + timer; phones plain (or the tap button); collision buzzes. Ends at time up, or 1.5 s after every team reached the nest.
9. **Results** (7 s, 9 s after the last round): TV podium (top 3 birds on blocks, the rest listed: distance, bonks, points); after the last round, the final team standings with confetti. Phones show their team's place, distance, bonks and points.
10. Round end (generic standings) → next round from 6, or scoreboard → game over.

## State Machine

- Room phases: `game_loading` → `instructions` → `in_round` (naming, named) → [`countdown` → `in_round` (preflight, flight, results) → `round_end`] × (practice +) rounds → `scoreboard` → `game_over`.
- Game sub-phases (`bird_phase.phase`): `naming` → `named` → `preflight` → `flight` → `results`.
- Transitions: naming → named when every team with a present member has every present member locked, or at 60 s (scaled `1.5×` by `relaxedTimers`); named → (countdown) after 3 s; preflight → flight after 3 s; flight → results at time up or when every team nested; results → round end after 7 s (9 s final).
- Naming runs once per game in an overridden `runRounds()` before `super.runRounds()` (so before the practice round too). Play Again starts a new game: new pairs, new names.

## Data Structures

- Team: `{ id, color, colorName, members: [{ id, role: "left" | "right" | "tail" }], words: { first, middle, last }, locks: Set<id>, suggestions: Map<id, string[]> }`
- Bird (per round): `{ x, d, v, vx, stunUntil, invulnUntil, lastHit, collisions, nested, nestMs, wing powers/amplitudes/rates (smoothed), lastObstacleIndex }`
- Flap input (per player): `{ a, r, m, at }`
- Course: `{ seed, halfWidth: 6, nest, obstacles: [{ x, d, r, kind }] }` sorted by `d`
- Round result: `{ teamId, place, distance, collisions, nested, nestMs, points }`

Example `bird_results`:

```json
{
  "round": 2, "practice": false, "final": false,
  "ranking": [
    { "teamId": 1, "place": 1, "distance": 440, "collisions": 1, "nested": true, "nestMs": 41200, "points": 590 },
    { "teamId": 0, "place": 2, "distance": 371, "collisions": 4, "nested": false, "nestMs": 0, "points": 371 }
  ],
  "totals": [{ "teamId": 1, "total": 1012 }, { "teamId": 0, "total": 790 }]
}
```

## Physics (server, 25 Hz)

- Course: x ∈ [−6, 6] m; bird hit radius 0.6 m; take-off speed 6 m/s; speed floor 2 m/s; top speed 14 m/s.
- Flap power per player: `p = a × rateFactor(r)`, `rateFactor = r / 1.8` below 1.8 Hz, 1 up to 3.5 Hz, then falling (wrist shaking isn't flapping), never below 0.4 of full above 3.5 Hz. Smoothed with τ = 0.18 s. A player silent for 500 ms counts as 0.
- Trio: the tail's power × 0.6 is added to the weaker wing (capped at 1).
- Empty wing (player dropped, or disconnected for 3 s): the trio's tail takes it over; otherwise it mirrors the other wing (the bird flies straight).
- Thrust: `dv/dt = 4.9 × P^0.8 − 0.35 × v` with `P = (L + R) / 2`, so full power holds 14 m/s and gliding from top speed loses about a third of the speed in a second.
- Steering: imbalance `Δ = L − R` with a 0.1 dead zone; `dvx/dt = 16 × Δ − 3 × vx` (left stronger → +x, to the right).
- Collision (bird circle overlaps an obstacle circle, not invulnerable): `collisions + 1`, speed × 0.4 (≥ 2 m/s), knocked sideways at 4 m/s away from the obstacle, stunned 0.9 s (thrust × 0.25, steering × 0.3), invulnerable 1.6 s.
- Edges: hedges bounce the bird back (vx × −0.3), no penalty.
- Nest: `d ≥ nest` → nested, stops, finish time recorded.

## Course generation (seeded)

- Seed: `stringSeed(`${seedPrefix}:${roundSeedKey(round)}:course`)` (a new course each round, the practice round has its own).
- First 30 m clear. Rows every 16 m at the start down to 9 m near the nest; each row has a guaranteed gap (5 m wide at the start, 3.4 m near the nest) whose centre moves at most `0.22 × the distance from the previous row` (reachable with moderate steering), and 1–4 obstacles placed outside the gap (density grows with distance). Obstacles are jittered ±1.2 m along the course so rows look natural. Kinds: tree (r 0.9–1.4, most common), pole (r 0.45), balloon (r 1.0–1.3), flock (r 1.1). The last 10 m before the nest are clear.

## Assets

- No image or audio files. The TV draws the lanes on `<canvas>` (`games/shared/birdFlightDraw.ts`: fields, hedges, trees, poles, balloons, flocks, the nest, the top-down bird, feathers) and the behind-the-bird view in SVG (`games/shared/BirdFlightBehind.svelte`, also used on the phone's naming card). Sounds are synthesised (`games/shared/birdFlightFx.ts`). Icons: `mark-bird-flight` (new, in `lib/icons.ts`), plus existing `team`, `pencil`, `motion`, `swap`, `boom`, `trophy`, `tap`, `timer`. Card art in `GameCardArt.svelte`: a bird seen from above flaps down a meadow lane, swaying between a tree, a pole and a balloon scrolling past, with an L and an R phone flapping either side. Music: `hyperfun`.

## Performance & Constraints

- Server: 25 Hz physics for ≤ 8 birds, obstacle checks only in a ±3 m window (sorted obstacle index), tick broadcast to TVs only at 12.5 Hz (~120 integers per tick).
- Phones: one devicemotion listener, a 10 Hz send; no rendering during the flight (battery, and the screen is not watched).
- TV: one rAF loop draws ≤ 8 lane canvases (DPR ≤ 2) and updates ≤ 8 SVG behind-views through direct attribute writes (no Svelte re-render per frame).
- Reduced motion (TV): no canvas shake, no confetti, static podium; the birds and wings still move (they are the game state).

## Failure Modes & Recovery

- **Phone refresh / reconnect:** `onPlayerReconnected` migrates the team membership, role, word ownership, lock and flap input; the remounted phone sends `request_round_state` and gets `bird_teams`, `bird_you`, `bird_phase` (and `bird_results` during results).
- **TV joins / refreshes mid-round:** the room pushes `sendRoundStateSync`: `bird_teams`, `bird_phase`, `bird_course`, a `bird_tick` snapshot, `bird_results` during results.
- **Player dropped for good:** removed from the team; a trio's tail takes over an empty wing, otherwise the wing mirrors the partner. A team with nobody left keeps its distance but glides to a stop. Naming no longer waits for them.
- **Player back after a drop** (rejoins mid-game past the reconnect grace): they watch the rest of that round, then fly their bird again from the next one, in their own seat if it is free, else an empty wing, else as the tail (when a trio's tail took their wing). The bird keeps its name and points. A player who had no seat in this game watches until it ends.
- **Motion missing / denied / silent:** tap-to-flap button after a 1.5 s probe (and at any time on request). If readings start arriving later (a slow sensor), the phone switches back to flapping after 0.35 s of steady readings, unless the player chose tap. iOS without a session grant: **Turn on motion** button (a tap) on the naming and preflight screens.
- **Accidental drift:** the 0.1 dead zone keeps two roughly equal flappers flying straight.

## AI Integration Guide

- Purpose: tune course difficulty and suggest team-name words.
- Input to model:

```json
{ "id": "registry-35-bird-flight", "flightSecs": 45, "teams": 4, "roundIndex": 2, "avgCollisionsLastRound": 3.5 }
```

- Expected model output:

```json
{ "rowSpacingStart": 16, "rowSpacingEnd": 9, "gapStart": 5.0, "gapEnd": 3.4, "maxObstaclesPerRow": 4, "nameWords": { "first": ["Thunder", "Turbo"], "last": ["Pigeons", "Puffins"] } }
```

### Example prompt skeleton
```
Generate a Bird Flight course for: {"id":"registry-35-bird-flight","flightSecs":45,"teams":4}
Return: {"rows":[{"d":30,"gapCentre":0.5,"gapWidth":5,"obstacles":[{"x":-3.2,"r":1.1,"kind":"tree"}]}]}
```

## Test Cases / Acceptance Criteria

Server (`server/tests/bird-flight.test.ts`):
- Pairing: even counts make pairs, odd counts make one trio (left/right/tail), 16 players make 8 teams, seeded and stable.
- Course: deterministic per seed, different per round, sorted by distance, every row leaves a gap ≥ the bird's width that is reachable from the previous gap, clear start, nest at 70 % of the ideal distance.
- Physics: full equal flapping accelerates toward 14 m/s and flies straight; no flapping decays toward the floor; stronger left flap moves the bird right (and vice versa); the dead zone ignores small imbalances; a collision counts once, slows, stuns and grants invulnerability; hedges clamp the bird; reaching the nest stops the bird.
- Flap power: resting (a 0) → 0; good flapping (a 1, 2 Hz) → 1; wrist-shake rates are reduced; tail adds to the weaker wing; an empty wing mirrors or is taken over by the tail.
- Input validation: bad words / payloads ignored, words set the sender's slot only, a word change clears the team's locks, flaps rate-limited and clamped, inputs outside the right sub-phase ignored.
- Naming ends early when all present members lock; missing words are filled from suggestions; duplicate names get a suffix.
- Scoring: distance points, nest bonus, round-win bonus, ties broken by fewer collisions; every partner gets the team's points; practice rounds score nothing.
- Reconnect migrates membership and inputs; a resync sends the snapshot (phones: `bird_you`; TVs: `bird_course` + `bird_tick`); a dropped wing is taken over by the tail.
- A full game (naming → flights → results) runs on fake timers.

Client (`client/app/src/games/shared/birdFlight.test.ts`): flap detector (resting ≈ 0, 2 Hz arm flaps → high amplitude and ~2 Hz, walking-level motion ≈ 0), tap meter, wing-beat integrator, word validation mirror, lane layout fits 8 teams at 1280×720 and 960×720, tick decoding and interpolation.

Manual: two phones flap → TV wings beat with each side; one partner flapping harder turns the bird away from their side; bonk buzzes the phones; the TV fits 8 teams at 1280×720 and 4:3.

## Implementation Tasks

1. Server plugin `server/src/games/registry-35-bird-flight/` (`index.ts`, `birdFlightLogic.ts`) and tests.
2. Client helpers `games/shared/birdFlight.ts` (+ tests), `birdFlightDraw.ts`, `birdFlightFx.ts`, `BirdFlightBehind.svelte`.
3. Phone `games/player/BirdFlight.svelte` + `BirdFlight.instructions.json`; TV `games/viewer/BirdFlightTV.svelte`.
4. Wiring: `GAME_REGISTRY` entry, player/viewer registries, `mark-bird-flight` icon, card theme, card art, server `AGENTS.md` row.
