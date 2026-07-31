import { DEFAULT_PLAYER_STATE, type PlayerState } from "../../../shared/types";

/**
 * Build a synthetic `PlayerState` for the profile preview.
 *
 * Spreads `DEFAULT_PLAYER_STATE` (C20) so this file no longer hardcodes every
 * schema field — a newly-added required `PlayerState` field only needs to be
 * added to the shared default in one place, not to every call site, and this
 * file keeps compiling without a literal-field-by-field maintenance landmine.
 */
export function createProfilePreviewPlayer(name: string, drawing: string): PlayerState {
  return {
    ...DEFAULT_PLAYER_STATE,
    id: "profile-preview",
    name: name.trim() || "You",
    isConnected: true,
    iconDesign: drawing,
  };
}
