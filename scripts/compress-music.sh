#!/usr/bin/env bash
# scripts/compress-music.sh — re-encode background music to 128 kbps (CLI-30).
#
# The tracks in audio/ originally shipped at 256–320 kbps, ~90 MB of the
# client image and the mobile bundle. Through a TV or phone speaker 128 kbps
# is indistinguishable, so re-encoding cuts the payload by more than half.
# Attribution lives in client/app/src/lib/musicManager.ts and
# audio/ATTRIBUTION.txt, not in the files' ID3 tags.
#
#   scripts/compress-music.sh            # dry run: list what would change
#   scripts/compress-music.sh --apply    # re-encode in place (originals in audio/.orig/)
#
# Needs `file` plus `lame` (preferred) or `ffmpeg`. Set LAME=/path/to/lame to
# use a lame binary that isn't on PATH. Files under 1 MB (sound effects) and
# files already at or below 160 kbps are skipped, so re-running is a no-op.

set -euo pipefail

TARGET_KBPS=128
SKIP_AT_OR_BELOW_KBPS=160
MIN_BYTES=$((1024 * 1024))
AUDIO_DIR="$(cd "$(dirname "$0")/.." && pwd)/audio"
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

LAME_BIN="${LAME:-$(command -v lame || true)}"
FFMPEG_BIN="$(command -v ffmpeg || true)"
command -v file >/dev/null || { echo "error: 'file' is not installed" >&2; exit 1; }
if [[ -z "$LAME_BIN" && -z "$FFMPEG_BIN" ]]; then
  echo "error: install lame or ffmpeg (or set LAME=/path/to/lame)" >&2
  exit 1
fi

encode() { # in out
  if [[ -n "$LAME_BIN" ]]; then
    "$LAME_BIN" --quiet --mp3input --abr "$TARGET_KBPS" -q 2 "$1" "$2"
  else
    "$FFMPEG_BIN" -v error -y -i "$1" -map 0:a -map_metadata 0 \
      -codec:a libmp3lame -b:a "${TARGET_KBPS}k" "$2"
  fi
}

shopt -s nullglob
changed=0
for file in "$AUDIO_DIR"/*.mp3; do
  name="$(basename "$file")"
  bytes=$(wc -c < "$file")
  kbps=$(file -b "$file" | grep -oE '[0-9]+ kbps' | head -1 | cut -d' ' -f1 || true)
  # VBR files report no bitrate in `file` output: leave them alone.
  [[ -z "$kbps" ]] && continue
  (( bytes < MIN_BYTES )) && continue
  (( kbps <= SKIP_AT_OR_BELOW_KBPS )) && continue

  echo "$name: ${kbps} kbps, $((bytes / 1024)) KB → ${TARGET_KBPS} kbps"
  changed=$((changed + 1))
  (( APPLY )) || continue

  mkdir -p "$AUDIO_DIR/.orig"
  [[ -e "$AUDIO_DIR/.orig/$name" ]] || cp "$file" "$AUDIO_DIR/.orig/$name"
  tmp="$(mktemp "${TMPDIR:-/tmp}/gamma-music.XXXXXX.mp3")"
  encode "$file" "$tmp"
  mv "$tmp" "$file"
done

if (( changed == 0 )); then
  echo "Nothing to re-encode."
elif (( ! APPLY )); then
  echo "$changed file(s) would be re-encoded. Re-run with --apply."
else
  echo "Re-encoded $changed file(s); originals are in audio/.orig/ (git-ignored — delete when happy)."
fi
