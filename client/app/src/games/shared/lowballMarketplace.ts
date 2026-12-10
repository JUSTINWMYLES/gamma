/**
 * Lowball Marketplace (registry-25) — client helpers shared by the phone
 * (`games/player/LowballMarketplace.svelte`) and the TV
 * (`games/viewer/LowballMarketplaceTV.svelte`).
 *
 * Wire types mirror `server/src/games/registry-25-lowball-marketplace/index.ts`.
 * Item pictures are emoji on purpose: they are the listings' content (the
 * "photo" on the fake ad), not interface chrome.
 */
import { countdownElapsedMs } from "../../lib/countdown";
import type { IconName } from "../../lib/icons";

// ── Wire types ──────────────────────────────────────────────────────────────

export interface ListingItem {
  name: string;
  description: string;
  category: string;
  imageHint: string;
}

export interface FmItem extends ListingItem {
  askingPrice: number;
}

export interface Trait {
  label: string;
  value: string;
}

export interface ItemListingMsg {
  item: ListingItem;
  askingPrice: number;
  characteristics?: Trait[];
  durationMs: number;
  serverTimestamp: number;
}

export interface RevealBid {
  playerId: string;
  playerName: string;
  amount: number;
}

export interface ClassicRanking {
  playerId: string;
  playerName: string;
  amount: number;
  accepted: boolean;
  /** 1-based place among accepted bids; 0 when rejected. */
  rank: number;
  pointsEarned: number;
  rankBonus: number;
  closeShave: boolean;
}

export interface ClassicResults {
  item: ListingItem & { askingPrice: number };
  reserve: number;
  rankings: ClassicRanking[];
  scores: Record<string, number>;
}

export interface RevealStartMsg {
  item: ListingItem;
  askingPrice: number;
  reserve: number;
  /** Lowest first (equal bids in arrival order). */
  bids: RevealBid[];
  /** The frozen verdicts (absent from an old server: derived from the bids). */
  rankings?: ClassicRanking[];
  stepMs?: number;
  reserveAtMs?: number;
  durationMs?: number;
  serverTimestamp: number;
}

export interface FmRevealMsg {
  playerId: string;
  buyerNo: number;
  item: FmItem;
  message: string;
  index: number;
  total: number;
  durationMs?: number;
  messageAtMs?: number;
  serverTimestamp: number;
}

export interface FmBallotEntry {
  playerId: string;
  buyerNo: number;
  item: FmItem;
  message: string;
}

export type FmVotingSkipped = "two_players" | "one_entry" | "no_entries" | null;

export interface FmResultEntry {
  playerId: string;
  playerName: string;
  buyerNo: number;
  itemName: string;
  itemDescription: string;
  itemCategory: string;
  imageHint: string;
  message: string;
  voteCount: number;
  points: number;
  /** P5: reactions the message got while it was revealed (cosmetic). */
  reactions: number;
  reactionCounts: Record<FmReactionKind, number>;
}

export interface FmResults {
  winners: string[];
  /** P5: author(s) of the most-reacted message: a badge, never points. */
  crowdFavourites: string[];
  votingSkipped: FmVotingSkipped;
  scores: Record<string, number>;
  entries: FmResultEntry[];
}

/** Same values as the server (for labelling the points on screen). */
export const PARTICIPATION_POINTS = 25;
export const CLOSE_SHAVE_POINTS = 25;
export const FM_POINTS_PER_VOTE = 50;
export const FM_WINNER_BONUS = 100;
/** Reveal pacing defaults (the server sends the real values). */
export const REVEAL_STEP_MS = 800;
/** The red "rejected zone" takes this long to sweep up to the reserve. */
export const RESERVE_SWEEP_MS = 900;
export const FM_REVEAL_MESSAGE_AT_MS = 2_500;
/** FM reveal beats before the message: the ad, then "Buyer #n is typing…". */
export const FM_TYPING_AT_MS = 900;
/** …and after it: the seller's reply sticker. */
export const FM_SELLER_REPLY_AT_MS = 5_500;

// ── "Ha!" reactions during the FM reveal (P5) ───────────────────────────────

export type FmReactionKind = "ha" | "savage" | "cheap";

/** `fm_reaction`: one accepted reaction (`used` = that reactor's count on this message). */
export interface FmReactionMsg {
  index: number;
  kind: FmReactionKind;
  playerId: string;
  total: number;
  used: number;
}

/** `fm_reaction_sync`: the on-screen message's tally on a resync (`used` = mine). */
export interface FmReactionSyncMsg {
  index: number;
  counts: Record<FmReactionKind, number>;
  total: number;
  used: number;
}

/** The three reaction buttons, in order. Labels are text; icons from lib/icons. */
export const FM_REACTIONS: readonly { kind: FmReactionKind; label: string; icon: IconName }[] = [
  { kind: "ha", label: "Ha!", icon: "party" },
  { kind: "savage", label: "Savage", icon: "flame" },
  { kind: "cheap", label: "Cheap!", icon: "price-down" },
];

/** Same limits as the server: one per 400 ms, ten per player per message. */
export const FM_REACTION_COOLDOWN_MS = 400;
export const FM_REACTION_CAP_PER_ENTRY = 10;
/**
 * The phone waits a little longer than the server between taps, so network
 * jitter doesn't squeeze two taps under the server's 400 ms and drop one.
 */
export const FM_REACTION_CLIENT_GAP_MS = 450;

export function isReactionKind(value: unknown): value is FmReactionKind {
  return value === "ha" || value === "savage" || value === "cheap";
}

export function reactionMeta(kind: FmReactionKind): (typeof FM_REACTIONS)[number] {
  return FM_REACTIONS.find((r) => r.kind === kind) ?? FM_REACTIONS[0];
}

/** "Ha! 3 · Cheap! 1": the kinds that were used, most first. */
export function reactionSummary(counts: Partial<Record<FmReactionKind, number>> | undefined): string {
  if (!counts) return "";
  return FM_REACTIONS.map((r) => ({ label: r.label, n: counts[r.kind] ?? 0 }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.n - a.n)
    .map((r) => `${r.label} ${r.n}`)
    .join(" · ");
}

/**
 * Whether this phone may send a reaction now (mirrors the server's checks
 * that a phone can know: the message is up and not its own, under the cap,
 * and past the client gap since the last tap).
 */
export function canReact(opts: {
  open: boolean;
  used: number;
  lastAtMs: number;
  nowMs: number;
  cap?: number;
  gapMs?: number;
}): boolean {
  const cap = opts.cap ?? FM_REACTION_CAP_PER_ENTRY;
  const gap = opts.gapMs ?? FM_REACTION_CLIENT_GAP_MS;
  return opts.open && opts.used < cap && opts.nowMs - opts.lastAtMs >= gap;
}

/**
 * Float pool (TV/phone): the first slot whose last float has finished by
 * `nowMs`, or -1 when every slot is busy — the reaction is then dropped
 * rather than piling up more DOM (capped + pooled).
 */
export function freeFloatSlot(busyUntil: readonly number[], nowMs: number): number {
  for (let i = 0; i < busyUntil.length; i++) if (busyUntil[i] <= nowMs) return i;
  return -1;
}

/** Evenly spread positions in [0, 1) for the n-th float (golden-ratio steps). */
export function floatSpread(n: number): number {
  const v = (n * 0.6180339887498949) % 1;
  return v < 0 ? v + 1 : v;
}

/** The results' crowd favourite entries (P5), in results order. */
export function crowdFavouritesOf(r: FmResults): FmResultEntry[] {
  const ids = Array.isArray(r.crowdFavourites) ? r.crowdFavourites : [];
  return r.entries.filter((e) => ids.includes(e.playerId));
}

/** Normalise an `fm_result` payload (fields an older server may lack). */
export function normaliseFmResults(data: FmResults): FmResults {
  return {
    ...data,
    winners: Array.isArray(data.winners) ? data.winners : [],
    crowdFavourites: Array.isArray(data.crowdFavourites) ? data.crowdFavourites : [],
    votingSkipped: data.votingSkipped ?? null,
    entries: (Array.isArray(data.entries) ? data.entries : []).map((e) => ({
      ...e,
      reactions: Number.isFinite(e.reactions) ? e.reactions : 0,
      reactionCounts: e.reactionCounts ?? { ha: 0, savage: 0, cheap: 0 },
    })),
  };
}

// ── Skew-safe phase clock (I) ───────────────────────────────────────────────

export interface PhaseClock {
  readonly durationMs: number;
  /** Milliseconds since the phase started, never negative. */
  elapsed(nowMs: number): number;
  /** Milliseconds left, never negative. */
  remaining(nowMs: number): number;
}

/**
 * A clock for a server phase that started at `serverTimestamp` and lasts
 * `durationMs`. The server time is trusted only when it is plausible against
 * this device's clock when the message arrived (`countdownElapsedMs`);
 * otherwise the phase is taken to have started on arrival. The decision is
 * made once, on arrival, so a slow clock can't make the countdown jump back
 * later.
 */
export function phaseClock(serverTimestamp: number, durationMs: number, receivedAtMs: number = Date.now()): PhaseClock {
  const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  const ts = Number.isFinite(serverTimestamp) ? serverTimestamp : receivedAtMs;
  const atArrival = countdownElapsedMs(receivedAtMs, ts, receivedAtMs, duration);
  const elapsed = (nowMs: number) => Math.max(0, atArrival + (nowMs - receivedAtMs));
  return {
    durationMs: duration,
    elapsed,
    remaining: (nowMs: number) => Math.max(0, duration - elapsed(nowMs)),
  };
}

// ── Prices and offers ───────────────────────────────────────────────────────

export function formatPrice(n: number): string {
  return "$" + Math.round(n).toLocaleString("en-US");
}

/** Slider range for an offer: 5–95% of the asking price, whole dollars. */
export function offerBounds(askingPrice: number): { min: number; max: number } {
  const asking = Math.max(1, Math.round(askingPrice));
  const min = Math.max(1, Math.round(asking * 0.05));
  const max = Math.max(min, Math.round(asking * 0.95));
  return { min, max };
}

/**
 * The −/+ nudge for an offer (J-g): about half a percent of the asking price,
 * rounded to a friendly step ($1, $2, $5, $10, $25, …).
 */
export function nudgeStep(askingPrice: number): number {
  const raw = Math.max(1, askingPrice / 200);
  const steps = [1, 2, 5, 10, 25, 50, 100, 250, 500];
  let best = 1;
  for (const s of steps) if (s <= raw) best = s;
  return best;
}

/** The share of asking an offer is, in whole percent. */
export function percentOfAsking(amount: number, askingPrice: number): number {
  if (!(askingPrice > 0)) return 0;
  return Math.round((amount / askingPrice) * 100);
}

// ── Classic verdicts ────────────────────────────────────────────────────────

export type VerdictKind = "best" | "accepted" | "rejected" | "none";

export interface Verdict {
  kind: VerdictKind;
  ranking: ClassicRanking | null;
}

/** The verdicts for a reveal: the server's frozen rankings, or derived. */
export function revealRankings(msg: Pick<RevealStartMsg, "bids" | "reserve" | "rankings">): ClassicRanking[] {
  if (Array.isArray(msg.rankings)) return msg.rankings;
  const accepted = msg.bids.filter((b) => b.amount >= msg.reserve);
  const rejected = msg.bids.filter((b) => b.amount < msg.reserve);
  return [
    ...accepted.map((b, i) => ({ ...b, accepted: true, rank: i + 1, pointsEarned: 0, rankBonus: 0, closeShave: false })),
    ...rejected.map((b) => ({ ...b, accepted: false, rank: 0, pointsEarned: 0, rankBonus: 0, closeShave: false })),
  ];
}

export function classicVerdict(rankings: ClassicRanking[], playerId: string | undefined): Verdict {
  const ranking = playerId ? rankings.find((r) => r.playerId === playerId) ?? null : null;
  if (!ranking) return { kind: "none", ranking: null };
  if (!ranking.accepted) return { kind: "rejected", ranking };
  return { kind: ranking.rank === 1 ? "best" : "accepted", ranking };
}

export interface PointsLine {
  label: string;
  points: number;
  kind: "base" | "rank" | "shave";
}

/** J-c: the round's points, itemised (accepted +25, #1 +100, close shave +25). */
export function classicPointsBreakdown(r: ClassicRanking): PointsLine[] {
  if (!r.accepted) return [];
  const shave = r.closeShave ? CLOSE_SHAVE_POINTS : 0;
  const base = Math.max(0, r.pointsEarned - r.rankBonus - shave);
  const out: PointsLine[] = [{ label: "Accepted", points: base, kind: "base" }];
  if (r.rankBonus > 0) out.push({ label: `#${r.rank} deal`, points: r.rankBonus, kind: "rank" });
  if (shave > 0) out.push({ label: "Close shave", points: shave, kind: "shave" });
  return out;
}

/** Reveal timeline for the classic price line (phone and TV share it). */
export interface ClassicRevealTimeline {
  stepMs: number;
  reserveAtMs: number;
  verdictAtMs: number;
}

export function classicTimeline(msg: Pick<RevealStartMsg, "bids" | "stepMs" | "reserveAtMs">): ClassicRevealTimeline {
  const stepMs = msg.stepMs && msg.stepMs > 0 ? msg.stepMs : REVEAL_STEP_MS;
  const reserveAtMs = msg.reserveAtMs && msg.reserveAtMs > 0 ? msg.reserveAtMs : (msg.bids.length + 1) * stepMs;
  return { stepMs, reserveAtMs, verdictAtMs: reserveAtMs + RESERVE_SWEEP_MS };
}

/** How many bids have landed `elapsedMs` into the reveal. */
export function bidsShown(elapsedMs: number, bidCount: number, stepMs: number): number {
  return Math.max(0, Math.min(bidCount, Math.floor(elapsedMs / stepMs)));
}

// ── Classic price line layout (TV, P1) ──────────────────────────────────────

export interface PlacedTag {
  playerId: string;
  amount: number;
  /** 0 = the lane nearest the axis. */
  lane: number;
  /** Left edge of the tag, px from the axis start. */
  left: number;
  /** The bid's true position on the axis, px. */
  x: number;
}

/** Lanes for `n` price tags: 1 up to 3 bids, then one more per 3, at most 4. */
export function laneCount(n: number): number {
  if (n <= 3) return 1;
  return Math.min(4, Math.ceil(n / 3));
}

/**
 * Place a price tag for every bid on a $0 → asking axis `axisWidth` px wide.
 * Bids are dealt round-robin into lanes in price order (neighbours land in
 * different lanes), then each lane is spread so tags never overlap: a tag
 * slides sideways from its true price as little as possible, and a stem
 * (drawn by the caller from `left + tagWidth/2` to `x`) keeps the true
 * position readable. With 4 lanes, 16 tags fit any axis at least
 * 4 × (tagWidth + gap) wide.
 */
export function layoutPriceTags(
  bids: ReadonlyArray<{ playerId: string; amount: number }>,
  askingPrice: number,
  axisWidth: number,
  tagWidth: number,
  gap = 6,
  lanes = laneCount(bids.length),
): PlacedTag[] {
  const width = Math.max(tagWidth, axisWidth);
  const scale = askingPrice > 0 ? width / askingPrice : 0;
  const sorted = bids
    .map((b, i) => ({ ...b, i }))
    .sort((a, b) => a.amount - b.amount || a.i - b.i);
  const xOf = (amount: number) => Math.min(width, Math.max(0, amount * scale));
  const placed: PlacedTag[] = [];
  const laneTotal = Math.max(1, lanes);

  for (let lane = 0; lane < laneTotal; lane++) {
    const members = sorted.filter((_, k) => k % laneTotal === lane);
    if (members.length === 0) continue;
    const maxLeft = width - tagWidth;
    const lefts = members.map((m) => Math.min(maxLeft, Math.max(0, xOf(m.amount) - tagWidth / 2)));
    for (let k = 1; k < lefts.length; k++) {
      lefts[k] = Math.max(lefts[k], lefts[k - 1] + tagWidth + gap);
    }
    const last = lefts.length - 1;
    if (lefts[last] > maxLeft) {
      lefts[last] = maxLeft;
      for (let k = last - 1; k >= 0; k--) {
        lefts[k] = Math.min(lefts[k], lefts[k + 1] - tagWidth - gap);
      }
    }
    if (lefts[0] < 0) {
      // More tags than the lane holds: spread them evenly (they overlap).
      const step = members.length > 1 ? maxLeft / (members.length - 1) : 0;
      for (let k = 0; k < lefts.length; k++) lefts[k] = k * step;
    }
    members.forEach((m, k) => {
      placed.push({ playerId: m.playerId, amount: m.amount, lane, left: lefts[k], x: xOf(m.amount) });
    });
  }
  return placed;
}

// ── Funny Messages ──────────────────────────────────────────────────────────

/**
 * TV ballot grid (G): columns × rows for `n` messages, at most 4 × 4, so a
 * 1280×720 or 4:3 screen fits every entry without scrolling.
 */
export function ballotGrid(n: number): { cols: number; rows: number } {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n <= 3) return { cols: n, rows: 1 };
  if (n === 4) return { cols: 2, rows: 2 };
  if (n <= 6) return { cols: 3, rows: 2 };
  if (n <= 8) return { cols: 4, rows: 2 };
  if (n === 9) return { cols: 3, rows: 3 };
  if (n <= 12) return { cols: 4, rows: 3 };
  return { cols: 4, rows: Math.min(4, Math.ceil(n / 4)) };
}

export const VOTING_SKIPPED_COPY: Record<Exclude<FmVotingSkipped, null>, { title: string; detail: string }> = {
  two_players: {
    title: "No vote with two players",
    detail: "You could only vote for each other, so it would always be a tie. Both messages earn participation points.",
  },
  one_entry: {
    title: "Only one message came in",
    detail: "No vote needed — it scores participation points.",
  },
  no_entries: {
    title: "Nobody sent a message",
    detail: "The sellers are relieved. No points this round.",
  },
};

export type FmOutcomeKind = "won" | "tied" | "voted" | "sent" | "none";

/** The phone's own line on the FM results. */
export function fmOutcome(results: FmResults, playerId: string | undefined): {
  kind: FmOutcomeKind;
  entry: FmResultEntry | null;
  points: number;
} {
  const entry = playerId ? results.entries.find((e) => e.playerId === playerId) ?? null : null;
  const points = playerId ? results.scores[playerId] ?? 0 : 0;
  if (!entry) return { kind: "none", entry: null, points };
  if (results.winners.includes(entry.playerId)) {
    return { kind: results.winners.length > 1 ? "tied" : "won", entry, points };
  }
  return { kind: entry.voteCount > 0 ? "voted" : "sent", entry, points };
}

/** J-c for FM: participation, votes, funniest bonus. */
export function fmPointsBreakdown(entry: FmResultEntry, isWinner: boolean): PointsLine[] {
  const out: PointsLine[] = [{ label: "Message sent", points: PARTICIPATION_POINTS, kind: "base" }];
  if (entry.voteCount > 0) {
    out.push({
      label: `${entry.voteCount} vote${entry.voteCount === 1 ? "" : "s"}`,
      points: entry.voteCount * FM_POINTS_PER_VOTE,
      kind: "rank",
    });
  }
  if (isWinner) out.push({ label: "Funniest", points: FM_WINNER_BONUS, kind: "shave" });
  return out;
}

// ── Pictures (content: the listing's "photo") ───────────────────────────────

export const IMAGE_EMOJI: Record<string, string> = {
  "toaster": "🍞", "cactus": "🌵", "guitar": "🎸", "box": "📦",
  "cloak": "🧥", "cart": "🛒", "gravel": "🪨", "gum": "🫧",
  "rock": "🪨", "shoe": "👟", "cloud": "☁️", "modem": "📠",
  "bubble-wrap": "💨", "sunscreen": "🧴", "time-machine": "⏰",
  "volcano": "🌋", "pasta": "🍝", "noodle": "🏊", "map": "🗺️",
  "earmuffs": "🐕", "car": "🚗", "snowmobile": "🛷", "quad": "🏍️",
  "lift-kit": "🧰", "fridge": "🧊", "bench": "🏋️", "flashlight": "🔦",
  "boat": "🚤", "washer": "💦", "chair": "🪑", "toolbox": "🧰",
  "chainsaw": "🪚", "dirt-bike": "🏍️", "grill": "🔥", "camera": "📷",
  "tent": "⛺", "kayak": "🛶", "subwoofer": "🔊",
  "anvil": "🔨", "trampoline": "🤸", "doorknob": "🚪", "shovel": "⛏️",
  "balloon": "🎈", "treadmill": "🏃", "compass": "🧭", "fog": "🌫️",
  "punchbowl": "🥣", "lantern": "🏮", "roomba": "🤖", "smoke": "💨",
  "typewriter": "⌨️", "parachute": "🪂", "clock": "🕰️", "hottub": "🛁",
  "piano": "🎹", "blanket": "🛏️", "telescope": "🔭", "bicycle": "🚲",
  "gnome": "🧙", "earplug": "🔇", "pebble": "🪨", "sidecar": "🏍️",
  "microwave": "📡", "ladder": "🪜", "gem": "💎", "accordion": "🪗",
  "fan": "🌀", "screw": "🔩", "canoe": "🛶", "cutout": "🧍",
  "drone": "🛸", "mat": "🧘", "aquarium": "🐠", "recliner": "🛋️",
  "phone": "☎️", "sundial": "☀️", "unicycle": "🎪", "wind": "🌬️",
  "fryer": "🍳", "level": "📏", "binoculars": "🔭", "puzzle": "🧩",
  "toilet": "🚽",
  "roomba2": "🤖", "waffle": "🧇", "compass2": "🧭", "trampoline2": "🤸",
  "pool": "🏊", "projector": "📽️", "flip-phone": "📱", "sword": "🗡️",
  "skateboard": "🛹", "globe": "🌍", "hammock": "🏖️", "purifier": "💨",
  "spice-rack": "🧂", "karaoke": "🎤", "mannequin": "👤", "bread": "🍞",
  "vhs": "📼", "beanbag": "🛋️", "lava-lamp": "🫧", "megaphone": "📢",
  "generator": "⚡", "tandem": "🚲", "water-bottle": "💧", "rubber-duck": "🦆",
  "alarm": "⏰", "skillet": "🍳", "desk": "🖥️", "hamster-wheel": "🐹",
  "speaker": "🔊", "churn": "🧈", "hose": "🚿", "espresso": "☕",
  "disco": "🪩", "detector": "🔍", "treadmill-desk": "🏃", "lunchbox": "🥪",
  "printer": "🖨️", "pogo": "🦘", "crystal": "🔮", "instant-pot": "🍲",
  "sewing": "🧵", "scooter": "🛴", "spinner": "🌀", "snowglobe": "🏔️",
  "monitor": "👶", "pool-table": "🎱", "solar": "☀️", "fish": "🐟",
  "painting": "🎨", "foghorn": "📯", "ac-unit": "❄️", "turntable": "🎵",
  "e-blanket": "🔥", "ramp": "📐", "pigeon": "🐦", "vacuum": "🧹",
  "neon": "💡", "punching-bag": "🥊", "watering-can": "🚿", "bidet": "💦",
  "cornhole": "🫘", "toaster-oven": "🍞", "walkie": "📻", "fireplace": "🔥",
  "selfie-stick": "🤳", "dino": "🦖", "saddle": "🐴", "leaf-blower": "🍃",
  "grow-light": "🌱", "meter": "🅿️", "keyboard": "⌨️", "mower": "🌿",
  "goggles": "🥽", "rocking-chair": "🪑", "scale": "⚖️", "disco-toilet": "🪩",
  "trimmer": "✂️", "pizza-oven": "🍕", "e-guitar": "🎸", "massage-chair": "💆",
  "doorbell": "🔔", "rc-car": "🏎️", "ice-cream": "🍦", "bonsai": "🌳",
  "chess": "♟️", "smart-fridge": "🧊", "fire-pit": "🔥", "helmet": "⛑️",
  "popcorn": "🍿", "kettle": "🫖", "mini-fridge": "🧊", "ping-pong": "🏓",
  "hula": "💃", "foot-massager": "🦶", "wifi": "📶", "pay-phone": "☎️",
  "tiki": "🗿", "submarine": "🚢", "bull": "🐂", "barrel": "🛢️",
  "sharpener": "✏️", "gears": "⚙️", "camp-stove": "🏕️", "exercise-ball": "⚽",
};

/** The listing's picture (a price tag when the catalogue has no match). */
export function emojiFor(hint: string | undefined): string {
  return (hint && IMAGE_EMOJI[hint]) || "🏷️";
}

// ── Fake listing flavour (deterministic per item) ───────────────────────────

const SELLER_NAMES = [
  "Definitely_Legit_Seller_42", "xX_BargainKing_Xx", "GarageCleanout2026",
  "NotAScam_Promise", "TrustMe_Bro_Sales", "MyWifeSaidSellIt",
  "BasementTreasures99", "OneOwner_Honest", "NeedGoneTODAY",
  "PriceIsNegotiable_Maybe", "DownsizingDave", "Grandmas_Attic_Finds",
  "MovingSale_ASAP", "CashOnly_NoLowballs", "IKnowWhatIHave",
];

const CONDITIONS = [
  "Like New (Used Twice)", "Gently Loved", "It Exists", "Fair (Generous)",
  "Vintage (Old)", "Mint* (*in my opinion)", "Well-Worn Character",
  "Suspiciously Clean", "Battle-Tested", "Collector Grade (Self-Certified)",
  "Needs TLC", "Works On My End",
];

const LOCATIONS = [
  "Parking lot behind Wendy's", "My cousin's garage", "Undisclosed location",
  "Corner of Elm & Regret", "Behind the old Kmart", "Curb pickup only",
  "Somewhere in the tri-state area", "GPS coordinates upon request",
  "The good part of town (trust me)", "Storage unit #???",
];

const SHIPPING_OPTIONS = [
  "Your problem", "Will yeet from porch", "Local pickup, bring a truck",
  "I'll think about shipping", "Carrier pigeon available", "Free if you hurry",
  "Shipping = $500 (it's heavy)", "You figure it out", "Drone delivery (untested)",
];

/** The seller's comeback after a message lands (P5). */
const SELLER_REPLIES = [
  "Seen.", "lol no", "Is this a joke?", "Still available. Not for you.",
  "I know what I have.", "Firm on price.", "Blocked.", "Counteroffer: no.",
  "My lawyer will be in touch.", "Double it and we'll talk.", "Who raised you?",
  "…typing… never mind.",
];

export function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  }
  return h;
}

const pick = <T>(list: readonly T[], key: string): T => list[Math.abs(hashCode(key)) % list.length];

export const fakeSellerName = (hint: string): string => pick(SELLER_NAMES, hint);
export const fakeCondition = (hint: string): string => pick(CONDITIONS, hint + "c");
export const fakeLocation = (hint: string): string => pick(LOCATIONS, hint + "l");
export const fakeShipping = (hint: string): string => pick(SHIPPING_OPTIONS, hint + "s");
export const fakeViews = (hint: string): number => 3 + (Math.abs(hashCode(hint + "v")) % 247);
export const fakeSaves = (hint: string): number => Math.abs(hashCode(hint + "f")) % 18;
export const fakeReviewCount = (hint: string): number => Math.abs(hashCode(hint + "rc")) % 12;
export const sellerReply = (message: string): string => pick(SELLER_REPLIES, message);

export function fakeTimeAgo(hint: string): string {
  const mins = 1 + (Math.abs(hashCode(hint + "t")) % 180);
  if (mins < 60) return `${mins} min ago`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
}

/** Parody seller rating, 1–5 stars (content: part of the fake-listing joke). */
export function fakeStars(hint: string): number {
  return 1 + (Math.abs(hashCode(hint + "r")) % 5);
}

/** The seller avatar's initial (a neutral stand-in for a profile photo). */
export function sellerInitial(hint: string): string {
  return fakeSellerName(hint).replace(/[^A-Za-z]/g, "").charAt(0).toUpperCase() || "S";
}
