/**
 * e2e/playthrough/playthrough.spec.ts
 *
 * One test per game: real phones, a TV and (for bigger rooms) socket bots
 * play from the lobby to game_over. A test fails if the game never reaches
 * game_over, if any page throws or logs a console error, or if a player has
 * dropped out of the room by the end.
 *
 *   npm run test:playthrough                        # every game (~90 min)
 *   npm run test:playthrough -- -g "tap-speed$"    # one game
 *   PLAYTHROUGH_SHOTS=1 npm run test:playthrough    # + screenshots of every phase
 *   PLAYTHROUGH_THEME=light npm run test:playthrough
 *
 * Run with playwright.playthrough.config.ts (the npm script does); the
 * default e2e config skips this folder.
 */
import fs from "fs";
import { expect, test } from "@playwright/test";
import { DRIVERS } from "./drivers";
import { runPlaythrough } from "./harness";

const theme = process.env.PLAYTHROUGH_THEME === "light" ? "light" : "dark";
const shots = process.env.PLAYTHROUGH_SHOTS === "1";

for (const [name, driver] of Object.entries(DRIVERS)) {
  test(name, async () => {
    const info = test.info();
    // The driver's game timeout, plus room setup and teardown.
    test.setTimeout(((driver.timeoutSec ?? 420) + 150) * 1000);
    info.annotations.push({ type: "game", description: driver.game });

    const out = info.outputPath();
    const result = await runPlaythrough(driver, { out, theme, shots, verbose: !!process.env.PLAYTHROUGH_VERBOSE });

    await info.attach("timeline.log", { path: `${out}/timeline.log`, contentType: "text/plain" });
    if (result.warnings.length) await info.attach("ignored console errors", { body: result.warnings.join("\n"), contentType: "text/plain" });
    if (!result.finished || result.errors.length) {
      for (const f of fs.readdirSync(out).filter((f) => f.endsWith(".png"))) await info.attach(f, { path: `${out}/${f}`, contentType: "image/png" });
    }
    info.annotations.push({ type: "duration", description: `${result.seconds} s` });

    expect(result.errors, "page errors, console errors and timeouts").toEqual([]);
    expect(result.finished, "the room reached game_over").toBe(true);
    expect(result.missingPlayers, "players who dropped out before game_over").toEqual([]);
  });
}
