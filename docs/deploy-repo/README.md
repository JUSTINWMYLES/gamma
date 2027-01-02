# Private `gamma-deploy` repo templates (mobile-app-design §14.3)

The design splits shipping in two: **this public repo builds but never signs or
ships**, and a small **private `gamma-deploy` repo is the single place that
signs and uploads to both stores**. The private repo is created by the owner on
GitHub and is not part of this repository — these files are reference copies to
copy over, so the design doc's §14.3 contract stays versioned with the code.

## Copy into the private repo

```
gamma-deploy/
├── .github/workflows/
│   ├── deploy-android.yml   ← copy of docs/deploy-repo/deploy-android.yml
│   └── deploy-ios.yml       ← copy of docs/deploy-repo/deploy-ios.yml
└── (nothing else)
```

Both workflows are `workflow_dispatch`-only and self-contained; the iOS one
embeds its App Store Connect upload helper so the repo needs no third file.

## Secrets to set on the private repo

| Secret | Used by | Notes |
|---|---|---|
| `ANDROID_KEYSTORE_BASE64` | deploy-android | Play upload keystore, base64-encoded |
| `ANDROID_KEYSTORE_PASSWORD` | deploy-android | |
| `ANDROID_KEY_ALIAS` | deploy-android | e.g. `gamma` |
| `ANDROID_KEY_PASSWORD` | deploy-android | |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | deploy-android | Play Developer API service account |
| `ASC_KEY_ID` | deploy-ios | App Store Connect API key id |
| `ASC_ISSUER_ID` | deploy-ios | App Store Connect API issuer id |
| `APP_STORE_CONNECT_API_KEY_P8` | deploy-ios | App Store Connect API key (`.p8` content) |

The distribution cert + provisioning profile for iOS live in the **Mac
keychain** (where `make ios-build` signs) and never enter CI.

## Trigger flow (manual, recommended)

1. Public repo: merge the release-please release PR. `release.yml` publishes
   the GitHub Release and calls `mobile-release.yml` for the new tag, which
   attaches an **unsigned** `gamma-<version>.aab` (+ `-mapping.txt` when
   generated, + `.sha256`) to the release (`docs/developers/releasing.md`; the
   release goes public without waiting for the AAB job to finish). To rebuild
   one, run *Mobile Release* by hand with the tag.
2. Mac: `make ios-build VERSION=vX.Y.Z` → produces the **signed** `App.ipa`
   (+ `.sha256`), which you upload to the **deploy repo's own** GitHub Release
   (`docs/mobile/README.md`, `docs/mobile-app-design.md` §14.3).
3. Deploy repo: run `deploy-android.yml` (enters the version tag + track) and
   `deploy-ios.yml` (enters the version tag).

No cross-repo tokens are required. §14.3 also documents the optional automatic
path (`repository_dispatch` from `mobile-release.yml`) if shipping gets
frequent enough to justify a PAT secret in the public repo.

## Why unsigned-in-public / signed-in-private (§14.5)

The public repo's CI holds **zero signing secrets by construction** — even a
fully compromised build can only alter the unsigned artifact, and the deploy
workflows' **checksum verification** catches that before anything is signed or
shipped. Back up the Android keystore offline (password manager) — Play requires
the same upload key forever.
