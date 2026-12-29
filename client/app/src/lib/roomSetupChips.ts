/**
 * client/app/src/lib/roomSetupChips.ts
 *
 * Icon + label for the room-setup chips shown in the phone and TV lobbies
 * (where everyone is, how much movement, shared screen or phones only).
 */
import type { IconName } from "./icons";
import type { RoomState } from "../../../shared/types";

export interface SetupChip {
  icon: IconName;
  label: string;
}

export function locationChip(mode: RoomState["locationMode"]): SetupChip {
  return mode === "same" ? { icon: "home", label: "Same room" } : { icon: "globe", label: "Remote" };
}

export function activityChip(level: RoomState["activityLevel"]): SetupChip {
  if (level === "none") return { icon: "sofa", label: "No movement" };
  if (level === "some") return { icon: "walk", label: "Some movement" };
  return { icon: "run", label: "Full movement" };
}

export function displayChip(hasSecondaryDisplay: boolean): SetupChip {
  return hasSecondaryDisplay ? { icon: "tv", label: "Shared screen" } : { icon: "phone", label: "Phones only" };
}

export function colorBlindChip(enabled: boolean): SetupChip {
  return enabled ? { icon: "eye", label: "Color-blind friendly" } : { icon: "eye", label: "All colors" };
}
