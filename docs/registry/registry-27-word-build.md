# Word Build

---

## Title

Word Build

## ID

`registry-27-word-build`

## One-line Summary

Teams race to physically arrange their phones — each showing letter fragments — into the correct order to spell a hidden word.

## Long Description

Word Build is a same-room team game for 6–16 players split into 2 teams (teams are reshuffled every round). At the start of each round the system selects a target word (5–10 letters) and divides its consecutive letters across each team's phones so that every device displays 1 or 2 letters. A phone shows its letters, its team and teammates, and how many pieces the word has ("One of 4 pieces") — never where its piece goes, so working out the order is the puzzle. Players physically move and arrange their phones to reconstruct the word. Each player may only move their own device.

One randomly chosen phone per team holds the big "Done" button, and any teammate can also tap "We got it", so a quiet holder can't strand the team. Locking in records the team's completion time; the other team keeps playing until it locks in too or the build timer (the lobby "Time limit", 60 s by default) runs out. Then the word is revealed letter by letter and each team that locked in is judged by the **other** team: its phones ask "Did Team A spell it?" and anyone on the judging team taps Correct or Wrong after walking over to look. If the other team has nobody connected, the team confirms itself and the TV shows its claim ("Team A says CORRECT"). A claim nobody rules on within 15 s stands. The first team with a correct word scores 100 points per player; a correct second team scores 50.

## Target Platforms

- Primary: mobile (iOS / Android)
- Secondary: web

## Core Mechanics

- Word selection from a curated dictionary (5–10 letters; 112 words, sized so every player count has at least 11 words — 10 rounds plus practice — in its range)
- Letter-fragment distribution across team devices (1 or 2 consecutive letters per phone, adjusted for team size); phones never learn their position
- Physical phone arrangement in the real world
- Timed competition between two teams (build time = the lobby "Time limit", default 60 s)
- "Done" button on one randomly selected phone per team; any teammate can lock in too
- Post-round word reveal, then cross-judging: each team that locked in is judged by the other team

## Player Interactions

- Controls: touch only (tap "Done" / "We got it", tap Correct / Wrong when judging the other team)
- Physical: players physically reposition their own phones to form the word
- Feedback: visual countdown timer, full-screen letter tile, haptic buzz on "Done" press and on lock-in, a "LOCKED" stamp, a "they locked in — hurry!" banner with a timer shake, verdict stamps, and win / lose animations and haptics

## Required Inputs / Sensors

- `touch`

## Outputs / Network

- Local display: letter fragment, team and teammates, countdown timer, "Done" button, judging card, round result
- Network messages (server → clients):
  - `wb_round_setup` (each phone) — `{serverTimestamp, practice, teams[], myTeamId, myFragment, teamSize, hasDoneButton, roundDurationMs, remainingMs}`. No fragment position: the server keeps it.
  - `wb_round_go` (broadcast; TVs, and phones that sit a round out) — `{serverTimestamp, practice, roundDurationMs, remainingMs, teams[]}`
  - `wb_teams_update` (after a drop) — `{teams[], teamId, droppedName, lettersMoved}`
  - `wb_team_done` — `{teamId, timestamp, elapsedMs, byName}`
  - `wb_round_reveal` — `{correctWord, validWords[]}`
  - `wb_judging` — `{claims[], remainingMs, totalMs}`; a claim is `{teamId, judgeTeamId, selfJudge, elapsedMs, doneByName, judgeHolderName, verdict, source, byName}`
  - `wb_verdict` — one claim, once it is ruled on
  - `wb_round_result` — `{teamResults[], winnerTeamId, scores, correctWord, validWords[], practice}`
  - each team in `teams[]` is `{teamId, playerIds[], playerNames[], doneHolderId}`
- Network messages (phone → server, `game_input`):
  - `{action: "wb_done"}` — any member of a team
  - `{action: "wb_confirm", correct: boolean, teamId?}` — a member of the judging team

## TV Requirement

- `requiresTV`: false
- A TV/secondary display is optional. When connected, it shows a draining timer bar and one lane per team with a blank tile per phone (count only, never letters) that flips face-up when the team locks in; then the word flipping in letter by letter, each claim and its verdict; then the round winner, +100 / +50 chips and confetti. The game is fully playable on phones alone: phones list teammates and who holds Done, and run the judging.

## Round Configuration

- `defaultRoundCount`: 3
- `minRounds`: 1
- `maxRounds`: 10
- `supportsBracket`: false
- `defaultTimeLimitSecs`: 60 — the lobby "Time limit" (10–300 s) sets the build stage. Judging (15 s) and the in-game result (5 s) are fixed.

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`
- Instructions explain that each phone shows part of a word (but not where it goes), players arrange phones in order touching only their own, one phone holds Done but anyone can tap "We got it", the other team judges the word, and the scoring (100 / 50).

## UI Flow

1. **Lobby / Join** — Players join (6–16 players). Teams are drawn at the start of every round.
2. **Instructions** — Broadcast rules to all players; each taps "Got it".
3. **Countdown (3-2-1)** — Phones display the countdown simultaneously.
4. **In-play** — Each phone is one big letter tile, with its team, "One of N pieces", the teammates and who holds Done. The holder has a big "Done — we got it!" button; everyone else has a smaller "We got it".
5. **Team lock-in** — Any teammate presses it; completion time recorded and a "LOCKED" stamp lands on the team's phones. The other team sees "Team A locked in — hurry!" and keeps playing until it locks in too or time expires.
6. **Word reveal** — All phones (and the TV) flip the word in letter by letter.
7. **Judging** — Each team that locked in is judged by the other team ("Did Team A spell it?" → Correct / Wrong). With nobody connected on the other team, the team confirms itself and the TV shows that claim. No answer within 15 s: the claim stands.
8. **Result** — Winner headline, points per team (practice: "no points"), then the shared round-end and scoreboard screens.

## State Machine

- **Room phases:** `lobby`, `instructions`, `countdown`, `in_round`, `round_end`, `scoreboard`, `game_over`
- **Stages inside `in_round`:** `build` → `confirm` (reveal + judging) → `results`
- **Transitions:**
  - `lobby` → `instructions` — host starts game (6–16 players)
  - `instructions` → `countdown` — all players tap "Got it"
  - `countdown` → `in_round` (`build`) — countdown reaches 0; teams drawn, letters dealt
  - `build` → `confirm` — every team that still has players has locked in, or the build timer expires
  - `confirm` → `results` — every claim has a verdict, or 15 s pass (unanswered claims stand); immediate if nobody locked in
  - `results` → `round_end` — after 5 s
  - `round_end` → `countdown` — next round; after the last round → `scoreboard` → `game_over`

## Data Structures

```json
{
  "Assignment (server only)": { "sessionId": "string", "teamId": "string", "fragment": { "letters": "string", "index": "number" }, "hasDoneButton": "boolean" },
  "Team": { "teamId": "string", "playerIds": ["string"] },
  "Claim": { "teamId": "string", "judgeTeamId": "string", "selfJudge": "boolean", "verdict": "boolean | null", "source": "judge | self | unchallenged | null", "byName": "string | null" },
  "Round": { "word": "WordEntry", "teams": ["Team"], "roundStartMs": "number", "roundDurationMs": "number", "teamDone": "teamId → ms", "claims": "teamId → Claim" },
  "WordEntry": { "word": "string", "length": "number", "validArrangements": ["string"], "maxArrangements": 3 }
}
```

## Assets

- Full-screen letter tile in the team colour (Bebas, up to ~13 rem; shrinks if a teammate's letters move here)
- Countdown timer (phone numerals; TV draining bar)
- "Done" button (prominent, success green) and a smaller "We got it" for teammates
- Correct / Wrong judging buttons and verdict stamps
- Word reveal: letter tiles flipping in one by one (phone and TV)
- Win / lose animations (pop / shake, LOCKED stamp, TV crown + confetti) and haptics; no sound effects
- Team colours: Team A teal, Team B orange

## Performance & Constraints

- Letter fragments must render at a large font size so they are legible when phones are placed on a table
- Network latency for "Done" events should be < 500 ms to ensure fair timing
- Word dictionary should be pre-loaded on the server; word selection must complete in < 100 ms
- Battery impact is minimal (static display with infrequent network messages)
- Target 60 fps for countdown and reveal animations

## Failure Modes & Recovery

- **Player drops during the build stage** — their letters are split between the teammates either side of them in the word (first half to the phone before, the rest to the phone after) so the word stays spellable; phones that got letters are re-dealt and the team sees "Mia left — their letters moved…"
- **"Done" holder drops** — the button moves to a connected teammate. Until then (or if the holder is just quiet) any teammate can tap "We got it"
- **A whole team drops** — the round no longer waits for it; the remaining team's claim is self-confirmed
- **Quiet judges** — any member of the judging team can answer; a claim nobody rules on within 15 s stands
- **Refresh / late join** — the server replays the current stage; a phone with no letters this round sits it out and joins next round
- **Network lag on "Done" press** — completion time is the server's receive time, measured from the server's round start
- **No valid word found for team sizes** — the dictionary covers every player count for 10 rounds + practice (tested); if it ever runs out the round is skipped
- **Both teams fail to complete** — round is a draw; no points awarded

## AI Integration Guide

- **Purpose:** Generate or curate word lists filtered by letter count and maximum anagram count; dynamically adjust difficulty across rounds.
- **Input to model:**
```json
{
  "id": "registry-27-word-build",
  "teamSize": 4,
  "difficulty": "medium",
  "letterRange": [5, 10],
  "maxArrangements": 3
}
```
- **Expected model output:**
```json
{
  "word": "CHANGING",
  "length": 8,
  "fragments": ["CH", "AN", "GI", "NG"],
  "validArrangements": ["CHANGING"],
  "difficulty": "medium"
}
```

### Example prompt skeleton
```
Generate a word for Word Build: {"teamSize":4,"difficulty":"medium","letterRange":[5,10],"maxArrangements":3}
Return: {"word":"...","fragments":[...],"validArrangements":[...]}
```

## Test Cases / Acceptance Criteria

- Word selected has between 5 and 10 letters inclusive.
- Letter fragments distributed across devices are consecutive and reconstruct the full word when placed in order.
- Fragment count equals the number of players on a team; each fragment is 1 or 2 letters.
- No phone is told its fragment's position.
- "Done" button appears on exactly one device per team and is randomly assigned each round; any teammate can lock in.
- Pressing "Done" locks the team's completion time and cannot be undone.
- Opposing team continues playing after the first team locks in.
- Build stage ends when every team with players locks in or the configured time limit expires.
- A team's claim is judged by the other team, never by itself (unless nobody on the other team is connected).
- Every player count 6–16 can play 10 rounds plus practice without running out of words.
- A player may only interact with their own phone (enforced by game rules, not code).
- If both teams arrange the word correctly, the faster team wins the round (100), the other scores 50.

## Implementation Tasks

1. Build curated word dictionary (5–10 letters, ≤ 3 anagram arrangements per entry)
2. Implement word selection and fragment distribution logic (adjust fragment size for team size)
3. Create letter-fragment display UI (large, high-contrast, team-colored)
4. Implement "Done" button assignment and lock-in flow
5. Add countdown timer with sync across devices
6. Build word reveal and valid-arrangement display screen
7. Implement cross-judging (correct/wrong by the other team) and scoring
8. Add network sync for the `wb_*` messages (see Outputs / Network)
9. Optional: TV display integration for countdown and word reveal
10. Add tests for word selection constraints, fragment distribution, and timing logic