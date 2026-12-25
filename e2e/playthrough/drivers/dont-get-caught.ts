// Don't Get Caught (2 rounds of 30 s): 2 phones sneak with the floating
// joystick (press anywhere in the stick zone, drag, hold); bot 1 walks into the
// nearest guard's beam to provoke a chase and a catch; bot 2 heads for coins.
import { clickIf, setTime } from "../helpers";
import type { Driver } from "../types";

const DIRS: [number, number][] = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
interface Point {
  x: number;
  y: number;
}

export const dontGetCaught: Driver = {
  game: "registry-14-dont-get-caught",
  phones: 2,
  bots: 2,
  botEveryMs: 100,
  timeoutSec: 420,
  filmEvery: 4000,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round",
  async afterSelect(host) {
    for (let k = 0; k < 4; k++) await clickIf(host, 'button[aria-label="Fewer rounds"]');
    await clickIf(host, 'button[aria-label="More rounds"]'); // 2 rounds
    await setTime(host, 30);
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const zone = p.locator('[data-testid="dgc-stick-zone"]').first();
    if (!(await zone.count())) return;
    const b = await zone.boundingBox().catch(() => null);
    if (!b) return;
    const k = (c.mem["j" + i] = (c.mem["j" + i] || 0) + 1);
    const [dx, dy] = DIRS[(Math.floor(k / 3) + i * 3) % DIRS.length];
    const cx = b.x + b.width * (0.35 + 0.3 * i);
    const cy = b.y + b.height * 0.55;
    await p.mouse.move(cx, cy);
    await p.mouse.down();
    await p.mouse.move(cx + dx * 45, cy + dy * 45, { steps: 3 });
    await p.waitForTimeout(800);
    await p.mouse.up();
  },
  bot(r, i, c) {
    if (c.state.phase !== "in_round") return;
    const me: Point | undefined = c.state.dgcPlayers?.[r.sessionId];
    if (!me || me.x < 0) return;
    const nearest = <T extends Point>(list: T[]) => {
      let best: T | null = null;
      let bd = Infinity;
      for (const t of list) {
        const d = (t.x - me.x) ** 2 + (t.y - me.y) ** 2;
        if (d < bd) {
          bd = d;
          best = t;
        }
      }
      return best;
    };
    let target: Point;
    if (i === 0) {
      const g = nearest(Object.values(c.state.guards || {}) as (Point & { facingAngle?: number })[]);
      if (!g) return;
      target = { x: g.x + Math.cos(g.facingAngle || 0) * 2, y: g.y + Math.sin(g.facingAngle || 0) * 2 };
    } else {
      const coin = nearest(((r.last.dgc_coins?.coins || []) as (Point & { taken?: boolean })[]).filter((k) => !k.taken));
      if (!coin) return;
      target = coin;
    }
    const vx = target.x - me.x;
    const vy = target.y - me.y;
    const len = Math.hypot(vx, vy);
    if (len > 0.05) r.send("game_input", { action: "move", dx: vx / len, dy: vy / len });
  },
};
