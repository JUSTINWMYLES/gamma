/**
 * Audio Overlay category icons. The server sends an icon id per category
 * (`villain`, `paw`, `car`, `megaphone`, `music`, `trophy`, `dice`). Each
 * maps to the first of its candidate names that exists in `lib/icons.ts`;
 * until the new ones (villain, paw, car, megaphone) are added there, the
 * category keeps its emoji.
 */
import { isIconName } from "../../../lib/icons";
import type { IconName } from "../../../lib/icons";

const CANDIDATES: Record<string, { names: string[]; emoji: string }> = {
  villain: { names: ["villain"], emoji: "\u{1F608}" },
  paw: { names: ["paw"], emoji: "\u{1F43E}" },
  car: { names: ["car"], emoji: "\u{1F697}" },
  megaphone: { names: ["megaphone", "speaker"], emoji: "\u{1F4E2}" },
  music: { names: ["music"], emoji: "\u{1F3B5}" },
  trophy: { names: ["trophy"], emoji: "\u{1F3C6}" },
  dice: { names: ["dice"], emoji: "\u{1F3B2}" },
  // Ids an older server might still send.
  devil: { names: ["villain"], emoji: "\u{1F608}" },
  shuffle: { names: ["dice"], emoji: "\u{1F3B2}" },
};

export interface CategoryGlyph {
  icon: IconName | null;
  emoji: string;
}

export function categoryGlyph(iconId: string | undefined): CategoryGlyph {
  const entry = CANDIDATES[iconId ?? ""];
  if (!entry) return { icon: isIconName("games") ? "games" : null, emoji: "\u{1F3AC}" };
  const icon = entry.names.find((name) => isIconName(name));
  return { icon: icon && isIconName(icon) ? icon : null, emoji: entry.emoji };
}
