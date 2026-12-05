# Arbiter

A chess engine written from scratch in JavaScript, with a polished browser app
for playing, training and reviewing games, an optional trainable neural
evaluator and a self-play training platform. No runtime dependencies or
external engine code. Runs in a browser, as a UCI engine, or as a library.

### [▶ Play Arbiter in your browser](https://luckytudy1.github.io/arbiter/)

<p>
  <a href="https://luckytudy1.github.io/arbiter/"><img src="docs/screenshots/review-desktop.png" alt="Game review on a computer: each side's accuracy and played-like rating, the evaluation graph and the count of each move class, from brilliant to blunder" width="66%"></a>
  <a href="https://luckytudy1.github.io/arbiter/"><img src="docs/screenshots/review-phone.png" alt="Game review on a phone: the move comment under the board and the review buttons in a bar at the bottom" width="28%"></a>
</p>

[Plain-text quick start](QUICKSTART.txt) · [Training guide](docs/TRAINING.md) ·
[Development guide](docs/DEVELOPMENT.md) · [Changelog](CHANGELOG.md)

## Play in your browser

Open `index.html`, or serve it with any static host. The complete app, engine
and trainer are embedded in this one file, so it also works offline.

- **Play**: pick one of eight bots, from Pip (400) to full-strength Arbiter
  (2500), choose a colour and an optional clock (1, 3+2, 5, 10 or 15+10
  minutes), and play a **rated** game. Drag pieces or click a piece and then a
  square. Moves slide into place, right-click draws arrows and marks, and a
  picker appears for promotions.
- **Training mode**: the same bots, unrated, with a coach. Every move you make
  is graded (best, excellent, good, inaccuracy, mistake, blunder, plus
  brilliant, great and miss) with the engine's preferred move. Ask for a
  **hint**, **undo** or **retry** a mistake, and watch the evaluation bar.
- **Game review**: after every game, Arbiter analyses each position. You get
  both sides' accuracy and a **played like** rating (the level on Arbiter's
  scale that the moves resemble), an evaluation graph, counts of each move
  class, the key moments and a comment on every move, with an arrow showing
  the best move. Moves are graded by the expected points they give away, as
  chess.com's Game Review does, not by how far the evaluation bar moves (see
  [docs/REVIEW.md](docs/REVIEW.md)).
  **Practice** from any position against a bot with the coach on.
- **Rating**: rated games move your Arbiter rating (Elo, starting at 1000;
  the first ten games are provisional and move faster). The Rating tab shows
  a chart, wins/draws/losses and recent games.
- **Analysis board**, PGN **import** and **export** (copy), five board themes,
  sound, legal-move dots, coordinates, animation speed and review depth in
  Settings. Arrow keys step through moves and `f` flips the board.
- The **Lab** tab runs the self-training lab (see below).

On a phone the board stays at the top of the screen. The move comment or
coach feedback sits right under it, and the game buttons (undo, hint, previous
and next move) are in a bar along the bottom edge, so you can step through a
review without scrolling.

**Accounts**: you sign in (or play as a guest), and your rating, games and
unfinished game are kept in your account. Out of the box, accounts are kept in
the browser that made them. Connect a free Supabase project and they work from
any device: see [docs/ACCOUNTS.md](docs/ACCOUNTS.md). An unfinished game
against a bot resumes after a reload.

Bot and player ratings use **Arbiter's own scale**. Bots are anchored by
search depth, time and deliberate errors, not by games against rated humans.
They are not FIDE or chess-site ratings.

Searches run in Web Workers, so the page never freezes. If a browser blocks
workers (some file viewers do), the engine falls back to the page's own thread.
Serving the page is more reliable than opening it from a file manager.

### Self-training lab

- **Start training / Stop**: continuously generate self-play games, train a
  candidate network and test it against the champion in a separate Web Worker.
- Automatic local checkpoints after each completed generation. Stopping discards
  the unfinished generation and preserves the last checkpoint.
- Checkpoint export/import to continue on another device or in Node, candidate
  model export, and a reset to the classical evaluator.

Training uses this device's CPU and battery. Browser storage can be cleared or
fill up; export checkpoints for durable backups. A new installation plays with
the classical evaluator. Neural weights become active, for every bot and for
the analysis, after a candidate passes the match gate or when you explicitly
import a model.

## Train from the command line

Requires Node.js 14 or newer. No package installation is needed.

```sh
npm run train -- --generations 1
npm run train -- --continuous
```

The default generation uses 8 self-play games, 10 ms per move, depth at most 3
and a 240-ply cap, then a sequential candidate/champion match of at most 400
games that stops as soon as it reaches a decision. These are inexpensive
starting settings for exercising the pipeline. For more useful search labels,
increase the budget, for example:

```sh
npm run train -- --continuous --games 128 --arena-games 2000 \
  --movetime 100 --depth 8 --max-plies 400 --epochs 8 --replay-size 100000
```

Use `--help` for all flags. Each generation writes to `.arbiter-training/`:

| Artifact | Purpose |
| --- | --- |
| `checkpoint.json` | Champion, replay positions, random-stream state, generation and report |
| `candidate.json` | Latest trained network, even if it was not promoted |
| `champion.json` | Playing network; JSON `null` means the classical evaluator |
| `reports/generation-N.json` | Training/held-out losses, results and uncertainty |

Existing output checkpoints resume automatically. Use `--output another-folder`
for an independent run or `--resume /path/to/arbiter-checkpoint.json` to import a
browser checkpoint. Saved settings, replay and random-stream state are
preserved; explicit flags override settings for the next generation. Each JSON
file is replaced atomically; resume from `checkpoint.json`. Stop with Ctrl-C;
the last completed generation remains available. An explicit `--resume` selects
the input file; subsequent checkpoints are written to `--output`.

### What learns

The original material, piece-square, mobility, pawn structure and king-safety
evaluation remains the foundation. A sparse **768 → 32 → 1** network learns a
bounded correction to it, using clipped ReLU hidden activations and mini-batch
Adam (SGD is available with `--optimizer sgd`). The same weights evaluate both
colour-relative board views; subtracting the outputs preserves rank/colour
symmetry. New networks have zero output weights, reproducing the classical
evaluation before training. During search the hidden layer is updated
incrementally from move to move rather than recomputed.

Self-play starts from seeded, varied opening prefixes. By default, quiet
positions are labelled with the **search's** win probability.
`--result-weight` blends in the eventual game result. An offline comparison on
the same replay found that blending results 50/50 drove the network to large
corrections and much weaker play (see [docs/TRAINING.md](docs/TRAINING.md)).
Games stopped at the ply cap never get an invented result. Mate scores and
positions without a completed search iteration are excluded.

Replay is bounded. Training and held-out partitions are assigned by whole game
and remain fixed as replay grows, avoiding positions from the same game leaking
into both sets. Reports compare champion and candidate prediction losses.

A candidate plays the champion from identical openings with colours reversed,
at the same time/depth budget. The gate is a **sequential probability ratio
test** on game pairs. By default it tests 0 against +15 Elo with 5% error rates,
plays at least 40 games, and stops early once it accepts or rejects.
Unfinished games count as candidate losses, so they can only hurt it.
`--gate hoeffding` restores the older fixed-sample confidence bound.

A failed or inconclusive candidate leaves the champion in place. Its weights
and generated positions remain in replay for the next generation.

There are no bundled pretrained weights. Self-play can reinforce existing
mistakes, and the neural evaluator adds search cost. Better prediction loss
alone does not prove stronger play; the match gate measures that tradeoff. In
short local runs so far, no candidate has beaten the classical evaluator.

## Strength and the 3000+ Elo goal

**3000+ Elo is a development target, not an achieved or guaranteed rating.**
Adding a network and a training loop does not establish playing strength. This
release has not been rated in an external tournament.

Earlier documentation reported about 2530 from 24 fast games against
strength-limited Stockfish, then extrapolated roughly 2800 at a longer thinking
time. The latter was an estimate, not a measured rating at that time control.

A larger, saved measurement replaces it. Arbiter played Stockfish 16, set to
`UCI_LimitStrength` with `UCI_Elo 2100`. The match was 120 games from 60 seeded
8-ply openings with colours swapped, at 200 ms per move, on a shared 4-core
cloud machine:

| Version | Wins | Draws | Losses | Unscored | Score | Relative Elo (95% interval) |
| --- | --- | --- | --- | --- | --- | --- |
| 3.0 | 76 | 3 | 40 | 1 | 65.1% | +106 (−20 to +270) |
| 3.1 | 78 | 4 | 37 | 1 | 67.2% | +123 (−5 to +296) |

That puts Arbiter roughly 100 points above that Stockfish setting at this fast
time control; the two versions are within noise of each other. Stockfish's `UCI_Elo` scale is calibrated for longer games, so
this is not an absolute rating. The reports and PGNs are in
[`docs/benchmarks/`](docs/benchmarks/).

Use the included UCI match runner to gather external evidence:

```sh
npm run match -- --opponent /path/to/stockfish --games 200 --movetime 1000 \
  --model .arbiter-training/champion.json --out match-results.json
```

An optional `--opponent-elo 3000` sets the opponent's advertised
`UCI_LimitStrength` / `UCI_Elo` controls. That setting is not an independently
rated opponent. Match reports show wins/draws/losses, incomplete games, relative
Elo and uncertainty; they do not assign Arbiter an absolute rating. Run
`npm run match -- --help` for opening, seed, cap and timeout options.

To establish 3000+, test against independently rated opponents under published
hardware and time controls, using many balanced opening pairs and enough games
to narrow the interval. Preserve reports, check tactical regressions, and judge
changes by results. Stockfish is an optional opponent only; none of its code or
weights is used by Arbiter.

## UCI and library use

Start the engine:

```sh
node arbiter-engine.js
```

```text
uci
setoption name EvalFile value /full/path/to/champion.json
isready
position startpos moves e2e4 e7e5
go movetime 3000
```

The search runs on its own thread, so `stop`, `isready`, `ponderhit` and `quit`
are answered during a search, including `go infinite`. `go` accepts
`movetime`, `wtime`/`btime`/`winc`/`binc`/`movestogo`, `depth` and `infinite`.

`EvalFile` accepts a raw exported network or JSON `null`. Use
`setoption name EvalFile value <none>` to restore classical evaluation. Invalid
models are rejected before active weights change. Paths may contain spaces.
`Skill` remains available from 1 to 5.

Chess GUIs and [lichess-bot](https://github.com/lichess-bot-devs/lichess-bot)
can launch Arbiter through a wrapper:

```sh
#!/bin/sh
exec node /full/path/to/arbiter-engine.js
```

On Windows:

```bat
@echo off
node "%~dp0arbiter-engine.js" %*
```

```js
const fs = require('fs');
const E = require('./arbiter-engine.js');
E.loadNetwork(JSON.parse(fs.readFileSync('champion.json', 'utf8')));
const pos = new E.Position();
const result = E.think(pos, { moveTime: 2000 });
console.log(E.toSAN(pos, result.best), result.depth, result.score);

// Independent engine instances have their own weights and search tables.
const other = E.createEngine();
const trainer = require('./training.js')(other);
const generation = trainer.runGeneration(null, null, {
  selfPlayGames: 8, arenaGames: 40, moveTime: 10, maxDepth: 3
});
```

Neural APIs: `createNetwork({ hidden, seed })`, `loadNetwork(modelOrNull)`,
`exportNetwork()`, `networkInfo()`, `evaluateClassical(pos)`, and
`trainNetwork([{ fen, target }], { epochs, learningRate, optimizer, batchSize,
weightDecay, seed })`. Targets are
side-to-move probabilities in `[0, 1]`; training requires a loaded network.
Models are versioned and validated for shape, finite bounded weights and
metadata. The serialized format is shared by Node and the browser.

## Engine and development

The engine uses a 0x88 board, packed moves, iterative-deepening PVS with
aspiration windows, a two-bucket transposition table keyed by seeded 64-bit
Zobrist hashes, null-move pruning, late move reductions, quiescence search,
SEE, killer/history ordering and a small opening book. Evaluation blends
middlegame and endgame terms. The optional network is a residual evaluator,
updated incrementally during search.

| File | Purpose |
| --- | --- |
| `arbiter-engine.js` | Engine, neural evaluator, model format and UCI driver |
| `training.js` | Portable self-play, replay, training and match gate |
| `tools/train.js` | Resumable command-line trainer |
| `tools/match.js` | External UCI opponent measurement |
| `tools/sprt.js` | Engine-vs-engine SPRT for testing changes |
| `web/` | Browser app sources: board, bots, coach, review, rating, lab |
| `index.html` | Generated offline app; built from `web/` |
| `test/` | Move generation, tactics, learning, web and platform checks |
| `docs/` | Training and development guides, saved benchmarks |
| `QUICKSTART.txt` | Plain-text setup and training instructions |
| `CHANGELOG.md` | Release notes |

After editing the engine, training code or anything in `web/`, rebuild the page:

```sh
npm run build
npm test
```

The suite checks:

- that the page is current
- standard perft counts, evaluation symmetry, SEE, SAN and tactics
- neural learning, incremental evaluation and serialization
- replay partitions, truncation and the SPRT/Hoeffding gates
- the coach and rating logic
- the browser engine client and worker
- UCI handling, including `stop` during a search
- checkpoint resume

Use `npm run sprt` to test engine changes; see the
[development guide](docs/DEVELOPMENT.md).

## Licence

MIT. See `LICENSE`.
