## Title

Medical Story

## ID

registry-43-medical-story

## One-line Summary

The room writes one patient's ER story together: pick the cast, then write and vote on the complaint, the diagnosis, the procedure and the doctor's brag, with each winner becoming part of the story.

## Long Description

A patient arrives by ambulance and the room votes on roles: patient, doctor and nurse. Everyone else is a bystander. Roles matter: the patient's vote counts double in the complaint, the nurse's in the diagnosis, and the doctor's in the catchphrase.

Then come four parts, each a writing window followed by an anonymous vote:

1. **Complaint**: what's wrong, plus where it hurts (a body part, required).
2. **Diagnosis**: a made-up medical term, plus up to three optional "tests you ran".
3. **Procedure**: an emergency procedure, plus a preset move (required).
4. **Catchphrase**: the doctor's brag, "That's why they call me ___." (open-ended).

Each part's winning entry becomes canon. The phones show "The story so far" above every prompt, and the TV keeps the patient's chart in a sidebar. The prompts use the cast's names and build on the earlier winners (for example "How does Dr Blair treat “Acute Wobble Syndrome”?"). The recap reads the four winners back as one continuous story.

## Target Platforms

- Primary: mobile iOS/Android
- Secondary: web

## Core Mechanics

- Role assignment by player vote. Ties, and roles nobody voted for, are broken with the seeded RNG. The practice round draws roles at random without a vote.
- Each role has a double vote in one phase (`getPhaseVoteWeight`). Bystanders vote normally.
- Four sequential writing phases per round. The practice round plays the complaint only, and its points don't count.
- Voting is anonymous: entries appear in a seeded shuffle with no author names, and authors are revealed with the result. Players can't vote for their own entry. A vote can be changed until voting closes.
- Scoring per phase: the winner scores 100, and every entry tied for first scores the full 100. With 4+ players, the runner-up (or every entry tied for second) scores 25. Points are banked at the end of the round.
- No votes at all: nobody scores, and the story takes a seeded pick from the entries (`canon`) so it stays continuous. The pick is labelled "random pick" in the recap.

## Player Interactions

- Controls (touch):
  - Role vote: tap one player per role, then "Lock in roles".
  - Writing: type an entry (60 characters max). For the complaint, tap where it hurts on the 3D body; a list of parts is the fallback. For the diagnosis, add optional tests; for the procedure, pick a move. Then press Submit.
  - Voting: tap an entry to select it, then press Vote. Pressing again on a different entry changes the vote.
- Feedback:
  - Live progress: "3 of 5 in" on phones, and avatar chips with check marks on the TV.
  - Role card: "You're the nurse", with your double-vote phase. While writing and voting, a role chip and "Your vote ×2 this phase" when it applies.
  - Phase result: a heartbeat drumroll, then the winning card flips over with confetti and "+100", and the line it adds to the chart. The top 3 are shown with vote bars.
  - The recap stamps in the story one line at a time.
  - Haptics on phones; light sound effects on the TV (siren, heartbeat, reveal).

## Required Inputs / Sensors

- `touch`

## Outputs / Network

Every phase message carries `roles` (playerId → role), `history` (revealed phases: `{phase, winner, canon}`) and `phases` (this round's phase list). Timed messages carry `durationMs` and `serverTimestamp`; clients count down with the skew-safe helper (`lib/countdown.ts`).

Server → clients:

| Message | Payload |
|---|---|
| `ms_intro` | `practice` |
| `ms_role_phase` | `playerList` |
| `ms_role_vote_ack` | `accepted`, `reason?`, `playerList?` (sent to the voter; a rejection says why) |
| `ms_roles_assigned` | `practice` |
| `ms_phase_preview` | `phase` |
| `ms_submission_phase` | `phase`, `bodyParts?`, `actions?`, `tests?`, `promptExamples?` |
| `ms_submit_ack` | `accepted`, `reason?` |
| `ms_voting_phase` | `phase`, `submissions` (shuffled, no names) |
| `ms_vote_ack` | `targetPlayerId`, `reason?`, `removedId?` (a rejection keeps the current vote) |
| `ms_entry_removed` | `phase`, `stage` (`vote` or `pending`), `removedId`, `removedIds` (every id the writer had this round), `entryCount`, `submissions?` (the remaining ballot, during the vote). Sent to everyone when a writer leaves for good while their entry is on screen |
| `ms_progress` | `stage` (`role`, `submit` or `vote`), `doneIds`, `expectedIds` |
| `ms_results_pending` | `phase`, `entryCount` (never the winner) |
| `ms_phase_result` | `phase`, `results`, `phaseWinner`, `phaseWinners`, `canon`, `points`, `roundScores` |
| `ms_round_recap` | `phaseWinners`, `scores`, `recapTimeline`, `stepMs` |
| `round_skipped` | `reason` |

Players → server (`game_input`):

- `{ action: "ms_role_vote", patient, doctor, nurse }`
- `{ action: "ms_submit", text, bodyPart?, actionName?, tests? }`
- `{ action: "ms_vote", targetPlayerId }`

A phone or TV that refreshes mid-round gets the current phase re-sent, plus progress and the player's own acks.

## TV Requirement

- `requiresTV`: false. Without a TV, the phones carry the whole game, including the story so far, phase reveals, and the recap.
- The TV adds the shared moments: the ambulance intro, the cast reveal, the story sidebar, who's in, the drumroll and winner flip, the recap and the leaderboard. It is display-only. When a TV is connected (`viewScreenConnected`), phones collapse passive beats (intro, drumroll, full reveal/recap) to compact "Eyes on the TV" views.

## Round Configuration

- `defaultRoundCount`: 3
- `minRounds`: 1
- `maxRounds`: 6
- `minPlayers`: 3, `maxPlayers`: 12. A round with fewer than 3 connected players is skipped, and "Round skipped" is held for 4 s.
- `supportsBracket`: false
- `defaultTimeLimitSecs`: 65 (scaled `1.5×` with `relaxedTimers`). The lobby time limit sets the writing window.
- Lobby estimate: about 15 minutes.

## Timing

Role vote, writing, and voting windows are multiplied by `1.5×` when the lobby's `relaxedTimers` option is enabled.

| Beat | Length |
|---|---|
| Ambulance intro | 3 s |
| Role vote | 35 s (`1.5×` with `relaxedTimers`), ends early when everyone has voted |
| Roles reveal | 5 s |
| Phase preview (think time, prompt shown) | 5 s |
| Writing | the lobby time limit, clamped to 20–120 s (default 65 s; `1.5×` with `relaxedTimers`); ends early when everyone is in |
| Voting | `clamp(30, 15 + entries × 4, 65)` s (`1.5×` with `relaxedTimers`); ends early when everyone has voted |
| Drumroll | 3 s |
| Phase result | 7 s |
| Recap | 12 s (a line every 2 s) |

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`. Five slides: the story, the cast and their double votes, the four parts, blind voting, and canon plus scoring.

## UI Flow

1. Lobby, then instructions.
2. Intro: the ambulance arrives ("Patient incoming!").
3. Role vote. In the practice round, roles are drawn at random.
4. Roles: the phone shows your own role card first; the TV flips in the three cast cards.
5. For each phase (the complaint only in practice):
   1. Preview.
   2. Writing.
   3. Voting.
   4. Drumroll.
   5. Result.
6. Recap: the whole story on the patient's chart, then round end.
7. The final scoreboard after all rounds.

## Data Structures

- Round (server, in memory): `roles: Map<playerId, Role>`, `roleVotes`, `submissions: Map<playerId, {playerId, text, bodyPart?, action?, tests?}>`, `phaseVotes: Map<voterId, targetId>`, `history: {phase, winner, canon}[]`.
- Role: `"patient" | "doctor" | "nurse" | "bystander"`.
- Scores: `pendingScores` are shown as this round's points and banked into `player.score` at round end.

## Assets

- Ambulance arrival (SVG, `games/shared/MedicalStoryAmbulance.svelte`).
- 3D body for the complaint (`components/MedicalStoryBodyModel.svelte`). Tap selects; a sideways drag turns it; vertical scroll passes through. There is a turn-around button and a list fallback.
- Role and phase icons from `lib/icons.ts`, with emoji fallbacks until the requested icons land.
- Heartbeat drumroll and patient-chart recap (`games/shared/`).

## Performance & Constraints

- 60 fps UI target. The body model stops auto-rotation while interactive and under reduced motion.
- Entries are capped at 60 characters. Diagnosis tests: at most 3.
- Text submissions only; low bandwidth.

## Failure Modes & Recovery

- A player who leaves mid-phase is no longer waited for. Their entry, their role and any votes for them are dropped. A departed winner scores nothing, but their line stays in the story.
- "Leaves" means gone for good: they pressed Leave, or the 30 s reconnect grace ran out. A refresh, a locked screen or a network blip within the grace changes nothing: the entry stays on every ballot (under the player's new session id) and every vote for it stands.
- A writer who leaves for good during the vote: the server sends `ms_entry_removed` to every phone and the TV at once. The TV's card shrinks, tips, greys out and drops off the grid while the others slide into its place, and the vote subtitle reads "An entry was withdrawn: its writer left" for a few seconds. Phones drop the card at once (a short slide-out) with the same note. The cached ballot loses it, so a phone or TV that resyncs never sees it.
- Anyone who had voted for it gets `ms_vote_ack` with `removedId` and "The entry you voted for was withdrawn: its writer left. Vote again." and counts as not voted until they vote again. Someone who had only selected it is told to pick another. Role voters whose pick left get the fresh player list. Every vote gets an answer, and a rejection carries a reason.
- During the drumroll, a withdrawn entry leaves the tally and the TV's face-down fan loses a card (votes for it are void; voting has closed).
- A withdrawn entry never returns: the room can't re-admit a dropped player mid-game (a fresh join is refused until the lobby), and the server keeps nothing to restore.
- No entries in a phase: the vote is skipped and the story notes it.
- Everyone tied for first: each tied entry scores the full 100.
- Refresh mid-round: the phase, progress and the player's own acks are re-sent. Reconnects keep authorship, votes and canon.

## Test Cases / Acceptance Criteria

Server unit tests are in `server/tests/medical-story.test.ts`; the client story helpers are tested in `client/app/src/games/shared/medicalStory.test.ts`.

- Role voting assigns exactly one patient, doctor and nurse, with seeded tie-breaks.
- Role votes are acknowledged, or rejected with a reason.
- Double votes apply in the right phase.
- Every phase message carries the roles, the history and the phase list. The history canon falls back to a seeded pick when nobody votes.
- The drumroll never leaks the winner, and the tally runs after it.
- Voting submissions are shuffled with the seeded RNG and carry no names.
- Votes can be changed while voting is open.
- The writing and voting windows follow the lobby time limit, and windows end early when everyone is in.
- Progress is broadcast for role, submit and vote, and re-sent on resync.
- The practice round plays the complaint only.
- A writer who leaves for good mid-vote is withdrawn from every ballot (`ms_entry_removed`, every id they had), the resync ballot loses it, and their voters are asked to vote again. A writer who reconnects inside the grace keeps their entry and its votes; a withdrawn entry never comes back.
- A skipped round holds its message.
