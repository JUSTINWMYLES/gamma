import { describe, expect, it } from "vitest";
import { ICON_NAMES, getIcon, iconColorVars, iconTileColor, isIconName } from "./icons";
import { gameMark } from "./gameMarks";
import { GAME_REGISTRY } from "../../../shared/types";
import { GAME_INSTRUCTIONS, getInstructionSlides } from "../../../shared/instructionSlides";

describe("icon set", () => {
  it("every icon has a drawing and at least one colour", () => {
    for (const name of ICON_NAMES) {
      const icon = getIcon(name);
      expect(icon.parts.length, name).toBeGreaterThan(0);
      expect(icon.colors.length, name).toBeGreaterThan(0);
      expect(iconColorVars(name), name).toContain(`--c1:${icon.colors[0]}`);
      expect(iconTileColor(name), name).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("every game in the registry has its own mark", () => {
    for (const game of GAME_REGISTRY) {
      const mark = gameMark(game.id);
      expect(mark, game.id).toBe(`mark-${game.id.replace(/^registry-\d+-/, "")}`);
      expect(isIconName(mark)).toBe(true);
    }
  });

  it("a game without a mark falls back to the dice", () => {
    expect(gameMark("registry-99-not-a-game")).toBe("dice");
  });

  it("every instruction slide names a known icon and opens with its game's mark", () => {
    const gameIds = Object.keys(GAME_INSTRUCTIONS);
    expect(gameIds.length).toBe(GAME_REGISTRY.length);
    for (const gameId of gameIds) {
      for (const [mode, slides] of Object.entries(GAME_INSTRUCTIONS[gameId])) {
        slides?.forEach((slide, i) => {
          expect(isIconName(slide.icon), `${gameId} ${mode} slide ${i + 1}: ${slide.icon}`).toBe(true);
          if (i === 0) expect(slide.icon, `${gameId} ${mode}`).toBe(gameMark(gameId));
        });
      }
    }
    expect(isIconName(getInstructionSlides("registry-99-not-a-game")[0].icon)).toBe(true);
  });
});
