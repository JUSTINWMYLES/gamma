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
| Default server | `wss://gammagames.xyz`, can be changed in **Server** settings |
| Android | min SDK 24 (Android 7), target/compile SDK 36 |
| iOS | iOS 15+, iPhone and iPad (an iPad can be the big screen), Swift Package Manager (no CocoaPods) |

## What the native shell adds

All of it lives in `client/app/src/lib/native.ts` and is a no-op on the web.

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
| App version | Shown at the bottom of **Server** settings. |

## Prerequisites

- **Node 22** (Capacitor CLI 8 refuses older versions) and `npm ci` at the repo root.
- **Android:** JDK 21 and the Android SDK (platform 36 + build-tools). Android Studio provides both. Set `ANDROID_HOME` (or `sdk.dir` in `mobile/android/local.properties`).
- **iOS:** a Mac with full Xcode (not just the Command Line Tools). The Swift packages resolve on first open.

## Everyday commands

```bash
make mobile-sync     # build the phone bundle + copy it into both native projects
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

`make mobile-sync` bakes in `wss://gammagames.xyz` unless `VITE_SERVER_URL` is
set. Without a baked-in URL the app still falls back to the hosted server: a
WebView's own `localhost` origin is never used as a server
(`client/shared/colyseusClient.ts`).

**Run `npx cap sync` after adding or upgrading a Capacitor plugin.** It
rewrites `mobile/android/capacitor.settings.gradle`,
`mobile/android/app/capacitor.build.gradle` and
`mobile/ios/App/CapApp-SPM/Package.swift`. Commit those files: the Mobile CI
workflow fails if they are out of date.

Capacitor plugins are pinned to the **8.x** line. Their latest majors need
`@capacitor/core` 9.

## Playing against a local server

1. Start the stack on your laptop (`make dev` or `make compose-up`).
2. In the app, tap **Server** and enter the laptop's LAN address, e.g. `192.168.1.5:2567`.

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
| `https://gammagames.xyz/?join=ABCD` (the TV's QR code) | ✅ once verified (below) | ⏳ needs Universal Links (below) |

Test them on a device or emulator:

```bash
adb shell am start -W -a android.intent.action.VIEW -d "gammaparty://join/ABCD" com.gamma.party
adb shell am start -W -a android.intent.action.VIEW -d "https://gammagames.xyz/?join=ABCD" com.gamma.party
xcrun simctl openurl booted "gammaparty://join/ABCD"
```

### Android App Links (verify `https://gammagames.xyz`)

The manifest already declares the `https://gammagames.xyz/` filter with
`autoVerify`. Until the domain proves it owns the app, Android shows a chooser
or opens the browser. To finish it, serve this file at
`https://gammagames.xyz/.well-known/assetlinks.json` (as `application/json`,
with no redirects):

```json
[{
  "relation": ["delegate_permission/common.handle_all_urls"],
  "target": {
    "namespace": "android_app",
    "package_name": "com.gamma.party",
    "sha256_cert_fingerprints": ["<SHA-256 of the Play app-signing key>"]
  }
}]
```

The fingerprint is in Play Console → *Test and release → App integrity → App
signing*. Add the upload/debug key's fingerprint too if you want sideloaded
builds to verify. Check it with
`adb shell pm get-app-links com.gamma.party`.

### iOS Universal Links (to do)

This needs an Apple Developer Team ID:

1. Add the *Associated Domains* capability to the App target with `applinks:gammagames.xyz`.
2. Serve `https://gammagames.xyz/.well-known/apple-app-site-association` (JSON, no extension, no redirects):
   ```json
   { "applinks": { "details": [{ "appIDs": ["<TEAMID>.com.gamma.party"], "components": [{ "?": { "join": "*" } }] }] } }
   ```

The app already handles the incoming URL (`onJoinLink` in `lib/native.ts`), so
no code changes are needed.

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

The full process is in mobile-app-design §14. In short:

- **Android:** run the *Mobile Release* workflow (manual). It builds an
  **unsigned** AAB and attaches it to a GitHub Release. The private
  `gamma-deploy` repo signs it and uploads it to Play.
- **iOS:** run `VERSION=v1.2.3 make ios-build` on the Mac. It produces a
  signed `.ipa` for the **private** deploy repo or TestFlight. Never attach a
  signed `.ipa` to the public repo.

The public repo holds no signing secrets. *Mobile CI* only proves that a debug
APK still builds.

## Before the first store submission

These steps need your accounts and can't be done from the repo:

- [ ] Confirm the app id (`com.gamma.party`). It can't change after the first upload.
- [ ] Google Play Console app, upload key, Play App Signing; publish `assetlinks.json`.
- [ ] Apple Developer team and bundle id. Open the project in Xcode once and pick your team under *Signing & Capabilities* (automatic signing): `make ios-build` fails until a team is set. Then publish the AASA file (see [iOS Universal Links](#ios-universal-links)).
- [ ] Privacy policy URL. It should cover:
  - the microphone (singing and voice games): some games send short recordings to the game server for that round;
  - motion sensors (shake and tilt games);
  - what stays on the device: name, drawn icon, theme, server address, and a rejoin key.
- [ ] Play *Data safety* form and the App Store privacy "nutrition label" (no tracking, no accounts). Declare audio recordings and the News Broadcast text as collected for app functionality, not linked to the user, as `mobile/ios/App/App/PrivacyInfo.xcprivacy` does (mobile-app-design §15.1).
- [ ] Store listing: screenshots (phone + 7"/10" tablet for Play; 6.9" iPhone **and 13" iPad** for the App Store, which requires iPad screenshots because the app runs on iPad), feature graphic, short and long description, content rating questionnaire. Review may test on an iPad, so try the big-screen role on one.
- [ ] Test on real devices. The game needs a server and at least two phones, so check a full round on both platforms: join by QR code, background and resume, the back button, mic and motion games.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `cap sync` aborts with a Node version error | Use Node 22. |
| Gradle: `Unsupported class file major version` | Use JDK 21 (`JAVA_HOME`). |
| App opens but can't reach a LAN server (Android) | Rebuild with `GAMMA_MOBILE_ALLOW_CLEARTEXT=1`, or use a `wss://` server. |
| `https://gammagames.xyz/?join=…` opens the browser | App Links aren't verified yet: publish `assetlinks.json`. |
| White flash or wrong icons after editing art | `make mobile-assets`, then uninstall and reinstall (launchers cache icons). |
| Mobile CI: "Native projects are out of sync" | `cd mobile && npx cap sync`, then commit the three generated files. |
