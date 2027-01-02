#!/bin/sh
# Runs at container start (nginx's /docker-entrypoint.d/). Writes the files
# that differ per deployment, from env the operator sets (operator
# internal/controller/client.go).
set -eu

html=/usr/share/nginx/html

: "${GAMMA_SERVER_URL:=}"
: "${GAMMA_TURNSTILE_SITE_KEY:=}"

# ── App Links (Android) and Universal Links (iOS) ────────────────────────────
# With these files the store apps open the TV's join link
# (https://<host>/?join=CODE) themselves instead of the browser
# (docs/mobile/README.md, "Deep links"). Each file is written only when its
# list is set; nginx answers 404 otherwise, which both stores read as "no
# association" (the browser keeps working).
#   GAMMA_ANDROID_CERT_FINGERPRINTS  SHA-256 signing-key fingerprints, comma-separated
#   GAMMA_ANDROID_PACKAGE            Android application id (default com.gamma.party)
#   GAMMA_IOS_APP_IDS                <Team ID>.<bundle id>, comma-separated
android_package=$(printf '%s' "${GAMMA_ANDROID_PACKAGE:-com.gamma.party}" | tr -d ' \t')
android_fingerprints=$(printf '%s' "${GAMMA_ANDROID_CERT_FINGERPRINTS:-}" | tr -d ' \t' | tr 'a-f' 'A-F')
ios_app_ids=$(printf '%s' "${GAMMA_IOS_APP_IDS:-}" | tr -d ' \t')
turnstile_site_key=$(printf '%s' "$GAMMA_TURNSTILE_SITE_KEY" | tr -d ' \t')

# check NAME LIST PATTERN: every comma-separated entry of LIST must match the
# extended regex PATTERN. A bad value stops the container rather than serve
# the stores a file that quietly fails verification. The patterns also keep
# every entry free of characters that would need escaping in JSON.
check() {
  bad=$(printf '%s\n' "$2" | tr ',' '\n' | grep -v '^$' | grep -Ev "$3" || true)
  if [ -n "$bad" ]; then
    echo "$0: $1 has an invalid entry: $bad" >&2
    exit 1
  fi
}

# json_strings LIST: "a,b" -> "a","b" (entries already checked).
json_strings() {
  printf '%s' "$1" | tr ',' '\n' | awk 'NF { printf "%s\"%s\"", (n++ ? "," : ""), $0 }'
}

case "$android_package" in
  *,*) echo "$0: GAMMA_ANDROID_PACKAGE is one package name, not a list: $android_package" >&2; exit 1 ;;
esac
nl='
'
case "$turnstile_site_key" in
  *,*|*"$nl"*) echo "$0: GAMMA_TURNSTILE_SITE_KEY is a single site key, not a list" >&2; exit 1 ;;
esac
check GAMMA_ANDROID_PACKAGE "$android_package" '^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$'
check GAMMA_ANDROID_CERT_FINGERPRINTS "$android_fingerprints" '^([0-9A-F]{2}:){31}[0-9A-F]{2}$'
check GAMMA_IOS_APP_IDS "$ios_app_ids" '^[A-Z0-9]{10}\.[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$'
check GAMMA_TURNSTILE_SITE_KEY "$turnstile_site_key" '^[A-Za-z0-9_-]{1,128}$'

GAMMA_TURNSTILE_SITE_KEY="$turnstile_site_key" envsubst '${GAMMA_SERVER_URL} ${GAMMA_TURNSTILE_SITE_KEY}' < /etc/gamma/config.js.template > "$html/config.js"

well_known="$html/.well-known"
rm -f "$well_known/assetlinks.json" "$well_known/apple-app-site-association"

if [ -n "$(json_strings "$android_fingerprints")" ]; then
  mkdir -p "$well_known"
  printf '[{"relation":["delegate_permission/common.handle_all_urls"],"target":{"namespace":"android_app","package_name":"%s","sha256_cert_fingerprints":[%s]}}]\n' \
    "$android_package" "$(json_strings "$android_fingerprints")" > "$well_known/assetlinks.json"
fi

# Only the join link opens the app: path "/" with a non-empty ?join=. The
# web app's other pages (the TV's own screen, privacy.html, support.html) stay in Safari.
if [ -n "$(json_strings "$ios_app_ids")" ]; then
  mkdir -p "$well_known"
  printf '{"applinks":{"details":[{"appIDs":[%s],"components":[{"/":"/","?":{"join":"?*"}}]}]}}\n' \
    "$(json_strings "$ios_app_ids")" > "$well_known/apple-app-site-association"
fi

# Optional support/privacy contact email (GAMMA_SUPPORT_EMAIL). Strictly
# validated to a safe email address before replacing the placeholder in
# privacy.html and support.html so store pages never require an image rebuild.
support_email=$(printf '%s' "${GAMMA_SUPPORT_EMAIL:-}" | tr -d ' \t\r\n')
if [ -n "$support_email" ]; then
  if ! printf '%s\n' "$support_email" | grep -Eq '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'; then
    echo "$0: GAMMA_SUPPORT_EMAIL is not a valid email address: $support_email" >&2
    exit 1
  fi
  for page in "$html/privacy.html" "$html/support.html"; do
    if [ -f "$page" ]; then
      sed -i "s|<strong>\[add a contact email\]</strong>|<a href=\"mailto:${support_email}\">${support_email}</a>|g" "$page"
    fi
  done
fi
