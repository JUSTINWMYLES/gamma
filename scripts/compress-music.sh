#!/usr/bin/env bash
# scripts/compress-music.sh — re-encode background music for release (CLI-30).
#
# The tracks in audio/ ship at 256–320 kbps (~90 MB of the client image and
# the mobile bundle). Played through a TV or phone speaker, 128 kbps VBR is
# indistinguishable, so this cuts the payload by roughly 60 %.
#
# Lossy and one-way, so it is NOT run by the build: run it deliberately,
# listen to the result, then commit.
#
#   scripts/compress-music.sh            # dry run: list what would change
#   scripts/compress-music.sh --apply    # re-encode in place (originals in audio/.orig/)
#
# Requires ffmpeg and ffprobe. Short SFX (< 20 s) and anything already
# at or below the target bitrate are skipped.

set -euo pipefail

TARGET_KBPS=128
MIN_DURATION_SECS=20
AUDIO_DIR="$(cd "$(dirname "$0")/.." && pwd)/audio"
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

for tool in ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "error: $tool is not installed" >&2; exit 1; }
done

shopt -s nullglob
changed=0
for file in "$AUDIO_DIR"/*.mp3; do
  name="$(basename "$file")"
  bitrate="$(ffprobe -v error -select_streams a:0 -show_entries stream=bit_rate -of csv=p=0 "$file" || echo 0)"
  duration="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$file" || echo 0)"
  kbps=$(( ${bitrate%.*} / 1000 ))
  secs=${duration%.*}

  if (( secs < MIN_DURATION_SECS )) || (( kbps <= TARGET_KBPS + 16 )); then
    continue
  fi

  echo "$name: ${kbps} kbps, ${secs}s → ${TARGET_KBPS} kbps"
  changed=$((changed + 1))
  (( APPLY )) || continue

  mkdir -p "$AUDIO_DIR/.orig"
  cp -n "$file" "$AUDIO_DIR/.orig/$name"
  tmp="$(mktemp "${TMPDIR:-/tmp}/gamma-music.XXXXXX.mp3")"
  # -map_metadata 0 keeps the ID3 tags (artist/licence) the attribution banner relies on.
  ffmpeg -v error -y -i "$file" -map 0:a -map_metadata 0 -codec:a libmp3lame -b:a "${TARGET_KBPS}k" "$tmp"
  mv "$tmp" "$file"
done

if (( changed == 0 )); then
  echo "Nothing to re-encode."
elif (( ! APPLY )); then
  echo "$changed file(s) would be re-encoded. Re-run with --apply."
else
  echo "Re-encoded $changed file(s); originals are in audio/.orig/ (git-ignored — delete when happy)."
fi
