# ADR-010: News Broadcast Speech from a Cloud Engine, Inside the Game Server

**Date:** 2026-12
**Status:** Active (supersedes [ADR-008](008-async-tts-service.md))

## Context

ADR-008 ran speech as a separate stack: a Go TTS API, a Python worker that
ran a local ONNX model (4–6 GiB of memory per worker, minutes to warm up), a
Redis queue and a SeaweedFS bucket for the clips. That was most of the
cluster's footprint, and it served one game.

Goals for production:

- Low cost and a small footprint (a two-node cluster; see [`docs/deployment-architecture.md`](../deployment-architecture.md)).
- Speech that sounds good, with all eight voice presets usable (the local
  model shipped two).
- No new always-on services, and keys never in the app.
- Choose the provider later, by setting, not code.

Options:

1. **Keep ADR-008** with a cloud engine in the worker: still three services
   (API, worker, queue) for a few hundred requests a day.
2. **Cloud engine called from the game server** (chosen): the server already
   handles the job lifecycle; the queue, retries and storage are small enough
   to live there.
3. **The phone or TV calls the provider**: the key would ship in the app, or a
   token service would be needed. Rejected.

## Decision

### Engine

`TTS_ENGINE` picks `azure` (Azure AI Speech, REST + SSML) or `google`
(Google Cloud Text-to-Speech, REST); empty means speech is off and News
Broadcast reads captions only, as before. Keys come from the environment
(`AZURE_SPEECH_KEY` + `AZURE_SPEECH_REGION`, or `GOOGLE_TTS_API_KEY`) and
stay on the server. Free tiers at the time of writing: Azure F0, 0.5 M
characters a month (20 requests a minute); Google, about 1 M a month for
Neural2/WaveNet/Chirp 3 HD voices and 4 M for Standard, with billing enabled.
A full News Broadcast round is at most about 16 × 250 characters.

Each Gamma voice preset maps to one voice per engine in
`server/src/tts/voices.ts`.

### Jobs (`server/src/tts/index.ts`)

The game keeps ADR-008's job model (create, poll status, fetch the clip), so
its buffering and captions fallback are unchanged. In the server:

- A job id is a hash of engine, voice, room and text: a retried or repeated
  request reuses the job, and a stored clip is never paid for twice.
- A job is created when its script is filed. The game promotes jobs as the
  broadcast advances (`next` when the segment before goes on air, `blocker`
  for the one on air) and releases each clip once it has aired. What happens
  to the rest (`background`) depends on where clips can wait:
  - **With a bucket:** made at once (after any room's on-air work), stored
    in the bucket only, and pulled into memory when promoted. Each clip has
    minutes to ride out a slow or failing engine. Memory holds about two
    clips per room. A room that ends early has paid for segments that did
    not air.
  - **Memory only: just in time.** Held, not synthesised, until promoted. A
    room holds at most about two clips (≈ 100–250 KB) instead of all of them
    until round end (up to 16 × ≈ 100 KB). A room that ends early pays only
    for what aired, and requests are spread over the broadcast (≈ 3 a minute
    per room), which matters on rate-limited tiers. The first two segments
    are made while the TV shows "Cueing the reel"; each later one has the
    whole previous segment (≥ 7 s) plus the 20-second "Stand by" hold.
- At most `TTS_MAX_CONCURRENT` (4) requests at once, and an optional
  `TTS_REQUESTS_PER_MINUTE` for rate-limited tiers.
- Retries with backoff that honour Retry-After, inside a 2-minute job
  deadline.
- A rejected key switches the engine off for 5 minutes and fails queued jobs
  at once, so rooms go captions-only instead of waiting. Five outages in a
  row open a 30-second circuit. The key is checked at boot, which costs no
  characters, and the result is logged.
- `TTS_DAILY_CHAR_LIMIT` caps characters per process per UTC day. This is a
  backstop; provider quotas and budget alerts remain the real limit.

### Clips

Clips are kept in the server's memory, in an LRU bounded by bytes
(`TTS_MEMORY_CACHE_MB`, 32; with two clips per room that covers well over
100 News Broadcast rooms per server), and served at `/api/tts/audio/:id` with byte
ranges (Safari needs 206 to play and seek). With two pods (ADR-009) the
presentation payload carries `artifactPath`, the clip's path through the
hosting pod's public address (`/ws/p/<n>/api/tts/audio/<id>`). The server
strips that prefix itself, so the TV always reaches the pod that holds the
clip. No bucket is needed.

An S3-compatible bucket is optional (`TTS_OBJECT_STORE_*`: Cloudflare R2,
SeaweedFS, MinIO). With one, clips are made ahead (above), survive
restarts (voice previews are synthesised once ever), and any pod can serve
any clip. On R2 this costs nothing: a round is about 16 writes and reads,
deleted when it ends. Game clips are
deleted when the room's game ends. Give the bucket a 1-day lifecycle rule on
`<prefix>/rooms/` as the crash backstop.

## Consequences

- The TTS API, worker, Redis queue and the model download are gone. Redis
  stays only for the multi-pod room directory (ADR-009). SeaweedFS is only
  needed if Audio Overlay or the speech bucket uses it in-cluster.
- Speech now depends on a provider's availability and pricing. A failure
  only ever costs a segment's audio; it never stalls a round.
- Text players write is sent to the chosen provider, and the privacy policy
  must say so. Clips are deleted when the game ends.
- The job queue and limits are per process. With two pods, the per-minute
  and daily limits apply to each pod.
