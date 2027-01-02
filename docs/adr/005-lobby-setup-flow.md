# ADR-005: Lobby Setup Flow (4-step wizard)

**Date:** 2025-03 (updated 2026-12 for step 4)
**Status:** Active

## Context

Different groups have different constraints: some are remote, some active, some don't have a shared display, and some players have color-vision deficiencies. Without knowing this, the game picker has no way to surface relevant games.

## Decision

A 4-step setup wizard before the game picker:
1. **Location** — same room vs remote (`locationMode`)
2. **Activity level** — none / some / full (`activityLevel`)
3. **Display** — secondary screen available (`hasSecondaryDisplay`)
4. **Color-blind filter** — exclude color-vision-dependent games (`colorBlindFilter`)

Setup state lives in `RoomState` so all devices can show progress. `setupStep` (0–5, with `setupStep >= 5` meaning complete) drives both the host wizard UI and the waiting UI on other devices.

The host player (`hostSessionId`) sends `update_setup` messages from their phone; the server validates and stores the answers. The game picker then uses `getGameUnavailableReason()` to grey out incompatible games. View screens are strictly display-only and never run the wizard.

## Rationale

- Games can declare their requirements via static metadata on `BaseGame` (`activityLevel`, `requiresSameRoom`, `requiresTV`) and `GAME_REGISTRY` (`requiresColorVision`) without per-game filter code.
- The setup answers persist in room state (and across pod hand-offs) so late-joining devices see the current setup.

## Consequences

- `GammaRoom` handles `update_setup` messages (host-only).
- `GAME_REGISTRY` in `client/shared/types.ts` is the client-side mirror of game metadata — must be kept in sync with server plugin statics.
- The host phone's `LobbyScreen.svelte` drives the setup wizard; non-host phones and the TV display show waiting/summary chips (`lib/roomSetupChips.ts`).
