# Audio Assets Guide

This guide lists free, license-compatible audio sources and practical tools for generating game audio for Gamma.

---

## Licensing requirements

All audio used in Gamma must be usable without royalties in a commercial product. The following licences are acceptable:

| Licence | Notes |
|---------|-------|
| CC0 / Public Domain | No attribution required — preferred |
| CC BY 4.0 | Attribution required in `ATTRIBUTIONS.md` (+ `audio/ATTRIBUTION.txt`) |
| CC BY-SA 4.0 | Attribution + derivatives must share-alike |

**Not acceptable:** CC NC (non-commercial), CC ND (no derivatives), standard Copyright without explicit grant.

When in doubt, check the licence on the specific asset page, not just the library homepage — sites like Freesound mix licences freely.

---

## Sources

### Sound effects

| Source | URL | Highlights |
|--------|-----|------------|
| Freesound | https://freesound.org | Huge CC0/BY library; filter by licence in search |
| Kenney Game Assets | https://kenney.nl/assets?q=audio | Entirely CC0; UI hits, footsteps, ambient loops |
| OpenGameArt | https://opengameart.org | Varied CC licences; filter to CC0 in sidebar |
| Sonniss GDC Bundle | https://sonniss.com/gameaudiogdc | Annual ~10 GB royalty-free drop; check each year's terms |
| ZapSplat | https://www.zapsplat.com | Free tier is royalty-free with attribution |

### Music / loops

| Source | URL | Highlights |
|--------|-----|------------|
| Incompetech (Kevin MacLeod) | https://incompetech.com | CC BY; large catalogue of genres and tempos |
| Pixabay Music | https://pixabay.com/music | CC0; growing library of loops |
| ccMixter | https://ccmixter.org | CC BY/SA remixes and originals |
| Free Music Archive | https://freemusicarchive.org | Filter to CC licences |

---

## Generation tools

For custom one-off effects (UI clicks, beeps, buzzes) that do not need to be recorded:

### sfxr / jsfxr

Web-based retro sound generator. Ideal for arcade-style hits, jumps, catches, and alerts.

- Online tool: https://sfxr.me (or https://www.bfxr.net for more controls)
- Exports `.wav` directly in the browser — no install needed.
- Good for: detection ping, caught flash, round-start beep, menu select.

### rFXGen

Desktop tool based on the same wave synthesis as sfxr but with a parameter editor.

- Download: https://raylibtech.itch.io/rfxgen
- Exports `.wav` or `.ogg`.

### ChipTone

Browser-based 8-bit sound designer with more waveform control than sfxr.

- Online tool: https://sfbgames.itch.io/chiptone

### ElevenLabs / Eleven Sound Effects (AI)

For quickly generating non-retro sound effects from a text prompt. Free tier available.

- https://elevenlabs.io/sound-effects
- Use for: ambient tension loops, footstep variants, ambient crowd noise.
- Outputs are royalty-free for projects using the ElevenLabs API or web tool.

---

## Synthesized Web Audio SFX (preferred for gameplay effects)

Before adding a static audio file, prefer synthesizing short gameplay SFX in code using `client/app/src/games/shared/webAudioFx.ts`:

- `createFxEngine(storageKey)` manages a shared `AudioContext`, deterministic LCG noise buffers (never `Math.random()`), `tone(...)`, `noiseBurst(...)`, gesture unlock (`installUnlock()` / `unlock()` via `resumeAudioContext`), and persisted per-game mute state (`localStorage["gamma.<game>.sound"]`).
- All 22 games ship a `<slug>Fx.ts` module in `client/app/src/games/shared/` built on `createFxEngine`.
- Viewer (TV) game components mount `client/app/src/games/shared/TvSoundToggle.svelte` as a local-only corner mute button (never calls `room.send()`).
- Synthesized SFX add zero binary weight and work automatically in web and mobile builds without editing `REFERENCED_AUDIO` or `MOBILE_ONLY_AUDIO`.

---

## File format and placement (static assets)

### Format

- **Music tracks:** `.mp3` (128 kbps) — supported across every desktop and mobile browser including iOS Safari (all 15 shipped tracks in `audio/` are `.mp3`).
- **Short static SFX:** `.mp3`, `.wav`, or `.flac` depending on size and fidelity (shipped static SFX are `cash_register.mp3`, `whip_crack.wav`, `disco_clap.wav`, `men_shouting_hey.wav`, and `whoosh.flac`). Keep files small, especially anything shipped in `MOBILE_ONLY_AUDIO`.

### Where audio lives and how it ships

Game audio is a single flat directory at the **repo root**, `audio/` (e.g. `audio/whip_crack.wav`). The `extraStaticDir` plugin in `client/app/vite.config.ts` serves it at the site root in dev and copies allowlisted files into `client/app/dist/` on build, so a file is referenced by its bare name from the root:

```ts
const sfx = new Audio("/whip_crack.wav");   // audio/whip_crack.wav
```

(not `/audio/whip_crack.wav`, and not a Vite `import` — the files are not in the module graph).

**Builds only copy allowlisted files.** Adding a file to `audio/` is not enough — it plays in `npm run dev` but 404s in every production build until you also:

1. add the filename to `REFERENCED_AUDIO` in `client/app/vite.config.ts` (web/TV build — currently 15 MP3 tracks, 5 SFX, and `ATTRIBUTION.txt`), and
2. if it plays on a **phone** (player-side component), also add it to `MOBILE_ONLY_AUDIO` (currently 4 SFX: `whip_crack.wav`, `whoosh.flac`, `disco_clap.wav`, `men_shouting_hey.wav`) — the native app build (`VITE_MOBILE_BUILD=1`) ships only that set to keep the binary small. Viewer-only music/SFX stay out of it.

### Background music (`musicManager.ts`)

Background music is **viewer-only (TV)**. To wire a track:

1. Add the track metadata to `TRACK_CONFIG` in `client/app/src/lib/musicManager.ts`.
2. Set `musicTrack` on the game's `GameMeta` entry in `client/shared/types.ts` (plays across `instructions`, `countdown`, and `in_round`).
3. Games that silence or switch music for specific sub-phases (e.g. Audio Overlay during recording, News Broadcast during airing, Western Standoff during duels) dispatch `musictrackchange` (`viewerTrackOverride`).

### Dynamic server audio (non-static)

- **News Broadcast speech (ADR-010):** synthesized in-process by `server/src/tts/` and served from `/api/tts/audio/:jobId`.
- **Audio Overlay voice clips:** recorded via `lib/recorder.ts` (`audio/webm` or iOS `audio/mp4`) and served inline or via `/api/audio-overlay/clips/:clipId` when S3/SeaweedFS/R2 storage is configured.

---

## Attribution

If you use CC BY assets, add an entry to `ATTRIBUTIONS.md` at the repo root following the existing format:

```
- "Sound Name" — Author Name
  - Source: https://link-to-asset
  - License: CC BY 4.0
  - License URL: https://creativecommons.org/licenses/by/4.0/
  - Used in: <component or game context>
  - Changes: none
```

Also add a matching entry to `audio/ATTRIBUTION.txt`.

CC0 assets do not require attribution but crediting them is appreciated.

---

## Practical tips

- **Normalise levels.** All sound effects should peak at –3 dBFS so nothing clips or sounds quiet relative to others. Use Audacity (free) or `ffmpeg -af loudnorm` to normalise.
- **Loop music cleanly.** For tension loops, trim the file to a bar boundary. Audacity's "Find Zero Crossings" helps eliminate pops.
- **Preload on mount.** Preload static `Audio` elements in a Svelte `onMount` (client-side) so there is no stutter on first play during a round.
- **Mobile autoplay policy.** Browsers block audio until the first user gesture. Unlock your `AudioContext` on the first pointer/key gesture (`installUnlock()` in `webAudioFx.ts` / `resumeAudioContext()` in `lib/mediaResume.ts`) so subsequent state- or message-driven SFX can play cleanly on both phones and TVs.
- **Keep effects short.** UI hits should be under 500 ms; catchable effects under 1 s. Long effects can pile up if retriggered rapidly.
