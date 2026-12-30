/**
 * server/src/games/registry-25-lowball-marketplace/index.ts
 *
 * "Lowball Marketplace" — a fake online marketplace game with two modes.
 *
 * Mode 1: Classic Bidding (gameMode = "default" or "classic")
 * ───────────────────────────────────────────────────────────
 * • Each round, a ridiculous item is listed at an inflated "asking price".
 * • The seller has a hidden "minimum acceptable price" (the reserve).
 * • Players submit lowball offers trying to get the best deal.
 * • Strategy: bid BELOW the asking price, but stay ABOVE the reserve.
 *   - If your bid is below the reserve, the seller rejects it (0 points).
 *   - Among accepted bids, the LOWEST bid wins (best deal).
 *   - Ties broken by who submitted first.
 * • Bidding time is the lobby time limit (`gameConfig.timeLimitSecs`),
 *   clamped to 10–60 s (default 20 s).
 * • Points:
 *   - 0 if bid < reserve (rejected)
 *   - 25 participation (for any accepted bid)
 *   - Winner (lowest accepted bid): 100 bonus
 *   - 2nd place: 50 bonus
 *   - 3rd place: 25 bonus
 *   - Bonus for "close shave": extra 25 if accepted bid is within 10% of reserve
 * • The results are computed once, when the reveal starts, and frozen
 *   (G25-D): the reveal, the results screen and `scoreRound` all use the same
 *   object, so a player dropping mid-reveal can't shift ranks after the TV
 *   announced them.
 * • A player who drops out (reconnect grace over) keeps what they already
 *   sent this round — a bid, or a Funny Messages message and vote: it is
 *   revealed, voted on and scored like everyone else's, and `scoreRound`
 *   credits it with `awardPoints` (their parked score, or their new slot if
 *   they came back). The waits only count players still here, so nobody
 *   waits for them. An FM pick with no message is dropped.
 *
 * Mode 2: Funny Messages (gameMode = "funny_messages")
 * ─────────────────────────────────────────────────────
 * • Each round, 16 listings are shown as a marketplace grid.
 * • Each player picks 1 listing and writes a funny "message to seller"
 *   (90 s; once 75% of the room has sent, whoever is left gets 20 s).
 * • The messages are revealed one by one (9.5 s each), anonymously as
 *   "Buyer #n" — on the TV, or on the phones when no TV is connected.
 * • While a message is up, every player except its (anonymous) author can
 *   react from their phone — "Ha!", "Savage" or "Cheap!" (P5). One reaction
 *   per player every 400 ms, at most 10 per player per message; the TV
 *   floats each one up over the message. The most-reacted message is the
 *   round's crowd favourite on the results: a badge only, no points.
 * • Everyone votes for the funniest (not their own); authors are unmasked on
 *   the results. With only two players there is no vote (each could only
 *   vote for the other): both get participation points.
 * • Points: 25 participation, 50 per vote received, 100 to every player tied
 *   for the most votes. Reactions never score.
 * • 1–3 rounds (default 2): see `ROUND_RANGES`.
 *
 * Server messages (Classic):
 *   → "item_listing"     { item, askingPrice, characteristics, durationMs, serverTimestamp }
 *   → "bid_confirmed"    { amount }
 *   → "bid_count_update" { bidsIn, totalBidders }
 *   → "reveal_start"     { item, askingPrice, reserve, bids, rankings, stepMs, reserveAtMs, durationMs, serverTimestamp }
 *   → "round_result"     { item, reserve, rankings, scores }   (the frozen results)
 *   → "round_skipped"    { reason }
 *
 * Server messages (Funny Messages):
 *   → "fm_browse_start"    { items: FmItem[], durationMs, serverTimestamp, rushed }
 *   → "fm_deadline"        { durationMs, serverTimestamp, rushed }  (75% in: the clock drops to 20 s)
 *   → "fm_pick_confirmed"  { itemIndex }
 *   → "fm_pick_update"     { picksIn, totalPickers }
 *   → "fm_write_start"     { item: FmItem, itemIndex, durationMs, serverTimestamp, rushed }
 *   → "fm_write_confirmed" {}
 *   → "fm_write_update"    { writtenIn, totalWriters }
 *   → "fm_player_status"   { playerId, playerName, status }  (TV dashboard)
 *   → "fm_reveal_entry"    { playerId, buyerNo, item: FmItem, message, index, total, durationMs, messageAtMs, serverTimestamp }
 *   → "fm_reaction"        { index, kind, playerId, total, used }  (one accepted reaction; `used` = that reactor's count on this message)
 *   → "fm_reaction_sync"   { index, counts, total, used }  (resync mid-reveal: this message's tally; `used` is the caller's own count)
 *   → "fm_voting_start"    { entries: { playerId, buyerNo, item: FmItem, message }[], durationMs, serverTimestamp, totalVoters }
 *   → "fm_vote_confirmed"  { targetId }
 *   → "fm_vote_rejected"   {}  (target no longer votable — phone unlocks its ballot)
 *   → "fm_vote_update"     { votesIn, totalVoters }
 *   → "fm_result"          { winners, crowdFavourites, votingSkipped, scores, entries: FmResultEntry[] }
 *   → "round_skipped"      { reason }
 *
 * Reveal and ballot entries carry no author name (E): `playerId` is only
 * there so a phone can leave its own message off its ballot.
 *
 * Only players who actually submitted a message get an FM entry (G25-3):
 * non-submitters are not revealed, not votable and score 0.
 *
 * Mid-round (re)joins (GX-02 / G25-2): `sendRoundStateSync` replays the current
 * phase broadcast plus the caller's own status (bid placed, item picked,
 * message sent, vote cast) to phones, and a display snapshot (progress counts,
 * FM player statuses) to TVs. Repeat inputs are acknowledged with the stored
 * value instead of being silently dropped.
 *
 * Client messages (Classic):
 *   ← { action: "place_bid", amount: number }
 *
 * Client messages (Funny Messages):
 *   ← { action: "fm_pick_item", itemIndex: number }
 *   ← { action: "fm_submit_message", message: string }
 *   ← { action: "fm_react", kind: "ha" | "savage" | "cheap", index: number }  (reveal only; `index` = the message on screen)
 *   ← { action: "fm_vote", targetId: string }
 */

import { Client, Room } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import type { RoomState } from "../../schema/RoomState";
import { topTied } from "../../utils/ranking";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Classic bidding time: the lobby time limit, clamped to this range (H). */
export const BIDDING_DEFAULT_SECS = 30;
export const BIDDING_MIN_SECS = 10;
export const BIDDING_MAX_SECS = 90;
/** Bids already in flight when the clock hits zero still count. */
const BID_GRACE_MS = 1_500;
/** The TV drops one bid onto the price line every 800 ms, then the reserve. */
export const REVEAL_PER_BID_MS = 800;
/** After the reserve lands: the 0.9 s sweep, the verdicts and a beat to read them. */
export const REVEAL_VERDICT_HOLD_MS = 3_500;
/** Shortest reveal (two bids still get their moment). */
const REVEAL_MIN_MS = 8_000;
/** M16: cap the scaled reveal wait so huge groups don't stall the round. */
const MAX_REVEAL_DURATION_MS = 25_000;
/** Time to show results (ms). */
const RESULTS_DISPLAY_MS = 15_000;

/** Points for submitting an accepted bid. */
const PARTICIPATION_POINTS = 25;
/** Bonus for winner (best accepted lowball). */
const WINNER_BONUS = 100;
/** 2nd place bonus. */
const SECOND_BONUS = 50;
/** 3rd place bonus. */
const THIRD_BONUS = 25;
/** Extra bonus for bids within 10% of the reserve. */
const CLOSE_SHAVE_BONUS = 25;

// ── Funny Messages constants ──────────────────────────────────────────────────

/**
 * Combined browse + write time (ms). Players share one clock for both:
 * picking a listing moves straight on to writing.
 */
export const FM_WRITE_DURATION_MS = 120_000;
/** Once this share of the room has sent a message… */
export const FM_RUSH_FRACTION = 0.75;
/** …whoever is still writing gets this long (if the clock had more left). */
export const FM_RUSH_REMAINING_MS = 30_000;
/** Messages already in flight when the clock hits zero still count. */
const FM_WRITE_GRACE_MS = 1_500;
/** Duration each message is revealed (ms). */
export const FM_REVEAL_ENTRY_MS = 9_500;
/** Within a reveal: the ad shows, "Buyer #n is typing…", then the message. */
export const FM_REVEAL_MESSAGE_AT_MS = 2_500;
/** Voting duration scaled by message count: clamp(30s, 15s + messageCount * 3s, 60s). */
export function fmVotingDurationMsFor(messageCount: number): number {
  const count = Number.isFinite(messageCount) ? Math.max(0, Math.floor(messageCount)) : 0;
  return Math.min(60, Math.max(30, 15 + count * 3)) * 1000;
}
/** Results display (ms). */
const FM_RESULTS_DISPLAY_MS = 15_000;
/** Number of items shown per round for selection. */
const FM_ITEMS_PER_ROUND = 16;

/** Points per vote received in funny messages mode. */
const FM_POINTS_PER_VOTE = 50;
/** Winner bonus for funny messages mode. */
const FM_WINNER_BONUS = 100;
/** Participation points for submitting a message. */
const FM_PARTICIPATION_POINTS = 25;

/** P5: the reactions a phone can send while a message is revealed. */
export const FM_REACTION_KINDS = ["ha", "savage", "cheap"] as const;
export type FmReactionKind = (typeof FM_REACTION_KINDS)[number];
/** One accepted reaction per player per this long… */
export const FM_REACTION_COOLDOWN_MS = 400;
/** …and at most this many per player per message. */
export const FM_REACTION_CAP_PER_ENTRY = 10;
/**
 * Reactions open with the message bubble (`FM_REVEAL_MESSAGE_AT_MS`), less
 * this much slack for a phone whose clock runs slightly ahead (the client
 * phase clock trusts server time within 750 ms).
 */
export const FM_REACTION_EARLY_MS = 1_000;

function isReactionKind(value: unknown): value is FmReactionKind {
  return typeof value === "string" && (FM_REACTION_KINDS as readonly string[]).includes(value);
}

function emptyReactionCounts(): Record<FmReactionKind, number> {
  return { ha: 0, savage: 0, cheap: 0 };
}

function reactionTotal(counts: Record<FmReactionKind, number>): number {
  return counts.ha + counts.savage + counts.cheap;
}

/**
 * Round count per mode (C): a Funny Messages round runs about 3–4 minutes,
 * so it plays 1–3 rounds where classic (under a minute a round) plays 3–10.
 * The class's own `minRounds`/`maxRounds` span both; `onLoad` clamps the
 * configured count to the selected mode's range.
 */
export const ROUND_RANGES: Record<"classic" | "funny_messages", { min: number; max: number; default: number }> = {
  classic: { min: 3, max: 10, default: 5 },
  funny_messages: { min: 1, max: 3, default: 2 },
};

// ── Item catalogue ────────────────────────────────────────────────────────────

export interface ItemCharacteristic {
  /** Display label, e.g. "Condition", "Brand", "Rarity". */
  label: string;
  /** Display value, e.g. "Mint", "Generic", "Common". */
  value: string;
  /** Multiplier applied to base price (e.g. 0.6 = 40% discount, 1.3 = 30% premium). */
  priceMultiplier: number;
}

export interface MarketItem {
  name: string;
  description: string;
  category: string;
  askingPrice: number;
  /**
   * The seller's hidden minimum as a share of the asking price — the single
   * source of the reserve (K). The clue chips players see are generated from
   * it (`generateCharacteristics`), so reading them is a real skill.
   */
  reserveFraction: number;
  imageHint: string; // client picture key (emoji map in games/shared/lowballMarketplace.ts)
}

// ── Characteristic pools for dynamic generation ──────────────────────────────

const CONDITION_VALUES: { value: string; multiplier: number }[] = [
  { value: "Mint / Sealed", multiplier: 1.4 },
  { value: "Excellent", multiplier: 1.2 },
  { value: "Good", multiplier: 1.0 },
  { value: "Fair — Some Wear", multiplier: 0.75 },
  { value: "Rough — Cosmetic Damage", multiplier: 0.55 },
  { value: "For Parts Only", multiplier: 0.3 },
];

const BRAND_VALUES: { value: string; multiplier: number }[] = [
  { value: "Premium Brand", multiplier: 1.35 },
  { value: "Name Brand", multiplier: 1.1 },
  { value: "Generic / Off-Brand", multiplier: 0.8 },
  { value: "Unbranded / Homemade", multiplier: 0.6 },
  { value: "Knockoff", multiplier: 0.45 },
];

const DEMAND_VALUES: { value: string; multiplier: number }[] = [
  { value: "Trending — High Demand", multiplier: 1.3 },
  { value: "Steady Demand", multiplier: 1.0 },
  { value: "Niche Interest", multiplier: 0.8 },
  { value: "Nobody Wants This", multiplier: 0.55 },
];

const AGE_VALUES: { value: string; multiplier: number }[] = [
  { value: "Brand New", multiplier: 1.25 },
  { value: "Like New (< 1 year)", multiplier: 1.1 },
  { value: "1-3 Years Old", multiplier: 0.9 },
  { value: "Vintage (5-20 years)", multiplier: 0.85 },
  { value: "Antique (20+ years)", multiplier: 1.15 },
];

const EXTRAS_VALUES: { value: string; multiplier: number }[] = [
  { value: "Comes With Accessories", multiplier: 1.15 },
  { value: "Original Box & Manual", multiplier: 1.1 },
  { value: "No Extras", multiplier: 0.95 },
  { value: "Missing Parts", multiplier: 0.7 },
];

const ALL_POOLS = [
  { label: "Condition", values: CONDITION_VALUES },
  { label: "Brand", values: BRAND_VALUES },
  { label: "Demand", values: DEMAND_VALUES },
  { label: "Age", values: AGE_VALUES },
  { label: "Extras", values: EXTRAS_VALUES },
];

/**
 * Generate plausible characteristics from a target reserve fraction.
 * Picks 2-3 characteristics whose combined multiplier product approximates
 * the target reserveFraction. Uses seeded randomization based on item name.
 */
function generateCharacteristics(item: MarketItem): ItemCharacteristic[] {
  // Simple hash of item name for deterministic but varied selection
  let hash = 0;
  for (let i = 0; i < item.name.length; i++) {
    hash = ((hash << 5) - hash + item.name.charCodeAt(i)) | 0;
  }
  const seeded = (n: number) => Math.abs((hash * (n + 1) * 2654435761) >>> 0) / 4294967296;

  const targetFraction = item.reserveFraction;
  const numTraits = targetFraction < 0.35 || targetFraction > 0.6 ? 3 : 2;

  // Shuffle pools deterministically and pick first N
  const poolOrder = ALL_POOLS.map((p, i) => ({ pool: p, sortKey: seeded(i) }))
    .sort((a, b) => a.sortKey - b.sortKey);
  const selectedPools = poolOrder.slice(0, numTraits);

  // For each selected pool, find the value whose multiplier, combined with others,
  // gets closest to the target fraction
  const characteristics: ItemCharacteristic[] = [];
  let remainingTarget = targetFraction;

  for (let p = 0; p < selectedPools.length; p++) {
    const pool = selectedPools[p].pool;
    const isLast = p === selectedPools.length - 1;

    if (isLast) {
      // Find the value closest to remaining target
      let best = pool.values[0];
      let bestDist = Math.abs(best.multiplier - remainingTarget);
      for (const v of pool.values) {
        const dist = Math.abs(v.multiplier - remainingTarget);
        if (dist < bestDist) {
          best = v;
          bestDist = dist;
        }
      }
      characteristics.push({ label: pool.label, value: best.value, priceMultiplier: best.multiplier });
    } else {
      // Pick a value that doesn't push too far from target
      // Target for this trait: nth root of remaining target
      const nthRoot = Math.pow(remainingTarget, 1 / (selectedPools.length - p));
      let best = pool.values[0];
      let bestDist = Math.abs(best.multiplier - nthRoot);
      for (const v of pool.values) {
        const dist = Math.abs(v.multiplier - nthRoot);
        if (dist < bestDist) {
          best = v;
          bestDist = dist;
        }
      }
      characteristics.push({ label: pool.label, value: best.value, priceMultiplier: best.multiplier });
      remainingTarget = remainingTarget / best.multiplier;
    }
  }

  return characteristics;
}

/**
 * The reserve price for an item: `askingPrice × reserveFraction`, kept between
 * 5% and 95% of the asking price so every round is winnable (a bid can be at
 * most the asking price) and never free.
 */
export function computeReserve(item: MarketItem): number {
  const fraction = Math.min(0.95, Math.max(0.05, item.reserveFraction));
  return Math.max(1, Math.round(item.askingPrice * fraction));
}

/** The clue chips shown for an item (2–3 traits that track its reserve). */
function getCharacteristics(item: MarketItem): ItemCharacteristic[] {
  return generateCharacteristics(item);
}

/**
 * Curated list of fake marketplace items. All items are family-friendly
 * and intentionally absurd to be humorous.
 */
export const ITEM_CATALOGUE: MarketItem[] = [
  {
    name: "Slightly Haunted Toaster",
    description: "Makes toast AND mysterious tapping sounds. Previous owner moved out suddenly.",
    category: "Appliances",
    askingPrice: 450,
    reserveFraction: 0.4,
    imageHint: "toaster",
  },
  {
    name: "Emotional Support Cactus",
    description: "Great listener. Has been through a lot. Comes with tiny sunglasses.",
    category: "Plants & Garden",
    askingPrice: 85,
    reserveFraction: 0.35,
    imageHint: "cactus",
  },
  {
    name: "Vintage Air Guitar (1987)",
    description: "Classic model. Played by a roadie who almost met a guy who knew Slash.",
    category: "Musical Instruments",
    askingPrice: 2500,
    reserveFraction: 0.5,
    imageHint: "guitar",
  },
  {
    name: "Mystery Box (DO NOT OPEN)",
    description: "Found in attic. Shakes occasionally. Probably fine.",
    category: "Collectibles",
    askingPrice: 999,
    reserveFraction: 0.3,
    imageHint: "box",
  },
  {
    name: "Used Invisibility Cloak",
    description: "Works perfectly — at least I think it's still here. FIRM on price.",
    category: "Clothing & Accessories",
    askingPrice: 5000,
    reserveFraction: 0.6,
    imageHint: "cloak",
  },
  {
    name: "Self-Driving Shopping Cart",
    description: "Always pulls to the left. Has a mind of its own. Literally.",
    category: "Vehicles",
    askingPrice: 1200,
    reserveFraction: 0.45,
    imageHint: "cart",
  },
  {
    name: "Artisanal Gravel (Organic)",
    description: "Hand-picked from a very specific part of my driveway. Gluten-free.",
    category: "Home & Garden",
    askingPrice: 175,
    reserveFraction: 0.5,
    imageHint: "gravel",
  },
  {
    name: "Pre-Chewed Gum Collection",
    description: "50 pieces. Various flavors. Sorted by color. A true connoisseur's lot.",
    category: "Collectibles",
    askingPrice: 300,
    reserveFraction: 0.35,
    imageHint: "gum",
  },
  {
    name: "WiFi-Enabled Rock",
    description: "It's a rock. With WiFi. Password is 'rocksolid123'. Range: 2 feet.",
    category: "Electronics",
    askingPrice: 799,
    reserveFraction: 0.4,
    imageHint: "rock",
  },
  {
    name: "Left Shoe (Just One)",
    description: "Size 11. The right one is listed separately. Bundle discount available.",
    category: "Clothing & Accessories",
    askingPrice: 60,
    reserveFraction: 0.5,
    imageHint: "shoe",
  },
  {
    name: "Certified Pre-Owned Cloud",
    description: "Cumulus model. Slight drizzle issue. No warranty. Delivery not included.",
    category: "Outdoor",
    askingPrice: 10000,
    reserveFraction: 0.55,
    imageHint: "cloud",
  },
  {
    name: "Antique Dial-Up Modem",
    description: "Authentic 56k experience. Free AOL trial CD included. Makes great sounds.",
    category: "Electronics",
    askingPrice: 350,
    reserveFraction: 0.4,
    imageHint: "modem",
  },
  {
    name: "Professional Bubble Wrap (Popped)",
    description: "All bubbles pre-popped for your convenience. Great for... packing?",
    category: "Office Supplies",
    askingPrice: 50,
    reserveFraction: 0.3,
    imageHint: "bubble-wrap",
  },
  {
    name: "Glow-in-the-Dark Sunscreen",
    description: "SPF 5000. Defeats the purpose but looks amazing at raves.",
    category: "Health & Beauty",
    askingPrice: 220,
    reserveFraction: 0.45,
    imageHint: "sunscreen",
  },
  {
    name: "Time Machine (Parts Only)",
    description: "Missing flux capacitor. Some assembly required. Sold as-is, when-is.",
    category: "Vehicles",
    askingPrice: 8800,
    reserveFraction: 0.5,
    imageHint: "time-machine",
  },
  {
    name: "Pet-Friendly Volcano Model",
    description: "1:200 scale. Erupts on Tuesdays. Cat seems to enjoy it.",
    category: "Toys & Games",
    askingPrice: 650,
    reserveFraction: 0.4,
    imageHint: "volcano",
  },
  {
    name: "Unlimited Pasta Pass (Expired)",
    description: "Expired 2019 but still smells faintly of breadsticks. Sentimental value.",
    category: "Food & Dining",
    askingPrice: 500,
    reserveFraction: 0.35,
    imageHint: "pasta",
  },
  {
    name: "Training Sword (Pool Noodle)",
    description: "Battle-tested at 47 backyard duels. Undefeated champion's weapon.",
    category: "Sporting Goods",
    askingPrice: 95,
    reserveFraction: 0.5,
    imageHint: "noodle",
  },
  {
    name: "Map to Buried Treasure",
    description: "X marks the spot. Treasure not guaranteed. Map is definitely real paper.",
    category: "Collectibles",
    askingPrice: 3000,
    reserveFraction: 0.45,
    imageHint: "map",
  },
  {
    name: "Noise-Cancelling Earmuffs for Dogs",
    description: "Because your dog deserves peace too. One size fits most breeds.",
    category: "Pet Supplies",
    askingPrice: 280,
    reserveFraction: 0.5,
    imageHint: "earmuffs",
  },
  {
    name: "1998 Project Drift Missile",
    description: "Starts on the third prayer. Includes zip ties and unmatched rims.",
    category: "Cars & Trucks",
    askingPrice: 6400,
    reserveFraction: 0.45,
    imageHint: "car",
  },
  {
    name: "Snowmobile (Mostly Winterized)",
    description: "Fast, loud, and occasionally points itself at trees.",
    category: "ATV / Snowmobile",
    askingPrice: 5200,
    reserveFraction: 0.5,
    imageHint: "snowmobile",
  },
  {
    name: "Mud-Covered Quad",
    description: "Never washed to preserve authenticity and horsepower.",
    category: "ATV / Quad",
    askingPrice: 4300,
    reserveFraction: 0.5,
    imageHint: "quad",
  },
  {
    name: "Lift Kit (No Truck Included)",
    description: "For when your suspension needs to see over your ego.",
    category: "Auto Parts",
    askingPrice: 1600,
    reserveFraction: 0.4,
    imageHint: "lift-kit",
  },
  {
    name: "Garage Fridge (Beer-Patina Edition)",
    description: "Runs cold and has exactly one shelf that still believes in itself.",
    category: "Appliances",
    askingPrice: 420,
    reserveFraction: 0.35,
    imageHint: "fridge",
  },
  {
    name: "Weight Bench + Broken Dreams",
    description: "Bench is solid. Motivation sold separately.",
    category: "Fitness",
    askingPrice: 350,
    reserveFraction: 0.45,
    imageHint: "bench",
  },
  {
    name: "Tactical Flashlight (Blinds Satellites)",
    description: "Three brightness modes: bright, brighter, and legal issues.",
    category: "Outdoors",
    askingPrice: 180,
    reserveFraction: 0.4,
    imageHint: "flashlight",
  },
  {
    name: "Bass Boat (Trailer Included, Fish Not Included)",
    description: "Seats three dads and one cooler full of ambition.",
    category: "Boats",
    askingPrice: 9800,
    reserveFraction: 0.55,
    imageHint: "boat",
  },
  {
    name: "Pressure Washer (Neighborhood Menace)",
    description: "Powerful enough to erase your driveway and your memories.",
    category: "Tools",
    askingPrice: 700,
    reserveFraction: 0.45,
    imageHint: "washer",
  },
  {
    name: "Gaming Chair With Racing Stripes",
    description: "Adds +15% cornering speed in all first-person shooters.",
    category: "Gaming",
    askingPrice: 260,
    reserveFraction: 0.4,
    imageHint: "chair",
  },
  {
    name: "Mystery Toolbox",
    description: "Every drawer is a side quest. Includes 37 identical sockets.",
    category: "Tools",
    askingPrice: 500,
    reserveFraction: 0.4,
    imageHint: "toolbox",
  },
  {
    name: "Chainsaw (Starts Eventually)",
    description: "Great for wood, vibes, and startling the cul-de-sac.",
    category: "Outdoor Power",
    askingPrice: 390,
    reserveFraction: 0.45,
    imageHint: "chainsaw",
  },
  {
    name: "Collector's Mini Dirt Bike",
    description: "Tiny bike, huge confidence. Excellent for driveway chaos.",
    category: "Motorcycles",
    askingPrice: 2100,
    reserveFraction: 0.5,
    imageHint: "dirt-bike",
  },
  {
    name: "Smoker Grill (Brisket Veteran)",
    description: "Has fed a fantasy football league for seven seasons.",
    category: "Outdoor Cooking",
    askingPrice: 850,
    reserveFraction: 0.5,
    imageHint: "grill",
  },
  {
    name: "GoPro From 2014",
    description: "Captured every bad idea in glorious 720p.",
    category: "Electronics",
    askingPrice: 140,
    reserveFraction: 0.35,
    imageHint: "camera",
  },
  {
    name: "Truck Bed Tent",
    description: "Camping for people who miss tailgates when they sleep.",
    category: "Camping",
    askingPrice: 220,
    reserveFraction: 0.4,
    imageHint: "tent",
  },
  {
    name: "Fishing Kayak (Stealth Mode)",
    description: "Low profile. High chance of buying more gear afterward.",
    category: "Fishing",
    askingPrice: 780,
    reserveFraction: 0.45,
    imageHint: "kayak",
  },
  {
    name: "Vintage Subwoofer Box",
    description: "Turns every traffic light into a seismic event.",
    category: "Car Audio",
    askingPrice: 480,
    reserveFraction: 0.45,
    imageHint: "subwoofer",
  },
  {
    name: "Emotional Support Anvil",
    description: "Heavy but reassuring. Therapist says it's fine.",
    category: "Wellness",
    askingPrice: 275,
    reserveFraction: 0.45,
    imageHint: "anvil",
  },
  {
    name: "Pre-Owned Trampoline (No Bounce)",
    description: "Springs are decorative. Great for standing on sadly.",
    category: "Sporting Goods",
    askingPrice: 180,
    reserveFraction: 0.35,
    imageHint: "trampoline",
  },
  {
    name: "Artisanal Doorknob Collection",
    description: "47 doorknobs. No doors. That's your problem.",
    category: "Collectibles",
    askingPrice: 625,
    reserveFraction: 0.5,
    imageHint: "doorknob",
  },
  {
    name: "Bluetooth Shovel",
    description: "Pairs with your phone. Does not help with digging.",
    category: "Tools",
    askingPrice: 349,
    reserveFraction: 0.4,
    imageHint: "shovel",
  },
  {
    name: "Inflatable Bookshelf",
    description: "Holds up to 3 paperbacks before achieving liftoff.",
    category: "Home & Garden",
    askingPrice: 89,
    reserveFraction: 0.55,
    imageHint: "balloon",
  },
  {
    name: "Haunted Treadmill",
    description: "Runs by itself at 3 AM. Great cardio if you can catch it.",
    category: "Fitness",
    askingPrice: 1200,
    reserveFraction: 0.35,
    imageHint: "treadmill",
  },
  {
    name: "Map to Nowhere",
    description: "Extremely detailed. Leads to a Denny's parking lot.",
    category: "Outdoor",
    askingPrice: 45,
    reserveFraction: 0.6,
    imageHint: "compass",
  },
  {
    name: "Secondhand Fog Machine",
    description: "Makes any room feel like a middle school dance.",
    category: "Electronics",
    askingPrice: 150,
    reserveFraction: 0.5,
    imageHint: "fog",
  },
  {
    name: "Uranium Glass Punch Bowl",
    description: "Glows under blacklight. Probably fine. Probably.",
    category: "Collectibles",
    askingPrice: 3200,
    reserveFraction: 0.45,
    imageHint: "punchbowl",
  },
  {
    name: "Solar-Powered Flashlight (Indoor Use Only)",
    description: "Works great outside, which defeats the purpose.",
    category: "Tools",
    askingPrice: 65,
    reserveFraction: 0.4,
    imageHint: "lantern",
  },
  {
    name: "Taxidermied Roomba",
    description: "It lived a full life vacuuming under couches. Now it's art.",
    category: "Home & Garden",
    askingPrice: 525,
    reserveFraction: 0.5,
    imageHint: "roomba",
  },
  {
    name: "Left-Handed Smoke Shifter",
    description: "Essential camping gear. Ask any Eagle Scout.",
    category: "Outdoor",
    askingPrice: 40,
    reserveFraction: 0.7,
    imageHint: "smoke",
  },
  {
    name: "Vintage Typewriter (Caps Lock Only)",
    description: "EVERYTHING YOU WRITE SOUNDS VERY URGENT.",
    category: "Office",
    askingPrice: 890,
    reserveFraction: 0.4,
    imageHint: "typewriter",
  },
  {
    name: "Slightly Used Parachute",
    description: "Only opened once. Seller moving slowly but alive.",
    category: "Sporting Goods",
    askingPrice: 500,
    reserveFraction: 0.3,
    imageHint: "parachute",
  },
  {
    name: "Grandfather Clock (Judges You)",
    description: "Ticks disapprovingly. Bongs at inconvenient moments.",
    category: "Home & Garden",
    askingPrice: 4500,
    reserveFraction: 0.35,
    imageHint: "clock",
  },
  {
    name: "Discount Hot Tub (No Heat)",
    description: "It's a tub. Bring your own hot.",
    category: "Home & Garden",
    askingPrice: 2800,
    reserveFraction: 0.3,
    imageHint: "hottub",
  },
  {
    name: "Suspiciously Cheap Grand Piano",
    description: "Plays beautifully. Do NOT look inside.",
    category: "Musical Instruments",
    askingPrice: 8500,
    reserveFraction: 0.35,
    imageHint: "piano",
  },
  {
    name: "Weighted Blanket of Existential Dread",
    description: "40 lbs. Like a hug from the void. Machine washable.",
    category: "Home & Garden",
    askingPrice: 199,
    reserveFraction: 0.55,
    imageHint: "blanket",
  },
  {
    name: "Telescope (Points Down)",
    description: "Perfect for looking at ants in incredible detail.",
    category: "Electronics",
    askingPrice: 375,
    reserveFraction: 0.45,
    imageHint: "telescope",
  },
  {
    name: "Exercise Bike to Nowhere",
    description: "0 miles traveled in 6 years. Excellent clothes hanger.",
    category: "Fitness",
    askingPrice: 950,
    reserveFraction: 0.3,
    imageHint: "bicycle",
  },
  {
    name: "Sentient Lawn Gnome",
    description: "Eyes follow you. Neighbors report hearing whistling.",
    category: "Home & Garden",
    askingPrice: 120,
    reserveFraction: 0.6,
    imageHint: "gnome",
  },
  {
    name: "Noise-Canceling Earplugs (Too Effective)",
    description: "Missed 4 fire alarms and a divorce. Selling for safety.",
    category: "Electronics",
    askingPrice: 55,
    reserveFraction: 0.5,
    imageHint: "earplug",
  },
  {
    name: "Artisan Gravel (Organic)",
    description: "Hand-selected pebbles. Each one has a name.",
    category: "Home & Garden",
    askingPrice: 250,
    reserveFraction: 0.65,
    imageHint: "pebble",
  },
  {
    name: "Motorcycle Sidecar (No Motorcycle)",
    description: "Great for sitting in your driveway looking wistful.",
    category: "Vehicles",
    askingPrice: 1400,
    reserveFraction: 0.4,
    imageHint: "sidecar",
  },
  {
    name: "Reverse Microwave",
    description: "Makes hot food cold in seconds. AKA a mini fridge with branding.",
    category: "Appliances",
    askingPrice: 425,
    reserveFraction: 0.5,
    imageHint: "microwave",
  },
  {
    name: "Decorative Ladder (Structural Anxiety)",
    description: "Leans against the wall. Cannot be climbed. Very Pinterest.",
    category: "Home & Garden",
    askingPrice: 175,
    reserveFraction: 0.55,
    imageHint: "ladder",
  },
  {
    name: "Pet Rock 2.0",
    description: "Now with USB-C charging. Still does nothing.",
    category: "Electronics",
    askingPrice: 99,
    reserveFraction: 0.6,
    imageHint: "gem",
  },
  {
    name: "Accordion (Haunted, B-Flat Only)",
    description: "Plays itself on windy nights. Neighbors hate this listing.",
    category: "Musical Instruments",
    askingPrice: 650,
    reserveFraction: 0.4,
    imageHint: "accordion",
  },
  {
    name: "Industrial Ceiling Fan",
    description: "Rated for warehouses. You have an apartment. I believe in you.",
    category: "Home & Garden",
    askingPrice: 2200,
    reserveFraction: 0.35,
    imageHint: "fan",
  },
  {
    name: "Mystery Jar of Screws",
    description: "At least 300 screws. None of them match anything.",
    category: "Tools",
    askingPrice: 25,
    reserveFraction: 0.7,
    imageHint: "screw",
  },
  {
    name: "Canoe with Screen Door Bottom",
    description: "Sinks beautifully. Great conversation piece on land.",
    category: "Outdoor",
    askingPrice: 600,
    reserveFraction: 0.35,
    imageHint: "canoe",
  },
  {
    name: "Life-Size Cardboard Celebrity",
    description: "Won't say who. You'll know when you see it. No returns.",
    category: "Collectibles",
    askingPrice: 75,
    reserveFraction: 0.5,
    imageHint: "cutout",
  },
  {
    name: "Drone (Afraid of Heights)",
    description: "Hovers at 18 inches max. Great for filming shoes.",
    category: "Electronics",
    askingPrice: 1800,
    reserveFraction: 0.35,
    imageHint: "drone",
  },
  {
    name: "Cast Iron Yoga Mat",
    description: "Indestructible. Weighs 60 lbs. Namaste.",
    category: "Fitness",
    askingPrice: 340,
    reserveFraction: 0.45,
    imageHint: "mat",
  },
  {
    name: "Aquarium (Fish Sold Separately, Forever)",
    description: "We will never sell you fish. Just the tank. Accept it.",
    category: "Pets",
    askingPrice: 475,
    reserveFraction: 0.5,
    imageHint: "aquarium",
  },
  {
    name: "Recliner That Won't Recline",
    description: "Stuck at 90 degrees. Promotes excellent posture and regret.",
    category: "Furniture",
    askingPrice: 320,
    reserveFraction: 0.4,
    imageHint: "recliner",
  },
  {
    name: "Vintage Rotary Phone (No Dial Tone)",
    description: "Perfect for slamming down dramatically after arguments.",
    category: "Collectibles",
    askingPrice: 185,
    reserveFraction: 0.55,
    imageHint: "phone",
  },
  {
    name: "Portable Sundial",
    description: "Accurate twice a day. Requires sun, patience, and low standards.",
    category: "Outdoor",
    askingPrice: 60,
    reserveFraction: 0.65,
    imageHint: "sundial",
  },
  {
    name: "Electric Unicycle (Square Wheel Edition)",
    description: "Limited run prototype. The bumps are a feature.",
    category: "Vehicles",
    askingPrice: 3400,
    reserveFraction: 0.3,
    imageHint: "unicycle",
  },
  {
    name: "Bag of Wind",
    description: "Collected from the top of a very tall hill. Non-refundable.",
    category: "Outdoor",
    askingPrice: 30,
    reserveFraction: 0.7,
    imageHint: "wind",
  },
  {
    name: "Deep Fryer (Lightly Cursed)",
    description: "Everything comes out perfect but shaped like a pentagon.",
    category: "Appliances",
    askingPrice: 225,
    reserveFraction: 0.5,
    imageHint: "fryer",
  },
  {
    name: "Professional Bubble Level (Always Slightly Off)",
    description: "Every shelf you hang will have character.",
    category: "Tools",
    askingPrice: 35,
    reserveFraction: 0.6,
    imageHint: "level",
  },
  {
    name: "Binoculars (One Lens Missing)",
    description: "Monocular? No. Broken binoculars. Know the difference.",
    category: "Outdoor",
    askingPrice: 110,
    reserveFraction: 0.45,
    imageHint: "binoculars",
  },
  {
    name: "15,000-Piece Jigsaw Puzzle (14,997 Pieces)",
    description: "Three pieces missing. Which three? That's the real puzzle.",
    category: "Games & Toys",
    askingPrice: 85,
    reserveFraction: 0.55,
    imageHint: "puzzle",
  },
  {
    name: "Smart Toilet Seat (Too Smart)",
    description: "Gives unsolicited health advice. Knows your schedule.",
    category: "Home & Garden",
    askingPrice: 15000,
    reserveFraction: 0.3,
    imageHint: "toilet",
  },

  // ── Batch 2: 100 additional items ────────────────────────────────

  {
    name: "Roomba With Attitude",
    description: "Cleans when it feels like it. Judges your floor plan.",
    category: "Appliances",
    askingPrice: 680,
    reserveFraction: 0.45,
    imageHint: "roomba2",
  },
  {
    name: "Cursed Waffle Iron",
    description: "All waffles come out shaped like Abraham Lincoln. Every. Single. One.",
    category: "Appliances",
    askingPrice: 195,
    reserveFraction: 0.5,
    imageHint: "waffle",
  },
  {
    name: "Broken Compass (Points to Taco Bell)",
    description: "Not north. Not south. Just Taco Bell. Every time.",
    category: "Outdoor",
    askingPrice: 40,
    reserveFraction: 0.65,
    imageHint: "compass2",
  },
  {
    name: "Trampoline (Assembly Required, Instructions Lost)",
    description: "750 bolts, 40 springs, zero guidance. Godspeed.",
    category: "Sporting Goods",
    askingPrice: 380,
    reserveFraction: 0.35,
    imageHint: "trampoline2",
  },
  {
    name: "Inflatable Hot Tub (Deflatable Trust Issues)",
    description: "Holds water for approximately 45 minutes. Then surprise.",
    category: "Home & Garden",
    askingPrice: 1500,
    reserveFraction: 0.3,
    imageHint: "pool",
  },
  {
    name: "Projector (720p, 72 Lumens)",
    description: "Best viewed in a cave. With your eyes closed. Actually just imagine a movie.",
    category: "Electronics",
    askingPrice: 550,
    reserveFraction: 0.35,
    imageHint: "projector",
  },
  {
    name: "Vintage Flip Phone (T9 Legend)",
    description: "Texts take 4 minutes each. Builds character and finger strength.",
    category: "Electronics",
    askingPrice: 75,
    reserveFraction: 0.6,
    imageHint: "flip-phone",
  },
  {
    name: "Decorative Sword (Butter Knife Sharp)",
    description: "Mall ninja starter kit. Terrifies nobody.",
    category: "Collectibles",
    askingPrice: 320,
    reserveFraction: 0.4,
    imageHint: "sword",
  },
  {
    name: "Skateboard (One Wheel Missing)",
    description: "Three wheels. Infinite style. Hospital not included.",
    category: "Sporting Goods",
    askingPrice: 95,
    reserveFraction: 0.45,
    imageHint: "skateboard",
  },
  {
    name: "Desktop Globe (Flat Earth Edition)",
    description: "It's a disc. On a stand. For the discerning geography denier.",
    category: "Collectibles",
    askingPrice: 420,
    reserveFraction: 0.4,
    imageHint: "globe",
  },
  {
    name: "Camping Hammock (Weight Limit: 80 lbs)",
    description: "Perfect for children, cats, or your delusions about your weight.",
    category: "Outdoor",
    askingPrice: 55,
    reserveFraction: 0.55,
    imageHint: "hammock",
  },
  {
    name: "Air Purifier (Adds Personality to Air)",
    description: "Doesn't purify. Just makes your air smell like cedar and ambition.",
    category: "Appliances",
    askingPrice: 300,
    reserveFraction: 0.5,
    imageHint: "purifier",
  },
  {
    name: "Magnetic Spice Rack (Spices Launch at 3 AM)",
    description: "Magnets weaken over time. Cumin becomes a projectile. You've been warned.",
    category: "Home & Garden",
    askingPrice: 65,
    reserveFraction: 0.6,
    imageHint: "spice-rack",
  },
  {
    name: "Karaoke Machine (One Song Only)",
    description: "It only plays 'My Heart Will Go On.' Permanently. No off switch.",
    category: "Electronics",
    askingPrice: 250,
    reserveFraction: 0.4,
    imageHint: "karaoke",
  },
  {
    name: "Mannequin Head (Uncomfortably Realistic)",
    description: "Excellent for wig display or traumatizing houseguests.",
    category: "Collectibles",
    askingPrice: 110,
    reserveFraction: 0.5,
    imageHint: "mannequin",
  },
  {
    name: "Bread Maker (Makes Everything Except Bread)",
    description: "Hockey pucks, doorstops, regret. Never bread.",
    category: "Appliances",
    askingPrice: 175,
    reserveFraction: 0.45,
    imageHint: "bread",
  },
  {
    name: "VHS Rewinder (Dolphin-Shaped)",
    description: "Be kind, rewind. With style. And a cetacean.",
    category: "Electronics",
    askingPrice: 45,
    reserveFraction: 0.7,
    imageHint: "vhs",
  },
  {
    name: "Giant Beanbag Chair (Impossible to Exit)",
    description: "You will sit down once. You will never get up. This is your life now.",
    category: "Furniture",
    askingPrice: 400,
    reserveFraction: 0.4,
    imageHint: "beanbag",
  },
  {
    name: "Lava Lamp (Lava Not Included)",
    description: "It's just a lamp. The lava is aspirational.",
    category: "Home & Garden",
    askingPrice: 55,
    reserveFraction: 0.6,
    imageHint: "lava-lamp",
  },
  {
    name: "Megaphone (Permanently Set to Max)",
    description: "NO VOLUME CONTROL. GREAT FOR LIBRARIES.",
    category: "Electronics",
    askingPrice: 130,
    reserveFraction: 0.45,
    imageHint: "megaphone",
  },
  {
    name: "Portable Generator (Louder Than a Jet Engine)",
    description: "Powers one lightbulb. Wakes entire neighborhood.",
    category: "Tools",
    askingPrice: 2200,
    reserveFraction: 0.35,
    imageHint: "generator",
  },
  {
    name: "Tandem Bicycle (Seats Face Opposite Ways)",
    description: "Requires cooperation, trust, and accepting you'll go nowhere.",
    category: "Sporting Goods",
    askingPrice: 850,
    reserveFraction: 0.4,
    imageHint: "tandem",
  },
  {
    name: "Dehydrated Water (Just Add Water)",
    description: "Revolutionary. Empty jar included.",
    category: "Food & Dining",
    askingPrice: 15,
    reserveFraction: 0.7,
    imageHint: "water-bottle",
  },
  {
    name: "Rubber Duck Army (500 Count)",
    description: "They watch. They wait. Perfect for bathtubs or psychological warfare.",
    category: "Toys & Games",
    askingPrice: 200,
    reserveFraction: 0.55,
    imageHint: "rubber-duck",
  },
  {
    name: "Alarm Clock That Runs Away",
    description: "You have to chase it to turn it off. Cardio AND punctuality.",
    category: "Electronics",
    askingPrice: 90,
    reserveFraction: 0.5,
    imageHint: "alarm",
  },
  {
    name: "Cast Iron Skillet (Seasoned With Secrets)",
    description: "Grandma's recipe is literally baked in. We think it's beef stew.",
    category: "Home & Garden",
    askingPrice: 225,
    reserveFraction: 0.55,
    imageHint: "skillet",
  },
  {
    name: "Standing Desk (Can't Sit Back Down)",
    description: "Motorized lift broke. Welcome to standing. Forever.",
    category: "Furniture",
    askingPrice: 950,
    reserveFraction: 0.3,
    imageHint: "desk",
  },
  {
    name: "Pet Hamster Wheel (Human-Sized)",
    description: "5 ft diameter. For when the gym is too mainstream.",
    category: "Fitness",
    askingPrice: 1800,
    reserveFraction: 0.35,
    imageHint: "hamster-wheel",
  },
  {
    name: "Bluetooth Speaker (Stuck on Maximum Bass)",
    description: "Every song sounds like an earthquake at a nightclub.",
    category: "Electronics",
    askingPrice: 180,
    reserveFraction: 0.45,
    imageHint: "speaker",
  },
  {
    name: "Antique Butter Churn",
    description: "Makes butter in only 4 hours. Or buy it for $3. Your call.",
    category: "Collectibles",
    askingPrice: 475,
    reserveFraction: 0.45,
    imageHint: "churn",
  },
  {
    name: "Garden Hose (50% Kink)",
    description: "Water goes everywhere except where you point it.",
    category: "Home & Garden",
    askingPrice: 35,
    reserveFraction: 0.6,
    imageHint: "hose",
  },
  {
    name: "Espresso Machine (Makes Anxiety)",
    description: "12 bars of pressure. 12 bars of existential dread.",
    category: "Appliances",
    askingPrice: 1400,
    reserveFraction: 0.4,
    imageHint: "espresso",
  },
  {
    name: "Disco Ball (Doesn't Stop Spinning)",
    description: "Plugged it in 2019. Still going. Send help or a DJ.",
    category: "Home & Garden",
    askingPrice: 125,
    reserveFraction: 0.55,
    imageHint: "disco",
  },
  {
    name: "Metal Detector (Only Finds Disappointment)",
    description: "Beeps for bottle caps exclusively. 47 so far.",
    category: "Outdoor",
    askingPrice: 600,
    reserveFraction: 0.35,
    imageHint: "detector",
  },
  {
    name: "Treadmill Desk (Now With Bruises)",
    description: "Work and walk. Fall and email your boss from the floor.",
    category: "Fitness",
    askingPrice: 1100,
    reserveFraction: 0.35,
    imageHint: "treadmill-desk",
  },
  {
    name: "Vintage Lunchbox (Still Smells Like 1994)",
    description: "Power Rangers thermos included. Mayo stain is permanent.",
    category: "Collectibles",
    askingPrice: 85,
    reserveFraction: 0.55,
    imageHint: "lunchbox",
  },
  {
    name: "3D Printer (Only Prints Cubes)",
    description: "We've tried everything. It only makes cubes. Lovely cubes though.",
    category: "Electronics",
    askingPrice: 900,
    reserveFraction: 0.35,
    imageHint: "printer",
  },
  {
    name: "Pogo Stick (Spring-Loaded to the Moon)",
    description: "First bounce goes 8 feet. No one has attempted a second.",
    category: "Sporting Goods",
    askingPrice: 150,
    reserveFraction: 0.45,
    imageHint: "pogo",
  },
  {
    name: "Crystal Ball (Shows Only Traffic Reports)",
    description: "Foresaw 12 fender benders. Zero lottery numbers.",
    category: "Collectibles",
    askingPrice: 750,
    reserveFraction: 0.4,
    imageHint: "crystal",
  },
  {
    name: "Instant Pot (Judges Your Recipes)",
    description: "Display reads 'Really?' every time you add cheese.",
    category: "Appliances",
    askingPrice: 160,
    reserveFraction: 0.55,
    imageHint: "instant-pot",
  },
  {
    name: "Antique Sewing Machine (Possessed by a Seamstress)",
    description: "Sews by itself at midnight. Only makes doilies.",
    category: "Collectibles",
    askingPrice: 1200,
    reserveFraction: 0.4,
    imageHint: "sewing",
  },
  {
    name: "Electric Scooter (Top Speed: Walking)",
    description: "Slower than your legs but 10x louder.",
    category: "Vehicles",
    askingPrice: 450,
    reserveFraction: 0.35,
    imageHint: "scooter",
  },
  {
    name: "Fidget Spinner Collection (2017 Peak Investment)",
    description: "437 spinners. Worth millions someday. Probably. Maybe.",
    category: "Collectibles",
    askingPrice: 2000,
    reserveFraction: 0.3,
    imageHint: "spinner",
  },
  {
    name: "Snow Globe (Wrong City Inside)",
    description: "Says Paris. That's clearly a Walmart. Still shakes nicely.",
    category: "Collectibles",
    askingPrice: 30,
    reserveFraction: 0.65,
    imageHint: "snowglobe",
  },
  {
    name: "Baby Monitor (Picks Up Radio Stations)",
    description: "Great for monitoring babies. Also plays classic rock at 2 AM.",
    category: "Electronics",
    askingPrice: 120,
    reserveFraction: 0.45,
    imageHint: "monitor",
  },
  {
    name: "Pool Table (Slightly Downhill)",
    description: "All balls roll to one corner. Speed round every game.",
    category: "Games & Toys",
    askingPrice: 3500,
    reserveFraction: 0.35,
    imageHint: "pool-table",
  },
  {
    name: "Solar Panel (Works at Night*)",
    description: "*It doesn't. Marketing was aspirational. Day use only.",
    category: "Electronics",
    askingPrice: 800,
    reserveFraction: 0.4,
    imageHint: "solar",
  },
  {
    name: "Singing Fish (Won't Stop)",
    description: "Take My Breath Away, 24/7. Batteries are welded in.",
    category: "Home & Garden",
    askingPrice: 45,
    reserveFraction: 0.6,
    imageHint: "fish",
  },
  {
    name: "Velvet Painting (Dogs Playing Poker)",
    description: "The bulldog is bluffing. I've watched for years.",
    category: "Art",
    askingPrice: 350,
    reserveFraction: 0.5,
    imageHint: "painting",
  },
  {
    name: "Fog Horn (For Indoor Use)",
    description: "Clear a room in 0.3 seconds. Thanksgiving tested.",
    category: "Outdoor",
    askingPrice: 95,
    reserveFraction: 0.55,
    imageHint: "foghorn",
  },
  {
    name: "Portable Air Conditioner (Heats Room Instead)",
    description: "The exhaust hose is a suggestion. Your room is now a sauna.",
    category: "Appliances",
    askingPrice: 550,
    reserveFraction: 0.35,
    imageHint: "ac-unit",
  },
  {
    name: "Turntable (Plays Everything Backwards)",
    description: "Vinyl purists hate this one trick. Satanic messages may vary.",
    category: "Electronics",
    askingPrice: 425,
    reserveFraction: 0.4,
    imageHint: "turntable",
  },
  {
    name: "Electric Blanket (One Temperature: Inferno)",
    description: "Setting 1 is broil. There is no setting 2.",
    category: "Home & Garden",
    askingPrice: 80,
    reserveFraction: 0.55,
    imageHint: "e-blanket",
  },
  {
    name: "Skateboard Ramp (Ambition-Sized)",
    description: "12 feet tall. You are 5'8\". This will end well.",
    category: "Sporting Goods",
    askingPrice: 600,
    reserveFraction: 0.4,
    imageHint: "ramp",
  },
  {
    name: "Taxidermied Pigeon",
    description: "Majestic. Unsettling. Conversation-starting. All three at once.",
    category: "Collectibles",
    askingPrice: 275,
    reserveFraction: 0.45,
    imageHint: "pigeon",
  },
  {
    name: "Robot Vacuum (Goes Rogue)",
    description: "Escaped twice. Found at neighbor's house both times.",
    category: "Appliances",
    askingPrice: 500,
    reserveFraction: 0.4,
    imageHint: "vacuum",
  },
  {
    name: "Neon Sign (Says 'OPEN' — For Your Bedroom)",
    description: "Business is booming. Or your spouse is confused.",
    category: "Home & Garden",
    askingPrice: 150,
    reserveFraction: 0.55,
    imageHint: "neon",
  },
  {
    name: "Punching Bag (Punches Back)",
    description: "Spring-loaded counterweight. Not a defect. A feature.",
    category: "Fitness",
    askingPrice: 280,
    reserveFraction: 0.45,
    imageHint: "punching-bag",
  },
  {
    name: "Watering Can (Leaks From Every Surface)",
    description: "Innovative 360-degree watering technology. Patent pending.",
    category: "Home & Garden",
    askingPrice: 20,
    reserveFraction: 0.7,
    imageHint: "watering-can",
  },
  {
    name: "Bidet Attachment (Pressure Washer Mode)",
    description: "One setting. That setting is 'orbital launch.'",
    category: "Home & Garden",
    askingPrice: 340,
    reserveFraction: 0.4,
    imageHint: "bidet",
  },
  {
    name: "Bean Bag Toss Set (Bags Filled With Actual Beans)",
    description: "Sprouting has begun. This is now a garden game. Literally.",
    category: "Games & Toys",
    askingPrice: 65,
    reserveFraction: 0.55,
    imageHint: "cornhole",
  },
  {
    name: "Vintage Toaster Oven (Cooks Unevenly on Purpose)",
    description: "One side golden, one side frozen. Chaos in every bite.",
    category: "Appliances",
    askingPrice: 110,
    reserveFraction: 0.5,
    imageHint: "toaster-oven",
  },
  {
    name: "Walkie-Talkies (Same Channel as Airport)",
    description: "Accidentally guided two planes last Tuesday.",
    category: "Electronics",
    askingPrice: 55,
    reserveFraction: 0.55,
    imageHint: "walkie",
  },
  {
    name: "Electric Fireplace (Alarmingly Realistic)",
    description: "Neighbors called 911 twice. Firefighters gave it 5 stars.",
    category: "Home & Garden",
    askingPrice: 700,
    reserveFraction: 0.45,
    imageHint: "fireplace",
  },
  {
    name: "Selfie Stick (10 Feet Long)",
    description: "For when you need to be in the photo from across the street.",
    category: "Electronics",
    askingPrice: 40,
    reserveFraction: 0.6,
    imageHint: "selfie-stick",
  },
  {
    name: "Inflatable Dinosaur Costume",
    description: "Perfect for job interviews, grocery runs, and first dates.",
    category: "Clothing & Accessories",
    askingPrice: 75,
    reserveFraction: 0.6,
    imageHint: "dino",
  },
  {
    name: "Miniature Horse Saddle (No Miniature Horse)",
    description: "Fits large dogs. They won't cooperate, but it fits.",
    category: "Pet Supplies",
    askingPrice: 190,
    reserveFraction: 0.45,
    imageHint: "saddle",
  },
  {
    name: "Leaf Blower (Hurricane Setting)",
    description: "Moved leaves, lawn chairs, and a small child.",
    category: "Outdoor Power",
    askingPrice: 350,
    reserveFraction: 0.45,
    imageHint: "leaf-blower",
  },
  {
    name: "Grow Light (Neighbors Are Suspicious)",
    description: "For tomatoes. JUST tomatoes. Stop asking.",
    category: "Home & Garden",
    askingPrice: 275,
    reserveFraction: 0.5,
    imageHint: "grow-light",
  },
  {
    name: "Parking Meter (Functional, Stolen? No.)",
    description: "Found it. In a field. Accepts quarters. Ask no questions.",
    category: "Collectibles",
    askingPrice: 500,
    reserveFraction: 0.35,
    imageHint: "meter",
  },
  {
    name: "Typewriter Keyboard for Computer",
    description: "Clack clack clack. Coworkers will love you. Or not.",
    category: "Electronics",
    askingPrice: 220,
    reserveFraction: 0.5,
    imageHint: "keyboard",
  },
  {
    name: "Lawn Mower (Self-Propelled Into the Hedge)",
    description: "Goes forward aggressively. Steering is optional.",
    category: "Outdoor Power",
    askingPrice: 450,
    reserveFraction: 0.4,
    imageHint: "mower",
  },
  {
    name: "Night Vision Goggles (Everything Is Green)",
    description: "See in the dark! But only in one color. And it's green.",
    category: "Electronics",
    askingPrice: 1200,
    reserveFraction: 0.35,
    imageHint: "goggles",
  },
  {
    name: "Rocking Chair (Rocks Aggressively)",
    description: "Goes 0 to 60 in one lean. Seatbelt recommended.",
    category: "Furniture",
    askingPrice: 450,
    reserveFraction: 0.4,
    imageHint: "rocking-chair",
  },
  {
    name: "Talking Bathroom Scale",
    description: "Announces your weight. Out loud. In kilograms. Judgmentally.",
    category: "Health & Beauty",
    askingPrice: 65,
    reserveFraction: 0.55,
    imageHint: "scale",
  },
  {
    name: "Ceiling-Mounted Disco Toilet",
    description: "For the person who has everything. And questionable taste.",
    category: "Home & Garden",
    askingPrice: 4500,
    reserveFraction: 0.3,
    imageHint: "disco-toilet",
  },
  {
    name: "Hedge Trimmer (Artistic Mode)",
    description: "Can't do straight lines. Excels at abstract topiary.",
    category: "Outdoor Power",
    askingPrice: 200,
    reserveFraction: 0.45,
    imageHint: "trimmer",
  },
  {
    name: "Portable Pizza Oven (Melts Everything Nearby)",
    description: "900 degrees. Pizza in 60 seconds. Countertop in 90.",
    category: "Outdoor Cooking",
    askingPrice: 600,
    reserveFraction: 0.45,
    imageHint: "pizza-oven",
  },
  {
    name: "Electric Guitar (No Amp, No Strings)",
    description: "Air guitar with extra steps. Imagine the solos.",
    category: "Musical Instruments",
    askingPrice: 350,
    reserveFraction: 0.35,
    imageHint: "e-guitar",
  },
  {
    name: "Massage Chair (Aggressive Setting Only)",
    description: "Relaxation through violence. Your chiropractor will hear about this.",
    category: "Furniture",
    askingPrice: 2800,
    reserveFraction: 0.3,
    imageHint: "massage-chair",
  },
  {
    name: "Wireless Doorbell (Random Schedule)",
    description: "Rings when nobody is there. Ghosts? Or bad wiring? Yes.",
    category: "Home & Garden",
    askingPrice: 45,
    reserveFraction: 0.6,
    imageHint: "doorbell",
  },
  {
    name: "RC Car (Faster Than Your Actual Car)",
    description: "Clocked at 87 mph. The cat is still processing.",
    category: "Toys & Games",
    askingPrice: 380,
    reserveFraction: 0.45,
    imageHint: "rc-car",
  },
  {
    name: "Ice Cream Maker (Makes Soup)",
    description: "Temperature control is a journey, not a destination.",
    category: "Appliances",
    askingPrice: 130,
    reserveFraction: 0.45,
    imageHint: "ice-cream",
  },
  {
    name: "Bonsai Tree (Overgrown, Now Regular Tree)",
    description: "Neglected for 3 years. It adapted. Bring a truck.",
    category: "Plants & Garden",
    askingPrice: 90,
    reserveFraction: 0.55,
    imageHint: "bonsai",
  },
  {
    name: "Life-Size Chess Set (Missing the Queen)",
    description: "Drama at the chess club. Don't ask about the queen.",
    category: "Games & Toys",
    askingPrice: 5000,
    reserveFraction: 0.3,
    imageHint: "chess",
  },
  {
    name: "Smart Fridge (Orders Food Without Permission)",
    description: "Bought 47 yogurts last Tuesday. Credit card is crying.",
    category: "Appliances",
    askingPrice: 3200,
    reserveFraction: 0.35,
    imageHint: "smart-fridge",
  },
  {
    name: "Fire Pit (Previously a Washing Machine)",
    description: "Upcycled. Industrial chic. Smells faintly of detergent.",
    category: "Outdoor",
    askingPrice: 200,
    reserveFraction: 0.5,
    imageHint: "fire-pit",
  },
  {
    name: "Skateboard Helmet (Sticker Collection Included)",
    description: "87 stickers. Zero crashes. The stickers did their job.",
    category: "Sporting Goods",
    askingPrice: 55,
    reserveFraction: 0.55,
    imageHint: "helmet",
  },
  {
    name: "Vintage Popcorn Machine",
    description: "Movie theater smell. Movie theater butter stains. Movie theater regret.",
    category: "Appliances",
    askingPrice: 425,
    reserveFraction: 0.45,
    imageHint: "popcorn",
  },
  {
    name: "Electric Kettle (Screams Instead of Whistles)",
    description: "You'll know when it's ready. So will the whole block.",
    category: "Appliances",
    askingPrice: 40,
    reserveFraction: 0.6,
    imageHint: "kettle",
  },
  {
    name: "Mini Fridge (Louder Than a Motorcycle)",
    description: "Keeps drinks cold and roommates awake.",
    category: "Appliances",
    askingPrice: 175,
    reserveFraction: 0.45,
    imageHint: "mini-fridge",
  },
  {
    name: "Ping Pong Table (Warped Like a Half-Pipe)",
    description: "Advanced difficulty mode. Balls do tricks by themselves.",
    category: "Sporting Goods",
    askingPrice: 650,
    reserveFraction: 0.35,
    imageHint: "ping-pong",
  },
  {
    name: "Dashboard Hula Dancer (Haunted Edition)",
    description: "Dances when the car is off. In the garage. At night.",
    category: "Collectibles",
    askingPrice: 25,
    reserveFraction: 0.7,
    imageHint: "hula",
  },
  {
    name: "Foot Massager (Tickle Mode Only)",
    description: "Relaxation was the goal. Uncontrollable laughter was the result.",
    category: "Health & Beauty",
    askingPrice: 140,
    reserveFraction: 0.5,
    imageHint: "foot-massager",
  },
  {
    name: "WiFi Extender (Makes WiFi Worse)",
    description: "Now you have two networks. Both are terrible.",
    category: "Electronics",
    askingPrice: 90,
    reserveFraction: 0.45,
    imageHint: "wifi",
  },
  {
    name: "Vintage Rotary Pay Phone",
    description: "Accepts quarters. Calls nowhere. Great bathroom decor.",
    category: "Collectibles",
    askingPrice: 325,
    reserveFraction: 0.45,
    imageHint: "pay-phone",
  },
  {
    name: "Tiki Torch Set (Sets Ambiance and Occasionally Fences)",
    description: "Mood lighting with a side of property damage.",
    category: "Outdoor",
    askingPrice: 60,
    reserveFraction: 0.6,
    imageHint: "tiki",
  },
  {
    name: "Personal Submarine (Bathtub-Sized)",
    description: "Submerges 6 inches. Captain's hat not included.",
    category: "Vehicles",
    askingPrice: 12000,
    reserveFraction: 0.25,
    imageHint: "submarine",
  },
  {
    name: "Mechanical Bull (Apartment-Friendly)",
    description: "Only goes up to speed 2. Downstairs neighbor says that's enough.",
    category: "Games & Toys",
    askingPrice: 4200,
    reserveFraction: 0.3,
    imageHint: "bull",
  },
  {
    name: "Rain Barrel (Mosquito Condo)",
    description: "Collects water and breeds an entire ecosystem.",
    category: "Home & Garden",
    askingPrice: 80,
    reserveFraction: 0.55,
    imageHint: "barrel",
  },
  {
    name: "Electric Pencil Sharpener (Industrial Strength)",
    description: "Sharpens pencils to a molecular point. Also eats fingers.",
    category: "Office",
    askingPrice: 55,
    reserveFraction: 0.55,
    imageHint: "sharpener",
  },
  {
    name: "Grandfather Clock Parts (Some Assembly Required)",
    description: "Two bags of gears, one pendulum, zero instructions.",
    category: "Home & Garden",
    askingPrice: 900,
    reserveFraction: 0.3,
    imageHint: "gears",
  },
  {
    name: "Camping Stove (One Burner, Maximum Drama)",
    description: "Flames shoot 3 feet. Eyebrows sold separately.",
    category: "Camping",
    askingPrice: 95,
    reserveFraction: 0.5,
    imageHint: "camp-stove",
  },
  {
    name: "Exercise Ball (Slowly Deflating)",
    description: "Starts as a ball, ends as a pancake. Mid-meeting surprise.",
    category: "Fitness",
    askingPrice: 30,
    reserveFraction: 0.65,
    imageHint: "exercise-ball",
  },
];

// ── Per-room session memory (G25-1) ──────────────────────────────────────────

/**
 * G25-1: items used to be seeded by room code + round only, so Play Again in
 * the same room replayed the exact same listings (and therefore the same
 * reserves). Each Lowball session in a room now gets its own deterministic
 * seed (room code + session ordinal), and the set of already-listed catalogue
 * items is remembered per room so later sessions draw fresh listings until
 * the catalogue is exhausted. Keyed weakly by the room so it is collected
 * with it.
 */
interface RoomItemMemory {
  sessions: number;
  usedItemIndices: Set<number>;
  /** The most recent draw, kept out of the first draws after a reset. */
  lastItemIndex: number;
}
const roomItemMemory = new WeakMap<object, RoomItemMemory>();

function claimRoomItemMemory(room: object): { memory: RoomItemMemory; sessionIndex: number } {
  let memory = roomItemMemory.get(room);
  if (!memory) {
    memory = { sessions: 0, usedItemIndices: new Set(), lastItemIndex: -1 };
    roomItemMemory.set(room, memory);
  }
  memory.sessions += 1;
  return { memory, sessionIndex: memory.sessions };
}

/**
 * GX-08: deep-copy `value`, replacing every string equal to `oldId` (and every
 * object key equal to it) with `newId`. Used to keep cached sync payloads
 * (bids, FM entries, scores, winner ids) pointing at a reconnected player's
 * new sessionId.
 */
function remapSessionId(value: unknown, oldId: string, newId: string): unknown {
  if (typeof value === "string") return value === oldId ? newId : value;
  if (Array.isArray(value)) return value.map((v) => remapSessionId(v, oldId, newId));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k === oldId ? newId : k] = remapSessionId(v, oldId, newId);
    }
    return out;
  }
  return value;
}

// ── Per-round tracking ────────────────────────────────────────────────────────

interface BidEntry {
  playerId: string;
  playerName: string;
  amount: number;
  timestamp: number;
}

/** One bid in the classic results (also sent with the reveal). */
export interface ClassicRanking {
  playerId: string;
  playerName: string;
  amount: number;
  accepted: boolean;
  /** 1-based place among accepted bids; 0 for a rejected bid. */
  rank: number;
  /** Total for the round: participation + rank bonus + close-shave bonus. */
  pointsEarned: number;
  /** The 1st/2nd/3rd bonus inside `pointsEarned` (J-c: labelled on screen). */
  rankBonus: number;
  /** Within 10% of the reserve: +25 inside `pointsEarned`. */
  closeShave: boolean;
}

export interface ClassicResults {
  item: { name: string; category: string; description: string; askingPrice: number; imageHint: string };
  reserve: number;
  /** Accepted bids (lowest first), then rejected bids (lowest first). */
  rankings: ClassicRanking[];
  /** Points per active player (0 for rejected bids and non-bidders). */
  scores: Record<string, number>;
}

interface RoundData {
  item: MarketItem;
  reserve: number;
  bids: Map<string, BidEntry>;
  biddingStartedAt: number;
  /**
   * Gates _handleBid: bids are only accepted while "bidding". Without this a
   * bid submitted during the reveal animation (where the phone already shows
   * the reserve) is scored — a guaranteed-accept exploit and a mid-reveal
   * refresh landing back on the listing screen re-opened the same window.
   */
  phase: "bidding" | "reveal" | "results";
  /** D: computed once when the reveal starts; shown and scored as-is. */
  results: ClassicResults | null;
}

// ── Funny Messages per-round tracking ─────────────────────────────────────────

interface FmItem {
  name: string;
  description: string;
  category: string;
  askingPrice: number;
  imageHint: string;
}

interface FmEntry {
  playerId: string;
  playerName: string;
  itemIndex: number;
  item: FmItem;
  message: string;
}

/** Why a round ended without a vote (F). */
export type FmVotingSkipped = "two_players" | "one_entry" | "no_entries" | null;

export interface FmResultEntry {
  playerId: string;
  /** Unmasked on the results (E). */
  playerName: string;
  /** "Buyer #n" from the reveal and the ballot. */
  buyerNo: number;
  itemName: string;
  itemDescription: string;
  itemCategory: string;
  imageHint: string;
  message: string;
  voteCount: number;
  points: number;
  /** P5: reactions this message got during its reveal (cosmetic). */
  reactions: number;
  reactionCounts: Record<FmReactionKind, number>;
}

export interface FmResults {
  /** Every player tied for the most votes (empty when nobody got a vote). */
  winners: string[];
  /**
   * P5: the author(s) of the most-reacted message — most reactions, then
   * most distinct reactors; every entry still tied on both shares it. Empty
   * when nobody reacted. A badge on the results only: it never scores.
   */
  crowdFavourites: string[];
  votingSkipped: FmVotingSkipped;
  scores: Record<string, number>;
  /** Most votes first, then reveal order. */
  entries: FmResultEntry[];
}

interface FmRoundData {
  /** Items available for this round's selection. */
  itemPool: FmItem[];
  /** Which item each player picked (playerId → itemIndex). */
  picks: Map<string, number>;
  /** Submitted messages per player. */
  entries: Map<string, FmEntry>;
  /** Votes: voterId → targetId. */
  votes: Map<string, string>;
  /** Timestamp when the combined browse+write phase started. */
  browseWriteStartedAt: number;
  /**
   * When writing closes (C). Starts at start + 90 s and moves to now + 20 s
   * once 75% of the room has sent a message.
   */
  writeDeadline: number;
  /** The 75% rush already happened this round. */
  rushed: boolean;
  /** M5/S46: true only while the FM voting phase is active. A vote that
   * arrives before `fm_voting_start` (e.g. a delayed replay from a previous
   * round) is rejected so it can't resolve the voting wait prematurely. */
  votingOpen: boolean;
  /**
   * G25-3: picks/messages are only accepted while "writing". Without this a
   * non-submitter could post a message during the reveal/vote and become a
   * scored (but never revealed) entry, or change scores after the results
   * screen was shown. From "reveal" on, the entries are frozen (D).
   */
  phase: "writing" | "reveal" | "voting" | "results";
  /** Reveal/voting order (entry owner ids). Migrated on reconnect (GX-08). */
  revealOrder: string[];
  /**
   * Perf: the last `fm_pick_update` counts broadcast, and the sessions whose
   * "writing" status the TV has been sent. A re-pick changes neither, so it
   * no longer re-broadcasts both to the whole room (up to 60×/s from a
   * client that spams picks).
   */
  lastPickUpdate?: { picksIn: number; totalPickers: number } | null;
  writingAnnounced?: Set<string>;
  /** The reveal index on screen (-1 outside the reveal). Reactions name it. */
  revealIndex: number;
  /** Server time that entry's reveal started (reactions open at +messageAtMs). */
  revealEntryAt: number;
  /** P5: reactions per entry owner id. Migrated on reconnect. */
  reactions: Map<string, FmEntryReactions>;
  /** P5: last accepted reaction per reactor id (the 400 ms rate limit). */
  reactionLastAt: Map<string, number>;
  /** D: computed once when the results are shown; scored as-is. */
  results: FmResults | null;
}

/** P5: one message's reactions — totals per kind, and per reactor (the cap). */
interface FmEntryReactions {
  counts: Record<FmReactionKind, number>;
  byPlayer: Map<string, number>;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class LowballMarketplaceGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = ROUND_RANGES.classic.default;
  // The class range spans both modes; `onLoad` applies the mode's own range.
  static override minRounds = 1;
  static override maxRounds = 10;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  /** H: the lobby time limit is the classic bidding time. */
  static override defaultTimeLimitSecs = BIDDING_DEFAULT_SECS;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;
  // Mirror GameMeta bounds (2/12) so S17 lobby gating enforces them; a 1-player
  // lobby previously started then self-skipped every round, and >12 were allowed.
  static override minPlayers = 2;
  static override maxPlayers = 12;

  /** The round range for a game mode (classic for anything but Funny Messages). */
  static roundRangeForMode(gameMode: string | undefined): { min: number; max: number; default: number } {
    return gameMode === "funny_messages" ? ROUND_RANGES.funny_messages : ROUND_RANGES.classic;
  }

  /** Classic bidding time for a configured time limit (H). */
  static biddingDurationMs(timeLimitSecs: unknown): number {
    const secs = typeof timeLimitSecs === "number" && Number.isFinite(timeLimitSecs)
      ? Math.round(timeLimitSecs)
      : BIDDING_DEFAULT_SECS;
    return Math.min(BIDDING_MAX_SECS, Math.max(BIDDING_MIN_SECS, secs)) * 1000;
  }

  private roundData: RoundData | null = null;
  private fmRoundData: FmRoundData | null = null;
  /**
   * G25-1: catalogue items already listed in this ROOM (shared across Play
   * Again sessions) plus a per-session seeded RNG that persists across picks,
   * so successive picks are independent (the old per-call reseed produced a
   * contiguous catalogue slice for the FM pool).
   */
  private readonly itemMemory: RoomItemMemory;
  private readonly itemRng: () => number;
  /**
   * M21 (theme #1): most recent one-shot round-phase broadcast so a client
   * that refreshed mid-round can be re-sent it via `sendRoundStateSync`.
   */
  private lastSync: { type: string; payload: unknown } | null = null;
  /**
   * GX-08: oldId → newId for players who reconnected this round. Phones that
   * did not refresh still hold the old id in their FM ballot, so vote
   * targets are resolved through this map.
   */
  private idAliases = new Map<string, string>();
  // S44: wait-loop poll intervals + fallback timeouts must be cleared on
  // teardown; otherwise they keep ticking against nulled roundData/fmRoundData
  // (the interval condition goes falsy but never resolves → bounded leak up
  // to timeoutMs).
  private _extraIntervals: ReturnType<typeof setInterval>[] = [];
  private _extraTimeouts: ReturnType<typeof setTimeout>[] = [];

  constructor(room: Room<RoomState>) {
    super(room);
    const { memory, sessionIndex } = claimRoomItemMemory(room);
    this.itemMemory = memory;
    this.itemRng = seededRng(stringSeed(`${room.state.roomCode}:lowball:${sessionIndex}`));
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // GX-06: scores are NOT reset here — GammaRoom owns cumulative scoring.
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
    // C: keep the round count inside the selected mode's range (Funny
    // Messages 1–3, classic 3–10). `runRounds` reads it after onLoad.
    const cfg = this.room.state.gameConfig;
    const range = LowballMarketplaceGame.roundRangeForMode(cfg.gameMode);
    const count = Number.isFinite(cfg.roundCount) ? cfg.roundCount : range.default;
    cfg.roundCount = Math.min(range.max, Math.max(range.min, count));
  }

  private _isFunnyMessagesMode(): boolean {
    return this.room.state.gameConfig.gameMode === "funny_messages";
  }

  protected override async runRound(round: number): Promise<void> {
    // GX-03/GX-05: reset every per-round field synchronously, before the first
    // await. A skipped round (<2 players) used to keep the previous round's
    // (or the practice round's) data, which `scoreRound` then scored again and
    // `sendRoundStateSync` replayed.
    this.roundData = null;
    this.fmRoundData = null;
    this.lastSync = null;
    this.idAliases.clear();

    if (this._isFunnyMessagesMode()) {
      await this._runFunnyMessagesRound(round);
    } else {
      await this._runClassicRound(round);
    }
  }

  /**
   * D: apply the frozen results that were shown, never a recomputation.
   * RES-02: by the id the round knew the player by, so a player who dropped
   * out after sending still gets their points (`awardPoints`).
   */
  protected override scoreRound(_round: number): void {
    const scores = this._isFunnyMessagesMode()
      ? this.fmRoundData?.results?.scores
      : this.roundData?.results?.scores;
    if (!scores) return;
    for (const [playerId, points] of Object.entries(scores)) {
      if (points > 0) this.awardPoints(playerId, points);
    }
  }

  override handleInput(client: Client, data: unknown): void {
    // Untrusted payload: GammaRoom guarantees a plain object, but field types
    // are unchecked — narrow each one before it reaches a handler.
    const input = data as Record<string, unknown> | null;
    if (!input || typeof input.action !== "string") return;
    const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

    switch (input.action) {
      case "place_bid":
        this._handleBid(client, num(input.amount));
        break;
      case "fm_pick_item":
        this._handleFmPick(client, num(input.itemIndex));
        break;
      case "fm_submit_message":
        this._handleFmMessage(client, str(input.message));
        break;
      case "fm_vote":
        this._handleFmVote(client, str(input.targetId));
        break;
      case "fm_react":
        this._handleFmReaction(client, input.kind, num(input.index));
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    for (const i of this._extraIntervals) clearInterval(i);
    this._extraIntervals = [];
    for (const t of this._extraTimeouts) clearTimeout(t);
    this._extraTimeouts = [];
    this.roundData = null;
    this.fmRoundData = null;
    this.lastSync = null;
    this.idAliases.clear();
  }

  /**
   * M21 / G25-2 / GX-02: re-send the current round phase to a client that
   * (re)joined mid-round. Phones also get their own status (bid placed, item
   * picked, message sent, vote cast) so they don't land back on an input
   * screen whose buttons the server would ignore. Displays get the shared
   * snapshot (progress counts, FM player-status dashboard). Every message is
   * an idempotent snapshot, so repeated pushes are harmless.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || !this.lastSync) return;
    const isDisplay = this.isViewScreenClient(client);
    const { type, payload } = this.lastSync;
    const id = client.sessionId;

    if (type === "fm_browse_start" && this.fmRoundData) {
      const rd = this.fmRoundData;
      if (isDisplay) {
        // TV dashboard: statuses ride along in the browse snapshot so the TV
        // doesn't replay its "submitted" clap once per player.
        client.send(type, { ...(payload as object), statuses: this._fmPlayerStatuses() });
      } else {
        client.send(type, payload);
        const pick = rd.picks.get(id);
        if (pick !== undefined && rd.itemPool[pick]) {
          client.send("fm_write_start", this._fmWriteStartPayload(pick));
        }
        if (rd.entries.has(id)) client.send("fm_write_confirmed", {});
        const picks = this._progress(rd.picks);
        client.send("fm_pick_update", { picksIn: picks.done, totalPickers: picks.total });
      }
      const writes = this._progress(rd.entries);
      client.send("fm_write_update", { writtenIn: writes.done, totalWriters: writes.total });
      return;
    }

    client.send(type, payload);

    if (type === "fm_reveal_entry" && this.fmRoundData) {
      // P5: the message's reaction tally (TV counter) and the caller's own
      // count, so a refreshed phone keeps honouring the per-message cap.
      client.send("fm_reaction_sync", this._fmReactionSnapshot(isDisplay ? null : id));
      return;
    }

    if (type === "item_listing" && this.roundData) {
      const bid = this.roundData.bids.get(id);
      if (!isDisplay && bid) client.send("bid_confirmed", { amount: bid.amount });
      const bids = this._progress(this.roundData.bids);
      client.send("bid_count_update", { bidsIn: bids.done, totalBidders: bids.total });
      return;
    }

    if (type === "fm_voting_start" && this.fmRoundData) {
      const vote = this.fmRoundData.votes.get(id);
      if (!isDisplay && vote) client.send("fm_vote_confirmed", { targetId: vote });
      const votes = this._progress(this.fmRoundData.votes);
      client.send("fm_vote_update", { votesIn: votes.done, totalVoters: votes.total });
    }
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    this._migratePlayerId(oldId, newId);
  }

  /**
   * RES-02: a player who dropped out came back under a new session id. What
   * they sent before the drop (kept by `onPlayerDropped`) moves to the new id,
   * so the reveal and results show it with their icon; they sit out the rest
   * of the round (GammaRoom ignores their input until the next one).
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    this._migratePlayerId(previousId, newId);
  }

  /** Re-key every per-round record and cached payload from `oldId` to `newId`. */
  private _migratePlayerId(oldId: string, newId: string): void {
    const newName = this.room.state.players.get(newId)?.name;
    this.idAliases.set(oldId, newId);
    for (const [from, to] of this.idAliases) {
      if (to === oldId) this.idAliases.set(from, newId);
    }

    if (this.roundData) {
      const rd = this.roundData;
      this._moveMapKey(rd.bids, oldId, newId, (bid) => ({
        ...bid,
        playerId: newId,
        playerName: newName ?? bid.playerName,
      }));
      if (rd.results) rd.results = remapSessionId(rd.results, oldId, newId) as ClassicResults;
    }

    if (this.fmRoundData) {
      const rd = this.fmRoundData;
      this._moveMapKey(rd.picks, oldId, newId);
      this._moveMapKey(rd.entries, oldId, newId, (entry) => ({
        ...entry,
        playerId: newId,
        playerName: newName ?? entry.playerName,
      }));
      this._moveMapKey(rd.votes, oldId, newId);
      for (const [voterId, targetId] of [...rd.votes.entries()]) {
        if (targetId === oldId) rd.votes.set(voterId, newId);
      }
      rd.revealOrder = rd.revealOrder.map((pid) => (pid === oldId ? newId : pid));
      // P5: reactions are keyed by entry owner, and per reactor inside.
      this._moveMapKey(rd.reactions, oldId, newId);
      for (const tally of rd.reactions.values()) this._moveMapKey(tally.byPlayer, oldId, newId);
      this._moveMapKey(rd.reactionLastAt, oldId, newId);
      if (rd.results) rd.results = remapSessionId(rd.results, oldId, newId) as FmResults;
    }

    // GX-08: cached sync payloads (bids, FM entries, scores, winners) must
    // point at the new id or the refreshed phone can vote for itself / read
    // its score under the old key.
    if (this.lastSync) {
      this.lastSync = {
        type: this.lastSync.type,
        payload: remapSessionId(this.lastSync.payload, oldId, newId),
      };
    }
  }

  /**
   * The reconnect grace expired (or the player left). What they already sent
   * this round stays — a bid, an FM message, a vote — and is revealed, voted
   * on and scored like everyone else's (`scoreRound` credits it through
   * `awardPoints`). The waits and the "n of m" counters only wait for players
   * still here, so the round stops waiting on them. An FM pick they never
   * wrote a message for is dropped.
   */
  override onPlayerDropped(sessionId: string): void {
    const rd = this.fmRoundData;
    if (rd && rd.phase === "writing" && !rd.entries.has(sessionId)) {
      rd.picks.delete(sessionId);
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MODE 1: CLASSIC BIDDING
  // ═══════════════════════════════════════════════════════════════════════════

  private async _runClassicRound(_round: number): Promise<void> {
    const players = this._activePlayers();
    if (players.length < 2) {
      this._skipRound("Need at least 2 players");
      return;
    }

    // Pick a random unused item
    const item = this._pickItem();
    const characteristics = getCharacteristics(item);
    const reserve = computeReserve(item);
    const biddingMs = this.scaleTimerMs(
      LowballMarketplaceGame.biddingDurationMs(this.room.state.gameConfig.timeLimitSecs),
    );

    this.roundData = {
      item,
      reserve,
      bids: new Map(),
      biddingStartedAt: Date.now(),
      phase: "bidding",
      results: null,
    };

    // Reset ready flags
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
    }

    // Phase 1: Show listing + accept bids
    this.lastSync = {
      type: "item_listing",
      payload: {
        item: {
          name: item.name,
          description: item.description,
          category: item.category,
          imageHint: item.imageHint,
        },
        askingPrice: item.askingPrice,
        characteristics: characteristics.map((c) => ({
          label: c.label,
          value: c.value,
          // Don't send the raw multiplier — players must reason about it
        })),
        durationMs: biddingMs,
        serverTimestamp: Date.now(),
      },
    };
    this.broadcast("item_listing", this.lastSync.payload);

    // Wait for all bids or timeout
    await this._waitForAllBidsOrTimeout(biddingMs + BID_GRACE_MS);
    const rd = this.roundData;
    if (!rd || this.isCancelled()) return;

    // Phase 2: Reveal. D: the results are computed here, once, and frozen —
    // the reveal's verdicts, the results screen and scoreRound all use them.
    rd.phase = "reveal";
    const results = this._computeClassicResults();
    rd.results = results;
    const bids = this._sortedBids();
    const reserveAtMs = (bids.length + 1) * REVEAL_PER_BID_MS;
    const revealMs = Math.min(
      MAX_REVEAL_DURATION_MS,
      Math.max(REVEAL_MIN_MS, reserveAtMs + REVEAL_VERDICT_HOLD_MS),
    );

    // M21 (theme #1): cache the reveal broadcast so a refresh mid-reveal
    // resumes on the reveal screen instead of the listing/bidding screen
    // (which, combined with the phase gate, was the reserve-exploit path).
    const revealPayload = {
      item: results.item,
      askingPrice: item.askingPrice,
      reserve,
      bids: bids.map((b) => ({
        playerId: b.playerId,
        playerName: b.playerName,
        amount: b.amount,
      })),
      // Phones without a TV play the reveal themselves; with one they show a
      // "your bid" card. Both need the verdicts at the reserve moment.
      rankings: results.rankings,
      stepMs: REVEAL_PER_BID_MS,
      reserveAtMs,
      durationMs: revealMs,
      serverTimestamp: Date.now(),
    };
    this.lastSync = { type: "reveal_start", payload: revealPayload };
    this.broadcast("reveal_start", revealPayload);

    // M16: one bid lands every 800 ms, then the reserve sweeps in and the
    // verdicts land. Scale the wait to the bid count (capped).
    await this.delay(revealMs);
    if (this.isCancelled() || !this.roundData) return;

    // Phase 3: Results (the frozen object)
    this.roundData.phase = "results";
    this.lastSync = { type: "round_result", payload: this.roundData.results };
    this.broadcast("round_result", this.roundData.results);
    await this.delay(RESULTS_DISPLAY_MS);
  }

  // ── Classic input handlers ────────────────────────────────────────────────

  private _handleBid(client: Client, amount?: number): void {
    if (!this.roundData || amount == null) return;
    // CRITICAL fix: only accept bids while the bidding phase is open. During
    // the reveal the phone already shows the reserve, so a late bid would be a
    // guaranteed-accept exploit.
    if (this.roundData.phase !== "bidding") return;
    const player = this.room.state.players.get(client.sessionId);
    if (!player) return;

    // G25-2: already bid — echo the stored bid so a phone that refreshed back
    // onto the bidding screen unsticks instead of "Offer" silently doing
    // nothing until the timer runs out.
    const existing = this.roundData.bids.get(client.sessionId);
    if (existing) {
      this.send(client.sessionId, "bid_confirmed", { amount: existing.amount });
      return;
    }

    // Bid must be a positive integer not exceeding asking price. Number.isInteger
    // also rejects NaN (Math.round(NaN) === NaN, which slipped past < and >).
    const bid = Math.round(amount);
    if (!Number.isInteger(bid) || bid < 1 || bid > this.roundData.item.askingPrice) return;

    this.roundData.bids.set(client.sessionId, {
      playerId: client.sessionId,
      playerName: player.name,
      amount: bid,
      timestamp: Date.now(),
    });
    player.isReady = true;

    this.send(client.sessionId, "bid_confirmed", { amount: bid });

    const progress = this._progress(this.roundData.bids);
    this.broadcast("bid_count_update", { bidsIn: progress.done, totalBidders: progress.total });
  }

  // ── Classic helpers ───────────────────────────────────────────────────────

  private async _waitForAllBidsOrTimeout(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const finish = (): void => {
        this._clearWaitTimers(check, fallback);
        resolve();
      };
      const check = setInterval(() => {
        const blockingPlayers = this.getWaitBlockingPlayers();
        // `?? false`: if roundData is nulled mid-tick (teardown), the optional
        // chain would otherwise throw `undefined.has is not a function`.
        const allBid = blockingPlayers.every((p) => this.roundData?.bids.has(p.id) ?? false);
        if (allBid) finish();
      }, 300);
      this._extraIntervals.push(check);
      const fallback = setTimeout(finish, timeoutMs);
      this._extraTimeouts.push(fallback);
    });
  }

  /** Bids lowest first; equal bids in the order they arrived. */
  private _sortedBids(): BidEntry[] {
    if (!this.roundData) return [];
    return [...this.roundData.bids.values()].sort((a, b) => {
      if (a.amount !== b.amount) return a.amount - b.amount;
      return a.timestamp - b.timestamp;
    });
  }

  /**
   * Perf: end a poll-or-timeout wait — stop both timers and drop their
   * handles. The fallback used to stay armed after an early finish (the
   * 182 s browse/write fallback could still be pending at game_over) and
   * both lists grew every wait until teardown.
   */
  private _clearWaitTimers(
    check: ReturnType<typeof setInterval>,
    fallback: ReturnType<typeof setTimeout>,
  ): void {
    clearInterval(check);
    clearTimeout(fallback);
    const i = this._extraIntervals.indexOf(check);
    if (i !== -1) this._extraIntervals.splice(i, 1);
    const j = this._extraTimeouts.indexOf(fallback);
    if (j !== -1) this._extraTimeouts.splice(j, 1);
  }

  private _computeClassicResults(): ClassicResults {
    if (!this.roundData) {
      return { item: { name: "", category: "", description: "", askingPrice: 0, imageHint: "" }, reserve: 0, rankings: [], scores: {} };
    }

    const reserve = this.roundData.reserve;
    const sortedBids = this._sortedBids();

    // Separate accepted (>= reserve) and rejected (< reserve)
    const accepted = sortedBids.filter((b) => b.amount >= reserve);
    const rejected = sortedBids.filter((b) => b.amount < reserve);

    const scores: Record<string, number> = {};
    const rankings: ClassicRanking[] = [];
    const rankBonuses = [WINNER_BONUS, SECOND_BONUS, THIRD_BONUS];

    // Score accepted bids
    accepted.forEach((bid, i) => {
      const rankBonus = rankBonuses[i] ?? 0;
      // Close shave bonus: within 10% of reserve
      const closeShave = bid.amount <= reserve * 1.1;
      const points = PARTICIPATION_POINTS + rankBonus + (closeShave ? CLOSE_SHAVE_BONUS : 0);
      scores[bid.playerId] = points;
      rankings.push({
        playerId: bid.playerId,
        playerName: bid.playerName,
        amount: bid.amount,
        accepted: true,
        rank: i + 1,
        pointsEarned: points,
        rankBonus,
        closeShave,
      });
    });

    // Rejected bids get 0
    rejected.forEach((bid) => {
      scores[bid.playerId] = 0;
      rankings.push({
        playerId: bid.playerId,
        playerName: bid.playerName,
        amount: bid.amount,
        accepted: false,
        rank: 0,
        pointsEarned: 0,
        rankBonus: 0,
        closeShave: false,
      });
    });

    // Non-bidders get 0
    for (const p of this._activePlayers()) {
      if (!(p.id in scores)) {
        scores[p.id] = 0;
      }
    }

    return {
      item: {
        name: this.roundData.item.name,
        category: this.roundData.item.category,
        description: this.roundData.item.description,
        askingPrice: this.roundData.item.askingPrice,
        imageHint: this.roundData.item.imageHint,
      },
      reserve,
      rankings,
      scores,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MODE 2: FUNNY MESSAGES
  // ═══════════════════════════════════════════════════════════════════════════

  private async _runFunnyMessagesRound(_round: number): Promise<void> {
    const players = this._activePlayers();
    if (players.length < 2) {
      this._skipRound("Need at least 2 players");
      return;
    }

    // Pick items for this round (G25-1: independent seeded draws, not a
    // contiguous catalogue slice).
    const itemPool: FmItem[] = [];
    const drawn = new Set<number>();
    for (let i = 0; i < FM_ITEMS_PER_ROUND; i++) {
      const mi = this._pickItem(drawn);
      itemPool.push({
        name: mi.name,
        description: mi.description,
        category: mi.category,
        askingPrice: mi.askingPrice,
        imageHint: mi.imageHint,
      });
    }

    const browseWriteStartedAt = Date.now();
    const writeDurationMs = this.scaleTimerMs(FM_WRITE_DURATION_MS);

    this.fmRoundData = {
      itemPool,
      picks: new Map(),
      entries: new Map(),
      votes: new Map(),
      browseWriteStartedAt,
      writeDeadline: browseWriteStartedAt + writeDurationMs,
      rushed: false,
      votingOpen: false,
      phase: "writing",
      revealOrder: [],
      revealIndex: -1,
      revealEntryAt: 0,
      reactions: new Map(),
      reactionLastAt: new Map(),
      results: null,
      lastPickUpdate: null,
      writingAnnounced: new Set(),
    };

    // Reset ready flags
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
    }

    // ── Combined Browse & Write Phase ───────────────────────────
    // One shared clock for both browsing and writing. When a player picks an
    // item, they immediately receive fm_write_start and can start writing
    // while others are still browsing.

    this.lastSync = {
      type: "fm_browse_start",
      payload: {
        items: itemPool,
        durationMs: writeDurationMs,
        serverTimestamp: browseWriteStartedAt,
        rushed: false,
      },
    };
    this.broadcast("fm_browse_start", this.lastSync.payload);

    // Wait until everyone has sent a message or the (possibly rushed)
    // deadline has passed. The poll also re-checks the rush, since a player
    // dropping out can push the room over 75%.
    await this._waitForConditionOrTimeout(
      () => {
        const rd = this.fmRoundData;
        if (!rd) return true;
        this._maybeStartFmRush();
        if (Date.now() >= rd.writeDeadline + FM_WRITE_GRACE_MS) return true;
        const blockingPlayers = this.getWaitBlockingPlayers();
        return blockingPlayers.every((p) => rd.entries.has(p.id));
      },
      writeDurationMs + FM_WRITE_GRACE_MS + 500,
    );

    const rd = this.fmRoundData;
    if (!rd || this.isCancelled()) return;

    // G25-3: writing is closed. Players who never submitted get NO entry —
    // the old "(no message submitted)" filler earned participation points,
    // burned reveal time each and showed up on the ballot. D: from here on
    // the entries are frozen (a drop never removes a sent message).
    rd.phase = "reveal";

    // ── Phase 3: Reveal Messages ────────────────────────────────────
    rd.revealOrder = seededShuffle(
      [...rd.entries.keys()],
      Math.floor(this.itemRng() * 0x100000000),
    );

    const total = rd.revealOrder.length;
    for (let index = 0; index < total; index++) {
      // Look the entry up each step: a reconnect mid-reveal migrates ids.
      const ownerId = rd.revealOrder[index];
      const entry = ownerId ? rd.entries.get(ownerId) : undefined;
      if (!entry) continue;
      // E: anonymous — "Buyer #n", no author name until the results.
      const revealPayload = {
        playerId: entry.playerId,
        buyerNo: index + 1,
        item: entry.item,
        message: entry.message,
        index,
        total,
        durationMs: FM_REVEAL_ENTRY_MS,
        messageAtMs: FM_REVEAL_MESSAGE_AT_MS,
        serverTimestamp: Date.now(),
      };
      // P5: reactions now count toward this entry (see _handleFmReaction).
      rd.revealIndex = index;
      rd.revealEntryAt = revealPayload.serverTimestamp;
      // G25-2: cache so a refresh mid-reveal shows the current message.
      this.lastSync = { type: "fm_reveal_entry", payload: revealPayload };
      this.broadcast("fm_reveal_entry", revealPayload);
      await this.delay(FM_REVEAL_ENTRY_MS);
      if (this.isCancelled()) return;
    }
    rd.revealIndex = -1;

    // ── Phase 4: Voting ─────────────────────────────────────────────
    const votable = this._fmOrderedEntries();
    const votingSkipped = this._fmVotingSkipReason(votable.length);
    if (!votingSkipped) {
      // M5/S46: gate voting so only votes that arrive during the voting phase
      // count (a stale replay can't resolve the wait prematurely).
      rd.phase = "voting";
      rd.votingOpen = true;
      const votingDurationMs = this.scaleTimerMs(fmVotingDurationMsFor(votable.length));
      this.lastSync = {
        type: "fm_voting_start",
        payload: {
          durationMs: votingDurationMs,
          serverTimestamp: Date.now(),
          totalVoters: this.getWaitBlockingPlayers().length,
          entries: votable.map((e) => ({
            playerId: e.playerId,
            buyerNo: this._fmBuyerNo(e.playerId),
            item: e.item,
            message: e.message,
          })),
        },
      };
      this.broadcast("fm_voting_start", this.lastSync.payload);

      await this._waitForConditionOrTimeout(
        () => {
          const blockingPlayers = this.getWaitBlockingPlayers();
          return blockingPlayers.every((p) => this.fmRoundData?.votes.has(p.id) ?? false);
        },
        votingDurationMs + 2000,
      );
      if (this.isCancelled()) return;
      rd.votingOpen = false;
    }

    // ── Phase 5: Results (frozen: shown and scored as-is) ──────────
    rd.phase = "results";
    const results = this._computeFmResults(votingSkipped);
    rd.results = results;
    // G25-2: cache so a refresh during the results hold re-shows them.
    this.lastSync = { type: "fm_result", payload: results };
    this.broadcast("fm_result", results);
    await this.delay(FM_RESULTS_DISPLAY_MS);
  }

  /**
   * F: no vote when it can't mean anything — no or one message, or a
   * two-player room (each player could only vote for the other: always 1–1).
   */
  private _fmVotingSkipReason(entryCount: number): FmVotingSkipped {
    if (entryCount === 0) return "no_entries";
    if (entryCount === 1) return "one_entry";
    if (this._activePlayers().length <= 2) return "two_players";
    return null;
  }

  // ── FM input handlers ─────────────────────────────────────────────────────

  private _handleFmPick(client: Client, itemIndex?: number): void {
    if (!this.fmRoundData) return;
    const player = this.room.state.players.get(client.sessionId);
    if (!player) return;
    // G25-3: picking is only possible while the write window is open.
    if (this.fmRoundData.phase !== "writing") return;

    // S55/1.4: msgpack can deliver non-integer / NaN itemIndex (e.g. a float
    // 0.0 or NaN). `NaN < 0` and `NaN >= len` are both false, so the old range
    // check passed and poisoned `picks` with `itemPool[NaN] = undefined`,
    // crashing `_computeFmResults` for the whole round. Require a real integer.
    if (
      !Number.isInteger(itemIndex) ||
      itemIndex! < 0 ||
      itemIndex! >= this.fmRoundData.itemPool.length
    ) {
      return;
    }
    const validItemIndex: number = itemIndex as number;

    // Already submitted a message — can't re-pick. G25-2: say so, so a phone
    // that refreshed onto the browse grid moves to "Message Sent".
    if (this.fmRoundData.entries.has(client.sessionId)) {
      this.send(client.sessionId, "fm_write_confirmed", {});
      return;
    }

    // Allow re-picking (overwrite previous pick)
    this.fmRoundData.picks.set(client.sessionId, validItemIndex);

    this.send(client.sessionId, "fm_pick_confirmed", { itemIndex: validItemIndex });

    // Immediately send write start to this player with remaining time
    this.send(client.sessionId, "fm_write_start", this._fmWriteStartPayload(validItemIndex));

    const { done: picksIn, total: totalPickers } = this._progress(this.fmRoundData.picks);
    const lastPickUpdate = this.fmRoundData.lastPickUpdate;
    if (!lastPickUpdate || lastPickUpdate.picksIn !== picksIn || lastPickUpdate.totalPickers !== totalPickers) {
      this.fmRoundData.lastPickUpdate = { picksIn, totalPickers };
      this.broadcast("fm_pick_update", { picksIn, totalPickers });
    }

    // Broadcast player status for TV dashboard (once per session per round:
    // a re-pick leaves the status at "writing").
    const writingAnnounced = (this.fmRoundData.writingAnnounced ??= new Set());
    if (!writingAnnounced.has(client.sessionId)) {
      writingAnnounced.add(client.sessionId);
      this.broadcast("fm_player_status", {
        playerId: client.sessionId,
        playerName: player.name,
        status: "writing",
      });
    }
  }

  private _handleFmMessage(client: Client, message?: string): void {
    if (!this.fmRoundData || typeof message !== "string") return;
    const player = this.room.state.players.get(client.sessionId);
    if (!player) return;

    // G25-2: already submitted — re-acknowledge instead of going silent.
    if (this.fmRoundData.entries.has(client.sessionId)) {
      this.send(client.sessionId, "fm_write_confirmed", {});
      return;
    }

    // G25-3: no late entries once the reveal has started.
    if (this.fmRoundData.phase !== "writing") return;

    // Must have picked first
    if (!this.fmRoundData.picks.has(client.sessionId)) return;

    // Defensive (1.4): a pick stored before the Number.isInteger guard was
    // added could be NaN — don't build an entry off `itemPool[NaN]`.
    const storedIndex = this.fmRoundData.picks.get(client.sessionId);
    if (
      !Number.isInteger(storedIndex) ||
      storedIndex! < 0 ||
      storedIndex! >= this.fmRoundData.itemPool.length
    ) {
      return;
    }
    const itemIndex: number = storedIndex as number;
    const selectedItem = this.fmRoundData.itemPool[itemIndex];

    // Trim and cap length
    const trimmed = message.trim().slice(0, 200);
    if (!trimmed) return;

    this.fmRoundData.entries.set(client.sessionId, {
      playerId: client.sessionId,
      playerName: player.name,
      itemIndex,
      item: selectedItem,
      message: trimmed,
    });

    this.send(client.sessionId, "fm_write_confirmed", {});

    const writes = this._progress(this.fmRoundData.entries);
    this.broadcast("fm_write_update", { writtenIn: writes.done, totalWriters: writes.total });

    // Broadcast player status for TV dashboard
    this.broadcast("fm_player_status", {
      playerId: client.sessionId,
      playerName: player.name,
      status: "submitted",
    });

    this._maybeStartFmRush();
  }

  private _handleFmVote(client: Client, rawTargetId?: string): void {
    if (!this.fmRoundData || typeof rawTargetId !== "string" || !rawTargetId) return;
    // M5/S46: only accept votes while the voting phase is open. A vote that
    // arrives outside it (delayed replay from a previous round) used to be
    // counted and could resolve the voting wait prematurely.
    if (!this.fmRoundData.votingOpen) return;
    if (!this.room.state.players.has(client.sessionId)) return;

    // G25-2: already voted — echo the stored vote so the phone unlocks.
    const existing = this.fmRoundData.votes.get(client.sessionId);
    if (existing) {
      this.send(client.sessionId, "fm_vote_confirmed", { targetId: existing });
      return;
    }

    // GX-08: a phone that didn't refresh may still hold a reconnected
    // player's old id on its ballot.
    const targetId = this.idAliases.get(rawTargetId) ?? rawTargetId;
    if (targetId === client.sessionId || !this.fmRoundData.entries.has(targetId)) {
      // Can't vote for self / target gone: tell the phone so it re-opens the
      // ballot instead of sitting on a vote that will never be confirmed.
      this.send(client.sessionId, "fm_vote_rejected", {});
      return;
    }

    this.fmRoundData.votes.set(client.sessionId, targetId);
    this.send(client.sessionId, "fm_vote_confirmed", { targetId });

    const votes = this._progress(this.fmRoundData.votes);
    this.broadcast("fm_vote_update", { votesIn: votes.done, totalVoters: votes.total });
  }

  /**
   * P5: a "Ha!" / "Savage" / "Cheap!" reaction to the message on screen. It
   * only counts while that message is up (the phone names its reveal index,
   * so a tap in flight across the switch can't land on the next message),
   * from the moment the bubble lands, and never from the message's author.
   * One per player per 400 ms, at most 10 per player per message. Accepted
   * reactions are broadcast for the TV's float layer (and the phones' when
   * there's no TV); dropped ones are silent, as the phone throttles the
   * same way.
   */
  private _handleFmReaction(client: Client, rawKind: unknown, index?: number): void {
    const rd = this.fmRoundData;
    if (!rd || rd.phase !== "reveal") return;
    if (!isReactionKind(rawKind)) return;
    if (!Number.isInteger(index) || index !== rd.revealIndex) return;
    const reactorId = client.sessionId;
    // TVs and unknown sessions aren't players (and the TV never sends anyway).
    if (!this.room.state.players.has(reactorId)) return;
    const ownerId = rd.revealOrder[rd.revealIndex];
    if (!ownerId || !rd.entries.has(ownerId) || ownerId === reactorId) return;

    const now = Date.now();
    if (now < rd.revealEntryAt + FM_REVEAL_MESSAGE_AT_MS - FM_REACTION_EARLY_MS) return;
    const last = rd.reactionLastAt.get(reactorId);
    if (last !== undefined && now - last < FM_REACTION_COOLDOWN_MS) return;

    let tally = rd.reactions.get(ownerId);
    if (!tally) {
      tally = { counts: emptyReactionCounts(), byPlayer: new Map() };
      rd.reactions.set(ownerId, tally);
    }
    const used = tally.byPlayer.get(reactorId) ?? 0;
    if (used >= FM_REACTION_CAP_PER_ENTRY) return;

    tally.byPlayer.set(reactorId, used + 1);
    tally.counts[rawKind] += 1;
    rd.reactionLastAt.set(reactorId, now);
    this.broadcast("fm_reaction", {
      index: rd.revealIndex,
      kind: rawKind,
      playerId: reactorId,
      total: reactionTotal(tally.counts),
      used: used + 1,
    });
  }

  // ── FM helpers ────────────────────────────────────────────────────────────

  /** P5: the on-screen message's reaction tally (+ the caller's own count). */
  private _fmReactionSnapshot(viewerId: string | null): {
    index: number;
    counts: Record<FmReactionKind, number>;
    total: number;
    used: number;
  } {
    const rd = this.fmRoundData;
    const ownerId = rd && rd.revealIndex >= 0 ? rd.revealOrder[rd.revealIndex] : undefined;
    const tally = ownerId ? rd?.reactions.get(ownerId) : undefined;
    const counts = tally ? { ...tally.counts } : emptyReactionCounts();
    return {
      index: rd?.revealIndex ?? -1,
      counts,
      total: reactionTotal(counts),
      used: viewerId && tally ? tally.byPlayer.get(viewerId) ?? 0 : 0,
    };
  }

  /**
   * C: once 75% of the players the round waits on have sent a message, the
   * rest get 20 s (when the clock had more than that left). Every client gets
   * the new deadline, and the cached browse snapshot carries it for resyncs.
   */
  private _maybeStartFmRush(): void {
    const rd = this.fmRoundData;
    if (!rd || rd.phase !== "writing" || rd.rushed) return;
    const blocking = this.getWaitBlockingPlayers();
    const total = blocking.length;
    if (total === 0) return;
    const sent = blocking.filter((p) => rd.entries.has(p.id)).length;
    // Everyone in: the wait ends on its own.
    if (sent >= total || sent < Math.ceil(total * FM_RUSH_FRACTION)) return;

    rd.rushed = true;
    const now = Date.now();
    const rushRemainingMs = this.scaleTimerMs(FM_RUSH_REMAINING_MS);
    if (rd.writeDeadline - now <= rushRemainingMs) return;
    rd.writeDeadline = now + rushRemainingMs;

    const deadline = { durationMs: rushRemainingMs, serverTimestamp: now, rushed: true };
    if (this.lastSync?.type === "fm_browse_start") {
      this.lastSync = {
        type: "fm_browse_start",
        payload: { ...(this.lastSync.payload as object), ...deadline },
      };
    }
    this.broadcast("fm_deadline", deadline);
  }

  /** Private `fm_write_start` for a pick, with the time left on the shared clock. */
  private _fmWriteStartPayload(itemIndex: number): {
    item: FmItem;
    itemIndex: number;
    durationMs: number;
    serverTimestamp: number;
    rushed: boolean;
  } {
    const rd = this.fmRoundData!;
    const now = Date.now();
    return {
      item: rd.itemPool[itemIndex],
      itemIndex,
      durationMs: Math.max(0, rd.writeDeadline - now),
      serverTimestamp: now,
      rushed: rd.rushed,
    };
  }

  /** TV dashboard snapshot: every player that has picked or submitted. */
  private _fmPlayerStatuses(): { playerId: string; playerName: string; status: "writing" | "submitted" }[] {
    const rd = this.fmRoundData;
    if (!rd) return [];
    const out: { playerId: string; playerName: string; status: "writing" | "submitted" }[] = [];
    for (const p of this.room.state.players.values()) {
      if (rd.entries.has(p.id)) out.push({ playerId: p.id, playerName: p.name, status: "submitted" });
      else if (rd.picks.has(p.id)) out.push({ playerId: p.id, playerName: p.name, status: "writing" });
    }
    // A message whose author dropped out is still in the round.
    for (const [id, entry] of rd.entries) {
      if (!this.room.state.players.has(id)) out.push({ playerId: id, playerName: entry.playerName, status: "submitted" });
    }
    return out;
  }

  /** Submitted entries in reveal order (current ids). */
  private _fmOrderedEntries(): FmEntry[] {
    const rd = this.fmRoundData;
    if (!rd) return [];
    const out: FmEntry[] = [];
    for (const id of rd.revealOrder) {
      const entry = rd.entries.get(id);
      if (entry) out.push(entry);
    }
    return out;
  }

  /** "Buyer #n": the entry's 1-based place in the reveal order. */
  private _fmBuyerNo(playerId: string): number {
    const i = this.fmRoundData?.revealOrder.indexOf(playerId) ?? -1;
    return i >= 0 ? i + 1 : 0;
  }

  // ── FM scoring ────────────────────────────────────────────────────────────

  private _computeFmResults(votingSkipped: FmVotingSkipped = null): FmResults {
    const rd = this.fmRoundData;
    if (!rd) {
      return { winners: [], crowdFavourites: [], votingSkipped, scores: {}, entries: [] };
    }

    const voteCounts = new Map<string, number>();
    for (const targetId of rd.votes.values()) {
      voteCounts.set(targetId, (voteCounts.get(targetId) ?? 0) + 1);
    }

    const scores: Record<string, number> = {};
    let maxVotes = 0;

    // Reveal order first (it carries the buyer numbers), then any entry the
    // reveal never reached (a cancelled round).
    const ordered = this._fmOrderedEntries();
    for (const e of rd.entries.values()) {
      if (!ordered.includes(e)) ordered.push(e);
    }

    const entries = ordered.flatMap((e): FmResultEntry[] => {
      // Defensive (1.4): drop any entry whose item reference is missing (a
      // poisoned NaN pick stored before the guard) so it can't throw here and
      // abort the async round for everyone.
      if (!e.item || typeof e.item.name !== "string") return [];
      const vc = voteCounts.get(e.playerId) ?? 0;
      const points = FM_PARTICIPATION_POINTS + vc * FM_POINTS_PER_VOTE;
      scores[e.playerId] = points;
      if (vc > maxVotes) maxVotes = vc;
      const reactionCounts = { ...(rd.reactions.get(e.playerId)?.counts ?? emptyReactionCounts()) };
      return [
        {
          playerId: e.playerId,
          playerName: e.playerName,
          buyerNo: this._fmBuyerNo(e.playerId),
          itemName: e.item.name,
          itemDescription: e.item.description,
          itemCategory: e.item.category,
          imageHint: e.item.imageHint,
          message: e.message,
          voteCount: vc,
          points,
          reactions: reactionTotal(reactionCounts),
          reactionCounts,
        },
      ];
    });

    // S45 / F: the winner bonus goes to EVERY player tied at the top vote
    // count, and all of them are reported (the old single `winner` id showed
    // one "WINNER" for a tie).
    const winners: string[] = [];
    if (maxVotes > 0) {
      for (const entry of topTied(entries, (e) => e.voteCount)) {
        scores[entry.playerId] += FM_WINNER_BONUS;
        entry.points += FM_WINNER_BONUS;
        winners.push(entry.playerId);
      }
    }

    // Non-submitters get 0
    for (const p of this._activePlayers()) {
      if (!(p.id in scores)) {
        scores[p.id] = 0;
      }
    }

    entries.sort((a, b) => b.voteCount - a.voteCount || (a.buyerNo || 999) - (b.buyerNo || 999));
    return { winners, crowdFavourites: this._fmCrowdFavourites(entries), votingSkipped, scores, entries };
  }

  /**
   * P5: who wrote the most-reacted message. Most reactions first; a tie goes
   * to the message more different people reacted to (one masher shouldn't
   * beat a room that laughed), and entries tied on both share it. Cosmetic:
   * it is a badge on the results and never moves points or the vote winner,
   * so mashing can't buy a win.
   */
  private _fmCrowdFavourites(entries: FmResultEntry[]): string[] {
    const rd = this.fmRoundData;
    const reactors = (id: string) => rd?.reactions.get(id)?.byPlayer.size ?? 0;
    let best: FmResultEntry[] = [];
    for (const e of entries) {
      if (e.reactions <= 0) continue;
      const top = best[0];
      const cmp = top ? e.reactions - top.reactions || reactors(e.playerId) - reactors(top.playerId) : 1;
      if (cmp > 0) best = [e];
      else if (cmp === 0) best.push(e);
    }
    return best.map((e) => e.playerId);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // SHARED HELPERS
  // ═══════════════════════════════════════════════════════════════════════════

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /**
   * An "n of m" counter: the players in `done` out of everyone who is done
   * or still waited on. A player who dropped out after sending stays in
   * `done`, so they count on both sides (never "3 of 2").
   */
  private _progress(done: Map<string, unknown>): { done: number; total: number } {
    const expected = new Set(done.keys());
    for (const p of this.getWaitBlockingPlayers()) expected.add(p.id);
    return { done: done.size, total: expected.size };
  }

  /**
   * G25-1: draw a catalogue item nobody in this room has seen yet, with the
   * session RNG. Used items are remembered per room, so Play Again doesn't
   * replay the same listings; once the catalogue is exhausted the memory
   * resets. `pool` collects the round's draws so far: when the catalogue runs
   * out mid-pool, the reset used to empty the used set entirely, so a 16-item
   * Funny Messages grid could list the same item twice, and the item drawn
   * just before a reset could come straight back. Those stay excluded across
   * the reset.
   */
  private _pickItem(pool: Set<number> = new Set()): MarketItem {
    const memory = this.itemMemory;
    const used = memory.usedItemIndices;
    const free = () => ITEM_CATALOGUE.map((_, i) => i).filter((i) => !used.has(i) && !pool.has(i));
    let available = free();
    if (available.length === 0) {
      used.clear();
      for (const i of pool) used.add(i);
      if (memory.lastItemIndex >= 0) used.add(memory.lastItemIndex);
      available = free();
      // Only reachable with a catalogue smaller than one round's pool.
      if (available.length === 0) available = ITEM_CATALOGUE.map((_, i) => i);
    }
    const index = available[Math.floor(this.itemRng() * available.length)];
    used.add(index);
    pool.add(index);
    memory.lastItemIndex = index;
    return ITEM_CATALOGUE[index];
  }

  private _skipRound(reason: string): void {
    const payload = { reason };
    this.lastSync = { type: "round_skipped", payload };
    this.broadcast("round_skipped", payload);
  }

  private async _waitForConditionOrTimeout(
    condition: () => boolean,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      if (condition()) { resolve(); return; }
      const finish = (): void => {
        this._clearWaitTimers(check, fallback);
        resolve();
      };
      const check = setInterval(() => {
        if (condition()) finish();
      }, 300);
      this._extraIntervals.push(check);
      const fallback = setTimeout(finish, timeoutMs);
      this._extraTimeouts.push(fallback);
    });
  }

  private _moveMapKey<T>(
    map: Map<string, T>,
    oldId: string,
    newId: string,
    transform: (value: T) => T = (value) => value,
  ): void {
    if (!map.has(oldId)) return;
    const value = map.get(oldId);
    map.delete(oldId);
    if (value !== undefined) {
      map.set(newId, transform(value));
    }
  }
}
