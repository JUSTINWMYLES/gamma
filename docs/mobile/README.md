# Gamma Party — Android & iOS apps

The native apps are a [Capacitor 8](https://capacitorjs.com/) shell in `mobile/`
around the same Svelte bundle the web uses (`client/app/dist`). There is no
separate app codebase: every screen and game is the web client. The shell adds
the things a browser tab can't do well. The full plan and its rationale are in
[`../mobile-app-design.md`](../mobile-app-design.md).

| | |
|---|---|
| App id | `com.gamma.party` (placeholder: it becomes permanent at the first store upload, so confirm it first) |
| Name | Gamma Party |
| Default server | `wss://gammagames.xyz` (override via `ServerSettingsScreen`, reachable from "Change server" on connection/version error panels) |
| Android | min SDK 24 (Android 7), target/compile SDK 36 |
| iOS | iOS 15+, iPhone and iPad (an iPad can be the big screen), Swift Package Manager (no CocoaPods) |

## What the native shell adds

Core shell hooks live in `client/app/src/lib/native.ts` (with haptics in `lib/haptics.ts` + `main.ts`, keep-awake in `lib/deviceLockdown.ts`, Preferences in `client/shared/colyseusClient.ts` + `lib/roomConnector.ts`, and Keyboard/SystemBars/Splash config in `mobile/capacitor.config.ts`) and are no-ops on the web.

| Feature | How |
|---|---|
| Haptics | `lib/haptics.ts`: a light tick on every button press, success/error on join, countdown taps, full vibration patterns for games (`@capacitor/haptics`). |
| Screen stays awake | `@capacitor-community/keep-awake` while the app is in use (`lib/deviceLockdown.ts`). |
| Splash screen | Brand-dark launch screen with the app icon; hidden as soon as the app renders. |
| Edge-to-edge | Content draws under the status and navigation bars and pads with `env(safe-area-inset-*)`. The bar icons follow the in-app light/dark toggle. |
| Keyboard | `@capacitor/keyboard`. On iOS the web view shrinks to the space above the keyboard instead of the page scrolling up under the status bar, the web-style ‹ › Done bar is hidden, and the keyboard and the strip behind it follow the in-app light/dark toggle (`mobile/capacitor.config.ts`, `syncSystemBars`). Android resizes through SystemBars already. |
| Back button (Android) | Closes the top sheet, then steps back through the screens. In a room it asks before leaving. On the start screen it minimizes the app. |
| Join links | `gammaparty://join/ABCD`, `https://gammagames.xyz/?join=ABCD` (see [Deep links](#deep-links)). They open the Join screen with the code filled in. |
| Invite friends | The **Invite** button in the lobby opens the system share sheet with the join link. |
| Portrait lock | Locked to portrait while playing; the big-screen (viewer) role can rotate. |
| Resume | Coming back from the background with a dead socket goes straight to the reconnect flow. |
| Settings storage | The server address is stored in `@capacitor/preferences`. |
| Version checks & updates | Every join/reconnect sends `clientVersion`; builds below `MIN_CLIENT_VERSION` get close code `4013` and `UpdateRequiredScreen.svelte` with App Store / Google Play links from `GET /api/client-config`. App version is shown at the bottom of `ServerSettingsScreen`. |
| Turnstile bypass | Cloudflare Turnstile on room creation (`lib/turnstile.ts`) is skipped automatically inside native WebViews. |

## Prerequisites

- **Node 22** (Capacitor CLI 8 refuses older versions) and `npm ci` at the repo root.
- **Android:** JDK 21 and the Android SDK (platform 36 + build-tools). Android Studio provides both. Set `ANDROID_HOME` (or `sdk.dir` in `mobile/android/local.properties`).
- **iOS:** a Mac with full Xcode (not just the Command Line Tools). The Swift packages resolve on first open.

## Everyday commands

```bash
make mobile-sync     # build the phone bundle (VITE_MOBILE_BUILD=1) + copy into both native projects
make android-debug   # mobile-sync, then a debug APK
make mobile-assets   # regenerate icons + splash screens (see below)

cd mobile
npx cap open android   # Android Studio
npx cap open ios       # Xcode (Mac)
npx cap run android    # build + install on a connected device/emulator
npx cap run ios        # same, for a simulator or a plugged-in iPhone
```

Install a debug APK by hand:

```bash
adb install -r mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

`make mobile-sync` sets `VITE_MOBILE_BUILD=1` (pruning the ~45 MB of viewer-only TV music tracks down to the 4 phone SFX: `whip_crack.wav`, `whoosh.flac`, `disco_clap.wav`, `men_shouting_hey.wav`) and bakes in `wss://gammagames.xyz` unless `VITE_SERVER_URL` is set. Prefer `make mobile-sync` over `npm run sync` inside `mobile/` (which runs a full web build without `VITE_MOBILE_BUILD=1`). Without a baked-in URL the app still falls back to the hosted server: a WebView's own `localhost` origin is never used as a server (`client/shared/colyseusClient.ts`).

**Run `npx cap sync` after adding or upgrading a Capacitor plugin.** It
rewrites `mobile/android/capacitor.settings.gradle`,
`mobile/android/app/capacitor.build.gradle` and
`mobile/ios/App/CapApp-SPM/Package.swift`. Commit those files: the Mobile CI
workflow fails if they are out of date.

Capacitor plugins are pinned to the **8.x** line. Their latest majors need
`@capacitor/core` 9.

## Playing against a local server

1. Start the stack on your laptop (`make dev` or `make compose-up`).
2. Build with `VITE_SERVER_URL=ws://<laptop-lan-ip>:2567 make mobile-sync` (or open **Change server** from a connection error panel to enter `192.168.1.5:2567`).

**iOS** reaches local `ws://` addresses out of the box (`NSAllowsLocalNetworking`
plus the local-network prompt). **Android** blocks plain `ws://` by default, so
make a local test build with cleartext allowed:

```bash
GAMMA_MOBILE_ALLOW_CLEARTEXT=1 make android-debug
```

Never ship a build made with that flag. The release workflow doesn't set it.

## Deep links

| Link | Android | iOS |
|---|---|---|
| `gammaparty://join/ABCD` | ✅ | ✅ |
| `https://gammagames.xyz/?join=ABCD` (the TV's QR code) | ✅ once the site publishes `assetlinks.json` (below) | ✅ in Release builds, once the site publishes `apple-app-site-association` (below) |

Test them on a device or emulator:

```bash
adb shell am start -W -a android.intent.action.VIEW -d "gammaparty://join/ABCD" com.gamma.party
adb shell am start -W -a android.intent.action.VIEW -d "https://gammagames.xyz/?join=ABCD" com.gamma.party
xcrun simctl openurl booted "gammaparty://join/ABCD"
```

### Android App Links (verify `https://gammagames.xyz`)

The manifest already declares the `https://gammagames.xyz/` filter with
`autoVerify`. Until the domain proves it owns the app, Android shows a chooser
or opens the browser. The web app publishes the proof,
`https://gammagames.xyz/.well-known/assetlinks.json`, once you give the
GammaInstance the signing key's fingerprint:

```yaml
spec:
  client:
    appLinks:
      androidCertFingerprints:
        - "14:6D:E9:…"   # Play Console → Test and release → App integrity → App signing
```

Add the upload or debug key's fingerprint too if you want sideloaded builds to
verify (up to 10). `androidPackage` defaults to `com.gamma.party`. Outside the
operator, set `GAMMA_ANDROID_CERT_FINGERPRINTS` (comma-separated) on the client
container. Check it with `curl https://gammagames.xyz/.well-known/assetlinks.json`
and, after installing the app, `adb shell pm get-app-links com.gamma.party`.

### iOS Universal Links

The App target's **Release** configuration has the *Associated Domains*
entitlement `applinks:gammagames.xyz` (`mobile/ios/App/App/App.entitlements`),
so TestFlight and App Store builds ask the site whether they may open its
links. Debug builds leave it out: the capability needs a paid developer
account, and without it anyone can still run the app on their own phone with a
free Apple ID (use `gammaparty://` links there). `make ios-build` passes
`-allowProvisioningUpdates`, so automatic signing adds the capability to the
App ID.

The web app publishes the answer,
`https://gammagames.xyz/.well-known/apple-app-site-association`, once you give
the GammaInstance your Team ID (Apple Developer → Membership):

```yaml
spec:
  client:
    appLinks:
      iosAppIds:
        - ABCDE12345.com.gamma.party   # <Team ID>.<bundle id>
```

Only `https://gammagames.xyz/?join=<code>` opens the app; the site's other
pages stay in Safari. Outside the operator, set `GAMMA_IOS_APP_IDS` on the
client container. Apple's CDN caches the file, so a change can take a day to
reach phones. The app already handles the incoming URL (`onJoinLink` in
`lib/native.ts`).

## Firebase App Check (App Attest / Play Integrity)

The native shell includes `@capacitor-firebase/app-check` (8.x) and attaches an
`X-Firebase-AppCheck` header on room create, player join, and reconnect requests
(`client/app/src/lib/native.ts` + `client/shared/colyseusClient.ts`). Both
platforms **no-op gracefully** when Firebase config files are absent so local
and unsigned CI builds work without a Firebase project.

- **iOS (App Attest):**
  1. Register `com.gamma.party` in Firebase Console → App Check → Apple App Attest (upload your Apple `.p8` key with DeviceCheck enabled) and download `GoogleService-Info.plist`.
  2. Place `GoogleService-Info.plist` in `mobile/ios/App/App/` (gitignored) and add it to the `App` target's Copy Bundle Resources before running `make ios-build`.
  3. `mobile/ios/App/App/App.entitlements` (used by the **Release** build configuration) already declares `com.apple.developer.devicecheck.appattest-environment = production`. Debug builds omit the entitlements file so free Apple IDs continue working, and `AppDelegate.swift` records whether `GoogleService-Info.plist` is bundled so JS never calls into an unconfigured Firebase SDK.
- **Android (Play Integrity):**
  1. Link the Play Integrity API and register your Play App Signing SHA-256 fingerprint in Firebase Console → App Check, then download `google-services.json`.
  2. Place `google-services.json` at `mobile/android/app/google-services.json` (gitignored) for local builds, or set the optional `GOOGLE_SERVICES_JSON_B64` (base64-encoded) secret for `.github/workflows/mobile-release.yml`. `mobile/android/app/build.gradle` applies `com.google.gms.google-services` only when the file is present.
- **Server enforcement:** Set `APP_CHECK_REQUIRED=true`, `FIREBASE_PROJECT_NUMBER=<numeric project number>`, and optionally `WEB_VIEWER_ONLY=true` on the game server once attested builds are live.

## Icons and splash screens

All app art is generated from code in `mobile/resources/icon-layers.mjs`: the
gradient tile, the Γ glyph with its teal/pink glitch, and the yellow dot. To
change it, edit that file and run:

```bash
npx playwright install chromium   # once
make mobile-assets
```

This writes the following. Commit the PNGs it produces.

- iOS: `AppIcon-512@2x.png` (1024², opaque, as the App Store requires) and the launch-screen images.
- Android: legacy and round launcher icons, adaptive icon layers including **monochrome** (themed icons on Android 13+), the Android 12+ splash icon, and the pre-12 splash bitmaps.

## Releases

The full process is in [`../mobile-app-design.md`](../mobile-app-design.md) §14. In short:

- **Android:** `release.yml` automatically invokes *Mobile Release* (`mobile-release.yml`) on every release tag (you can also trigger it manually to rebuild a tag). It builds an **unsigned** AAB and attaches it to the GitHub Release. The private `gamma-deploy` repo signs it and uploads it to Play.
- **iOS:** run `VERSION=v1.2.3 make ios-build` on the Mac. It produces a
  signed `.ipa` for the **private** deploy repo or TestFlight. Never attach a
  signed `.ipa` to the public repo.

The public repo holds no signing secrets. *Mobile CI* only proves that a debug
APK still builds.

## Before the first store submission

These steps need your accounts and can't be done from the repo:

- [ ] Confirm the app id (`com.gamma.party`). It can't change after the first upload.
- [ ] Google Play Console app, upload key, Play App Signing; then set `client.appLinks.androidCertFingerprints` (see [Android App Links](#android-app-links-verify-httpsgammagamesxyz)).
- [ ] Apple Developer team and bundle id. Open the project in Xcode once and pick your team under *Signing & Capabilities* (automatic signing): `make ios-build` fails until a team is set. Then set `client.appLinks.iosAppIds` (see [iOS Universal Links](#ios-universal-links)).
- [ ] Privacy policy URL: `client/app/public/privacy.html` (served at `/privacy.html`) is written — replace `<strong>[add a contact email]</strong>` with a real contact address and review the "Children" section before launch.
- [ ] Play *Data safety* form and the App Store privacy "nutrition label" (no tracking, no accounts). Declare audio recordings and the News Broadcast text as collected for app functionality, not linked to the user, as `mobile/ios/App/App/PrivacyInfo.xcprivacy` does (`mobile-app-design.md` §15.1).
- [ ] Store listing: screenshots (phone + 7"/10" tablet for Play; 6.9" iPhone **and 13" iPad** for the App Store, which requires iPad screenshots because the app runs on iPad), feature graphic, short and long description, content rating questionnaire. Review may test on an iPad, so try the big-screen role on one.
- [ ] Test on real devices. The game needs a server and at least two phones, so check a full round on both platforms: join by QR code, background and resume, the back button, mic and motion games.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `cap sync` aborts with a Node version error | Use Node 22. |
| Gradle: `Unsupported class file major version` | Use JDK 21 (`JAVA_HOME`). |
| App opens but can't reach a LAN server (Android) | Rebuild with `GAMMA_MOBILE_ALLOW_CLEARTEXT=1`, or use a `wss://` server. |
| `https://gammagames.xyz/?join=…` opens the browser | The site doesn't publish the app links yet: set `spec.client.appLinks` (see [Deep links](#deep-links)). On iOS, also check it's a Release build. |
| White flash or wrong icons after editing art | `make mobile-assets`, then uninstall and reinstall (launchers cache icons). |
| Mobile CI: "Native projects are out of sync" | `cd mobile && npx cap sync`, then commit the three generated files. |
