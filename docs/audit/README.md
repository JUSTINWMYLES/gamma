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

Fixes are committed on this branch in themed commits; each registry row's status is updated as it lands. See the per-file tables for status and the final summary at the bottom of this file once complete.
