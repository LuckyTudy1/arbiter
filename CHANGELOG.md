# Changelog

## Unreleased

### Browser app

- Accounts:
  - A sign-in screen, with create account, sign in, and play as a guest.
  - Each account keeps its own rating, games, bot choice and unfinished game;
    your name replaces "You" on the board.
  - Device accounts work with no setup. Cloud accounts (Supabase) work across
    devices once the site has a project: see docs/ACCOUNTS.md and
    supabase/schema.sql.
  - The first account in a browser can take over the progress saved there
    before accounts existed.
  - Sign out from the Rating page or Settings.
- Move ratings follow chess.com's Game Review system (docs/REVIEW.md):
  - Moves are graded by the expected points they give away (1 = a win,
    0.5 = level, 0 = a loss) instead of by the change in the evaluation, with
    chess.com's limits: excellent under 0.02, good under 0.05, inaccuracy
    under 0.10, mistake under 0.20, blunder above.
  - The curve depends on each player's rating (your rating, the bot's, or an
    imported game's WhiteElo/BlackElo tags).
  - Brilliant is a sound piece sacrifice that was not needed to stay
    crushing; Great is the one move that keeps the result; Miss is failing to
    punish the opponent's mistake. Players under 1200 get gentler limits.
  - Great and Brilliant use an extra engine search that leaves the played move
    out, so the best alternative's score is exact.
  - A move with only one legal option is always Best; checkmate is Best, not
    Great.
- Game review shows a "played like" rating for each side, calibrated with
  bot-vs-bot games (tools/calibrate-played-like.js). The games list shows it
  too.
- Phones and tablets:
  - The page no longer scrolls down after each move. The move list scrolls
    on its own instead.
  - Game buttons and previous/next move sit in a bar fixed to the bottom of
    the screen.
  - The review comment, coach feedback and engine line appear right under the
    board.
  - Starting a game or opening a key moment brings the board back into view.
- A checkmate on the board is shown as 1-0 or 0-1 instead of M0.
- README screenshots.
- The analysis board keeps searching the position on view for up to 20
  seconds, showing each deeper line as it is found, and remembers the deepest
  line when you come back to a position.
- The Lab is rebuilt so training changes the engine:
  - Arbiter plays itself with its current network and learns as it goes,
    updating the network every 4,000 positions. Every tenth game is held
    back.
  - On finishing (20,000 positions) or Stop, the new network must predict
    the held-back games better than the current evaluation, then show it is
    stronger in a test match at equal thinking time. The match stops once the
    result is clear (at most 80 games).
  - Only then is it kept: it is used at once by the Arbiter bot, analysis,
    review and hints, and the estimated rating moves by the match result,
    shrunk to allow for luck.
  - Sessions are listed with their results; positions are kept for later
    sessions (up to 20,000); the network can be exported and imported.
  - An earlier build of this Lab kept a network that scored more than half
    the points in 40 games at equal *nodes*. A network slows the search by 20
    to 40%, and at equal time such networks lost clearly to the classical
    evaluation (one kept network: −91 Elo, −143 to −43, over 60 pairs at
    60 ms a move), while the shown rating went up. Networks kept that way are
    set aside, with a note in the Lab; their positions are kept.
  - The trainer fits the loss scale of a residual network to the classical
    evaluation first, so the network learns corrections rather than
    stretching the classical scores.

### Engine

- The classical evaluation's weights are fitted to 400,000 self-play
  positions (`npm run tune`, docs/TRAINING.md). Measured in paired games
  (`tools/sprt.js`, 95% intervals):
  - fitted weights against the hand-set ones: +87 Elo (+49 to +127, 130
    pairs at 60 ms a move);
  - new terms for pieces attacked by pawns, blocked passed pawns, pawns side
    by side, bishops hemmed in by their own pawns and minor pieces behind
    pawns: +62 Elo (+18 to +108, 80 pairs);
  - new terms for pieces attacked by minor pieces and rooks, undefended
    pieces, safe checks against the king and passed pawns with a free path:
    +70 Elo (+23 to +121, 80 pairs).
- Search:
  - the capture search uses the hash table, and static evaluations are kept
    in it: +88 Elo (+45 to +135, 100 pairs at 60 ms);
  - continuation history, singular extensions, internal iterative reduction,
    SEE pruning of quiet moves, finer late-move reductions, and the best move
    of an unfinished iteration when it has already beaten the previous one:
    +54 Elo together (+17 to +91, 112 pairs at 150 ms);
  - static exchange evaluation walks each line once, and is skipped for
    captures of a piece worth at least the capturer: the same search, 8%
    faster.
- Against Stockfish 16 at `UCI_Elo 2500`, 100 ms a move, 40 opening pairs
  played alongside the previous version: −25 Elo (−104 to +53), against
  −290 (−416 to −206) before. Reports are in docs/benchmarks.
- NNUE evaluation: 768 inputs from each side, a SCReLU hidden layer and 8
  output buckets by piece count, updated incrementally during search. A
  residual network adds a learned correction to the classical evaluation.
- The UCI engine uses `arbiter-nnue.json` beside it when present; `EvalFile`
  takes a network file, `classical` or `built-in`.
- `think` accepts `softNodes` and `hardNodes` limits.
- Measured rating: **2618 ± 47** on Stockfish 16's `UCI_Elo` scale at 10+0.1
  (240 games at `UCI_Elo` 2500 and 2700), from 2570 ± 47 before the changes
  below (760 games). Method, settings, games and a ledger of every change
  tested are in docs/benchmarks/ELO.md.
- Clock games: time is planned from the remaining time and increment with a
  soft and a hard limit; the soft limit stretches while the best move keeps
  changing or the score falls and shrinks once the move is settled. New UCI
  option `Move Overhead` (default 30 ms). Together with a cache of classical
  evaluations: +106 ± 33 Elo in self-play at 10+0.1 (274 games, SPRT).
- Correction history: the static evaluation is corrected by what searches of
  positions with the same pawn structure found: +20 ± 14 Elo in self-play at
  5+0.05 (1496 games, SPRT).
- Null-move hashing, the evaluation's king zones and piece list, and fewer
  allocations: the same search, 8% faster.
- Tested and not kept (undecided after about 2,000 games each): ProbCut, and
  a bundle of capture history, cut-node reductions, a reduction after a
  capture hash move and negative singular extensions.

### Training and testing

- `tools/datagen.js` generates self-play positions on several cores.
- `tools/nnue/train.c` trains networks on millions of positions with OpenMP;
  `tools/nnue/pack.js` and `tools/nnue/annotate.js` prepare them.
- `npm run train` runs the Lab's sessions from the command line, with the
  same held-back games and test. Its old options and checkpoint format are
  gone; a training folder from the earlier build is set aside.
- Test matches in `training.js` give both sides equal thinking time (the
  slower side searches fewer nodes) and can stop early with a sequential
  test (`sprt` option).
- `npm run tune` (`tools/tune.js`) fits the classical evaluation's weights to
  self-play positions; `test/tune.js` checks it reads positions exactly as
  the engine evaluates them.
- `test/platform.js` runs its timed UCI checks after the blocking ones, so a
  slow machine no longer fails the ponder check, and checks clock-based time
  limits and `Move Overhead`.
- `tools/elo/` measures the rating against Stockfish with fastchess
  (`setup.sh`, `engine.sh`, `level.sh`, `sprt.sh`, `analyze.py`,
  `epdtest.js`); see docs/benchmarks/ELO.md.
- New tests for the network format, incremental updates, residual networks,
  the trainer and the Lab's worker.

## 3.1.0

### Browser app

- Rebuilt the page as a full app with Play, Review, Rating and Lab tabs.
- Board:
  - drag or click moves, with pieces that slide into place
  - capture fades, legal-move dots, last-move and check highlights
  - right-click arrows and marks, and a promotion picker
  - an original SVG piece set, synthesized move sounds and five board themes
- Eight bots rated 400–2500 on Arbiter's own scale, with optional clocks,
  resign/draw/abort, rematch, and resume after a reload.
- Training mode:
  - a coach grades each move (best through blunder, plus brilliant, great and
    miss)
  - hints, undo and retry, and an evaluation bar
- Game review after every game:
  - accuracy, an evaluation graph, counts per move class and key moments
  - best-move arrows and a comment per move
  - practice from any position
- Player rating: Elo starting at 1000, provisional for ten games, with a
  rating chart, statistics and saved games.
- Analysis board with a live engine line; PGN import and export; settings;
  keyboard navigation; a phone layout.
- Searches run in Web Workers that can be cancelled, with a main-thread
  fallback. `index.html` is now generated from `web/`.

### Engine

- UCI search runs on a worker thread, so `stop`, `isready`, `ponderhit` and
  `quit` are answered during a search. `go infinite` holds its best move until
  `stop`.
- `go ponder` now parses its clock arguments correctly. After `ponderhit` the
  normal time budget applies instead of an unlimited search.
- Seeded 64-bit Zobrist keys: one half indexes the table, the other verifies
  entries.
- The clock can no longer interrupt the first iteration, so very short searches
  return a searched move.
- Incremental neural accumulators (about 30% more nodes per second with a
  network).
- `chooseMove` accepts bot configurations with optional deliberate errors, and
  table size is configurable per engine.

### Training and testing

- Mini-batch Adam (default) alongside SGD, with `--optimizer`, `--batch-size`
  and `--weight-decay`.
- Training labels default to search scores (`--result-weight 0`) at learning
  rate 0.0001, after a measured comparison showed result-blended labels made
  play much worse.
- The promotion gate is a sequential pentanomial SPRT (`--gate-elo0/1`). It
  stops early and counts capped games as candidate losses. `--gate hoeffding`
  keeps the old rule.
- `npm run sprt` tests engine changes against any git commit.
- Saved Stockfish matches for 3.0 and 3.1 and the SPRT results of two
  rejected search changes are in `docs/benchmarks/`.
- New tests for the coach, the browser engine client and worker, UCI
  `stop`/ponder handling and short searches. CI runs on Node 18, 20 and 22.

## 3.0.0

### Learning and model use

- Added an optional trainable neural residual evaluator, preserving classical
  evaluation until weights are selected.
- Added model validation, import/export, deterministic SGD and isolated engines.
- Added self-play generation, bounded replay, whole-game held-out partitions,
  continued candidate training and confidence-gated paired-colour arenas.
- Added resumable CLI training with atomic JSON checkpoints and saved settings.
- Added the browser Self-training lab with start/stop, local checkpoints,
  model/checkpoint import, export and reset.
- Added UCI `EvalFile` model loading and classical fallback.

### Measurement and correctness

- Added external UCI opponent matches, paired openings, relative Elo intervals,
  JSON reports and PGN output. Capped games remain unscored.
- Corrected forced-move and terminal search scores used by training labels.
- Made checkmate take precedence over the fifty-move draw boundary.
- Rejected stale browser search results after starting a new game and kept
  queued model updates from overwriting newer selections.
- Repaired the test file layout and expanded neural, training, UCI and
  checkpoint integration coverage.
- Added browser-source synchronization and stale-source verification.

### Documentation and strength

- Updated the README, training/development guides and plain-text quick start.
- Clarified that historical long-time-control strength was extrapolated.
- 3000+ Elo is an unverified target; this release includes no pretrained weights
  or new independently established absolute rating.
