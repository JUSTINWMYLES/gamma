## Title

Odd One Out

## ID

registry-20-odd-one-out

## One-line Summary

Subtle odd-one-out social deduction: everyone gets a secret micro-action, the odd one(s) get a slightly different one; watch each other and vote on who is different.

## Long Description

The game starts and every player looks at their phone. Each phone shows the same face-down card; holding it flips it over to show the player's role (`Normal` or `Odd one out`) and their secret action. Every player then taps `Got it!` (the round moves on after 15 s regardless).

Everyone gets an action from the same family. The normal players all share one action and the odd player(s) get a related but different one, so the deduction is "who did something slightly different". Example pairs (the server picks one per round, never repeating until all are used — see `PROMPT_PAIRS` in `server/src/games/registry-20-odd-one-out/index.ts`):

- Touch your nose / Touch your ear
- Tap your knee twice / Tap your knee 3 times
- Give someone a thumbs-up / Give someone a peace sign
- Cough softly / Clear your throat
- Touch your nose, right hand / Touch your nose, left hand

Prompts are chosen to be visible or audible across a room and safe seated (no standing, no touching anyone else). Both texts of a pair are kept about the same length because every phone uses the same card.

The round runs three 10-second observation windows with a 2 s pause between them. In each window every player does their action once and taps `I did it` (self-report). Every phone looks the same throughout — same card (hold to peek), same `I did it` button, same vote list — so glancing at a neighbour's phone gives nothing away.

Voting opens when window 1 ends (so nobody can bank a blind guess) and stays open until a final 20 s "last chance" window. Everyone votes, including the odd player(s), whose vote is a decoy so a phone that never votes isn't a tell. The live vote count on the TV and phones is anonymous and counts every player. Once every player has voted the round skips to the reveal at the next window boundary.

The TV reveal shows everyone's accusation count, unmasks the odd one(s), draws who-accused-whom arcs (correct, wrong, and decoy votes), each player's round points and their accuracy so far this game, and both actions.

Scoring (both roles top out at 180 points with three windows):

- Everyone: +10 for each window they confirm doing their action.
- Normal player who votes for an odd one: +100, plus a speed bonus by rank among the correct voters: +50 / +30 / +15.
- Odd player: up to +150 for surviving, scaled by the share of normal players who did not accuse them and by the share of windows they confirmed doing their odd action (an odd player who does nothing earns nothing).

Rounds need at least 3 active players; with fewer the round is skipped (with 2, the only voter would always win).

## Target Platforms

- Primary: mobile (modern iOS/Android browsers)
- Secondary: web (desktop) for testing and TV display

## Core Mechanics

- Hidden-role assignment (1 odd player for 3–5 players, 2 for 6–8, 3 for 9–12), seeded RNG
- Paired micro-action prompts sent privately to every player (normal vs odd, same family)
- Three 10 s observation windows; each player self-reports doing their action once per window
- In-person visual observation + phone-based voting (opens after window 1; odd players vote as a decoy)
- Scoring: correct votes + rank speed bonus; odd survival scaled by players fooled and windows done; +10 per window done; multiple rounds

## Player Interactions

- Controls: hold-to-peek secret card, `Got it!`, `I did it` (per window), vote list + `Lock in`
- Feedback: per-window timer with a draining bar and window pips (phone and TV), a short buzz on every phone at each window start, anonymous live vote count, personal outcome card on the phone (caught / fooled / survived / busted) with a points breakdown
- Not implemented: `Pass`/`Skip`, replays of the last window

## Required Inputs / Sensors

- `touch` for UI interactions

## Outputs / Network

- Messages (Colyseus, server → client):
	- `round_setup` (broadcast): `{ players: {id,name}[], totalWindows, windowDurationMs, votingOpensAfterWindow }`
	- `assign_prompt` (private): `{ role: "odd"|"normal", prompt, windowCount, windowDurationMs, acknowledged }`
	- `phase_info`: `{ subPhase: "prompt_acknowledge" }`
	- `window_start`: `{ windowNumber, totalWindows, durationMs, totalMs, serverTimestamp, votingOpen }`
	- `window_pause`: `{ nextWindowIn, totalMs, serverTimestamp, windowNumber }`
	- `voting_open`: `{ serverTimestamp, playerIds, voterCount }` (when window 1 ends)
	- `voting_final`: `{ durationMs, totalMs, serverTimestamp, playerIds }`
	- `vote_confirmed` / `action_confirmed` (private): `{ suspectId }` / `{ window, done: number[] }`
	- `vote_count_update`: `{ votesIn, totalVoters }` (every player counts)
	- `round_result`: `{ oddPlayerIds, votes, scores, promptPair, players, outcomes, windowsPlayed, normalVoterCount, accuracy }`
	- `round_skipped`: `{ reason }`
- Messages (client → server, `game_input`): `acknowledge_prompt`, `did_action {window}`, `vote {suspectId}`
- Refreshed phones and late TVs are resynced with `sendRoundStateSync` (role, sub-phase, true remaining time, own vote and confirmed windows)

## UI Flow

1. Lobby: players join and set display names (same-room play, 3–12 players)
2. Instructions: rules slides, `Got it`
3. Round start: everyone holds their secret card to peek, then taps `Got it!`
4. Observation windows: three 10 s windows — do the action once, tap `I did it`, watch everyone; voting opens after window 1
5. Last chance: a 20 s vote if anyone hasn't voted
6. Results (8 s): TV unmasks the odd one(s), shows accusation arcs, points and accuracy; phones show a personal outcome card

## State Machine

- Room phases: `instructions` -> `countdown` -> `in_round` -> `round_end` (repeat per round) -> `scoreboard` -> `game_over`
- `in_round` sub-phases (server `subPhase`): `prompt` -> `observing` (window 1, voting locked) -> `paused` -> `observing` (windows 2–3, voting open) -> `voting_final` (only if votes are missing) -> `results`; or `skipped` with fewer than 3 players

Transitions: allAcknowledged or 15 s, windowExpired, allVotesIn (checked at window boundaries and during the final vote), 20 s final-vote timeout

## Data Structures

- RoundData (server, not in schema): `oddPlayerIds: Set`, `votes: Map<voter, suspect>`, `voteTimestamps`, `actionsDone: Map<player, Set<window>>`, `votingOpen`, `promptPairIndex`, `voteTargets: {id,name}[]`, `windowsPlayed`, `departed: Set`, `votingClosed`, `results` (frozen at the reveal)
- PlayerOutcome (in `round_result`): `{ role, votedFor, correct, windowsDone, actionPoints, votePoints, speedPoints, speedRank, spottedBy, survivePoints, total }`
- Per-game accuracy: `{ correct, rounds }` per player for rounds played as a normal player (practice rounds don't count)

## Assets

- Minimal SVG avatars, simple timer and vote UI components, TV scoreboard layout, privacy/help modal

## Performance & Constraints

- Keep network messages small; only exchange role assignments and votes
- Timer resolution should be accurate to ~100ms for fairness
- UI should remain responsive on low-end phones; avoid heavy animation

## Failure Modes & Recovery

- Late/missing votes: a 20 s last-chance window; a normal player who never votes scores no vote points and counts as fooled for the odd player's survival
- Player disconnects mid-round: they stop blocking waits after the wait tolerance; if their slot is removed their own vote goes, but their role and the votes against them stand (a correct accusation of an odd player who left still scores)
- Misreports (claiming actions not done): `I did it` is self-report; careful prompt design (visible/audible actions) lets the room call it out. Survival points scale with confirmed windows, so an odd player who skips their action earns nothing

## AI Integration Guide

- Purpose: generate diverse, subtle prompts, balance prompt difficulty, and analyze historical voting patterns to adjust difficulty
- Input to model (example):
```
{
	"players": 6,
	"difficulty": "medium",
	"forbidden_actions": ["camera","audio"],
	"windowMs": 10000
}
```
- Expected model output (example):
```
[
	{"id":"p1","text":"glance_down_short","verification":"visual","notes":"briefly look at lap <2s"},
	{"id":"p2","text":"rub_left_wrist","verification":"visual","notes":"subtle rub inside left wrist once"}
]
```

## Test Cases / Acceptance Criteria

- Role assignment: 1–3 odd players by room size, seeded per game and round (practice and Play Again differ)
- Prompt delivery: every player gets a non-empty action; normals share one, odd players get the pair's other one
- Voting: locked during window 1; odd players' decoy votes are accepted; the count covers every player; no self-votes or double votes; late votes after the reveal are ignored
- Scoring: rank speed bonus; odd survival scaled by fooled share and windows done; equal 180-point ceilings
- Resilience: a refresh keeps role, vote and confirmed windows; a player who leaves stops counting as a voter, their own vote goes and votes against them stand; rounds with fewer than 3 players are skipped
- Tests: `server/tests/odd-one-out.test.ts`, `client/app/src/games/shared/oddOneOut.test.ts`

## Implementation Tasks

1. Server: add `OddOneOutGame` plugin implementing Game interface (assign roles, manage windows, collect votes, score)
2. Server: implement Colyseus message handlers for `join`, `ready`, `assign_prompt`, `vote`, periodic `state_snapshot`
3. Client (Phone): join UI, ready flow, prompt display (private), countdown timer, vote UI
4. Client (TV): lobby display, round timer, live vote counts (anonymous), final scoreboard
5. Tests: unit tests for role assignment and scoring; E2E tests simulating multiple clients and voting flows
6. Docs: add README and developer notes describing prompt design, privacy choices, and how to add new prompts
