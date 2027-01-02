# Game Registry Index

Canonical design documents live in [`registry/`](registry/) and follow [`registry/template.md`](registry/template.md).

> **Platform-wide features (v1.5.0):**
> - **Relaxed Timers (`gameConfig.relaxedTimers`):** Scales submission, creative, and voting timers by `1.5×` via `BaseGame.scaleTimerMs` / `scaleTimerSecs`.
> - **TV-only phone views (`state.viewScreenConnected`):** When a shared display is connected, phones collapse passive instructions, scoreboard, game-over, reveal, playback, and spectate screens to streamlined "Eyes on the TV" views.

## Implemented Games (22)

| ID | Title | Players | TV | Bracket | Design Doc |
|----|-------|---------|----|---------|------------|
| `registry-03-tap-speed` | Tap Speed | 2–16 | Optional | Fixed tree | [registry-03-tap-speed.md](registry/registry-03-tap-speed.md) |
| `registry-04-escape-maze` | Escape Maze | 1–16 | Required | — | [registry-04-escape-maze.md](registry/registry-04-escape-maze.md) |
| `registry-06-sound-replication` | Sound Replication | 2–12 | Optional | — | [registry-06-sound-replication.md](registry/registry-06-sound-replication.md) |
| `registry-07-hot-potato` | Hot Potato | 2–12 | Optional | — | [registry-07-hot-potato.md](registry/registry-07-hot-potato.md) |
| `registry-10-grid-tap-colors` | Grid Tap Colors | 2–16 | Required | — | [registry-10-grid-tap-colors.md](registry/registry-10-grid-tap-colors.md) |
| `registry-11-tier-ranking` | S-Tier Ranking | 2–16 | Optional | — | [registry-11-tier-ranking.md](registry/registry-11-tier-ranking.md) |
| `registry-14-dont-get-caught` | Don't Get Caught | 1–12 | Required | Fixed tree | [registry-14-dont-get-caught.md](registry/registry-14-dont-get-caught.md) |
| `registry-17-fire-match-blow-shake` | Camp Fire | 1–16 | Optional | Fixed tree | [registry-17-fire-match-blow-shake.md](registry/registry-17-fire-match-blow-shake.md) |
| `registry-19-shave-the-yak` | Shave The Yak | 1–16 | Optional | Fixed tree | [registry-19-shave-the-yak.md](registry/registry-19-shave-the-yak.md) |
| `registry-20-odd-one-out` | Odd One Out | 3–12 | Optional | — | [registry-20-odd-one-out.md](registry/registry-20-odd-one-out.md) |
| `registry-25-lowball-marketplace` | Lowball Marketplace | 2–12 | Optional | — | [registry-25-lowball-marketplace.md](registry/registry-25-lowball-marketplace.md) |
| `registry-26-audio-overlay` | Audio Overlay | 2–12 | Required | — | [registry-26-audio-overlay.md](registry/registry-26-audio-overlay.md) |
| `registry-27-word-build` | Word Build | 6–16 | Optional | — | [registry-27-word-build.md](registry/registry-27-word-build.md) |
| `registry-28-wanted-ad` | Wanted Ad | 2–12 | Optional | — | [registry-28-wanted-ad.md](registry/registry-28-wanted-ad.md) |
| `registry-35-bird-flight` | Bird Flight | 2–16 | Required | — | [registry-35-bird-flight.md](registry/registry-35-bird-flight.md) |
| `registry-40-paint-match` | Paint Match | 2–16 | Required | — | [registry-40-paint-match.md](registry/registry-40-paint-match.md) |
| `registry-41-hot-dog-shop` | Hot Dog Shop | 2–16 | Optional | Fixed tree | [registry-41-hot-dog-shop.md](registry/registry-41-hot-dog-shop.md) |
| `registry-43-medical-story` | Medical Story | 3–12 | Optional | — | [registry-43-medical-story.md](registry/registry-43-medical-story.md) |
| `registry-44-western-standoff` | Western Standoff | 2–16 | Required | 1v1 reshuffle | [registry-44-western-standoff.md](registry/registry-44-western-standoff.md) |
| `registry-45-news-broadcast` | News Broadcast | 2–12 | Required | — | [registry-45-news-broadcast.md](registry/registry-45-news-broadcast.md) |
| `registry-46-street-match` | Street Match | 4–10 | Required | — | [registry-46-street-match.md](registry/registry-46-street-match.md) |
| `registry-47-dream-pitch` | Dream Pitch | 3–10 | Required | — | [registry-47-dream-pitch.md](registry/registry-47-dream-pitch.md) |

## Backlog / Unimplemented Ideas (15)

Early design concepts without a server plugin yet:

- [Photo Shape Match](registry/registry-01-photo-shape.md)
- [Balance Game (Tilt Person)](registry/registry-02-balance-game.md)
- [Skateboard Balance](registry/registry-05-skateboard-balance.md)
- [Ball Rolling Follow Path](registry/registry-08-ball-rolling.md)
- [Tilt Replication Replay](registry/registry-09-tilt-replication.md)
- [Dice Roll Best-of-3](registry/registry-12-dice-roll.md)
- [Last To Get Instructions (Confusion Game)](registry/registry-13-last-to-get-instructions.md)
- [High Drop Basketball](registry/registry-15-basketball-drop.md)
- [Tie a Shoelace](registry/registry-16-tie-shoelace.md)
- [Slap-and-Run](registry/registry-18-slap-run.md)
- [Phone Notes Song Match](registry/registry-21-phone-notes-song.md)
- [Dad Joke Word Mess-Up](registry/registry-23-dad-joke-mess-up.md)
- [Meme Silly Poses](registry/registry-24-meme-silly-poses.md)
- [Stack 'Em](registry/registry-34-stack-em.md)
- [Balance](registry/registry-36-balance.md) *(one-line concept stub)*

