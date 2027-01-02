# S-Tier Ranking

---

## Title

S-Tier Ranking

## ID

`registry-11-tier-ranking`

## One-line Summary

One player picks a category, everyone submits an entry, then all players tier-rank every entry — points go to whoever predicted the group's consensus.

## Long Description

At the start of each round, one player is selected as the Category Chooser. Choosers are dealt like a seeded shuffle: every player chooses once before anyone chooses twice. The chooser sees 8 shuffled suggestions (never a category this game has already played) and may also type their own; a typed category that was already played is refused with a message. All other players wait while the chooser decides. If the chooser does not submit a category within 45 seconds (scaled `1.5×` by `relaxedTimers`), the server picks one of the 8 suggestions they were shown.

Once a category is announced, every player — including the chooser — has 50 seconds (scaled `1.5×` by `relaxedTimers`) to submit one unique entry that fits the category. The server rejects duplicate entries and prompts the submitting player to try again. If a player does not submit in time, they are skipped for that round.

After all entries have been collected (fewer than 2 entries skips the round), the full list is revealed to every player. Each player then places every entry into one of five tiers: S, A, B, C, or D. When the host leaves the lobby timer at its default (90 s), the ranking window scales dynamically with the number of entries (`clamp(90, 60 + items × 5, 180)` seconds); otherwise the host's custom time limit (10–300 s) is used, and `relaxedTimers` multiplies it by `1.5×`. Phones rank one item at a time, with the player's own tier list building up underneath. The phone sends the picks as a draft while the player works, so everything placed before the clock runs out counts even if the player never presses Submit; items left unplaced simply don't count. Players may submit at any time; everyone sees who is done, and once everyone has submitted, the ranking phase ends early.

When the ranking phase ends, the server tallies the votes for each entry. An entry's consensus is the tier with the most votes, provided at least 2 players picked it. A tie keeps every tied tier ("S/A tie"); an entry where no tier got 2 votes has no agreement. One function (`consensusTiers`) decides this for the TV board, the phones and the scoring, so what the room is shown is exactly what everyone is scored against. A player whose pick is one of an entry's consensus tiers earns that tier's points (S = 5 pts, A = 4 pts, B = 3 pts, C = 2 pts, D = 1 pt). The 2-vote minimum means nobody can score by agreeing with themselves: in a 2-player room, S vs D is "no agreement" and neither scores.

The results are revealed on the main display one entry at a time on a clock the server sends (no agreement first, then D up to S; D and C quickly, B and A a little slower, S with a drum-roll and confetti), each entry flying into its row of the tier board. When a TV is connected, phones show a compact "Watch the TV" card during the reveal rather than duplicating it; without a TV, phones show the full list at once. A round-score podium follows the reveal, noting anyone who ran out of time.

**Example — category: Best Cereal**

- Each player submits one cereal brand; duplicates are blocked.
- All submitted cereals are shown and each player tier-ranks every one.
- If 5 of 6 players place Frosted Flakes in B tier, its consensus is B tier.
- If votes are split 3 B, 2 A, 1 S, B tier wins because it has the most votes.
- If votes are split 2 B, 2 A, 1 S, 1 C, it is an "A/B tie": B voters earn 3 points and A voters earn 4.
- Players who voted B for Frosted Flakes earn 3 points; players who voted differently earn 0 for that entry.

## Target Platforms

- Primary: mobile (iOS / Android)
- Secondary: web

## Core Mechanics

- Category chooser dealt per round without repeats (each player once per cycle)
- Player-driven category selection with 8 fresh, shuffled suggestions and free-text input
- Unique entry submission with duplicate detection
- Per-player tier assignment for all entries (S / A / B / C / D) within the ranking window (`clamp(90, 60 + items × 5, 180)` s default, scaled by `relaxedTimers`)
- Plurality consensus per entry (2+ votes; ties keep every tied tier)
- Tier-weighted scoring (higher consensus tier = more points for correct voters)

## Player Interactions

- Controls: touch only — tap/select a category, type an entry, tap tier buttons to place each entry (one at a time; tap a placed entry to move it)
- Feedback: entry accepted / duplicate rejected notification, live submission stickers during the entry phase, "x / y ranked" and "players done" during ranking (TV stickers tick as players submit), an "Everyone's in!" beat when the phase ends early, animated tier reveal on TV
- Sound (synthesised with WebAudio, no audio files; `games/shared/tierRankingFx.ts`): a soft thunk on the phone each time an item is dropped into a tier; on the TV a tick as each item's tier stamp lands (pitch climbs D → S, S gets a double tick), a whoosh as each chip flies into its row, and a short fanfare when the podium appears with a scorer. Phone (ranking header) and TV (bottom-right corner) each have a Sound on/off switch, remembered per device; the TV's never sends anything

## Required Inputs / Sensors

- `touch`

## Outputs / Network

- Local display: category prompt, entry submission field, tier-assignment grid, per-entry results
- Network messages:
  - `tr_category_phase` — category selection has begun: `{chooserId, chooserName, suggestions (8), durationMs, roundToken}`
  - `tr_category_rejected` — to the chooser: a too-long or already-played category: `{reason}`
  - `tr_category_chosen` — the chosen category: `{category, chooserId, auto}`
  - `tr_entry_phase` — entry submission opens: `{category, durationMs, roundToken, currentEntryCount, expectedCount, submittedIds, expectedIds}`
  - `tr_entry_ack` — to the submitter: `{accepted, reason?, currentEntryCount, entry?}`
  - `tr_entry_progress` — to everyone after each accepted entry: `{currentEntryCount, expectedCount, submittedIds, expectedIds}`
  - `tr_ranking_phase` — the full item list for ranking: `{items, category, durationMs, roundToken, draft?}` (`draft` only on a phone's resync)
  - `tr_ranking_progress` — who has submitted: `{submittedIds, expectedIds}`
  - `tr_rankings_ack` — to the submitter: `{rankings}`
  - `tr_round_result` — `{category, finalTiers: [{item, tiers, tier, voteCounts, picks}], scores, itemCount, ranked, finishedIds, endedEarly, practice, revealAtMs, revealEndMs, displayMs, elapsedMs}` (`finalTiers` in reveal order; `tier` is the board row, null for no agreement; `picks` is every player's counted pick)
  - `round_skipped` — round skipped (fewer than 2 players or entries): `{reason}`
- Phone → server (`game_input`): `tr_set_category {category}`, `tr_submit_entry {entry, roundToken}`, `tr_ranking_draft {rankings, roundToken}` (debounced while ranking), `tr_submit_rankings {rankings, roundToken}`

## TV Requirement

- `requiresTV`: false
- A TV/secondary display is optional. When connected, the TV shows the chooser and a slot machine of suggestions, the category and who has submitted, the ranking countdown and who is done, and the animated results reveal (phones show a compact "Watch the TV" card). The game is fully playable on phones alone; phones then show the full results at once.

## Round Configuration

- `defaultRoundCount`: 3
- `minRounds`: 1
- `maxRounds`: 10
- `supportsBracket`: false

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`
- Instructions explain that one player picks a category, everyone submits one entry, then all players tier-rank every entry, and points go to players whose tier prediction matches the group consensus.

## UI Flow

1. **Lobby / Join** — Players join; host starts the game.
2. **Instructions** — Broadcast rules to all players; each taps "Got it".
3. **Countdown (3-2-1)** — Phones show the countdown simultaneously.
4. **Category Pick** — The chooser sees 8 suggestions and a free-text field. Others see a waiting screen naming the chooser. Auto-picks one of the 8 after 45 seconds (scaled by `relaxedTimers`).
5. **Entry Submission** — All players see the chosen category and submit one entry (50 seconds, scaled by `relaxedTimers`). Duplicate entries are rejected in real time. Fewer than 2 entries skips the round.
6. **Tier Ranking** — Each player tiers the entries one at a time (S / A / B / C / D) within the ranking window (`clamp(90, 60 + items × 5, 180)` s default, scaled by `relaxedTimers`). Placed entries count even without pressing Submit. The round ends early when all have submitted.
7. **Results Reveal** — The TV reveals one entry at a time (vote bars, consensus stamp, who matched) and drops it into the tier board; phones show a compact "Watch the TV" view while a TV is connected (or the full list when playing phones-only). A round-score podium closes the reveal.
8. **Round End / Scoreboard** — Cumulative scores are displayed before the next round begins.

## State Machine

- **States:** `lobby`, `game_loading`, `instructions`, `countdown`, `in_round` (sub-phases: `category_pick` → `entry_submit` → `tier_rank` → `results`), `round_end`, `scoreboard`, `game_over`
- **Transitions:**
  - `lobby` → `instructions` — host starts game (≥ 2 players)
  - `instructions` → `countdown` — all players tap "Got it"
  - `countdown` → `in_round` — countdown reaches 0
  - `in_round/category_pick` → `in_round/entry_submit` — chooser submits category or 45 s timeout
  - `in_round/entry_submit` → `in_round/tier_rank` — all players submit entries or 50 s timeout
  - `in_round/entry_submit` → `round_end` — fewer than 2 entries (round skipped)
  - `in_round/tier_rank` → `in_round/results` — all players submit rankings or the ranking window runs out
  - `in_round/results` → `round_end` — 2 s intro + one step per entry (2.2–5 s by tier, the whole reveal capped at 40 s) + 8 s for the final board and podium
  - `round_end` → `countdown` — next round begins
  - `round_end` → `scoreboard` — final round complete
  - `scoreboard` → `game_over` — scoreboard displayed for 6 s

## Data Structures

```json
{
  "Player": { "id": "string", "name": "string", "deviceId": "string", "score": "number", "state": "string" },
  "Round": {
    "id": "number",
    "category": "string",
    "chooserId": "string",
    "entries": ["string"],
    "playerVotes": { "playerId": { "item": "tier" } },
    "finalTiers": { "item": "tier" },
    "scores": { "playerId": "number" }
  },
  "TierVote": { "playerId": "string", "item": "string", "tier": "S|A|B|C|D" }
}
```

## Assets

- Tier panel labels (S / A / B / C / D) with distinct colour coding
- Entry submission text field
- Category suggestion list UI
- Vote-count bar chart for results reveal (`games/shared/TierVoteBars.svelte`)
- Animated entry placement on the tier list (centre stage → board row)
- Round score podium
- Confetti in `--pop-yellow` gold on an S stamp and on the podium (TV)
- Synthesised sound effects (`games/shared/tierRankingFx.ts`): tier-drop thunk (phone), reveal tick, landing whoosh, podium fanfare (TV)

## Performance & Constraints

- Entry list should render without performance degradation for up to 16 entries (one per player)
- Tier assignment UI must be usable on small phone screens with tap targets ≥ 44 px
- Network latency for ranking submissions should be < 500 ms to ensure fair timing
- Category suggestion list is pre-loaded on the server
- Target 60 fps for results reveal animation

## Failure Modes & Recovery

- **Category chooser disconnects** — once they have been gone 15 s (or their slot is dropped), the server auto-selects one of their suggestions and advances to entry submission
- **Player disconnects during entry phase** — the phase stops waiting for them after 15 s away (it ends early if everyone else has an entry in); their slot is left empty. If everyone is away, the 50 s clock runs (scaled `1.5×` by `relaxedTimers`)
- **Player disconnects during ranking phase** — the phase stops waiting for them after 15 s away and ends early if everyone else has submitted. Rankings they submitted still count and score, even if their slot is dropped (the points are kept for them if they come back). An unsubmitted draft counts when the phase ends, unless their slot was dropped first (then it is discarded)
- **Player runs out of time while ranking** — their latest draft counts (only the entries they placed); results name who didn't finish
- **Player refreshes mid-ranking** — the resync returns their draft, or the submitted screen if they had submitted
- **All players submit duplicate entries** — server accepts the first submission per unique value and rejects subsequent identical entries; if fewer than 2 unique entries are collected, the round is skipped
- **No tier gets 2 votes for an item** — no agreement: it reveals first, sits in a "no pick" row, and scores nobody

## AI Integration Guide

- **Purpose:** Generate contextually appropriate category suggestions; optionally generate seed entries for demonstration or single-player mode.
- **Input to model:**
```json
{
  "id": "registry-11-tier-ranking",
  "playerCount": 6,
  "difficulty": "easy",
  "previousCategories": ["Best Cereal", "Superhero Movies"]
}
```
- **Expected model output:**
```json
{
  "suggestions": [
    "90s Cartoons",
    "Pizza Toppings",
    "Fast Food Chains",
    "Board Games",
    "Ice Cream Flavors"
  ]
}
```

### Example prompt skeleton
```
Generate category suggestions for S-Tier Ranking: {"playerCount":6,"difficulty":"easy","previousCategories":["Best Cereal"]}
Return: {"suggestions":["...","...","...","...","..."]}
```

## Test Cases / Acceptance Criteria

- Exactly one player per round is selected as the category chooser; nobody chooses twice until everyone has chosen once.
- Suggestions and the auto-pick never repeat a category already played this game.
- Chooser can submit a free-text category or select from suggestions within 45 seconds (scaled `1.5×` by `relaxedTimers`).
- If the chooser does not submit in time, the server auto-selects a suggestion.
- Duplicate entry submissions are rejected; player is prompted to resubmit.
- Ranking phase distributes the full and deduplicated entry list to all players.
- Ranking phase ends immediately if all players submit before the ranking timer expires (`clamp(90, 60 + items × 5, 180)` s default, or custom host limit; scaled `1.5×` by `relaxedTimers`).
- For each entry, the consensus is every tier tied for the most votes, if that is at least 2 votes; otherwise there is no agreement.
- Players earn `TIER_POINTS[theirTier]` points for each entry where their tier is one of the consensus tiers.
- Players earn 0 points for entries they placed outside the consensus, or left unplaced.
- A player who never presses Submit is scored on the entries they placed before the timer expired.
- Score totals are correct for a known set of votes.
- Round is skipped with a message if fewer than 2 players are connected or fewer than 2 entries arrive.

## Implementation Tasks

1. Build category chooser selection and suggestion list logic
2. Implement entry submission with duplicate detection and timeout fallback
3. Implement tier assignment UI (S / A / B / C / D buttons per entry)
4. Implement majority-vote aggregation with tie-breaking
5. Implement tier-weighted scoring
6. Build animated results reveal on TV and phone
7. Add network sync for all `tr_*` message types
8. Add tests for aggregation, scoring, duplicate detection, and auto-fallback logic
