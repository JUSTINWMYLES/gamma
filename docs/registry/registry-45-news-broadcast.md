## Title

News Broadcast

## ID

registry-45-news-broadcast

## One-line Summary

Players write absurd headlines, inherit someone else's story, build a fake news segment (script, visual, station logo, and an anchor voice when TTS is running), then watch the TV air each segment from the anchor desk while the room votes for the best broadcast.

## Long Description

News Broadcast is a single-round creative party game built around the comedy of serious TV framing applied to ridiculous content. Each player writes an original news headline. The server then redistributes headlines in a derangement so no one receives their own. Each player then produces a segment for the headline they were given, in three timed stages: the anchor script (plus a voice, when the text-to-speech service is running), a visual (a GIF from search or one of the studio's built-in animated stock clips), and a station logo. Once every segment is filed, the game enters a short buffering phase while any text-to-speech audio finishes. The TV then airs each segment as a newsroom: a "BREAKING NEWS" sting, then the anchor desk with the producer's own player sticker as the anchor, their logo on the desk and as the corner bug, the visual in the over-the-shoulder monitor, and a lower third with the headline. The anchor reads the headline, a beat, then the script: the generated voice when there is audio, otherwise captions typed out word by word at a reading pace. After every segment airs, the room votes for the funniest package. The game is presentation-first: the shared TV display is required for the core payoff.

Nothing a player types is thrown away: the phone sends drafts as the player works, and at each deadline the server files the latest draft. Only a part a player left completely empty gets a newsroom stand-in (a headline from the wire, a stand-in script, the "Technical Difficulties" stock frame, a plain logo), and both the phone and the TV say so.

## Target Platforms

- Primary: mobile iOS/Android (phone controller)
- Secondary: web / TV display (shared viewer)

## Core Mechanics

- Headline submission; at the deadline the typed draft is filed, or a headline from the newsroom wire when nothing was typed
- Server-side derangement redistribution (no player receives their own headline)
- Segment production in three stages: script (+ voice), visual, logo; drafts filed at each deadline
- Visuals: GIF search (Klipy, when `KLIPY_API_KEY` is set) plus the built-in animated stock clips (always available; the only source without a key) and the "Technical Difficulties" stock frame (always selectable)
- Optional TTS (ADR-010): a job per segment (headline + script), created as soon as the script is filed and read by the cloud engine `TTS_ENGINE` names (Azure or Google, called from the game server); without one every segment airs in captions-only mode
- "Last call": in rooms of 3+, when everyone but one player has turned a creative stage in, the remaining time is cut to 30 s
- Newsroom presentation loop per segment: sting, anchor desk, lower third, read-out
- Peer voting for favorite segment (no self-vote, ties allowed)
- Participation + vote-based scoring

## Player Interactions

- Controls: touch: type text, tap a visual tile, tap a voice (and its speaker button to hear it), draw a logo, tap the sticky submit bar, tap a vote card
- Feedback: stamped "in" tiles on the TV, last-call banner, filed/auto-filed notices, "Your segment is live" with a haptic, vote count-up and confetti for winners
- Audio: when TTS is configured, the synthetic voice reads the headline and the script during the TV presentation. Without it, captions are typed out in time with a reading pace. The voice picker is hidden when TTS is off; with an engine on, all eight presets are available (each maps to an Azure and a Google voice in `server/src/tts/voices.ts`)
- Voice previews (phone only, TTS only): every voice in the picker has a speaker button that plays the line "Good evening, I'm your anchor. Here's tonight's top story." in that voice. The button shows a spinner while the clip loads, equaliser bars while it plays (tap again to stop), and a crossed-out speaker with a quiet "Preview unavailable" line when TTS can't deliver. Clips come from the server's process-wide preview cache (`voicePreviews.ts`):
  - the line is synthesised once through the normal job flow (room id `gamma-voice-previews`, "next" lane, so any room's on-air clip still goes first), awaited and fetched
  - the clip stays in server memory, so a voice is synthesised once per server lifetime and every later preview, in any room, is instant; with a clip bucket (`TTS_OBJECT_STORE_*`) the job's content-hash dedup finds it after a restart too, so a preview is paid for once
  - limits: 2 preview syntheses at once across the server (6 more may queue), a 25 s budget per load, a 15 s cooldown after a voice fails, and 6 requests per player per 30 s (a refresh keeps the count). The phone keeps every clip it receives, so it asks once per voice

## Required Inputs / Sensors

- `touch`

## Outputs / Network

- Phone output: headline input, script editor, voice picker (TTS only), visual grid (stock frame, stock clips, search results), logo editor, voting cards, results
- TV output: control room per creation stage, reassignment shuffle, buffering beacon, newsroom presentation (sting, anchor desk, monitor, lower third, captions, credits ticker), voting grid, results with vote bars and the winner's card
- Server messages (broadcast unless noted; every stage start carries `{durationMs, serverTimestamp}` and is replayed, re-timed, to a refreshed client):
  - `headline_submission_start {totalPlayers}`, `headline_submission_update {submitted, submittedIds, total}`
  - private `headline_submission_confirmed {headline}` / `headline_submission_rejected {reason}`
  - private `headline_assigned {headline}`, then `headline_assignment_reveal {ttsEnabled}`
  - `script_voice_submission_start {voices, ttsEnabled, totalPlayers}`, `script_voice_update {submitted, submittedIds, total}`, private `script_voice_confirmed {accepted, reason?, estimatedSpeechMs, …}`
  - `gif_selection_start {totalPlayers, searchProvider: "klipy"|"stock", stockMedia[], stockFrame}`, `gif_select_update {selected, submittedIds, total}`, private `gif_select_confirmed`, private `media_search_results {query, media[], source: "klipy"|"stock", fallback}`
  - `logo_creation_start {totalPlayers}`, `logo_submit_update {submitted, submittedIds, total}`, private `logo_submit_confirmed`
  - `stage_last_call {stage, durationMs, serverTimestamp}`
  - private `nb_autofiled {part: "headline"|"script"|"visual"|"logo", used: "draft"|"stand_in"}`
  - `broadcast_buffering_start {targetReadyCount}`
  - `presentation_prepare {index, total, upNext {playerId, playerName, assignedHeadline, logoDesign}}`
  - `presentation_start {index, total, entry}`, where `entry` has `playerId, playerName, assignedHeadline, script, spokenText, headlineWordCount, voicePresetId, voiceLabel, selectedMedia, logoDesign, estimatedSpeechMs, artifactJobId, artifactReady, captionsOnly, headlineAuthorId, headlineAuthorName, headlineFromWire, autoFiled[], standIns[]`
  - `presentation_end {index, playerId}`
  - `voting_start {totalVoters, entries[{playerId, playerName, assignedHeadline, selectedMedia, logoDesign}]}`, `vote_count_update {votesIn, totalVoters}`, private `vote_confirmed {targetId}` / `vote_rejected {reason}`
  - `round_result {winner, winners[], scores, entries[] (with the credits above), presentationOrder, totalVotes, participationPoints}`
  - `round_skipped {reason}`; private resync `news_broadcast_sync`
  - private `nb_voice_preview {voicePresetId, status: "ready"|"unavailable"|"rate_limited", audio?, mimeType?, source?: "curated"|"synthesized"}` (`audio` is the clip as base64; only the requesting phone gets it)
- Client input payloads (`game_input`):
  - `{ action: "nb_headline_draft", text }` (debounced), `{ action: "nb_submit_headline", text }`
  - `{ action: "nb_draft_broadcast", script?, voicePresetId?, media?, logoDesign? }` (debounced drafts in the three production stages)
  - `{ action: "nb_submit_script_voice", script, voicePresetId }`
  - `{ action: "nb_preview_voice", voicePresetId }` (script stage only, an available voice, TTS on; displays and players outside the round are ignored)
  - `{ action: "nb_search_media", query }`, `{ action: "nb_select_gif", media }` (a search result, a stock clip `{provider: "gamma_stock", providerAssetId: "stock:<slug>"}`, or the stock frame `{provider: "gamma_builtin", providerAssetId: "news-broadcast-default-frame"}`; the server always airs its own copy)
  - `{ action: "nb_submit_logo", logoDesign }`
  - `{ action: "nb_vote", targetId }`
  - `{ action: "request_round_state" }` (resync)

## TV Requirement

- `requiresTV`: true
- The TV is required because the core payoff is the shared broadcast presentation: the read-out, media playback, anchor avatar and lower third graphics are all designed for a large shared display. Phone-only play would lose the central reveal moment. When connected (`viewScreenConnected`), passive phone phases (buffering, presentation, results) show compact "Eyes on the TV" / "Watch the TV" views.

## Round Configuration

- `defaultRoundCount`: 1
- `minRounds`: 1
- `maxRounds`: 1
- `supportsBracket`: false
- Players: 2 to 12
- No practice round: the lobby's practice toggle is ignored (it would play the ~8-minute creative flow twice)

## Instructions Phase

- `hasInstructionsPhase`: true
- `instructionsDelivery`: `broadcast`. All players and the TV see the same six slides: the game, pitching a headline, the swap, building the segment, the station logo, watching and voting

## UI Flow

Shipped timings (constants in `newsBroadcastLogic.ts`). Every timed stage ends as soon as every connected player has turned in; a "last call" can cut a creative stage to 30 s (rooms of 3+). When the lobby's `relaxedTimers` option is enabled, the headline, script+voice, visual, logo, last-call, and voting timers are multiplied by `1.5×`.

1. Lobby / Join: players enter name and wait for host to start
2. Instructions: TV and phones show the slides; players tap "Got it"
3. Headline submission: players write a headline on their phones (75 s; `1.5×` with `relaxedTimers`)
4. Redistribution reveal: TV shows the shuffle; phones privately reveal the assigned headline (5 s)
5. Script (+ voice): write the anchor script, up to 150 characters; pick a voice when TTS is on (120 s; `1.5×` with `relaxedTimers`)
6. Visual: pick a stock clip, a GIF from search, or the stock frame (120 s; `1.5×` with `relaxedTimers`)
7. Station logo: draw it in the icon editor (135 s; `1.5×` with `relaxedTimers`)
8. Buffering: TV shows "Cueing the reel" while TTS finishes the first clips (instant without TTS; at most 40 s)
9. Presentation loop, per segment: 2 s sting (held up to 20 s more, "Stand by", while that segment's audio finishes), then the read-out (the audio's length, 5 to 20 s; captions-only, the estimated read time clamped to 5 to 14 s), then a 4 s hold
10. Voting: players vote for their favorite segment on phones (`clamp(35, 15 + broadcasts × 4, 70)` s; `1.5×` with `relaxedTimers`)
11. Results: TV shows vote bars, the winner's card, "headline by" credits and points (8 s)
12. Round end, scoreboard, game over

## State Machine

- Room-level states: `lobby` -> `game_loading` -> `instructions` -> `in_round` -> `round_end` -> `scoreboard` -> `game_over`
- In-round stages:
  - `headline_submission`
  - `assignment_reveal`
  - `script_voice_submission`
  - `gif_selection`
  - `logo_creation`
  - `buffering`
  - `presentation`
  - `voting`
  - `results`
- Transitions:
  - `allReady` -> headline_submission
  - `allSubmittedOrTimeout` -> assignment_reveal (unsubmitted headlines filed from drafts / the wire)
  - `revealTimerExpired` -> script_voice_submission
  - `allSubmittedOrTimeout` -> gif_selection (unsubmitted scripts filed from drafts / stand-ins; TTS jobs created in the background)
  - `allSelectedOrTimeout` -> logo_creation (unconfirmed picks filed; nothing picked airs the stock frame)
  - `allSubmittedOrTimeout` -> buffering (unsubmitted logos filed as drawn)
  - `prebufferReadyOrTimeout` -> presentation
  - `allPresentationsComplete` -> voting
  - `allVotedOrTimeout` -> results
  - `resultsTimerExpired` -> round_end

## Data Structures

- Player: `{ id, name, score, isEliminated, iconEmoji, iconText, iconBgColor, iconDesign }`
- Headline submission: `{ playerId, headline, submittedAt, source: "submitted" | "draft" | "wire" }`
- Headline assignment: `headlineAssignments: Map<producerId, authorId>`; surfaced as `headlineAuthorId` / `headlineAuthorName` on air and in results
- Broadcast submission: `{ playerId, playerName, assignedHeadline, script, spokenText, headlineWordCount, voicePresetId, voiceLabel, selectedMedia, logoDesign, estimatedSpeechMs, submittedAt, ttsJobId?, ttsStatus?, audioDurationMs?, autoFiled?: ("script"|"visual"|"logo")[], standIns?: ("script"|"visual"|"logo")[] }`
- Media entry: `{ provider, providerAssetId, label, previewUrl, playbackUrl, fallbackImageUrl, mimeType, width?, height?, durationMs? }`. Stock clips use provider `gamma_stock` and a `stock:<slug>` id from `server/src/games/registry-26-audio-overlay/stockClips.ts`, drawn on the client by `client/app/src/games/shared/stockClips/StockClip.svelte`
- Vote: `votes: Map<voterId, targetPlayerId>`
- Round result: `{ winner, winners, scores, entries, presentationOrder, totalVotes, participationPoints }`

## Assets

- `news-broadcast-default-frame.svg`: the "Technical Difficulties" stock frame (selectable, and the stand-in when no visual was picked or media fails to load)
- The built-in stock clips (SVG scenes shared with Audio Overlay; no image files)
- Voice preview clips: synthesised at runtime and cached (≤ 512 KiB each)
- Phone: `games/player/NewsBroadcast.svelte`; TV: `games/viewer/NewsBroadcastTV.svelte`; shared: `games/shared/newsBroadcast.ts`, `games/shared/NewsBroadcastMedia.svelte`

## Performance & Constraints

- No sensors; standard 60 fps UI target. The phone grid shows small previews (never a dozen mp4s); only the picked stock clip animates
- Headline 12 to 90 characters, at least two words; script capped at 150 characters. The spoken text (headline + script) is trimmed from the end to a 20 s speech budget
- TTS: a cloud engine called from the game server. Jobs are created when scripts are filed and each clip is freed once it has aired, so a room holds at most about two clips (≈ 100–250 KB) in memory. Memory only: just in time, only the segment on air and the next one are synthesised (the rest are held until `_promoteUpcomingJobs` reaches them), so a room that ends early pays only for what aired. With a clip bucket: every clip is made at once and waits in the bucket, and promotion pulls it into memory before it airs, giving each clip minutes to ride out a slow engine. At most 4 requests at once per server (`TTS_MAX_CONCURRENT`), optional per-minute and daily character limits; clips in a 32 MB in-memory LRU per server (optional S3-compatible bucket). A full round is at most about 16 × 250 characters
- Prebuffer waits for the first 2 clips ready (both are synthesised when buffering starts), or 40 s
- Bandwidth: low during creation (text + media URLs); audio fetched on demand from the game server at `/api/tts/audio/:jobId` (byte ranges supported); with per-pod routing the presentation carries `artifactPath`, the clip's path through the pod that holds it (`/ws/p/<n>/api/tts/audio/:jobId`). A voice preview (≈ 4 s of speech, ≈ 60–100 KB as base64) travels once per voice per phone over the room socket

## Failure Modes & Recovery

- Player stops typing or disconnects during a creative stage: their latest draft is filed at the deadline; only a part left empty gets a stand-in, and the phone (`nb_autofiled`) and TV credits ticker say which
- One player holds up a creative stage: "last call" cuts the time left to 30 s (3+ players)
- No `KLIPY_API_KEY`, a Klipy outage or no results: searches answer with matching stock clips, or the whole stock shelf flagged as a fallback; the stage can always be finished
- TTS not configured, or a job fails after retries (throttling and outages are retried with backoff, honouring Retry-After, within 2 minutes): the segment airs captions-only
- A rejected key (or five outages in a row): the engine is switched off for 5 minutes (30 s for outages), queued jobs fail at once and rooms go captions-only instead of waiting; the key is also checked at boot and the result logged
- Daily character limit reached (`TTS_DAILY_CHAR_LIMIT`): captions-only until 00:00 UTC
- TTS down or slow while a player previews a voice: the speaker shows "Preview unavailable" (after the 25 s budget at most, then at once for 15 s); nothing else in the game is affected
- TTS not ready for the next segment: the sting holds ("Stand by") up to 20 s, then captions-only if needed
- Slow engine at the script deadline: the visual stage starts at once; buffering waits for in-flight job creation (bounded by the 40 s buffering cap)
- Media fails to load on air: the stock frame is shown
- Fewer than 2 connected players at round start: `round_skipped`
- Phone or TV refresh: the stage snapshot is replayed with the remaining time, and the phone gets its drafts, picks, flags and vote back (`news_broadcast_sync`)
- Room teardown: the room's jobs and remaining clips are deleted (held jobs never run); aired clips were already freed; finished jobs and memory clips also expire after 2 hours; a bucket needs a 1-day lifecycle rule on `<prefix>/rooms/` as the crash backstop

## AI Integration Guide

- Purpose: read player-authored text aloud with a cloud speech engine (Azure AI Speech or Google Cloud Text-to-Speech, ADR-010); jobs run in priority lanes so reveal-blocking clips are ready first
- The game creates a job and polls its status; `server/src/tts` sends the request and stores the clip:
```ts
createTTSJob({ roomId, roundId, playerId, locale: "en", voicePresetId: "anchor_classic_a",
  text: "Local man discovers he has been paying rent to a raccoon.", priority: "blocker", estimatedSpeechMs: 4200 })
// → { id: "rm-<40 hex>", status: "queued" | "processing" | "ready" | "failed_final" | "unavailable", durationMs?, mimeType? }
```
- Azure gets SSML (voice, `mstts:express-as` style, prosody rate/pitch); Google gets `text:synthesize` JSON (voice name, speakingRate, pitch). Both return MP3; the duration is read from the frame headers

## Test Cases / Acceptance Criteria

- Headline derangement guarantees no player receives their own headline
- Unsubmitted drafts (headline, script + voice, tapped visual, drawn logo) are filed at the deadline; stand-ins only for empty parts, reported with `nb_autofiled`
- Every stock clip and the stock frame can be picked; searches without Klipy answer with stock clips; the server airs its own copy of any pick
- A last call cuts a creative stage to 30 s once all but one of 3+ players are in; a 2-player stage is never cut
- TTS job is created as soon as a script is filed; the spoken text is the headline, a beat, then the script
- The visual stage starts without waiting for TTS job creation
- Prebuffer phase waits for first 2 clips or timeout before starting presentation
- Presentation carries the headline author, captions pacing (`spokenText`, `headlineWordCount`) and a 5 to 14 s captions-only duration
- Voting prevents self-vote and tallies correctly; ties are allowed
- Scoreboard reflects participation points + vote points + winner bonus
- TTS failure degrades to captions-only without crashing presentation
- Room teardown explicitly deletes artifacts
- Voice previews: the first preview of a voice synthesises the fixed line once, later previews come from memory, overlapping requests share one job, at most 2 syntheses run at once, failures answer "unavailable", and each player is rate-limited
- Server tests: `server/tests/news-broadcast*.test.ts` (previews: `news-broadcast-voice-preview.test.ts`); client helpers: `client/app/src/games/shared/newsBroadcast.test.ts`, `newsBroadcastVoicePreview.test.ts`; speech: `server/tests/tts-engines.test.ts`, `server/tests/tts-service.test.ts`

## Implementation Tasks

1. Done: server plugin with headline submission, derangement, production stages, voting and scoring
2. Done: phone UI with drafts, sticky submit bar, visual grid with stock clips, logo editor, voting
3. Done: TV newsroom (sting, anchor desk, monitor, lower third, captions, credits) and control room
4. Done: async TTS job creation, polling and priority lanes (blocker / next / background)
5. Done: prebuffer phase with ready-count wait and timeout
6. Done: voice preview playback, synthesised once at runtime and cached (and found again after a restart when a clip bucket is set)
7. Done: fallbacks for missing headlines, scripts, visuals and logos; TTS and media failures
8. Done: explicit artifact deletion on room teardown and background cleanup loop
