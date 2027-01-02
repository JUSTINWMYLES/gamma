## Title

Sound Replication

## ID

registry-06-sound-replication

## One-line Summary

Players hear a short sound, then take turns copying it into their phone; each take is scored on how its loudness rises and falls compared with the real sound.

## Long Description

Each round has one target sound from a small built-in library (a hand clap, a shouted "Hey!", a whoosh, a whip crack), getting trickier across rounds. The TV plays it 2–3 times while drawing its real waveform with a playhead; with no TV the phones play it. Players with the microphone on then take turns. The current player gets a "Your turn" screen (with "Hear it again"), a real 3-2-1-GO, and a recording window with a live level meter. Their level is relayed live to the TV and the other phones. They can listen back to their take and Submit it, or Retry once.

While recording, the phone measures two things per 40 ms frame (25 values per second), read from a Web Audio analyser on the mic:

- the **loudness envelope**: the frame's RMS
- the **brightness**: the frame's spectral centroid, placed on a log scale from 100 Hz (0) to 8 kHz (1). A clap or a hiss is bright, a shouted vowel is darker, and a whoosh is darker still.

It sends both with the audio. The server sanity-checks them and compares them with the target clip's real envelope and brightness, which were measured once from the sound file with the same code and are stored with the game. The comparison finds the take's best-matching moment, allows the take to be a little faster or slower, and scores:

- **shape**: how closely the rise and fall match
- **timbre**: how close the brightness is, frame by frame
- **timing**: about the same speed
- **clean**: no extra sound around the imitation

A take whose average brightness is far from the target's is scaled down (to at most 30), so a clap can't pass for a shout however well its loudness lines up. Silence, a steady hum, random noise or talking score low; a take that sounds like the target scores high. The length of the recording itself doesn't matter. The audio is only used for playback: the player listens back on their phone, and the TV plays each take during its reveal.

The results are revealed one player at a time, worst to best. The TV draws the target's loudness and the take's on the same frames, plays the take, then counts the % up. The best match gets confetti and +200. A capped round leaderboard follows.

Not implemented from the original design: a category pick by a random player, and a large curated library. Pitch is not compared (see Limitations).

## Target Platforms

- Primary: mobile with microphone; TV optional (plays the target and the takes, shows the reveal; when connected, phones collapse passive listening/reveal views)

## Core Mechanics

- One target per round (seeded): round 1 is an easy one (clap or "Hey!"), round 2 the whoosh, round 3 the whip crack, round 4 the other easy one. The practice round uses a different easy sound than round 1.
- Target plays 3 times when ≤ 1 s, otherwise 2 times, 0.75 s apart.
- Recording window per target: `clamp(duration × 1.6 + 2.5 s, 3.5 s, 6 s)`. Review window: 15 s (one shared deadline for record + review; scaled `1.5×` by `relaxedTimers`). 1 retry.
- Scoring (server, `envelopeScore.ts`), for every offset × stretch (0.67–1.5); the best candidate wins:
  - loudness in dB relative to the take's own peak over a 30 dB range, noise-gated
  - shape = √(Pearson × Ruzicka), calibrated
  - timbre = weighted mean of exp(−(Δbrightness / 0.08)²) over the frames where both sounds are within 20 dB of their peaks
  - timing is 1 within ±15 % and falls to 0.5 at 1.5×
  - clean = penalty for loud frames outside the matched sound
  - brightness factor: the take's average brightness (over the frames lined up with the target's loud ones) vs the whole target's. ×1 within ±0.055 (about ⅓ octave); falls linearly to ×0.3 at ±0.11 and beyond. It scales rather than clamps, so two wrong-sounding takes still rank by how well they match otherwise.
  - score = 100 × factor × (0.65 × shape + 0.35 × timbre) × timing × clean^0.8
  - no brightness sent (older client): timbre counts as 0.3 and no brightness factor, so the best possible score is about 76
  - hints, in order: extra_noise; too_bright / too_dark when the colour is clearly off; too_slow / too_fast; shape
- Target brightness: measured from each clip with the phone's offline code (`brightnessFromSamples`), set to 0 where the clip is more than 30 dB below its peak (`targets.ts` explains how to re-measure).
  - clap ≈ 0.64–0.69, "Hey!" ≈ 0.47–0.59, whoosh ≈ 0.26–0.36
  - whip: a darker swish (0.17–0.46), then a bright crack (≈ 0.73)
- Points: similarity × 10, +50 for an audible take (not silent or flat), +200 to the best match (ties share).

## Player Interactions

- Listening: the target's waveform, label and hint; "Hear it on my phone"; the turn order and your place in it
- Your turn: "Hear it again" → 3-2-1 → GO (haptic) → recording with a live meter (ring + level trace), a "Louder!" hint when the mic hears almost nothing, and Done
- Review: your take's loudness drawn, "Play my take", silent/flat/quiet warnings, a deadline bar, Submit / Retry
- Mic failure: "Couldn't open the microphone" with a Retry that asks for the mic from the tap
- Others' turns: the recorder's live level, "is listening back…", "Take submitted!", "Up next"
- After submitting: "Submitted!" until the next turn starts
- Results: target vs take chart, % count-up, verdict and a plain-words hint ("Right shape, a bit too slow", "Extra sound around it cost points", "Sounded sharper or hissier than the target — go deeper")

## Required Inputs / Sensors

- `microphone`, `touch`; speaker for playback (TV or phone)

## Outputs / Network

Server → clients (all broadcast unless noted):

- `sound_target_play {round, practice, target:{id,label,hint,file,durationMs,waveform}, plays, gapMs, leadInMs, durationMs, turnOrder, sittingOut}` (no scoring data is sent)
- `sound_turn_start {playerId, playerName, turnIndex, totalTurns, nextPlayerId, nextPlayerName}`
- `sound_prepare {durationMs}` and `sound_countdown {durationMs}` (turn player), `sound_recording_countdown {playerId, playerName, durationMs}`
- `sound_record_start {durationMs, maxRetries, retriesUsed, reviewDurationMs, endsAt, remainingMs}` (turn player; also re-sent on retry and on a mid-turn refresh)
- `sound_recording_active {playerId, playerName, durationMs, reviewDurationMs}`
- `sound_level {playerId, v}` (0–15, relayed from the recorder at ≤ ~14 /s)
- `sound_player_reviewing {playerId, playerName, remainingMs}`, `sound_player_retry {playerId, playerName, retriesUsed, durationMs}`
- `sound_submit_confirmed {}` / `sound_submit_rejected {reason}` (turn player), `sound_player_submitted {playerId, playerName}`
- `sound_turn_complete {playerId, playerName, turnIndex, submitted, skipped, nextPlayerId, nextPlayerName}` (`skipped` = offline when their turn came)
- `sound_scoring {}`
- `sound_result_reveal {playerId, playerName, similarityScore, points, rank, totalPlayers, hasAudio, revealIndex, isLast, revealMs, playToMs, countUpAtMs, targetLabel, targetCurve, takeCurve, matchStartSec, matchEndSec, hint, shape, timing, clean, timbre}` (`shape`, `timing`, `clean` and `timbre` are 0–100; `timbre` is −1 when the take had no brightness)
- `sound_reveal_audio {playerId, revealIndex, mimeType, audioBase64}` (view screens only, when a TV is connected)
- `sound_round_leaderboard {round, results}`, `round_skipped {reason}`
- `sound_round_sync` (snapshot for a refreshed phone or a display that joins mid-round)

Phone → server (`game_input`):

- `submit_recording {envelope:number[], brightness?:number[], durationSecs, audioBase64?, mimeType?}`
  - `envelope`: ≥ 8 values in [0, 1] at 25/s, with a length that matches `durationSecs` within 0.5 s
  - `brightness`: optional, one value in [0, 1] per envelope frame (same length), 0 = too quiet to measure. Anything else is rejected ("Invalid sound data" / "Sound data doesn't match the recording length"). If it is missing, the take is scored with a low timbre credit.
  - the audio is optional, ≥ 256 bytes and ≤ 500 KB base64
- `retry_recording`, `recording_stopped`, `level {v}`

## UI Flow

1. Target: the TV plays the clip 2–3 times with its waveform and a playhead; phones show the label, the hint and the turn order
2. For each mic-ready player in a seeded order: prepare (3 s) → 3-2-1 (3 s) → record → review → submit / retry / timeout → 1.5 s
3. Scoring pause (2 s)
4. Reveals, worst to best: 5–8.5 s each (longer when the TV plays the take)
5. Round leaderboard (6 s, at most 6 rows on the TV, plus "+N more")

## State Machine

Server `stage` (exposed in `sound_round_sync`):

`idle → target → (prepare → countdown → recording → turn_complete)* → scoring → reveal* → leaderboard`, or `skipped` when no player has the mic on.

## Data Structures

- `SoundTarget {id, label, hint, file, tier, durationMs, envelope (25 Hz RMS, peak 1), brightness (25 Hz, 0–1, same length), waveform (64 display peaks)}` (`targets.ts`)
- `PlayerAttempt {playerId, playerName, envelope, brightness (or null), durationSecs, audioBase64, mimeType, match, similarityScore, retriesUsed}`

## Assets

- `audio/disco_clap.wav`, `audio/men_shouting_hey.wav`, `audio/whoosh.flac`, `audio/whip_crack.wav` (CC0 / CC BY, see `audio/ATTRIBUTION.txt`). Their envelopes, brightness contours and waveforms are baked into `targets.ts`. If a clip changes, re-measure it (the tests re-measure the WAV clips and fail on drift).
- The native app bundle must include all four (`MOBILE_ONLY_AUDIO` in `client/app/vite.config.ts`).

## Performance & Constraints

- The envelope and the brightness are at most 6.5 s × 25 = 163 numbers each; the audio (≤ 500 KB) is only for playback.
- Brightness costs the phone one analyser FFT read (1024 points) every 20 ms while recording.
- Scoring is a brute-force search (every offset × 9 stretches) over ≤ 163 frames: a few milliseconds per take at most.

## Failure Modes & Recovery

- Quiet room or a far-away mic: the take is scored relative to its own peak, so level doesn't matter. The phone warns when it hears almost nothing ("Louder!", "a bit quiet").
- Silence, a steady tone or noise: rejected as "silent"/"flat" by the scorer (0, or close to it, and no participation points).
- Web Audio blocked or unavailable: the phone measures the envelope and the brightness by decoding the recorded clip instead, with the same maths (a 1024-point Blackman FFT, like the analyser).
- Mic can't open: retry from a tap; otherwise the turn times out.
- Autoplay blocked on the TV: a banner asks for a click/key and the clip replays; phones can always tap "Hear it on my phone".
- A player offline or dropped when their turn comes is skipped and shown as skipped; a refresh mid-turn resumes the turn.
- A take submitted before its player's slot is dropped is still revealed and scored; the points are kept for them if they come back.

## Limitations

- Timbre is reduced to one number per frame (brightness). Pitch, noisiness and vowel colour are not compared, so two different sounds of the same shape and brightness still match.
- The brightness thresholds are tuned on synthetic takes and the clips themselves, not yet on real phone recordings. A real imitation that is off by more than about ⅓ octave in brightness starts losing points; for example, a "shhh" for the dark whoosh, or a palm clap against the drum-machine clap. Phone noise suppression and echo cancellation may also change noisy sounds. The constants (`TIMBRE_SIGMA`, `TIMBRE_CAP_FROM/TO/MIN`) are at the top of `envelopeScore.ts`.
- Older clients that send no brightness score at most about 76.
- A scripted client could send a made-up envelope. Clients are never sent the target's scoring envelope, only a 64-bar display waveform.

## Test Cases / Acceptance Criteria

- Silence, a steady tone, random noise and talking score low, whatever brightness they claim. An imitation (the target's shape and brightness) scores high (≥ 85), also at ±15 % speed (`server/tests/sound-replication.test.ts`, synthetic takes).
- Different sounds are told apart:
  - a clap-shaped, clap-bright take scores ≤ 40 against "Hey!" and the whoosh
  - a shout scores ≤ 40 against the clap
  - a whip take scores ≥ 40 points lower against the whoosh than against the whip
  - the real WAV clips, measured the phone's way, match themselves (≥ 85) and not each other
- Small brightness differences (±0.03) are tolerated; a far-off brightness scales the score to at most 30 and gives a too_bright / too_dark hint.
- A take without brightness is accepted but scored lower; brightness of the wrong length or out of range is rejected.
- Extra sound around an imitation costs points; stopping early or late does not change the score.
- Fake or broken envelopes are rejected: wrong length for the duration, values out of range, too short or too long.
- The phone's binning and silent/flat thresholds match the server, and its brightness maths places pure tones at their own frequency (`soundReplicationEnvelope.ts` parity tests).
