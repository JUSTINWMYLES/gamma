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

## File format and placement

### Format

- Use **OGG Vorbis** (`.ogg`) for in-game looping music and longer ambient clips — best cross-browser compression.
- Use **MP3** (`.mp3`) as a fallback alongside OGG for maximum browser compatibility.
- Use **WAV** only during development; convert before committing.

### Recommended encoding settings

| Use case | Format | Bitrate |
|----------|--------|---------|
| UI sound effects | OGG | 64–96 kbps |
| Ambient loops | OGG | 96–128 kbps |
| Music | OGG + MP3 | 128 kbps |

### Where audio lives and how it ships

DOC-05: there is no `client/shared/audio/` tree. Game audio is a single flat
directory at the **repo root**, `audio/` (e.g. `audio/whip_crack.wav`). The
`extraStaticDir` plugin in `client/app/vite.config.ts` serves it at the site
root in dev and copies it into `client/app/dist/` on build, so a file is
referenced by its bare name from the root:

```ts
const sfx = new Audio("/whip_crack.wav");   // audio/whip_crack.wav
```

(not `/audio/whip_crack.wav`, and not a Vite `import` — the files are not in
the module graph).

**Builds only copy allowlisted files.** Adding a file to `audio/` is not
enough — it plays in `npm run dev` but 404s in every production build until
you also:

1. add the filename to `REFERENCED_AUDIO` in `client/app/vite.config.ts`
   (web/TV build), and
2. if it plays on a **phone** (player-side component), also add it to
   `MOBILE_ONLY_AUDIO` — the native app build (`VITE_MOBILE_BUILD=1`) ships
   only that set to keep the binary small. Viewer-only music/SFX stay out of it.

Background music tracks additionally need an entry in `TRACK_CONFIG` in
`client/app/src/lib/musicManager.ts`.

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
- **Preload on game load.** Fetch audio assets in `onLoad()` (or a Svelte `onMount`) so there is no stutter on first play during a round.
- **Mobile autoplay policy.** Browsers block audio playback until the user has interacted with the page. On the phone client, trigger audio only from within a user-gesture handler (e.g. `on:pointerdown`), not from a Colyseus state change listener.
- **Keep effects short.** UI hits should be under 500 ms; catchable effects under 1 s. Long effects can pile up if retriggered rapidly.
