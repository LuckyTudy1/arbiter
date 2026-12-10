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
- The **Lab** tab trains Arbiter's network by self-play (see below).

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

- **Start training**: Arbiter plays itself in a Web Worker and learns from its
  games, updating its network every 4,000 positions. Every tenth game is held
  back.
- A session ends after 20,000 positions or when you press **Stop and save**.
  The new network must then predict the held-back games better than the
  current evaluation, and show it is stronger in a test match where both
  sides get the same thinking time (up to 80 games, stopping once the result
  is clear).
- Only then is it kept: the full-strength Arbiter bot, analysis, review and
  hints use it straight away, and the estimated rating moves by the match
  result (shrunk to allow for luck, at most 50 points a session).
- Most sessions will not find a stronger network. The classical evaluation is
  already fitted to 430,000 positions, and a network slows the search by 20
  to 40%, which a 20,000-position session cannot make up for. The positions
  are kept and used again.
- Export, import and reset the network. Everything is saved in this browser.

Training uses this device's CPU and battery. See
[docs/TRAINING.md](docs/TRAINING.md) for how it works.

## Train from the command line

Requires Node.js 14 or newer. No package installation is needed.

```sh
npm run train -- --sessions 5
```

Each session is the Lab's session (self-play, learning, the same checks). The
network and history go to `.arbiter-training/`, and a later run continues from
them. To train a network from scratch on millions of positions, use the
data generator and the C trainer:

```sh
node tools/datagen.js --out data/gen1 --jobs 4
gcc -O3 -march=native -fopenmp -o train tools/nnue/train.c -lm
./train --hidden 128 --mirror --out net.bin data/gen1/*.txt
node tools/nnue/pack.js net.bin arbiter-nnue.json
```

### What learns

Arbiter's network is an NNUE: 768 piece-square inputs seen from each side, a
hidden layer with SCReLU activation, and 8 output buckets by the number of
pieces left. It is updated incrementally as the search makes and unmakes
moves. It learns from positions of Arbiter's own games, labelled with the
search's score (75%) and the game's result (25%). A **residual** network adds
a learned correction to the hand-written classical evaluation instead of
replacing it, which needs far less data.

The classical evaluation learns from the same games. Its 1,127 weights
(material, piece-square tables, pawn structure, mobility, king safety,
threats and more) are fitted to 400,000 self-play positions with
`npm run tune`. In games against the previous version this gained about 87
Elo for the fitted weights, then about 62 and 70 more for two rounds of new
terms. There is no built-in network yet: on the positions generated so far, a
network is less accurate than the fitted classical evaluation. Details and
measurements are in [docs/TRAINING.md](docs/TRAINING.md).

## Strength and the 3000+ Elo goal

**3000+ Elo is a development target, not an achieved or guaranteed rating.**
Adding a network and a training loop does not establish playing strength. This
release has not been rated in an external tournament.

**Measured rating: 2618 ± 47** on Stockfish's `UCI_Elo` scale at 10+0.1,
from 240 games against Stockfish 16 at `UCI_Elo` 2500 and 2700 (December
2026). The baseline before this release's engine changes was **2570 ± 47**
(760 games at `UCI_Elo` 1350 to 2700, main at 42dd949). The method, the
per-level results, the exact settings, the scripts to rerun it and every
engine change with its measured effect, including the ones that were not
kept, are in [docs/benchmarks/ELO.md](docs/benchmarks/ELO.md). It is a rating
on Stockfish's scale at that time control, not a FIDE or CCRL rating.
The older, shorter measurements below are kept for comparison.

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

This version fits its evaluation to self-play games and adds search
improvements (see [docs/TRAINING.md](docs/TRAINING.md) and the
[CHANGELOG](CHANGELOG.md)). It was measured against a stronger setting,
`UCI_Elo 2500`, at 100 ms a move. The previous version played the same 40
opening pairs at the same time, so both had the same machine load:

| Version | Wins | Draws | Losses | Score | Elo against that setting (95% interval) |
| --- | --- | --- | --- | --- | --- |
| 3.1 (before) | 9 | 4 | 67 | 13.8% | −290 (−416 to −206) |
| This version | 34 | 6 | 40 | 46.3% | −25 (−104 to +53) |

That is about 265 Elo stronger than the previous version, and roughly level
with Stockfish 16 at `UCI_Elo 2500` at this fast time control. It is still not
an absolute rating, and 3000 is not reached. The reports are in
[`docs/benchmarks/`](docs/benchmarks/).

Use the included UCI match runner to gather external evidence:

```sh
npm run match -- --opponent /path/to/stockfish --games 200 --movetime 1000 \
  --model .arbiter-training/network.json --out match-results.json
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
