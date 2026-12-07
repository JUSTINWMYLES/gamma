# Audit Registry — UI / Design (2026-12-06)

Part of the [2026-12-06 audit registry](./README.md). Severity: 🔴 critical · 🟠 high · 🟡 medium · 🔵 low.
Status: ☐ open · ✅ fixed · ⏭ deferred (reason given).

Method: headless-Chrome screenshots of every shell screen (phone 390×844, TV 1920×1080 and 1280×720) in dark and light themes, plus source review of `global.css`, `tailwind.config.cjs`, and the shell components.

| ID | Sev | Finding | Anchors | Status |
|----|-----|---------|---------|--------|
| UI-01 | 🟠 | No design system: every screen hand-rolls buttons/cards/inputs with different radii, heights, colors; `bg-indigo-600` hard-coded everywhere; no shared component classes. The app reads as several products. | all screens | ✅ (design system + shell/lobby/results refresh) |
| UI-02 | 🟡 | Typography: default `system-ui` stack with no type scale; the wordmark pulls Bebas Neue from Google Fonts **at runtime** (privacy leak, breaks offline in the Capacitor app, blocks a strict CSP). | `GammaTitle.svelte:25`; `global.css` body | ✅ |
| UI-03 | 🟠 | TV lobby has no join instructions: no URL, no QR code, no "join on your phone" copy — new players must be told verbally. No deep link (`?code=`) to pre-fill the join form. | `screens/viewer/LobbyScreen.svelte` | ✅ |
| UI-04 | 🟠 | TV lobby does not fit a 1280×720 viewport (common TV browser size): content is vertically centered inside `h-screen overflow-hidden`, so the room code is clipped off-screen. | `screens/viewer/LobbyScreen.svelte:29-34`; `App.svelte:497` | ✅ |
| UI-05 | 🟡 | Game cards: "Needs 2+ players" overlay text sits on top of the card title; card body text is 9.6 px; info button is 22 px; card is a `div role=button` containing a nested `<button>` (nested interactive). | `components/GameCardGrid.svelte` | ✅ |
| UI-06 | 🟡 | Floating shape background is drawn behind translucent cards (visual noise under text), never pauses for `prefers-reduced-motion`. | `components/FloatingBackground.svelte` | ✅ |
| UI-07 | 🟡 | Role select screen hard-codes its own dark/light colors in a `<style>` block instead of tokens; emoji-as-icon footer adds clutter. | `screens/RoleSelectScreen.svelte` | ✅ |
| UI-08 | 🟡 | Loading / connecting / reconnecting / error states are bare pulsing text with no structure or affordance. | `App.svelte:617-735` | ✅ |
| UI-09 | 🟡 | Chrome buttons (leave room, theme toggle) are 36 px — under the 44 px touch minimum. | `App.svelte:541`; `ThemeToggle.svelte` | ✅ |
| UI-10 | 🔵 | Viewer music attribution banner prints a raw URL and "ATTRIBUTIONS.md" to TV viewers. | `App.svelte:727-731` | ✅ |
| UI-11 | 🔵 | `index.html` hard-codes `#030712` html background, no `theme-color`, no web manifest / apple-touch-icon. | `client/app/index.html` | ✅ |
| UI-12 | 🔵 | No global `prefers-reduced-motion` handling (pulse/bounce/scale animations everywhere). | `global.css` | ✅ |
| UI-13 | 🔵 | Lobby: a full-width disabled "Pick a game" button occupies prime space and duplicates the heading. | `screens/player/LobbyScreen.svelte` | ✅ |
| UI-14 | 🔵 | Tailwind config duplicated at repo root with a stale content glob that scans `client/**/node_modules`. | `tailwind.config.cjs` | ✅ |
