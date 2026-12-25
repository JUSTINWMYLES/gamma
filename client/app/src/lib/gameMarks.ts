/**
 * client/app/src/lib/gameMarks.ts
 *
 * Each game's mark: a small full-colour icon drawn from its game card's art
 * (start-screen marquee, first instruction slide). Marks live in icons.ts as
 * `mark-<slug>`, where the slug is the game id without its `registry-NN-`
 * prefix. A game without a mark gets the dice.
 */
import { isIconName } from "./icons";
import type { IconName } from "./icons";

export function gameMark(gameId: string): IconName {
  const name = `mark-${gameId.replace(/^registry-\d+-/, "")}`;
  return isIconName(name) ? name : "dice";
}
