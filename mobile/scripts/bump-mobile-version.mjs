#!/usr/bin/env node
/**
 * mobile/scripts/bump-mobile-version.mjs
 *
 * Versioning for the Capacitor native projects (mobile-app-design §14.4).
 *
 * Capacitor does NOT propagate versions to native projects, so this script
 * sets them directly:
 *   - Android: versionName + versionCode in android/app/build.gradle
 *   - iOS:     MARKETING_VERSION + CURRENT_PROJECT_VERSION in
 *              ios/App/App.xcodeproj/project.pbxproj (the Info.plist reads
 *              these via $(MARKETING_VERSION) / $(CURRENT_PROJECT_VERSION))
 *
 * Build number = `git rev-list --count HEAD` for BOTH platforms — the single
 * source of truth for a hybrid local-iOS / CI-Android setup. Identical
 * everywhere, always strictly increasing, no reliance on GITHUB_RUN_NUMBER
 * (which iOS-locally never sees). Both stores require monotonically
 * increasing build numbers.
 *
 * Usage:
 *   node scripts/bump-mobile-version.mjs --version 1.0.0 --build 152
 *   node scripts/bump-mobile-version.mjs --build "$(git rev-list --count HEAD)"
 *
 * Flags:
 *   --version <semver>   Human-readable version (versionName /
 *                        CFBundleShortVersionString). Defaults to 1.0.0.
 *   --build <int>        Build number (versionCode / CFBundleVersion).
 *                        Defaults to `git rev-list --count HEAD`.
 *   --dry-run            Print what would change without writing files.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = join(__dirname, "..");
const ANDROID_GRADLE = join(MOBILE_ROOT, "android", "app", "build.gradle");
const IOS_PBXPROJ = join(MOBILE_ROOT, "ios", "App", "App.xcodeproj", "project.pbxproj");

function parseArgs(argv) {
  const args = { version: "1.0.0", build: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version") args.version = argv[++i];
    else if (arg === "--build") args.build = argv[++i];
    else if (arg === "--dry-run") args.dryRun = true;
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  return args;
}

function gitCommitCount() {
  try {
    return execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd: MOBILE_ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    console.error("Could not determine git commit count — pass --build explicitly.");
    process.exit(1);
  }
}

function bumpAndroid(gradlePath, version, build, dryRun) {
  const original = readFileSync(gradlePath, "utf8");
  const updated = original
    .replace(/versionCode\s+\d+/, `versionCode ${build}`)
    .replace(/versionName\s+"[^"]*"/, `versionName "${version}"`);

  if (updated === original) {
    console.error(`No versionCode/versionName found in ${gradlePath}`);
    process.exit(1);
  }

  if (dryRun) {
    console.log(`[dry-run] ${gradlePath}`);
    console.log(`  versionCode ${build}`);
    console.log(`  versionName "${version}"`);
    return;
  }
  writeFileSync(gradlePath, updated);
  console.log(`Android: versionCode=${build} versionName="${version}"`);
}

function bumpIos(pbxprojPath, version, build, dryRun) {
  const original = readFileSync(pbxprojPath, "utf8");
  // Both Debug and Release configurations carry these settings; update all.
  const updated = original
    .replace(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${build};`)
    .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`);

  if (updated === original) {
    console.error(`No CURRENT_PROJECT_VERSION/MARKETING_VERSION found in ${pbxprojPath}`);
    process.exit(1);
  }

  if (dryRun) {
    console.log(`[dry-run] ${pbxprojPath}`);
    console.log(`  CURRENT_PROJECT_VERSION = ${build}`);
    console.log(`  MARKETING_VERSION = ${version}`);
    return;
  }
  writeFileSync(pbxprojPath, updated);
  console.log(`iOS: CURRENT_PROJECT_VERSION=${build} MARKETING_VERSION="${version}"`);
}

const args = parseArgs(process.argv.slice(2));
const build = args.build ?? gitCommitCount();

if (!/^\d+$/.test(build)) {
  console.error(`--build must be an integer, got "${build}"`);
  process.exit(1);
}
if (!/^\d+\.\d+\.\d+$/.test(args.version)) {
  console.error(`--version must be semver (e.g. 1.0.0), got "${args.version}"`);
  process.exit(1);
}

bumpAndroid(ANDROID_GRADLE, args.version, build, args.dryRun);
bumpIos(IOS_PBXPROJ, args.version, build, args.dryRun);
