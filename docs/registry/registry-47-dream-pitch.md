# Dream Pitch (`registry-47-dream-pitch`)

## Pitch

One player defines an event category — like **Ideal First Date**, **Best Vacation Ever**, or anything they invent. Every player builds one complete 3-part pitch on their phone using Gamma's existing creation tools:

1. **Location** — pinned and framed on the world map & street view (reusing Street Match's MapLibre GL + OpenFreeMap + Photon + Mapillary / built-in stock locations stack).
2. **Activity / Method** — shown with a GIF (reusing News Broadcast's Klipy GIF search + Audio Overlay's built-in animated stock clips).
3. **Outfit** — hand-drawn by the player on their phone canvas (reusing `IconDesignEditor` / `IconDesign` with an outfit silhouette guide).

After everyone locks in, players take turns standing up and pitching each part of their ideal event live on the TV using their phone as a slide clicker while the crowd sends floating reactions. Once every player has presented, voting opens for the best pitch!

## Setup & Metadata

| Field | Value |
|---|---|
| Registry ID | `registry-47-dream-pitch` |
| Players | 3–10 (`minPlayers = 3`, `maxPlayers = 10`) |
| Requires TV | Yes (`requiresTV = true`) |
| Activity level | `none` |
| Requires same room | No (works in the same room or over voice/screen-share) |
| Rounds | 1–5 (`defaultRoundCount = 1`) |
| Build time limit | Lobby `timeLimitSecs` clamped to 90–360 s (default 240 s; category, builder, and voting timers scaled `1.5×` by `relaxedTimers`) |

## Round Flow

1. **Category Selection (50 s; `1.5×` with `relaxedTimers`)** — A rotating player (seeded fair bag across rounds) types a custom event category (3–60 chars) or taps one of 8 fresh curated suggestions. If time expires or the chooser drops, the server picks from the suggestions, followed by a brief 2.8 s reveal banner (phones show "Eyes on the TV" when `viewScreenConnected` is true).
2. **3-Part Pitch Builder (90–360 s, default 240 s; `1.5×` with `relaxedTimers`)** — Every player completes all 3 tabs on their phone:
   - **Location**: Search worldwide places (Photon / stock locations), drop a pin on the 2D MapLibre map, and frame the Street View.
   - **Activity GIF**: Search GIFs via Klipy (or browse/search built-in animated stock clips when `KLIPY_API_KEY` is unset).
   - **Outfit**: Draw the outfit on a rounded-square canvas with an optional faint mannequin guide.
   - Unsent drafts persist locally (`lib/drafts.ts`) and sync to the server (`dp_save_draft`). Any missing part at timeout is auto-filled with clean fallbacks so everyone still has a presentable pitch.
3. **Live Pitch Presentations (one player at a time, max 90 s each)** — In seeded shuffled order, each presenter stands up and advances through 4 slides using their phone remote (`Next Slide`, `Back`, `Finish Pitch`):
   - **Slide 1 — Location**: TV globe fly-in (`StreetMatchMap` `tv_fly_in`) → big Street View (`StreetMatchViewer`) + docked 2D map (`tv_mini`) + Location Name.
   - **Slide 2 — Activity**: Big theatrical GIF / Stock Clip showcase (`NewsBroadcastMedia`).
   - **Slide 3 — Outfit**: Runway spotlight frame displaying the hand-drawn outfit (`DreamPitchDrawing`).
   - **Slide 4 — Closing Summary**: All 3 parts side-by-side while the presenter wraps up.
   - Audience phones can send rate-limited cosmetic crowd reactions (👏 🔥 😂 🤯) that float across the TV stage. The room host also has fallback slide/skip controls.
4. **Voting (45 s; `1.5×` with `relaxedTimers`; ends early when all eligible voters vote)** — Opens only after every player has presented. Voters see all opponents' pitches (never their own) with 3-part mini previews and an Inspect modal, and cast one vote.
5. **Results & Standings (8 s)** — Celebrates the winning pitch(es) with confetti, full 3-part winner showcase, vote tally, and standings. Phones show a compact "Eyes on the TV" summary when `viewScreenConnected` is true.

## Scoring

- **Participation**: `+25` for pitching in the round.
- **Per Vote Received**: `+50` for each vote cast for your pitch.
- **Winner Bonus**: `+100` for the top vote-getter(s) when at least 1 vote was cast.
