# Wanted Ad

---

## Title

Wanted Ad

## ID

`registry-28-wanted-ad`

## One-line Summary

Players invent outlaws, write western wanted posters for each other's outlaws, then vote for the poster they liked most.

## Long Description

In the first round every active player invents an outlaw: a name, a hand-drawn portrait and a short description. The outlaws form the town's pool for the whole game.

Each round the pool is dealt out with a seeded shuffle so every player writes a wanted poster for somebody else's outlaw (never their own, and a different one each round while fresh ones remain; when players outnumber outlaws, outlaws are shared as evenly as possible). Rounds 2+ skip creation and open straight on poster writing. A player who did not turn in an outlaw sits out round 1's poster phase, then writes in later rounds.

The poster keeps the outlaw's portrait, name and description. The author fills in three lines: the wanted condition, the bounty and the reason the town wants them. Every line is optional, but a poster needs at least one. The finished posters are pinned to a shared wanted wall in a shuffled order and revealed one at a time for 10 seconds each, numbered (#1, #2, …) and with no names attached.

Everyone then votes for the poster they liked most, by number. Authors cannot vote for their own poster. Posters earn participation points, extra points per vote and a winner bonus; the outlaw's inventor also earns points for every vote their outlaw's poster gets. The results reveal who wrote each poster and who invented each outlaw.

## Target Platforms

- Primary: mobile (iOS / Android)
- Secondary: web

## Core Mechanics

- Outlaw creation once per game (round 1): name, drawn portrait (required, must not be blank), optional description
- Seeded per-round deal of the outlaw pool: no own outlaw, avoid repeats, share evenly when needed
- Poster authoring: condition, bounty (free-form text), reason; at least one line
- Anonymous, numbered reveal at 10 s per poster, in a seeded wall order
- Group vote by poster number with self-voting disabled
- Scoring: author participation + per-vote + winner bonus; inventor per-vote bonus

## Timing

| Step | Length |
|---|---|
| Outlaw creation (round 1 only) | host time limit × 15⁄11, clamped 45–300 s (default 150 s; scaled `1.5×` by `relaxedTimers`); ends early when everyone has turned in |
| Poster writing | host time limit, clamped 30–240 s (default 110 s, `defaultTimeLimitSecs`; scaled `1.5×` by `relaxedTimers`); ends early when every author has turned in |
| Reveal | 10 s per poster |
| Vote | `clamp(25 s, 5 s × posters, 60 s)` (scaled `1.5×` by `relaxedTimers`); ends early when everyone has voted |
| Results | 15 s |

## Scoring

| Who | Points |
|---|---|
| Poster author | 25 participation + 50 per vote received; +100 for the top poster (ties all get it) |
| Outlaw inventor | +25 per vote the poster about their outlaw received |
| Practice round | nothing is banked; phones and TV hide the round points |

## Player Interactions

- Controls: touch only. Type, draw on the portrait canvas, submit; tap a numbered poster tile to read it, then vote from the sheet.
- Feedback: stamps ("FILED", "POSTED", "VOTED", "CAPTURED") thump onto the card with a haptic; progress counts; reveal countdown bar; a confetti burst for the winning poster's writer and its outlaw's inventor.
- Sound (synthesised, `games/shared/wantedAdFx.ts`, no audio files): the TV plays the room's shared cues: a wooden thunk as each poster is pinned to the wanted wall, a rubber-stamp thud as CAPTURED lands, and a short bluesy harmonica sting for the winning poster. Each phone plays a soft two-note confirm when its own outlaw, poster or vote is locked in. With no TV connected, the phones play the pin thunk and the stamp themselves, and the sting plays only on the winners' phones. A resync never replays a cue. Phone and TV each have a Sound on/off switch (remembered on that device); the phone hides it on the two writing forms to keep the drawing canvas above the fold.

## Required Inputs / Sensors

- `touch`

## Outputs / Network

- Local display: outlaw editor (drawing first), poster editor with preview sheet, reveal view (compact "Watch the TV" card when a TV is connected), two-column vote tiles, round results with a points breakdown
- Shared display: who has turned in (or is sitting out), the wanted wall (each poster pinned on with a thumbtack), a numbered grid of mini posters during the vote with a highlight that visits every poster, and results (winning poster large with a "CAPTURED" stamp, the rest as rows ending in "+N more", a scoreboard)
- Network messages (server → clients):
  - `wa_character_creation_start` — `{totalPlayers, expectedIds, durationMs, serverTimestamp}` (round 1, or whenever the pool has fewer than two outlaws)
  - `wa_character_ack` — `{accepted, character?, reason?, alreadySubmitted?}`
  - `wa_character_progress` — `{submittedCount, submittedIds, totalPlayers, expectedIds}`
  - `wa_submission_start` — `{totalPlayers, expectedIds, redeal, durationMs, serverTimestamp, maxBountyLength}`
  - `wa_assignment` — privately: `{character: {creatorId, name, description, portraitDesign}, durationMs, serverTimestamp, maxBountyLength}`
  - `wa_no_assignment` — `{reason}` (no outlaw turned in during the creation round)
  - `wa_submit_ack` — `{accepted, poster?, reason?, alreadySubmitted?}`
  - `wa_submission_progress` — `{submittedCount, submittedIds, totalPlayers, expectedIds}`
  - `wa_reveal_start` — `{totalPosters, displayMs}`
  - `wa_reveal_poster` — `{poster, index, totalPosters, displayMs, serverTimestamp}`; `poster.number` is its wall number
  - `wa_voting_start` — `{posters, durationMs, serverTimestamp, totalVoters}` (posters in wall order)
  - `wa_vote_ack` — `{accepted, targetAuthorId?, reason?, alreadyVoted?}`
  - `wa_vote_update` — `{votesIn, totalVoters}`
  - `wa_round_result` — `{posters, winnerAuthorIds, scores, outlawPoints, creatorVotePoints, totalVotes}`
  - `round_skipped` — `{reason}`
- Inputs (`game_input`): `wa_submit_character {characterName, characterDescription, portraitDesign}`, `wa_submit_poster {condition, bounty, reason}`, `wa_vote {targetAuthorId}`
- Timers are clock-skew safe: clients trust `serverTimestamp` only while it agrees with their own clock (`lib/countdown.ts`).

## TV Requirement

- `requiresTV`: false
- A TV is optional but recommended: it turns the reveal into a shared show (and phones collapse the reveal to a compact "Watch the TV" view). Without a TV, phones show every poster.

## Round Configuration

- `defaultRoundCount`: 3
- `minRounds`: 1
- `maxRounds`: 6
- `defaultTimeLimitSecs`: 110
- `supportsBracket`: false
- Players: 2–12

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`
- Five slides: invent an outlaw once, outlaws are re-dealt each round, fill in the poster (at least one line), anonymous 10 s reveal then vote, and both writer and inventor score.

## UI Flow

1. **Lobby / Join**
2. **Instructions**
3. **Countdown (3-2-1)**
4. **Outlaw creation** (round 1 only) — name, drawing, description
5. **Poster writing** — each player gets another player's outlaw
6. **Reveal wall** — numbered posters, 10 s each, no names
7. **Voting** — tap a numbered tile, vote from the sheet
8. **Round results** — winner, credits ("Outlaw by A · Poster by B"), points
9. **Scoreboard / Final results**

## State Machine

- **States:** `lobby`, `game_loading`, `instructions`, `countdown`, `in_round` (sub-phases: `character` (round 1) → `poster` → `reveal` → `voting` → `result`), `round_end`, `scoreboard`, `game_over`
- **Transitions:**
  - `countdown` → `in_round/character` — first round, or the pool has fewer than two outlaws
  - `countdown` → `in_round/poster` — later rounds (re-deal)
  - `in_round/character` → `in_round/poster` — everyone turned in or the window ends (fewer than two outlaws → round skipped)
  - `in_round/poster` → `in_round/reveal` — every author turned in or the window ends (no posters → round skipped)
  - `in_round/reveal` → `in_round/voting` — every poster has had its 10 s (a single poster wins without a vote)
  - `in_round/voting` → `in_round/result` — everyone voted or the window ends
  - `in_round/result` → `round_end` — after 15 s

## Data Structures

```json
{
  "Character": { "creatorId": "string", "name": "string", "description": "string", "portraitDesign": "string (icon design JSON)", "submittedAt": "number" },
  "Poster": {
    "authorId": "string",
    "characterCreatorId": "string",
    "characterName": "string",
    "characterDescription": "string",
    "portraitDesign": "string",
    "condition": "string",
    "bounty": "string (free-form)",
    "reason": "string",
    "submittedAt": "number",
    "number": "number (wall order)"
  },
  "PosterResult": "Poster + { voteCount: number, isWinner: boolean }"
}
```

## Assets

- Old-west parchment poster card (`components/WantedPosterCard.svelte`) and mini poster tile (`games/shared/WantedMiniPoster.svelte`)
- Rubber stamps (`games/shared/WantedStamp.svelte`)
- Wanted-wall backdrop on the TV (CSS)
- Sound effects synthesised with WebAudio (`games/shared/wantedAdFx.ts`): pin thunk, CAPTURED stamp, winner harmonica sting, vote/turn-in confirm

## Performance & Constraints

- Poster card stays legible on small phones; on the TV it is scaled to fit the stage (`WantedPosterFit`)
- The TV never scrolls: the vote grid sizes 2–12 mini posters to the screen; results cap the other posters with "+N more"
- Payloads are small: text plus the portrait drawing JSON (≤ 20 000 chars)

## Failure Modes & Recovery

- **Fewer than 2 active players** — round skipped
- **Fewer than 2 outlaws turned in** — round skipped; the next round runs creation again
- **No posters turned in** — round skipped
- **Only one poster** — it is revealed and wins without a vote
- **Blank portrait / blank poster** — the phone refuses a blank drawing; the server refuses a poster with no lines
- **Disconnect** — submissions, votes, the outlaw pool and the deal history follow the player's new session id; a permanent drop removes their outlaw from later rounds and stops the round waiting for them
- **Refresh mid-round** — the server replays the current sub-phase with the time left and the player's own status

## AI Integration Guide

- **Purpose:** Generate themed condition suggestions, backup outlaw reasons, or future flavour text packs for different western moods.
- **Input to model:**
```json
{
  "id": "registry-28-wanted-ad",
  "tone": "goofy western",
  "playerCount": 6,
  "targetName": "Dusty Sam",
  "existingReasons": ["stole every pie in town"]
}
```
- **Expected model output:**
```json
{
  "conditionSuggestions": [
    "Dead or Alive",
    "Bring In Gently",
    "Horse Optional"
  ],
  "reasonSuggestions": [
    "Keeps teaching the coyotes card tricks",
    "Held up the saloon with a rubber chicken"
  ]
}
```

### Example prompt skeleton
```
Generate fun western wanted-poster writing prompts: {"id":"registry-28-wanted-ad","tone":"goofy western","playerCount":6}
Return: {"conditionSuggestions":["..."],"reasonSuggestions":["...","..."]}
```

## Test Cases / Acceptance Criteria

- Outlaws are created once; later rounds re-deal the pool and open on poster writing.
- Nobody writes up their own outlaw; repeats are avoided while fresh outlaws remain.
- Poster submissions normalise condition, bounty and reason; an all-blank poster is rejected.
- Each poster is revealed for exactly 10 s, numbered in wall order; the ballot uses the same numbers.
- The vote lasts `clamp(25 s, 5 s × posters, 60 s)` (scaled `1.5×` by `relaxedTimers`).
- Players cannot vote for their own poster.
- Vote tally handles ties; winner bonus and inventor points are correct.
- Round skips cleanly with fewer than 2 players, fewer than 2 outlaws, or no posters.
- Tests: `server/tests/wanted-ad.test.ts`, `client/app/src/games/shared/wantedAd.test.ts`.

## Implementation Notes

- Server: `server/src/games/registry-28-wanted-ad/` (`index.ts`, `wantedAdLogic.ts`)
- Phone: `client/app/src/games/player/WantedAd.svelte`; TV: `client/app/src/games/viewer/WantedAdTV.svelte`
- Client helpers: `client/app/src/games/shared/wantedAd.ts`
