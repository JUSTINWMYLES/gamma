## Title

Paint Match

## ID

`registry-40-paint-match`

## One-line Summary

Mix primary colors, white, and black on your phone to match a mystery color displayed on the TV as closely as possible.

## Long Description

The server mixes a secret target colour from the same five paints the players have (so it is always exactly reachable) and displays it prominently on the TV screen. Each player's phone shows a "paint pot" with five paint sliders: red, yellow, blue, white, and black. The paints mix like real paint — yellow + blue makes green, red + yellow makes orange, all three make near-black; white lightens and black darkens — and the pot shows the live result. When a player is satisfied they lock in their mix. Once all players have locked in (or the timer expires), the server computes the perceptual colour distance between each player's mix and the target and ranks players from closest to farthest. Each player scores their "% match". The game is free-for-all only (no bracket mode).

## Target Platforms

- Primary: mobile iOS/Android
- Secondary: web

## Core Mechanics

- Server-generated target colour (seeded RNG) displayed on TV; mixed from the five paints on the sliders' 1 % steps, so a perfect match is always possible. Targets are saturated: one dominant primary (70–100 %), a second at up to 90 % of it, at most a 12 % dash of the third, and white (30 % of rounds) or black (25 %) only some of the time. Consecutive targets are at least ΔE 30 apart.
- Per-player subtractive (paint-like) colour mixing using five paint buckets (red, yellow, blue, white, black): an RYB-cube model (Gosset & Chen trilinear interpolation, normalised by the largest primary). The same maths runs on the server (`colorUtils.ts`) and the phone (`client/app/src/games/shared/paintMix.ts`); a test keeps them identical.
- Real-time live preview of the blended colour on the player's phone
- Submission gate — player locks in their mix when ready or when the round timer expires (auto-submit of the last mix)
- Perceptual colour-distance scoring: CIE76 ΔE in CIELAB, scored 1000 / (1 + (ΔE / 22)²) — 1000 for a perfect match, 500 at ΔE 22 — shown to players as "% match" (score / 10). A mix with no paint at all scores 0. Over many targets a lazy 50/50/50 mix averages about 17 %, a player within ±15 on every slider about 79 %, within ±5 about 96 %.
- Players ranked by closeness to target (ties share a rank)

## Player Interactions

- Controls: one slider per paint (0–100), a "Start over" button to empty the pot, and "Lock in my mix"
- Feedback: the pot updates live; a drop of paint falls into the pot when a slider goes up and the pot squashes on every change; a haptic tick every 10 units of slider travel; a success haptic when the mix is locked in; a warning haptic at 10 s left. On results the target and your mix slide together and a big "% match" counts up; the closest match gets a crown and confetti. The TV plays a clap when the winner is revealed. (No pour sound on the phones: a room of phones splatting at once is noise.)

## Required Inputs / Sensors

- `touch`
- `network`

## Outputs / Network

- TV: displays the target colour (it "drips in" each round, with a playful colour name), the countdown, a sticker for every player that gets a check when they lock in, and a post-round reveal — result cards appear last place first, each with a "% match" bar, and the closest match lands last with a crown and confetti
- Phone: live colour preview, bucket amounts, lock-in button, and post-round placement (target vs your mix, % match, top 3). When no TV is connected the phone shows the target beside your mix, so a dropped display doesn't stop the round.
- Message types (inputs travel inside `game_input`; the sender is the session id):
  - `color_target` — server → all: `{ roundId, targetRGB: [r,g,b], endsInMs }` (time left to mix, so every screen counts down on its own clock)
  - `submit_count` — server → all: `{ submitted, total, submittedIds, playerIds }` (no colours, so nobody can copy a locked-in mix)
  - `game_input { action: "mix_update", mix }` — phone → server, at most 10 Hz and only when the mix changed
  - `game_input { action: "mix_submit", mix }` — phone → server
  - `submit_confirmed` — server → submitting phone: `{ mixRGB, distance, score, noPaint? }`
  - `round_results` — server → all: `{ roundId, targetRGB, rankings: [{ playerId, mixRGB, distance, score, rank, noPaint? }] }`
  - `color_mix_sync` — server → one phone on a round-state resync: `{ mix, submitted, mixRGB }`
- Latency needs: mix preview is local; submit latency < 500 ms acceptable

## TV Requirement

- `requiresTV`: true
- The TV shows the shared secret target colour that all players must match, and the reveal. A game can't start without one; if it drops mid-game the phones show the target until it is back.

## Round Configuration

- `defaultRoundCount`: 5
- `minRounds`: 1
- `maxRounds`: 10
- `defaultTimeLimitSecs`: 60 (host range 10–300; ×1.5 with `relaxedTimers`)
- Results stay up for 8 s per round
- `supportsBracket`: false (free-for-all only)
- Players: 2–16

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`
- Instructions tell all players that the target color is shown on the TV, explain the five paint buckets available, and describe how scoring works (closest mix wins).

## UI Flow

1. Lobby / Join
2. Game loading (no special sensor permissions required)
3. Instructions — TV and phones show instructions; players tap "Got it"
4. Countdown (3-2-1)
5. In-play UI — TV shows target color + timer; phone shows mixing canvas with five buckets and live preview
6. Round end recap — TV animates ranking reveal; phones show player's distance score and rank
7. Scoreboard / final results

## State Machine

- States: `lobby`, `game_loading`, `instructions`, `countdown`, `in_round`, `round_end`, `scoreboard`, `game_over`
- Transitions:
  - `lobby` → `game_loading`: host starts game
  - `game_loading` → `instructions`: assets ready
  - `instructions` → `countdown`: all players confirmed "Got it"
  - `countdown` → `in_round`: countdown reaches 0
  - `in_round` → `round_end`: all players submitted OR timer expires
  - `round_end` → `countdown`: more rounds remain
  - `round_end` → `scoreboard`: final round complete
  - `scoreboard` → `game_over`: after the scoreboard

## Data Structures

- Player object: `{ id, name, deviceId, score, rank, currentMix: { red, yellow, blue, white, black }, submittedMix, colorDistance }`
- Round object: `{ id, targetRGB: [r,g,b], startTime, endTime, submissions: [{ playerId, mixRGB, distance, rank }] }`
- Game config: `{ roundCount, timeLimitSecs, relaxedTimers }` (scoring is always CIE76 ΔE)

## Assets

- Paint pots and sliders drawn in CSS (each tinted with the colour that paint mixes to)
- Paint-pot preview with drop / splash / squash animations
- Target colour swatch on the TV (drip-in animation)
- Winner reveal clap on the TV (`disco_clap.wav`) plus synthesised Web Audio SFX (`client/app/src/games/shared/paintMatchFx.ts`)
- Round results cards with colour swatches and "% match" bars

## Performance & Constraints

- Target 60 fps on phone mixing canvas
- `mix_update` messages throttled to ~10 Hz to avoid flooding server
- Color-distance computation is O(n) in number of players — negligible
- No camera or mic required; battery impact is low

## Failure Modes & Recovery

- **Player disconnects mid-round**: while they are within the reconnect grace, the server auto-submits their last known mix at the deadline and ranks them on it. If they drop out for good (past the grace) or leave, a colour they had locked in stays: it is ranked, shown and scored with the rest, and the points reach them when they come back. A mix they never locked in goes with them. Nobody waits for them, and the submit count only counts players still here. A player who comes back mid-round sits out until the next round; their locked-in colour moves to their new session.
- **No submission before timer**: server auto-submits whatever mix the player had at timer expiry
- **TV disconnects**: round continues and the phones show the target; the TV gets the round snapshot again when it reconnects
- **Color generation collision** (two rounds with visually identical targets): server enforces minimum perceptual distance between consecutive targets

## AI Integration Guide

> Not implemented: targets come from the seeded generator described above, and the TV's colour name is derived from the colour's hue and lightness. The notes below are a future idea.

- Purpose: Generate target colors with tunable difficulty (easy = common recognizable colors; hard = subtle mid-tone variations), and generate hint copy for the instructions screen.
- Input to model:
```json
{
  "id": "registry-40-paint-match",
  "difficulty": "medium",
  "previousTargets": [[255, 87, 51], [34, 139, 34]],
  "players": 4
}
```
- Expected model output:
```json
{
  "targetRGB": [189, 113, 47],
  "hint": "A warm earthy tone — think terracotta.",
  "difficulty": "medium"
}
```

### Example prompt skeleton
```
Generate a target color for: {"id":"registry-40-paint-match","difficulty":"hard","players":6}
Return: {"targetRGB":[r,g,b],"hint":"...","difficulty":"..."}
```

## Test Cases / Acceptance Criteria

- Target color displayed on TV matches the server-generated `targetRGB` exactly
- Live color preview on phone updates within one frame of bucket slider change
- Submitting locks the mix; further slider changes have no effect on stored submission
- Round ends immediately when the last player submits (does not wait for timer)
- Round ends at timer expiry even if not all players have submitted
- Rankings are sorted correctly from smallest to largest color distance
- Phone preview and server mix agree exactly (parity test over thousands of mixes)
- A lazy 50/50/50 mix scores far below a skilled match over many seeded targets
- Player disconnect mid-round does not crash the round; the player receives a rank based on last known mix

## Implementation Tasks

1. Implement server-side random color generation (saturated, mixable targets)
2. Build phone mixing canvas: five bucket sliders, paint-like blend preview, submit button
3. Implement `mix_update` throttling and `mix_submit` message handling on server
4. Implement perceptual color-distance scoring and ranking logic
5. Build TV target color display and round results reveal animation
6. ~~Wire bracket advancement~~ (free-for-all only)
7. Add assets: bucket illustrations, reveal sound
8. Write automated tests for scoring, timer expiry auto-submit, and disconnect recovery