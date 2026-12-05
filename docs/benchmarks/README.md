# Benchmarks

Saved measurements, so later versions can be compared under the same
conditions. All runs used a shared 4-core cloud machine with other jobs
running, so timings and results carry extra noise.

## Against Stockfish 16 (`UCI_LimitStrength`, `UCI_Elo 2100`)

```sh
npm run match -- --opponent /usr/games/stockfish --opponent-elo 2100 \
  --games 120 --movetime 200 --seed 11 --out report.json --pgn games.pgn
```

Both runs used 60 seeded 8-ply openings with colours swapped, 200 ms per move,
a 320-ply cap and the classical evaluator.

| Version | Wins | Draws | Losses | Unscored | Score | Relative Elo (95% interval) | Files |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 3.0 | 76 | 3 | 40 | 1 | 65.1% | +106 (−20 to +270) | `v3.0-vs-stockfish-uci2100-200ms.*` |
| 3.1 | 78 | 4 | 37 | 1 | 67.2% | +123 (−5 to +296) | `v3.1-vs-stockfish-uci2100-200ms.*` |

The two versions are within noise of each other. That is expected: the only
search changes in 3.1 are the hash keys and always finishing depth 1. `UCI_Elo` is calibrated by Stockfish for longer games, so these
results are relative to that setting at 200 ms, not absolute ratings.

## Search changes tested with SPRT

```sh
npm run sprt -- --new candidate.js --base-ref <commit> --movetime 40 \
  --elo0 0 --elo1 10 --max-pairs 1500
```

| Change | Pairs | W/D/L | Elo (95%) | LLR (bounds ±2.94) | Outcome |
| --- | --- | --- | --- | --- | --- |
| Internal iterative reduction: depth − 1 at depth ≥ 4 without a hash move | 500 | 380/240/380 | +0.0 (−19 to +19) | −0.54 | Stopped, no gain shown; not merged |
| Quiet-move SEE pruning: skip non-PV quiet moves losing more than 40·depth² at depth ≤ 6 | 506 | 359/277/376 | −5.8 (−24 to +12) | −1.28 | Stopped, no gain shown; not merged |

Neither change showed a gain, so neither is in the engine. A change is merged
only when the test accepts H1.

## "Played like" calibration

```sh
node tools/calibrate-played-like.js --games 8 --jobs 4 --max-plies 200 --out calib.json
node tools/calibrate-played-like.js --fit docs/benchmarks/played-like-calibration.json
```

120 bot-vs-bot games (each bot against itself and the next bot up, 8 games
per pairing, colours alternating), each reviewed at 600 ms per position like
the app's "standard" review. Games still going at 200 plies count as draws.
The per-side accuracy behind the "played like" table in `web/coach.js` is in
`played-like-calibration.json`; [REVIEW.md](../REVIEW.md#played-like)
explains the fit.

| Bot | Rating | Sides | Accuracy (mean ± sd) | Median |
| --- | --- | --- | --- | --- |
| Pip | 400 | 24 | 54.8 ± 14.9 | 56.0 |
| Juniper | 700 | 32 | 72.7 ± 12.6 | 74.0 |
| Marlow | 1000 | 32 | 79.4 ± 13.1 | 82.2 |
| Sloane | 1300 | 32 | 80.5 ± 14.0 | 84.4 |
| Viktor | 1600 | 32 | 84.4 ± 7.5 | 85.4 |
| Ingrid | 1900 | 32 | 85.8 ± 10.9 | 90.2 |
| Orion | 2200 | 32 | 91.5 ± 8.3 | 95.4 |
| Arbiter | 2500 | 24 | 98.9 ± 1.1 | 99.3 |

Arbiter's own games score so high partly because the reviewer is the same
engine, which agrees with its own choices.
