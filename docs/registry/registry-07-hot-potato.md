## Title

Hot Potato

## ID

registry-07-hot-potato

## One-line Summary

One phone becomes the potato; players hand it on as fast as they can until a hidden fuse blows it up, then the bystanders vote on who's to blame.

## Long Description

At the start of a round the system picks one player's phone to be the "hot potato" for the whole round. Its screen shows another player's name and sticker (the TV shows it too: "Sam → ALEX!"), and whoever holds it must physically hand the phone to that player. The receiver taps "I'm Alex — I have it!" on the potato phone and the next name appears. The fuse is hidden and different every round, but the potato heats up in three steps — it wobbles, ticks and glows faster — until it explodes.

The BOOM is held on screen for about three seconds: the potato phone goes full-screen red with a bang and heavy haptics, the TV flashes, bursts and shakes and shows the holder's scorched sticker. Then the round is judged: was it the holder's fault for not passing, or the receiver's for not taking it? The two accused don't vote; everyone else votes from their own phone.

## Target Platforms

- Primary: mobile (one phone is passed around); TV optional (shows the chase, the boom, the vote and the standings; when connected, non-potato bystander/result views on phones collapse to compact "Eyes on the TV" cards)

## Core Mechanics

- Random selection of the potato phone and of each next receiver (seeded RNG)
- Hidden, jittered fuse: `max(8 s, (20 s − 2 s × (round − 1)) × U[0.7, 1.3))`
- Coarse heat levels 1–3 at about 55 %, 78 % and 91 % of the fuse (each jittered); only the level is sent, never the time
- Physical hand-off confirmed on the potato phone; a pass can't be accepted within 1.2 s of the name appearing
- "Not me": the player just credited with a pass can undo it from their own phone for 8 s

## Player Interactions

- Potato phone: "I'm <name> — I have it!" (accept), then the next name and sticker pop in with a check-mark flash, a chirp and a success haptic
- Everyone else's phone: who has it → who it's heading to, the heat level, and "Not me" when credited with a pass they never got
- Feedback: a vibration pattern when your phone becomes the potato; haptics on every heat level; the potato phone ticks (faster with heat, with a haptic tick at the last level); the boom plays a synthesised bang on the potato phone and the TV (WebAudio, no asset), heavy haptics on the potato phone and a warning haptic on the others. iPhone web browsers have no vibration API, so they get the sound only.

## Fair Vote

- The holder and the receiver at the boom are on trial and don't vote.
- Everyone else votes on their own phone. The potato phone belongs to someone, and at the boom it's in an accused player's hand: it only votes after a hold-to-confirm "I'm <owner>" step, i.e. once its owner has it back. The TV shows the jury (who has voted, not for whom) and reminds the owner to take their phone back.
- Most votes loses. A tie, no votes, or nobody left to judge (two players, or every bystander offline) puts the hit on the holder — they had the potato.
- So with 2 players there is no vote at all, and with 3 the one bystander decides; nobody can vote on their own accusation.

## Scoring

- Loser: −50; everyone else: +50
- Fastest hands: +25 to the player with the lowest average hand-off time this round (from a name appearing on the potato phone until that person accepts; credited to whoever passed it; disputed passes don't count)
- Scores are banked when the result is shown, so the TV standings match the verdict; the practice round shows a result but banks nothing ("Practice round — no points")

## Required Inputs / Sensors

- `touch` only (vibration and audio are optional outputs)

## Outputs / Network

Server → clients (all broadcast unless noted):

- `potato_round_start {potatoDeviceId, potatoDeviceName}`
- `potato_target {holderId, holderName, targetId, targetName, passNumber}`
- `potato_show_target {targetId, targetName, passNumber}` (potato phone only; `passNumber` is the accept token)
- `potato_heat {level}`
- `potato_accepted {acceptorId, acceptorName, giverId, passNumber, disputeMs, handoffMs}`
- `potato_pass_disputed {disputerId, disputerName, holderId, holderName, passNumber}`
- `potato_play_sound {}` (potato phone only) and `potato_exploded {holderId, holderName, targetId, targetName, passCount, juryExpected}` (`juryExpected` is false when nobody neutral is left to vote)
- `potato_vote_start {holderId, holderName, targetId, targetName, potatoDeviceId, potatoDeviceName, voterIds, durationMs, serverTimestamp}`
- `potato_reclaimed {}` (potato phone only), `potato_vote_confirmed {}` (voter only), `potato_vote_update {votesIn, totalVoters, votedIds}`
- `potato_result {loserId, loserName, loserPenalty, survivalPoints, scores, passCount, holderId, targetId, holderVotes, targetVotes, verdict, fastestId, fastestName, fastestAvgMs, fastestPasses, fastestBonus, practice}` — `verdict` is `vote | tie | no_votes | no_jury`

Phone → server (`game_input`): `potato_accept {passNumber}`, `potato_not_me`, `potato_reclaim`, `potato_vote {targetId}`

## UI Flow

1. Instructions → countdown → potato phone picked (vibrates) → passes (TV: holder → target with a slide-over hand-off animation, pass counter pop, hand-off time)
2. Heat 1 → 2 → 3 (faster wobble, halo, fuse spark, ticking; TV edges glow)
3. BOOM, held about 3 s (phone takeover; TV flash, burst, shake, scorched holder with smoke)
4. Vote, up to 20 s (scaled `1.5×` by `relaxedTimers`; skipped when there is no jury) — accused phones show "you're on trial"; the potato phone asks for its owner
5. Results, 5 s: the burned player's card slams in, fastest hands, standings re-sort with this round included
6. Round end; 5 rounds by default (3–10), then the scoreboard

## State Machine

Per round (server): `passing` → `exploded` (3 s hold) → `voting` (or straight on with no jury) → `results` (5 s) → `round_end`

## Data Structures

- `HandoffSample {giverId, ms}` — one per standing pass (fastest-hands bonus)
- Round: potato device, holder, target, fuse end, heat times and level, pass counts, votes, jury size, whether the potato phone was reclaimed

## Assets

- Drawn icons from `lib/icons.ts` (`mark-hot-potato`, `boom`, `pass`, `flame`, `bolt`, `vote`, `timer`, `check`, `phone`) and player stickers
- Explosion FX, heat FX and pass animations are CSS (transform/opacity) in the game components; sounds are synthesised in `client/app/src/games/shared/hotPotatoFx.ts`

## Performance & Constraints

- The fuse is checked every 500 ms; heat levels arrive at that granularity
- TV layouts are sized in `vh` to fit 1280×720 without scrolling (standings in two columns past six players)

## Failure Modes & Recovery

- Potato phone disconnects: 5 s grace, then it explodes
- Target leaves: the potato phone is pointed at someone still here
- Fewer than 2 connected players: the round is skipped
- A refresh mid-round replays the current state (`sendRoundStateSync`), including heat, the target and a reclaimed potato phone

## Test Cases / Acceptance Criteria

- `server/tests/hot-potato.test.ts`: BOOM hold before the vote, heat 1→2→3 without the fuse, the target broadcast, the fair-vote rules (accused, reclaim, 2 and 3 players, ties), fastest hands, scores banked with the result and never in practice

## Implementation Tasks

Done. Possible follow-ups: proximity pass detection (Bluetooth/QR) instead of the on-screen confirm.
