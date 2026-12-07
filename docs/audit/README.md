# Gamma Audit Registry — 2026-12-06

**Branch:** `feature/full-audit-refresh` (from `main` @ `b3ab139`)
**Method:** five parallel read-only audit passes (server core · games 03–19 · games 20–45 · client shell · infra/operator/TTS/CI/docs), each verified against the current tree with repro scripts where possible, plus a hands-on UI review using headless-Chrome screenshots of every shell screen in both themes. Prior audits (`docs/audit-2026-08-04.md`, `docs/codebase-audit.md`, `docs/bug-gap-audit-and-tts-migration.md`) were used as a baseline; only issues confirmed **still present** are listed.

**Baseline at audit time:** server vitest 659/659 · client vitest 54/54 · server `tsc` clean · `tsc -p server/tsconfig.test.json` 5 errors · `npm run lint` 3 errors / 169 warnings · `svelte-check` 101 errors · client build OK (main chunk 741 KB).

## Registry files

| File | Area | Items |
|------|------|-------|
| [registry-server.md](./registry-server.md) | Server core (GammaRoom, BaseGame, utils, telemetry, entrypoint) | SRV-01 … SRV-29 |
| [registry-games.md](./registry-games.md) | Game framework + all 18 game plugins (server ↔ phone ↔ TV contract) | GX-01 … GX-11, G03 … G45 |
| [registry-client.md](./registry-client.md) | Client shell (App, screens, shared components, connection layer, nginx) | CLI-01 … CLI-32 |
| [registry-ui.md](./registry-ui.md) | UI / visual design refresh | UI-01 … UI-14 |
| [registry-infra.md](./registry-infra.md) | Operator, Helm, TTS, CI/release, compose, mobile, docs | INF-01 … INF-44, DOC-01 … DOC-07 |

Severity: 🔴 critical · 🟠 high · 🟡 medium · 🔵 low. Status: ☐ open · ✅ fixed · ⏭ deferred (with reason).

## Headline themes

1. **One malformed message kills the whole server** (SRV-01, GX-01, G45-1, SRV-11). No `onUncaughtException`, no payload type checks, fire-and-forget async handlers — any player can crash every room on a pod.
2. **Reconnect & resync are still the weakest layer** (GX-02, GX-03, GX-08, CLI-01, CLI-03, SRV-05, SRV-12, SRV-14). Hosts never get a saved session, TVs can't resync after a refresh, cached payloads keep dead session ids, and slots can be hijacked by name.
3. **The dev/test loop is broken out of the box** (SRV-07/INF-31, INF-30, CLI-12). Fail-closed origins block `make dev` and e2e; CI is red; nothing type-checks the client.
4. **The Helm-installed operator cannot reconcile** (INF-01) and fights the Deployment controller (INF-02).
5. **The UI needs a design system** (UI-01 … UI-14, CLI-10, CLI-11). Ad-hoc styling, light-mode contrast failures on every primary button, inaccessible dialogs, no TV join instructions.

## Remediation log

Fixes are committed on this branch in themed commits; each registry row's status is updated as it lands.

| Commit | Scope |
|--------|-------|
| `6b70287` feat(ui): design-system foundation | Tokens, component classes, Modal/Toast/StatusPanel, contrast (UI-01/02/06/07/12/14) |
| `6c2e8ca` fix(server) | Crash-proof rooms, owned reconnects (reclaim keys), config/CORS (SRV-01 … SRV-24) |
| `2e0b37a` feat(client) | Connection lifecycle: saved sessions, backoff reconnect, close codes (CLI-01 … CLI-05, CLI-21/23/24/31/32) |
| `cce5811` fix(games) | BaseGame defers round-state sync until the round is set up; TV mid-round push (GX-03, GX-02 server half) |
| `c59a48b` fix(operator) | Helm RBAC, safe rollouts, secret-aware reconciles (INF-01 … INF-13) |
| `2f24748` fix(tts) | Room-scoped dedup, lease-safe cleanup, hardened API (INF-14 … INF-24) |
| `49f53d4` build | Node 22, pinned actions, CI/release, nginx cache + security headers, compose, mobile (INF-30 … INF-44, CLI-07) |
| `634ec15` docs | README, onboarding, AGENTS, env docs (DOC-01 … DOC-06) |
| `6fb7d00` fix(server) | Dev object-store credential warning, frozen shared tilemap, rooms/shared AGENTS.md (SRV-25 … SRV-29, DOC-07) |
| `0d9c953` `5793ead` `a3d8ce9` `3bec94c` fix(games) | All 18 game plugins, server + phone + TV, with regression tests (G03 … G45, GX-02/05/06/07/08/11) |
| `6a49e63` build(client) | svelte-check gate, strict icon colours, lint clean (CLI-06/12/14/29, INF-30) |
| `f1c2d2e` feat(ui) | Phone lobby, game cards, TV join screen with QR (UI-03 … UI-05/08 … UI-11/13, CLI-10/13/16/25/26/27) |
| `1f6e2bf` feat(ui) | Countdown, round end, scoreboard, game over, instructions (CLI-15/17/18/20, UI-06/07/12) |
| `acd893b` perf(client) | Lazy TV game chunks, loading/error states, DGC tile layer (CLI-08/09/27/28/29, G14-1) |
| `71f8700` feat(client) | Installable PWA shell, zoom only locked in-game, steadier music (CLI-19/27/28) |
| `f3a3d8e` docs | games/client AGENTS.md (DOC-07), registry statuses, `scripts/compress-music.sh` (CLI-30) |
| *(final)* e2e + perf | e2e specs for the stepper lobby, G11-3 scoring and new theme colours; static ambient backdrop; this summary |
| `ff12064` fix(ui) | Visual pass: TV podium layout, TV chrome fades during a round, readable icon initials |
| `8ef26d4` … `a1f070d` fix(games) | Independent review of the four game commits — 17 findings, see below |
| `ec6bd0a` `cbd58ed` fix(ui) | Game details sheet and dialogs render above the app chrome (`use:portal`); Wanted Ad portrait fits a phone |

## Independent review of the game fixes

The four game commits (`0d9c953`, `5793ead`, `a3d8ce9`, `3bec94c`, ~13k
lines written by parallel helpers) were each re-read by a separate reviewer
that had not written them. Every finding was checked against the code
before fixing; each fix has a regression test that fails on the old code.

| Game | Finding | Fix |
|------|---------|-----|
| Tap Speed | A match ending early (forfeit, leave, decided heat) left its end timer armed; it then cut the **next** match short after a few seconds | `f5ad0ad` |
| Grid Tap | A finished racer's phone blanked itself even when it was the rival's current target (G10-1 still broken), stranding the rival until the cap | `4870505` |
| Grid Tap | Lanes/colours were recomputed from the group after a drop, so results and resync showed the wrong colour | `4870505` |
| Hot Potato | G07-1 "self-offload" was not fixed: the holder could tap the target's name themselves. The credited player can now undo it with "Not me" from their own phone | `165966a` |
| Don't Get Caught | Bracket heats ranked a player caught out early as "absent", below an opponent whose phone was off all wave | `8ef26d4` |
| Don't Get Caught | Players with no heat in a wave still played and banked survival points | `8ef26d4` |
| Tier Ranking | A refresh during the category pick made entry (30 s) and ranking (90 s) wait out their timers | `06c4613` |
| Tier Ranking | Entry counter could read "3 / 2" after a drop | `06c4613` |
| All games | Seeds from `roomCode + round` repeated on Play Again and between the practice round and round 1 (Odd One Out's practice gave away round 1's odd player); News Broadcast could reuse a TTS idempotency key | `d0c9172` |
| Audio Overlay | Votes for a player who refreshed were rejected forever | `ab8da33` |
| Audio Overlay | A reconnect reset the GIF-search quota (bypassing G26-3) | `ab8da33` |
| Audio Overlay | The TV's second join-time state push stopped the clip that was playing | `ab8da33` |
| Lowball | Duplicate items in a Funny Messages grid once the catalogue ran out mid-pool | `eba0b95` |
| News Broadcast | A vote for a refreshed player was dropped silently and locked the voter's phone | `732ec28` |
| News Broadcast | A stage with nobody blocking the wait ended at once with no responses | `732ec28` |
| Paint Match | Submit total stayed stale after a leave or kick | `a1f070d` |

Message contracts, viewer-never-sends, handler cleanup and seeded RNG were
re-checked across all four commits and found sound.

**Visual pass.** A headless run plays a full game on a 390×844 phone and a
1280×720 TV in both themes, and a second run starts all 18 games with three
phones and a TV. It found: the TV podium clipped names and squeezed bars to
near-equal heights; the TV's floating chrome covered the map corner and timer
mid-round (it now fades after 3 s idle); fallback icon initials were navy on
indigo in light mode; and the game details sheet opened under the phone's
floating chrome; and the Wanted Ad poster portrait overflowed its frame on a
phone. All fixed (`ff12064`, `ec6bd0a`, `cbd58ed`).

## Final summary

**192 registry rows: all fixed**, plus 16 findings from the independent
review and 5 from the visual pass (above). The last one, CLI-30 (music bitrate), was
done with `scripts/compress-music.sh`: 13 background tracks re-encoded from
256–320 kbps to 128 kbps, so audio/ (and the client image and mobile bundle)
dropped from 91 MB to 45 MB. Decoded lengths are identical, so loops and cues
keep their timing.

| Check | At audit | Now |
|-------|----------|-----|
| Server vitest | 659 / 659 | 935 / 935 (276 new regression tests) |
| Client vitest | 54 / 54 | 69 / 69 |
| `tsc -p server/tsconfig.test.json` | 5 errors | 0 |
| `npm run lint` | 3 errors / 169 warnings | 0 errors / 445 warnings |
| `svelte-check` (client) | 101 errors | 0 errors, 0 warnings |
| Client build, main chunk | 741 KB | 382 KB (TV game screens are lazy chunks) |
| Playwright e2e | never ran in CI (blocked by the red lint/tsc gate) | 15 / 15 |

**Rendering performance:** the ambient backdrop was an 80px-blurred layer
that drifted forever under `backdrop-filter` panels, so every panel re-blurred
on every frame. In software-rendered Chromium that cost 56 → 10 fps on the
landing page, and it stalled the e2e suite. It is now a static radial
gradient that looks the same, and the e2e suite runs in 4.6 min instead of
13. Weak smart-TV and budget-phone GPUs benefit the same way.

Lint warnings rose because the new game tests use `any`-typed room stubs
(`@typescript-eslint/no-explicit-any` is a warning). None block CI.

**Follow-ups for a human:**
- Have a listen to a couple of the re-encoded tracks on the TV (CLI-30). The originals are in git history if any track sounds worse.
- Play a session on a real TV and real phones. The headless runs cover 1280×720 and 390×844 in both themes and start every game, but headless phones have no microphone or motion sensors, so Audio Overlay, Sound Replication, Camp Fire, Western Standoff and Word Build (6+ players) were only checked as far as their first screens.
- Try Hot Potato's new "Not me" button (`165966a`) with a group: it is a small rule change, so check it feels fair in play.
- Set `AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY` / `_SECRET_KEY` in production; the server now warns at startup if they are missing (SRV-25).

