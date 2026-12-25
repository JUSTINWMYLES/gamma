// Lowball Marketplace, 3 phones + 5 bots, 3 rounds, in both modes.
//
// Classic: phone 1 reads the clue chips and bids just over its estimate of the
// reserve, phone 2 lowballs at 20% (and sits out round 3, so the bidding timer
// runs out), phone 3 bids a safe 75% late. Bots bid 15–90% at staggered times.
//
// Funny Messages: phones open a listing (phone 3 backs out once), write to the
// seller and send, react during the reveal, then vote in two steps (select a
// ballot card, then "Lock in"). Bots pick, write, react and vote too.
import type { Page } from "@playwright/test";
import { clickIf, clickText, fillIf, latest, setRange, setRounds, visible } from "../helpers";
import type { Bot, Ctx, Driver } from "../types";

const ROOT = '[data-testid="lowball-marketplace"]';
const T = (id: string) => `${ROOT} [data-testid="${id}"]`;
// Public clue value → price multiplier (what an experienced player learns from the chips).
const CLUE: Record<string, number> = {
  "Mint / Sealed": 1.4, Excellent: 1.2, Good: 1.0, "Fair — Some Wear": 0.75, "Rough — Cosmetic Damage": 0.55, "For Parts Only": 0.3,
  "Premium Brand": 1.35, "Name Brand": 1.1, "Generic / Off-Brand": 0.8, "Unbranded / Homemade": 0.6, Knockoff: 0.45,
  "Trending — High Demand": 1.3, "Steady Demand": 1.0, "Niche Interest": 0.8, "Nobody Wants This": 0.55,
  "Brand New": 1.25, "Like New (< 1 year)": 1.1, "1-3 Years Old": 0.9, "Vintage (5-20 years)": 0.85, "Antique (20+ years)": 1.15,
  "Comes With Accessories": 1.15, "Original Box & Manual": 1.1, "No Extras": 0.95, "Missing Parts": 0.7,
};
const MESSAGES = [
  ["Is the haunting included or is that extra?", "Will you take three exposed AA batteries and a hug?", "My cat saw this listing and started crying. Price drop?"],
  ["I can pay in vintage coupons. Mostly expired.", "Can you hold it until my lottery numbers come in?", "Does it come with the previous owner's vibes?"],
  ["Final offer: one firm handshake and a compliment.", "Asking for a friend. The friend is me. $4?", "I will name my firstborn after this item for 10% off."],
];
const BOT_LINES = [
  "Would you accept exposure on my podcast (12 listeners)?",
  "I see the asking price. I raise you: no.",
  "Can I pay you in emotional support?",
  "My budget is a strongly worded email.",
  "Is the price negotiable if I cry a little?",
  "I'll trade you a slightly used library card.",
];
const CLASSIC = ["item_listing", "reveal_start", "round_result", "round_skipped"];
const FM = ["fm_browse_start", "fm_reveal_entry", "fm_voting_start", "fm_result", "round_skipped"];
const since = (c: Ctx, m: string) => (c.msgs[m] ? c.t() - c.msgs[m].at : -1);

async function classicPhone(p: Page, i: number, c: Ctx) {
  if (latest(c.msgs, CLASSIC).type !== "item_listing") return;
  const slider = T("lb-offer-slider");
  if (!(await visible(p, slider))) return;
  const r = c.state.currentRound;
  const k = `bid${i}-${r}`;
  if (i === 1 && r === 3) return; // phone 2 sits this one out
  if (since(c, "item_listing") < [1500, 2500, 7000][i]) return;
  if (!c.mem[k]) {
    let pct: number;
    if (i === 0) {
      const traits: { value: string }[] = c.msgs.item_listing.payload?.characteristics || [];
      const est = Math.min(0.95, traits.reduce((a, t) => a * (CLUE[t.value] ?? 1), 1));
      pct = Math.ceil(est * 100 * 1.06);
    } else {
      pct = i === 1 ? 20 : 75;
    }
    const ask: number = c.msgs.item_listing.payload?.askingPrice || 100; // the slider is in dollars
    await setRange(p, slider, Math.round((ask * Math.max(5, Math.min(95, pct))) / 100));
    c.mem[k] = 1; // let the slider value render for a tick
    return;
  }
  await clickIf(p, `${T("lb-place-bid")}:not([disabled])`);
}

async function fmPhone(p: Page, i: number, c: Ctx) {
  const l = latest(c.msgs, FM).type;
  const r = c.state.currentRound;
  if (l === "fm_browse_start") {
    const k = `fm${i}-${r}`;
    const step: number = (c.mem[k] = c.mem[k] || 0);
    if (since(c, l) < [1500, 3000, 4500][i]) return;
    if (await visible(p, T("lb-fm-sent"))) return;
    if (await visible(p, T("lb-fm-textarea"))) {
      // Writing view.
      if (await fillIf(p, T("lb-fm-textarea"), MESSAGES[(r - 1) % 3][i])) return;
      await clickIf(p, `${T("lb-fm-send")}:not([disabled])`);
      return;
    }
    if (await visible(p, T("lb-fm-pick-btn"))) {
      // Listing detail.
      if (i === 2 && !c.mem[k + "back"]) {
        c.mem[k + "back"] = 1;
        await clickText(p, /Back/, `${T("lb-fm-detail")} button`);
        return;
      }
      await clickIf(p, T("lb-fm-pick-btn"));
      return;
    }
    const cards = p.locator(T("lb-fm-item"));
    const n = await cards.count().catch(() => 0);
    if (!n) return;
    await cards.nth(([0, 5, 10][i] + step * 3 + r) % n).click({ timeout: 800 }).catch(() => {});
    c.mem[k] = step + 1;
    return;
  }
  if (l === "fm_reveal_entry") {
    const k = `fr${i}-${c.msgs.fm_reveal_entry.at}`;
    const n: number = (c.mem[k] = c.mem[k] || 0);
    if (n >= 3 + i || since(c, l) < 2600 + i * 500) return;
    const btns = p.locator(`${T("lb-fm-react")}:not([disabled])`);
    const m = await btns.count();
    if (m) {
      await btns.nth((i + n) % m).click({ timeout: 500 }).catch(() => {});
      c.mem[k] = n + 1;
    }
    return;
  }
  if (l === "fm_voting_start") {
    const k = `fv${i}-${r}`;
    if (c.mem[k] === 2 || since(c, l) < [1200, 2400, 3600][i]) return;
    if (!c.mem[k]) {
      const ballots = p.locator(`${T("lb-fm-ballot-option")}:not([disabled])`);
      const n = await ballots.count().catch(() => 0);
      if (!n) return;
      await ballots.nth((i + r) % n).click({ timeout: 800 }).catch(() => {});
      c.mem[k] = 1; // selected: lock in on the next tick
      return;
    }
    if (await clickIf(p, `${T("lb-fm-lock-vote")}:not([disabled])`)) c.mem[k] = 2;
  }
}

function bot(rm: Bot, i: number, c: Ctx) {
  if (c.state.phase !== "in_round") return;
  const L = rm.last;
  const r = c.state.currentRound;
  const once = (key: string, fn: () => void) => {
    if (!c.mem[key]) {
      c.mem[key] = 1;
      fn();
    }
  };
  const listing = L.item_listing;
  if (listing && latest(c.msgs, CLASSIC).type === "item_listing") {
    if (c.mem["bl" + i] !== listing) {
      c.mem["bl" + i] = listing;
      c.mem["blt" + i] = c.t();
    }
    if (c.t() - c.mem["blt" + i] >= 2500 + i * 1700) {
      once(`bb${i}-${r}`, () => {
        const pct = [0.15, 0.35, 0.5, 0.65, 0.9][i % 5];
        rm.send("game_input", { action: "place_bid", amount: Math.max(1, Math.round((listing.askingPrice || 100) * pct)) });
      });
    }
  }
  const browse = L.fm_browse_start;
  if (browse && latest(c.msgs, FM).type === "fm_browse_start") {
    if (c.mem["fb" + i] !== browse) {
      c.mem["fb" + i] = browse;
      c.mem["fbt" + i] = c.t();
    }
    const dt = c.t() - c.mem["fbt" + i];
    if (dt >= 2000 + i * 800) once(`fp${i}-${r}`, () => rm.send("game_input", { action: "fm_pick_item", itemIndex: (i * 3 + r) % ((browse.items || []).length || 1) }));
    if (dt >= 6000 + i * 2500) once(`fw${i}-${r}`, () => rm.send("game_input", { action: "fm_submit_message", message: BOT_LINES[(i + r) % BOT_LINES.length] }));
  }
  const reveal = L.fm_reveal_entry;
  if (reveal && latest(c.msgs, FM).type === "fm_reveal_entry") {
    if (c.mem["frv" + i] !== reveal) {
      c.mem["frv" + i] = reveal;
      c.mem["frvt" + i] = c.t();
      c.mem["frn" + i] = 0;
    }
    const dt = c.t() - c.mem["frvt" + i];
    if (dt >= 2600 + i * 300 && c.mem["frn" + i] < 2 + (i % 3) && c.t() - (c.mem["frl" + i] || 0) > 600) {
      c.mem["frn" + i] += 1;
      c.mem["frl" + i] = c.t();
      rm.send("game_input", { action: "fm_react", kind: ["ha", "savage", "cheap"][(i + c.mem["frn" + i]) % 3], index: reveal.index });
    }
  }
  const voting = L.fm_voting_start;
  if (voting && latest(c.msgs, FM).type === "fm_voting_start") {
    if (c.mem["fv" + i] !== voting) {
      c.mem["fv" + i] = voting;
      c.mem["fvt" + i] = c.t();
    }
    if (c.t() - c.mem["fvt" + i] >= 3000 + i * 900) {
      once(`fvb${i}-${r}`, () => {
        const others = ((voting.entries || []) as { playerId: string }[]).filter((e) => e.playerId !== rm.sessionId);
        if (others.length) rm.send("game_input", { action: "fm_vote", targetId: others[(i + r) % others.length].playerId });
      });
    }
  }
}

function make(mode: "classic" | "funny_messages"): Driver {
  const fm = mode === "funny_messages";
  return {
    game: "registry-25-lowball-marketplace",
    phones: 3,
    bots: 5,
    botEveryMs: 400,
    timeoutSec: fm ? 600 : 420,
    phaseKey: (c) => {
      const base = `${c.state.phase}-r${c.state.currentRound}`;
      if (c.state.phase !== "in_round") return base;
      const l = latest(c.msgs, fm ? FM : CLASSIC).type;
      let sub = l;
      if (l === "item_listing") {
        const b = c.msgs.bid_count_update;
        sub += `-b${b && b.at > c.msgs.item_listing.at ? (b.payload?.bidsIn ?? 0) : 0}`;
      }
      if (l === "fm_reveal_entry") sub += `-${c.msgs.fm_reveal_entry.payload?.index ?? ""}`;
      return `${base}-${sub}`;
    },
    settleMs: 800,
    filmEvery: fm ? 5000 : 1800,
    filmPhones: fm,
    filmWhen: (c) =>
      c.state.phase === "in_round" &&
      (fm ? ["fm_browse_start", "fm_reveal_entry", "fm_voting_start"].includes(latest(c.msgs, FM).type) : latest(c.msgs, CLASSIC).type === "reveal_start"),
    async afterSelect(host) {
      if (fm) {
        await host.locator("select.config-select").first().selectOption("funny_messages", { timeout: 1500 }).catch(() => {});
        await host.waitForTimeout(500);
      }
      await setRounds(host, 3);
    },
    async phone(p, i, c) {
      if (c.state.phase !== "in_round") return;
      return fm ? fmPhone(p, i, c) : classicPhone(p, i, c);
    },
    bot,
  };
}

export const lowballMarketplace = make("classic");
export const lowballMarketplaceFunnyMessages = make("funny_messages");
