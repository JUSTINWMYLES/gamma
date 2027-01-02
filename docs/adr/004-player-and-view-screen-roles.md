# ADR-004: Player and View-Screen Roles

**Date:** 2025-01 (amended 2026)
**Status:** Active (amended — view screens are now strictly display-only and served from one unified SPA)

> **Amendment (current implementation):** Two parts of the original decision below changed as the platform matured:
> 1. **View screens are strictly display-only and never become host:** `GammaRoom.ts` keeps `hostSessionId` on a `"player"` phone; viewer components never call `room.send()`, and the 4-step setup wizard always runs on the host player's phone.
> 2. **Single unified SPA:** `client/tv` and `client/phone` were consolidated into one Vite app (`client/app`, port `5173`). `colyseusClient.ts` exports `createRoom(name)` (`role: "player"`) and `joinAsViewer(code)` (`role: "view_screen"`); `hostRoom()` was removed.

## Context

Two distinct client roles are needed: a shared display and individual device controllers. Originally modelled as "TV" and "phone", but the platform should not be restricted to those specific hardware types — a laptop can act as the display, and any browser-capable device can be a controller.

## Decision

Two role values in `JoinOptions.role`:
- `"player"` — a controlling device (phone, tablet, laptop). Creates a `PlayerState` entry. The first player to join becomes the host/admin (`hostSessionId`).
- `"view_screen"` (alias `"viewer"`) — a shared display (TV, laptop browser, projector). Does not create a `PlayerState`; sets `viewScreenConnected = true` and remains strictly display-only.

A single unified Vite app (`client/app`, port 5173) serves both roles — the role is chosen at join time ("I'm playing" vs. "Big screen"), not baked into separate builds.

## Rationale

- Removing the "TV" / "phone" build split avoids maintaining two client apps and lets any device fill either role.
- Keeping host controls on the phone ensures TVs/projectors never require remote-control text entry or cursor navigation.
- Games that declare `requiresTV = true` still gate launch on `state.viewScreenConnected`.

## Consequences

- `GammaRoom` checks `options.role === "view_screen"` (or `"viewer"`) on join and caps displays (`MAX_VIEW_SCREENS = 4`).
- `RoomState.viewScreenConnected` tracks whether at least one display is attached (and drives TV-only phone views when `true`).
- `colyseusClient.ts` exports `createRoom(name)` / `joinRoom(code, name)` (`role: "player"`) and `joinAsViewer(code)` (`role: "view_screen"`).
- The 4-step lobby setup wizard runs on the host player's phone (`hostSessionId`).
