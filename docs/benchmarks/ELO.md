# Arbiter's Elo

Arbiter's rating measured in real games against Stockfish, and a record of
every engine change since then with its measured effect, so the rating can be
kept up to date without repeating the whole calibration.

**Current estimate: see [Running total](#running-total).**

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
(both snapshots made with `engine.sh`).

The tactics check uses `tools/elo/epdtest.js`:

```sh
node tools/elo/epdtest.js ~/arbiter-elo/engines/v3.2/arbiter.sh wacnew.epd 1000
```
