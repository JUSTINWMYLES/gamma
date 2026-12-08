<script lang="ts">
  /**
   * Phone game component for "Lowball Marketplace" (registry-25).
   *
   * Supports two modes:
   *   Mode 1 (Classic): bidding → reveal → results
   *   Mode 2 (Funny Messages): browse → pick → write → reveal → vote → results
   *
   * Server messages listened:
   *   Classic: item_listing, bid_confirmed, bid_count_update,
   *            reveal_start, round_result, round_skipped
   *   Funny:   fm_browse_start, fm_pick_confirmed, fm_pick_update,
   *            fm_write_start, fm_write_confirmed, fm_write_update,
   *            fm_reveal_entry, fm_voting_start, fm_vote_confirmed,
   *            fm_vote_rejected, fm_vote_update, fm_result, round_skipped
   *
   * On a mid-round refresh the server's round-state sync replays the current
   * phase AND this player's own status (bid placed / item picked / message
   * sent / vote cast), so every handler below must be safe to re-run.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";

  export let room: Room;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 18). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    // Classic
    | "bidding" | "bid_placed" | "reveal" | "results"
    // Funny Messages
    | "fm_browsing" | "fm_picked" | "fm_writing" | "fm_written"
    | "fm_reveal" | "fm_voting" | "fm_results";

  let subPhase: SubPhase = "waiting";

  // ── Classic: Bidding phase ──────────────────────────────────────

  interface ItemInfo {
    name: string;
    description: string;
    category: string;
    imageHint: string;
  }

  let item: ItemInfo | null = null;
  let askingPrice = 0;
  let characteristics: { label: string; value: string }[] = [];
  let biddingTimeLeft = 0;
  let biddingEndTime = 0;
  let biddingTimer: ReturnType<typeof setInterval> | null = null;

  let bidConfirmed = false;
  let confirmedBidAmount = 0;
  let bidsIn = 0;
  let totalBidders = 0;

  // Bid input — slider value
  let sliderValue = 50; // percentage of asking price

  // ── Classic: Reveal phase ───────────────────────────────────────

  let revealReserve = 0;
  /**
   * G25-4: the TV reveals the bids one by one (800 ms each) and only then the
   * seller's minimum. Hold the reserve back on the phone until the same
   * moment so phones don't spoil the TV's big reveal.
   */
  let reserveRevealed = false;
  let reserveRevealTimer: ReturnType<typeof setTimeout> | null = null;
  const REVEAL_STEP_MS = 800;

  // ── Classic: Results ────────────────────────────────────────────

  let rankings: {
    playerId: string;
    playerName: string;
    amount: number;
    accepted: boolean;
    rank: number;
    pointsEarned: number;
  }[] = [];
  let resultScores: Record<string, number> = {};
  let resultReserve = 0;
  let resultItem: { name: string; category: string; description: string; askingPrice: number; imageHint: string } | null = null;

  // ── Funny Messages state ────────────────────────────────────────

  interface FmItem {
    name: string;
    description: string;
    category: string;
    askingPrice: number;
    imageHint: string;
  }

  let fmItems: FmItem[] = [];
  let fmBrowseTimeLeft = 0;
  let fmBrowseEndTime = 0;
  let fmBrowseTimer: ReturnType<typeof setInterval> | null = null;
  let fmSelectedIndex: number | null = null;
  let fmDetailIndex: number | null = null;
  let fmPicksIn = 0;
  let fmTotalPickers = 0;

  let fmWriteItem: FmItem | null = null;
  let fmWriteTimeLeft = 0;
  let fmWriteEndTime = 0;
  let fmWriteTimer: ReturnType<typeof setInterval> | null = null;
  let fmMessageText = "";
  let fmWriteConfirmed = false;
  let fmWrittenIn = 0;
  let fmTotalWriters = 0;

  let fmRevealPlayerName = "";
  let fmRevealItemName = "";
  let fmRevealIndex = 0;
  let fmRevealTotal = 0;

  let fmVotableEntries: { playerId: string; playerName: string; item: FmItem; message: string }[] = [];
  let fmVotingTimeLeft = 0;
  let fmVotingEndTime = 0;
  let fmVotingTimer: ReturnType<typeof setInterval> | null = null;
  let fmMyVote: string | null = null;
  let fmVoteConfirmed = false;
  let fmVotesIn = 0;
  let fmTotalVoters = 0;

  let fmResults: {
    winner: string | null;
    scores: Record<string, number>;
    entries: { playerId: string; playerName: string; itemName: string; itemDescription: string; itemCategory: string; message: string; voteCount: number }[];
  } | null = null;

  // Round skipped
  let roundSkipped = false;
  let skipReason = "";

  // ── Helpers ──────────────────────────────────────────────────────

  function clearAllTimers() {
    if (biddingTimer) { clearInterval(biddingTimer); biddingTimer = null; }
    if (fmBrowseTimer) { clearInterval(fmBrowseTimer); fmBrowseTimer = null; }
    if (fmWriteTimer) { clearInterval(fmWriteTimer); fmWriteTimer = null; }
    if (fmVotingTimer) { clearInterval(fmVotingTimer); fmVotingTimer = null; }
    if (reserveRevealTimer) { clearTimeout(reserveRevealTimer); reserveRevealTimer = null; }
  }

  function formatPrice(n: number): string {
    return "$" + n.toLocaleString();
  }

  // ── Classic actions ─────────────────────────────────────────────

  function placeBid() {
    if (bidConfirmed || !item) return;
    const amount = Math.round((sliderValue / 100) * askingPrice);
    if (amount < 1) return;
    room.send("game_input", { action: "place_bid", amount });
  }

  // ── Funny Messages actions ──────────────────────────────────────

  function fmOpenListing(index: number) {
    fmDetailIndex = index;
    fmSelectedIndex = index;
  }

  function fmBackToGrid() {
    fmDetailIndex = null;
  }

  function fmConfirmPick() {
    if (fmSelectedIndex == null) return;
    room.send("game_input", { action: "fm_pick_item", itemIndex: fmSelectedIndex });
  }

  function fmSubmitMessage() {
    if (!fmMessageText.trim() || fmWriteConfirmed) return;
    room.send("game_input", { action: "fm_submit_message", message: fmMessageText.trim() });
  }

  function fmBackToBrowsing() {
    // Go back to browsing to pick a different item
    subPhase = "fm_browsing";
    fmSelectedIndex = null;
    fmDetailIndex = null;
    fmWriteItem = null;
    fmMessageText = "";
    if (fmWriteTimer) { clearInterval(fmWriteTimer); fmWriteTimer = null; }
  }

  function fmCastVote(targetId: string) {
    if (fmMyVote || fmVoteConfirmed) return;
    if (targetId === me?.id) return;
    fmMyVote = targetId;
    room.send("game_input", { action: "fm_vote", targetId });
  }

  // ── Classic message handlers ────────────────────────────────────

  function onItemListing(data: {
    item: ItemInfo;
    askingPrice: number;
    characteristics?: { label: string; value: string }[];
    durationMs: number;
    serverTimestamp: number;
  }) {
    subPhase = "bidding";
    item = data.item;
    askingPrice = data.askingPrice;
    characteristics = data.characteristics ?? [];
    bidConfirmed = false;
    sliderValue = 50;
    bidsIn = 0;

    biddingEndTime = data.serverTimestamp + data.durationMs;
    biddingTimeLeft = Math.max(0, (biddingEndTime - Date.now()) / 1000);

    clearAllTimers();
    biddingTimer = setInterval(() => {
      biddingTimeLeft = Math.max(0, (biddingEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onBidConfirmed(data: { amount: number }) {
    bidConfirmed = true;
    confirmedBidAmount = data.amount;
    subPhase = "bid_placed";
  }

  function onBidCountUpdate(data: { bidsIn: number; totalBidders: number }) {
    bidsIn = data.bidsIn;
    totalBidders = data.totalBidders;
  }

  function onRevealStart(data: {
    item: ItemInfo;
    askingPrice: number;
    reserve: number;
    bids: { playerId: string; playerName: string; amount: number }[];
    serverTimestamp: number;
  }) {
    subPhase = "reveal";
    clearAllTimers();
    revealReserve = data.reserve;
    // Same schedule as the TV: one bid per step, then the reserve.
    const revealAt = data.serverTimestamp + (data.bids.length + 1) * REVEAL_STEP_MS;
    const waitMs = Math.max(0, revealAt - Date.now());
    reserveRevealed = waitMs === 0;
    if (!reserveRevealed) {
      reserveRevealTimer = setTimeout(() => {
        reserveRevealed = true;
        reserveRevealTimer = null;
      }, waitMs);
    }
  }

  function onRoundResult(data: {
    item: { name: string; category: string; description: string; askingPrice: number; imageHint: string };
    reserve: number;
    rankings: typeof rankings;
    scores: Record<string, number>;
  }) {
    subPhase = "results";
    clearAllTimers();
    rankings = data.rankings;
    resultScores = data.scores;
    resultReserve = data.reserve;
    resultItem = data.item;
  }

  // ── Funny Messages message handlers ─────────────────────────────

  function onFmBrowseStart(data: {
    items: FmItem[];
    durationMs: number;
    serverTimestamp: number;
  }) {
    subPhase = "fm_browsing";
    fmItems = data.items;
    fmSelectedIndex = null;
    fmDetailIndex = null;
    fmPicksIn = 0;

    fmBrowseEndTime = data.serverTimestamp + data.durationMs;
    fmBrowseTimeLeft = Math.max(0, (fmBrowseEndTime - Date.now()) / 1000);

    clearAllTimers();
    fmBrowseTimer = setInterval(() => {
      fmBrowseTimeLeft = Math.max(0, (fmBrowseEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onFmPickConfirmed(data: { itemIndex: number }) {
    // Don't change subPhase here — fm_write_start will follow immediately
    // from the server with the selected item and remaining time.
    if (typeof data?.itemIndex === "number") fmSelectedIndex = data.itemIndex;
  }

  function onFmPickUpdate(data: { picksIn: number; totalPickers: number }) {
    fmPicksIn = data.picksIn;
    fmTotalPickers = data.totalPickers;
  }

  function onFmWriteStart(data: {
    item: FmItem;
    itemIndex: number;
    durationMs: number;
    serverTimestamp: number;
  }) {
    subPhase = "fm_writing";
    // Keep a draft if this is a resync of the same pick (refresh/reconnect).
    if (fmWriteItem?.name !== data.item?.name) fmMessageText = "";
    fmWriteItem = data.item;
    fmSelectedIndex = data.itemIndex;
    fmWriteConfirmed = false;

    // Use the remaining time from the shared timer
    fmWriteEndTime = data.serverTimestamp + data.durationMs;
    fmWriteTimeLeft = Math.max(0, (fmWriteEndTime - Date.now()) / 1000);

    // Don't clear fmBrowseTimer — it's the same shared clock.
    // But do start a write timer for the write countdown display.
    if (fmWriteTimer) { clearInterval(fmWriteTimer); fmWriteTimer = null; }
    fmWriteTimer = setInterval(() => {
      fmWriteTimeLeft = Math.max(0, (fmWriteEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onFmWriteConfirmed() {
    fmWriteConfirmed = true;
    subPhase = "fm_written";
    if (fmWriteTimer) { clearInterval(fmWriteTimer); fmWriteTimer = null; }
  }

  function onFmWriteUpdate(data: { writtenIn: number; totalWriters: number }) {
    fmWrittenIn = data.writtenIn;
    fmTotalWriters = data.totalWriters;
  }

  function onFmRevealEntry(data: {
    playerId: string;
    playerName: string;
    item: FmItem;
    message: string;
    index?: number;
    total?: number;
  }) {
    subPhase = "fm_reveal";
    clearAllTimers();
    fmRevealPlayerName = data.playerName;
    fmRevealItemName = data.item?.name ?? "";
    fmRevealIndex = typeof data.index === "number" ? data.index : 0;
    fmRevealTotal = typeof data.total === "number" ? data.total : 0;
  }

  function onFmVotingStart(data: {
    durationMs: number;
    serverTimestamp: number;
    totalVoters: number;
    entries: { playerId: string; playerName: string; item: FmItem; message: string }[];
  }) {
    subPhase = "fm_voting";
    clearAllTimers();

    fmVotableEntries = data.entries.filter((e) => e.playerId !== me?.id);
    fmVotingEndTime = data.serverTimestamp + data.durationMs;
    fmVotingTimeLeft = Math.max(0, (fmVotingEndTime - Date.now()) / 1000);
    fmMyVote = null;
    fmVoteConfirmed = false;
    fmVotesIn = 0;
    fmTotalVoters = data.totalVoters;

    fmVotingTimer = setInterval(() => {
      fmVotingTimeLeft = Math.max(0, (fmVotingEndTime - Date.now()) / 1000);
    }, 200);
  }

  function onFmVoteConfirmed(data: { targetId?: string }) {
    fmVoteConfirmed = true;
    if (data?.targetId) fmMyVote = data.targetId;
  }

  /** The server refused the ballot (target left / stale) — let the player pick again. */
  function onFmVoteRejected() {
    fmMyVote = null;
    fmVoteConfirmed = false;
  }

  function onFmVoteUpdate(data: { votesIn: number; totalVoters: number }) {
    fmVotesIn = data.votesIn;
    fmTotalVoters = data.totalVoters;
  }

  function onFmResult(data: typeof fmResults) {
    subPhase = "fm_results";
    fmResults = data;
    clearAllTimers();
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  onMount(() => {
    unsubs = [
      // Classic listeners
      room.onMessage("item_listing", onItemListing),
      room.onMessage("bid_confirmed", onBidConfirmed),
      room.onMessage("bid_count_update", onBidCountUpdate),
      room.onMessage("reveal_start", onRevealStart),
      room.onMessage("round_result", onRoundResult),
      // Funny Messages listeners
      room.onMessage("fm_browse_start", onFmBrowseStart),
      room.onMessage("fm_pick_confirmed", onFmPickConfirmed),
      room.onMessage("fm_pick_update", onFmPickUpdate),
      room.onMessage("fm_write_start", onFmWriteStart),
      room.onMessage("fm_write_confirmed", onFmWriteConfirmed),
      room.onMessage("fm_write_update", onFmWriteUpdate),
      room.onMessage("fm_reveal_entry", onFmRevealEntry),
      room.onMessage("fm_voting_start", onFmVotingStart),
      room.onMessage("fm_vote_confirmed", onFmVoteConfirmed),
      room.onMessage("fm_vote_rejected", onFmVoteRejected),
      room.onMessage("fm_vote_update", onFmVoteUpdate),
      room.onMessage("fm_result", onFmResult),
      // Shared
      room.onMessage("round_skipped", onRoundSkipped),
    ];

    // M21 (theme #1): a refresh mid-round missed the one-shot phase
    // broadcasts; ask the server to re-send the current phase. Sent after the
    // handlers are registered so the reply can't arrive before them.
    requestRoundState(room);
  });

  onDestroy(() => {
    clearAllTimers();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // Derived — Classic
  $: myScore = resultScores[me?.id ?? ""] ?? 0;
  $: myRanking = rankings.find((r) => r.playerId === me?.id);
  $: computedBidAmount = Math.round((sliderValue / 100) * askingPrice);

  // Derived — Funny Messages
  $: fmMyScore = fmResults?.scores[me?.id ?? ""] ?? 0;
  $: fmMyEntry = fmResults?.entries.find((e) => e.playerId === me?.id);

  // Image hint emoji map for phone display
  const IMAGE_EMOJI: Record<string, string> = {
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
    // New items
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
    // Batch 2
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

  // Fake seller names for enriched detail views
  const SELLER_NAMES = [
    "Definitely_Legit_Seller_42", "xX_BargainKing_Xx", "GarageCleanout2026",
    "NotAScam_Promise", "TrustMe_Bro_Sales", "MyWifeSaidSellIt",
    "BasementTreasures99", "OneOwner_Honest", "NeedGoneTODAY",
    "PriceIsNegotiable_Maybe", "DownsizingDave", "Grandmas_Attic_Finds",
    "MovingSale_ASAP", "CashOnly_NoLowballs", "IKnowWhatIHave",
  ];

  // Fake conditions
  const CONDITIONS = [
    "Like New (Used Twice)", "Gently Loved", "It Exists", "Fair (Generous)",
    "Vintage (Old)", "Mint* (*in my opinion)", "Well-Worn Character",
    "Suspiciously Clean", "Battle-Tested", "Collector Grade (Self-Certified)",
    "Needs TLC", "Works On My End",
  ];

  // Fake locations
  const LOCATIONS = [
    "Parking lot behind Wendy's", "My cousin's garage", "Undisclosed location",
    "Corner of Elm & Regret", "Behind the old Kmart", "Curb pickup only",
    "Somewhere in the tri-state area", "GPS coordinates upon request",
    "The good part of town (trust me)", "Storage unit #???",
  ];

  // Fake shipping options
  const SHIPPING_OPTIONS = [
    "Your problem", "Will yeet from porch", "Local pickup, bring a truck",
    "I'll think about shipping", "Carrier pigeon available", "Free if you hurry",
    "Shipping = $500 (it's heavy)", "You figure it out", "Drone delivery (untested)",
  ];

  function fakeSellerName(hint: string): string {
    return SELLER_NAMES[Math.abs(hashCode(hint)) % SELLER_NAMES.length];
  }
  function fakeCondition(hint: string): string {
    return CONDITIONS[Math.abs(hashCode(hint + "c")) % CONDITIONS.length];
  }
  function fakeLocation(hint: string): string {
    return LOCATIONS[Math.abs(hashCode(hint + "l")) % LOCATIONS.length];
  }
  function fakeShipping(hint: string): string {
    return SHIPPING_OPTIONS[Math.abs(hashCode(hint + "s")) % SHIPPING_OPTIONS.length];
  }
  function fakeViews(hint: string): number {
    return 3 + (Math.abs(hashCode(hint + "v")) % 247);
  }
  function fakeSaves(hint: string): number {
    return Math.abs(hashCode(hint + "f")) % 18;
  }
  function fakeTimeAgo(hint: string): string {
    const mins = 1 + (Math.abs(hashCode(hint + "t")) % 180);
    if (mins < 60) return `${mins} min ago`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m ago`;
  }
  function fakeRating(hint: string): string {
    const stars = 1 + (Math.abs(hashCode(hint + "r")) % 5);
    return "★".repeat(stars) + "☆".repeat(5 - stars);
  }
  function fakeReviewCount(hint: string): number {
    return Math.abs(hashCode(hint + "rc")) % 12;
  }

  function hashCode(s: string): number {
    let h = 0;
    for (let i = 0; i < s.length; i++) {
      h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    return h;
  }

  function emojiFor(hint: string): string {
    return IMAGE_EMOJI[hint] ?? "🏷️";
  }
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-6 p-6" style="--game-accent: #22c55e; --game-accent-strong: #16a34a;" data-testid="lowball-marketplace">

  {#if roundSkipped}
    <div class="text-center space-y-3">
      <h2 class="text-xl font-black text-yellow-400">Round Skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-3">
      <p class="text-app-muted">Browsing the marketplace...</p>
      <p class="text-xs text-app-faint">A new listing is coming up</p>
    </div>

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- CLASSIC MODE PHASES                                           -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "bidding"}
    <div class="w-full max-w-sm space-y-5">
      {#if item}
        <div class="bg-app-surface-alt border border-app rounded-xl p-4 space-y-2">
          <div class="flex justify-between items-start">
            <div>
              <p class="text-xs text-emerald-400 uppercase tracking-widest">{item.category}</p>
              <h3 class="text-lg font-black text-app-primary mt-1">{item.name}</h3>
            </div>
            <p class="text-2xl font-black text-emerald-400">{formatPrice(askingPrice)}</p>
          </div>
          <p class="text-sm text-app-muted">{item.description}</p>

          {#if characteristics.length > 0}
            <div class="flex flex-wrap gap-2 pt-1">
              {#each characteristics as trait}
                <span class="inline-flex items-center gap-1 bg-app-surface-dim border border-app rounded-full px-2.5 py-1 text-xs">
                  <span class="text-app-muted">{trait.label}:</span>
                  <span class="text-app-primary font-semibold">{trait.value}</span>
                </span>
              {/each}
            </div>
          {/if}
        </div>

        <div class="text-center">
          <p class="text-3xl font-mono font-black {biddingTimeLeft < 5 ? 'text-red-400' : 'text-app-primary'}">
            {Math.ceil(biddingTimeLeft)}s
          </p>
          <p class="text-xs text-app-faint mt-1">
            {#if bidsIn > 0}
              {bidsIn}/{totalBidders} bids placed
            {:else}
              Make your lowball offer!
            {/if}
          </p>
        </div>

        <div class="space-y-3">
          <div class="flex justify-between items-baseline">
            <p class="text-sm text-app-muted">Your offer:</p>
            <p class="text-2xl font-black text-app-primary">{formatPrice(computedBidAmount)}</p>
          </div>

          <input
            type="range"
            min="5"
            max="95"
            step="1"
            bind:value={sliderValue}
            class="w-full h-3 bg-app-surface-dim rounded-full appearance-none cursor-pointer
              [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-7
              [&::-webkit-slider-thumb]:h-7 [&::-webkit-slider-thumb]:rounded-full
              [&::-webkit-slider-thumb]:bg-emerald-500 [&::-webkit-slider-thumb]:border-2
              [&::-webkit-slider-thumb]:border-emerald-300 [&::-webkit-slider-thumb]:shadow-lg"
          />

          <div class="flex justify-between text-xs text-app-faint">
            <span>{formatPrice(Math.round(askingPrice * 0.05))}</span>
            <span class="text-emerald-500 font-bold">{sliderValue}% of asking</span>
            <span>{formatPrice(Math.round(askingPrice * 0.95))}</span>
          </div>
        </div>

        <button
          class="btn btn-success btn-lg btn-block"
          on:click={placeBid}
        >
          Offer {formatPrice(computedBidAmount)}
        </button>

        <p class="text-xs text-app-faint text-center">
          Bid low... but not TOO low, or the seller will reject your offer!
        </p>
      {/if}
    </div>

  {:else if subPhase === "bid_placed"}
    <div class="text-center space-y-4">
      <div class="bg-emerald-500/15 border border-emerald-500/60 rounded-xl p-4">
        <p class="text-emerald-400 font-bold">Bid Placed!</p>
        <p class="text-2xl font-black text-emerald-400 mt-2">{formatPrice(confirmedBidAmount)}</p>
      </div>
      <p class="text-app-muted">Waiting for other players...</p>
      {#if bidsIn > 0}
        <p class="text-sm text-app-faint">{bidsIn}/{totalBidders} bids in</p>
      {/if}
    </div>

  {:else if subPhase === "reveal"}
    <div class="w-full max-w-sm space-y-4 text-center">
      <h2 class="text-xl font-black text-emerald-400">The Bids Are In!</h2>
      <p class="text-sm text-app-muted">Watch the TV for the dramatic reveal...</p>

      {#if revealReserve > 0 && reserveRevealed}
        <div class="bg-yellow-500/15 border border-yellow-600 rounded-xl p-3">
          <p class="text-xs text-yellow-400 uppercase tracking-widest">Seller's Minimum</p>
          <p class="text-xl font-black text-yellow-400">{formatPrice(revealReserve)}</p>
        </div>
      {:else}
        <div class="flex justify-center gap-1 py-2" aria-label="Revealing offers">
          <span class="w-2 h-2 bg-emerald-400 rounded-full animate-bounce"></span>
          <span class="w-2 h-2 bg-emerald-400 rounded-full animate-bounce" style="animation-delay:0.15s"></span>
          <span class="w-2 h-2 bg-emerald-400 rounded-full animate-bounce" style="animation-delay:0.3s"></span>
        </div>
      {/if}
    </div>

  {:else if subPhase === "results"}
    <div class="w-full max-w-sm space-y-4 overflow-y-auto max-h-[85vh]">
      <div class="text-center sticky top-0 bg-app-surface pb-2 z-10">
        <h2 class="text-xl font-black text-emerald-400">Round Results</h2>
      </div>

      <!-- Item details -->
      {#if resultItem}
        <div class="bg-app-surface-alt border border-app rounded-xl p-4">
          <div class="flex items-center gap-3 mb-2">
            <span class="text-3xl">{emojiFor(resultItem.imageHint)}</span>
            <div class="flex-1 min-w-0">
              <p class="font-black text-app-primary text-lg leading-tight">{resultItem.name}</p>
              <p class="text-xs text-emerald-400 font-bold">{resultItem.category}</p>
            </div>
          </div>
          <p class="text-sm text-app-secondary mb-2">{resultItem.description}</p>
          <div class="flex items-center gap-4 text-xs text-app-muted">
            <span>Asking: <span class="text-app-primary font-bold">{formatPrice(resultItem.askingPrice)}</span></span>
            <span>Reserve: <span class="text-yellow-400 font-bold">{formatPrice(resultReserve)}</span></span>
          </div>
        </div>
      {/if}

      <!-- My result highlight -->
      {#if myRanking}
        <div class="bg-app-surface-alt rounded-xl p-4 text-center">
          <p class="text-xs text-app-muted uppercase tracking-widest mb-1">Your Bid</p>
          <p class="text-2xl font-black {myRanking.accepted ? 'text-emerald-400' : 'text-red-400'}">
            {formatPrice(myRanking.amount)}
          </p>
          <p class="text-sm mt-1 {myRanking.accepted ? 'text-emerald-400' : 'text-red-400'}">
            {myRanking.accepted
              ? myRanking.rank === 1 ? 'BEST DEAL! Winner!' : `Accepted - Rank #${myRanking.rank}`
              : 'REJECTED - Below reserve'}
          </p>
          <p class="text-2xl font-black mt-2 {myScore > 0 ? 'text-green-400' : 'text-app-faint'}">
            +{myScore}
          </p>
        </div>
      {/if}

      <!-- All bids -->
      {#if rankings.length > 0}
        <div class="bg-app-overlay rounded-xl p-3 space-y-2">
          <p class="text-xs text-app-muted uppercase tracking-widest text-center mb-1">All Bids</p>
          {#each rankings.filter(r => r.accepted) as r}
            <div class="flex items-center gap-2 px-2 py-1.5 rounded-lg
              {r.playerId === me?.id ? 'bg-emerald-500/10 border border-emerald-600' : ''}">
              <span class="text-xs text-emerald-400 font-bold w-6">#{r.rank}</span>
              <span class="flex-1 text-sm text-app-primary truncate
                {r.rank === 1 ? 'font-black' : 'font-medium'}">
                {r.playerName}
                {#if r.rank === 1}<span class="text-yellow-400 text-xs ml-1">WINNER</span>{/if}
              </span>
              <span class="text-sm font-mono text-emerald-400">{formatPrice(r.amount)}</span>
              <span class="text-xs text-green-400 font-bold">+{r.pointsEarned}</span>
            </div>
          {/each}
          <!-- Reserve line -->
          <div class="flex items-center gap-2 px-2 py-1">
            <span class="flex-1 border-t border-dashed border-yellow-600"></span>
            <span class="text-xs text-yellow-400 font-bold whitespace-nowrap">RESERVE {formatPrice(resultReserve)}</span>
            <span class="flex-1 border-t border-dashed border-yellow-600"></span>
          </div>
          {#each rankings.filter(r => !r.accepted) as r}
            <div class="flex items-center gap-2 px-2 py-1.5 rounded-lg opacity-50
              {r.playerId === me?.id ? 'bg-red-500/10 border border-red-700' : ''}">
              <span class="text-xs text-red-400 font-bold w-6">x</span>
              <span class="flex-1 text-sm text-app-secondary truncate">{r.playerName}</span>
              <span class="text-sm font-mono text-red-400">{formatPrice(r.amount)}</span>
              <span class="text-xs text-app-faint">+0</span>
            </div>
          {/each}
        </div>
      {/if}
    </div>

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- FUNNY MESSAGES MODE PHASES                                    -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "fm_browsing"}
    <!-- Browse & pick an item -->
    <div class="w-full max-w-md space-y-4 overflow-y-auto max-h-[85vh]">
      <div class="text-center sticky top-0 bg-app-surface pb-2 z-10">
        <h2 class="text-xl font-black text-emerald-400">Pick a Listing!</h2>
        <p class="text-sm text-app-muted mt-1">
          {Math.ceil(fmBrowseTimeLeft)}s remaining
          {#if fmTotalPickers > 0}
            <span class="ml-1 text-app-faint">({fmPicksIn}/{fmTotalPickers} picked)</span>
          {/if}
        </p>
      </div>

      {#if fmDetailIndex == null}
        <div class="grid grid-cols-2 gap-3">
          {#each fmItems as fmItem, i}
            <button
              class="text-left rounded-xl border p-2 transition-all active:scale-[0.98]
                {fmSelectedIndex === i
                  ? 'border-emerald-500 bg-emerald-500/10'
                  : 'border-app bg-app-surface-alt active:border-emerald-500'}"
              on:click={() => fmOpenListing(i)}
            >
              <div class="h-24 rounded-lg bg-app-surface-dim border border-app flex items-center justify-center mb-2">
                <span class="text-4xl">{emojiFor(fmItem.imageHint)}</span>
              </div>
              <p class="text-sm font-bold text-app-primary line-clamp-1">{fmItem.name}</p>
              <p class="text-xs text-emerald-400 font-bold mt-1">{formatPrice(fmItem.askingPrice)}</p>
            </button>
          {/each}
        </div>
      {:else}
        {@const listing = fmItems[fmDetailIndex]}
        {#if listing}
          <div class="bg-app-surface-alt border border-app rounded-xl overflow-hidden space-y-0">
            <!-- Image hero -->
            <div class="h-44 bg-app-surface-dim border-b border-app flex items-center justify-center relative">
              <span class="text-7xl">{emojiFor(listing.imageHint)}</span>
              <span class="absolute top-2 right-2 bg-black/60 text-xs text-app-secondary px-2 py-0.5 rounded-full">
                {fakeViews(listing.imageHint)} views
              </span>
              <span class="absolute top-2 left-2 bg-emerald-700/90 text-xs text-white px-2 py-0.5 rounded-full">
                {fakeTimeAgo(listing.imageHint)}
              </span>
            </div>

            <div class="p-4 space-y-3">
              <!-- Title + Price -->
              <div>
                <p class="text-xs text-emerald-400 uppercase tracking-widest">{listing.category}</p>
                <h3 class="text-xl font-black text-app-primary mt-1">{listing.name}</h3>
                <p class="text-2xl font-black text-emerald-400 mt-1">{formatPrice(listing.askingPrice)}</p>
                <p class="text-xs text-app-faint mt-0.5">or best offer &bull; {fakeSaves(listing.imageHint)} saves</p>
              </div>

              <!-- Description -->
              <p class="text-sm text-app-muted">{listing.description}</p>

              <!-- Details grid -->
              <div class="grid grid-cols-2 gap-2 text-xs">
                <div class="bg-app-overlay rounded-lg p-2">
                  <p class="text-app-faint uppercase tracking-wider">Condition</p>
                  <p class="text-yellow-400 font-semibold mt-0.5">{fakeCondition(listing.imageHint)}</p>
                </div>
                <div class="bg-app-overlay rounded-lg p-2">
                  <p class="text-app-faint uppercase tracking-wider">Shipping</p>
                  <p class="text-app-secondary font-semibold mt-0.5">{fakeShipping(listing.imageHint)}</p>
                </div>
                <div class="bg-app-overlay rounded-lg p-2 col-span-2">
                  <p class="text-app-faint uppercase tracking-wider">Location</p>
                  <p class="text-app-secondary font-semibold mt-0.5">{fakeLocation(listing.imageHint)}</p>
                </div>
              </div>

              <!-- Seller info -->
              <div class="flex items-center gap-3 border-t border-app pt-3">
                <div class="w-9 h-9 bg-app-surface-dim rounded-full flex items-center justify-center flex-shrink-0">
                  <span class="text-sm">🤷</span>
                </div>
                <div class="flex-1 min-w-0">
                  <p class="text-sm font-semibold text-app-secondary truncate">{fakeSellerName(listing.imageHint)}</p>
                  <p class="text-xs text-app-faint">
                    {fakeRating(listing.imageHint)} ({fakeReviewCount(listing.imageHint)} reviews)
                  </p>
                </div>
              </div>

              <!-- Action buttons -->
              <div class="grid grid-cols-2 gap-2 pt-1">
                <button
                  class="btn btn-secondary"
                  on:click={fmBackToGrid}
                >Back to List</button>
                <button
                  class="btn btn-success"
                  on:click={fmConfirmPick}
                >Send Message</button>
              </div>
            </div>
          </div>
        {/if}
      {/if}
    </div>

  {:else if subPhase === "fm_picked"}
    <!-- Waiting for others to pick -->
    <div class="text-center space-y-4">
      <div class="bg-emerald-500/15 border border-emerald-500/60 rounded-xl p-4">
        <p class="text-emerald-400 font-bold text-lg">Item Picked!</p>
        <p class="text-app-secondary text-sm mt-1">Waiting for other players...</p>
      </div>
      {#if fmSelectedIndex != null && fmItems[fmSelectedIndex]}
        <div class="bg-app-surface-alt rounded-xl p-3">
          <span class="text-2xl">{emojiFor(fmItems[fmSelectedIndex].imageHint)}</span>
          <p class="font-bold text-app-primary mt-1">{fmItems[fmSelectedIndex].name}</p>
        </div>
      {/if}
      {#if fmTotalPickers > 0}
        <p class="text-sm text-app-muted">{fmPicksIn}/{fmTotalPickers} have picked</p>
      {/if}
    </div>

  {:else if subPhase === "fm_writing"}
    <!-- Write a message to the seller -->
    <div class="w-full max-w-sm space-y-4">
      <div class="text-center">
        <h2 class="text-xl font-black text-emerald-400">Write to the Seller!</h2>
        <p class="text-sm text-app-muted mt-1">
          {Math.ceil(fmWriteTimeLeft)}s remaining
        </p>
      </div>

      {#if fmWriteItem}
        <div class="bg-app-surface-alt border border-app rounded-xl p-3 flex items-center gap-3">
          <span class="text-3xl">{emojiFor(fmWriteItem.imageHint)}</span>
          <div class="flex-1 min-w-0">
            <p class="font-bold text-app-primary">{fmWriteItem.name}</p>
            <p class="text-xs text-emerald-400">{formatPrice(fmWriteItem.askingPrice)}</p>
          </div>
          <button
            class="btn btn-ghost btn-sm flex-shrink-0 min-h-[44px]"
            on:click={fmBackToBrowsing}
          >Change</button>
        </div>
      {/if}

      <textarea
        class="field h-28 resize-none"
        placeholder="Write your funniest message to the seller..."
        maxlength="200"
        bind:value={fmMessageText}
      ></textarea>

      <div class="flex justify-between items-center">
        <p class="text-xs text-app-faint">{fmMessageText.length}/200</p>
        {#if fmTotalWriters > 0}
          <p class="text-xs text-app-faint">{fmWrittenIn}/{fmTotalWriters} submitted</p>
        {/if}
      </div>

      <button
        class="btn btn-success btn-lg btn-block"
        disabled={!fmMessageText.trim()}
        on:click={fmSubmitMessage}
      >Send Message</button>
    </div>

  {:else if subPhase === "fm_written"}
    <!-- Waiting for others to write -->
    <div class="text-center space-y-4">
      <div class="bg-emerald-500/15 border border-emerald-500/60 rounded-xl p-4">
        <p class="text-emerald-400 font-bold">Message Sent!</p>
        <p class="text-app-secondary text-sm mt-1">Waiting for others...</p>
      </div>
      {#if fmTotalWriters > 0}
        <p class="text-sm text-app-muted">{fmWrittenIn}/{fmTotalWriters} submitted</p>
      {/if}
    </div>

  {:else if subPhase === "fm_reveal"}
    <!-- Watching messages on TV -->
    <div class="text-center space-y-4">
      <h2 class="text-xl font-black text-emerald-400">Message Reveal!</h2>
      {#if fmRevealTotal > 0}
        <p class="eyebrow">Message {fmRevealIndex + 1} of {fmRevealTotal}</p>
      {/if}
      {#if fmRevealPlayerName}
        <p class="text-lg text-app-secondary">
          <span class="font-bold text-app-primary">{fmRevealPlayerName}</span>
          wrote about <span class="text-emerald-400">{fmRevealItemName}</span>
        </p>
      {/if}
      <p class="text-app-faint text-sm">Watch the TV!</p>
    </div>

  {:else if subPhase === "fm_voting"}
    <!-- Vote for funniest -->
    <div class="w-full max-w-sm space-y-4">
      <div class="text-center">
        <h2 class="text-xl font-black text-emerald-400">Vote for the Funniest!</h2>
        <p class="text-sm text-app-muted mt-1">
          {Math.ceil(fmVotingTimeLeft)}s remaining
          {#if fmVotesIn > 0}
            <span class="ml-2 text-app-faint">({fmVotesIn}/{fmTotalVoters} voted)</span>
          {/if}
        </p>
      </div>

      {#if fmVoteConfirmed}
        <div class="bg-emerald-500/15 border border-emerald-500/60 rounded-xl p-4 text-center">
          <p class="text-emerald-400 font-bold">Vote submitted!</p>
          <p class="text-app-secondary text-sm mt-1">Waiting for others...</p>
        </div>
      {:else}
        <div class="space-y-2">
          {#each fmVotableEntries as entry}
            <button
              class="w-full text-left px-4 py-3 rounded-xl border transition-colors active:scale-[0.98]
                {fmMyVote === entry.playerId
                  ? 'border-emerald-500 bg-emerald-500/15 text-app-primary'
                  : 'border-app bg-app-surface-alt text-app-secondary active:border-emerald-500'}"
              on:click={() => fmCastVote(entry.playerId)}
              disabled={!!fmMyVote}
            >
              <div class="flex items-start gap-3">
                <div class="w-14 h-14 rounded-xl bg-app-surface-dim border border-app flex items-center justify-center flex-shrink-0">
                  <span class="text-3xl">{emojiFor(entry.item.imageHint)}</span>
                </div>
                <div class="flex-1 min-w-0 space-y-1">
                  <div class="flex items-center gap-2">
                    <p class="font-semibold text-app-primary truncate">{entry.playerName}</p>
                    <span class="text-[10px] uppercase tracking-widest text-emerald-400">{entry.item.category}</span>
                  </div>
                  <p class="text-sm font-bold text-app-primary truncate">{entry.item.name}</p>
                  <p class="text-xs text-app-muted line-clamp-2">{entry.item.description}</p>
                  <p class="text-sm text-app-secondary italic line-clamp-3">"{entry.message}"</p>
                </div>
              </div>
            </button>
          {/each}
        </div>
      {/if}
    </div>

  {:else if subPhase === "fm_results"}
    <!-- Funny Messages results -->
    <div class="w-full max-w-sm space-y-4 overflow-y-auto max-h-[85vh]">
      <div class="text-center sticky top-0 bg-app-surface pb-2 z-10">
        <h2 class="text-xl font-black text-emerald-400">Results</h2>
      </div>

      {#if fmResults}
        <!-- Winner highlight -->
        {#if fmResults.winner}
          {@const winnerEntry = fmResults.entries.find((e) => e.playerId === fmResults?.winner)}
          <div class="bg-yellow-500/15 border border-yellow-500 rounded-xl p-4 text-center">
            <p class="text-xs text-yellow-400 uppercase tracking-widest mb-1">Funniest Message</p>
            <p class="text-2xl font-black text-app-primary">{winnerEntry?.playerName ?? "???"}</p>
            <p class="text-sm text-yellow-400 mt-1">{winnerEntry?.voteCount ?? 0} votes</p>
            {#if winnerEntry?.message}
              <p class="text-sm text-app-secondary mt-2 italic">"{winnerEntry.message}"</p>
            {/if}
          </div>
        {/if}

        <!-- My score -->
        <div class="bg-app-surface-alt rounded-xl p-4 text-center">
          <p class="text-xs text-app-muted uppercase tracking-widest mb-1">Your Score</p>
          <p class="text-3xl font-black {fmMyScore > 0 ? 'text-green-400' : 'text-app-faint'}">
            +{fmMyScore}
          </p>
          {#if fmMyEntry}
            <p class="text-xs text-app-faint mt-1">
              {fmMyEntry.voteCount} vote{fmMyEntry.voteCount !== 1 ? 's' : ''} received
            </p>
          {/if}
        </div>

        <!-- All entries -->
        {#if fmResults.entries.length > 0}
          <div class="space-y-2">
            <p class="text-xs text-app-muted uppercase tracking-widest text-center">All Messages</p>
            {#each [...fmResults.entries].sort((a, b) => b.voteCount - a.voteCount) as entry, i}
              <div class="bg-app-overlay rounded-xl p-3
                {entry.playerId === me?.id ? 'border border-emerald-600 bg-emerald-500/10' : 'border border-app'}">
                <div class="flex items-center gap-2 mb-1">
                  <span class="text-xs text-app-faint font-mono w-5">#{i + 1}</span>
                  <span class="flex-1 text-sm font-bold text-app-primary truncate">
                    {entry.playerName}
                    {#if entry.playerId === fmResults.winner}
                      <span class="text-yellow-400 text-xs ml-1">WINNER</span>
                    {/if}
                  </span>
                  <span class="text-xs text-emerald-400 font-bold">{entry.voteCount}v</span>
                  <span class="text-xs text-green-400">+{fmResults.scores[entry.playerId] ?? 0}</span>
                </div>
                <p class="text-xs text-app-muted mb-1">{entry.itemName} &middot; {entry.itemCategory}</p>
                <p class="text-sm text-app-secondary italic">"{entry.message}"</p>
              </div>
            {/each}
          </div>
        {/if}
      {/if}
    </div>
  {/if}
</div>
