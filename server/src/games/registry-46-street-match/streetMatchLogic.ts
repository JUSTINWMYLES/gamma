/**
 * server/src/games/registry-46-street-match/streetMatchLogic.ts
 *
 * Pure helpers, constants, validation, derangement dealing, scoring, and
 * built-in curated stock locations for Street Match (`registry-46-street-match`).
 *
 * Kept pure (no Colyseus room dependency) so unit tests can exercise every
 * rule directly and the client can mirror the same payload contracts.
 */

// ── Constants ────────────────────────────────────────────────────────────────

export const PROMPT_MIN_LEN = 3;
export const PROMPT_MAX_LEN = 90;
export const PLACE_LABEL_MAX_LEN = 120;

export const PROMPT_PHASE_MS = 65_000;
export const HUNT_MIN_SECS = 60;
export const HUNT_MAX_SECS = 240;
export const HUNT_DEFAULT_SECS = 150;
export const FLY_IN_MS = 3_800;
export const GUESS_PHASE_MS = 30_000;
export const REVEAL_PER_SPOT_MS = 6_500;
export const ROUND_SUMMARY_MS = 6_000;

/** Guess window scaled by prompt choice count: clamp(30s, 15s + promptCount * 3s, 60s). */
export function guessPhaseMsFor(promptCount: number): number {
  const count = Number.isFinite(promptCount) ? Math.max(0, Math.floor(promptCount)) : 0;
  return Math.min(60, Math.max(30, 15 + count * 3)) * 1000;
}

export const POINTS_CORRECT_GUESS = 100;
export const POINTS_PER_CORRECT_GUESSER = 50;

export const STOCK_IMAGE_PREFIX = "stock:";

// ── Curated Map-Friendly Prompts ("Inspire Me" & Timeout Fallback) ──────────

export const FALLBACK_PROMPTS: readonly string[] = [
  "Worst possible spot for a first date",
  "Where a secret supervillain definitely lives",
  "Best place to dramatically stare into the distance",
  "Where aliens are 100% hiding their spaceship",
  "Most suspicious alley to buy a used mattress",
  "Where a wizard buys his weekly groceries",
  "Ideal place to fake your own disappearance",
  "Where time stopped in 1997",
  "Worst spot to realize you forgot your wallet",
  "Where a raccoon definitely runs a crime syndicate",
  "Most cursed tourist trap on Earth",
  "Best place to shoot a low-budget action movie",
  "Where a billionaire would hide a spare yacht",
  "Most aggressively average street on the planet",
  "Where a ghost probably complains about rent",
  "Best place to challenge your rival to a duel",
  "Where GPS confidently sends you to get lost",
  "Most dramatic backdrop for a breakup text",
  "Where a dog could easily become mayor",
  "Ideal headquarters for a very polite heist crew",
  "Where you accidentally end up after missing one exit",
  "Best spot to open a suspiciously specific museum",
  "Where the main character realizes they have powers",
  "Most chaotic intersection imaginable",
  "Where a time traveler would park without blending in",
  "Best place to scream into the void uninterrupted",
  "Where every local knows a rumor they refuse to explain",
  "Most over-the-top vacation postcard",
  "Where a tiny café charges $19 for toast",
  "Ideal spot to bury a mildly valuable treasure",
];

// ── Built-in Curated Stock Locations (No-Key / Offline / CI Fallback) ───────

export type StockSceneKind =
  | "neon_crossing"
  | "desert_highway"
  | "alpine_lake"
  | "canal_bridge"
  | "suburban_sign"
  | "ancient_ruins"
  | "harbor_sails"
  | "cliff_village"
  | "foggy_loch"
  | "jungle_ruins"
  | "glacier_road"
  | "boardwalk_pier"
  | "red_rock_canyon"
  | "cobbled_alley"
  | "abandoned_plaza"
  | "lighthouse_point";

export interface StockLocation {
  /** Stable id prefixed with `stock:` (used as `imageId`). */
  id: string;
  /** Human-readable place name displayed on the TV and phone. */
  placeLabel: string;
  /** Short flavor note shown in the stock street-view preview. */
  caption: string;
  lat: number;
  lng: number;
  scene: StockSceneKind;
  /** Search tags for offline place search. */
  tags: readonly string[];
  /** Adjacent stock steps so players can still "walk down the street" in stock mode. */
  steps: readonly { label: string; caption: string; headingOffset: number }[];
}

export const STOCK_LOCATIONS: readonly StockLocation[] = [
  {
    id: `${STOCK_IMAGE_PREFIX}shibuya-crossing`,
    placeLabel: "Shibuya Crossing, Tokyo, Japan",
    caption: "Towering neon screens above a sea of umbrellas and crosswalk stripes.",
    lat: 35.6595,
    lng: 139.7004,
    scene: "neon_crossing",
    tags: ["tokyo", "japan", "neon", "city", "busy", "crosswalk", "shibuya"],
    steps: [
      { label: "Center of the Scramble", caption: "Giant glowing billboards surround the intersection.", headingOffset: 0 },
      { label: "Center Gai Alley Entrance", caption: "Narrow lantern-lit alley packed with tiny signs.", headingOffset: 55 },
      { label: "Hachiko Plaza Corner", caption: "Bustling station plaza under elevated tracks.", headingOffset: -45 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}boring-oregon`,
    placeLabel: "Boring, Oregon, USA",
    caption: "A fiercely unremarkable two-lane road flanked by damp evergreens and a green town sign.",
    lat: 45.4301,
    lng: -122.3737,
    scene: "suburban_sign",
    tags: ["boring", "oregon", "usa", "town", "average", "road", "trees"],
    steps: [
      { label: "Welcome to Boring Sign", caption: "The town sign proudly announces your arrival.", headingOffset: 0 },
      { label: "Main Street Feed Store", caption: "Quiet storefront with two pickup trucks outside.", headingOffset: 35 },
      { label: "Highway 212 Turnoff", caption: "Misty pine hills stretching into the distance.", headingOffset: -30 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}hell-michigan`,
    placeLabel: "Hell, Michigan, USA",
    caption: "A rustic wooden storefront claiming it really does freeze over every January.",
    lat: 42.4348,
    lng: -83.985,
    scene: "suburban_sign",
    tags: ["hell", "michigan", "usa", "funny", "souvenir", "town", "bridge"],
    steps: [
      { label: "Downtown Hell Bridge", caption: "Weathered wooden railings over a tiny creek.", headingOffset: 0 },
      { label: "Hell General Store", caption: "Novelty signs and an ice cream counter.", headingOffset: 40 },
      { label: "Patterson Lake Road", caption: "Quiet wooded lane leading out of town.", headingOffset: -50 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}rachel-nevada`,
    placeLabel: "Extraterrestrial Highway, Rachel, Nevada, USA",
    caption: "Endless desert asphalt shimmering in the heat beside a saucer-topped roadside diner.",
    lat: 37.6447,
    lng: -115.7445,
    scene: "desert_highway",
    tags: ["aliens", "area 51", "nevada", "desert", "ufo", "highway", "usa"],
    steps: [
      { label: "Little A'Le'Inn Parking Lot", caption: "A tin flying saucer hangs from a rusty tow truck.", headingOffset: 0 },
      { label: "State Route 375 Straightaway", caption: "Ten miles of empty mirage-covered asphalt.", headingOffset: 90 },
      { label: "Black Mailbox Turnoff", caption: "Dusty gravel track heading toward restricted hills.", headingOffset: -60 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}venice-grand-canal`,
    placeLabel: "Rialto Bridge, Venice, Italy",
    caption: "Pastel palazzos leaning gently over emerald water crowded with striped gondolas.",
    lat: 45.438,
    lng: 12.3359,
    scene: "canal_bridge",
    tags: ["venice", "italy", "canal", "water", "romantic", "bridge", "europe"],
    steps: [
      { label: "Rialto Footbridge Steps", caption: "Arched stone steps overlooking busy water taxis.", headingOffset: 0 },
      { label: "Narrow Back Canal", caption: "Quiet mossy alley where laundry hangs overhead.", headingOffset: 70 },
      { label: "San Marco Waterfront", caption: "Open lagoon views with bell towers on the horizon.", headingOffset: -35 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}santorini-oia`,
    placeLabel: "Oia Cliffside, Santorini, Greece",
    caption: "Blinding whitewashed domes perched precariously above a deep cobalt caldera.",
    lat: 36.4618,
    lng: 25.3753,
    scene: "cliff_village",
    tags: ["greece", "santorini", "island", "vacation", "sea", "sunset", "luxury"],
    steps: [
      { label: "Blue Dome Overlook", caption: "Postcard-perfect blue roofs stacked down the cliff.", headingOffset: 0 },
      { label: "Marble Stairway", caption: "Sun-baked white steps winding past tiny boutiques.", headingOffset: 45 },
      { label: "Old Windmill Point", caption: "Panoramic sea breeze and terracotta rooftops.", headingOffset: -40 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}giza-pyramids`,
    placeLabel: "Pyramids Road, Giza, Egypt",
    caption: "Four-thousand-year-old sandstone giants rising directly behind a busy city roundabout.",
    lat: 29.9792,
    lng: 31.1342,
    scene: "ancient_ruins",
    tags: ["egypt", "pyramids", "desert", "ancient", "cairo", "sphinx", "sand"],
    steps: [
      { label: "Sphinx Viewing Terrace", caption: "Limestone monuments looming above golden dunes.", headingOffset: 0 },
      { label: "Nazlet El Semman Street", caption: "City storefronts with a pyramid peeking over the roofs.", headingOffset: 65 },
      { label: "Plateau Camel Track", caption: "Sunlit sand trail circling the Great Pyramid.", headingOffset: -55 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}times-square`,
    placeLabel: "Times Square, New York City, USA",
    caption: "Blinding 10-story LED walls, yellow cabs bumper to bumper, and three costumed mascots.",
    lat: 40.758,
    lng: -73.9855,
    scene: "neon_crossing",
    tags: ["new york", "nyc", "times square", "usa", "chaos", "city", "neon", "tourists"],
    steps: [
      { label: "Red Stairs Plaza", caption: "Wall-to-wall glowing screens towering overhead.", headingOffset: 0 },
      { label: "Broadway & 45th Curb", caption: "Yellow cabs honking beneath theater marquees.", headingOffset: 50 },
      { label: "7th Avenue Subway Entrance", caption: "Steam rising from a grate beside bright kiosks.", headingOffset: -45 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}banff-louise`,
    placeLabel: "Lake Louise Shoreline, Banff, Canada",
    caption: "Impossibly turquoise glacial water ringed by jagged snow-dusted peaks and red canoes.",
    lat: 51.4254,
    lng: -116.1773,
    scene: "alpine_lake",
    tags: ["canada", "banff", "mountains", "lake", "nature", "snow", "scenic"],
    steps: [
      { label: "Boathouse Dock", caption: "Bright red canoes lined up against milky blue water.", headingOffset: 0 },
      { label: "Lakeshore Pine Trail", caption: "Tall spruce trees framing the glacier ahead.", headingOffset: 30 },
      { label: "Fairview Overlook", caption: "Crisp alpine air and towering limestone cliffs.", headingOffset: -35 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}loch-ness`,
    placeLabel: "Urquhart Bay, Loch Ness, Scotland",
    caption: "Dark peat-colored waves lapping beneath crumbling medieval stone towers in thick mist.",
    lat: 57.3229,
    lng: -4.4244,
    scene: "foggy_loch",
    tags: ["scotland", "loch ness", "monster", "castle", "fog", "spooky", "lake"],
    steps: [
      { label: "Urquhart Castle Pier", caption: "Misty ripples stretch across the mysterious loch.", headingOffset: 0 },
      { label: "Ruined Watchtower", caption: "Mossy castle walls overlooking steep dark water.", headingOffset: 55 },
      { label: "A82 Cliffside Pullout", caption: "Winding highland road disappearing into low clouds.", headingOffset: -40 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}reykjavik-ring-road`,
    placeLabel: "Vik Black Sand Road, Iceland",
    caption: "Jet-black volcanic sand, basalt sea stacks, and a lone wool-clad sheep ignoring traffic.",
    lat: 63.4186,
    lng: -19.006,
    scene: "glacier_road",
    tags: ["iceland", "volcano", "dramatic", "lonely", "ocean", "cold", "nordic"],
    steps: [
      { label: "Reynisfjara Coastline", caption: "Crashing white surf against pitch-black pebbles.", headingOffset: 0 },
      { label: "Hilltop Red-Roof Church", caption: "Tiny Nordic chapel perched above the Atlantic.", headingOffset: 45 },
      { label: "Ring Road Vista", caption: "Moody emerald cliffs veiled in sea spray.", headingOffset: -50 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}machu-picchu`,
    placeLabel: "Sun Gate Trail, Machu Picchu, Peru",
    caption: "Cloud-wrapped stone terraces carved into a razor-sharp Andean ridge with a smug llama.",
    lat: -13.1631,
    lng: -72.545,
    scene: "jungle_ruins",
    tags: ["peru", "mountains", "ancient", "ruins", "llama", "jungle", "clouds"],
    steps: [
      { label: "Guardhouse Terrace", caption: "Ancient stone walls floating in swirling mist.", headingOffset: 0 },
      { label: "Central Stone Plaza", caption: "Green terraces descending into cloud forest.", headingOffset: 35 },
      { label: "Inca Trail Steps", caption: "Hand-cut granite stairs winding along the ridge.", headingOffset: -40 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}sydney-harbour`,
    placeLabel: "Bennelong Point, Sydney, Australia",
    caption: "Gleaming white ceramic sails catching golden harbor light beside bustling commuter ferries.",
    lat: -33.8568,
    lng: 151.2153,
    scene: "harbor_sails",
    tags: ["australia", "sydney", "opera", "harbor", "ocean", "city", "yacht"],
    steps: [
      { label: "Opera House Forecourt", caption: "Sculptural white shells towering over the promenade.", headingOffset: 0 },
      { label: "Circular Quay Wharf", caption: "Green-and-gold ferries docking in sparkling water.", headingOffset: 60 },
      { label: "Royal Botanic Walk", caption: "Harbour Bridge steel arch spanning the skyline.", headingOffset: -45 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}monument-valley`,
    placeLabel: "Highway 163, Monument Valley, Utah, USA",
    caption: "Rust-red sandstone mesas rising like skyscrapers at the end of a straight western road.",
    lat: 36.998,
    lng: -110.0985,
    scene: "red_rock_canyon",
    tags: ["utah", "arizona", "desert", "western", "duel", "movie", "canyon", "usa"],
    steps: [
      { label: "Forrest Gump Point", caption: "Iconic red buttes framed straight down the yellow line.", headingOffset: 0 },
      { label: "Red Dust Pullout", caption: "Sagebrush and crimson cliffs glowing at dusk.", headingOffset: 35 },
      { label: "Valley Drive Overlook", caption: "Wind-carved monoliths stretching to the horizon.", headingOffset: -30 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}pripyat-ferris`,
    placeLabel: "Amusement Plaza, Pripyat, Ukraine",
    caption: "A rusted yellow Ferris wheel standing frozen in silence as birch trees reclaim the concrete.",
    lat: 51.4083,
    lng: 30.0558,
    scene: "abandoned_plaza",
    tags: ["abandoned", "creepy", "ghost", "ferris wheel", "eerie", "ruins", "empty"],
    steps: [
      { label: "Ferris Wheel Clearing", caption: "Weathered yellow gondolas motionless against grey sky.", headingOffset: 0 },
      { label: "Bumper Car Pavilion", caption: "Cracked asphalt overgrown with moss and saplings.", headingOffset: 50 },
      { label: "Palace of Culture Steps", caption: "Empty concrete square echoing with wind.", headingOffset: -45 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}edinburgh-close`,
    placeLabel: "Victoria Street, Edinburgh, Scotland",
    caption: "Steep curved cobblestones lined with jewel-toned stone shops that look straight out of a spellbook.",
    lat: 55.9486,
    lng: -3.1933,
    scene: "cobbled_alley",
    tags: ["edinburgh", "wizard", "magic", "alley", "scotland", "cobblestone", "europe"],
    steps: [
      { label: "Upper Terrace Curve", caption: "Colorful stone storefronts curving downhill.", headingOffset: 0 },
      { label: "Grassmarket Corner", caption: "Gothic spires rising above cozy wooden signs.", headingOffset: 40 },
      { label: "Steep Stone Close", caption: "Lantern-lit narrow staircase between tall tenements.", headingOffset: -55 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}santa-monica-pier`,
    placeLabel: "Santa Monica Pier, California, USA",
    caption: "Weathered wooden planks, neon arcade signs, and Pacific surf crashing beneath a coastal Ferris wheel.",
    lat: 34.0094,
    lng: -118.4973,
    scene: "boardwalk_pier",
    tags: ["california", "beach", "pier", "usa", "sunset", "ocean", "carnival"],
    steps: [
      { label: "Route 66 End Sign", caption: "Bustling wooden boardwalk stretching out over waves.", headingOffset: 0 },
      { label: "Pacific Park Midway", caption: "Bright carnival lights and salty ocean breeze.", headingOffset: 45 },
      { label: "End of the Pier Railing", caption: "Pelicans gliding over golden Pacific swells.", headingOffset: -35 },
    ],
  },
  {
    id: `${STOCK_IMAGE_PREFIX}peggys-cove`,
    placeLabel: "Peggy's Cove Lighthouse, Nova Scotia, Canada",
    caption: "A crisp red-and-white lighthouse bolted straight onto wave-lashed granite boulders.",
    lat: 44.4919,
    lng: -63.9183,
    scene: "lighthouse_point",
    tags: ["canada", "lighthouse", "ocean", "rocks", "storm", "dramatic", "coast"],
    steps: [
      { label: "Lighthouse Granite Ledge", caption: "Salt spray booming against smooth coastal boulders.", headingOffset: 0 },
      { label: "Fishing Cove Wharf", caption: "Colorful timber shacks stacked along calm inlets.", headingOffset: 55 },
      { label: "Atlantic Fog Point", caption: "Open ocean horizon disappearing into silver mist.", headingOffset: -40 },
    ],
  },
];

// ── Types ────────────────────────────────────────────────────────────────────

export interface StreetSpot {
  provider: "mapillary" | "stock";
  imageId: string;
  lat: number;
  lng: number;
  /** Mapillary basic image X coordinate [0, 1] (0.5 = center). */
  centerX: number;
  /** Mapillary basic image Y coordinate [0, 1] (0.5 = center). */
  centerY: number;
  /** Viewer zoom level [0, 3]. */
  zoom: number;
  /** Optional stock step index (0..2) or compass heading degrees. */
  stepIndex?: number;
  placeLabel: string;
}

export interface RoundPrompt {
  promptId: string;
  authorId: string;
  authorName: string;
  text: string;
  autoGenerated: boolean;
}

export interface RoundSpotEntry {
  spotIndex: number;
  spotId: string;
  pickerId: string;
  pickerName: string;
  promptId: string;
  spot: StreetSpot;
}

export interface SpotRevealDetail {
  spotIndex: number;
  spotId: string;
  spot: StreetSpot;
  pickerId: string;
  pickerName: string;
  promptId: string;
  promptText: string;
  authorId: string;
  authorName: string;
  correctGuessers: { playerId: string; playerName: string; points: number }[];
  wrongGuessers: { playerId: string; playerName: string; guessedPromptId: string; guessedPromptText: string }[];
  pickerPoints: number;
}

export interface RoundScoreResult {
  /** Points earned by each player in this round only. */
  roundPoints: Record<string, number>;
  /** Detailed per-spot reveal cards in presentation order. */
  reveals: SpotRevealDetail[];
}

// ── Validation & Sanitization ────────────────────────────────────────────────

export function clampHuntSecs(secs: number | undefined): number {
  if (typeof secs !== "number" || !Number.isFinite(secs)) return HUNT_DEFAULT_SECS;
  return Math.max(HUNT_MIN_SECS, Math.min(HUNT_MAX_SECS, Math.round(secs)));
}

export function sanitizePromptText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length < PROMPT_MIN_LEN) return null;
  return cleaned.slice(0, PROMPT_MAX_LEN);
}

export function formatCoordFallback(lat: number, lng: number): string {
  const ns = lat >= 0 ? "N" : "S";
  const ew = lng >= 0 ? "E" : "W";
  return `${Math.abs(lat).toFixed(3)}°${ns}, ${Math.abs(lng).toFixed(3)}°${ew}`;
}

export function sanitizePlaceLabel(raw: unknown, lat: number, lng: number): string {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (cleaned.length >= 2) {
      return cleaned.slice(0, PLACE_LABEL_MAX_LEN);
    }
  }
  return formatCoordFallback(lat, lng);
}

export function getStockLocationById(id: string): StockLocation | undefined {
  return STOCK_LOCATIONS.find((loc) => loc.id === id);
}

export function isValidMapillaryImageId(id: string): boolean {
  // Mapillary Graph API v4 image IDs are numeric strings (usually 10–20 digits)
  return /^[0-9]{4,32}$/.test(id);
}

export function validateSpotInput(
  raw: unknown,
  allowMapillary: boolean,
): { ok: true; spot: StreetSpot } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "Invalid location payload." };
  }
  const obj = raw as Record<string, unknown>;
  const provider = obj.provider === "mapillary" || obj.provider === "stock" ? obj.provider : null;
  if (!provider) {
    return { ok: false, reason: "Unknown imagery provider." };
  }
  if (provider === "mapillary" && !allowMapillary) {
    return { ok: false, reason: "Mapillary is not enabled on this server." };
  }

  const imageId = typeof obj.imageId === "string" ? obj.imageId.trim() : "";
  if (!imageId) {
    return { ok: false, reason: "Pick a street view image before locking in." };
  }

  if (provider === "stock") {
    const stock = getStockLocationById(imageId);
    if (!stock) {
      return { ok: false, reason: "Selected location is not available." };
    }
    const centerX = clampFinite(obj.centerX, 0.5, 0, 1);
    const centerY = clampFinite(obj.centerY, 0.5, 0, 1);
    const zoom = clampFinite(obj.zoom, 0, 0, 3);
    const rawStep = typeof obj.stepIndex === "number" && Number.isFinite(obj.stepIndex) ? Math.floor(obj.stepIndex) : 0;
    const stepIndex = Math.max(0, Math.min(stock.steps.length - 1, rawStep));
    return {
      ok: true,
      spot: {
        provider: "stock",
        imageId: stock.id,
        lat: stock.lat,
        lng: stock.lng,
        centerX,
        centerY,
        zoom,
        stepIndex,
        placeLabel: stock.placeLabel,
      },
    };
  }

  // Mapillary provider
  if (!isValidMapillaryImageId(imageId)) {
    return { ok: false, reason: "Invalid Mapillary image ID." };
  }

  const lat = typeof obj.lat === "number" ? obj.lat : Number.NaN;
  const lng = typeof obj.lng === "number" ? obj.lng : Number.NaN;
  if (!Number.isFinite(lat) || lat < -85 || lat > 85 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    return { ok: false, reason: "Coordinates are out of range." };
  }

  const centerX = clampFinite(obj.centerX, 0.5, 0, 1);
  const centerY = clampFinite(obj.centerY, 0.5, 0, 1);
  const zoom = clampFinite(obj.zoom, 0, 0, 3);
  const placeLabel = sanitizePlaceLabel(obj.placeLabel, lat, lng);

  return {
    ok: true,
    spot: {
      provider: "mapillary",
      imageId,
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      centerX: Math.round(centerX * 1e4) / 1e4,
      centerY: Math.round(centerY * 1e4) / 1e4,
      zoom: Math.round(zoom * 1e3) / 1e3,
      placeLabel,
    },
  };
}

function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

// ── Dealing & Shuffling ──────────────────────────────────────────────────────

/**
 * Deterministic Fisher-Yates shuffle returning a new array.
 */
export function seededShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Build a derangement assigning each player ID in `playerIds` a prompt written
 * by a *different* player (Sattolo single-cycle shuffle guarantees zero fixed
 * points for any N >= 2).
 */
export function dealPromptsDerangement(
  prompts: readonly RoundPrompt[],
  rng: () => number,
): Map<string, RoundPrompt> {
  const result = new Map<string, RoundPrompt>();
  if (prompts.length === 0) return result;
  if (prompts.length === 1) {
    result.set(prompts[0].authorId, prompts[0]);
    return result;
  }

  // Sattolo's algorithm produces a single uniform random cycle of length N:
  // for every i, cycle[i] !== prompts[i].
  const shifted = [...prompts];
  for (let i = shifted.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * i); // strictly < i
    [shifted[i], shifted[j]] = [shifted[j], shifted[i]];
  }

  for (let i = 0; i < prompts.length; i++) {
    result.set(prompts[i].authorId, shifted[i]);
  }
  return result;
}

/**
 * Pick `count` distinct fallback prompts, avoiding any in `excludeTexts` when possible.
 */
export function pickFallbackPrompts(
  count: number,
  rng: () => number,
  excludeTexts: ReadonlySet<string> = new Set(),
): string[] {
  const normalizedExclude = new Set([...excludeTexts].map((s) => s.trim().toLowerCase()));
  const fresh = FALLBACK_PROMPTS.filter((p) => !normalizedExclude.has(p.toLowerCase()));
  const pool = fresh.length >= count ? fresh : [...fresh, ...FALLBACK_PROMPTS];
  const shuffled = seededShuffle(pool, rng);
  return shuffled.slice(0, count);
}

/**
 * Pick an unused stock location for fallback auto-fill when a player times out
 * in stock mode (or when no Mapillary spot was previewed).
 */
export function pickFallbackStockSpot(
  rng: () => number,
  usedImageIds: ReadonlySet<string>,
): StreetSpot {
  const unused = STOCK_LOCATIONS.filter((loc) => !usedImageIds.has(loc.id));
  const pool = unused.length > 0 ? unused : STOCK_LOCATIONS;
  const chosen = pool[Math.floor(rng() * pool.length)];
  return {
    provider: "stock",
    imageId: chosen.id,
    lat: chosen.lat,
    lng: chosen.lng,
    centerX: 0.5,
    centerY: 0.5,
    zoom: 0,
    stepIndex: 0,
    placeLabel: chosen.placeLabel,
  };
}

// ── Scoring ──────────────────────────────────────────────────────────────────

/**
 * Score a completed Street Match round:
 *  - +100 to each guesser who matched a spot to its true prompt
 *  - +50 to the spot's picker for every player who guessed their prompt correctly
 *  - Self-guesses (picker guessing their own spot) are ignored even if somehow present
 */
export function scoreStreetMatchRound(
  entries: readonly RoundSpotEntry[],
  prompts: readonly RoundPrompt[],
  guessesBySpot: ReadonlyMap<string, ReadonlyMap<string, string>>,
  playerNames: ReadonlyMap<string, string>,
): RoundScoreResult {
  const promptById = new Map<string, RoundPrompt>();
  for (const p of prompts) promptById.set(p.promptId, p);

  const roundPoints: Record<string, number> = {};
  const addPts = (id: string, pts: number) => {
    roundPoints[id] = (roundPoints[id] ?? 0) + pts;
  };

  // Ensure every participant starts at 0 in the map
  for (const id of playerNames.keys()) {
    roundPoints[id] = 0;
  }

  const reveals: SpotRevealDetail[] = [];

  for (const entry of entries) {
    const truePrompt = promptById.get(entry.promptId);
    const spotGuesses = guessesBySpot.get(entry.spotId) ?? new Map<string, string>();
    const correctGuessers: SpotRevealDetail["correctGuessers"] = [];
    const wrongGuessers: SpotRevealDetail["wrongGuessers"] = [];

    for (const [guesserId, guessedPromptId] of spotGuesses.entries()) {
      if (guesserId === entry.pickerId) continue;
      const guesserName = playerNames.get(guesserId) ?? "Player";
      if (guessedPromptId === entry.promptId) {
        addPts(guesserId, POINTS_CORRECT_GUESS);
        correctGuessers.push({
          playerId: guesserId,
          playerName: guesserName,
          points: POINTS_CORRECT_GUESS,
        });
      } else {
        const guessedPrompt = promptById.get(guessedPromptId);
        wrongGuessers.push({
          playerId: guesserId,
          playerName: guesserName,
          guessedPromptId,
          guessedPromptText: guessedPrompt?.text ?? "Unknown prompt",
        });
      }
    }

    const pickerPoints = correctGuessers.length * POINTS_PER_CORRECT_GUESSER;
    if (pickerPoints > 0) {
      addPts(entry.pickerId, pickerPoints);
    }

    reveals.push({
      spotIndex: entry.spotIndex,
      spotId: entry.spotId,
      spot: entry.spot,
      pickerId: entry.pickerId,
      pickerName: playerNames.get(entry.pickerId) ?? entry.pickerName,
      promptId: entry.promptId,
      promptText: truePrompt?.text ?? "",
      authorId: truePrompt?.authorId ?? "",
      authorName: truePrompt ? (playerNames.get(truePrompt.authorId) ?? truePrompt.authorName) : "",
      correctGuessers,
      wrongGuessers,
      pickerPoints,
    });
  }

  return { roundPoints, reveals };
}
