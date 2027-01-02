## Title

Lowball Marketplace

## ID

registry-25-lowball-marketplace

## One-line Summary

A fake online marketplace: lowball the seller just enough to get accepted (classic), or write the seller the funniest lowball message and vote on the best one (Funny Messages).

## Modes

| Mode | Lobby id | Rounds (min / max / default) | Round timer |
|------|----------|------------------------------|-------------|
| Classic bidding (default) | `classic` | 3 / 10 / 5 | Bidding = the lobby time limit, clamped to 10–90 s (default 30 s; scaled `1.5×` by `relaxedTimers`) |
| Funny Messages | `funny_messages` | 1 / 3 / 2 | Fixed: 120 s writing (cut to 30 s once 75% have sent; scaled `1.5×` by `relaxedTimers`), not set in the lobby |

`requiresTV: false`. Each phone plays the reveal itself when no TV is connected (`state.viewScreenConnected` false). With a TV, the phones show a compact "Watch the TV" / reaction card that follows the TV's pace.

## Classic bidding

1. **Listing:** one item from the catalogue (`ITEM_CATALOGUE`), with its asking price and 2–3 clue chips. The clues come from the item's hidden reserve fraction and hint at the seller's minimum.
2. **Bidding:** each player sends one secret offer: a whole number of dollars from 1 up to the asking price. A phone can only offer 5–95% of asking. The window is the lobby time limit (10–90 s, default 30 s, scaled `1.5×` by `relaxedTimers`) plus 1.5 s of network grace. It closes early once every active player has bid.
3. **Reveal:** the offers drop onto a $0 → asking price line, cheapest first, one every 800 ms. Then the seller's minimum sweeps in, rejected offers sink and the best deal pops. The reveal lasts between 8 and 25 s.
4. **Results:** the frozen scores below, with a 15 s hold.

**Reserve (minimum)** = `max(1, round(asking × clamp(reserveFraction, 0.05, 0.95)))` (`computeReserve`).

**Scoring** (only offers at or above the minimum score):

| | Points |
|---|---|
| Accepted offer | 25 |
| Cheapest accepted (#1) | +100 |
| #2 | +50 |
| #3 | +25 |
| Close shave (offer ≤ minimum × 1.1) | +25 |

Equal offers rank in arrival order.

## Funny Messages

1. **Browse:** the round shows 16 listings, without prices in play. A player opens one, picks it, and can re-pick until they send.
2. **Write:** a message of 200 characters at most, with 120 s on the clock (scaled `1.5×` by `relaxedTimers`). Once 75% of active players have sent, everyone still writing is cut to 30 s (also scaled by `relaxedTimers`). The server broadcasts the new deadline (`fm_deadline`), and phones and the TV show a "most messages are in" banner.
3. **Reveal:** each message is shown for 9.5 s, as a DM thread: the ad, "Buyer #n is typing…", the message at 2.5 s, then the seller's reply sticker. Authors are anonymous here (no `playerName` in `fm_reveal_entry`), and the buyer number is the submission order.
   - **Reactions ("Ha!"):** while a message is up, every phone except its author's shows three buttons: **Ha!** (`party` icon), **Savage** (`flame`) and **Cheap!** (`price-down`). See [Reactions](#reactions-ha) below.
4. **Vote (`clamp(30, 15 + count × 3, 60)` s, scaled `1.5×` by `relaxedTimers`):** the ballot is anonymous ("Buyer #n"). Each phone selects a message, then locks it in. Nobody can vote for their own message.
   - **No vote** when there are no messages, only one message, or only 2 active players, because each of two players could only vote for the other. Results then say why (`votingSkipped`), and everyone who sent keeps the participation points.
5. **Results (15 s):** every author is unmasked. A tie is shown as a tie, and every tied player gets the bonus.

**Scoring:** 25 for sending, plus 50 per vote received, plus 100 for each top-voted message (all tied tops, when at least one vote was cast). Reactions never score.

### Reactions ("Ha!")

The crowd gets something to do during the reveal, and the TV shows the room laughing.

- **Sending:** a tap sends `fm_react {kind, index}`, where `kind` is `ha`, `savage` or `cheap` and `index` is the message on screen. The buttons unlock when the message bubble lands.
- **Server rules** (`_handleFmReaction`). A reaction counts only when all of these hold:
  - it arrives during the reveal, for the message on screen (a tap in flight across the switch is dropped, not moved to the next message);
  - it arrives no earlier than 1 s before the bubble lands (slack for phone clocks);
  - it isn't from the message's author;
  - it is at least 400 ms after that player's last accepted reaction;
  - that player has sent fewer than 10 reactions to this message.

  Anything else is dropped silently. The phone throttles itself the same way (450 ms, to absorb network jitter) and shows how many reactions it has left.
- **Broadcast:** each accepted reaction is broadcast as `fm_reaction {index, kind, playerId, total, used}`.
  - The TV floats a pill (icon plus label) up over the message and plays a quiet synthesised pop (`games/shared/lowballFx.ts`).
  - The thread header shows a running tally.
  - With no TV, phones float everyone's reactions over their own reveal. They pop only for their own taps, and the switch beside the buttons turns that off.
  - With a TV, a phone floats only its own taps.
- **Anonymous floats:** the floats never show who reacted. An author can't react to their own message, so showing the reactors would reveal the author by elimination.
- **Smooth with a full room:** the float layer (`games/shared/LowballReactionFloats.svelte`) is a fixed pool, with 18 pills on the TV and 8–12 on a phone. Each float is one Web Animations rise of transform and opacity over 1.2 s. When every pill is in flight, the reaction is dropped rather than adding DOM. The TV pop is throttled to one per 75 ms. Eight players at the limit send at most 20 reactions per second.
- **Reduced motion:** the floats fade in place.
- **Reveal timing is unchanged:** 9.5 s per message, with the message at 2.5 s.
- **Crowd favourite (cosmetic):** `fm_result` carries `reactions` and `reactionCounts` on every entry, plus `crowdFavourites`.
  - The crowd favourite is the message with the most reactions. A tie goes to the message more different people reacted to, and messages still tied share the title. There is none when nobody reacted.
  - It is a badge on the results and **never** changes points or the vote winner.
  - It is not a tie-breaker, because ties stay honest (F) and rate-limited mashing still shouldn't buy a +100. The vote measures "funniest"; reactions measure the room's noise.
  - TV: a pink corner badge on a winner card. When the favourite isn't a winner, a "Crowd favourite" card sits under the winner (skipped beside two tied winner cards, where the left column is full). Every result row shows a reaction count, with the favourite's in pink.
  - Phone: a badge or a crowd-favourite card, a reaction chip on "Your score", and counts on the rows.
- **Reconnect:** reaction counts are keyed by session id and migrate with the player (`onPlayerReconnected`), so:
  - a reloaded reactor keeps their per-message cap and cooldown;
  - an author keeps the count on their message.

  A refresh mid-reveal replays `fm_reveal_entry` plus `fm_reaction_sync {index, counts, total, used}`. That gives the TV its tally and the phone its own count.

## Fairness rules

- **Frozen results (D):** classic results are computed and frozen when the reveal starts. FM results are frozen once voting ends. `scoreRound` applies exactly the frozen object, so the scores shown are the scores applied, even when someone drops during the reveal or the results.
- A player who drops out (gone past the reconnect grace, or left) keeps what they already sent that round: their bid, their message and their vote are revealed, voted on and scored like everyone else's, and the points reach them when they come back. The round stops waiting for them, and the "n of m" counters count them on both sides. A Funny Messages pick with no message is dropped. If they come back mid-round, their message shows under their new session; they sit out until the next round.
- Repeat inputs are acknowledged with the stored value, and a refresh mid-round replays the phase plus the player's own status (`sendRoundStateSync`).

## Wire protocol

See the header comment in `server/src/games/registry-25-lowball-marketplace/index.ts` (it is kept current). The client wire types and shared helpers are in `client/app/src/games/shared/lowballMarketplace.ts`. Those helpers are the skew-safe phase clock, offer bounds, the reveal timeline, the price-line lane layout, the ballot grid, and the points breakdowns.

## UI

- **Phone (`games/player/LowballMarketplace.svelte`):** bidding has a listing card, clue chips, a timer chip that turns orange under 5 s, the offer in dollars with ± nudges, and a "Offer $X" button. The reveal is either the full list with the minimum line (no TV) or a compact card with an ACCEPTED/REJECTED stamp (TV). Results show a headline card, a points breakdown and every offer. In FM the phone has a listing grid and detail view, a chat-style composer where Enter sends, a DM reveal or compact card with the three reaction buttons under it, a select-then-lock ballot, and tie-honest results with the crowd favourite.
- **TV (`games/viewer/LowballMarketplaceTV.svelte`):** a listing ad, the price-line reveal, and a SOLD! results screen with a cash register sound. In FM it has a 4×4 listing grid plus a buyer status strip, the DM reveal with reaction floats and a tally, the anonymous ballot (sized for 1–16 entries) and the unmasking results with the crowd favourite. The TV is sized in vh so it fits 1280×720 and 4:3 without scrolling, and long lists end in "+N more".

## Tests

- `server/tests/lowball-marketplace.test.ts`: covers pacing, frozen results, drops, the rush, anonymity, the two-player rule, ties, round and timer clamps, and reactions (author block, 400 ms rate limit, per-message cap, the message-on-screen and bubble-landed gates, the crowd favourite and its tie-break, resync, reconnect, and unchanged reveal timing).
- `server/tests/lowball-fm-guard.test.ts`: the FM input guards.
- `client/app/src/games/shared/lowballMarketplace.test.ts`: the clock, offers, verdicts, price-line layout for 2–16 bids, the ballot grid, and the reaction helpers (throttle, float pool, spread, summary, results normalisation).
