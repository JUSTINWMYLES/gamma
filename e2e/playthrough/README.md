# Play-throughs

Every game, played from the lobby to `game_over` in headless Chromium. Real
phone pages tap, drag, tilt, shake and talk into a fake microphone, a TV page
shows the game, and socket bots fill out bigger rooms. One test per game:

| Test | Players | Covers |
|------|---------|--------|
| `tap-speed` | 3 phones + 2 bots | a 5-player bracket with a 3-player heat |
| `escape-maze` | 2 + 2 | a solver, a wanderer, a slow solver |
| `sound-replication` | 3 | recording the fake mic (a looping clap), scoring |
| `hot-potato` / `hot-potato-2p` | 4 / 2 | passes, the jury vote, reclaiming; the no-jury 2-player game |
| `grid-tap-colors` | 3 | solo runs with fast, medium and hesitant tappers |
| `tier-ranking` | 3 | picked and typed categories, a duplicate entry, an unsubmitted draft |
| `dont-get-caught` | 2 + 2 | joystick sneaking, a bot that walks into a guard, a coin collector |
| `fire-match-blow-shake` | 3 | swipe and tap strikes, blowing into the mic, shaking, tap fallbacks |
| `shave-the-yak` | 1 + 2 | strokes on the 3D yak, deliberate misses, the steady button |
| `odd-one-out` | 4 | secret cards, action windows, votes, a pass |
| `lowball-marketplace` / `-funny-messages` | 3 + 5 | both modes: bids from the clue chips; messages, reactions, two-step votes |
| `audio-overlay` | 3 | categories, clip picks, recording dubs, votes |
| `word-build` | 3 + 3 | teams locking in early, late and never; judging right and wrong |
| `wanted-ad` | 3 + 3 | drawn outlaws, posters, votes |
| `bird-flight` | 4 + 1 | naming, flapping by motion and by taps, a pair and a trio |
| `paint-match` / `paint-match-8p` | 3 / 3 + 5 | slider mixes; the 8-player reveal |
| `hot-dog-shop` | 3 + 2 | squeezing by key and by drag, alternating ketchup/mustard customer orders, sloppy dogs, a bracket |
| `medical-story` | 3 | role votes, writing every phase (3D body tap), votes |
| `western-standoff` | 3 | lock-in, a false start, a fumbled shot, a bracket |
| `news-broadcast` | 3 | headlines, scripts, visuals, logos, a draft the server files |
| `street-match` | 4 | prompts, map search / stock locations fallback without `MAPILLARY_TOKEN`, street-view walk, lock-in, TV fly-in & guessing |
| `dream-pitch` | 3 | rotating category chooser, 3-part builder (location, GIF/stock clip, outfit drawing), live presenter clicker + reactions, voting |

A test fails if:

- the room never reaches `game_over` within the driver's `timeoutSec`;
- any page throws (`pageerror`) or logs a console error, except known noise:
  favicons, DevTools, 404s for optional external services (no GIF, TTS, or
  Mapillary service runs here), and Chromium's `ERR_INSUFFICIENT_RESOURCES` on
  small machines; these are attached to the test as warnings;
- a player who joined is no longer in the room at `game_over`.

## Running

```bash
npm run test:playthrough                              # all 22 games / 25 tests (~90 min, one at a time)
npm run test:playthrough -- -g "tap-speed$"           # one game
npm run test:playthrough -- -g "hot-potato"           # both Hot Potato tests
npm run test:playthrough -- --workers=2               # two at a time, if the machine can take it
make test-playthrough                                 # same as the first line
```

Like the other e2e specs, the run builds the client and starts the server and
`vite preview` on ports 2567 and 5173 (`e2e/globalSetup.ts`). Set
`E2E_REUSE_CLIENT_BUILD=1` to skip the build when the client hasn't changed.

| Variable | Effect |
|----------|--------|
| `PLAYTHROUGH_SHOTS=1` | Screenshot the TV and phones on every phase change, and film the busy parts. Slower: a set of shots takes ~3 s under software WebGL. |
| `PLAYTHROUGH_THEME=light` | Play in light mode (dark is the default). |
| `PLAYTHROUGH_VERBOSE=1` | Echo the timeline to the console. |
| `PLAYTHROUGH_APP_URL` / `PLAYTHROUGH_SERVER_URL` | Point playthroughs at an already-running client/server instead of the local preview ports. |
| `E2E_CLIENT_PORT` / `E2E_SERVER_PORT` / `E2E_SERVER_START_TIMEOUT_MS` | Override local test ports and server boot timeout. |
| `SR_ROUNDS=n` | Sound Replication only: play n rounds. |

Each test writes `test-results/playthrough/<test>/`:

- `timeline.log`: every phase change, every broadcast the TV saw, and anything a page logged;
- `final-state.json`: the room state at the end;
- `*.png`: screenshots, with `PLAYTHROUGH_SHOTS=1` or when a game times out.

The timeline and, on failure, the screenshots are attached to the Playwright report.

## In CI

`.github/workflows/playthrough.yml` runs the suite in 6 shards on pull requests
that touch the server, client or e2e code, and on demand (Actions → Playthrough
→ Run workflow, optionally with a game filter and the light theme). A failed
shard uploads its `test-results/playthrough` folder.

## Writing a driver

A driver (`drivers/<game>.ts`) says who plays and how. The harness does the
rest: it hosts the room on phone 1, walks the 4-step host setup wizard, joins
the other phones (with up to 3 lobby join retries), the TV and the bots, picks
the game, taps "Got it" on the instructions (and readies the bots), and then
calls the driver every tick until `game_over`.

```ts
import { clickIf, latest, visible } from "../helpers";
import type { Driver } from "../types";

export const myGame: Driver = {
  game: "registry-99-my-game",   // the lobby card's data-testid suffix
  phones: 3,                      // browser phones; phone 1 hosts
  bots: 2,                        // socket players, for bigger rooms
  timeoutSec: 300,
  // Optional overrides:
  // activity: "full" | "some" | "none" (default "full"), phoneScale (default 2),
  // tickMs (default 250), botEveryMs (default 300), shootPhones (default 3),
  // filmPhones: true, lobbyPhone(p, i, c)
  async afterSelect(host) { /* lobby settings, e.g. setRounds(host, 2) */ },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    // One small step per tick: look at the screen, do one thing, return.
    if (await clickIf(p, '[data-testid="my-submit"]:not([disabled])')) return;
  },
  bot(r, i, c) {
    if (c.state.phase !== "in_round") return;
    if (r.last.my_turn && !c.mem["sent" + i]) {
      c.mem["sent" + i] = 1;
      r.send("game_input", { action: "my_move" });
    }
  },
};
```

Then add it to `DRIVERS` in `drivers/index.ts`.

What the callbacks get:

- `c.code`: the 4-character room code.
- `c.state`: the room state as JSON (`phase`, `currentRound`, `players`, game fields).
- `c.msgs[type]`: the last broadcast of each type the TV received, with `at`
  (ms since the run started). `latest(c.msgs, [...])` finds which of several
  came last, which is the usual way to tell a game's sub-phase.
- `r.last[type]`: the last payload of each type a bot received, including
  messages sent only to that player.
- `c.mem`: scratch memory kept between ticks ("already voted this round").
- `c.names[i]`, `c.sessionOf(name)`, `c.t()`, `c.log(...)`.

Tips:

- Make each player different (fast and slow, careful and sloppy, one who never
  submits) so the run covers timers, drafts and edge cases, not just the happy path.
- Phone steps should be short. For input that must keep flowing (motion
  streams, rapid taps, holding until a meter fills), start a timer inside the
  page with `p.evaluate`, as `bird-flight.ts` and `hot-dog-shop.ts` do, so a
  slow tick can't starve it.
- Prefer `data-testid` selectors; add them to the component when they're missing.
- `phaseKey`, `settleMs`, `filmEvery` and `filmWhen` only matter with
  `PLAYTHROUGH_SHOTS=1`: they decide when screenshots are taken.
- Mic games set `mic: "clap"` or `mic: "noise"` (generated by `fakeMic.ts`) and
  enable the mic in `lobbyPhone` with `enableMic(p)`.
