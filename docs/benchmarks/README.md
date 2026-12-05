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
