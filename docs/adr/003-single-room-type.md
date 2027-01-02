# ADR-003: Single Room Type (GammaRoom)

**Date:** 2025-01
**Status:** Active

## Context

Should there be one room type per game, or a single generic room that loads game plugins?

## Decision

Single `GammaRoom` class. Games are plugins (classes extending `BaseGame`) loaded dynamically by registry ID at game-start time.

## Rationale

- A single room means players only ever join one room type. The 4-char room code is enough to distinguish rooms.
- Game plugins can be added or removed without changing the room registration: they are auto-discovered from `server/src/games/registry-NN-slug/` at startup.
- The host can switch games in the lobby without players needing to leave and re-join.

## Consequences

- Synced game state hangs off the single `RoomState` schema (a shared `GameConfig`, `BracketState`, and the few game-specific schemas such as Don't Get Caught's guards/players). Fields of games that are not running sit at default/empty values and still exist in the schema. Most games keep their detailed state server-side and push per-phase data to clients with targeted messages instead of Schema fields, which keeps this trade-off small.
- The `gameLoader.ts` validates the plugin interface at load time, failing loudly if a plugin is missing required statics or methods.
