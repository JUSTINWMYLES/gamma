## Title

Odd One Out

## ID

registry-20-odd-one-out

## One-line Summary

Subtle odd-one-out social deduction: everyone gets a secret micro-action, the odd one(s) get a slightly different one; watch each other and vote on who is different.

## Long Description

The game starts and every player looks at their phone. Each phone shows the same face-down card; holding it flips it over to show the player's role (`Normal` or `Odd one out`) and their secret action. Every player then taps `Got it!` (the round moves on after 20 s regardless, scaled `1.5×` by `relaxedTimers`).

Everyone gets an action from the same family. The normal players all share one action and the odd player(s) get a related but different one, so the deduction is "who did something slightly different". Example pairs (the server picks one per round, never repeating until all are used — see `PROMPT_PAIRS` in `server/src/games/registry-20-odd-one-out/index.ts`):

- Touch your nose / Touch your ear
- Tap your knee twice / Tap your knee 3 times
- Give someone a thumbs-up / Give someone a peace sign
- Cough softly / Clear your throat
- Touch your nose, right hand / Touch your nose, left hand

Prompts are chosen to be visible or audible across a room and safe seated (no standing, no touching anyone else). Both texts of a pair are kept about the same length because every phone uses the same card.

The round runs three 10-second observation windows with a 3 s pause between them. In each window every player does their action once and taps `I did it` (self-report). Every phone looks the same throughout — same card (hold to peek), same `I did it` button, same vote list — so glancing at a neighbour's phone gives nothing away.

**Replay of the last window.** There is no video capture; the replay is the window's self-report timeline. When a window ends, the server sends when each player tapped `I did it` in it (`window_replay`; never live, only once the window is over). In the pause the TV replays it: a playhead sweeps the window in 2 s and each face in the line-up lights up, with its time ("3.2 s"), at the moment that player tapped. Players who never tapped show "no tap". The point is recall: "Sam tapped at 3 s — what did I see Sam do then?" It also makes the self-report public, so a player who claims a window without visibly doing anything can be called out. The last-chance vote loops every finished window the same way (5 s per window). On the phone, `Replay window n` opens a sheet that plays the same timeline as a list in tap order, with a tab per finished window. It works without a TV too. A new window closes the sheet so eyes go back up.

Voting opens when window 1 ends (so nobody can bank a blind guess) and stays open until a final 30 s "last chance" window (scaled `1.5×` by `relaxedTimers`). Everyone votes, including the odd player(s), whose vote is a decoy so a phone that never votes isn't a tell. The live vote count on the TV and phones is anonymous and counts every player. Once every player has voted (or passed) the round skips to the reveal at the next window boundary.

**Pass / Skip (penalized).** The vote list ends with `Not sure? Pass`. A pass locks your ballot without accusing anyone and costs 20 points. Not voting at all counts as a pass ("auto-skip") and costs the same, so idling is never cheaper than pressing Pass. A pass is an abstention: the odd ones are judged only by the normal players who accused someone. A wrong vote counts as a voter fooled; a pass doesn't. So when you can't tell, passing costs you 20 but hands the odd one nothing. Passes count as "in" on the anonymous vote count, and the odd ones see the same option (it costs them the same), so a pass is no tell.

The TV reveal shows everyone's accusation count, unmasks the odd one(s), draws who-accused-whom arcs (correct, wrong, and decoy votes), each player's round points and their accuracy so far this game, and both actions.

Scoring (both roles top out at 180 points with three windows; the floor is -20):

- Everyone: +10 for each window they confirm doing their action.
- Normal player who votes for an odd one: +100, plus a speed bonus by rank among the correct voters: +50 / +30 / +15. A wrong vote: 0.
- Odd player: up to +150 for surviving, scaled by the share of accusing normal players who did not accuse them (nobody accused anyone = full share) and by the share of windows they confirmed doing their odd action. An odd player who does nothing earns nothing, whatever the votes.
- Anyone who passes, or never votes while the vote is still waiting on them: -20. A player who dropped out past the wait tolerance isn't charged.

Why Pass can't bring back the do-nothing odd one: survival is multiplied by windows done, so an odd one who never acts scores 0 survival even when every voter passes, and -20 for their own pass or missing vote. For a normal player a pass (-20) is always worse for their own score than any vote (0 or more); its only use is to deny the odd ones the points a wrong guess would give them. Tests: `server/tests/odd-one-out.test.ts` ("do-nothing stays dominated with Pass", "Pass costs PASS_PENALTY…", "a pass abstains…").

Rounds need at least 3 active players; with fewer the round is skipped (with 2, the only voter would always win).

## Target Platforms

- Primary: mobile (modern iOS/Android browsers)
- Secondary: web (desktop) for testing and TV display

## Core Mechanics

- Hidden-role assignment (1 odd player for 3–5 players, 2 for 6–8, 3 for 9–12), seeded RNG
- Paired micro-action prompts sent privately to every player (normal vs odd, same family)
- Three 10 s observation windows; each player self-reports doing their action once per window
- A replay of each finished window's self-report timeline (TV in the pause and the last chance; phone on demand)
- In-person visual observation + phone-based voting (opens after window 1; odd players vote as a decoy); optional Pass (-20, an abstention)
- Scoring: correct votes + rank speed bonus; odd survival scaled by voters fooled and windows done; +10 per window done; -20 per pass or missing vote; multiple rounds

## Player Interactions

- Controls: hold-to-peek secret card, `Got it!`, `I did it` (per window), vote list + `Not sure? Pass` + `Lock in`, `Replay window n` (phone sheet with per-window tabs, `Play again`)
- Feedback: per-window timer with a draining bar and window pips (phone and TV), a short buzz on every phone at each window start, the TV replay of each finished window, anonymous live vote count (passes count as in), personal outcome card on the phone (caught / fooled / passed / no vote / survived / busted) with a signed points breakdown

## Required Inputs / Sensors

- `touch` for UI interactions

## Outputs / Network

- Messages (Colyseus, server → client):
	- `round_setup` (broadcast): `{ players: {id,name}[], totalWindows, windowDurationMs, votingOpensAfterWindow, passPenalty }`
	- `assign_prompt` (private): `{ role: "odd"|"normal", prompt, windowCount, windowDurationMs, acknowledged }`
	- `phase_info`: `{ subPhase: "prompt_acknowledge" }`
	- `window_start`: `{ windowNumber, totalWindows, durationMs, totalMs, serverTimestamp, votingOpen }`
	- `window_pause`: `{ nextWindowIn, totalMs, serverTimestamp, windowNumber }`
	- `voting_open`: `{ serverTimestamp, playerIds, voterCount }` (when window 1 ends)
	- `voting_final`: `{ durationMs, totalMs, serverTimestamp, playerIds }`
	- `vote_confirmed` (private): `{ suspectId }`, or `{ suspectId: null, passed: true }` for a pass
	- `action_confirmed` (private): `{ window, done: number[] }`
	- `window_replay` (broadcast, when a window ends; re-sent if a late tap lands in the pause after it): `{ window, durationMs, marks: {id, atMs}[] (tap order, ms from the window's start; over durationMs = tapped after the bell), noReport: string[] }`
	- `vote_count_update`: `{ votesIn, totalVoters }` (every player counts; passes count as in)
	- `round_result`: `{ oddPlayerIds, votes, passes, scores, promptPair, players, outcomes, windowsPlayed, normalVoterCount (normal players who accused someone), accuracy }`
	- `round_skipped`: `{ reason }`
- Messages (client → server, `game_input`): `acknowledge_prompt`, `did_action {window}`, `vote {suspectId}`, `pass` (one ballot each: a vote or a pass)
- Refreshed phones and late TVs are resynced with `sendRoundStateSync` (role, sub-phase, true remaining time, the replay of every finished window, own vote or pass and confirmed windows)

## UI Flow

1. Lobby: players join and set display names (same-room play, 3–12 players)
2. Instructions: rules slides, `Got it`
3. Round start: everyone holds their secret card to peek, then taps `Got it!` (20 s timeout, scaled by `relaxedTimers`)
4. Observation windows: three 10 s windows — do the action once, tap `I did it`, watch everyone; voting (or passing) opens after window 1
5. Pauses (3 s): the TV replays the window that just ended; phones can open `Replay window n` at any time after it
6. Last chance: a 30 s vote (scaled by `relaxedTimers`) if anyone hasn't voted; the TV loops the replays
7. Results (8 s): TV unmasks the odd one(s), shows accusation arcs, signed points (a pass shows its icon and -20) and accuracy; phones show a personal outcome card (or streamlined view when TV is connected)

## State Machine

- Room phases: `instructions` -> `countdown` -> `in_round` -> `round_end` (repeat per round) -> `scoreboard` -> `game_over`
- `in_round` sub-phases (server `subPhase`): `prompt` -> `observing` (window 1, voting locked) -> `paused` (replay of the window) -> `observing` (windows 2–3, voting open) -> `voting_final` (only if ballots are missing; replays loop) -> `results`; or `skipped` with fewer than 3 players

Transitions: allAcknowledged or 20 s, windowExpired, allVotesIn (checked at window boundaries and during the final vote), 30 s final-vote timeout (both scaled `1.5×` by `relaxedTimers`)

## Data Structures

- RoundData (server, not in schema): `oddPlayerIds: Set`, `votes: Map<voter, suspect>`, `voteTimestamps`, `passes: Set`, `actionsDone: Map<player, Set<window>>`, `windowStartedAt: Map<window, epoch ms>`, `actionAt: Map<player, Map<window, ms after start>>` (first tap per window, for the replay), `votingOpen`, `promptPairIndex`, `voteTargets: {id,name}[]`, `windowsPlayed`, `departed: Set`, `votingClosed`, `results` (frozen at the reveal)
- PlayerOutcome (in `round_result`): `{ role, votedFor, passed, passPoints, correct, windowsDone, actionPoints, votePoints, speedPoints, speedRank, spottedBy, survivePoints, total }`
- Per-game accuracy: `{ correct, rounds }` per player for rounds played as a normal player (practice rounds don't count)

## Assets

- Minimal SVG avatars, simple timer and vote UI components, TV scoreboard layout, privacy/help modal

## Performance & Constraints

- Keep network messages small; only exchange role assignments and votes
- Timer resolution should be accurate to ~100ms for fairness
- UI should remain responsive on low-end phones; avoid heavy animation

## Failure Modes & Recovery

- Late/missing votes: a 30 s last-chance window (scaled by `relaxedTimers`); then a missing vote counts as a pass ("auto-skip"): -20 for anyone the vote was still waiting on, and an abstention for the odd ones' survival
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
- Voting: locked during window 1; odd players' decoy votes are accepted; the count covers every player; no self-votes or double votes; one ballot each (a vote or a pass); late votes after the reveal are ignored
- Pass: -20, never better for the passer than a wrong vote; a missing vote costs the same; a pass doesn't count toward the odd ones' survival; with every normal passing, an odd one who did nothing still ends at -20
- Replay: each window's tap timeline is broadcast only after the window ends, carries no roles, picks up late taps from the pause, and is re-sent on resync; leavers drop out of it
- Scoring: rank speed bonus; odd survival scaled by fooled share (of accusers) and windows done; equal 180-point ceilings
- Resilience: a refresh keeps role, vote or pass, confirmed windows and the replays; a player who leaves stops counting as a voter, their own vote goes and votes against them stand; rounds with fewer than 3 players are skipped
- Tests: `server/tests/odd-one-out.test.ts`, `client/app/src/games/shared/oddOneOut.test.ts`

## Implementation Tasks

1. Server: add `OddOneOutGame` plugin implementing Game interface (assign roles, manage windows, collect votes, score)
2. Server: implement Colyseus message handlers for `join`, `ready`, `assign_prompt`, `vote`, periodic `state_snapshot`
3. Client (Phone): join UI, ready flow, prompt display (private), countdown timer, vote UI
4. Client (TV): lobby display, round timer, live vote counts (anonymous), final scoreboard
5. Tests: unit tests for role assignment and scoring; E2E tests simulating multiple clients and voting flows
6. Docs: add README and developer notes describing prompt design, privacy choices, and how to add new prompts
