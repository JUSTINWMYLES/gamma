/**
 * e2e/playthrough/harness.ts
 *
 * Plays one game from the lobby to game_over with real browser pages:
 *
 *   - phone 1 hosts (setup wizard, picks the game, presses Start);
 *   - phones 2..N join with the room code and ready up;
 *   - a TV page joins as the display;
 *   - an observer (a colyseus.js view_screen client) records room state and
 *     every broadcast, which is what drivers decide from;
 *   - optional bots (colyseus.js player clients) fill out larger rooms.
 *
 * All pages live in one Chromium with a fake camera and microphone and
 * SwiftShader WebGL, so 3D and mic games run headless.
 *
 * The run records page errors, console errors and timeouts; the spec turns
 * those into test failures. With `shots`, it also screenshots the TV and
 * phones on every phase change (for reviewing animations and layouts).
 */
import fs from "fs";
import path from "path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { Client, type Room } from "colyseus.js";
import { writeFakeMic } from "./fakeMic";
import { sleep } from "./helpers";
import type { Bot, Ctx, Driver, Msg } from "./types";

// Follow the ports e2e/globalSetup.ts starts the stack on (E2E_*_PORT).
export const APP_URL = process.env.PLAYTHROUGH_APP_URL || `http://localhost:${process.env.E2E_CLIENT_PORT || "5173"}`;
export const SERVER_URL = process.env.PLAYTHROUGH_SERVER_URL || `ws://localhost:${process.env.E2E_SERVER_PORT || "2567"}`;
const HTTP_URL = SERVER_URL.replace(/^ws/, "http");

const NAMES = ["Avery", "Blake", "Casey", "Drew", "Emery", "Finley", "Gray", "Harper", "Indy", "Jules", "Kai", "Lane", "Milo", "Nico", "Oak", "Pax"];

/**
 * Console errors that say nothing about the game: missing favicons, DevTools
 * chatter, optional assets that 404 by design (e.g. no GIF or TTS service in
 * a test run), and Chromium running short of memory on small machines.
 * They are kept as warnings in the run's log.
 */
const BENIGN_CONSOLE = /favicon|DevTools|Failed to load resource.*(404|ERR_INSUFFICIENT_RESOURCES)/;

export interface RunOptions {
  /** Directory for timeline.log, final-state.json and screenshots. */
  out: string;
  theme: "dark" | "light";
  /** Screenshot every phase change (slow under SwiftShader: ~3 s a set). */
  shots: boolean;
  /** Echo the timeline to stdout. */
  verbose?: boolean;
}

export interface RunResult {
  /** The room reached game_over. */
  finished: boolean;
  /** Seconds from the start button to game_over (or to giving up). */
  seconds: number;
  /** Page errors, console errors and timeouts: each one fails the test. */
  errors: string[];
  /** Console noise ignored by BENIGN_CONSOLE. */
  warnings: string[];
  /** Players who joined but weren't in the room at game_over. */
  missingPlayers: string[];
}

/** Finish entrance animations and park looping ones, so screenshots are stable. */
async function freeze(p: Page) {
  await p
    .evaluate(() => {
      for (const a of document.getAnimations()) {
        try {
          const t = a.effect?.getComputedTiming();
          if (t && Number.isFinite(t.endTime)) a.finish();
        } catch {
          // Animation already gone.
        }
      }
    })
    .catch(() => {});
}

export async function runPlaythrough(driver: Driver, opts: RunOptions): Promise<RunResult> {
  fs.mkdirSync(opts.out, { recursive: true });
  const nPhones = driver.phones ?? 3;
  const nBots = driver.bots ?? 0;
  const timeoutMs = (driver.timeoutSec ?? 420) * 1000;
  const logFile = fs.createWriteStream(path.join(opts.out, "timeline.log"));
  const t0 = Date.now();
  let startedAt = 0;
  const log = (...parts: unknown[]) => {
    const line = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}] ${parts.join(" ")}`;
    logFile.write(line + "\n");
    if (opts.verbose) console.log(line);
  };
  const errors: string[] = [];
  const warnings: string[] = [];
  const ctx: Ctx = {
    state: {},
    msgs: {},
    mem: {},
    names: NAMES.slice(0, nPhones + nBots),
    code: "",
    t: () => Date.now() - t0,
    log,
    sessionOf: (name) => {
      for (const [id, p] of Object.entries(ctx.state.players || {})) if ((p as { name?: string }).name === name) return id;
      return null;
    },
  };

  let browser: Browser | undefined;
  let observer: Room | undefined;
  const botRooms: Room[] = [];
  const openPages: Array<{ name: string; page: Page }> = [];
  let botTimer: ReturnType<typeof setInterval> | undefined;
  let finished = false;
  // The room as it was when play stopped, taken before anyone leaves: the
  // observer keeps receiving patches while the bots disconnect.
  let finalState: Ctx["state"] = {};

  try {
    const micFile = driver.mic ? writeFakeMic(driver.mic, opts.out) : null;
    browser = await chromium.launch({
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--use-angle=swiftshader",
        "--enable-unsafe-swiftshader",
        ...(micFile ? [`--use-file-for-fake-audio-capture=${micFile}`] : []),
      ],
    });
    const b = browser;

    const newPage = async (name: string, viewport: { width: number; height: number }, scale: number, skipConsent: boolean) => {
      const c = await b.newContext({ viewport, deviceScaleFactor: scale, colorScheme: opts.theme, hasTouch: viewport.width < 600, isMobile: false });
      await c.grantPermissions(["microphone", "camera", "accelerometer", "gyroscope", "magnetometer"], { origin: APP_URL }).catch(() => {});
      await c.addInitScript(
        ([theme, skip]) => {
          try {
            localStorage.setItem("gamma-theme", theme);
            if (skip) localStorage.setItem("gamma-device-consent", "skipped");
          } catch {
            // Storage blocked: the app falls back to its defaults.
          }
        },
        [opts.theme, skipConsent] as const,
      );
      const p = await c.newPage();
      p.on("pageerror", (e) => {
        errors.push(`${name} pageerror: ${e.message}`);
        log(`!! ${name} pageerror ${e.message}`);
      });
      p.on("console", (m) => {
        if (m.type() !== "error") return;
        const text = `${name} console: ${m.text().slice(0, 300)}`;
        (BENIGN_CONSOLE.test(m.text()) ? warnings : errors).push(text);
        log(`!! ${text.slice(0, 200)}`);
      });
      p.setDefaultTimeout(15_000);
      return p;
    };

    const phoneSize = { width: 390, height: 844 };
    const phoneScale = driver.phoneScale ?? 2;
    const phones: Page[] = [];

    const waitForPhoneLobby = async (p: Page, label: string, maxMs = 15_000): Promise<{ ok: true } | { ok: false; reason: string }> => {
      const deadline = Date.now() + maxMs;
      while (Date.now() < deadline) {
        if (await p.getByTestId("phone-lobby").isVisible().catch(() => false)) {
          return { ok: true };
        }
        const skipConsent = p.locator("button:has-text('Skip for now')");
        if (await skipConsent.isVisible().catch(() => false)) {
          await skipConsent.click({ timeout: 2000 }).catch(() => {});
        }
        const joinErr = p.getByTestId("join-error");
        if (await joinErr.isVisible().catch(() => false)) {
          const text = ((await joinErr.textContent().catch(() => "")) || "").trim();
          const btnDisabled = await p.getByTestId("join-btn").isDisabled().catch(() => false);
          if (text && !btnDisabled) {
            return { ok: false, reason: `${label} join-error: ${text}` };
          }
        }
        await sleep(250);
      }
      const codeVal = await p.getByTestId("room-code-input").inputValue().catch(() => "n/a");
      const nameVal = await p.getByTestId("name-input").inputValue().catch(() => "n/a");
      const busy = await p.getByTestId("join-btn").isDisabled().catch(() => false);
      return { ok: false, reason: `${label} timed out waiting for phone-lobby (code=${JSON.stringify(codeVal)}, name=${JSON.stringify(nameVal)}, busy=${busy})` };
    };

    const joinPhoneToLobby = async (p: Page, label: string, playerName: string, code: string) => {
      await p.goto(APP_URL);
      await p.getByTestId("role-player-btn").click();
      await p.getByTestId("landing-join-btn").click();
      await p.getByTestId("join-screen").waitFor({ state: "visible", timeout: 15_000 });

      let lastReason = "unknown";
      for (let attempt = 1; attempt <= 3; attempt++) {
        // Re-verify inputs before every click in case focus/mount raced with fill.
        const codeInput = p.getByTestId("room-code-input");
        const nameInput = p.getByTestId("name-input");
        await codeInput.fill(code);
        await nameInput.fill(playerName);
        if ((await codeInput.inputValue().catch(() => "")).toUpperCase() !== code.toUpperCase()) {
          await codeInput.fill(code);
        }
        if ((await nameInput.inputValue().catch(() => "")) !== playerName) {
          await nameInput.fill(playerName);
        }
        await p.getByTestId("join-btn").click();
        const res = await waitForPhoneLobby(p, label, 15_000);
        if (res.ok) return;
        lastReason = res.reason;
        log(`retry ${attempt}/3: ${lastReason}`);
        if (attempt < 3) await sleep(800);
      }
      await p.screenshot({ path: path.join(opts.out, `join-failed-${label}.png`) }).catch(() => {});
      throw new Error(`Failed to join ${label} (${playerName}) to ${code}: ${lastReason}`);
    };

    // ── Host creates the room ──────────────────────────────────────────────
    const host = await newPage("p1", phoneSize, phoneScale, false);
    openPages.push({ name: "p1", page: host });
    phones.push(host);
    await host.goto(APP_URL);
    await host.getByTestId("role-player-btn").click();
    await host.getByTestId("landing-host-btn").click();
    await host.getByTestId("host-name-input").fill(NAMES[0]);
    await host.getByTestId("host-btn").click();
    await host.getByTestId("consent-dialog").waitFor({ timeout: 25_000 });
    await host.locator("button:has-text('Skip for now')").click();
    await host.locator("button:has-text('Together')").waitFor({ state: "visible", timeout: 15_000 });
    await host.locator("button:has-text('Together')").click();
    const activity = driver.activity ?? "full";
    if (activity === "none") {
      await host.getByTestId("setup-activity-none").waitFor({ state: "visible", timeout: 15_000 });
      await host.getByTestId("setup-activity-none").click();
    } else {
      const actBtn = host.locator(".setup-option", { hasText: activity === "full" ? "Full" : "Some" }).first();
      await actBtn.waitFor({ state: "visible", timeout: 15_000 });
      await actBtn.click();
    }
    await host.locator("button:has-text('TV, laptop')").waitFor({ state: "visible", timeout: 15_000 });
    await host.locator("button:has-text('TV, laptop')").click();
    await host.getByTestId("setup-colorblind-off").waitFor({ state: "visible", timeout: 15_000 });
    await host.getByTestId("setup-colorblind-off").click();
    await host.getByTestId("phone-lobby").waitFor({ timeout: 25_000 });
    ctx.code = ((await host.getByTestId("lobby-room-code").textContent()) || "").trim();
    log("room", ctx.code);

    // ── Observer + TV ──────────────────────────────────────────────────────
    const res = await fetch(`${HTTP_URL}/api/rooms/${ctx.code}`);
    if (!res.ok) throw new Error(`room lookup for ${ctx.code} failed: HTTP ${res.status}`);
    const { roomId } = (await res.json()) as { roomId: string };
    const obs = await new Client(SERVER_URL).joinById(roomId, { role: "view_screen" });
    observer = obs;
    obs.onStateChange((s) => {
      ctx.state = (s as { toJSON(): unknown }).toJSON();
    });
    obs.onMessage("*", (type, payload) => {
      ctx.msgs[String(type)] = { payload, at: ctx.t() } satisfies Msg;
      let s = "";
      try {
        s = JSON.stringify(payload) ?? "";
      } catch {
        // Unserialisable payload: log the type only.
      }
      log(`msg ${String(type)} ${s.length > 400 ? s.slice(0, 400) + "…" : s}`);
    });

    const tv = await newPage("tv", { width: 1280, height: 720 }, 1, true);
    openPages.push({ name: "tv", page: tv });
    await tv.goto(APP_URL);
    await tv.getByTestId("role-viewer-btn").click();
    for (let attempt = 1; attempt <= 2; attempt++) {
      await tv.fill('input[placeholder="ROOM CODE"]', ctx.code);
      await tv.click('button:has-text("Join as Display")');
      const ok = await tv.getByTestId("room-code").waitFor({ timeout: 20_000 }).then(() => true).catch(() => false);
      if (ok) break;
      if (attempt === 2) throw new Error(`TV failed to join room ${ctx.code}`);
      log(`retry ${attempt}/2: tv timed out waiting for room-code`);
      await sleep(800);
    }

    // ── Other phones ───────────────────────────────────────────────────────
    for (let i = 1; i < nPhones; i++) {
      const label = `p${i + 1}`;
      const p = await newPage(label, phoneSize, phoneScale, true);
      openPages.push({ name: label, page: p });
      await joinPhoneToLobby(p, label, NAMES[i], ctx.code);
      await p.getByTestId("ready-btn").click();
      phones.push(p);
    }

    // ── Bots ───────────────────────────────────────────────────────────────
    const bots: Bot[] = [];
    for (let i = 0; i < nBots; i++) {
      const room = await new Client(SERVER_URL).joinById(roomId, {
        role: "player",
        name: NAMES[nPhones + i],
        reclaimKey: `playthrough-bot-${i}-${Date.now()}`,
      });
      botRooms.push(room);
      const bot: Bot = { sessionId: room.sessionId, send: (type, payload) => room.send(type, payload ?? {}), last: {} };
      room.onMessage("*", (type, payload) => {
        bot.last[String(type)] = payload;
      });
      room.send("player_ready", {});
      bots.push(bot);
    }
    await sleep(800);

    // Bots act on their own clock so a slow page can't starve them. During
    // instructions they ready up (the phones tap "Got it" below).
    let botBusy = false;
    botTimer = setInterval(async () => {
      if (botBusy) return;
      botBusy = true;
      for (let i = 0; i < bots.length; i++) {
        try {
          if (ctx.state.phase === "instructions" && !ctx.mem[`__ready${i}`]) {
            bots[i].send("player_ready", {});
            ctx.mem[`__ready${i}`] = 1;
          }
          if (driver.bot) await driver.bot(bots[i], i, ctx);
        } catch (e) {
          log(`bot ${i} error ${(e as Error).message}`);
        }
      }
      botBusy = false;
    }, driver.botEveryMs ?? 300);

    if (driver.lobbyPhone) {
      for (let i = 0; i < phones.length; i++) {
        try {
          await driver.lobbyPhone(phones[i], i, ctx);
        } catch (e) {
          log(`lobbyPhone ${i} ${String((e as Error).message).split("\n")[0]}`);
        }
      }
    }

    // ── Pick and start the game ────────────────────────────────────────────
    const card = host.getByTestId(`game-card-${driver.game}`);
    await card.scrollIntoViewIfNeeded();
    await card.locator(".card-name").click();
    await sleep(700);
    if (driver.afterSelect) await driver.afterSelect(host, ctx);
    const modeDialog = host.getByTestId("mode-picker-dialog");
    if (await modeDialog.isVisible({ timeout: 300 }).catch(() => false)) {
      await modeDialog.locator('[data-testid^="mode-option-"]').first().click();
      await sleep(300);
    }
    await host.getByTestId("start-btn").click();
    startedAt = ctx.t();
    log("start", driver.game);

    // ── Play until game_over ───────────────────────────────────────────────
    let shotN = 0;
    const shoot = async (label: string, which: "all" | "tv" = "all") => {
      shotN++;
      const tag = `${String(shotN).padStart(3, "0")}-${label.replace(/[^a-z0-9_.-]+/gi, "_").slice(0, 60)}`;
      const pages = which === "tv" ? [tv] : [tv, ...phones.slice(0, driver.shootPhones ?? 3)];
      await Promise.all(
        pages.map(async (p, i) => {
          await freeze(p);
          await p.screenshot({ path: path.join(opts.out, `${tag}-${i === 0 ? "tv" : "p" + i}.png`) }).catch(() => {});
        }),
      );
      log("shot", tag);
    };
    const keyOf = () => {
      try {
        return driver.phaseKey ? driver.phaseKey(ctx) : `${ctx.state.phase}-r${ctx.state.currentRound}`;
      } catch {
        return String(ctx.state.phase);
      }
    };

    let lastKey = "";
    let lastFilm = 0;
    for (;;) {
      if (ctx.t() - startedAt > timeoutMs) {
        errors.push(`TIMEOUT: no game_over after ${driver.timeoutSec ?? 420} s (stuck at "${keyOf()}")`);
        log("TIMEOUT");
        await shoot("timeout");
        break;
      }
      if (ctx.state.phase === "game_over") {
        finished = true;
        if (opts.shots) {
          await sleep(2500);
          await shoot("game_over-final");
        }
        break;
      }
      const key = keyOf();
      if (key !== lastKey) {
        log("phase", key);
        lastKey = key;
        if (opts.shots) {
          await sleep(driver.settleMs ?? 900);
          await shoot(key);
        }
      } else if (opts.shots && driver.filmEvery && driver.filmWhen?.(ctx) && Date.now() - lastFilm > driver.filmEvery) {
        lastFilm = Date.now();
        await shoot(`${key}-film`, driver.filmPhones ? "all" : "tv");
      }
      await Promise.all(
        phones.map(async (p, i) => {
          try {
            const gotIt = p.locator('[data-testid="got-it-btn"]');
            if (ctx.state.phase === "instructions" && (await gotIt.count()) && (await gotIt.first().isVisible())) {
              await gotIt.first().click({ timeout: 800 }).catch(() => {});
            } else if (driver.phone) {
              await driver.phone(p, i, ctx);
            }
          } catch (e) {
            log(`phone ${i + 1} step error: ${String((e as Error).message).split("\n")[0]}`);
          }
        }),
      );
      await sleep(driver.tickMs ?? 250);
    }
  } catch (e) {
    errors.push(`HARNESS: ${String((e as Error).message).split("\n").slice(0, 6).join(" | ")}`);
    log("HARNESS ERROR", (e as Error).message);
    await Promise.all(
      openPages.map(async ({ name, page }) => {
        await page.screenshot({ path: path.join(opts.out, `error-${name}.png`) }).catch(() => {});
      }),
    );
  } finally {
    if (botTimer) clearInterval(botTimer);
    finalState = ctx.state;
    fs.writeFileSync(path.join(opts.out, "final-state.json"), JSON.stringify(finalState, null, 1));
    for (const r of botRooms) await r.leave().catch(() => {});
    await observer?.leave().catch(() => {});
    await browser?.close().catch(() => {});
  }

  const present = new Set(Object.values(finalState.players || {}).map((p) => (p as { name?: string }).name));
  const missingPlayers = finished ? ctx.names.filter((n) => !present.has(n)) : [];
  const seconds = Math.round((ctx.t() - startedAt) / 1000);
  log(
    finished ? "RESULT finished" : "RESULT did not finish",
    `${errors.length} errors, ${warnings.length} warnings, ${seconds} s${missingPlayers.length ? `, missing: ${missingPlayers.join(", ")}` : ""}`,
  );
  await new Promise<void>((r) => logFile.end(r));
  return { finished, seconds, errors, warnings, missingPlayers };
}
