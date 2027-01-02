# Tournament Bracket Design

## Document Status

- **Feature area:** generic tournament brackets, TV bracket rendering, and bracket-level scheduling
- **Document purpose:** canonical design for reusable March Madness-style brackets across compatible games
- **Document location:** `docs/tournament-bracket-design.md`
- **Status:** implemented (`server/src/utils/bracket.ts` `buildFixedBracket` / `resolveHeatFixed` / `advanceWave`, `BaseGame.runBracketWaves`, `BracketState.ts`, `TapSpeedBracketTree.svelte`, `BracketTV.svelte`)

> **Implementation notes:**
> - **Implemented games (`bracketCapable = true`):** `Tap Speed`, `Don't Get Caught`, `Camp Fire`, `Shave The Yak`, and `Hot Dog Shop` use this fixed-tree bracket (`Tap Speed` and `Hot Dog Shop` render the full left/right tree via `TapSpeedBracketTree.svelte`; the other three render the active wave sidebar via `BracketTV.svelte`). `Western Standoff` (`supportsBracket = true`, `bracketCapable = false`) still uses the simpler round-by-round 1v1 reshuffle helper (`buildBracket`/`advanceBracket`).
> - **Player cap:** `buildFixedBracket()` supports 2–20 players, while `GammaRoom.MAX_LOBBY_PLAYERS` caps live rooms at **16** (12 for Don't Get Caught).
> - **Schema details:** `GameConfig.matchMode` remains `"ffa" | "1v1_bracket"`; `BracketState.seed` (server-only) drives deterministic tiebreaks; `Heat.displayOrder` was not needed; parked/returning players are remapped into unplayed heats (`_remapBracketIds` / `_readmitHeatEntrants`).

## Summary

This design defines a reusable fixed-tree March Madness bracket system for **2–20 players** (up to 16 in live lobbies) that:

- always renders as explicit **left** and **right** sides converging into a **center grand final**
- allows every heat at the same bracket level to run as one **synchronous wave** (`BaseGame.runBracketWaves`)
- keeps total event length broadly similar for **4–8 players**, and again for **9–16 players**
- works across bracket-capable games (`Tap Speed`, `Don't Get Caught`, `Camp Fire`, `Shave The Yak`, `Hot Dog Shop`)

The core recommendation is:

- precompute the full bracket tree up front
- treat each `BracketRound` as one visual/scheduling level
- use pure `1v1` heats after the opening wave wherever possible
- replace any first-round bye with a `3-player` opening heat instead

## Goals

- Give Gamma a single bracket shape that looks consistent on the TV across lobby sizes
- Keep total bracket length close within two runtime bands: **4-8** and **9-20**
- Make same-level heats eligible for synchronous play
- Keep the bracket generic enough for duel games and score/rank-based mini-games
- Preserve a clear March Madness silhouette: left side, right side, center final
- Eliminate first-round byes by using opening `3-player` heats instead

## Non-Goals

- Double elimination, consolation ladders, or full placement brackets
- Perfect esports-style seeding fairness beyond balanced side assignment
- Supporting games whose outcome depends on all players interacting across the whole room at once
- Persistent tournament recovery across server restarts
- Replacing Gamma’s single-room architecture

## Alignment With Existing Gamma Architecture

This design intentionally fits the current repository shape.

Relevant existing references:

- `server/src/schema/BracketState.ts`
- `server/src/utils/bracket.ts`
- `server/src/schema/GameConfig.ts`
- `server/src/games/registry-03-tap-speed/index.ts`
- `server/src/games/registry-17-fire-match-blow-shake/index.ts`
- `server/src/games/registry-19-shave-the-yak/index.ts`

Important current constraints:

- Gamma already uses **`Heat`** as the canonical bracket unit; this document uses that term instead of `match`
- bracket state is replicated through `room.state.bracket`, so TV rendering must be driven by Schema state
- there is no persistent database, so the bracket is in-memory only
- the current bracket helper reshuffles advancers between rounds, which is incompatible with a fixed left/right March Madness tree

## Compatible Game Profile

This bracket system is a good fit when a game can satisfy all of the following:

- each heat can produce a winner without comparing scores to other heats at the same level
- heats at the same level can run independently and finish within a shared wave window
- the game can resolve ties deterministically
- the game still feels fair when some players wait for the next bracket level instead of playing every wave

Good fits:

- `Tap Speed` for classic duel brackets
- `Shave the Yak` for parallel score-based heats
- `Fire Match Blow Shake` for parallel score/time-based heats

Poor fits:

- room-wide voting games
- hidden-role games with cross-heat information leaks
- games where one heat changes the rules or map for another heat at the same level

## Core Design Rules

### 1. Use a fixed left/right tree

Players are placed into a bracket with a visible **left side** and **right side**. Advancers never reshuffle across sides. A player should be able to see their full path to the grand final as soon as the bracket is created.

### 2. Treat bracket levels as synchronous waves

A **bracket level** is both:

- one visual column in the TV bracket
- one scheduling wave on the server

All heats in that level may begin together. The next level begins only after every heat in the current level is complete.

### 3. Prefer one advancer per heat; use 3-player heats only where the player count forces it

The bracket is **pure `1v1` single-elimination wherever the player count allows it**. A heat advances exactly one player by default.

`3-player` heats exist only to satisfy two hard constraints simultaneously — *everyone plays wave 1* and *no first-round byes* — for counts that are not clean powers of two. There are two patterns:

- `3p→2` (advance 2, eliminate 1): the **gentle** pattern. A player only needs to *not finish last*, so `2/3` survive — easier than a `1v1`. Used to keep an under-filled side active without a bye.
- `3p→1` (advance 1, eliminate 2): the **harsh** pattern. Only `1/3` survive. Used only to trim large fields (17-20) into the 8-player main draw in a single wave.

**Honest statement of where 3-player heats land** (this is forced by arithmetic, not a stylistic choice — see *Governing Algorithm*):

- For **2-8 players**, every `3-player` heat is in the **opening wave**; everything after is `1v1`.
- For **12-20 players**, the opening wave lands exactly on the 8-player main draw, so **every later wave is `1v1`** (12-16 use gentle `3p→2` openers, 17-20 use harsh `3p→1` openers).
- For **9, 10, 11 players only**, the field cannot be packed into 8 survivors in a single all-play wave (the maximum survivor counts are 6, 6, 7 respectively). These three counts therefore use **one additional `3p→2` heat in wave 2** on the heavy side(s), and may carry a short later-wave wait. This is the single unavoidable exception in the whole 2-20 range, and it is always the gentle `3p→2` pattern.

The long-term tree stays readable because the only non-`1v1` heats are gentle openers, plus the three documented `9/10/11` wave-2 heats.

### 4. Do not use first-round byes

The opening wave should always consist of real heats.

If a bracket would otherwise create a first-round bye, fold that slot into a `3-player` opening heat instead.

Small awkward counts may still create a **later-wave wait** on the shorter side. That is acceptable if it preserves the target wave count and avoids an inactive first round.

Byes should never:

- skip a player directly into the grand final
- appear deep in the bracket tree
- render as blank empty opponent boxes

### 5. Default to `1v1`

Pure `1v1` is the default because it:

- is the clearest TV bracket
- fits duel games naturally
- minimizes tie-breaking complexity

### 6. Allow opening `3-player` heats across all sizes when needed

Whenever a bracket size would otherwise start with a bye, use a `3-player` opening heat instead.

There are two valid opening `3-player` patterns:

- `3p→2`: top 2 advance; use this when replacing a first-round bye on an underfilled side
- `3p→1`: winner only advances; use this when trimming an overfull side for large lobbies

`4-player` heats are not recommended as the default bracket shape because they feel less like a bracket and create more ranking/tie edge cases.

## Timing Bands

| Lobby size | Main draw target | Target waves | Notes |
|---|---:|---:|---|
| 2-3 | 2-player final | 2 target | `2` players is the unavoidable 1-wave exception |
| 4-8 | 4-player bracket | 3 target | `4` players is the unavoidable 2-wave exception |
| 9-20 | 8-player bracket | 4 | use opening trim wave to normalize the field |

Reasoning:

- once same-level heats run synchronously, overall duration is driven mostly by **wave count**, not total number of heats
- the cleanest way to keep time similar is to normalize lobbies into a small number of bracket silhouettes
- the only unavoidable exceptions are the smallest exact powers that simply do not have enough players for an extra trim wave

At the low edge of a timing band, eliminating first-round byes can create a shorter side that waits in a later wave. That tradeoff is preferred over letting players sit out the opening wave.

If product needs **stricter runtime parity** than the bracket alone can provide, the recommended solution is a short non-elimination opener such as:

- a practice heat
- a universal countdown / intro beat
- a seeding challenge that only affects bracket placement

Do **not** add fake elimination rounds just to pad `2`-player or `4`-player brackets.

## Bracket Construction Rules

1. Split entrants into **left** and **right** sides with a size difference of at most 1.
2. Choose the runtime band:
   - `2-3` players → trim to a 2-player final
   - `4-8` players → trim to a 4-player bracket, 2 players per side
   - `9-20` players → trim to an 8-player bracket, 4 players per side
3. Build an **opening wave** with only real heats; do not assign first-round byes.
4. If a side is one player short of its target shape, use a `3p→2` opening heat.
5. If a side has one or two extra players beyond its target shape, use `3p→1` opening heat(s).
6. After the opening wave, return to fixed `1v1` side heats wherever possible, allowing later-wave asymmetry only when required by the chosen player count.

## Governing Algorithm (normative)

This is the precise, deterministic procedure the builder must implement. It reproduces every row of the Player Count Matrix below and is the source of truth if a diagram and the algorithm ever disagree.

**Inputs:** `N` (2-20 players), a seed.

**Step 1 — choose the target wave count and main-draw shape.**

| Band | Target waves | Main-draw silhouette `M` |
|---|---:|---|
| `N = 2` | 1 | direct grand final |
| `N = 3` | 2 | single `3p→2` qualifier → final |
| `N = 4` | 2 | 4-player bracket (2-wave exception — never padded) |
| `5 ≤ N ≤ 8` | 3 | 4-player main draw (`M = 4`, 2 per side) |
| `9 ≤ N ≤ 20` | 4 | 8-player main draw (`M = 8`, 4 per side) |

**Step 2 — split into left/right.** Place the seeded-shuffled entrants into a `left` and `right` side with `|left| − |right| ≤ 1` (left takes the extra player when `N` is odd). Side membership is **fixed for the whole tournament**.

**Step 3 — per side, choose the opening heats that bring this side to its side-target survivor count `s = M/2`** (`s = 2` for the 4-band, `s = 4` for the 8-band; the `N=2/3/4` rows are handled directly by Step 1). Let `p` = players on this side. Pick non-negative heat counts `x` (`1v1`, eliminate 1), `g` (`3p→2`, eliminate 1), `h` (`3p→1`, eliminate 2) such that **every player on the side is in exactly one heat** and the side reaches `s` survivors after as few waves as possible, choosing the **gentlest** mix:

```
players on side:   2x + 3g + 3h = p
survivors wanted:    x + 2g +  h = s         (single opening wave, if achievable)
gentleness order:  prefer 1v1, then 3p→2 (2/3 survive), then 3p→1 (1/3 survive)
```

- If a single opening wave can reach `s` (true for all sides except the heavy side of `9/10/11`), use it, preferring `1v1`; add `3p→2` to keep extra players active; use `3p→1` only when `p` is large enough that trimming in one wave otherwise needs a bye (the 17-20 sides).
- If a single wave **cannot** reach `s` because `p` is just above what one all-play wave can pack (the heavy sides of `9/10/11`: max survivors `< s`), run a normal opening wave to the largest reachable survivor count, then add **one `3p→2` heat in wave 2** to reach `s`. The lighter side reaches its finalist earlier and **waits** for the merge.

**Step 4 — build the fixed `1v1` ladder from `s` survivors down to one side champion**, then a centered grand final between the two side champions. Every downstream heat slot, and the `nextHeatId`/`nextHeatSlot` each winner flows into, is precomputed up front.

**Step 5 — within a wave, all heats run synchronously**; the next wave reveals only after every heat in the current wave is `complete`.

> Total waves `= 1 (opening) + log2(M)`, with `N = 4` as the documented 2-wave exception and `N = 2/3` as the small-band special cases. This is why 5-8 are all 3 waves and 9-20 are all 4 waves — the property the timing bands depend on.

## Player Count Matrix

All heats in the same wave are eligible to run synchronously.

Shorthand used below:

- `3p→2` = 3-player opening heat, top 2 advance
- `3p→1` = 3-player opening heat, winner only advances
- `1v1→1` = standard 2-player elimination heat

| Players | Side split | Wave 1 | Wave 2 | Wave 3 | Wave 4 | Total waves |
|---:|---:|---|---|---|---|---:|
| 2 | 1 / 1 | Grand final | - | - | - | 1 |
| 3 | 2 / 1* | One `3p→2` qualifier | Grand final | - | - | 2 |
| 4 | 2 / 2 | One `1v1→1` heat on each side | Grand final | - | - | 2 |
| 5 | 3 / 2 | 3-player side: one `3p→2`; 2-player side: one `1v1→1` | 3-player side: side final; other finalist waits | Grand final | - | 3 |
| 6 | 3 / 3 | Each side: one `3p→2` | One side-final heat on each side | Grand final | - | 3 |
| 7 | 4 / 3 | 4-player side: two `1v1→1`; 3-player side: one `3p→2` | One side-final heat on each side | Grand final | - | 3 |
| 8 | 4 / 4 | Each side: two `1v1→1` heats | One side-final heat on each side | Grand final | - | 3 |
| 9 | 5 / 4 | 5-player side: `3p→2` + `1v1→1`; 4-player side: two `1v1→1` | 5-player side: `3p→2`; 4-player side: side final | 5-player side: side final; other finalist waits | Grand final | 4 |
| 10 | 5 / 5 | Each side: `3p→2` + `1v1→1` | Each side: `3p→2` | One side-final heat on each side | Grand final | 4 |
| 11 | 6 / 5 | 6-player side: two `3p→2`; 5-player side: `3p→2` + `1v1→1` | 6-player side: two `1v1→1`; 5-player side: `3p→2` | One side-final heat on each side | Grand final | 4 |
| 12 | 6 / 6 | Each side: two `3p→2` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |
| 13 | 7 / 6 | 7-player side: `3p→2` + two `1v1→1`; 6-player side: two `3p→2` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |
| 14 | 7 / 7 | Each side: `3p→2` + two `1v1→1` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |
| 15 | 8 / 7 | 8-player side: four `1v1→1`; 7-player side: `3p→2` + two `1v1→1` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |
| 16 | 8 / 8 | Each side: four `1v1→1` heats | Each side: two `1v1→1` heats | One side-final heat on each side | Grand final | 4 |
| 17 | 9 / 8 | 9-player side: `3p→1` + three `1v1→1`; 8-player side: four `1v1→1` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |
| 18 | 9 / 9 | Each side: `3p→1` + three `1v1→1` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |
| 19 | 10 / 9 | 10-player side: two `3p→1` + two `1v1→1`; 9-player side: `3p→1` + three `1v1→1` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |
| 20 | 10 / 10 | Each side: two `3p→1` + two `1v1→1` | Each side: two `1v1→1` | One side-final heat on each side | Grand final | 4 |

`*` With `3` players, a perfectly symmetric left/right opening split is not possible, so the bracket uses a single opening `3p→2` qualifier feeding the final.

The detailed diagrams below expand each row into a concrete bracket shape.

## Sample Visual Bracket

The ASCII diagrams below are the normative shape reference, but the rendered TV bracket should look like a fixed left/right tree. This sample SVG uses a `12`-player bracket because it shows opening `3p→2` heats on both sides while still reading like a classic March Madness bracket. It is a layout sample, not a prescribed seed order.

<img src="./images/tournament-bracket-sample.svg" alt="Sample 12-player tournament bracket with opening 3-player heats on both sides and a centered grand final" width="720" />

## Detailed Bracket Shapes By Player Count

These diagrams show bracket shape only, not exact seed order.

Notation:

- `n x [shape]` means `n` identical heats on the same side in the same wave
- `+` means mixed heat types on the same side in the same wave
- each `->` moves one wave later
- `wait` means that side's finalist is already known and waits for the other side to finish a later wave

### 2 players

```text
left side slot ---------------------------\
                                           +-> [grand final 1v1→1]
right side slot --------------------------/
```

- Wave 1: one player starts on the left side and one on the right side, and they go straight into the grand final. There is no simultaneous side play because only the center heat exists.
- Wait behavior: none.

### 3 players

```text
single opening heat: [3p→2] -> left side finalist --\
                                                      +-> [grand final 1v1→1]
                                right side finalist -/
```

- Wave 1: one `3p→2` opening heat runs and produces both finalists, one on the left side and one on the right side. No simultaneous play is possible because there is only one heat.
- Wave 2: the two advancers meet in the grand final.
- Wait behavior: none; this is the unavoidable asymmetric opening case.

### 4 players

```text
left side:  [1v1→1] -----------------------\
                                             +-> [grand final 1v1→1]
right side: [1v1→1] ----------------------/
```

- Wave 1: the left side and right side each run one `1v1→1` heat. Both heats can run simultaneously.
- Wave 2: the two side winners meet in the grand final.
- Wait behavior: none.

### 5 players

```text
left side:  [3p→2] -> [1v1→1] --\
                                  +-> [grand final 1v1→1]
right side: [1v1→1] -> wait ----/
```

- Wave 1: the left side runs one `3p→2` heat while the right side runs one `1v1→1` heat. Both opening heats can run simultaneously.
- Wave 2: the left side runs one `1v1→1` side final. The right side has no heat in this wave because its finalist is already known.
- Wave 3: the left side winner and right side winner meet in the grand final.
- Wait behavior: the right side finalist waits through Wave 2.

### 6 players

```text
left side:  [3p→2] -> [1v1→1] --\
                                  +-> [grand final 1v1→1]
right side: [3p→2] -> [1v1→1] --/
```

- Wave 1: the left side and right side each run one `3p→2` heat. Both opening heats can run simultaneously.
- Wave 2: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 3: the two side winners meet in the grand final.
- Wait behavior: none.

### 7 players

```text
left side:  2 x [1v1→1] -> [1v1→1] --\
                                       +-> [grand final 1v1→1]
right side: [3p→2] -> [1v1→1] ------/
```

- Wave 1: the left side runs two `1v1→1` heats and the right side runs one `3p→2` heat. All three opening heats can run simultaneously.
- Wave 2: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 3: the two side winners meet in the grand final.
- Wait behavior: none.

### 8 players

```text
left side:  2 x [1v1→1] -> [1v1→1] --\
                                       +-> [grand final 1v1→1]
right side: 2 x [1v1→1] -> [1v1→1] --/
```

- Wave 1: each side runs two `1v1→1` heats. All four opening heats can run simultaneously.
- Wave 2: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 3: the two side winners meet in the grand final.
- Wait behavior: none.

### 9 players

```text
left side:  [3p→2] + [1v1→1] -> [3p→2] -> [1v1→1] --\
                                                         +-> [grand final 1v1→1]
right side: 2 x [1v1→1] -> [1v1→1] -> wait ----------/
```

- Wave 1: the left side runs one `3p→2` and one `1v1→1`, while the right side runs two `1v1→1` heats. All four opening heats can run simultaneously.
- Wave 2: the left side runs one `3p→2` and the right side runs one `1v1→1` side final. Both heats can run simultaneously.
- Wave 3: the left side runs one `1v1→1` side final. The right side has no heat in this wave because its finalist is already known.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: the right side finalist waits through Wave 3.

### 10 players

```text
left side:  [3p→2] + [1v1→1] -> [3p→2] -> [1v1→1] --\
                                                         +-> [grand final 1v1→1]
right side: [3p→2] + [1v1→1] -> [3p→2] -> [1v1→1] --/
```

- Wave 1: each side runs one `3p→2` and one `1v1→1`. All four opening heats can run simultaneously.
- Wave 2: each side runs one `3p→2`. Both heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 11 players

```text
left side:  2 x [3p→2] -> 2 x [1v1→1] -> [1v1→1] --\
                                                        +-> [grand final 1v1→1]
right side: [3p→2] + [1v1→1] -> [3p→2] -> [1v1→1] --/
```

- Wave 1: the left side runs two `3p→2` heats, while the right side runs one `3p→2` and one `1v1→1`. All four opening heats can run simultaneously.
- Wave 2: the left side runs two `1v1→1` heats, while the right side runs one `3p→2`. All three Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 12 players

```text
left side:  2 x [3p→2] -> 2 x [1v1→1] -> [1v1→1] --\
                                                        +-> [grand final 1v1→1]
right side: 2 x [3p→2] -> 2 x [1v1→1] -> [1v1→1] --/
```

- Wave 1: each side runs two `3p→2` heats. All four opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 13 players

```text
left side:  [3p→2] + 2 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                                    +-> [grand final 1v1→1]
right side: 2 x [3p→2] -> 2 x [1v1→1] -> [1v1→1] ----------------/
```

- Wave 1: the left side runs one `3p→2` plus two `1v1→1` heats, while the right side runs two `3p→2` heats. All five opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 14 players

```text
left side:  [3p→2] + 2 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                                    +-> [grand final 1v1→1]
right side: [3p→2] + 2 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --/
```

- Wave 1: each side runs one `3p→2` plus two `1v1→1` heats. All six opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 15 players

```text
left side:  4 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                         +-> [grand final 1v1→1]
right side: [3p→2] + 2 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --/
```

- Wave 1: the left side runs four `1v1→1` heats, while the right side runs one `3p→2` plus two `1v1→1` heats. All seven opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 16 players

```text
left side:  4 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                         +-> [grand final 1v1→1]
right side: 4 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --/
```

- Wave 1: each side runs four `1v1→1` heats. All eight opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 17 players

```text
left side:  [3p→1] + 3 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                                    +-> [grand final 1v1→1]
right side: 4 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] ----------------/
```

- Wave 1: the left side runs one `3p→1` plus three `1v1→1` heats, while the right side runs four `1v1→1` heats. All eight opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 18 players

```text
left side:  [3p→1] + 3 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                                    +-> [grand final 1v1→1]
right side: [3p→1] + 3 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --/
```

- Wave 1: each side runs one `3p→1` plus three `1v1→1` heats. All eight opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 19 players

```text
left side:  2 x [3p→1] + 2 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                                         +-> [grand final 1v1→1]
right side: [3p→1] + 3 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] -----------/
```

- Wave 1: the left side runs two `3p→1` plus two `1v1→1` heats, while the right side runs one `3p→1` plus three `1v1→1` heats. All eight opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

### 20 players

```text
left side:  2 x [3p→1] + 2 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --\
                                                                         +-> [grand final 1v1→1]
right side: 2 x [3p→1] + 2 x [1v1→1] -> 2 x [1v1→1] -> [1v1→1] --/
```

- Wave 1: each side runs two `3p→1` plus two `1v1→1` heats. All eight opening heats can run simultaneously.
- Wave 2: each side runs two `1v1→1` heats. All four Wave 2 heats can run simultaneously.
- Wave 3: each side runs one `1v1→1` side final. Both side finals can run simultaneously.
- Wave 4: the two side winners meet in the grand final.
- Wait behavior: none.

## Notes By Player Band

### 2-3 players

- This is the smallest useful bracket band.
- `2` players is just a direct grand final.
- `3` players uses a single opening `3p→2` qualifier so nobody sits out wave 1.

### 4-8 players

- This should feel like the “standard small-party bracket” band.
- `5-8` all land at **3 waves**, which keeps them close in total length.
- `4` players remains a **2-wave exception** because adding a fake trim wave would feel padded.
- `5`, `6`, and `7` now use opening `3-player` heats instead of first-round byes.

### 9-20 players

- This should feel like the “big-room bracket” band. All counts resolve in **4 waves**.
- `12-16` land exactly on the 8-player main draw after the opening wave (gentle `3p→2` + `1v1` openers), so **every wave after wave 1 is pure `1v1`**.
- `17-20` use harsh `3p→1` openers to trim a large field directly onto the 8-player main draw in one wave; everything after is pure `1v1`.
- `9`, `10`, `11` are the **only** counts that cannot pack into 8 survivors in a single all-play wave (their maximum survivor counts are `6`, `6`, `7`). They therefore add **one gentle `3p→2` heat in wave 2** on the heavy side, and the lighter side’s finalist **waits** for the merge. This is the one unavoidable irregularity in the entire 2-20 range, and it is always gentle (no harsh trims, no opening bye).

## Bye Policy

### First-round byes are not allowed

The opening wave should always contain active heats.

If the bracket would otherwise create a first-round bye, replace it with a `3-player` heat instead.

### Later-wave waits are acceptable in small edge cases

Counts such as `5`, `9`, and `11` can still produce a shorter side that waits in a later wave after everybody has already played once.

That is acceptable because:

- the opening wave stays active for all players
- the overall runtime band is preserved
- the waiting player has already earned their place through play rather than receiving a literal bye

### Bad byes

Byes are bad when they:

- appear in wave 1
- skip players deep into the tree
- create empty-looking semifinals or finals
- make one side of the TV bracket feel obviously less real than the other

Recommended product rule:

- **opening-wave byes are not allowed**
- **later-wave waits are acceptable only when they are a consequence of the no-bye opening rule**

## Heat Size Policy

### Default policy

- use `1v1` heats everywhere possible after the opening wave
- advance exactly one winner from each later-round heat

### Allowed exception

- allow `3-player` heats in the opening wave for any bracket size that would otherwise create a first-round bye
- allow `3p→2` when the bracket needs to keep two players alive on that side
- allow `3p→1` when the bracket needs to cut an overfull side down quickly

Fairness note (survival odds):

- `1v1` → **1/2** survive (the baseline).
- `3p→2` → **2/3** survive. This is *gentler* than a `1v1`: a player only needs to avoid last place. That is why it is the preferred way to keep an under-filled side active — it is strictly kinder than a literal bye is to everyone else.
- `3p→1` → **1/3** survive. This is *harsher* than a `1v1`; reserve it for the large-field trims (17-20) where one wave must remove many players.
- Placement rule: `3-player` heats are pushed **as early as possible**. All of them are in the opening wave except the single `3p→2` wave-2 heat that counts `9/10/11` are forced to use. Never place a `3-player` heat at the side-final or grand-final level.
- If formal seeding is ever added, keep the gentle/harsh gradient: spread `3p→1` trims so no single seed lane is disproportionately punished.

Examples:

- `Shave the Yak` and `Fire Match Blow Shake` are strong fits for `3-player` opening heats
- `Tap Speed` can support this design if it treats the opening `3-player` heat as a simultaneous sprint with either top `2` or top `1` advancing, depending on bracket size

### Why not default to `4-player` heats

- the TV tree stops looking like a classic bracket
- ranking/tie resolution gets much more complex
- games built around head-to-head tension lose clarity

## TV Rendering Rules

### Layout

The shared display should render:

- an outer **left** branch
- an outer **right** branch
- a centered **grand final** heat
- completed connector lines that show exactly where winners advance next

### Heat cards

Each heat card should show:

- participant names or avatars
- heat status: `pending`, `in_progress`, `complete`
- advancing player once resolved
- current-wave highlighting when the heat is active

Special rendering rules:

- `3-player` heats render as one heat card with three entrant rows, not as a fake mini-bracket inside the card
- later-wave waits render as promoted finalist slots, not as empty placeholder boxes
- future heats remain visible but dimmed so the overall bracket silhouette stays readable

### Synchronous wave display

When a level is active, the TV may choose any of these presentation styles without changing bracket semantics:

- full bracket overview with all active heats highlighted
- bracket overview plus one featured heat panel
- split-screen or mosaic view for games where every heat is actively watchable

## Scheduling Rules

### Wave lifecycle

For each bracket level:

1. reveal the active heats for that level
2. run a shared countdown if the game needs one
3. start all heats in the level
4. wait for all heats to resolve
5. advance winners into the next fixed slots
6. reveal the next level

### Timing implication

Bracket duration should be estimated from:

- one intro/overview beat
- plus **one block per wave**
- plus a short delay between waves
- plus a final champion reveal

That estimate is much more stable than counting individual heats, because same-level heats are meant to run together.

## Seeding and Side Assignment

For party-game use, random seeded placement is acceptable.

Recommended rule:

- shuffle entrants with Gamma’s seeded RNG
- assign them into left/right bracket slots so the two sides differ by at most one player
- if host-controlled seeding is added later, distribute seeds across left and right using a standard serpentine pattern

The critical rule is not the exact seed algorithm. The critical rule is that **side placement stays fixed after bracket creation**.

## Implementation Touchpoints

| File | Recommended change |
|---|---|
| `server/src/utils/bracket.ts` | replace round-by-round reshuffle logic with a fixed-tree builder; precompute all levels; add deterministic winner placement into the next heat; support opening `3p→1` and `3p→2` heats |
| `server/src/schema/BracketState.ts` | extend `Heat` metadata with fields such as `side`, `level`, `slot`, `nextHeatId`, and per-heat `advancerCount` |
| `server/src/schema/GameConfig.ts` | clarify that bracket mode means a reusable single-advancer bracket; consider renaming or aliasing `"1v1_bracket"` if opening `3-player` heats are supported |
| `server/src/games/registry-03-tap-speed/index.ts` | add explicit support for opening `3-player` heats if bracket mode must stay consistent across all sizes |
| `server/src/games/registry-17-fire-match-blow-shake/index.ts` | adopt fixed bracket levels and support opening `3p→1` / `3p→2` heats |
| `server/src/games/registry-19-shave-the-yak/index.ts` | adopt fixed bracket levels and support opening `3p→1` / `3p→2` heats |
| viewer bracket UI | render explicit left/right branches, opening `3-player` heats, later-wave waits, current-wave highlighting, and the centered final |
| player bracket UI | show current heat, next possible heat, and waiting state while other heats in the same level finish |

## Recommended Schema Direction

The current schema is close, but a March Madness bracket needs explicit tree metadata.

Recommended additions on `Heat`:

- `side: "left" | "right" | "center"`
- `level: number`
- `slot: number`
- `nextHeatId: string`
- `nextHeatSlot: number`
- `advancerCount: number`
- optional `displayOrder: number`

Recommended semantic change:

- `BracketRound` should mean **one bracket level / one synchronous wave**, not “whatever set of heats happens to be pending right now”

## Testing Plan

### Server tests

- bracket creation for every player count from `2` to `20`
- side sizes differ by at most `1`
- all advancers stay on their original side until the grand final
- no first-round byes are generated
- opening waves use `3p→2` and `3p→1` in the expected player-count bands
- synchronous levels complete before the next level starts

### Client tests

- TV bracket renders left, right, and center correctly for representative sizes: `5`, `8`, `12`, `20`
- current active wave is highlighted consistently
- opening `3-player` heats render correctly on TV and phone waiting screens
- later-wave waits render as promoted finalist slots rather than blank boxes

### Manual verification

- run `Tap Speed` with `8` players and confirm a classic left/right duel bracket
- run `Shave the Yak` with `12` players and confirm same-level heats can play simultaneously
- run `Fire Match Blow Shake` with `5`, `9`, and `20` players and confirm first-round byes are replaced with opening `3-player` heats
- confirm that winners always advance into fixed visible downstream slots with no reshuffle

## Final Recommendation

Adopt a **fixed-tree, left/right March Madness bracket** with level-based synchronous scheduling, banded runtime targets, and a mostly-`1v1` heat policy.

Specifically:

- `4-8` should normalize to a **3-wave** bracket when possible
- `9-20` should normalize to a **4-wave** bracket
- first-round byes should be replaced with opening `3-player` heats across all bracket sizes
- opening `3-player` heats may use either `3p→2` or `3p→1`, depending on the player count and target shape

This gives Gamma a bracket system that is TV-friendly, generic across compatible games, and much more consistent in total play time across the lobby sizes that matter most.
