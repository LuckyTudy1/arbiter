# Training Arbiter

Arbiter can evaluate positions in two ways:

- **Classical**: hand-written rules (material, piece squares, mobility, king
  safety, threats, pawn structure, passed pawns), with weights fitted to
  positions from Arbiter's own games.
- **Network** (NNUE): a neural network trained on positions from Arbiter's own
  games. A network can be **residual**, which means it learns a correction
  that is added to the classical evaluation instead of the whole evaluation.

There is no built-in network yet. On the 400,000 self-play positions
generated so far, a network is less accurate on held-out games than the
classical evaluation, or (residual) barely more accurate, and it slows the
search by 20 to 40% (see [Results](#results)). So the page and the UCI engine
use the classical evaluation, with its weights fitted to the same positions
([Fitting the classical evaluation](#fitting-the-classical-evaluation)). The
Lab and `npm run train` start from a residual network that plays exactly like
it.

## The Lab (in the browser)

The **Lab** tab trains the network on your device.

1. Press **Start training**. Arbiter plays games against itself with the
   current network, keeping the quiet positions of each game with the score
   its search gave them and the result of the game. Every tenth game (the
   3rd, 13th, 23rd, ...) is held back and not learned from.
2. Every 4,000 positions it learns from the new ones, and keeps playing with
   what it has learned.
3. The session ends after 20,000 positions, or when you press **Stop and
   save**. Arbiter then makes two more passes over the session's positions
   and up to 20,000 saved from earlier sessions. Of the network before these
   passes and after each one, the one that best predicts the held-back games
   is the candidate.
4. If the candidate predicts the held-back games no better than the current
   evaluation, it is not kept and no match is played.
5. Otherwise it plays a test match against the current evaluation: openings
   played once with each colour, each side searching a fixed number of nodes
   per move, but the slower side fewer, in proportion to its measured speed,
   so both get the same thinking time as in real play. The match is a
   sequential test: it stops as soon as the results show the candidate is
   about 40 Elo stronger, or that it is not stronger, and after 40 pairs at
   most.
6. Only a candidate the match shows to be stronger is kept: from then on
   Arbiter plays (as the full-strength Arbiter bot), analyses, reviews and
   hints with it. Otherwise the current evaluation stays, and the session's
   positions are saved for the next session.

When there is no built-in network, the first session starts from a network
whose output is zero, so it plays exactly like the classical evaluation until
it has learned something; the test match is then against the classical
evaluation.

Most sessions will not find a stronger network. The classical evaluation is
already fitted to 430,000 positions, and a network costs search speed, which
a few tens of thousands of positions cannot make up for (see
[Results](#results)). The Lab says so after each session.

The trainer first fits the loss's scale to the starting evaluation (for the
classical evaluation, `sigmoid(eval / 300)` fits the targets better than
`sigmoid(eval / 400)`). Without this, most of what a residual network learned
was to stretch the classical scores by about a third, which lowers the loss
without telling any position apart better.

### The estimated rating

A kept network changes the estimated rating by the match result, allowing for
luck. A short match is noisy: its 95% margin is typically ±70 to ±120 Elo. So
the measured difference is multiplied by `30² / (30² + sd²)`, where `sd` is
the match's standard error in Elo (margin ÷ 1.96), and capped at 50 points.
This is the posterior mean for a prior that most sessions change the strength
by a few tens of points at most. In simulations of the test, a network no
stronger than the current one is kept about 3% of the time, one 50 Elo
stronger about a third of the time, and one 100 Elo stronger about 85%. The
full-strength Arbiter bot shows this rating.

An earlier build kept any network that scored more than half the points in
40 games at equal nodes. That kept networks about as often as a coin toss
(51% in one browser session), and they were weaker at equal time (see
[Results](#results)), while the rating went up. Networks it kept are set
aside when the Lab next loads, with a note; their positions are kept.

### Saving

Everything is saved in this browser (`localStorage`): the network, the
rating, the session history and up to 20,000 positions (fewer if the browser
runs out of room). **Export network**
downloads the network with its rating as JSON; **Import** loads one (also
accepted by the UCI `EvalFile` option); **Reset to built-in** deletes what was
trained here. Clearing site data deletes it too, so export networks you want
to keep. Training uses CPU and battery and needs Web Workers.

## The same training from the command line

```bash
npm run train -- --sessions 5
```

Each session is the Lab's session: self-play with held-back games, learning,
the held-out check and the test match at equal time. Options: `--net FILE`
(start network, default `arbiter-nnue.json`), `--out DIR` (default
`.arbiter-training`; the current network is `network.json` and the history
`state.json`, and a later run continues from them), `--positions N` per
session (default 20000), `--pairs N` the most test-match pairs (default 40),
`--soft-nodes N` and `--hard-nodes N` per self-play move (default 3000 and
12000; test games search two thirds as many, less for the slower side) and
`--seed N`. A training folder from the earlier build is set aside (renamed
`*.v2`).

## Fitting the classical evaluation

Every weight of the classical evaluation is in the `EVAL_PARAMS` block of
`arbiter-engine.js`: material, piece-square tables, pawn structure, passed
pawns, mobility, outposts, rooks, king shelter and king danger, threats and
safe checks, each with a middlegame and an endgame value. `tools/tune.js`
fits them to positions from `tools/datagen.js` (Texel tuning):

```bash
npm run tune -- data/gen1/*.txt --valfile data/val.txt          # report only
npm run tune -- data/gen1/*.txt --valfile data/val.txt --write  # rewrite the block
npm run build
```

Once the game phase is known, the evaluation is linear in its weights. So the
tool reduces each position to the coefficient of each weight, and fits all
of them at once by gradient descent. The loss is

```
(sigmoid(eval / K) - target)^2,   target = 0.75 × sigmoid(score / 400) + 0.25 × result
```

K is fitted to the current weights first and then held, so the fit changes
how the terms compare with each other rather than the size of the scores,
which the search's pruning margins are set for. A small penalty keeps rarely
seen weights near their current values. The iteration with the lowest loss on
the validation positions (`--valfile`, or else the last 2% of each file) is
kept. Before fitting, the tool checks that it reads every position exactly as
the engine evaluates it (to within rounding). A new evaluation term therefore
goes in both `evaluateClassical` and the tool's `Tracer`, starting at weight
0; `test/tune.js` checks the two agree with every weight changed. As with
networks, only games decide: test the result with `npm run sprt`.

Options: `--iterations N` (default 400), `--lr X` (2), `--lambda X` (0.75),
`--reg X` (1e-9), `--scale K` (fitted), `--limit N` positions per file and
`--out FILE` (the weights as JSON).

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

## Results

Loss on 8,564 positions from held-out self-play games, each evaluation at its
best sigmoid scale (lower is better). The positions came from about 5,000
games of the classical engine searching 5,000 nodes a move; the networks were
trained with `--mirror`.

| Evaluation | Positions trained on | Held-out loss |
|---|---|---|
| Classical, hand-set weights | | 0.01080 |
| Network, 128 hidden units | 87,000 | 0.01356 |
| Network, 128 hidden units | 172,000 | 0.01236 |
| Network, 128 hidden units | 347,000 | 0.01166 |
| Residual network, 64 hidden units | 163,000 | 0.01114 |
| Classical, fitted weights | 400,000 | 0.00989 |
| Classical, fitted, with threat, safe-check and passed-pawn terms | 433,000 | 0.00915 |

Each doubling of the data took about 0.0007 to 0.0012 off a network's loss.
So a network needs around a million positions just to match the hand-set
classical evaluation, and many more to match the fitted one. Fitting the
classical evaluation's 1,127 weights needs far less data.

Games at a fixed time per move (`tools/sprt.js`: paired openings, Elo with
its 95% interval):

| Change | Against | Time a move | Pairs | Elo |
|---|---|---|---|---|
| Fitted weights | hand-set weights | 60 ms | 130 | +87 (+49 to +127) |
| Pawn threats, blocked passed pawns, pawn phalanx, bishop pawns, minor behind pawn; refitted | fitted weights | 60 ms | 80 | +62 (+18 to +108) |
| Threats by minor pieces and rooks, undefended pieces, safe checks, passed pawns with a free path; refitted | the row above | 60 ms | 80 | +70 (+23 to +121) |

### Networks trained in the Lab

Measured in December 2026 with the fitted classical evaluation above.

The earlier Lab build ran three full sessions (20,000 positions each, two
from the command line and one in a browser). Two networks were kept, after
scoring 56% and 51% in their 40-game matches at equal nodes. The first was
then tested at equal time:

| Network | Against | Time a move | Pairs | Elo |
|---|---|---|---|---|
| Kept by a Lab session (56% at equal nodes) | classical | 60 ms | 60 | −91 (−143 to −43) |
| A residual network whose output is zero, so it evaluates exactly like the classical evaluation | classical | 60 ms | 34 | −82 (−153 to −18) |

So almost all of the loss is search speed. Through UCI at 60 ms a move, a
64-unit residual network searched 36% fewer nodes per move than the classical
evaluation (18 to 32% fewer in single-process tests, depending on the
positions). A network has to be worth that much before it can help.

Held-out loss of residual networks (64 hidden units) trained with the Lab's
trainer, on 9,632 positions from held-out games of a recent engine:

| Training positions | Loss scale | Classical | Network |
|---|---|---|---|
| 20,000 | 400 (the old trainer) | 0.009211 | 0.009198 after 2 passes, then worse |
| 290,000 | 400 (the old trainer) | 0.009211 | 0.008703 |
| 290,000 | fitted (≈300) | 0.008055 | 0.008027 after 1 pass, then worse |

At the old fixed scale, the network's apparent 5% gain was almost all from
stretching the classical scores; at the scale that suits the classical
evaluation, 290,000 positions buy a 0.3% gain. That is far too little to pay
for the lost speed, which is why the Lab now checks both before keeping a
network.
