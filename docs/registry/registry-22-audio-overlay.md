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

**Rounds.** The host picks 1–5 rounds in the lobby (default 1; `maxRounds`
5). Each round is the whole loop above, and each one is fresh:

- A different player chooses the category, until everyone has chosen once;
  then the rotation starts again. The pick is seeded.
- A category played earlier in the game is spent. Phones and the TV show it
  greyed out with "Played", and the server refuses it. "Anything Goes" is
  never spent. The auto-pick only draws from unplayed categories.
- A clip dubbed in an earlier round is never offered again. This covers the
  pool, searches and the auto-assign, for both Klipy GIFs and stock clips.
  Within a round, one clip has one dubber: once someone takes a clip, other
  phones show it "Taken" and the server rejects it (`clip_taken`).
- The 18 stock clips can run short in a big room over 5 rounds. The round
  needs a pool of at least pickers + 2 clips; when the fresh stock clips fall
  below that, the pool is topped up with the clips used longest ago. The
  phone then says a few from earlier rounds are back (`recycled`).
- The practice round counts as a round for categories, clips and choosers,
  but it scores nothing.
- Scores add up. Each round's results show that round's points and the
  running total and rank. After the last of several rounds a final screen
  (10 s) shows the champion, the final scores and every round's winning clip.
  A one-round game ends on its results, as before.

**Time limit.** The lobby's time setting is the recording turn ("Recording
turn" on the lobby stepper). The original design gives each player "60
seconds for their turn entirely". The server clamps it to 20–90 s (default
40 s). The other steps are fixed: they are short, end early when everyone is
done, and make no sense as one shared number.

## Target Platforms

- Phones (controllers, recording) plus a required TV / shared display (all
  audio plays there).

## Core Mechanics

- Category pick, clip pick (Klipy GIF search or built-in stock clips), secret
  hold-to-record dubbing over a clip that restarts on press, TV playback,
  anonymous voting.
- Not built: reverb / pitch effects (dropped: the timing joke is the game).

## Player Interactions

- Phone: pick a category (chooser only; played ones are disabled), search and
  pick a clip (change it until picking closes; "Taken" clips are disabled),
  hold to record / let go, play back, re-record, send, vote by tapping a
  numbered dub.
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
- The server keeps a round's audio in memory until the results are over (the
  peak is the same as during playback), so a TV that (re)joins mid-round gets
  every dub played so far as `dub_audio` before the phase snapshot. It needs
  them for the voting reel and the winner's encore.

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
6. Results — 12 s, then the next round (BaseGame round-end + countdown).
7. Final standings — 10 s, after the last round of a game of 2+ rounds
   (`game_final`).

## Scoring

- 25 points for a dub, 50 per vote received, 100 bonus to everyone tied on
  top. Per round; the game total is the sum (practice scores nothing).
- Final rank is by total, ties share a rank. The champion is everyone on
  rank 1 with more than 0 points. Rows tied on total are listed by rounds won.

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
- A player who drops out (past the reconnect grace, or leaves) before their
  turn has it skipped. A dub they already recorded stays: it is played,
  voted on and scored like everyone else's, votes for it stand, and the
  points reach them when they come back. A vote they cast stands too. They
  leave the voter roster, so the vote ends once everyone still here has
  voted. If they come back mid-round, their dub and total move to the new
  session; they sit out until the next round.
- A TV that reconnects mid-round gets the dubs it missed (`dub_audio`), so
  the voting reel and the encore still have sound.
- A refreshed phone keeps its game total, its place in the chooser rotation
  and its round wins (they move to the new session id).
- Two phones tap the same clip at once: the first gets it, the second gets
  "Someone else just took that clip" and picks again.

## Test Cases / Acceptance Criteria

- A full round plays with no `KLIPY_API_KEY` (server test "plays a whole
  round on stock clips").
- Three rounds on stock clips: three choosers, three categories, nine
  different clips, totals that add up, final standings and history (server
  test "plays three rounds…").
- The TV restarts the clip from its first frame when the dub's audio starts.
- Every other phone shows "Cover your ears!" during a take.
- Playback and voting never show the dubber's name; votes are by number.
