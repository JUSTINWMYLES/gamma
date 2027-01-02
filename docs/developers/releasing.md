# Releasing

Releases are cut by [release-please](https://github.com/googleapis/release-please)
from the commit messages on `main`. Nobody picks a version number or pushes a tag
by hand.

## How a release happens

1. **Merge work to `main`** with [Conventional Commits](https://www.conventionalcommits.org/)
   messages (with squash merges, the PR title becomes the commit message).
2. **release-please keeps one release PR open**, titled `chore: release vX.Y.Z`.
   Each push to `main` updates it: the next version, the `CHANGELOG.md` entry,
   and the version in every file listed in `release-please-config.json`.
3. **Merge the release PR when you want to ship.** release-please then creates
   the `vX.Y.Z` tag and a **draft** GitHub release.
4. **`release.yml` publishes it** once `ci.yml` has passed for that commit:

   | Step | Output |
   |---|---|
   | Images | `ghcr.io/<owner>/gamma-{server,client,operator}:X.Y.Z` and `:latest` |
   | Helm chart | `oci://ghcr.io/<owner>/helm-charts/gamma-operator:X.Y.Z` (operator image pinned to `X.Y.Z`) |
   | Release assets | `gamma-server-X.Y.Z.tgz`, `gamma-client-X.Y.Z.tar.gz` |
   | Android | unsigned `gamma-vX.Y.Z.aab` (+ mapping, SHA-256), from `mobile-release.yml` |

   Then the draft becomes the published, latest release. The AAB is attached
   separately and does not hold the release back. Signing and store upload
   stay in the private deploy repo (`docs/deploy-repo/README.md`).

## Which commits make which version

| Commit | Bump | In the changelog |
|---|---|---|
| `feat: …` | minor | Features |
| `fix: …` | patch | Bug Fixes |
| `perf: …` | patch | Performance |
| `revert: …` | patch | Reverts |
| `deps: …` | patch | Dependencies |
| `feat!: …` or a `BREAKING CHANGE:` footer | major | flagged as breaking |
| `docs:`, `refactor:`, `test:`, `build:`, `ci:`, `chore:`, `style:` | none | hidden |

Commits that are not Conventional Commits are ignored. A release PR appears
only once there is something releasable (`feat`, `fix`, `perf`, `revert` or
`deps`), so a run of `docs:`/`chore:` commits alone never cuts a release.

To force a specific version, add `Release-As: 1.0.0` to the body of a commit
on `main`.

## What release-please updates

Configured in `release-please-config.json` (the current version lives in
`.release-please-manifest.json`):

- `package.json`, and the root version in `package-lock.json`
- `server/package.json` (the server reports this to the app for the version
  handshake, `client/shared/version.ts`) and `client/app/package.json`, with
  their `package-lock.json` entries
- `helm/gamma-operator/Chart.yaml` `version` (updated via release-please's
  built-in Helm updater from `extra-files`)
- `CHANGELOG.md`

If you add a file that carries the release version, add it to `extra-files`.
`release.yml` fails a release whose `server/package.json` does not match.

`client/app/package.json` is also the app's own version: Vite bakes it in as
`__APP_VERSION__` and the app sends it with every join as `clientVersion`.
Native Android/iOS build metadata (`versionName`, `CFBundleShortVersionString`,
and build number from `git rev-list --count HEAD`) is stamped at build time by
`mobile/scripts/bump-mobile-version.mjs` rather than tracked by release-please.
iOS releases are built on macOS with `VERSION=vX.Y.Z make ios-build` and
uploaded to the private deploy repo (`docs/deploy-repo/README.md`,
`docs/mobile/README.md`).

To make old store builds update, set the server's `MIN_CLIENT_VERSION` to the
new release (and `APP_STORE_URL` / `PLAY_STORE_URL`) — only once that build
is live in both stores, or players are told to update before they can.

## One-time repository setup

- **Settings → Actions → General → Workflow permissions:** allow GitHub
  Actions to create and approve pull requests (release-please opens the
  release PR).
- **Recommended: a `RELEASE_PLEASE_TOKEN` secret.** GitHub runs no workflows
  on a PR opened with the built-in `GITHUB_TOKEN`, so CI does not check the
  release PR. A fine-grained personal access token (or GitHub App token)
  for this repository with *Contents* and *Pull requests* read/write fixes
  that. Without it, `release.yml` falls back to `GITHUB_TOKEN`; close and
  reopen the release PR to make CI run on it.

## When something fails

- **CI failed on the release commit:** the release stays a draft and nothing
  is pushed. Fix `main`, then re-run the failed jobs of that `release.yml`
  run. If the fix should be in this release instead, delete the draft release
  and its tag, and revert the release PR's merge; release-please opens a
  fresh release PR.
- **An image, chart or upload job failed:** re-run the failed jobs. Image
  pushes and uploads overwrite, so re-runs are safe.
- **The Android AAB failed:** re-run the "Android AAB" job, or run
  *Mobile Release* by hand with the tag.

## Before release-please

Up to v0.4.0, `release.yml` computed a version on every push to `main` and
tagged it directly. v0.4.0 is the starting point in the manifest.
