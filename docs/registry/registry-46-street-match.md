# Street Match (`registry-46-street-match`)

## Pitch

Everyone writes a prompt on their phone, receives someone else's prompt in secret, and roams the world map to find and frame a street-view spot that nails it. On the TV, the camera starts zoomed way out on the globe, smoothly flies into each location one by one, and displays the street view big alongside a compact 2D map box and the location name while everyone guesses which prompt matches. At the end, every spot reveals its true prompt and celebrates everyone who matched it.

## Setup & Metadata

| Field | Value |
|---|---|
| Registry ID | `registry-46-street-match` |
| Players | 4–10 (`minPlayers = 4`, `maxPlayers = 10`) |
| Requires TV | Yes (`requiresTV = true`) |
| Activity level | `none` |
| Requires same room | No |
| Rounds | 1–3 (`defaultRoundCount = 1`) |
| Hunt time limit | Lobby `timeLimitSecs` clamped to 60–240 s (default 150 s; prompt, hunt, and guess timers scaled `1.5×` by `relaxedTimers`) |

## Round Flow

1. **Prompt Writing (65 s; `1.5×` with `relaxedTimers`)** — Each player writes a short prompt (3–90 chars) or taps **Inspire Me**. Timed-out players receive a random curated fallback prompt.
2. **Derangement Deal** — Seeded Sattolo shuffle guarantees no player receives their own prompt.
3. **Hunt & Frame (60–240 s, default 150 s; `1.5×` with `relaxedTimers`)** — Phones show the assigned prompt, a worldwide place search bar (Komoot Photon / OSM), a MapLibre GL 2D map (OpenFreeMap vector tiles + Mapillary coverage overlay), and an interactive street-view panel (`mapillary-js` when `MAPILLARY_TOKEN` is configured, allowing players to walk down streets and frame their shot; curated interactive stock locations otherwise).
4. **TV Tour & Guessing (per spot, shuffled order)**:
   - **Fly-In (3.8 s)** — TV starts zoomed way out on the world and smoothly pans and zooms (`flyTo`) onto the pin while preloading the street view. Phones show "Eyes on the TV" when the TV is connected (`viewScreenConnected`).
   - **Spotlight & Guess (`clamp(30, 15 + choices × 3, 60)` s; `1.5×` with `relaxedTimers`; ends early when all eligible players guess)** — TV shows the street view big at the picker's exact framing, a 2D map box on the side, and the location name. Every player except the spot's picker selects a prompt (reusing a prompt across multiple spots is allowed, with a subtle prior-pick badge).
5. **Reveal & Scoring** — TV steps through each spot (6.5 s each) revealing its true prompt, prompt author, spot picker, and everyone who guessed correctly, followed by round standings (6 s). Phones show compact "Eyes on the TV" cards during reveal and standings when `viewScreenConnected` is true.

## Scoring

- **Guesser**: `+100` for each spot matched to its true prompt.
- **Spot Picker**: `+50` for every player who correctly guesses their prompt.

## Open-Source Stack & Environment

- **2D Map**: `maplibre-gl` + OpenFreeMap (`https://tiles.openfreemap.org/styles/liberty`) — free, open-source, no API key.
- **Geocoding / Location Names**: Komoot Photon (`https://photon.komoot.io`) — free OSM geocoder, no API key.
- **Street View**: Mapillary v4 + `mapillary-js` (MIT) when `MAPILLARY_TOKEN` is set; curated offline stock panoramas (with drag-to-look and street-walking steps) when `MAPILLARY_TOKEN` is unset.
