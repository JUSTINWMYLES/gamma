// Escape Maze (individual): phone 1 and bot 1 solve the maze by BFS (phone via
// the tap zone, bot via raw moves); phone 2 wanders; bot 2 is slow but solves.
import { visible } from "../helpers";
import type { Ctx, Driver } from "../types";

type Dir = "up" | "down" | "left" | "right";
interface Maze {
  width: number;
  height: number;
  /** Row-major; 0 = wall. */
  tiles: number[];
  exitX: number;
  exitY: number;
}
interface Pos {
  id: string;
  x: number;
  y: number;
  escaped?: boolean;
}

const STEP: Record<Dir, [number, number]> = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };

/** First step of a shortest path to the exit, or null. */
function bfsNext(m: Maze, sx: number, sy: number): Dir | null {
  const W = m.width;
  const key = (x: number, y: number) => y * W + x;
  const prev = new Map<number, { from: number; dir: Dir } | null>([[key(sx, sy), null]]);
  const queue: [number, number][] = [[sx, sy]];
  while (queue.length) {
    const [x, y] = queue.shift()!;
    if (x === m.exitX && y === m.exitY) {
      let k = key(x, y);
      while (prev.get(k) && prev.get(k)!.from !== key(sx, sy)) k = prev.get(k)!.from;
      return prev.get(k)?.dir ?? null;
    }
    for (const [dir, [dx, dy]] of Object.entries(STEP) as [Dir, [number, number]][]) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= m.height || m.tiles[key(nx, ny)] === 0 || prev.has(key(nx, ny))) continue;
      prev.set(key(nx, ny), { from: key(x, y), dir });
      queue.push([nx, ny]);
    }
  }
  return null;
}

const maze = (c: Ctx): Maze | undefined => c.msgs.maze_generated?.payload;
const posOf = (c: Ctx, id: string | null): Pos | undefined => ((c.msgs.maze_positions?.payload?.positions || []) as Pos[]).find((p) => p.id === id);

export const escapeMaze: Driver = {
  game: "registry-04-escape-maze",
  phones: 2,
  bots: 2,
  botEveryMs: 140,
  timeoutSec: 480,
  filmEvery: 4000,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round",
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const zone = await visible(p, '[data-testid="maze-tap-zone"]');
    const m = maze(c);
    if (!zone || !m) return;
    const me = posOf(c, c.sessionOf(c.names[i]));
    if (!me || me.escaped) return;
    const dirs: Dir[] = ["up", "down", "left", "right"];
    const dir = i === 0 ? bfsNext(m, me.x, me.y) : dirs[Math.floor((c.t() / 700) % 4)];
    if (!dir) return;
    const b = await zone.boundingBox();
    if (!b) return;
    const pt = { up: [0.5, 0.08], down: [0.5, 0.92], left: [0.08, 0.5], right: [0.92, 0.5] }[dir];
    // A tap: mousedown starts hold-to-repeat, so release straight away.
    await p.mouse.move(b.x + b.width * pt[0], b.y + b.height * pt[1]);
    await p.mouse.down();
    await p.waitForTimeout(60);
    await p.mouse.up();
  },
  bot(r, i, c) {
    if (c.state.phase !== "in_round") return;
    const m = maze(c);
    if (!m) return;
    if (i === 1 && (c.mem.slow = (c.mem.slow || 0) + 1) % 3) return;
    const me = posOf(c, r.sessionId);
    if (!me || me.escaped) return;
    const dir = bfsNext(m, me.x, me.y);
    if (dir) r.send("game_input", { action: "move", direction: dir });
  },
};
