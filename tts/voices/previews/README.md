# Curated voice preview clips

Optional. News Broadcast's phone voice picker has a speaker button per voice.
When a voice's manifest entry has a `previewPath` (for example
`previews/anchor_classic_a.mp3`) and that file exists here, the TTS API serves
it at `GET /tts/voices/<voice-id>/preview` and the game plays it as the
preview, with no synthesis. The voice list reports it as
`"previewAvailable": true`.

Without a clip (the case today), the game server synthesises a fixed line,
"Good evening, I'm your anchor. Here's tonight's top story.", through the
normal job flow the first time someone previews the voice, and keeps the result
in memory for the rest of its lifetime.

Clip rules:

- One short line in the voice, about 3 to 6 seconds.
- MP3 preferred (`.wav`, `.ogg`, `.m4a` and `.webm` are served with the matching type).
- At most 512 KiB; larger files are ignored (the game synthesises instead).
- The path must stay inside `tts/voices/`.

The API image copies `tts/voices` to `/app/voices`, so a new clip ships with the
next `tts-api` image build; the API notices manifest changes without a restart.
