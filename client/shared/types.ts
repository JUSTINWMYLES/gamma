/**
 * client/shared/types.ts
 *
 * TypeScript types that mirror the server Colyseus Schema.
 * These are used for type-safe state access in Svelte components.
 *
 * Note: These are plain interfaces, not Schema classes.
 * They are used for type annotations only; actual state comes from
 * the Colyseus client as a reactive proxy.
 */

export type Phase =
  | "lobby"
  | "game_loading"
  | "instructions"
  | "countdown"
  | "in_round"
  | "round_end"
  | "scoreboard"
  | "game_over";

/**
 * Canonical join roles sent to the server on the wire (Q7).
 * Mirrors the role constants in `server/src/rooms/GammaRoom.ts` — the two
 * packages cannot import each other, so keep them in sync manually.
 */
export type Role = "player" | "view_screen";

export const ROLE_PLAYER: Role = "player";
export const ROLE_VIEW_SCREEN: Role = "view_screen";

/**
 * Client-side session/UI role names. `"viewer"` is the local alias for the
 * wire role `"view_screen"` (the server still accepts `"viewer"` as a legacy
 * alias at the trust boundary, but the official client always sends the
 * canonical wire role via `toWireRole`).
 */
export type ClientRole = "player" | "viewer";

/** Map a client-side role to the canonical wire role sent at join time. */
export function toWireRole(role: ClientRole): Role {
  return role === "viewer" ? ROLE_VIEW_SCREEN : ROLE_PLAYER;
}

export type DevicePermissionState = "unknown" | "granted" | "denied";

/**
 * registry-14 (Don't Get Caught) per-player game fields. Server-side these
 * live on the `DontGetCaughtPlayerState` schema
 * (`server/src/schema/DontGetCaughtPlayerState.ts`), replicated via
 * `RoomState.dgcPlayers` keyed by player sessionId — quarantined off the
 * global `PlayerState` shared by every game (Q9). They are grouped here so
 * the boundary is explicit; game-specific client code should reference this
 * interface (or `DontGetCaughtPlayerState`) rather than treating the fields
 * as universally meaningful.
 */
export interface DontGetCaughtPlayerFields {
  x: number;
  y: number;
  isDetected: boolean;
  detectionMeter: number;
  timesCaught: number;
  /** Stable map colour (index into the DGC 12-colour palette), assigned by join order. */
  colorIndex: number;
  /** Coins picked up this round (+10 each). */
  coins: number;
}

export interface PlayerState {
  id: string;
  name: string;
  score: number;
  isReady: boolean;
  isConnected: boolean;
  disconnectedAt: number;
  /** RES-02: back after dropping out mid-game; joins in from the next round. */
  sittingOut?: boolean;
  isEliminated: boolean;
  bracketSeed: number;
  currentMatchOpponentId: string;
  /** Team for this game (Word Build's "Team A", a Bird Flight bird's name); "" when not on a team. */
  teamName?: string;
  // customization
  iconEmoji: string;
  iconText: string;
  iconBgColor: string;
  iconDesign: string;
  micPermission: DevicePermissionState;
  motionPermission: DevicePermissionState;
}

/** Mirror of the server `DontGetCaughtPlayerState` schema — registry-14's
 * per-player game state, replicated via `RoomState.dgcPlayers` (keyed by
 * player sessionId). Compile-time-linked to the server schema by
 * `server/tests/client-shared-mirror.types.ts` (Q9). */
export interface DontGetCaughtPlayerState extends DontGetCaughtPlayerFields {}

/**
 * Central default for `PlayerState`. Spread this anywhere a synthetic,
 * non-schema-backed player is constructed (previews, test harnesses) so a
 * newly-added required field only needs to be added here in one place rather
 * than breaking every call site at compile time (C20).
 */
export const DEFAULT_PLAYER_STATE: PlayerState = {
  id: "",
  name: "",
  score: 0,
  isReady: false,
  isConnected: false,
  disconnectedAt: 0,
  isEliminated: false,
  bracketSeed: 0,
  currentMatchOpponentId: "",
  iconEmoji: "",
  iconText: "",
  iconBgColor: "",
  iconDesign: "",
  micPermission: "unknown",
  motionPermission: "unknown",
};

export interface GameConfig {
  roundCount: number;
  practiceRoundEnabled: boolean;
  timeLimitSecs: number;
  matchMode: "ffa" | "1v1_bracket";
  gameMode: string;
}

export interface GuardState {
  id: string;
  x: number;
  y: number;
  facingAngle: number;
  patrolIndex: number;
  guardMode: string;
  targetPlayerId: string;
}

export interface RoomState {
  /** Server version, for the app↔server version handshake (§14.7). */
  serverVersion: string;
  phase: Phase;
  roomCode: string;
  hostSessionId: string;
  viewScreenConnected: boolean;
  selectedGame: string;
  currentRound: number;
  isPracticeRound: boolean;
  phaseStartedAt: number;
  roundDurationSecs: number;
  players: Map<string, PlayerState>;
  gameConfig: GameConfig;
  /** Multiple guards, keyed by index string ("0", "1", …). */
  guards: Map<string, GuardState>;
  /**
   * registry-14 per-player game state (position, detection, catches),
   * keyed by player sessionId. Only populated while registry-14 is active.
   */
  dgcPlayers: Map<string, DontGetCaughtPlayerState>;
  /** JSON-serialised flat tile array for the current procedural map. */
  mapTiles: string;
  mapWidth: number;
  mapHeight: number;
  /** Fixed-tree tournament bracket. Populated by bracket-capable games. */
  bracket: BracketState;
  // Playlist / game queue
  /** Ordered list of game IDs to play through. Empty = single-game mode. */
  gameQueue: string[];
  /** Index into gameQueue for the currently active (or next) game. 0-based. */
  queueIndex: number;
  // Setup criteria
  locationMode: "same" | "remote" | "";
  activityLevel: "none" | "some" | "full" | "";
  hasSecondaryDisplay: boolean;
  setupStep: number;
  /** Game mode the server RESOLVED to (may differ from gameConfig.gameMode
   * after a fallback, e.g. Escape Maze team → individual). Empty until set. */
  resolvedGameMode: string;
}

/** A single heat (match) in the fixed-tree bracket. */
export interface Heat {
  id: string;
  playerIds: string[];
  advancingIds: string[];
  status: "pending" | "in_progress" | "complete";
  side: "left" | "right" | "center";
  level: number;
  slot: number;
  nextHeatId: string;
  nextHeatSlot: number;
  advancerCount: number;
}

/** One synchronous wave / one TV column of the bracket. */
export interface BracketRound {
  heats: Heat[];
  waveIndex: number;
  status: "pending" | "in_progress" | "complete";
}

/** Fixed-tree tournament bracket state (replicated from the server). */
export interface BracketState {
  rounds: BracketRound[];
  currentRound: number;
  heatSize: number;
  advanceCount: number;
  totalWaves: number;
  championId: string;
}

// CLI-29: the NewsBroadcast* payload types that used to live here were never
// imported and had drifted from the server; the News Broadcast components
// type their own message payloads.

/** Tile IDs from the server tilemap — shared knowledge for rendering. */
export const TILE = {
  WALL: 1,
  FLOOR: 0,
} as const;

export const TILE_SIZE_PX = 28; // pixels per tile — fits the 36×24 map on standard displays

// ── Game registry (client-side metadata for filtering / display) ──────────────

export interface GameMeta {
  id: string;
  label: string;
  description: string;
  /** Longer description shown on the game detail page. */
  detailDescription: string;
  activityLevel: "none" | "some" | "full";
  requiresSameRoom: boolean;
  /** Mirrors the server-side `BaseGame.requiresTV` — game cannot start without a connected view screen. */
  requiresTV: boolean;
  minPlayers: number;
  maxPlayers: number;
  tags: string[];
  /** Estimated play time per round/session in minutes. */
  estimatedMinutes: number;
  /** The game's own round cap when it is below the lobby's 10 (mirrors the server's `static maxRounds`). */
  maxRounds?: number;
  /** Viewer music track used by the shared viewer music system during game phases. Empty = no music override. */
  musicTrack: string;
}

export const GAME_REGISTRY: GameMeta[] = [
  {
    id: "registry-03-tap-speed",
    label: "Tap Speed",
    description: "Tap as fast as you can in a knockout bracket! Every heat races at once on a surprise 5–20 second timer.",
    detailDescription: "Everyone is drawn into a knockout bracket. All the heats in a round play at the same time: most are 1v1, and a 3-player heat sends its top 2 through. When GO! flashes, tap as fast as you can until the surprise 5–20 second timer runs out. Most taps goes through. Knocked-out players cheer on the rest live on their phones until a champion is crowned. Points come from heat wins and tap speed.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 2,
    maxPlayers: 16,
    tags: ["competitive", "bracket", "speed"],
    estimatedMinutes: 3,
    musicTrack: "pinball_spring_160",
  },
  {
    id: "registry-04-escape-maze",
    label: "Escape Maze",
    description: "Race through a maze on the TV solo, or shake your phone in a team of four!",
    detailDescription: "A fresh maze appears on the TV, and it gets bigger every round. Your phone shows your runner's colour and a close-up map around you: tap or hold the edges (or tilt your phone) to move, and race to the exit before time runs out. The final round is played with the lights out: you only see where you've been, and the TV lights up the maze as everyone explores it. Still stuck at the buzzer? The closer you got, the more you score. In team mode, four players with motion on each push one direction by shaking their phone, and in the dark each of you holds one piece of the map, so coordination is key!",
    activityLevel: "some",
    requiresSameRoom: false,
    requiresTV: true,
    minPlayers: 1,
    maxPlayers: 16,
    tags: ["puzzle", "maze", "team"],
    estimatedMinutes: 8,
    musicTrack: "pixelland",
  },
  {
    id: "registry-06-sound-replication",
    label: "Sound Replication",
    description: "Listen to a sound, then try to replicate it. Closest match wins!",
    detailDescription: "Each round a new sound plays: a clap, a shout, a whoosh, a whip crack. Players with the mic on take turns copying it into their phone, watching a live level meter, and can listen back before submitting. Takes are scored on how their loudness rises and falls compared with the real sound; the TV plays every take back and reveals the scores, worst to best. The sounds get trickier each round.",
    activityLevel: "none",
    requiresSameRoom: true,
    requiresTV: false,
    minPlayers: 2,
    maxPlayers: 12,
    tags: ["audio", "creative", "turn-based"],
    estimatedMinutes: 10,
    musicTrack: "",
  },
  {
    id: "registry-07-hot-potato",
    label: "Hot Potato",
    description: "Pass the phone before the hidden fuse blows! Don't get caught holding the potato!",
    detailDescription: "One phone becomes the 'hot potato' for the round. It shows who to physically hand it to (so does the TV); the receiver taps to confirm and the next name appears. The fuse is hidden, but the potato heats up as it burns. When it blows, everyone except the two accused votes on their own phone: was it the holder's fault or the receiver's? Most votes loses 50 (a tie burns the holder), everyone else gets 50, and the fastest hands earn +25.",
    activityLevel: "some",
    requiresSameRoom: true,
    requiresTV: false,
    minPlayers: 2,
    maxPlayers: 12,
    tags: ["physical", "party", "fast"],
    estimatedMinutes: 6,
    musicTrack: "",
  },
  {
    id: "registry-14-dont-get-caught",
    label: "Don't Get Caught",
    description: "Sneak past torch-carrying guards on the TV map and grab coins. Three catches and you sit out the round.",
    detailDescription: "A top-down night heist on the TV. Steer your coloured dot with a joystick or by tilting your phone while guards sweep the yard with torches. Stay in a beam too long and a guard gives chase — break line of sight to lose them. Coins (+10) sit where the guards walk. Points for every second you last and a bonus for a clean escape; three catches and you're out for the rest of the round.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: true,
    minPlayers: 1,
    maxPlayers: 12,
    tags: ["stealth", "strategy"],
    estimatedMinutes: 5,
    musicTrack: "le_grand_chase",
  },
  {
    id: "registry-17-fire-match-blow-shake",
    label: "Camp Fire",
    description: "Strike a match, blow to grow the flame, shake to fan it, then tap to extinguish!",
    detailDescription: "A race through four stages on your own fire. Swipe across the striker to light the match, blow on your phone's mic to grow the flame, shake your phone to fan it to full blaze, then tap fast to douse it. First fire out wins. No mic or motion? Every stage can also be played by tapping (slower).",
    activityLevel: "some",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 1,
    maxPlayers: 16,
    tags: ["physical", "sensor", "fast"],
    estimatedMinutes: 5,
    musicTrack: "vivacity",
  },
  {
    id: "registry-19-shave-the-yak",
    label: "Shave The Yak",
    description: "Swipe to shave a cartoon yak before time runs out. Slip off and it wobbles — shake to steady it!",
    detailDescription: "A shaggy 3D yak appears on your phone. Swipe across its fur to shave it off, and drag the grass to turn it around. Slip off the yak mid-swipe and it gets shoved aside, starts to wobble and your combo resets — shake your phone to steady it (or hold the Steady button). The most fur shaved before the timer runs out wins (shave 90% for an S rank), and the TV shows a photo of everyone's shaved yak.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 1,
    maxPlayers: 16,
    tags: ["swipe", "reflex", "funny"],
    estimatedMinutes: 5,
    musicTrack: "fart",
  },
  {
    id: "registry-20-odd-one-out",
    label: "Odd One Out",
    description: "Everyone gets a secret action — the odd one gets a slightly different one. Watch, deduce, and vote!",
    detailDescription: "Every phone deals a secret card: most players share one action (\"Touch your nose\"), the odd one out gets a related one (\"Touch your ear\"). In three 10-second windows everyone does their action once while watching the room. Voting opens after the first window — spot the odd one first for a speed bonus, or pass (-20) if you can't tell. Between windows the TV replays who tapped \"I did it\" when. The odd one scores for every voter they fool, so blend in!",
    activityLevel: "none",
    requiresSameRoom: true,
    requiresTV: false,
    minPlayers: 3,
    maxPlayers: 12,
    tags: ["social", "deduction", "voting"],
    estimatedMinutes: 8,
    musicTrack: "thinking",
  },
  {
    id: "registry-25-lowball-marketplace",
    label: "Lowball Marketplace",
    description: "Bid on ridiculous items in a fake marketplace. Go low... but not TOO low!",
    detailDescription: "Browse absurd marketplace listings — from haunted toasters to slightly cursed bicycles. Each item has a hidden minimum price: offer the lowest amount you think the seller will still accept. The three cheapest accepted offers earn bonuses; anything under the minimum is rejected. In Funny Messages mode, pick a listing and write the seller your funniest lowball message instead — messages are read out anonymously while everyone fires off Ha! reactions, then everyone votes for the best.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 2,
    maxPlayers: 12,
    tags: ["bidding", "strategy", "funny"],
    estimatedMinutes: 7,
    musicTrack: "zazie",
  },
  {
    id: "registry-40-paint-match",
    label: "Paint Match",
    description: "Mix primary colors on your phone to match a mystery target color on the TV!",
    detailDescription: "A mystery color appears on the TV. Each phone has five paints — red, yellow, blue, white and black — that mix like real paint: yellow and blue make green, red and yellow make orange. Blend your color, lock it in before time runs out, and score your % match. The closest color wins the round and takes the crown on the TV.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: true,
    minPlayers: 2,
    maxPlayers: 16,
    tags: ["creative", "color", "competitive"],
    estimatedMinutes: 8,
    musicTrack: "thinking",
  },
  {
    id: "registry-10-grid-tap-colors",
    label: "Grid Tap Colors",
    description: "Phones form a grid on the floor — race to tap each one as it lights up, head-to-head in bigger rooms!",
    detailDescription: "Lay every phone face-up on the floor to form a grid. On your turn, one phone at a time lights up — tap it and the next one lights. 10 taps, as fast as you can. With 8+ players, two racers (four in a full 16-player room) go at once, each tapping only the phones glowing their colour. Finishing places score points, plus +50 bonuses for the fastest run, best average press and quickest single press.",
    activityLevel: "some",
    requiresSameRoom: true,
    requiresTV: true,
    minPlayers: 2,
    maxPlayers: 16,
    tags: ["physical", "speed", "competitive"],
    estimatedMinutes: 8,
    musicTrack: "ouroboros",
  },
  {
    id: "registry-27-word-build",
    label: "Word Build",
    description: "Teams race to line up their phones — each shows a piece of a secret word — then judge each other's spelling!",
    detailDescription: "Two teams that stay together all game. Each phone shows 1–2 letters of a hidden 5–10 letter word, but not where they go — lay the phones side by side and swap places until the word reads left to right before the time limit runs out. One phone holds the Done button, but anyone on the team can lock it in. Then the word is revealed, along with any other real word the same pieces spell (those count too), and each team walks over to judge the other's phones: the first team with a correct word scores 100, a correct second team 50, and team points add up over the game.",
    activityLevel: "some",
    requiresSameRoom: true,
    requiresTV: false,
    minPlayers: 6,
    // 16 = GammaRoom.MAX_LOBBY_PLAYERS; 17–20 were unreachable anyway.
    maxPlayers: 16,
    tags: ["team", "physical", "word", "party"],
    estimatedMinutes: 8,
    musicTrack: "",
  },
  {
    id: "registry-28-wanted-ad",
    label: "Wanted Ad",
    description: "Invent an outlaw, write a wanted poster for someone else's, then vote for the funniest bounty!",
    detailDescription: "In the first round everyone invents an outlaw: a name, a hand-drawn portrait and a short description. Every round the outlaws are dealt out again, so you always write the wanted poster for somebody else's outlaw — the condition, the bounty and the reason the town is after them. The finished posters go up on the wanted wall one at a time for ten seconds each, with no names on them, and then everyone votes for their favourite. The winning poster's writer scores, and so does whoever invented the outlaw.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 2,
    maxPlayers: 12,
    tags: ["creative", "voting", "party", "western"],
    // Default 3 rounds: ~4 min for round 1 (outlaws + posters), ~3 min after.
    estimatedMinutes: 12,
    maxRounds: 6,
    musicTrack: "hyperfun",
  },
  {
    id: "registry-26-audio-overlay",
    label: "Audio Overlay",
    description: "Pick a clip, dub it in secret, then vote for the funniest dub on the big screen!",
    detailDescription: "A random player picks a category (evil laughs, animals, vehicles, yells, dance, sports). Everyone picks a GIF or a built-in stock clip, and the picks get shuffled. One by one, each player steps away and holds to record a dub over their clip while everyone else covers their ears. The TV plays every dub in sync with its clip, replays them all, and everyone votes by number for the funniest. Play up to 5 rounds: each one has a new chooser, a new theme and fresh clips, and the points add up. Needs a TV and phone microphones.",
    activityLevel: "none",
    requiresSameRoom: true,
    requiresTV: true,
    minPlayers: 2,
    maxPlayers: 12,
    tags: ["audio", "creative", "voting"],
    estimatedMinutes: 10,
    maxRounds: 5,
    musicTrack: "",
  },
  {
    id: "registry-43-medical-story",
    label: "Medical Story",
    description: "Cast a patient, doctor and nurse, then write their ER story one part at a time. Each part's winner becomes canon!",
    detailDescription: "A patient arrives by ambulance and everyone votes on the cast: patient, doctor and nurse. Each role's vote counts double in one part. Then write the story together in four parts: what hurts and where, the diagnosis (with optional ridiculous tests), the emergency procedure and the doctor's brag. After each part, everyone votes blind for the best entry, and the winner becomes part of the story, so the next prompt builds on it. At the end, the whole story is read back from the patient's chart.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 3,
    maxPlayers: 12,
    tags: ["creative", "voting", "party", "funny"],
    estimatedMinutes: 15,
    musicTrack: "",
  },
  {
    id: "registry-44-western-standoff",
    label: "Western Standoff",
    description: "Back-to-back duelists turn, aim, and tap first in a western quick-draw bracket.",
    detailDescription: "Two players at a time face off in a same-room western duel. After a short match preview, both players lock their direction standing back-to-back with the phone held up in front of them, take three paces apart, then hold steady for a draw that comes at a random moment. Turn early and it's a false start: the duel restarts, and a second one loses it. On DRAW! they turn all the way around and fire; the server only accepts shots after the signal, with the phone raised and turned to face the rival. First valid shot wins and advances through the single-elimination bracket, while everyone else calls each duel's winner on their phone for bonus points.",
    activityLevel: "some",
    requiresSameRoom: true,
    requiresTV: true,
    minPlayers: 2,
    maxPlayers: 16,
    tags: ["western", "bracket", "reaction", "sensor"],
    estimatedMinutes: 6,
    musicTrack: "le_grand_chase",
  },
  {
    id: "registry-45-news-broadcast",
    label: "News Broadcast",
    description: "Write a headline, produce someone else's story, and air a ridiculous TV news segment.",
    detailDescription: "Everyone writes one fake headline, then gets somebody else's headline to turn into a full absurd broadcast. On your phone, write the anchor script, pick a visual (a GIF or one of the studio's stock clips) and draw your station logo. The TV airs each segment from the anchor desk with your sticker as the anchor, reading the headline and script aloud when the voice service is running or as live captions otherwise, then the room votes for the best newscast.",
    activityLevel: "none",
    requiresSameRoom: true,
    requiresTV: true,
    minPlayers: 2,
    maxPlayers: 12,
    tags: ["creative", "tv", "captions", "voting"],
    estimatedMinutes: 10,
    musicTrack: "",
  },
  {
    id: "registry-11-tier-ranking",
    label: "S-Tier Ranking",
    description: "One player picks a category, everyone submits an entry, then tier-rank them all!",
    detailDescription: "Players take turns picking a category (or typing their own). Everyone — including the chooser — submits one unique entry for that category. Then each player tiers every entry S, A, B, C or D before the time limit runs out (90 s by default); anything you place counts even if time runs out. An entry lands in the tier most players picked (it needs 2+ votes, and ties count for every tied tier). Match the room to score — S matches score the most!",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 2,
    maxPlayers: 16,
    tags: ["social", "voting", "creative", "party"],
    estimatedMinutes: 8,
    musicTrack: "newer_wave",
  },
  {
    id: "registry-41-hot-dog-shop",
    label: "Hot Dog Shop",
    description: "Squeeze ketchup and mustard onto as many hot dogs as you can in head-to-head knockout heats!",
    detailDescription: "Everyone is drawn into a knockout bracket, and every heat in a round plays at the same time. Hot dogs slide onto your phone one after another: grab the ketchup or mustard and drag your finger across the dog to squeeze. Fill the meter to the line and let go, and the dog slides off as the next one slides in. Every dog scores, and a dog right on the line scores the most; going over the line or missing the dog costs points. The higher score goes through until a champion is crowned, and after every round everyone sees the sloppiest dog served. Heats last 30 to 45 seconds (the lobby's time setting).",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: false,
    minPlayers: 2,
    maxPlayers: 16,
    tags: ["competitive", "bracket", "speed", "dexterity"],
    estimatedMinutes: 5,
    maxRounds: 1,
    musicTrack: "entertainer",
  },
  {
    id: "registry-35-bird-flight",
    label: "Bird Flight",
    description: "Pair up as one bird: each partner flaps a wing to steer through obstacles to the nest.",
    detailDescription: "Players are paired into teams, and each team is one bird. Partners pick one word each to name their bird, then each player flaps their phone like a wing: the left wing on one side, the right wing on the other. Flap one wing harder and the bird turns, flap evenly to fly straight, and stop flapping to glide and slow down. The TV shows every bird from above, with the trees, poles, balloons and geese ahead, and a view from behind each bird that shows how hard each partner is flapping. A bonk stuns the bird and slows it down. Every team flies the same course, and the bird that flies farthest wins the round, with fewer bonks breaking ties. Both partners get the team's points. An odd player out joins a team as its tail and helps the weaker wing. No motion sensor? Tap the Flap button instead. Each flight lasts 30 to 90 seconds (the lobby's time setting, 45 by default).",
    activityLevel: "full",
    requiresSameRoom: true,
    requiresTV: true,
    minPlayers: 2,
    maxPlayers: 16,
    tags: ["team", "physical", "sensor", "co-op"],
    estimatedMinutes: 6,
    maxRounds: 5,
    musicTrack: "hyperfun",
  },
  {
    id: "registry-46-street-match",
    label: "Street Match",
    description: "Write a prompt, hunt the world map for a matching street view, then guess which prompt fits each spot on the TV!",
    detailDescription: "Everyone writes a funny or visual prompt on their phone, and the prompts get shuffled so you receive someone else's. Roam the world map (with search and street-level walking) to find and frame a real street view that nails your prompt. Then the TV flies across the globe to each location one by one, showing the big street view, a side 2D map, and the location name while everyone guesses which prompt matches. At the end, every spot reveals its true prompt and awards points to correct guessers (+100) and the spot's finder (+50 per correct guesser). Needs a TV and at least 4 players.",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: true,
    minPlayers: 4,
    maxPlayers: 10,
    tags: ["creative", "map", "party", "guessing"],
    estimatedMinutes: 8,
    maxRounds: 3,
    musicTrack: "thinking",
  },
  {
    id: "registry-47-dream-pitch",
    label: "Dream Pitch",
    description: "One player picks the event category, everyone builds a Location + Activity GIF + Outfit drawing, then stand up and pitch it live!",
    detailDescription: "Each round, one player defines the event category — like Ideal First Date, Best Vacation Ever, or anything they invent. Everyone builds one complete 3-part pitch on their phone: pick a Location using the world map and street view, choose an Activity GIF (or built-in studio clip), and hand-draw the Outfit. Then players take turns standing up and pitching each part live on the TV using their phone as a slide clicker while the crowd sends reactions. Once everyone has presented, the room votes for the best pitch!",
    activityLevel: "none",
    requiresSameRoom: false,
    requiresTV: true,
    minPlayers: 3,
    maxPlayers: 10,
    tags: ["creative", "map", "party", "voting"],
    estimatedMinutes: 10,
    maxRounds: 5,
    musicTrack: "hyperfun",
  },
];

/**
 * Returns null if the game matches all setup criteria, otherwise a string
 * explaining why it is unavailable given the current setup.
 */
export function getGameUnavailableReason(
  game: GameMeta,
  state: Pick<RoomState, "locationMode" | "activityLevel" | "hasSecondaryDisplay" | "viewScreenConnected" | "players">,
): string | null {
  if (game.requiresSameRoom && state.locationMode === "remote") {
    return "Requires same-room play";
  }
  if (game.requiresTV && !state.hasSecondaryDisplay) {
    return "Requires a TV / secondary display";
  }
  // If host selected shared display and game requires it, block until display actually joins
  if (game.requiresTV && state.hasSecondaryDisplay && !state.viewScreenConnected) {
    return "Waiting for display to connect";
  }
  if (state.activityLevel !== "" && game.activityLevel !== state.activityLevel) {
    // Allow same or less activity than selected
    const levels: Array<"none" | "some" | "full"> = ["none", "some", "full"];
    const selected = levels.indexOf(state.activityLevel as "none" | "some" | "full");
    const required = levels.indexOf(game.activityLevel);
    if (required > selected) {
      return `Requires ${game.activityLevel} activity`;
    }
  }
  // Check player count
  const playerCount = state.players?.size ?? 0;
  if (playerCount > 0 && playerCount < game.minPlayers) {
    return `Needs ${game.minPlayers}+ players`;
  }
  if (playerCount > 0 && playerCount > game.maxPlayers) {
    return `Max ${game.maxPlayers} players`;
  }
  // Only phones with the microphone on get a turn (Sound Replication).
  if (game.id === "registry-06-sound-replication" && playerCount > 0) {
    const micOn = [...state.players.values()].filter((p) => p.isConnected && p.micPermission === "granted").length;
    if (micOn === 0) return "Turn the mic on in the lobby to play";
  }
  return null;
}

export function getRoundLabel(
  state: Pick<RoomState, "currentRound" | "isPracticeRound">,
): string {
  if (state.isPracticeRound) return "Practice Round";
  return `Round ${Math.max(1, state.currentRound)}`;
}

export function getRoundProgressLabel(
  state: Pick<RoomState, "currentRound" | "isPracticeRound" | "gameConfig">,
): string {
  if (state.isPracticeRound) return "Practice Round";
  return `${getRoundLabel(state)} of ${state.gameConfig.roundCount}`;
}
