// Sound Replication: every phone turns the mic on in the lobby; on its turn it
// records the fake mic (a looping clap), stops at a per-phone time and submits.
// Clap rounds should score high, the other sounds lower.
import { clickIf, enableMic, latest, setRounds, visible } from "../helpers";
import type { Driver } from "../types";

const STAGES = ["sound_target_play", "sound_turn_start", "sound_recording_active", "sound_player_reviewing", "sound_player_submitted", "sound_scoring", "sound_result_reveal", "sound_round_leaderboard"];

export const soundReplication: Driver = {
  game: "registry-06-sound-replication",
  phones: 3,
  timeoutSec: 900,
  mic: "clap",
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-r${c.state.currentRound}-${c.state.phase === "in_round" ? type.replace("sound_", "") + at : ""}`;
  },
  settleMs: 600,
  async lobbyPhone(p) {
    await enableMic(p);
  },
  async afterSelect(host) {
    if (process.env.SR_ROUNDS) await setRounds(host, Number(process.env.SR_ROUNDS));
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    if (await clickIf(p, '[data-testid="sr-submit"]')) return;
    if (await visible(p, '[data-testid="sr-recording"]')) {
      const k = "rec" + i;
      c.mem[k] = c.mem[k] || c.t();
      if (c.t() - c.mem[k] > 1200 + i * 500 && (await clickIf(p, '[data-testid="sr-done"]'))) c.mem[k] = 0;
    }
  },
};
