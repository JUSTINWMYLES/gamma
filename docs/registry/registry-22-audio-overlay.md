## Title

Audio Overlay

## ID

registry-26-audio-overlay

> This file keeps its old `registry-22` name; the game, its plugin folder,
> GameMeta and instructions are all `registry-26-audio-overlay`
> (see `docs/docs-vs-implementation-diff.md` §3.2).

## One-line Summary

Dub a looping clip in secret, watch every dub on the TV, and vote for the funniest.

## Long Description

One random player picks a category (evil laughs, animals, vehicles, yells,
dance, sports, or anything goes). Everyone picks a clip for it: a GIF from
Klipy, or one of the built-in stock clips. In the default **randomized** mode
the picks are shuffled so everyone dubs someone else's pick; in
**record own** you dub your own.

Then the recording turns run one player at a time. The dubber's phone opens
the mic during a 5 s "you're up next" (pre-warm) and tells them to step away
and record in secret, while every other phone and the TV say "Cover your
ears!". The dubber holds the record button to talk and lets go to stop; the
clip restarts from its first frame the moment recording starts. They can play
a take back over the clip, re-record, and send their favourite before the turn
ends. This is the design's "align the laugh to the GIF": the TV restarts the
clip from its first frame together with the audio, so a laugh timed to the
villain's grin lands on the grin.

The TV then plays every dub as a show: "Dub #3 of 6", a 3 · 2 · 1 · DUB!
lead-in, an ON AIR light and a live level meter. Dubs are anonymous (numbered
in a seeded shuffle) until results. During the vote the TV replays all the
dubs back to back as a numbered reel; players vote on their phones by number
(not for their own). Results reveal the names, crown the winner and play the
winning dub once more.

## Target Platforms

- Phones (controllers, recording) plus a required TV / shared display (all
  audio plays there).

## Core Mechanics

- Category pick, clip pick (Klipy GIF search or built-in stock clips), secret
  hold-to-record dubbing over a clip that restarts on press, TV playback,
  anonymous voting.
- Not built: reverb / pitch effects (dropped: the timing joke is the game).

## Player Interactions

- Phone: pick a category (chooser only), search and pick a clip (change it
  until picking closes), hold to record / let go, play back, re-record, send,
  vote by tapping a numbered dub.
- Feedback: haptics on turn start, take start, vote; live mic level meter; a
  take-length bar; "Cover your ears!" card on everyone else's phone.

## Required Inputs / Sensors

- `microphone` (lobby consent; players without it watch), `touch`.
- A TV / display (`requiresTV`).

## Outputs / Network

- `submit_recording { audioBase64, durationSecs, mimeType }`; takes are at
  most 10 s and ≤ 2.8 M base64 characters. With the object store enabled they
  are offloaded and the TV fetches `/api/audio-overlay/clips/:id`.
- Only the TV receives audio; phones get the clip and the entry number.

## Clip sources

- **Klipy** when `KLIPY_API_KEY` is set: the category's search seeds the
  pool and players can search.
- **Stock clips** otherwise, and whenever a search comes back empty or fails:
  18 short, silent, looping cartoon scenes drawn in SVG (3 per category),
  catalogued on the server (`stockClips.ts`, ids `stock:<slug>`) and drawn by
  `client/app/src/games/shared/stockClips/`. A stock search matches keywords.
  The round never skips for lack of GIFs.

## UI Flow / Timing

1. Category — 30 s (auto-pick if the chooser idles), 3 s reveal.
2. Clip pick — up to 120 s; ends when every mic-ready player has picked;
   idle players get a random clip from the category.
3. Recording — per dubber: 5 s prepare + the lobby time limit (default 40 s,
   clamped 20–90 s; the turn ends early on send) + 2.5 s break.
4. Playback — per dub: 4.5 s intro (3 · 2 · 1 · DUB! over the last 3 s) + the
   dub (≤ 10 s) + 3.5 s.
5. Vote — the replay reel plus 10 s to decide, between 30 s and 150 s; ends
   early when everyone has voted. Only with 2+ dubs.
6. Results — 12 s. One round per game.

## Scoring

- 25 points for a dub, 50 per vote received, 100 bonus to everyone tied on
  top.

## Failure Modes & Recovery

- Fewer than 2 mic-ready players → the round is skipped with a reason.
- Klipy missing / down / empty search → stock clips.
- A quick tap (< 0.4 s) records nothing ("Too quick!"); a release while the
  mic is still opening records nothing.
- Rejected take (too big, undecodable) → the dubber can record again.
- Browser blocks TV autoplay → "Click anywhere to turn the sound on"; the dub
  replays after the click.
- A refreshed phone or late TV gets the current phase again; re-sent
  countdowns carry the server-measured `elapsedMs` (no clock comparison).
- A dropped dubber's turn is skipped; votes for a dropped entry are void.

## Test Cases / Acceptance Criteria

- A full round plays with no `KLIPY_API_KEY` (server test "plays a whole
  round on stock clips").
- The TV restarts the clip from its first frame when the dub's audio starts.
- Every other phone shows "Cover your ears!" during a take.
- Playback and voting never show the dubber's name; votes are by number.
