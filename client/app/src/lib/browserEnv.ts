/**
 * client/app/src/lib/browserEnv.ts
 *
 * Browser/environment detection used to apply workarounds for specific
 * in-app browsers that render pages inside their own WKWebView.
 *
 * The Google app on iOS (Google Search app) has long-standing, web-side
 * unfixable layout/tap bugs when it opens a page in its in-app browser:
 *
 *  - It overlays its own toolbar over the top of the page, and fixed/absolute
 *    controls near it can sit under an invisible tap-blocking layer, so
 *    `position: fixed` buttons at the top never receive taps.
 *  - It miscalculates the viewport (`100vh` is larger than the visible area),
 *    which can make hit-testing diverge from the painted position for content
 *    inside nested `overflow` scroll containers.
 *
 * Plain in-flow, non-scroll content still works normally — so the workarounds
 * here move interactive controls out of the broken zones instead of fighting
 * the event delivery itself.
 *
 * The Google Search app identifies itself with a `GSA/<version>` token in the
 * user-agent string (on both iOS and Android).
 */

export function isGoogleInAppBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /GSA\/\d/i.test(navigator.userAgent);
}

/**
 * Whether the current browser is running on iOS (iPhone/iPad/iPod). Every iOS
 * browser — Safari, Chrome, the Google app, etc. — renders through WKWebView,
 * so WKWebView-level bugs apply across all of them.
 */
export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  // iPad Safari/Chrome default to a desktop UA (MacIntel) with touch support.
  // Without this, the iOS tap shim and all WKWebView workarounds never install
  // on iPads. (The GSA token survives in iPad UAs, so GSA-specific workarounds
  // still fire via isGoogleInAppBrowser().)
  if (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1) return true;
  return /iPhone|iPad|iPod/i.test(navigator.userAgent);
}

// ── TEMPORARY on-device tap diagnostic reporter ──────────────────────────────
//
// POSTs a small JSON event to the server's /__diag sink via navigator.sendBeacon
// — a fire-and-forget HTTP request that does NOT use the Colyseus WebSocket GSA
// drops, so it reaches the server even when the game's own WS misbehaves. The
// server appends it to diag-tap.log, which we read offline to see the exact point
// a tap breaks on a physical device. Reports ONLY on iOS (the device under test)
// so the laptop dev session stays quiet. Stripped once the tap issue is fixed.
//
// The body is sent as `text/plain` (not application/json): sendBeacon with a JSON
// content-type is a non-simple CORS request that triggers a preflight, which iOS
// Safari silently drops for cross-origin beacons (observed — the diag log stayed
// empty from a phone while curl preflight worked). text/plain is a CORS-simple
// request (no preflight); the server's /__diag route reads the raw body and
// JSON.parses it, so content-type doesn't matter there.
// HIGH/MEDIUM fix: the whole tap-diagnostic reporter is a TEMPORARY dev tool.
// Gate it behind import.meta.env.DEV so production builds never render the
// debug pill, never fire per-tap beacons, and never hit the hardcoded
// http://hostname:2567 dev port. Call sites in App.svelte / LobbyScreen.svelte
// go through reportDiag(), so this single gate covers them all.
const DIAG_ENABLED = import.meta.env?.DEV === true;

let diagSeq = 0;
export function reportDiag(ev: Record<string, unknown>): void {
  if (!DIAG_ENABLED) return; // never beacon in production builds
  if (typeof navigator === "undefined") return;
  if (!isIOS()) return; // keep laptop dev quiet
  if (typeof window === "undefined" || !window.location?.hostname) return;
  // Dev: the Colyseus server runs on the same host as the Vite dev page, port 2567.
  const url = `http://${window.location.hostname}:2567/__diag`;
  const body = JSON.stringify({ seq: ++diagSeq, ...ev });
  try {
    const sendBeacon = (navigator as unknown as { sendBeacon?: (url: string, b: Blob) => boolean }).sendBeacon;
    if (typeof sendBeacon === "function") {
      const ok = sendBeacon(url, new Blob([body], { type: "text/plain" }));
      if (ok) return;
    }
  } catch { /* fall through to fetch */ }
  try {
    void fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body, keepalive: true }).catch(() => {});
  } catch { /* diagnostic only */ }
}

/**
 * Shared counters written by the `use:tap` action (lib/tapAction.ts) and read by
 * the shim's diagnostic pill. `utH` = number of times use:tap's touchend handler
 * actually invoked `current()` — discriminates "the button's touchend fired and
 * called its handler" (utH increments) from "touches never reached the button"
 * (ts/te may increment but utH stays flat). Incremented BEFORE `current()` runs,
 * so a throwing handler still counts.
 */
export const tapDiagCounters = { utFires: 0 };

/** Short "TAG:text" label for an element, for diagnostic reporting. */
function tagText(el: Element | null): string {
  if (!el) return "-";
  const text = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 20);
  return `${el.tagName}${text ? ":" + text : ""}`;
}

// ── iOS 18.2+ WKWebView tap regression shim ───────────────────────────────────
//
// On iOS 18.2 and later, WKWebView can stop synthesizing `click` (and the
// related PointerEvent `pointerdown`) from a touch tap. The touch is still
// delivered — the element shows its `:active` highlight — but the `click`
// handler never runs, so buttons "highlight but never fire." Raw TouchEvents
// (`touchstart`/`touchend`) still fire. (WebKit regression tracked by Flutter:
// flutter/flutter#160900, flutter_inappwebview#2415.)
//
// This shim, installed only on iOS, watches for tap-shaped touch sequences and
// dispatches a synthetic `click` on the touched control via `el.click()`. To
// avoid double-firing on devices/interactions where the native click DOES fire,
// the native (isTrusted) click that follows a tap is suppressed for a short
// window. The synthetic click is untrusted, so it passes through untouched.
//
// It is a global fix: every <button>/<a>/[role=button]/label/checkbox/radio in
// the app starts working again without per-button changes.

// Guard on `window` (not module scope) so an HMR module reload does not
// re-register document-level listeners — they are anonymous and cannot be
// removed individually, so we install them exactly once per page lifetime.
const IOS_TAP_SHIM_FLAG = "_gammaIOSTapShimInstalled";

export function installIOSTapShim(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!isIOS()) return;
  if ((window as unknown as Record<string, boolean>)[IOS_TAP_SHIM_FLAG]) return;
  (window as unknown as Record<string, boolean>)[IOS_TAP_SHIM_FLAG] = true;

  // Report shim install + UA. If diag-tap.log shows this line after the user
  // reloads their phone, the fresh code loaded and the iOS path is active. If
  // it's absent, the phone is still serving a stale cached bundle.
  reportDiag({ ev: "shim_installed", ua: navigator.userAgent.slice(0, 160), gsa: isGoogleInAppBrowser() });

  const MOVE_TOLERANCE_PX = 10; // beyond this, the touch is a swipe/scroll, not a tap

  let startX = 0;
  let startY = 0;
  let tracking = false;

  // ── TEMPORARY DIAGNOSTIC (remove once the tap issue is resolved) ────────────
  // A small fixed pill at the top-center counts: ts (touchstart reached the
  // page), te (touchend reached the listener), tap (recognized as a tap on a
  // button), clk (synthetic click dispatched). Reading these after a tap tells
  // us exactly which link in the chain is broken on-device.
  let diagEl: HTMLDivElement | null = null;
  let tsCount = 0, teCount = 0, tapCount = 0, clkCount = 0, clkReachCount = 0;
  let synCount = 0, natCount = 0; // clicks that reached document: ours vs native
  let syntheticClick = false; // true while our target.click() is dispatching
  let targetHeardCount = 0; // did any listener on the tapped button actually fire?
  let lastTarget = "-"; // tag + text of the element the last tap resolved to
  let lastNatTarget = "-"; // tag of whatever a native click landed on
  // Raw touch landing spots: what element did the touch actually hit (before any
  // resolution)? A tap on the wizard buttons that lands on something else — an
  // invisible overlay, a sibling, the button's padding box, etc. — shows up here
  // and discriminates "touches never reached the button" from "the button fired
  // but the handler didn't advance the wizard."
  let lastTsTarget = "-"; // tag of the last touchstart target
  let lastTeTarget = "-"; // tag of the last touchend target
  function ensureDiag(): HTMLDivElement | null {
    if (!DIAG_ENABLED) return null; // no debug pill in production builds
    if (diagEl && document.body.contains(diagEl)) return diagEl;
    if (!document.body) return null;
    // On GSA, top:0 sits under the app's toolbar chrome and is unreadable
    // (the user could not see ts/te last time). Drop the pill below the GSA
    // chrome and let it wrap so every counter is visible in one read.
    const topInset = isGoogleInAppBrowser()
      ? "top:calc(env(safe-area-inset-top)+4.5rem)"
      : "top:0";
    const el = document.createElement("div");
    el.style.cssText =
      `position:fixed;${topInset};left:50%;transform:translateX(-50%);z-index:2147483647;background:#000;color:#0f0;font:11px/1.35 ui-monospace,monospace;padding:3px 6px;border-radius:6px;pointer-events:none;white-space:normal;max-width:96vw;text-align:center;`;
    el.textContent = "shim ready";
    document.body.appendChild(el);
    diagEl = el;
    return el;
  }
  function renderDiag(): void {
    const el = ensureDiag();
    if (!el) return;
    el.textContent =
      `shim | ts:${tsCount} te:${teCount} tap:${tapCount} clk:${clkCount} reach:${clkReachCount} syn:${synCount} nat:${natCount}` +
      ` utH:${tapDiagCounters.utFires} tH:${targetHeardCount}` +
      ` tsT:${lastTsTarget} teT:${lastTeTarget}` +
      ` → ${lastTarget} | nat→${lastNatTarget}`;
  }
  // Show "shim ready" as soon as the body exists (confirms the shim installed).
  if (document.body) ensureDiag();
  else document.addEventListener("DOMContentLoaded", () => { ensureDiag(); }, { once: true });

  // Native-click suppression + native detection (capture phase, fires first).
  // We let our own synthetic click through (guarded by `syntheticClick`) and
  // stop any native click within a short window after a tap so buttons don't
  // fire twice (e.g. our click opens a dialog, the native click then hits the
  // dialog backdrop and closes it). This replaces the earlier isTrusted-based
  // guard, which ate our own synthetic click when GSA reports el.click() as
  // trusted. `nat` is counted here even when suppressed, so we can confirm the
  // double-fire was happening.
  let suppressNativeUntil = 0;
  document.addEventListener(
    "click",
    (e) => {
      if (syntheticClick) return; // always let our synthetic click through
      // Native click — count it (even if we're about to suppress it).
      natCount++;
      const t = e.target as Element | null;
      lastNatTarget = t ? t.tagName : "?";
      if (performance.now() < suppressNativeUntil) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
      renderDiag();
    },
    { capture: true },
  );

  // Bubble-phase counter: clicks that made it all the way through the target's
  // own listeners to the document. With native suppressed, only our synthetic
  // click reaches here — so reach == syn, and reach:+1 implies the button's
  // on:click handler already ran.
  document.addEventListener(
    "click",
    () => {
      clkReachCount++;
      if (syntheticClick) synCount++;
      renderDiag();
    },
  );

  document.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) {
        tracking = false;
        return;
      }
      tracking = true;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      tsCount++;
      lastTsTarget = tagText(e.target);
      reportDiag({ ev: "ts", x: Math.round(startX), y: Math.round(startY), n: tsCount, target: tagText(e.target) });
      renderDiag();
    },
    { passive: true },
  );

  document.addEventListener(
    "touchend",
    (e) => {
      teCount++;
      lastTeTarget = tagText(e.target);
      renderDiag();
      if (!tracking) return;
      tracking = false;
      const t = e.changedTouches[0];
      if (!t) return;
      if (Math.hypot(t.clientX - startX, t.clientY - startY) > MOVE_TOLERANCE_PX) return;

      const CLICKABLE =
        "button, a, [role='button'], label, input[type='checkbox'], input[type='radio']";
      let target = (e.target as Element | null)?.closest?.(
        CLICKABLE,
      ) as HTMLElement | null;
      if (!target) {
        // GSA overlays an invisible tap-blocking layer over the top of the page
        // (its toolbar chrome). A touch there hits the overlay, so e.target is
        // the overlay and .closest() walks UP from it — it can never reach the
        // fixed leave/theme button that sits directly *beneath* the overlay.
        // document.elementsFromPoint returns the full hit-stack at the point
        // (front→back, including elements under the topmost one), so we can
        // reach the clickable control under GSA's overlay and dispatch its
        // click. This is what makes the top-left "leave" button fire on GSA.
        const stack =
          (document as Document & { elementsFromPoint?: (x: number, y: number) => Element[] })
            .elementsFromPoint?.(t.clientX, t.clientY) ?? [];
        for (const el of stack) {
          if ((el as HTMLElement | null)?.matches?.(CLICKABLE)) {
            target = el as HTMLElement;
            break;
          }
        }
      }
      // Hit-test-offset guard (GSA): GSA's hit-testing can diverge from the
      // painted position — e.target / elementsFromPoint may resolve to a
      // different element than the one the user sees and tapped, so the fast
      // path can click the wrong control (or none). getBoundingClientRect() and
      // the touch's clientX/clientY share the same (correct) coordinate space,
      // so when the resolved target's painted rect does NOT contain the tap
      // point, we re-resolve via rects instead. Fixed controls (leave/theme
      // buttons under GSA's toolbar overlay) match with a 12px pad (the leave
      // button's invisible `::before` hit-area extension); if no fixed control
      // matches, we search ALL clickables (in-flow setup buttons included) with
      // a tight 4px pad, picking the smallest matching rect (most specific) so a
      // tap that GSA mis-targeted still lands on the button the user actually
      // pressed. This runs only when the primary resolution missed, so correct
      // hit-testing (iOS Safari, and GSA when it gets it right) is untouched.
      const tapX = t.clientX, tapY = t.clientY;
      const containsTap = (el: Element | null, pad: number): boolean => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return tapX >= r.left - pad && tapX <= r.right + pad && tapY >= r.top - pad && tapY <= r.bottom + pad;
      };
      if (!containsTap(target, 4)) {
        const candidates = document.querySelectorAll<HTMLElement>(CLICKABLE);
        let best: HTMLElement | null = null;
        let bestArea = Infinity;
        // Pass 1: fixed controls (the documented offset/overlay case).
        for (const el of candidates) {
          if (getComputedStyle(el).position === "fixed" && containsTap(el, 12)) {
            const r = el.getBoundingClientRect();
            const area = r.width * r.height;
            if (area < bestArea) { bestArea = area; best = el; }
          }
        }
        // Pass 2: if no fixed control matched, search every clickable (in-flow
        // buttons too) with a tight pad. GSA's offset is not provably limited to
        // fixed elements, so this is the catch-all that makes a mis-targeted tap
        // on a setup button resolve to the button whose rect the finger is on.
        if (!best) {
          for (const el of candidates) {
            if (containsTap(el, 4)) {
              const r = el.getBoundingClientRect();
              const area = r.width * r.height;
              if (area < bestArea) { bestArea = area; best = el; }
            }
          }
        }
        if (best) target = best;
      }
      if (!target) {
        // Tap did not resolve to a clickable — record the raw target so we can
        // see what actually received the touch (e.g. an overlay, or a hit-test
        // offset landing on a sibling).
        const raw = e.target as Element | null;
        const rtext = (raw?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 16);
        lastTarget = `raw:${raw?.tagName ?? "?"}${rtext ? ":" + rtext : ""}`;
        renderDiag();
        return;
      }
      tapCount++;
      // Record what the tap resolved to: tag + a snippet of visible text. If
      // GSA's hit-testing is offset, this shows whether the tap landed on the
      // button the user thought they pressed or on a different element entirely.
      const text = (target.textContent || "").replace(/\s+/g, " ").trim().slice(0, 16);
      lastTarget = `${target.tagName}${text ? ":" + text : ""}`;
      const hasHandler = typeof (target as unknown as { __gammaTapHandler?: () => void }).__gammaTapHandler === "function";
      reportDiag({ ev: "te", x: Math.round(tapX), y: Math.round(tapY), resolved: lastTarget, hadHandler: hasHandler, tap: tapCount });
      renderDiag();

      // Cancel the browser's native click synthesis for this tap. On iOS Safari
      // (where the native click WOULD fire) this prevents a double-fire with our
      // synthetic one; on GSA's WKWebView (where native click never fires) it is
      // a no-op.
      e.preventDefault();
      // Fire the resolved control. Buttons that adopted the `use:tap` action
      // (client/app/src/lib/tapAction.ts) expose their handler on
      // `__gammaTapHandler` and stopPropagation on their OWN touchend for direct
      // touches — so for those we call the handler directly instead of
      // dispatching a click (which has no on:click listener and would risk a
      // double-fire on the next native click). This is what lets a fixed
      // `use:tap` button (e.g. the top-left leave button) fire even when GSA's
      // overlay intercepts the touch and the button's own touchend never runs —
      // the shim resolves the button via elementsFromPoint / the rect guard and
      // invokes its handler here. on:click buttons still get a synthetic
      // target.click(); the probe listener checks whether that click actually
      // invokes the target's own listeners (the tH counter).
      const tapHandler =
        (target as unknown as { __gammaTapHandler?: () => void }).__gammaTapHandler;
      if (typeof tapHandler === "function") {
        tapHandler();
      } else {
        let heard = false;
        const probe = () => { heard = true; };
        target.addEventListener("click", probe, { once: true });
        syntheticClick = true;
        target.click();
        syntheticClick = false;
        target.removeEventListener("click", probe); // no-op if it already fired
        if (heard) targetHeardCount++;
      }
      suppressNativeUntil = performance.now() + 350;
      clkCount++;
      renderDiag();
    },
    { passive: false },
  );
}

/** Teardown counterpart to `installIOSTapShim()` (used for HMR cleanup). */
export function teardownIOSTapShim(): void {
  // Listeners are anonymous and document-scoped; they vanish with the document
  // on a full reload. We intentionally do NOT clear the window guard on HMR,
  // because the old listeners are still armed and a re-install would double-
  // register. On HMR the shim simply stays armed from the first install.
}
