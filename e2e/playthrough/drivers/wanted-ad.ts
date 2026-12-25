// Wanted Ad (2 rounds, 3 phones + 3 bots, so the wall holds 6 posters).
//  - Outlaws: phone 1 names and describes one, picks a background and draws a
//    hat, eyes and a moustache; phone 2 draws a face with another brush colour;
//    phone 3 sends just a name and a single dot.
//  - Posters: phones fill the bounty and reason (phone 2 rewrites the
//    condition, phone 3 leaves the reason empty).
//  - Votes: tap a numbered tile, then "Submit vote for #N".
// Bots invent outlaws, write posters and vote over the socket.
import type { Page } from "@playwright/test";
import { fillIf, latest, setRounds, visible } from "../helpers";
import type { Ctx, Driver } from "../types";

const ROOT = '[data-testid="wanted-ad-player"]';
const T = (id: string) => `${ROOT} [data-testid="${id}"]`;
const NAMES = [["Dusty Biscuit Jr.", "Calamity Jam", "Two-Spoon Pete"], ["Mad Maxine Mule", "The Gravy Kid", "Tumbleweed Tim"]];
const DESCS = [
  ["Steals pies off windowsills, then leaves a polite note.", "Robbed the stagecoach of its jam supply.", ""],
  ["Rides a mule backwards to confuse the posse.", "Puts gravy on everything, including horses.", ""],
];
const BOUNTY = ["Three horses and a warm pie", "$4,500 and a used spittoon", "A warm pie"];
const REASON = ["Swapped the town bell for a kazoo and played it at dawn.", "Taught the sheriff's horse to say no.", ""];
type Pt = [number, number];
// Strokes on the portrait canvas in 0..1 box coordinates; one stroke a tick.
const ART: Pt[][][] = [
  [[[0.2, 0.32], [0.8, 0.32]], [[0.32, 0.32], [0.36, 0.14], [0.64, 0.14], [0.68, 0.32]], [[0.38, 0.5]], [[0.62, 0.5]], [[0.3, 0.7], [0.42, 0.64], [0.5, 0.67], [0.58, 0.64], [0.7, 0.7]]],
  [[[0.5, 0.2], [0.74, 0.32], [0.8, 0.55], [0.66, 0.78], [0.5, 0.82], [0.34, 0.78], [0.2, 0.55], [0.26, 0.32], [0.5, 0.2]], [[0.4, 0.48]], [[0.6, 0.48]], [[0.38, 0.66], [0.5, 0.72], [0.62, 0.66]]],
  [[[0.5, 0.5]]],
];
async function draw(p: Page, pts: Pt[]) {
  const cv = p.locator(`${ROOT} [aria-label="Player icon drawing canvas"]`).first();
  await cv.scrollIntoViewIfNeeded({ timeout: 800 }).catch(() => {});
  const b = await cv.boundingBox().catch(() => null);
  if (!b) return;
  const at = ([x, y]: Pt): Pt => [b.x + b.width * x, b.y + b.height * y];
  await p.mouse.move(...at(pts[0]));
  await p.mouse.down();
  for (let s = 1; s < pts.length; s++) await p.mouse.move(...at(pts[s]), { steps: 4 });
  await p.mouse.up();
}
// A tiny face (two eyes and a frown) in the IconDesign format the phone serializes.
const BOT_PORTRAIT = (i: number) =>
  JSON.stringify({
    version: 1,
    bgColor: ["#f59e0b", "#14b8a6", "#ef4444"][i % 3],
    stickers: [],
    text: null,
    strokes: [
      { color: "#111111", size: 6, points: [{ x: 38, y: 42 }, { x: 39, y: 43 }] },
      { color: "#111111", size: 6, points: [{ x: 62, y: 42 }, { x: 63, y: 43 }] },
      { color: "#111111", size: 4, points: [{ x: 35, y: 70 }, { x: 50, y: 62 }, { x: 65, y: 70 }] },
    ],
  });
const MSGS = ["wa_character_creation_start", "wa_submission_start", "wa_reveal_poster", "wa_voting_start", "wa_round_result", "round_skipped"];
const last = (c: Ctx) => latest(c.msgs, MSGS).type;
const since = (c: Ctx, m: string) => (c.msgs[m] ? c.t() - c.msgs[m].at : -1);

export const wantedAd: Driver = {
  game: "registry-28-wanted-ad",
  phones: 3,
  bots: 3,
  botEveryMs: 500,
  timeoutSec: 600,
  phaseKey: (c) => {
    const l = last(c);
    const sub = c.state.phase === "in_round" ? l.replace("wa_", "") + (l === "wa_reveal_poster" ? "-" + (c.msgs.wa_reveal_poster.payload?.index ?? "") : "") : "";
    return `${c.state.phase}-r${c.state.currentRound}-${sub}`;
  },
  settleMs: 800,
  filmEvery: 4000,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round" && ["wa_character_creation_start", "wa_submission_start", "wa_voting_start", "wa_round_result"].includes(last(c)),
  async afterSelect(host) {
    await setRounds(host, 2);
  },
  bot(rm, i, c) {
    if (c.state.phase !== "in_round") return;
    const r = c.state.currentRound;
    const l = last(c);
    const after = (key: string, ms: number) => {
      if (c.mem[key] == null) c.mem[key] = c.t();
      return c.t() - c.mem[key] >= ms;
    };
    if (l === "wa_character_creation_start" && !c.mem[`bc${i}-${r}`] && after(`bct${i}-${r}`, 5000 + i * 3000)) {
      c.mem[`bc${i}-${r}`] = 1;
      rm.send("game_input", {
        action: "wa_submit_character",
        characterName: ["Snake-Oil Sal", "Doc Holliday's Cousin", "Kid Kettlecorn"][i],
        characterDescription: ["Sells tonic that is mostly pond.", "Claims to be a dentist.", "Robs saloons for popcorn."][i],
        portraitDesign: BOT_PORTRAIT(i),
      });
    }
    if (l === "wa_submission_start" && rm.last.wa_assignment && !c.mem[`bp${i}-${r}`] && after(`bpt${i}-${r}`, 6000 + i * 4000)) {
      c.mem[`bp${i}-${r}`] = 1;
      rm.send("game_input", {
        action: "wa_submit_poster",
        condition: "Dead or Alive",
        bounty: ["A barrel of pickles", "$12 and a harmonica", "One (1) good horse"][i],
        reason: ["Cheated at checkers against a mule.", "Stole the town's only clock.", "Replaced every hat in town with a pie tin."][i],
      });
    }
    const voting = rm.last.wa_voting_start;
    if (l === "wa_voting_start" && voting && !c.mem[`bv${i}-${r}`] && after(`bvt${i}-${r}`, 3000 + i * 1500)) {
      c.mem[`bv${i}-${r}`] = 1;
      const others = ((voting.posters || []) as { authorId: string }[]).filter((p) => p.authorId !== rm.sessionId);
      if (others.length) rm.send("game_input", { action: "wa_vote", targetAuthorId: others[(i + r) % others.length].authorId });
    }
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const r: number = c.state.currentRound;
    const ri = (r - 1) % 2;
    const l = last(c);
    if (l === "wa_character_creation_start") {
      if (since(c, l) < [1000, 2500, 6000][i]) return;
      if (!(await visible(p, T("wa-submit-character")))) return;
      const k = `ch${i}-${r}`;
      const step: number = (c.mem[k] = c.mem[k] || 0);
      const plan = ["name", ...(DESCS[ri][i] ? ["desc"] : []), ...(i < 2 ? ["bg"] : []), ...(i === 1 ? ["brush"] : []), ...ART[i].map((_, j) => "art" + j), "send"];
      const act = plan[Math.min(step, plan.length - 1)];
      if (act === "name") await fillIf(p, `${ROOT} input[placeholder="Dusty Biscuit"]`, NAMES[ri][i]);
      else if (act === "desc") await fillIf(p, `${ROOT} textarea[placeholder^="Pie thief"]`, DESCS[ri][i]);
      else if (act === "bg") await p.locator(`${ROOT} .grid.grid-cols-6 > button`).nth(i * 2 + ri).click({ timeout: 800 }).catch(() => {});
      else if (act === "brush") await p.locator(`${ROOT} .flex.gap-2.flex-wrap > button`).nth(1).click({ timeout: 800 }).catch(() => {}); // dark ink
      else if (act.startsWith("art")) await draw(p, ART[i][Number(act.slice(3))]);
      else await p.locator(T("wa-submit-character")).click({ timeout: 800 }).catch(() => {});
      c.mem[k] = step + 1;
      return;
    }
    if (l === "wa_submission_start") {
      if (since(c, l) < [1500, 2500, 4000][i]) return;
      if (!(await visible(p, T("wa-submit-poster")))) return;
      const k = `po${i}-${r}`;
      const step: number = (c.mem[k] = c.mem[k] || 0);
      const plan = [...(i === 1 ? ["cond"] : []), "bounty", ...(REASON[i] ? ["reason"] : []), "pin"];
      const act = plan[Math.min(step, plan.length - 1)];
      if (act === "cond") await fillIf(p, `${ROOT} input[placeholder="Dead or Alive"]`, "Alive, Preferably Hungry");
      else if (act === "bounty") await fillIf(p, `${ROOT} input[placeholder^="Three horses"]`, BOUNTY[i]);
      else if (act === "reason") await fillIf(p, `${ROOT} textarea[placeholder^="Hijacked"]`, REASON[i]);
      else await p.locator(T("wa-submit-poster")).click({ timeout: 800 }).catch(() => {});
      c.mem[k] = step + 1;
      return;
    }
    if (l === "wa_voting_start") {
      if (since(c, l) < [1200, 2400, 3600][i]) return;
      const k = `vo${i}-${r}`;
      const step: number = (c.mem[k] = c.mem[k] || 0);
      if (step >= 2) return;
      if (step === 0) {
        const tiles = p.locator(T("wa-vote-tile"));
        const n = await tiles.count().catch(() => 0);
        if (!n) return;
        await tiles.nth((i + r) % n).click({ timeout: 800 }).catch(() => {});
      } else {
        // The confirm sheet is portaled to <body>, outside ROOT.
        const ok = await p.locator('[data-testid="wa-vote-confirm"]').click({ timeout: 800 }).then(() => true).catch(() => false);
        if (!ok) return;
      }
      c.mem[k] = step + 1;
    }
  },
};
