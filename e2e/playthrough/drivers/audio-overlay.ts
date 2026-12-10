// Audio Overlay (2 rounds, stock clips, no GIF service key): mic on in the
// lobby; the chooser picks a category; everyone picks a different clip; each
// dubber holds record ~1.3 s (the fake mic loops a clap) and sends; everyone
// votes for someone else's dub.
import { clickIf, enableMic, latest, setRounds, visible } from "../helpers";
import type { Driver } from "../types";

const STAGES = ["category_selection_start", "category_chosen", "gif_selection_start", "gif_assigned", "recording_prepare", "recording_turn", "playback_entry", "playback_done", "voting_start", "round_result", "round_skipped"];

export const audioOverlay: Driver = {
  game: "registry-26-audio-overlay",
  phones: 3,
  timeoutSec: 1100,
  mic: "clap",
  async afterSelect(host) {
    await setRounds(host, 2);
  },
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-${c.state.phase === "in_round" ? type + at : ""}`;
  },
  settleMs: 700,
  filmEvery: 3000,
  filmWhen: (c) => c.state.phase === "in_round" && ["playback_entry", "round_result"].some((s) => c.msgs[s] && c.t() - c.msgs[s].at < 6000),
  async lobbyPhone(p) {
    await enableMic(p);
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    if (await clickIf(p, '[data-testid="audio-overlay-category-pick"] button')) return;
    if (await visible(p, '[data-testid="audio-overlay-clip-pick"]')) {
      if (await clickIf(p, '[data-testid="audio-overlay-confirm-clip"]:not([disabled])')) return;
      const opts = p.locator('[data-testid="audio-overlay-clip-option"]');
      const n = await opts.count();
      if (n) await opts.nth((i * 2) % n).click({ timeout: 600 }).catch(() => {});
      return;
    }
    const rec = await visible(p, '[data-testid="audio-overlay-record"]');
    if (rec && (await rec.isEnabled())) {
      const k = "rec" + i + "-" + (c.msgs.recording_turn?.at ?? 0);
      if (!c.mem[k]) {
        c.mem[k] = 1;
        await rec.dispatchEvent("pointerdown", {}, { timeout: 500 }).catch(() => {});
        await p.waitForTimeout(1300);
        await rec.dispatchEvent("pointerup", {}, { timeout: 500 }).catch(() => {});
        return;
      }
    }
    if (await clickIf(p, '[data-testid="audio-overlay-submit"]:not([disabled])')) return;
    if (await visible(p, '[data-testid="audio-overlay-vote"]')) {
      const votingAt = c.msgs.voting_start?.at ?? 0;
      const k = "voted" + i + "-" + votingAt;
      if (c.mem[k] || c.t() - votingAt < 4000 + i * 1500) return;
      for (let n = 1; n <= 6; n++) {
        const b = p.locator(`[data-testid="audio-overlay-vote-${((n + i) % 6) + 1}"]:not([disabled])`);
        if ((await b.count()) && (await b.first().isVisible().catch(() => false))) {
          await b.first().click({ timeout: 600 }).catch(() => {});
          c.mem[k] = 1;
          return;
        }
      }
    }
  },
};
