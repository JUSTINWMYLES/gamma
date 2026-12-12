/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";
import GameOverScreen from "./GameOverScreen.svelte";
import { DEFAULT_PLAYER_STATE, type PlayerState } from "../../../../shared/types";

const players = (n: number): PlayerState[] =>
  Array.from({ length: n }, (_, i) => ({ ...DEFAULT_PLAYER_STATE, id: `p${i}`, name: `Player ${i + 1}`, score: 1000 - i * 10, isConnected: true }));

describe("TV GameOverScreen", () => {
  let target: HTMLElement | null = null;
  let component: GameOverScreen | null = null;
  const mount = (n: number) => {
    target = document.createElement("div");
    document.body.appendChild(target);
    component = new GameOverScreen({ target, props: { sortedPlayers: players(n) } });
    return target;
  };
  afterEach(() => { component?.$destroy(); target?.remove(); component = null; target = null; });

  it("lists only the players below the podium, so nobody appears twice", () => {
    const t = mount(4);
    expect(t.querySelectorAll(".podium-col")).toHaveLength(3);
    const tiles = [...t.querySelectorAll(".rest-tile")];
    expect(tiles).toHaveLength(1);
    expect(tiles[0].textContent).toContain("#4");
    expect(tiles[0].textContent).toContain("Player 4");
    expect(t.querySelector(".more")).toBeNull();
  });

  it("caps the list at two rows of tiles and counts the rest, since a TV can't scroll", () => {
    const t = mount(16);
    expect(t.querySelectorAll(".rest-tile")).toHaveLength(6);
    expect(t.querySelector(".more")?.textContent).toContain("+7 more");
  });

  it("calls teammates sharing the top score a team win, not a tie", () => {
    target = document.createElement("div");
    document.body.appendChild(target);
    const ps = players(5).map((p, i) => ({ ...p, score: i < 3 ? 300 : 50, teamName: i < 3 ? "Team A" : "Team B" }));
    component = new GameOverScreen({ target, props: { sortedPlayers: ps } });
    expect(target.querySelector("h1")?.textContent).toContain("Team A wins!");
    expect(target.querySelector('[data-testid="game-over-team-members"]')?.textContent).toContain("Player 1 · Player 2 · Player 3");
  });

  it("still calls a tie between players on different teams a tie", () => {
    target = document.createElement("div");
    document.body.appendChild(target);
    const ps = players(4).map((p, i) => ({ ...p, score: i < 2 ? 300 : 50, teamName: i === 0 ? "Team A" : "Team B" }));
    component = new GameOverScreen({ target, props: { sortedPlayers: ps } });
    expect(target.querySelector("h1")?.textContent).toContain("Player 1 & Player 2 tie for the win!");
  });

  it("shows just the podium for three players", () => {
    const t = mount(3);
    expect(t.querySelector(".rest")).toBeNull();
    expect(t.querySelector(".podium.with-rest")).toBeNull();
  });
});
