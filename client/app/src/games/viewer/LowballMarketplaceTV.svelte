<script lang="ts">
  /**
   * TV game component for "Lowball Marketplace" (registry-25).
   *
   * Displays the shared-screen view for two modes:
   *
   * Mode 1 (Classic):
   *   - Item listing (fake marketplace ad)
   *   - Bid countdown + anonymous bid progress
   *   - Dramatic reveal: bids shown one by one, then reserve revealed
   *   - Round results with rankings and scores
   *
   * Mode 2 (Funny Messages):
   *   - Browse grid: items available for players to pick
   *   - Write phase: "Players are writing messages..." with progress
   *   - Reveal: each message shown dramatically with item card
   *   - Voting: show candidates + progress
   *   - Results: messages with vote counts, winner, overall standings
   *
   * Server messages listened:
   *   Classic: item_listing, bid_count_update, reveal_start,
   *            round_result, round_skipped
   *   Funny:   fm_browse_start, fm_player_status, fm_write_update,
   *            fm_reveal_entry, fm_voting_start, fm_vote_update,
   *            fm_result, round_skipped
   *
   * Display-only (GX-02): this component never sends. When the TV joins or
   * refreshes mid-round the server pushes the current phase snapshot
   * (`fm_browse_start` then carries `statuses` for the dashboard), so every
   * handler must be safe to re-run.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    // Classic
    | "listing" | "reveal" | "results"
    // Funny Messages
    | "fm_browsing" | "fm_reveal" | "fm_voting" | "fm_results";

  let subPhase: SubPhase = "waiting";

  // ── Classic: Listing phase ──────────────────────────────────────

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
  let bidsIn = 0;
  let totalBidders = 0;

  // ── Classic: Reveal phase ───────────────────────────────────────

  let revealReserve = 0;
  let revealBids: { playerId: string; playerName: string; amount: number }[] = [];
  let revealedCount = 0;
  let reserveRevealed = false;
  let revealInterval: ReturnType<typeof setInterval> | null = null;

  // ── Classic: Results ────────────────────────────────────────────

  let rankings: {
    playerId: string;
    playerName: string;
    amount: number;
    accepted: boolean;
    rank: number;
    pointsEarned: number;
  }[] = [];
  let resultReserve = 0;
  let resultItemName = "";
  let resultItemDescription = "";
  let resultItemCategory = "";
  let resultItemAskingPrice = 0;
  let resultItemImageHint = "";

  // ── Funny Messages state ────────────────────────────────────────

  interface FmItem {
    name: string;
    description: string;
    category: string;
    askingPrice: number;
    imageHint: string;
  }

  // Browse phase
  let fmItems: FmItem[] = [];
  let fmBrowseTimeLeft = 0;
  let fmBrowseEndTime = 0;
  let fmBrowseTimer: ReturnType<typeof setInterval> | null = null;

  // Write phase (combined with browse — same shared timer)
  let fmWrittenIn = 0;
  let fmTotalWriters = 0;

  // Player status dashboard
  interface FmPlayerStatus {
    playerId: string;
    playerName: string;
    status: "browsing" | "writing" | "submitted";
  }
  let fmPlayerStatuses: Map<string, FmPlayerStatus> = new Map();

  // Disco clap sound effect
  let discoClap: HTMLAudioElement | null = null;

  // Reveal phase — structured reveal with animation steps
  let fmRevealPlayerName = "";
  let fmRevealItem: FmItem | null = null;
  let fmRevealMessage = "";
  /** 0-based position of the current reveal and the number of entries. */
  let fmRevealIndex = 0;
  let fmRevealTotal = 0;
  /** Animation step for current reveal: 0=intro, 1=listing, 2=message */
  let fmRevealStep = 0;
  let fmRevealStepTimer: ReturnType<typeof setTimeout> | null = null;

  // Voting phase
  let fmVotingEntries: { playerId: string; playerName: string; item: FmItem; message: string }[] = [];
  let fmVotingTimeLeft = 0;
  let fmVotingEndTime = 0;
  let fmVotingTimer: ReturnType<typeof setInterval> | null = null;
  let fmVotesIn = 0;
  let fmTotalVoters = 0;
  /** G25-4: compact grid once the ballot would overflow a single column. */
  $: fmVotingColumns = fmVotingEntries.length > 8 ? 3 : fmVotingEntries.length > 4 ? 2 : 1;

  // Results
  let fmResults: {
    winner: string | null;
    scores: Record<string, number>;
    entries: { playerId: string; playerName: string; itemName: string; itemDescription?: string; itemCategory?: string; message: string; voteCount: number }[];
  } | null = null;

  // Round skipped
  let roundSkipped = false;
  let skipReason = "";

  // ── Image hint emoji map ─────────────────────────────────────────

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

  function emojiFor(hint: string): string {
    return IMAGE_EMOJI[hint] ?? "🏷️";
  }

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

  // ── Helpers ──────────────────────────────────────────────────────

  function clearAllTimers() {
    if (biddingTimer) { clearInterval(biddingTimer); biddingTimer = null; }
    if (revealInterval) { clearInterval(revealInterval); revealInterval = null; }
    if (fmBrowseTimer) { clearInterval(fmBrowseTimer); fmBrowseTimer = null; }
    if (fmVotingTimer) { clearInterval(fmVotingTimer); fmVotingTimer = null; }
    if (fmRevealStepTimer) { clearTimeout(fmRevealStepTimer); fmRevealStepTimer = null; }
  }

  function formatPrice(n: number): string {
    return "$" + n.toLocaleString();
  }

  /** Delay (ms) between revealed bids — mirrored by the phone's reserve reveal. */
  const REVEAL_STEP_MS = 800;
  /** FM reveal: the ad shows first, the message pops in after this long. */
  const FM_MESSAGE_DELAY_MS = 5000;

  // ── Classic message handlers ─────────────────────────────────────

  function onItemListing(data: {
    item: ItemInfo;
    askingPrice: number;
    characteristics?: { label: string; value: string }[];
    durationMs: number;
    serverTimestamp: number;
  }) {
    subPhase = "listing";
    item = data.item;
    askingPrice = data.askingPrice;
    characteristics = data.characteristics ?? [];
    bidsIn = 0;
    totalBidders = 0;

    biddingEndTime = data.serverTimestamp + data.durationMs;
    biddingTimeLeft = Math.max(0, (biddingEndTime - Date.now()) / 1000);

    clearAllTimers();
    biddingTimer = setInterval(() => {
      biddingTimeLeft = Math.max(0, (biddingEndTime - Date.now()) / 1000);
    }, 100);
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

    item = data.item;
    askingPrice = data.askingPrice;
    revealReserve = data.reserve;
    revealBids = data.bids; // sorted lowest to highest from server

    // Animate reveal: show one bid every 800ms, then reserve. Resume from the
    // elapsed step when this is a mid-reveal resync (TV refresh/late join).
    let step = Math.max(0, Math.floor((Date.now() - data.serverTimestamp) / REVEAL_STEP_MS));
    revealedCount = Math.min(step, revealBids.length);
    reserveRevealed = step > revealBids.length;
    if (reserveRevealed) return;
    revealInterval = setInterval(() => {
      step++;
      if (step <= revealBids.length) {
        revealedCount = step;
      } else {
        reserveRevealed = true;
        if (revealInterval) { clearInterval(revealInterval); revealInterval = null; }
      }
    }, REVEAL_STEP_MS);
  }

  function onRoundResult(data: {
    item: { name: string; category: string; description?: string; askingPrice?: number; imageHint?: string };
    reserve: number;
    rankings: typeof rankings;
    scores: Record<string, number>;
  }) {
    subPhase = "results";
    clearAllTimers();
    rankings = data.rankings;
    resultReserve = data.reserve;
    resultItemName = data.item.name;
    resultItemDescription = data.item.description ?? "";
    resultItemCategory = data.item.category;
    resultItemAskingPrice = data.item.askingPrice ?? 0;
    resultItemImageHint = data.item.imageHint ?? "";
  }

  // ── Funny Messages message handlers ──────────────────────────────

  function onFmBrowseStart(data: {
    items: FmItem[];
    durationMs: number;
    serverTimestamp: number;
    /** Present only on a resync snapshot (GX-02). */
    statuses?: { playerId: string; playerName: string; status: FmPlayerStatus["status"] }[];
  }) {
    subPhase = "fm_browsing";
    fmItems = data.items;
    fmWrittenIn = 0;
    fmTotalWriters = 0;

    // Initialize all players as "browsing"
    fmPlayerStatuses = new Map();
    for (const p of state.players.values()) {
      if (p.isConnected && !p.isEliminated) {
        fmPlayerStatuses.set(p.id, {
          playerId: p.id,
          playerName: p.name,
          status: "browsing",
        });
      }
    }
    for (const st of data.statuses ?? []) {
      fmPlayerStatuses.set(st.playerId, { ...st });
    }
    fmPlayerStatuses = fmPlayerStatuses; // trigger reactivity

    fmBrowseEndTime = data.serverTimestamp + data.durationMs;
    fmBrowseTimeLeft = Math.max(0, (fmBrowseEndTime - Date.now()) / 1000);

    clearAllTimers();
    fmBrowseTimer = setInterval(() => {
      fmBrowseTimeLeft = Math.max(0, (fmBrowseEndTime - Date.now()) / 1000);
    }, 100);
  }

  function onFmPlayerStatus(data: { playerId: string; playerName: string; status: string }) {
    const existing = fmPlayerStatuses.get(data.playerId);
    if (existing) {
      existing.status = data.status as FmPlayerStatus["status"];
    } else {
      fmPlayerStatuses.set(data.playerId, {
        playerId: data.playerId,
        playerName: data.playerName,
        status: data.status as FmPlayerStatus["status"],
      });
    }
    fmPlayerStatuses = fmPlayerStatuses; // trigger reactivity

    // Play disco_clap when a player submits
    if (data.status === "submitted" && discoClap) {
      discoClap.currentTime = 0;
      discoClap.play().catch(() => {});
    }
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
    serverTimestamp?: number;
  }) {
    subPhase = "fm_reveal";
    clearAllTimers();

    fmRevealPlayerName = data.playerName;
    fmRevealItem = data.item;
    fmRevealMessage = data.message;
    fmRevealIndex = typeof data.index === "number" ? data.index : fmRevealIndex + 1;
    fmRevealTotal = typeof data.total === "number" ? data.total : 0;

    // Show the ad immediately, then reveal the message after 5 seconds
    // (or straight away when resyncing past that point).
    const elapsed = typeof data.serverTimestamp === "number" ? Date.now() - data.serverTimestamp : 0;
    const waitMs = Math.max(0, FM_MESSAGE_DELAY_MS - elapsed);
    fmRevealStep = waitMs === 0 ? 2 : 1;
    if (waitMs > 0) {
      fmRevealStepTimer = setTimeout(() => {
        fmRevealStep = 2;
        fmRevealStepTimer = null;
      }, waitMs);
    }
  }

  function onFmVotingStart(data: {
    durationMs: number;
    serverTimestamp: number;
    totalVoters: number;
    entries: { playerId: string; playerName: string; item: FmItem; message: string }[];
  }) {
    subPhase = "fm_voting";
    clearAllTimers();
    fmVotingEntries = data.entries;
    fmVotesIn = 0;
    fmTotalVoters = data.totalVoters;

    fmVotingEndTime = data.serverTimestamp + data.durationMs;
    fmVotingTimeLeft = Math.max(0, (fmVotingEndTime - Date.now()) / 1000);

    fmVotingTimer = setInterval(() => {
      fmVotingTimeLeft = Math.max(0, (fmVotingEndTime - Date.now()) / 1000);
    }, 100);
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
    // GX-02: display-only — a TV that (re)joins mid-round is pushed the
    // current phase by the server; it never asks for it.

    // Initialize disco clap sound effect
    discoClap = new Audio("/disco_clap.wav");
    discoClap.volume = 0.6;

    unsubs = [
      // Classic listeners
      room.onMessage("item_listing", onItemListing),
      room.onMessage("bid_count_update", onBidCountUpdate),
      room.onMessage("reveal_start", onRevealStart),
      room.onMessage("round_result", onRoundResult),
      // Funny Messages listeners
      room.onMessage("fm_browse_start", onFmBrowseStart),
      room.onMessage("fm_player_status", onFmPlayerStatus),
      room.onMessage("fm_write_update", onFmWriteUpdate),
      room.onMessage("fm_reveal_entry", onFmRevealEntry),
      room.onMessage("fm_voting_start", onFmVotingStart),
      room.onMessage("fm_vote_update", onFmVoteUpdate),
      room.onMessage("fm_result", onFmResult),
      // Shared
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearAllTimers();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived values ──────────────────────────────────────────────

  $: itemEmoji = item ? (IMAGE_EMOJI[item.imageHint] ?? "🏷️") : "🏷️";
  $: acceptedRankings = rankings.filter((r) => r.accepted);
  $: rejectedRankings = rankings.filter((r) => !r.accepted);
  $: fmSortedEntries = fmResults
    ? [...fmResults.entries].sort((a, b) => b.voteCount - a.voteCount)
    : [];
  $: fmWinnerEntry = fmResults
    ? fmResults.entries.find((e) => e.playerId === fmResults?.winner)
    : null;
  $: fmStatusList = [...fmPlayerStatuses.values()];
  // Results views stop at ten bids / six messages: a TV can't scroll.
  const BIDS_SHOWN = 10;
  const FM_SHOWN = 6;
  $: acceptedShown = acceptedRankings.slice(0, BIDS_SHOWN);
  $: rejectedShown = rejectedRankings.slice(0, Math.max(0, BIDS_SHOWN - acceptedShown.length));
  $: bidsHidden = acceptedRankings.length + rejectedRankings.length - acceptedShown.length - rejectedShown.length;
</script>

<div class="flex-1 min-h-0 flex flex-col items-center justify-center gap-[3vh] px-10 py-[4vh]" style="--game-accent: #22c55e; --game-accent-strong: #16a34a;" data-testid="lowball-marketplace-tv">

  <!-- Round header -->
  <p class="text-sm text-app-muted uppercase tracking-widest">
    Lowball Marketplace — {getRoundProgressLabel(state)}
  </p>

  {#if roundSkipped}
    <div class="text-center space-y-4">
      <h1 class="text-3xl font-black text-yellow-400">Round Skipped</h1>
      <p class="text-xl text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-4">
      <h1 class="text-4xl font-black text-emerald-400">Lowball Marketplace</h1>
      <p class="text-xl text-app-secondary">Finding the next listing...</p>
    </div>

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- CLASSIC MODE PHASES                                           -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "listing"}
    <!-- Item listing — fake marketplace ad -->
    <div class="w-full max-w-3xl">
      <!-- Marketplace header bar -->
      <div class="bg-emerald-500/15 border-b border-emerald-600 rounded-t-2xl px-6 py-3 flex items-center gap-3">
        <span class="text-2xl">🏪</span>
        <span class="text-emerald-400 font-bold uppercase tracking-widest text-sm">Lowball Marketplace</span>
        <span class="ml-auto text-xs text-app-faint">Listed just now</span>
      </div>

      <!-- Item card -->
      <!-- Sized to the screen height; on a 540p TV the card, timer and
           prompt ran under the music credit. -->
      <div class="bg-app-surface-alt border-x border-b border-app rounded-b-2xl px-8 py-[3vh] space-y-[2.5vh]">
        <div class="flex gap-8 items-start">
          <!-- Image placeholder -->
          <div class="h-[min(10rem,20vh)] w-[min(10rem,20vh)] bg-app-surface-dim rounded-xl flex items-center justify-center flex-shrink-0 border border-app">
            <span class="text-[clamp(2.75rem,9vh,4.5rem)] leading-none">{itemEmoji}</span>
          </div>

          <!-- Item details -->
          <div class="flex-1 space-y-3">
            {#if item}
              <p class="text-xs text-emerald-400 uppercase tracking-widest">{item.category}</p>
              <h2 class="text-3xl font-black text-app-primary">{item.name}</h2>
              <p class="text-lg text-app-muted">{item.description}</p>
              {#if characteristics.length > 0}
                <div class="flex flex-wrap gap-2 mt-1">
                  {#each characteristics as c}
                    <span class="inline-flex items-center gap-1.5 px-3 py-1 bg-app-overlay border border-app rounded-full text-sm">
                      <span class="text-app-muted">{c.label}:</span>
                      <span class="font-semibold text-app-primary">{c.value}</span>
                    </span>
                  {/each}
                </div>
              {/if}
            {/if}
          </div>

          <!-- Price -->
          <div class="text-right flex-shrink-0">
            <p class="text-xs text-app-muted uppercase tracking-widest">Asking Price</p>
            <p class="text-4xl font-black text-emerald-400">{formatPrice(askingPrice)}</p>
            <p class="text-xs text-app-faint mt-1">or best offer</p>
          </div>
        </div>

        <!-- Fake seller info (flavour: left out on short screens) -->
        <div class="border-t border-app pt-[2vh] flex items-center gap-4 [@media(max-height:600px)]:hidden">
          <div class="w-10 h-10 bg-app-surface-dim rounded-full flex items-center justify-center">
            <span class="text-lg">🤷</span>
          </div>
          <div>
            <p class="text-sm font-semibold text-app-secondary">Definitely_Legit_Seller_42</p>
            <p class="text-xs text-app-faint">Member since yesterday &bull; 0 reviews</p>
          </div>
          <!-- With characteristics, the chips above already show them. -->
          {#if characteristics.length === 0}
            <div class="ml-auto text-right">
              <p class="text-xs text-app-faint">Condition: <span class="text-yellow-400">It exists</span></p>
              <p class="text-xs text-app-faint">Shipping: <span class="text-app-muted">Your problem</span></p>
            </div>
          {/if}
        </div>
      </div>
    </div>

    <!-- Timer beside the prompt and bid progress: one row instead of three. -->
    <div class="flex items-center justify-center gap-8">
      <p class="text-[clamp(2.75rem,9vh,3.75rem)] leading-none font-mono font-black {biddingTimeLeft < 5 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
        {Math.ceil(biddingTimeLeft)}
      </p>
      <div class="space-y-2 text-left">
      <p class="text-xl text-app-secondary">Place your lowball offers on your phones!</p>

      <!-- Bid progress -->
      {#if totalBidders > 0}
        <div class="w-64">
          <div class="flex justify-between text-sm text-app-muted mb-1">
            <span>Bids placed</span>
            <span>{bidsIn} / {totalBidders}</span>
          </div>
          <div class="h-3 bg-app-surface-dim rounded-full overflow-hidden">
            <div
              class="h-full bg-emerald-500 rounded-full transition-all"
              style="width:{(bidsIn / totalBidders) * 100}%"
            ></div>
          </div>
        </div>
      {/if}
      </div>
    </div>

  {:else if subPhase === "reveal"}
    <!-- Dramatic reveal -->
    <div class="w-full max-w-3xl space-y-6">
      <div class="text-center">
        <h1 class="text-3xl font-black text-emerald-400">The Offers Are In!</h1>
        {#if item}
          <p class="text-lg text-app-muted mt-2">
            <span class="text-2xl mr-2">{itemEmoji}</span>
            {item.name} — Asking {formatPrice(askingPrice)}
          </p>
        {/if}
      </div>

      <!-- Bids revealed one by one -->
      <div class="space-y-2 max-w-lg mx-auto">
        {#each revealBids as bid, i}
          {#if i < revealedCount}
            {@const isAboveReserve = bid.amount >= revealReserve}
            <div
              class="flex items-center gap-4 px-5 py-3 rounded-xl border transition-all
                {reserveRevealed
                  ? isAboveReserve
                    ? 'bg-emerald-500/10 border-emerald-600'
                    : 'bg-red-500/10 border-red-600'
                  : 'bg-app-surface-alt border-app'}"
            >
              <span class="w-8 text-center text-app-muted font-mono text-sm">{i + 1}.</span>
              <span class="flex-1 font-semibold text-app-primary">{bid.playerName}</span>
              <span class="text-xl font-black {reserveRevealed
                ? isAboveReserve ? 'text-emerald-400' : 'text-red-400'
                : 'text-app-primary'}">
                {formatPrice(bid.amount)}
              </span>
              {#if reserveRevealed}
                <span class="text-sm {isAboveReserve ? 'text-emerald-400' : 'text-red-400'}">
                  {isAboveReserve ? "ACCEPTED" : "REJECTED"}
                </span>
              {/if}
            </div>
          {/if}
        {/each}

        <!-- Still revealing... -->
        {#if revealedCount < revealBids.length}
          <div class="flex items-center justify-center py-3">
            <div class="flex gap-1">
              <div class="w-2 h-2 bg-emerald-400 rounded-full animate-bounce"></div>
              <div class="w-2 h-2 bg-emerald-400 rounded-full animate-bounce" style="animation-delay:0.15s"></div>
              <div class="w-2 h-2 bg-emerald-400 rounded-full animate-bounce" style="animation-delay:0.3s"></div>
            </div>
          </div>
        {/if}
      </div>

      <!-- Reserve reveal -->
      {#if reserveRevealed}
        <div class="text-center mt-4">
          <div class="inline-block bg-yellow-500/15 border-2 border-yellow-500 rounded-2xl px-8 py-4">
            <p class="text-xs text-yellow-400 uppercase tracking-widest mb-1">Seller's Reserve Price</p>
            <p class="text-4xl font-black text-yellow-400">{formatPrice(revealReserve)}</p>
            <p class="text-xs text-yellow-400 mt-1">Bids below this amount are REJECTED</p>
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "results"}
    <!-- Classic Results. A TV can't scroll: the deal sits beside the bids,
         which stop at ten rows. The overall standings follow on the round-end
         screen (with this round's points, which the totals here don't include
         yet). -->
    <div class="flex w-full max-w-6xl flex-col gap-[2.5vh]">
      <h1 class="text-3xl font-bold text-center text-emerald-400">Round Results</h1>

      <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start gap-6">
      <div class="space-y-[2.5vh]">
      <!-- Item details card -->
      {#if resultItemName}
        <div class="bg-app-overlay border border-app rounded-xl p-4 flex items-center gap-4">
          <div class="w-16 h-16 bg-app-surface-dim border border-app rounded-lg flex items-center justify-center shrink-0">
            <span class="text-4xl">{emojiFor(resultItemImageHint)}</span>
          </div>
          <div class="flex-1 min-w-0">
            <p class="text-lg font-black text-app-primary">{resultItemName}</p>
            {#if resultItemDescription}
              <p class="text-sm text-app-secondary line-clamp-2">{resultItemDescription}</p>
            {/if}
            <div class="flex items-center gap-4 mt-1 text-xs text-app-muted">
              {#if resultItemCategory}<span class="text-emerald-400">{resultItemCategory}</span>{/if}
              {#if resultItemAskingPrice}<span>Asking: <span class="text-app-primary font-bold">{formatPrice(resultItemAskingPrice)}</span></span>{/if}
              <span>Reserve: <span class="text-yellow-400 font-bold">{formatPrice(resultReserve)}</span></span>
            </div>
          </div>
        </div>
      {/if}

      <!-- Winner -->
      {#if acceptedRankings.length > 0}
        {@const winner = acceptedRankings[0]}
        <div class="text-center bg-emerald-500/10 border-2 border-emerald-500 rounded-2xl p-[2.5vh] shadow-lg">
          <p class="text-sm text-emerald-400 uppercase tracking-widest mb-2">Best Deal</p>
          <p class="text-4xl font-black text-app-primary">{winner.playerName}</p>
          <p class="text-lg text-emerald-400 mt-1">
            Snagged {resultItemName} for {formatPrice(winner.amount)}!
          </p>
          <p class="text-xs text-app-muted mt-2">
            Reserve was {formatPrice(resultReserve)} — saved {formatPrice((resultItemAskingPrice || askingPrice) - winner.amount)} off asking!
          </p>
        </div>
      {/if}

      </div>

      <!-- Rankings table -->
      <div class="bg-app-surface-alt rounded-xl p-4">
        <p class="text-xs text-app-muted uppercase tracking-widest mb-3 text-center">All Bids</p>
        <div class="space-y-[0.9vh]">
          <!-- Accepted bids -->
          {#each acceptedShown as entry}
            {@const isWinner = entry.rank === 1}
            <div class="flex items-center gap-3">
              <span class="w-6 text-center font-mono text-sm {isWinner ? 'text-emerald-400' : 'text-app-muted'}">
                #{entry.rank}
              </span>
              <span class="w-28 truncate font-semibold text-app-primary">
                {entry.playerName}
                {#if isWinner}
                  <span class="text-emerald-400 text-xs ml-1">★</span>
                {/if}
              </span>
              <span class="text-emerald-400 font-mono font-bold">{formatPrice(entry.amount)}</span>
              <div class="flex-1"></div>
              <span class="text-sm font-mono {entry.pointsEarned > 0 ? 'text-green-400' : 'text-app-faint'}">
                +{entry.pointsEarned}
              </span>
            </div>
          {/each}

          <!-- Reserve line -->
          {#if rejectedShown.length > 0}
            <div class="flex items-center gap-3 py-1">
              <div class="flex-1 border-t border-dashed border-yellow-600"></div>
              <span class="text-xs text-yellow-400 font-bold">RESERVE: {formatPrice(resultReserve)}</span>
              <div class="flex-1 border-t border-dashed border-yellow-600"></div>
            </div>
          {/if}

          <!-- Rejected bids -->
          {#each rejectedShown as entry}
            <div class="flex items-center gap-3 opacity-50">
              <span class="w-6 text-center font-mono text-sm text-red-400">✕</span>
              <span class="w-28 truncate font-semibold text-app-muted">{entry.playerName}</span>
              <span class="text-red-400 font-mono">{formatPrice(entry.amount)}</span>
              <div class="flex-1"></div>
              <span class="text-sm font-mono text-app-faint">+0</span>
            </div>
          {/each}
          {#if bidsHidden > 0}
            <p class="text-center text-sm text-app-muted">+{bidsHidden} more</p>
          {/if}
        </div>
      </div>

      </div>
    </div>

  <!-- ═══════════════════════════════════════════════════════════════ -->
  <!-- FUNNY MESSAGES MODE PHASES                                    -->
  <!-- ═══════════════════════════════════════════════════════════════ -->

  {:else if subPhase === "fm_browsing"}
    <!-- Combined Browse & Write phase — dashboard + item grid -->
    <div class="w-full max-w-5xl space-y-4">
      <div class="text-center">
        <h1 class="text-3xl font-black text-emerald-400">Pick a Listing & Write a Message!</h1>
        <p class="text-lg text-app-muted mt-2">Browse, pick an item, and send a funny message to the seller</p>
      </div>

      <div class="flex gap-6">
        <!-- Item grid (left / main area) -->
        <div class="flex-1 max-h-[50vh] overflow-y-auto rounded-xl pr-1">
          <div class="grid grid-cols-4 gap-3">
            {#each fmItems as fmItem}
              <div class="bg-app-surface-alt border border-app rounded-xl p-3 space-y-1">
                <div class="flex items-center gap-2">
                  <span class="text-2xl">{emojiFor(fmItem.imageHint)}</span>
                  <div class="flex-1 min-w-0">
                    <p class="font-bold text-app-primary text-sm truncate">{fmItem.name}</p>
                    <p class="text-xs text-emerald-400 font-bold">{formatPrice(fmItem.askingPrice)}</p>
                  </div>
                </div>
                <p class="text-xs text-app-faint line-clamp-1">{fmItem.description}</p>
                <p class="text-xs text-app-dim">{fmItem.category}</p>
              </div>
            {/each}
          </div>
        </div>

        <!-- Player dashboard (right sidebar) -->
        <div class="w-64 flex-shrink-0 space-y-3">
          <p class="text-xs text-app-muted uppercase tracking-widest text-center">Player Status</p>
          <div class="space-y-2">
            {#each fmStatusList as ps}
              {@const statusPlayer = state.players.get(ps.playerId)}
              <div class="bg-app-surface-alt border rounded-lg px-3 py-2 flex items-center gap-2
                {ps.status === 'submitted'
                  ? 'border-emerald-600'
                  : ps.status === 'writing'
                    ? 'border-yellow-600'
                    : 'border-app'}">
                <div class="w-2 h-2 rounded-full flex-shrink-0
                  {ps.status === 'submitted'
                    ? 'bg-emerald-400'
                    : ps.status === 'writing'
                      ? 'bg-yellow-400 animate-pulse'
                      : 'bg-app-surface-dim'}"></div>
                {#if statusPlayer}
                  <PlayerIcon player={statusPlayer} size={22} />
                {/if}
                <span class="flex-1 text-sm font-semibold text-app-primary truncate">{ps.playerName}</span>
                <span class="text-xs flex-shrink-0
                  {ps.status === 'submitted'
                    ? 'text-emerald-400'
                    : ps.status === 'writing'
                      ? 'text-yellow-400'
                      : 'text-app-faint'}">
                  {ps.status === 'submitted' ? 'Done' : ps.status === 'writing' ? 'Writing...' : 'Browsing'}
                </span>
              </div>
            {/each}
          </div>

          {#if fmTotalWriters > 0}
            <div class="pt-2">
              <div class="flex justify-between text-xs text-app-muted mb-1">
                <span>Submitted</span>
                <span>{fmWrittenIn} / {fmTotalWriters}</span>
              </div>
              <div class="h-2 bg-app-surface-dim rounded-full overflow-hidden">
                <div
                  class="h-full bg-emerald-500 rounded-full transition-all"
                  style="width:{(fmWrittenIn / fmTotalWriters) * 100}%"
                ></div>
              </div>
            </div>
          {/if}
        </div>
      </div>

      <!-- Timer -->
      <div class="text-center">
        <p class="text-5xl font-mono font-black {fmBrowseTimeLeft < 5 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
          {Math.ceil(fmBrowseTimeLeft)}
        </p>
      </div>
    </div>

  {:else if subPhase === "fm_reveal"}
    <!-- Structured Reveal — animated step-by-step -->
    <div class="w-full max-w-6xl space-y-6">
      <div class="text-center">
        <p class="text-sm text-app-faint uppercase tracking-widest">
          Message {fmRevealIndex + 1}{#if fmRevealTotal > 0} of {fmRevealTotal}{/if}
        </p>
      </div>

      <!-- Step 0: "Player X commented on..." intro -->
      {#if fmRevealStep >= 0}
        <div class="text-center animate-fade-in">
          <p class="text-2xl text-app-secondary">
            <span class="font-black text-app-primary text-3xl">{fmRevealPlayerName}</span>
            <span class="text-app-muted ml-2">commented on...</span>
          </p>
        </div>
      {/if}

      {#if fmRevealItem && fmRevealStep >= 1}
        <div class={`grid gap-6 items-start ${fmRevealStep >= 2 ? "xl:grid-cols-[1.1fr_0.9fr]" : "max-w-3xl mx-auto"}`}>
          <!-- Step 1: Full listing card slides in -->
          <div class="bg-app-surface-alt border-2 border-emerald-600 rounded-2xl overflow-hidden animate-slide-up shadow-2xl">
            <div class="bg-emerald-500/15 border-b border-emerald-600 px-6 py-3 flex items-center gap-3">
              <span class="text-2xl">🏪</span>
              <span class="text-emerald-400 font-bold uppercase tracking-widest text-sm">Lowball Marketplace</span>
              <span class="ml-auto text-xs text-app-faint">{fakeTimeAgo(fmRevealItem.imageHint)}</span>
            </div>

            <div class="p-6 space-y-5">
              <div class="flex gap-6 items-start">
                <div class="relative w-32 h-32 bg-app-surface-dim rounded-xl flex items-center justify-center flex-shrink-0 border border-app">
                  <span class="text-7xl">{emojiFor(fmRevealItem.imageHint)}</span>
                  <span class="absolute top-2 right-2 rounded-full bg-black/60 px-2 py-0.5 text-[10px] text-app-secondary">{fakeViews(fmRevealItem.imageHint)} views</span>
                </div>
                <div class="flex-1 min-w-0 space-y-2">
                  <p class="text-xs text-emerald-400 uppercase tracking-widest">{fmRevealItem.category}</p>
                  <p class="text-3xl font-black text-app-primary leading-tight">{fmRevealItem.name}</p>
                  <p class="text-base text-app-secondary leading-relaxed">{fmRevealItem.description}</p>
                  <div class="flex items-end justify-between gap-4 pt-1">
                    <div>
                      <p class="text-4xl font-black text-emerald-400">{formatPrice(fmRevealItem.askingPrice)}</p>
                      <p class="text-xs text-app-faint mt-1">or best offer • {fakeSaves(fmRevealItem.imageHint)} saves</p>
                    </div>
                    <div class="text-right text-xs text-app-faint">
                      <p>Condition: <span class="font-semibold text-yellow-400">{fakeCondition(fmRevealItem.imageHint)}</span></p>
                      <p class="mt-1">Shipping: <span class="font-semibold text-app-secondary">{fakeShipping(fmRevealItem.imageHint)}</span></p>
                    </div>
                  </div>
                </div>
              </div>

              <div class="grid grid-cols-2 gap-3 text-sm">
                <div class="rounded-xl border border-app bg-app-overlay p-3">
                  <p class="text-xs uppercase tracking-widest text-app-faint">Location</p>
                  <p class="mt-1 font-semibold text-app-primary">{fakeLocation(fmRevealItem.imageHint)}</p>
                </div>
                <div class="rounded-xl border border-app bg-app-overlay p-3">
                  <p class="text-xs uppercase tracking-widest text-app-faint">Seller rating</p>
                  <p class="mt-1 font-semibold text-app-primary">{fakeRating(fmRevealItem.imageHint)} <span class="text-app-muted">({fakeReviewCount(fmRevealItem.imageHint)} reviews)</span></p>
                </div>
              </div>

              <div class="flex items-center gap-4 border-t border-app pt-4">
                <div class="w-11 h-11 bg-app-surface-dim rounded-full flex items-center justify-center flex-shrink-0">
                  <span class="text-lg">🤷</span>
                </div>
                <div>
                  <p class="text-sm font-semibold text-app-secondary">{fakeSellerName(fmRevealItem.imageHint)}</p>
                  <p class="text-xs text-app-faint">Member since yesterday • replies eventually</p>
                </div>
              </div>
            </div>
          </div>

          {#if fmRevealStep >= 2}
            <!-- Step 2: Message pops up beside the full ad -->
            <div class="bg-app-surface border-2 border-yellow-500/60 rounded-2xl p-6 animate-pop-in shadow-2xl">
              <p class="text-xs text-yellow-400 uppercase tracking-widest mb-3">Message to Seller</p>
              <p class="text-2xl text-app-primary leading-relaxed italic">"{fmRevealMessage}"</p>
              <p class="text-right text-sm text-app-faint mt-3">-- {fmRevealPlayerName}</p>
            </div>
          {/if}
        </div>
      {/if}
    </div>

  {:else if subPhase === "fm_voting"}
    <!-- Voting phase -->
    {@const compact = fmVotingColumns > 1}
    <div class="w-full space-y-6 text-center {fmVotingColumns === 3 ? 'max-w-7xl' : fmVotingColumns === 2 ? 'max-w-5xl' : 'max-w-2xl'}">
      <div>
        <h1 class="text-3xl font-black text-emerald-400">Vote for the Funniest!</h1>
        <p class="text-lg text-app-muted mt-2">Players are voting on their phones</p>
      </div>

      <!-- Candidates: one column up to 4, then a compact 2/3-column grid so
           6+ entries still fit on the TV without scrolling (G25-4). -->
      <div
        class="grid gap-3 mx-auto"
        style="grid-template-columns: repeat({fmVotingColumns}, minmax(0, 1fr));"
      >
        {#each fmVotingEntries as entry}
          {@const entryPlayer = state.players.get(entry.playerId)}
          <div class="bg-app-surface-alt border border-app rounded-2xl flex items-start {compact ? 'px-4 py-3 gap-3' : 'px-6 py-4 gap-4'}">
            {#if entryPlayer}
              <PlayerIcon player={entryPlayer} size={compact ? 28 : 36} />
            {/if}
            <div class="rounded-xl bg-app-surface-dim border border-app flex items-center justify-center flex-shrink-0 {compact ? 'w-12 h-12' : 'w-20 h-20'}">
              <span class={compact ? "text-3xl" : "text-5xl"}>{emojiFor(entry.item.imageHint)}</span>
            </div>
            <div class="flex-1 text-left space-y-1 min-w-0">
              <div class="flex items-center gap-3 min-w-0">
                <span class="font-semibold text-app-primary truncate {compact ? 'text-base' : 'text-lg'}">{entry.playerName}</span>
                <span class="text-[10px] uppercase tracking-widest text-emerald-400 flex-shrink-0">{entry.item.category}</span>
              </div>
              <p class="font-black text-app-primary {compact ? 'text-base truncate' : 'text-xl'}">{entry.item.name}</p>
              {#if !compact}
                <p class="text-sm text-app-muted line-clamp-2">{entry.item.description}</p>
              {/if}
              <p class="text-app-primary italic {compact ? 'text-base line-clamp-2' : 'text-lg line-clamp-3'}">"{entry.message}"</p>
            </div>
          </div>
        {/each}
      </div>

      <!-- Timer -->
      <p class="text-5xl font-mono font-black {fmVotingTimeLeft < 5 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
        {Math.ceil(fmVotingTimeLeft)}
      </p>

      <!-- Vote progress -->
      {#if fmTotalVoters > 0}
        <div class="w-64 mx-auto">
          <div class="flex justify-between text-sm text-app-muted mb-1">
            <span>Votes in</span>
            <span>{fmVotesIn} / {fmTotalVoters}</span>
          </div>
          <div class="h-3 bg-app-surface-dim rounded-full overflow-hidden">
            <div
              class="h-full bg-emerald-500 rounded-full transition-all"
              style="width:{(fmVotesIn / fmTotalVoters) * 100}%"
            ></div>
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "fm_results"}
    <!-- Funny Messages Results: the winner beside the messages, which stop
         at six (one line each) since a TV can't scroll. -->
    <div class="flex w-full max-w-6xl flex-col gap-[2.5vh]">
      <h1 class="text-3xl font-bold text-center text-emerald-400">Round Results</h1>

      {#if fmResults}
        <div class="grid {fmWinnerEntry ? 'grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]' : ''} items-start gap-6">
        <!-- Winner highlight -->
        {#if fmWinnerEntry}
          <div class="text-center bg-yellow-500/15 border-2 border-yellow-500 rounded-2xl p-[2.5vh] shadow-lg">
            <p class="text-sm text-yellow-400 uppercase tracking-widest mb-2">Funniest Message</p>
            <p class="text-4xl font-black text-app-primary">{fmWinnerEntry.playerName}</p>
            <p class="text-lg text-yellow-400 mt-2">
              {fmWinnerEntry.voteCount} vote{fmWinnerEntry.voteCount !== 1 ? "s" : ""}
            </p>
            <div class="bg-app-overlay rounded-xl p-4 mt-4">
              <p class="text-sm text-app-muted">
                Re: <span class="text-emerald-400">{fmWinnerEntry.itemName}</span>
              </p>
              <p class="text-xl text-app-primary italic mt-1">"{fmWinnerEntry.message}"</p>
            </div>
          </div>
        {/if}

        <!-- All entries ranked -->
        <div class="bg-app-surface-alt rounded-xl p-4">
          <p class="text-xs text-app-muted uppercase tracking-widest mb-3 text-center">All Messages</p>
          <div class="space-y-[1.2vh]">
            {#each fmSortedEntries.slice(0, FM_SHOWN) as entry, i}
              {@const isWinner = entry.playerId === fmResults?.winner}
              {@const points = fmResults?.scores[entry.playerId] ?? 0}
              <div class="flex items-start gap-3">
                <span class="w-6 text-center font-mono text-sm mt-1 {isWinner ? 'text-yellow-400' : 'text-app-faint'}">
                  {i + 1}.
                </span>
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="font-semibold text-app-primary">{entry.playerName}</span>
                    {#if isWinner}
                      <span class="text-yellow-400 text-xs">★ WINNER</span>
                    {/if}
                    <span class="ml-auto text-sm text-app-faint">{entry.voteCount} vote{entry.voteCount !== 1 ? "s" : ""}</span>
                    <span class="text-sm font-mono {points > 0 ? 'text-green-400' : 'text-app-faint'}">+{points}</span>
                  </div>
                  <p class="text-sm text-app-muted mt-0.5 truncate">
                    <span class="text-emerald-400">{entry.itemName}</span>:
                    <span class="italic text-app-secondary">"{entry.message}"</span>
                  </p>
                </div>
              </div>
            {/each}
            {#if fmSortedEntries.length > FM_SHOWN}
              <p class="text-center text-sm text-app-muted">+{fmSortedEntries.length - FM_SHOWN} more</p>
            {/if}
          </div>
        </div>
        </div>

      {/if}
    </div>
  {/if}
</div>

<style>
  @keyframes fade-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes slide-up {
    from { opacity: 0; transform: translateY(30px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes pop-in {
    0% { opacity: 0; transform: scale(0.8) translateY(20px); }
    60% { opacity: 1; transform: scale(1.03) translateY(-2px); }
    100% { opacity: 1; transform: scale(1) translateY(0); }
  }
  :global(.animate-fade-in) {
    animation: fade-in 0.5s ease-out both;
  }
  :global(.animate-slide-up) {
    animation: slide-up 0.6s ease-out both;
  }
  :global(.animate-pop-in) {
    animation: pop-in 0.5s ease-out both;
  }
</style>
