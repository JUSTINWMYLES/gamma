## Title

Lowball Marketplace

## ID

registry-25-lowball-marketplace

## One-line Summary

A fake online marketplace: lowball the seller just enough to get accepted (classic), or write the seller the funniest lowball message and vote on the best one (Funny Messages).

## Modes

| Mode | Lobby id | Rounds (min / max / default) | Round timer |
|------|----------|------------------------------|-------------|
| Classic bidding (default) | `classic` | 3 / 10 / 5 | Bidding = the lobby time limit, clamped to 10–60 s (default 20 s) |
| Funny Messages | `funny_messages` | 1 / 3 / 2 | Fixed: 90 s writing (cut to 20 s once 75% have sent), not set in the lobby |

`requiresTV: false`. Each phone plays the reveal itself when no TV is connected (`state.viewScreenConnected` false). With a TV, the phones show a compact "your offer / your message" card that follows the TV's pace.

## Classic bidding

1. **Listing:** one item from the catalogue (`ITEM_CATALOGUE`), with its asking price and 2–3 clue chips. The clues come from the item's hidden reserve fraction and hint at the seller's minimum.
2. **Bidding:** each player sends one secret offer: a whole number of dollars from 1 up to the asking price. A phone can only offer 5–95% of asking. The window is the lobby time limit (10–60 s) plus 1.5 s of network grace. It closes early once every active player has bid.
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
2. **Write:** a message of 200 characters at most, with 90 s on the clock. Once 75% of active players have sent, everyone still writing is cut to 20 s. The server broadcasts the new deadline (`fm_deadline`), and phones and the TV show a "most messages are in" banner.
3. **Reveal:** each message is shown for 9.5 s, as a DM thread: the ad, "Buyer #n is typing…", the message at 2.5 s, then the seller's reply sticker. Authors are anonymous here (no `playerName` in `fm_reveal_entry`), and the buyer number is the submission order.
4. **Vote (20 s):** the ballot is anonymous ("Buyer #n"). Each phone selects a message, then locks it in. Nobody can vote for their own message.
   - **No vote** when there are no messages, only one message, or only 2 active players, because each of two players could only vote for the other. Results then say why (`votingSkipped`), and everyone who sent keeps the participation points.
5. **Results (15 s):** every author is unmasked. A tie is shown as a tie, and every tied player gets the bonus.

**Scoring:** 25 for sending, plus 50 per vote received, plus 100 for each top-voted message (all tied tops, when at least one vote was cast).

## Fairness rules

- **Frozen results (D):** classic results are computed and frozen when the reveal starts. FM results are frozen once voting ends. `scoreRound` applies exactly the frozen object, so the scores shown are the scores applied, even when someone drops during the reveal or the results.
- A player who drops during **bidding** loses their bid. One who drops during **writing** loses their pick and message. A player who drops after that keeps their bid, message and votes.
- Repeat inputs are acknowledged with the stored value, and a refresh mid-round replays the phase plus the player's own status (`sendRoundStateSync`).

## Wire protocol

See the header comment in `server/src/games/registry-25-lowball-marketplace/index.ts` (it is kept current). The client wire types and shared helpers are in `client/app/src/games/shared/lowballMarketplace.ts`. Those helpers are the skew-safe phase clock, offer bounds, the reveal timeline, the price-line lane layout, the ballot grid, and the points breakdowns.

## UI

- **Phone (`games/player/LowballMarketplace.svelte`):** bidding has a listing card, clue chips, a timer chip that turns orange under 5 s, the offer in dollars with ± nudges, and a "Offer $X" button. The reveal is either the full list with the minimum line (no TV) or a compact card with an ACCEPTED/REJECTED stamp (TV). Results show a headline card, a points breakdown and every offer. In FM the phone has a listing grid and detail view, a chat-style composer where Enter sends, a DM reveal or compact card, a select-then-lock ballot, and tie-honest results.
- **TV (`games/viewer/LowballMarketplaceTV.svelte`):** a listing ad, the price-line reveal, and a SOLD! results screen with a cash register sound. In FM it has a 4×4 listing grid plus a buyer status strip, the DM reveal, the anonymous ballot (sized for 1–16 entries) and the unmasking results. The TV is sized in vh so it fits 1280×720 and 4:3 without scrolling, and long lists end in "+N more".

## Tests

- `server/tests/lowball-marketplace.test.ts`: covers pacing, frozen results, drops, the rush, anonymity, the two-player rule, ties, and round and timer clamps.
- `server/tests/lowball-fm-guard.test.ts`: the FM input guards.
- `client/app/src/games/shared/lowballMarketplace.test.ts`: the clock, offers, verdicts, price-line layout for 2–16 bids, and the ballot grid.
