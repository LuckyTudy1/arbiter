# Training Arbiter

Arbiter can evaluate positions in two ways:

- **Classical**: hand-written rules (material, piece squares, mobility, king
  safety, pawn structure, passed pawns).
- **Network** (NNUE): a neural network trained on positions from Arbiter's own
  games. A network can be **residual**, which means it learns a correction
  that is added to the classical evaluation instead of the whole evaluation.

<!-- BUILT-IN -->

## The Lab (in the browser)

The **Lab** tab trains the network on your device.

1. Press **Start training**. Arbiter plays games against itself with the
   current network, keeping the quiet positions of each game with the score
   its search gave them and the result of the game.
2. Every 4,000 positions it learns from the new ones, and keeps playing with
   what it has learned.
3. The session ends after 20,000 positions, or when you press **Stop and
   save**. Arbiter then makes two more passes over the session's positions
   and up to 10,000 saved from earlier sessions.
4. The new network plays a 40-game match against the current one: 20
   openings, each played once with each colour, both sides searching the same
   number of nodes per move.
5. If the new network scores **more than half the points**, it is kept: from
   then on Arbiter plays (as the full-strength Arbiter bot), analyses, reviews
   and hints with it. Otherwise the current network stays, and the session's
   positions are saved for the next session.

When there is no built-in network, the first session starts from a network
whose output is zero, so it plays exactly like the classical evaluation until
it has learned something; the test match is then against the classical
evaluation.

### The estimated rating

A kept network changes the estimated rating by the match result, allowing for
luck. A 40-game match is noisy: its 95% margin is typically ±70 Elo. So the
measured difference is multiplied by `30² / (30² + sd²)`, where `sd` is the
match's standard error in Elo (margin ÷ 1.96), and capped at 50 points. With a
typical margin this keeps about a sixth of the measured gain; a lucky +100 in
a noisy match adds about 16 points. This is the posterior mean for a prior
that most sessions change the strength by a few tens of points at most, so
the rating does not drift up from lucky matches. The full-strength Arbiter bot
shows this rating.

### Saving

Everything is saved in this browser (`localStorage`): the network, the
rating, the session history and up to 10,000 positions. **Export network**
downloads the network with its rating as JSON; **Import** loads one (also
accepted by the UCI `EvalFile` option); **Reset to built-in** deletes what was
trained here. Clearing site data deletes it too, so export networks you want
to keep. Training uses CPU and battery and needs Web Workers.

## The same training from the command line

```bash
npm run train -- --sessions 5
```

Each session is the Lab's session: self-play, learning, a test match, and the
network kept only if it scores more than half. Options: `--net FILE` (start
network, default `arbiter-nnue.json`), `--out DIR` (default
`.arbiter-training`; the current network is `network.json` and the history
`state.json`, and a later run continues from them), `--positions N` per
session (default 20000), `--pairs N` test-match pairs (default 20),
`--soft-nodes N` and `--hard-nodes N` per self-play move (default 3000 and
12000; test games search half as many) and `--seed N`.

## Training a network from scratch

A strong network needs millions of positions, which takes hours of CPU time.
These tools do that on a computer with several cores.

### 1. Generate positions

```bash
node tools/datagen.js --out data/gen1 --jobs 4
```

Each worker plays Arbiter against itself from 8 random opening moves, searching
5,000 nodes per move (at most 20,000). Openings already worse than ±3 pawns are
skipped. Positions where the side to move is in check, or the best move is a
capture or promotion, are left out, as are scores past ±30 pawns. A game is
adjudicated as won after 8 plies in a row scoring 10 pawns or more for the
same side, and as drawn after 20 plies in a row within 0.1 pawns from ply 120
on, or at 400 plies. Each line is:

```
<FEN> | <score in centipawns, White's view> | <result for White: 1, 0.5 or 0>
```

Workers append to their own files, so a run can be stopped and restarted at
any time. `--model FILE` plays with a network instead of the classical
evaluation, for the next generation of data.

### 2. Train

```bash
gcc -O3 -march=native -fopenmp -o train tools/nnue/train.c -lm
./train --hidden 128 --mirror --epochs 30 --batch 2048 --out net.bin data/gen1/*.txt
node tools/nnue/pack.js net.bin arbiter-nnue.json --name gen1
```

The trainer holds out the last 1% of each file (`--val`), which are whole games
it does not train on, or the positions in `--valfile FILE`, and saves the
epoch with the lowest validation loss. `--mirror` also trains on every
position mirrored left to right (the network does not see castling rights,
so this is the same evaluation problem). `--wd` adds weight decay.

For a residual network, first add the classical evaluation to each position:

```bash
node tools/nnue/annotate.js data/gen1/*.txt --out data/gen1-annotated
./train --residual --hidden 64 --mirror --out net.bin data/gen1-annotated/*.txt
```

### 3. Test

A network is only better if it wins games. Test it against the classical
evaluation at equal time per move:

```bash
npm run sprt -- --base arbiter-engine.js --base-option EvalFile=classical \
  --new-option EvalFile=/full/path/arbiter-nnue.json --movetime 100
```

Copy a network that passes to `arbiter-nnue.json` at the repository root and
run `npm run build`: the page and the UCI engine then use it by default.

## The network

| | |
|---|---|
| Inputs | 768: each piece (6 kinds, 2 colours) on each square, seen from each side; own pieces first, Black's board flipped |
| Hidden layer | `hidden` units (16 to 1024), one accumulator per side sharing the weights, SCReLU activation (`clamp(x, 0, 1)²`) |
| Output | 8 buckets chosen by the number of pieces on the board: `bucket = floor((pieces − 2) × 8 / 31)` |
| Evaluation | `400 × (bias + Σ w·act(side to move) + Σ w·act(other side))` centipawns, plus the classical evaluation for a residual network |

The accumulators are updated incrementally as moves are made and unmade in the
search, so a network with 128 hidden units searches about as fast as the
classical evaluation.

Training minimises `(sigmoid(out) − target)²` with Adam, where

```
target = 0.75 × sigmoid(score / 400) + 0.25 × result
```

both from the side to move's view. The JSON format (`"format": "arbiter-nnue"`)
stores each weight tensor as base64 little-endian 16-bit integers with a scale.
The same code (`training.js`) trains in the Lab, in `tools/train.js` and in
the tests, and its loss matches the engine's own evaluation.

## Playing with a network (UCI)

The UCI engine uses `arbiter-nnue.json` beside `arbiter-engine.js` when it
exists. `EvalFile` chooses another:

```text
setoption name EvalFile value /full/path/to/network.json
setoption name EvalFile value classical
setoption name EvalFile value built-in
```

<!-- RESULTS -->
