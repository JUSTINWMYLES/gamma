/**
 * Target sound library for Sound Replication (registry-06).
 *
 * Every target is a short clip that already ships with the app (repo-root
 * `audio/`, served at `/<file>`; licences in `audio/ATTRIBUTION.txt`). The
 * numbers below were measured from the real files — they are data, not a
 * model:
 *
 *   envelope  RMS loudness of the clip in consecutive 40 ms frames
 *             (ENVELOPE_HZ = 25 frames per second, channels mixed to mono),
 *             normalised so the loudest frame is 1. Trailing digital silence
 *             is dropped. This is what a take is scored against, and it is
 *             measured exactly the way the phone measures a take (RMS of
 *             40 ms frames), so the two are directly comparable.
 *   brightness  the spectral centroid of each of those frames on a log
 *             scale, 100 Hz = 0 … 8 kHz = 1: power-weighted over an
 *             analyser-sized window (1024-point FFT, Blackman), two windows
 *             per frame. Frames more than 30 dB below the clip's peak are
 *             0 (not measured). Same maths as the phone's live analyser.
 *   waveform  64 display peaks (|sample| maximum per slice, ^0.6 for
 *             visibility) across the whole file — only for drawing the clip
 *             on the TV / phone while it plays.
 *
 * To re-measure after replacing a file, use the phone's own code so a take
 * and its target are always measured the same way:
 *   1. Decode the file to PCM and mix to mono (e.g. `decodeAudioData` in a
 *      browser console, or any WAV/FLAC decoder in Node).
 *   2. `envelopeFromSamples(samples, sampleRate)` and
 *      `brightnessFromSamples(samples, sampleRate)` from
 *      client/app/src/games/shared/soundReplicationEnvelope.ts.
 *   3. Drop trailing frames of digital silence (RMS < 1e-5) from both,
 *      divide the envelope by its largest frame, and set brightness to 0
 *      where that normalised envelope is below 10^(−30/20) ≈ 0.0316.
 * The "targets.ts holds a fresh measurement of …" tests in
 * server/tests/sound-replication.test.ts re-measure the three WAV clips this
 * way and fail if these arrays drift (the whoosh is FLAC, which the test's
 * small WAV reader can't decode: re-measure it by hand).
 *
 * `tier` orders the rounds from easy to tricky (see `targetSequence`).
 */

export interface SoundTarget {
  /** Stable id sent to clients. */
  id: string;
  /** Short name shown on the phones and the TV. */
  label: string;
  /** One-line "how it goes" tip shown while players listen. */
  hint: string;
  /** Path the client plays (served from repo-root `audio/`). */
  file: string;
  /** 1 = easy, 2 = medium, 3 = tricky. */
  tier: 1 | 2 | 3;
  /** Length of the clip in ms. */
  durationMs: number;
  /** 25 Hz RMS loudness envelope, peak = 1. */
  envelope: readonly number[];
  /** Brightness of each envelope frame (0–1; 0 = too quiet to measure). */
  brightness: readonly number[];
  /** 64 display peaks, 0–1. */
  waveform: readonly number[];
}

export const SOUND_TARGETS: readonly SoundTarget[] = [
  {
    id: "clap",
    label: "Hand clap",
    hint: "One sharp clap",
    file: "/disco_clap.wav",
    tier: 1,
    durationMs: 433,
    envelope: [0.9605, 1, 0.3386, 0.1024, 0.0439, 0.0193, 0.0029, 0.0004],
    brightness: [0.639, 0.632, 0.675, 0.688, 0.667, 0, 0, 0],
    waveform: [0.921, 0.908, 0.637, 0.559, 0.833, 0.778, 1, 0.775, 0.753, 0.85, 0.861, 0.934, 0.573, 0.531, 0.505, 0.386, 0.343, 0.309, 0.277, 0.238, 0.188, 0.216, 0.194, 0.167, 0.141, 0.168, 0.143, 0.137, 0.115, 0.118, 0.111, 0.096, 0.051, 0.079, 0.049, 0.051, 0.032, 0.029, 0.029, 0.021, 0.02, 0.012, 0.01, 0.008, 0.004, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    id: "hey",
    label: "Hey!",
    hint: "A big shout",
    file: "/men_shouting_hey.wav",
    tier: 1,
    durationMs: 1294,
    envelope: [0.0034, 0.0886, 0.177, 0.7684, 0.9947, 1, 0.5515, 0.3329, 0.1768, 0.1031, 0.0321, 0.0282, 0.0134, 0.0121, 0.0124, 0.0081, 0.0076, 0.011, 0.0074, 0.0069],
    brightness: [0, 0.507, 0.585, 0.575, 0.469, 0.502, 0.49, 0.484, 0.471, 0.359, 0.424, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    waveform: [0.01, 0.073, 0.284, 0.327, 0.347, 0.486, 0.815, 1, 0.994, 1, 1, 0.835, 0.722, 0.779, 0.647, 0.476, 0.43, 0.29, 0.33, 0.15, 0.136, 0.122, 0.098, 0.095, 0.083, 0.072, 0.072, 0.06, 0.048, 0.07, 0.05, 0.05, 0.045, 0.042, 0.061, 0.042, 0.032, 0.06, 0.035, 0.018, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    id: "whoosh",
    label: "Whoosh",
    hint: "A quick swoosh of air",
    file: "/whoosh.flac",
    tier: 2,
    durationMs: 426,
    envelope: [0.1179, 1, 0.7793, 0.2887, 0.1783, 0.1079, 0.0743, 0.0558, 0.0469, 0.0352, 0.0548],
    brightness: [0.276, 0.32, 0.261, 0.306, 0.31, 0.317, 0.321, 0.318, 0.308, 0.364, 0.336],
    waveform: [0.09, 0.113, 0.208, 0.308, 0.226, 0.27, 0.623, 0.892, 0.73, 0.897, 0.809, 0.922, 1, 0.893, 0.63, 0.556, 0.583, 0.476, 0.277, 0.504, 0.4, 0.277, 0.377, 0.452, 0.339, 0.259, 0.281, 0.359, 0.224, 0.256, 0.301, 0.255, 0.247, 0.222, 0.167, 0.136, 0.214, 0.168, 0.188, 0.135, 0.151, 0.162, 0.153, 0.177, 0.143, 0.13, 0.171, 0.122, 0.108, 0.087, 0.087, 0.105, 0.158, 0.139, 0.124, 0.092, 0.14, 0.119, 0.091, 0.093, 0.122, 0.132, 0.123, 0.099],
  },
  {
    id: "whip",
    label: "Whip crack",
    hint: "A swish, then two cracks",
    file: "/whip_crack.wav",
    tier: 3,
    durationMs: 1991,
    envelope: [0.0057, 0.0081, 0.0062, 0.0052, 0.0234, 0.1285, 1, 0.1431, 0.0159, 0.0548, 0.159, 0.9707, 0.609, 0.3088, 0.1959, 0.1209, 0.0769, 0.0757, 0.0483, 0.0443, 0.0414, 0.0361, 0.0214, 0.017, 0.018, 0.0519, 0.0377, 0.0287, 0.0141, 0.0259, 0.0281, 0.0214, 0.024, 0.0169, 0.0094, 0.0307, 0.0099, 0.0092, 0.0175, 0.0171, 0.0157, 0.019, 0.01, 0.0265, 0.0304, 0.0075, 0.018, 0.0205, 0.0114, 0.0096],
    brightness: [0, 0, 0, 0, 0, 0.461, 0.174, 0.289, 0, 0.388, 0.387, 0.727, 0.718, 0.734, 0.74, 0.753, 0.738, 0.716, 0.729, 0.734, 0.724, 0.705, 0, 0, 0, 0.373, 0.367, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    waveform: [0.035, 0.036, 0.034, 0.026, 0.033, 0.044, 0.212, 0.689, 0.62, 0.224, 0.058, 0.064, 0.212, 0.175, 1, 0.906, 0.665, 0.369, 0.319, 0.224, 0.202, 0.193, 0.213, 0.15, 0.111, 0.122, 0.136, 0.12, 0.08, 0.078, 0.069, 0.078, 0.129, 0.111, 0.09, 0.077, 0.064, 0.091, 0.103, 0.081, 0.057, 0.112, 0.055, 0.062, 0.037, 0.085, 0.055, 0.046, 0.044, 0.059, 0.054, 0.036, 0.062, 0.058, 0.043, 0.053, 0.098, 0.075, 0.044, 0.056, 0.067, 0.067, 0.043, 0.041],
  },

];

/** Look up a target by id (own-property safe). */
export function getSoundTarget(id: string): SoundTarget | undefined {
  return SOUND_TARGETS.find((t) => t.id === id);
}

/**
 * The order targets are played in for one game: an easy one first, then
 * whoosh (medium), the whip (tricky), and the other easy one — so a default
 * two-round game goes easy → harder, and every sound is used before any
 * repeats. `pickEasy` (0 or 1, seeded by the caller) decides which easy
 * sound opens. The practice round uses the easy sound that does NOT open the
 * scored game, so practising never spoils round 1.
 */
export function targetSequence(pickEasy: number): { rounds: SoundTarget[]; practice: SoundTarget } {
  const easy = SOUND_TARGETS.filter((t) => t.tier === 1);
  const medium = SOUND_TARGETS.filter((t) => t.tier === 2);
  const hard = SOUND_TARGETS.filter((t) => t.tier === 3);
  const first = easy[pickEasy % easy.length];
  const second = easy.find((t) => t !== first) ?? first;
  return { rounds: [first, ...medium, ...hard, second], practice: second };
}
