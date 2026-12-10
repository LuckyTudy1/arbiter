# Arbiter's Elo

Arbiter's rating measured in real games against Stockfish, and a record of
every engine change since then with its measured effect, so the rating can be
kept up to date without repeating the whole calibration.

**Measured now: 2618 ± 47** (engine at 6255eba, 240 games against
Stockfish 16 at `UCI_Elo` 2500 and 2700, 10+0.1; see the
[re-check](#re-check-against-stockfish)).

**Baseline: 2570 ± 47** (main at 42dd949, 760 games against Stockfish 16,
10+0.1). The changes between the two and their measured effect are in
[Changes since the baseline](#changes-since-the-baseline).

## How it is measured

Arbiter plays Stockfish 16 with `UCI_LimitStrength=true` at several
`UCI_Elo` settings. For each setting:

- score `s` = (wins + draws/2) / games, from Arbiter's side
- Elo difference `d = -400 · log10(1/s − 1)`
- Arbiter's Elo at that level = `UCI_Elo + d`

Each opening is played twice with colours swapped, so the pair of games is
the independent unit; standard errors come from the spread of pair scores.
A level where Arbiter scores 0% or 100% gives no estimate and is dropped.
The levels are combined by an inverse-variance weighted mean of the levels
scoring 25–75% (if none, of every usable level). Two checks are reported
beside it: the same mean over every usable level, and one rating fitted to
all games at once by maximum likelihood with a bootstrap interval.

### What the number means

Stockfish's `UCI_Elo` is anchored to the CCRL 40/4 list (Stockfish's source:
"anchoring to CCRL Elo (goldfish 1.13 = 2000) and a fit through Ordo derived
Elo for match (TC 60+0.6)"). The games here are 10+0.1, faster than that
fit, so the figure is Arbiter's rating on Stockfish's `UCI_Elo` scale at
10+0.1 on this machine, not a CCRL, FIDE or chess.com rating. The 95%
intervals cover the game results only; they do not include any error in
Stockfish's own calibration.

## Settings

| | |
| --- | --- |
| Opponent | Stockfish 16 (Ubuntu package `stockfish` 16-1build1), `UCI_LimitStrength=true`, `UCI_Elo=<level>`, `Threads=1`, `Hash=16` |
| Arbiter | `arbiter-engine.js` under Node 22 (UCI), classical evaluation (no network file), default options |
| Time control | 10 s + 0.1 s a move for both sides |
| Openings | `8moves_v3.pgn` from official-stockfish/books (commit 37751b0; sha256 `5835239f…d17e`), random order, seed 20261210; each opening played twice with colours swapped |
| Games | 60 openings = 120 games a level, 3 at a time on a 4-core machine; no adjudication; no time margin beyond fastchess's default |
| Runner | fastchess 1.8.3-alpha, commit 319f46b, built from source |

## Baseline: main at 42dd949 (engine "Arbiter 3.1", December 2026)

The engine on `main` after PR #4 (engine file last changed in 80cefe5;
sha256 `b81c0b00…2bf359`). 760 games, played 10 December 2026.

| UCI_Elo | Games | W | D | L | Score | Elo diff | Arbiter at this level | 95% interval | Pairs (0, ½, 1, 1½, 2) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2700 | 120 | 25 | 17 | 78 | 27.9% | −165 | 2535 | 2465–2595 | 25, 12, 17, 3, 3 |
| 2500 | 120 | 73 | 11 | 36 | 65.4% | +111 | 2611 | 2545–2686 | 7, 6, 16, 5, 26 |
| 2200 | 120 | 88 | 7 | 25 | 76.2% | +203 | 2403 | 2336–2486 | 3, 2, 17, 5, 33 |
| 1900 | 120 | 114 | 1 | 5 | 95.4% | +527 | 2427 | 2320–2699 | 0, 0, 5, 1, 54 |
| 1600 | 120 | 115 | 0 | 5 | 95.8% | +545 | 2145 | 2032–2476 | 0, 0, 5, 0, 55 |
| 1350 | 40 | 40 | 0 | 0 | 100% | — | dropped (100%) | — | 0, 0, 0, 0, 20 |

| Combination | Levels | Elo (95%) |
| --- | --- | --- |
| **Primary: inverse-variance mean of levels scoring 25–75%** | 2500, 2700 | **2570 ± 47** |
| Check 1: inverse-variance mean of every usable level | 1600–2700 | 2493 ± 37 |
| Check 2: one rating fitted to all games (maximum likelihood, 4000 bootstrap resamples of pairs) | 1600–2700 | 2516 (2474–2559) |

Arbiter never lost on time. One game (1900, round 25) was won when
Stockfish ran out of time; it counts as a win like any other result.

Notes on the run:

- The plan was 2500, 2200, 1900, 1600 and 1350. Arbiter scored 65% at 2500,
  so 2700 was added above it to have a level on each side of 50%. 1600 and
  1350 were first played as 40-game probes, to be extended to 120 games only
  if the probe was not a clean sweep: 1600 dropped half a point in the probe
  (97.5%) and was extended with 80 more games (seed 20261211); 1350 was 40/40
  and is dropped.
- The levels do not agree perfectly. 2200 and below give lower ratings than
  2500 and 2700, so Stockfish's weakened levels are not evenly spaced at this
  time control when measured against Arbiter. That is why the checks, which
  include the low levels, come out lower than the primary figure. The
  primary figure uses only the levels nearest Arbiter's strength, as the
  method says.

Tactics check: WAC (the corrected 300-position `wacnew.epd` from the Arasan
repository, commit 0b3ed48, sha256 `9bfb7b42…1d4d46`) at `go movetime 1000`:
**252 of 300 solved (84.0%)**. The moves played are in
`elo/main-42dd949-wac-1000ms.json`.

The games are in `elo/main-42dd949-elo*.pgn.gz`;
`python3 tools/elo/analyze.py` on the unzipped files reproduces the tables.

## Changes since the baseline

Each change is tested against the version before it in self-play with
`tools/elo/sprt.sh` (SPRT, logistic Elo, H0: ≤ 0, H1: ≥ elo1, α = β = 0.05,
8moves_v3 openings with both colours). A change is kept only when the test
accepts H1. The Elo column is that match's estimate with its 95% interval.
Self-play gains usually shrink against other engines, so the sum is an
upper guide; the [re-check](#re-check-against-stockfish) plays Stockfish
again directly. The games of test N are in `elo/sprt-N-*.pgn.gz` (engine
comments removed). Tests at 5+0.05 are used where 10+0.1 would take too long
to settle a small difference; both engines get the same clock. A test stopped
before a decision counts as rejected; its row gives the last result fastchess
printed (the stored file also holds the few games finished after it).

Change 4 plays exactly the same moves faster, so it was timed rather than
played: 7 positions searched to depth 12, alternating old and new engine 4
times on an idle machine, took 3365 ms on average before and 3115 ms after
(8% faster; 5%–13% across the 4 pairs).

| # | Change | Time control | Games | W / D / L | Elo (95%) | SPRT | Kept |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Clock time management (soft and hard limits scaled by best-move stability and falling scores; Move Overhead option) and a cache of classical evaluations (same search, 4–14% faster) | 10+0.1 | 274 | 127 / 101 / 46 | +106 ± 33 | H1 accepted (LLR 2.96, bounds ±2.94, elo1 10) | Yes |
| 2 | Correction history: the static evaluation is corrected by how far searches of positions with the same pawn structure came out above or below it | 5+0.05 | 1496 | 501 / 581 / 414 | +20 ± 14 | H1 accepted (LLR 2.97, bounds ±2.94, elo1 10) | Yes |
| 3 | ProbCut: at depth ≥ 5 a capture that still beats beta + 200 in a search 4 plies shallower cuts the node | 5+0.05 | 1920 | 578 / 787 / 555 | +4 ± 12 | Stopped undecided (LLR −0.24) | No |
| 4 | Speed-ups only: null-move hashing, king-zone table and piece list in the evaluation, fewer allocations. Node counts, moves and scores identical at fixed depth on 700 positions (WAC and STS) | — | — | — | not played | none (same search) | Yes |
| 5 | Four search changes tested together: capture history for ordering captures, one more reduction at expected cut nodes, one more reduction for quiet moves when the hash move is a capture, and searching a non-singular hash move one ply shallower when its stored score already beats beta | 5+0.05 | 2120 | 642 / 868 / 610 | +5 ± 11 | Stopped undecided (LLR 0.07); the run was resumed once after the machine restarted at game 320 | No |

## Re-check against Stockfish

The engine with changes 1, 2 and 4 kept (commit 6255eba, sha256
`58b6604f…604b72`), against Stockfish 16 at the two levels the baseline's
primary figure came from. The settings are the same as the baseline's, with
the same seed, so the same 60 openings were played at each level, 120 games a
level. These 240 games were played on 10 December 2026.

| UCI_Elo | Games | W | D | L | Score | Elo diff | Arbiter at this level | 95% interval | Pairs (0, ½, 1, 1½, 2) | Baseline at this level |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2700 | 120 | 32 | 17 | 71 | 33.8% | −117 | 2583 | 2516–2643 | 21, 12, 17, 5, 5 | 27.9%, 2535 |
| 2500 | 120 | 83 | 6 | 31 | 71.7% | +161 | 2661 | 2597–2738 | 5, 1, 20, 5, 29 | 65.4%, 2611 |

| Combination | Levels | Elo (95%) |
| --- | --- | --- |
| **Primary: inverse-variance mean of levels scoring 25–75%** | 2500, 2700 | **2618 ± 47** (baseline 2570 ± 47) |
| Check 2: one rating fitted to these games (maximum likelihood, 4000 bootstrap resamples of pairs) | 2500, 2700 | 2620 (2578–2663) |

Check 1 is the same as the primary figure here, because only these two levels
were played. The baseline's checks came out lower because they include the low
levels (see the notes above), so compare primary with primary: **2570 → 2618,
+48**.

The difference, paired opening by opening: at both levels each opening was
played by both versions, so the score of each pair of games can be compared
directly. Over the 120 openings the new version scored **6.0 points per 100
games more** than the baseline, 95% interval −1.6 to +13.7 (z = 1.55). Against
Stockfish alone, the gain is therefore likely but not shown at 95%. The
self-play tests of changes 1 and 2 above did show their gains at 95%; both
gains are larger in self-play than here, as is usual.

No game was lost on time: every decisive game ended in mate (217 of 240), and
every draw by repetition, the 50-move rule or insufficient material.

Tactics check, the same as the baseline's: WAC at `go movetime 1000`,
**249 of 300 solved (83.0%)**, against 252 for the baseline. A one-second
test differs by a few positions from run to run, and this run shared the
machine with the 2500 match. The changes kept do not aim at tactics.

The games are in `elo/branch-6255eba-elo2500.pgn.gz` and
`elo/branch-6255eba-elo2700.pgn.gz`, the WAC moves in
`elo/branch-6255eba-wac-1000ms.json`.

## Rerunning it

```sh
tools/elo/setup.sh                       # fastchess, the book, Stockfish check
tools/elo/engine.sh v3.2                 # snapshot this repository's engine
tools/elo/level.sh v3.2 2700             # 120 games against UCI_Elo 2700, ~20 min
python3 tools/elo/analyze.py ~/arbiter-elo/games/v3.2-elo*.pgn
```

`level.sh ENGINE LEVEL [ROUNDS] [SEED]` writes
`~/arbiter-elo/games/ENGINE-eloLEVEL-SEED.pgn` (`ELO_DIR` moves the bench).
To check a new version cheaply, play the one level where the last version
scored closest to 50%: 120 games there pin the rating to about ±60.

Self-play tests between two versions use `tools/elo/sprt.sh NEW BASE [TC] [ELO1]`
(both snapshots made with `engine.sh`). If a run is interrupted, fastchess
has saved its state in `$ELO_DIR/config.json`;
`./fastchess/fastchess -config file=config.json` (from `$ELO_DIR`) carries on
with the same counts and appends to the same PGN.

The tactics check uses `tools/elo/epdtest.js`:

```sh
node tools/elo/epdtest.js ~/arbiter-elo/engines/v3.2/arbiter.sh wacnew.epd 1000
```
