/**
 * Every play-through, in registry order. The key is the test title, so
 * `npm run test:playthrough -- -g "tap-speed$"` runs one game.
 *
 * Add a driver here when you add a game (see e2e/playthrough/README.md).
 */
import type { Driver } from "../types";
import { audioOverlay } from "./audio-overlay";
import { birdFlight } from "./bird-flight";
import { dontGetCaught } from "./dont-get-caught";
import { escapeMaze } from "./escape-maze";
import { fireMatchBlowShake } from "./fire-match-blow-shake";
import { gridTapColors } from "./grid-tap-colors";
import { hotDogShop } from "./hot-dog-shop";
import { hotPotato, hotPotatoDuo } from "./hot-potato";
import { lowballMarketplace, lowballMarketplaceFunnyMessages } from "./lowball-marketplace";
import { medicalStory } from "./medical-story";
import { newsBroadcast } from "./news-broadcast";
import { oddOneOut } from "./odd-one-out";
import { paintMatch, paintMatchEight } from "./paint-match";
import { shaveTheYak } from "./shave-the-yak";
import { soundReplication } from "./sound-replication";
import { tapSpeed } from "./tap-speed";
import { tierRanking } from "./tier-ranking";
import { wantedAd } from "./wanted-ad";
import { westernStandoff } from "./western-standoff";
import { wordBuild } from "./word-build";
import { streetMatch } from "./street-match";
import { dreamPitch } from "./dream-pitch";

export const DRIVERS: Record<string, Driver> = {
  "tap-speed": tapSpeed,
  "escape-maze": escapeMaze,
  "sound-replication": soundReplication,
  "hot-potato": hotPotato,
  "hot-potato-2p": hotPotatoDuo,
  "grid-tap-colors": gridTapColors,
  "tier-ranking": tierRanking,
  "dont-get-caught": dontGetCaught,
  "fire-match-blow-shake": fireMatchBlowShake,
  "shave-the-yak": shaveTheYak,
  "odd-one-out": oddOneOut,
  "lowball-marketplace": lowballMarketplace,
  "lowball-marketplace-funny-messages": lowballMarketplaceFunnyMessages,
  "audio-overlay": audioOverlay,
  "word-build": wordBuild,
  "wanted-ad": wantedAd,
  "bird-flight": birdFlight,
  "paint-match": paintMatch,
  "paint-match-8p": paintMatchEight,
  "hot-dog-shop": hotDogShop,
  "medical-story": medicalStory,
  "western-standoff": westernStandoff,
  "news-broadcast": newsBroadcast,
  "street-match": streetMatch,
  "dream-pitch": dreamPitch,
};
