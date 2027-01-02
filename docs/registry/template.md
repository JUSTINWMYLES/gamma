# Game Design Template (Registry Standard)

Use this template for new registry entries. Keep fields concise and aligned with `BaseGame` statics (`server/src/games/BaseGame.ts`) and `GameMeta` (`client/shared/types.ts`).

---

## Title

Short human-readable title (matches `GameMeta.name`).

## ID

Canonical ID: `registry-XX-short-slug` (zero-padded index; matches `server/src/games/<id>/`).

## One-line Summary

Single sentence describing the core mechanic and goal.

## Setup & Metadata

- `requiresTV`: `true` | `false` — set `true` if the game cannot start without a connected view screen
- `supportsBracket`: `true` | `false` (`bracketCapable: true` for fixed-tree brackets via `BaseGame.runBracketWaves`)
- `minPlayers` / `maxPlayers`: e.g., `2–16`
- `defaultRoundCount` (`minRounds`–`maxRounds`): e.g., `3` (`1–5`)
- `defaultTimeLimitSecs`: (optional) default configurable round timer in seconds
- `relaxedTimers`: does the game scale creative/submission/voting timers by `1.5×` via `scaleTimerMs` / `scaleTimerSecs`?
- `activityLevel`: `"none"` | `"some"` | `"full"`
- `requiresSameRoom`: `true` | `false`
- `requiresColorVision`: `true` | `false`
- `hasInstructionsPhase`: `true` | `false`; `instructionsDelivery`: `"broadcast"` | `"staggered"` | `"private"`
- `musicTrack`: TV background track key in `client/app/src/lib/musicManager.ts` (and any sub-phase overrides)

## Core Mechanics & Round Flow

- Sub-phases, timers (including `relaxedTimers` `1.5×` scaling where applicable), and win condition.
- What the **TV (viewer)** renders (display-only; never calls `room.send()`).
- What **phones (players)** show — including how passive reveal/playback/spectate/results screens collapse when `state.viewScreenConnected` is `true` (TV-only phone views).

## Player Interactions & Sensors

- Controls: touch, drawing, text, tilt/gyroscope, shake/accelerometer, microphone.
- Feedback: Web Audio SFX (`games/shared/<slug>Fx.ts` + `TvSoundToggle.svelte`), haptics (`lib/haptics.ts`), visual cues.

## Network & State

- Server-authoritative Colyseus room (`"gamma_room"`): list `game_input` actions, server broadcasts, and any `RoomState` fields.
- Resync & resilience: `sendRoundStateSync`, `onPlayerReconnected` / `onPlayerDropped` / `onPlayerReturned`, and client drafts (`lib/drafts.ts`) if applicable.

## Scoring

- Exact point awards, tiebreaks, and bonus awards (credited via `BaseGame.awardPoints()`).

## Phase Machine

Standard `RoomState.phase` values: `lobby` → `game_loading` → `instructions` (optional) → `countdown` → `in_round` → `round_end` → `scoreboard` → `game_over`.

## Test Cases / Acceptance Criteria

- Server unit tests (`server/tests/`), client unit tests (`client/app/src/`), and playthrough driver (`e2e/playthrough/drivers/<slug>.ts`).
